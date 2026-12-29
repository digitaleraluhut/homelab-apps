import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { describe, it, expect } from 'vitest';

// Renders the program the way Pulumi runs it, with mocks (no cluster, no credentials; the same
// renderer as CI's data-loss check), and checks the rendered resources against the facts looked
// up upstream. Each expectation names its source (README.md, "## Upstream facts"), so a test
// fails when the program deploys something else than the fact says, not when a constant changes.
const root = path.resolve(__dirname, '../../..');
type Rendered = { urn: string; type: string; name: string; inputs: any };
const rendered: Rendered[] = JSON.parse(
  execFileSync('node', [path.join(root, '.github/scripts/render_app.cjs'), path.join(root, 'apps/gitea')], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  }),
);
const ofType = (type: string) => rendered.filter((r) => r.type === `kubernetes:${type}`);

const deployment = ofType('apps/v1:Deployment')[0].inputs;
const pod = deployment.spec.template.spec;
const container = pod.containers[0];
const env = (name: string) => container.env.find((e: { name: string }) => e.name === name);

describe('the program', () => {
  it('gives every resource its own name (Pulumi refuses duplicate URNs, the mocks do not)', () => {
    const urns = rendered.map((r) => r.urn);
    expect(urns.filter((u, i) => urns.indexOf(u) !== i)).toEqual([]);
  });
});

describe('gitea image', () => {
  it('is pinned by digest, so every deploy runs the same bytes', () => {
    // Digest of 28.3.0-rootless: https://hub.docker.com/v2/repositories/gitea/gitea/tags/28.3.0-rootless
    expect(container.image).toMatch(/^docker\.io\/gitea\/gitea:28\.3\.0-rootless@sha256:[0-9a-f]{64}$/);
  });

  it('runs as the git user of the rootless image (uid/gid 1000)', () => {
    // Dockerfile.rootless (v28.3.0): user git, 1000:1000
    expect(pod.securityContext).toMatchObject({ runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000 });
  });
});

describe('gitea settings (GITEA__<section>__<KEY>, config cheat sheet)', () => {
  it.each([
    ['GITEA__security__INSTALL_LOCK', 'true'], // nobody can claim the installer and become admin
    ['GITEA__service__DISABLE_REGISTRATION', 'false'], // accounts come from Zitadel sign-in ...
    ['GITEA__service__ALLOW_ONLY_EXTERNAL_REGISTRATION', 'true'], // ... and only from there
    ['GITEA__service__SHOW_REGISTRATION_BUTTON', 'false'],
    ['GITEA__oauth2_client__ENABLE_AUTO_REGISTRATION', 'true'],
    ['GITEA__oauth2_client__ACCOUNT_LINKING', 'login'], // linking an existing account needs its password
    ['GITEA__service__DEFAULT_ALLOW_CREATE_ORGANIZATION', 'true'], // everyone may create projects
    ['GITEA__actions__ENABLED', 'true'],
    ['GITEA__packages__ENABLED', 'true'], // container registry
    ['GITEA__service__REQUIRE_SIGNIN_VIEW', 'true'], // no anonymous browsing, API included
    ['GITEA__server__DISABLE_SSH', 'true'], // git over HTTPS only
    ['GITEA__database__DB_TYPE', 'postgres'],
  ])('sets %s=%s', (name, value) => {
    expect(env(name)).toEqual({ name, value });
  });

  it('reads the database user and password from the CNPG credentials Secret, not literals', () => {
    const secret = ofType('core/v1:Secret').find((s) => s.urn.includes('PostgresInstance'))!.inputs.metadata.name;
    for (const [name, key] of [
      ['GITEA__database__USER', 'POSTGRES_USER'],
      ['GITEA__database__PASSWD', 'POSTGRES_PASSWORD'],
    ]) {
      expect(env(name).value).toBeUndefined();
      expect(env(name).valueFrom).toEqual({ secretKeyRef: { name: secret, key } });
    }
  });

  it('connects to the read-write service of its own CNPG cluster', () => {
    const cluster = ofType('postgresql.cnpg.io/v1:Cluster')[0].inputs.metadata.name;
    expect(env('GITEA__database__HOST').value).toBe(`${cluster}-rw:5432`);
  });
});

describe('gitea storage', () => {
  it('keeps data (/var/lib/gitea) and config (/etc/gitea) on the persistent volume claim', () => {
    // Both are VOLUMEs in Dockerfile.rootless (v28.3.0)
    const claim = ofType('core/v1:PersistentVolumeClaim').find((c) => c.name === 'gitea-data')!.inputs;
    const volume = pod.volumes.find((v: { persistentVolumeClaim?: { claimName: string } }) =>
      v.persistentVolumeClaim?.claimName === claim.metadata.name,
    );
    const mounts = container.volumeMounts.filter((m: { name: string }) => m.name === volume.name);
    expect(mounts.map((m: { mountPath: string }) => m.mountPath).sort()).toEqual(['/etc/gitea', '/var/lib/gitea']);
    expect(claim.spec.storageClassName).toBe('longhorn-persistent');
    expect(claim.spec.accessModes).toEqual(['ReadWriteOnce']);
  });

  it('replaces the pod instead of rolling (one writer on a ReadWriteOnce volume)', () => {
    expect(deployment.spec.replicas).toBe(1);
    expect(deployment.spec.strategy).toEqual({ type: 'Recreate' });
  });
});

describe('gitea network', () => {
  it('probes the health endpoint on the HTTP port', () => {
    // routers/web/web.go (v28.3.0): GET /api/healthz; HTTP port 3000 (Dockerfile.rootless)
    for (const probe of [container.readinessProbe, container.livenessProbe]) {
      expect(probe.httpGet).toEqual({ path: '/api/healthz', port: 3000 });
    }
  });

  it('is reachable from the host on NodePort 30300, forwarding to the pod port', () => {
    const svc = ofType('core/v1:Service').find((s) => s.inputs.spec.type === 'NodePort')!.inputs;
    expect(svc.spec.selector).toEqual(deployment.spec.selector.matchLabels);
    expect(svc.spec.ports).toEqual([
      expect.objectContaining({ nodePort: 30300, targetPort: container.ports[0].containerPort }),
    ]);
  });
});


describe('Zitadel sign-in (configure-sso init container)', () => {
  const init = pod.initContainers.find((c: any) => c.name === 'configure-sso');
  const initEnv = (name: string) => init.env.find((e: any) => e.name === name);

  it('runs the image entrypoint first (app.ini from the environment), then the sign-in script', () => {
    expect(init.image).toBe(container.image);
    expect(init.command.slice(0, 3)).toEqual(['/usr/local/bin/docker-entrypoint.sh', 'sh', '-c']);
  });

  it('reads the client from the optional gitea-oidc Secret, so Gitea also starts without it', () => {
    for (const [name, key] of [['OIDC_CLIENT_ID', 'client-id'], ['OIDC_CLIENT_SECRET', 'client-secret']]) {
      expect(initEnv(name).valueFrom.secretKeyRef).toEqual({ name: 'gitea-oidc', key, optional: true });
    }
  });

  it('admits only members of the developers role and discovers Zitadel at id.<domain>', () => {
    const script = init.command[3];
    expect(script).toContain('--required-claim-name groups --required-claim-value developers');
    expect(script).toContain('https://id.$HOMELAB_DOMAIN/.well-known/openid-configuration');
    expect(script).toMatch(/update-oauth --id/); // a second run updates instead of adding a duplicate
    expect(initEnv('HOMELAB_DOMAIN').value).toBe('example.org');
  });

  it('passes pod security restricted', () => {
    expect(init.securityContext).toMatchObject({
      allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] }, runAsNonRoot: true,
      seccompProfile: { type: 'RuntimeDefault' },
    });
  });
});

describe('CI runner in namespace gitea-ci', () => {
  const runner = ofType('apps/v1:StatefulSet')[0].inputs;
  const rpod = runner.spec.template.spec;
  const rc = rpod.containers[0];
  const renv = (name: string) => rc.env.find((e: any) => e.name === name);
  const config = JSON.parse(ofType('core/v1:ConfigMap').find((c) => c.inputs.metadata.name === 'runner-config')!.inputs.data['config.yaml']);

  it('runs gitea/runner pinned by digest in its own namespace', () => {
    expect(runner.metadata.namespace).toBe('gitea-ci');
    expect(rc.image).toMatch(/^docker\.io\/gitea\/runner:6\.2\.1@sha256:[0-9a-f]{64}$/);
  });

  it('registers at the in-cluster Gitea with the token Gitea itself was given', () => {
    expect(renv('GITEA_INSTANCE_URL').value).toBe('http://gitea.gitea.svc.cluster.local');
    const giteaToken = env('GITEA_RUNNER_REGISTRATION_TOKEN').valueFrom.secretKeyRef;
    const runnerToken = renv('GITEA_RUNNER_REGISTRATION_TOKEN').valueFrom.secretKeyRef;
    const secretIn = (ns: string, name: string) =>
      ofType('core/v1:Secret').find((s) => s.inputs.metadata.namespace === ns && s.inputs.metadata.name === name)!.inputs;
    expect(secretIn('gitea', giteaToken.name).stringData.token).toBe(secretIn('gitea-ci', runnerToken.name).stringData.token);
  });

  it('runs every job as a pod (kubernetes:// labels), no Docker daemon', () => {
    expect(config.runner.labels.length).toBeGreaterThan(0);
    for (const l of config.runner.labels) expect(l).toMatch(/:kubernetes:\/\//);
    expect(config.kubernetes.namespace).toBe('gitea-ci');
  });

  it('job pods and the runner pass pod security restricted', () => {
    const jobPod = config.kubernetes.pod_template.spec;
    expect(jobPod.securityContext).toMatchObject({ runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } });
    for (const c of jobPod.containers) {
      expect(c.securityContext).toEqual({ allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } });
    }
    expect(rpod.securityContext).toMatchObject({ runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } });
    expect(rc.securityContext).toMatchObject({ allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } });
  });

  it('may only manage pods and their secrets in its own namespace', () => {
    const role = ofType('rbac.authorization.k8s.io/v1:Role').find((r) => r.inputs.metadata.namespace === 'gitea-ci')!.inputs;
    expect(role.rules.flatMap((r: any) => r.resources).sort()).toEqual(['pods', 'pods/exec', 'pods/log', 'secrets']);
    expect(ofType('rbac.authorization.k8s.io/v1:ClusterRole')).toHaveLength(0);
  });
});

describe('platform smoke test', () => {
  const job = ofType('batch/v1:Job').find((j) => j.name === 'gitea-platform-smoke')!.inputs;
  const cm = ofType('core/v1:ConfigMap').find((c) => c.name === 'gitea-platform-smoke')!.inputs;

  it('ships exactly the scripts in apps/gitea/smoke, under a name that changes with them', () => {
    const { readFileSync } = require('node:fs');
    for (const f of ['smoke.sh', 'smoke.yml']) {
      expect(cm.data[f]).toBe(readFileSync(path.join(__dirname, '..', 'smoke', f), 'utf8'));
    }
    expect(job.metadata.name).toBe(cm.metadata.name);
  });

  it('does not block deploys and runs once', () => {
    expect(job.metadata.annotations['pulumi.com/skipAwait']).toBe('true');
    expect(job.spec.backoffLimit).toBe(0);
  });

  it('runs the workflow on the node-24 runner label, with the secrets the project sync writes', () => {
    expect(cm.data['smoke.yml']).toContain('runs-on: node-24');
    const secrets = ['REGISTRY', 'REGISTRY_USER', 'REGISTRY_TOKEN', 'PULL_REGISTRY'];
    secrets.push('KUBE_SERVER', 'KUBE_NAMESPACE', 'KUBE_TOKEN', 'KUBE_CA');
    for (const s of secrets) {
      expect(cm.data['smoke.yml']).toContain(`${s}: \${{ secrets.${s} }}`);
    }
    const create = cm.data['smoke.sh'].split('\n').find((l: string) => l.includes('admin user create'));
    expect(create).not.toMatch(/--admin/); // the test user is no admin
  });

  it('builds, pushes and deploys, and checks the deployed app answers with its commit', () => {
    expect(cm.data['smoke.yml']).toMatch(/crane --insecure append/);
    expect(cm.data['smoke.yml']).toMatch(/rollout status deploy\/hello/);
    expect(cm.data['smoke.yml']).toMatch(/imagePullSecrets: \[\{name: gitea-pull\}\]/);
    expect(cm.data['smoke.sh']).toMatch(/sync_project platform-smoke/);
  });

  it('downloads its tools pinned by checksum', () => {
    // kubectl v1.34.3 (the cluster's version): https://dl.k8s.io/release/v1.34.3/bin/linux/amd64/kubectl.sha256
    expect(cm.data['smoke.yml']).toContain('ab60ca5f0fd60c1eb81b52909e67060e3ba0bd27e55a8ac147cbc2172ff14212  kubectl');
    expect(cm.data['smoke.yml']).toContain('0ab7a1d6932a213aed964ce97666c3077fe691c8606413674a8b3e0b9ec4cda0  crane.tgz');
  });

  it('passes pod security restricted', () => {
    expect(job.spec.template.spec.containers[0].securityContext).toMatchObject({
      allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] }, runAsNonRoot: true,
      seccompProfile: { type: 'RuntimeDefault' },
    });
  });
});

describe('projects that deploy into the cluster', () => {
  const nsNamed = (n: string) => ofType('core/v1:Namespace').find((r) => r.inputs.metadata?.name === n)?.inputs;
  const inNs = (type: string, n: string) => ofType(type).filter((r) => r.inputs.metadata?.namespace === n);

  it('gives the smoke project namespace p-platform-smoke with pod security restricted', () => {
    const ns = nsNamed('p-platform-smoke');
    expect(ns.metadata.labels).toMatchObject({
      'homelab/deployer': 'homelab-apps',
      'pod-security.kubernetes.io/enforce': 'restricted',
    });
  });

  it('binds only the deployer ClusterRole, to the project deployer and the sync account', () => {
    const rbs = inNs('rbac.authorization.k8s.io/v1:RoleBinding', 'p-platform-smoke').map((r) => r.inputs);
    for (const rb of rbs) {
      expect(rb.roleRef).toMatchObject({ kind: 'ClusterRole', name: 'ci-access:homelab-apps:deployer' });
    }
    const subjects = rbs.flatMap((rb) => rb.subjects).map((s: any) => `${s.namespace}/${s.name}`).sort();
    expect(subjects).toEqual(['ci-access/homelab-apps', 'gitea/project-sync', 'p-platform-smoke/deployer']);
    expect(ofType('rbac.authorization.k8s.io/v1:ClusterRoleBinding')).toHaveLength(0);
  });

  it('creates a token Secret for the deployer ServiceAccount', () => {
    const secrets = inNs('core/v1:Secret', 'p-platform-smoke');
    const t = secrets.find((r) => r.inputs.metadata.name === 'deployer-token')!.inputs;
    expect(t.type).toBe('kubernetes.io/service-account-token');
    expect(t.metadata.annotations['kubernetes.io/service-account.name']).toBe('deployer');
  });

  it('syncs with a Job that ships projects/ and lists every project', () => {
    const { readFileSync } = require('node:fs');
    const cm = ofType('core/v1:ConfigMap').find((c) => c.name === 'gitea-projects')!.inputs;
    for (const f of ['sync.sh', 'sync-all.sh']) {
      expect(cm.data[f]).toBe(readFileSync(path.join(__dirname, '..', 'projects', f), 'utf8'));
    }
    expect(cm.data['projects.txt']).toContain('platform-smoke ci-smoke/platform-smoke\n');
    const job = ofType('batch/v1:Job').find((j) => j.name === 'gitea-project-sync')!.inputs;
    expect(job.metadata.name).toBe(cm.metadata.name.replace('gitea-projects', 'gitea-project-sync'));
    expect(job.spec.template.spec.serviceAccountName).toBe('project-sync');
    expect(job.spec.template.spec.containers[0].securityContext).toMatchObject({
      allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] }, runAsNonRoot: true,
    });
  });

  it('writes the repository secrets through the Gitea API and the pull Secret through the Kubernetes API', () => {
    const { readFileSync } = require('node:fs');
    const sync = readFileSync(path.join(__dirname, '..', 'projects', 'sync.sh'), 'utf8');
    // Gitea API v1: PUT /repos/{owner}/{repo}/actions/secrets/{secretname}
    expect(sync).toContain('$API/repos/$repo/actions/secrets/$1');
    expect(sync).toContain('kubernetes.io/dockerconfigjson');
    // pull credentials read only, push credentials write only packages
    expect(sync).toMatch(/deploy-\$name-pull" read:package/);
    expect(sync).toMatch(/deploy-\$name-push" write:package/);
  });
});
