import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import * as k8s from '@pulumi/kubernetes';
import * as pulumi from '@pulumi/pulumi';
import * as random from '@pulumi/random';
import {
  AuthType,
  createAppNamespace,
  createHomelabContextFromStack,
  PostgresInstance,
} from '@mrsimpson/homelab-core-components';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const APP_NAME = 'gitea';
const APP_PORT = 3000; // Gitea HTTP port (rootless image)

// Pinned rootless image digest (looked up on Docker Hub).
// Source: https://hub.docker.com/v2/repositories/gitea/gitea/tags/28.3.0-rootless
const DEFAULT_IMAGE =
  'docker.io/gitea/gitea:28.3.0-rootless@sha256:40c5a68a0463c0940e1ae32626c8300dd0572f3558e390073ad8379ca67c0e1d';

// Gitea rootless runs as UID 1000 (git user).
// Source: https://raw.githubusercontent.com/go-gitea/gitea/v28.3.0/Dockerfile.rootless
const RUN_AS = 1000;

// Gitea rootless data and config directories.
// Source: https://docs.gitea.com/installation/install-with-docker-rootless
const DATA_MOUNT = '/var/lib/gitea';
const CONFIG_MOUNT = '/etc/gitea';

// Gitea Actions runner (gitea/runner, formerly act_runner): every job runs as its own pod in
// namespace gitea-ci, without a Docker daemon (job pods, docs/kubernetes.md of gitea/runner v6.2.1).
// Source: https://hub.docker.com/v2/repositories/gitea/runner/tags (6.2.1, 2026-12-16)
const RUNNER_IMAGE =
  'docker.io/gitea/runner:6.2.1@sha256:cb9bf40fc1909f1443920a6970ebfa084a1285f2df0cbef884018a373ef0bbf0';
const CI_NAMESPACE = 'gitea-ci';
// Zitadel OIDC client for Gitea, written by the zitadel configure Job (apps/zitadel); until it
// exists, Gitea starts without the Zitadel sign-in.
const OIDC_SECRET = 'gitea-oidc';
// Only people with this Zitadel role (groups claim, apps/zitadel README "App sign-in") may sign in.
const SIGN_IN_ROLE = 'developers';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const cfg = new pulumi.Config(APP_NAME);
const homelabStack = new pulumi.StackReference(cfg.require('homelabStack'));
const domain = homelabStack.getOutput('domain') as pulumi.Output<string>;
const homelab = createHomelabContextFromStack(homelabStack);

const image = cfg.get('image') ?? DEFAULT_IMAGE;

// ---------------------------------------------------------------------------
// Namespace: created here, with the CI's deployer rights (createAppNamespace).
// ---------------------------------------------------------------------------

const { namespace: ns } = createAppNamespace(APP_NAME);

const labels = { app: APP_NAME };

// ---------------------------------------------------------------------------
// Database: CloudNativePG-managed PostgreSQL
// ---------------------------------------------------------------------------

const db = new PostgresInstance(`${APP_NAME}-db`, {
  namespace: ns,
  databaseName: APP_NAME,
  storageSize: '5Gi',
});

// ---------------------------------------------------------------------------
// PVC for persistent data (GITEA_WORK_DIR = /var/lib/gitea)
// ---------------------------------------------------------------------------

const DATA_CLAIM = `${APP_NAME}-data`;

new k8s.core.v1.PersistentVolumeClaim(DATA_CLAIM, {
  metadata: { name: DATA_CLAIM, namespace: ns.metadata.name, labels },
  spec: {
    accessModes: ['ReadWriteOnce'],
    storageClassName: 'longhorn-persistent',
    resources: { requests: { storage: '5Gi' } },
  },
});

// ---------------------------------------------------------------------------
// Deployment
// ---------------------------------------------------------------------------

// Gitea environment variables via GITEA__<section>__<KEY> convention.
// Source: https://docs.gitea.com/administration/config-cheat-sheet
// Database credentials use valueFrom to map PostgresInstance env vars
// (POSTGRES_USER, POSTGRES_PASSWORD) to the GITEA__database__USER/PASSWD
// names Gitea reads (config cheat sheet, section database).
type GiteaEnvVar = { name: string; value?: string | pulumi.Output<string>; valueFrom?: { secretKeyRef: { name: pulumi.Input<string>; key: string } } };
// The env array includes valueFrom entries which the ExposedWebAppArgs type
// doesn't declare, but the underlying Pulumi Kubernetes provider supports.
// Runner registration token, shared by Gitea (GITEA_RUNNER_REGISTRATION_TOKEN, at least 32
// characters: services/actions/init.go, v28.3.0) and the runner in gitea-ci.
const runnerToken = new random.RandomPassword(`${APP_NAME}-runner-token`, { length: 48, special: false }).result;
const runnerTokenSecret = new k8s.core.v1.Secret(`${APP_NAME}-runner-token`, {
  metadata: { name: 'runner-token', namespace: ns.metadata.name, labels },
  stringData: { token: runnerToken },
});

const giteaEnv: GiteaEnvVar[] = [
  // Database — env vars map to GITEA__database__* which the Docker entrypoint
  // writes into /etc/gitea/app.ini on startup.
  { name: 'GITEA__database__DB_TYPE', value: 'postgres' },
  { name: 'GITEA__database__HOST', value: `${APP_NAME}-db-postgres-rw:5432` },
  { name: 'GITEA__database__NAME', value: APP_NAME },
  { name: 'GITEA__database__USER', valueFrom: { secretKeyRef: { name: db.credentialsSecretName, key: 'POSTGRES_USER' } } },
  { name: 'GITEA__database__PASSWD', valueFrom: { secretKeyRef: { name: db.credentialsSecretName, key: 'POSTGRES_PASSWORD' } } },
  // Server — ROOT_URL must match what the IngressRoute/HTTPRoute exposes.
  { name: 'GITEA__server__ROOT_URL', value: pulumi.interpolate`https://${APP_NAME}.${domain}` },
  { name: 'GITEA__server__DISABLE_SSH', value: 'true' },
  // Accounts come only from Zitadel (auto-registration on first sign-in); no sign-up form.
  // config cheat sheet: [service] ALLOW_ONLY_EXTERNAL_REGISTRATION, [oauth2_client].
  { name: 'GITEA__service__DISABLE_REGISTRATION', value: 'false' },
  { name: 'GITEA__service__ALLOW_ONLY_EXTERNAL_REGISTRATION', value: 'true' },
  { name: 'GITEA__service__SHOW_REGISTRATION_BUTTON', value: 'false' },
  { name: 'GITEA__oauth2_client__ENABLE_AUTO_REGISTRATION', value: 'true' },
  { name: 'GITEA__oauth2_client__USERNAME', value: 'preferred_username' },
  { name: 'GITEA__oauth2_client__OPENID_CONNECT_SCOPES', value: 'profile email' },
  // An existing local account (same e-mail) is linked only after its password is entered.
  { name: 'GITEA__oauth2_client__ACCOUNT_LINKING', value: 'login' },
  // Everyone signed in may create repositories and organizations (projects).
  { name: 'GITEA__service__DEFAULT_ALLOW_CREATE_ORGANIZATION', value: 'true' },
  // CI: Gitea Actions on, actions resolved from GitHub; container registry (packages) on.
  { name: 'GITEA__actions__ENABLED', value: 'true' },
  { name: 'GITEA__actions__DEFAULT_ACTIONS_URL', value: 'github' },
  { name: 'GITEA__packages__ENABLED', value: 'true' },
  { name: 'GITEA_RUNNER_REGISTRATION_TOKEN', valueFrom: { secretKeyRef: { name: runnerTokenSecret.metadata.name, key: 'token' } } },
  // Everything except the login page (and /api/healthz) requires an account, the API included:
  // no anonymous browsing of users or repositories (modules/setting/service.go, v28.3.0).
  { name: 'GITEA__service__REQUIRE_SIGNIN_VIEW', value: 'true' },
  // Lock the first-run installer immediately — prevents anyone from creating an admin.
  { name: 'GITEA__security__INSTALL_LOCK', value: 'true' },
];

// The Zitadel sign-in source, created or updated before Gitea starts (gitea admin auth
// add-oauth/update-oauth, cmd/admin_auth_oauth.go v28.3.0). The image's entrypoint first writes
// app.ini from the environment, then runs the script. Without the gitea-oidc Secret it does nothing.
const ssoScript = `set -eu
if [ -z "\${OIDC_CLIENT_ID:-}" ]; then echo "sso: no ${OIDC_SECRET} Secret yet, Zitadel sign-in not configured"; exit 0; fi
g() { gitea -c "$GITEA_APP_INI" "$@"; }
id=$(g admin auth list --vertical-bars | awk -F'|' '$2 ~ /^ *zitadel *$/ {gsub(/ /, "", $1); print $1}')
set -- --name zitadel --provider openidConnect --key "$OIDC_CLIENT_ID" --secret "$OIDC_CLIENT_SECRET" \\
  --auto-discover-url "https://id.$HOMELAB_DOMAIN/.well-known/openid-configuration" \\
  --scopes openid --scopes profile --scopes email \\
  --group-claim-name groups --required-claim-name groups --required-claim-value ${SIGN_IN_ROLE}
if [ -n "$id" ]; then g admin auth update-oauth --id "$id" "$@"; echo "sso: zitadel source $id updated"
else g admin auth add-oauth "$@"; echo "sso: zitadel source added"; fi
`;
const restrictedContainer = {
  allowPrivilegeEscalation: false,
  capabilities: { drop: ['ALL'] },
  runAsNonRoot: true,
  seccompProfile: { type: 'RuntimeDefault' },
};
const ssoInit = {
  name: 'configure-sso',
  image,
  command: ['/usr/local/bin/docker-entrypoint.sh', 'sh', '-c', ssoScript],
  env: [
    ...giteaEnv,
    { name: 'HOMELAB_DOMAIN', value: domain },
    { name: 'OIDC_CLIENT_ID', valueFrom: { secretKeyRef: { name: OIDC_SECRET, key: 'client-id', optional: true } } },
    { name: 'OIDC_CLIENT_SECRET', valueFrom: { secretKeyRef: { name: OIDC_SECRET, key: 'client-secret', optional: true } } },
  ],
  volumeMounts: [
    { name: 'data', mountPath: DATA_MOUNT },
    { name: 'data', mountPath: CONFIG_MOUNT },
  ],
  securityContext: restrictedContainer,
};

const app = homelab.createExposedWebApp(
  APP_NAME,
  {
    namespace: ns,
    image,
    domain: pulumi.interpolate`${APP_NAME}.${domain}`,
    port: APP_PORT,
    replicas: 1,
    // One writer: the data volume is ReadWriteOnce and Gitea locks its queue database in it, so a
    // rolling update (new pod next to the old one) crash-loops with "unable to lock level db".
    strategy: 'Recreate',
    auth: AuthType.NONE, // No auth — Gitea's own accounts; owner creates admin after deploy.
    securityContext: { runAsUser: RUN_AS, runAsGroup: RUN_AS, fsGroup: RUN_AS },
    env: giteaEnv as any,
    initContainers: [ssoInit],
    // Storage: PVC mounted at data and config directories.
    // Both /var/lib/gitea and /etc/gitea are VOLUMEs in Dockerfile.rootless;
    // the rootless docker-compose docs mount them as separate volumes.
    extraVolumes: [{ name: 'data', persistentVolumeClaim: { claimName: DATA_CLAIM } }],
    extraVolumeMounts: [
      { name: 'data', mountPath: DATA_MOUNT },
      { name: 'data', mountPath: CONFIG_MOUNT },
    ],
    probes: {
      readinessProbe: {
        httpGet: { path: '/api/healthz', port: APP_PORT },
        initialDelaySeconds: 10,
        periodSeconds: 10,
      },
      livenessProbe: {
        httpGet: { path: '/api/healthz', port: APP_PORT },
        initialDelaySeconds: 30,
        periodSeconds: 30,
      },
    },
    tags: ['gitea', 'git'],
  },
  { dependsOn: [ns] },
);

// ---------------------------------------------------------------------------
// NodePort for SSH-disabled but still needed internal SSH (port 2222 in container)
// Gitea's builtin SSH server listens on 2222 in the rootless image.
// Owner accesses Gitea from host via the NodePort for SSH git operations if needed.
// We expose only HTTP (3000) through NodePort 30300 as requested.
// ---------------------------------------------------------------------------

new k8s.core.v1.Service(
  `${APP_NAME}-nodeport`,
  {
    metadata: { name: `${APP_NAME}-nodeport`, namespace: ns.metadata.name, labels },
    spec: {
      type: 'NodePort',
      selector: app.deployment.spec.selector.matchLabels,
      ports: [
        { name: 'http', port: APP_PORT, targetPort: APP_PORT, nodePort: 30300 },
      ],
    },
  },
  { dependsOn: [app.deployment] },
);

// ---------------------------------------------------------------------------
// CI runner: gitea/runner with job pods in its own namespace (pod security restricted).
// Each job is a pod from the label's image; no Docker daemon, no privileged container; job pods
// mount no service-account token (docs/kubernetes.md, gitea/runner v6.2.1). Isolation is that of
// containers on this node: for our own repositories, not for untrusted code (MicroVMs later).
// ---------------------------------------------------------------------------

const { namespace: ciNs } = createAppNamespace(CI_NAMESPACE);
const ciLabels = { app: 'gitea-runner' };

const ciToken = new k8s.core.v1.Secret('gitea-ci-runner-token', {
  metadata: { name: 'runner-token', namespace: ciNs.metadata.name, labels: ciLabels },
  stringData: { token: runnerToken },
});

const ciAccount = new k8s.core.v1.ServiceAccount('gitea-runner', {
  metadata: { name: 'runner', namespace: ciNs.metadata.name, labels: ciLabels },
});
// The runner's rights over its job pods (examples/kubernetes/kubernetes-pods.yaml, v6.2.1).
const ciRole = new k8s.rbac.v1.Role('gitea-runner', {
  metadata: { name: 'runner', namespace: ciNs.metadata.name, labels: ciLabels },
  rules: [
    { apiGroups: [''], resources: ['pods'], verbs: ['create', 'get', 'list', 'delete'] },
    { apiGroups: [''], resources: ['pods/exec'], verbs: ['create', 'get'] },
    { apiGroups: [''], resources: ['pods/log'], verbs: ['get'] },
    { apiGroups: [''], resources: ['secrets'], verbs: ['create', 'delete'] },
  ],
});
const ciBinding = new k8s.rbac.v1.RoleBinding('gitea-runner', {
  metadata: { name: 'runner', namespace: ciNs.metadata.name, labels: ciLabels },
  roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: ciRole.metadata.name },
  subjects: [{ kind: 'ServiceAccount', name: ciAccount.metadata.name, namespace: CI_NAMESPACE }],
});

// Job pods must pass pod security "restricted": non-root, RuntimeDefault seccomp, no capabilities.
// Jobs therefore run as uid 1000 with HOME in the (writable) workspace volume.
const jobContainer = {
  securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } },
  env: [{ name: 'HOME', value: '/tmp' }],
  resources: { requests: { cpu: '100m', memory: '256Mi' }, limits: { cpu: '2', memory: '4Gi' } },
};
const runnerLabels = [
  'ubuntu-latest:kubernetes://docker.gitea.com/runner-images:ubuntu-latest',
  'node-24:kubernetes://docker.io/library/node:24-bookworm',
];
const runnerConfig = {
  log: { level: 'info' },
  runner: { file: '/data/.runner', capacity: 2, timeout: '1h', labels: runnerLabels },
  cache: { enabled: false },
  kubernetes: {
    namespace: CI_NAMESPACE,
    pod_template: {
      spec: {
        securityContext: {
          runAsNonRoot: true,
          runAsUser: 1000,
          runAsGroup: 1000,
          fsGroup: 1000,
          seccompProfile: { type: 'RuntimeDefault' },
        },
        volumes: [{ name: 'tmp', emptyDir: { sizeLimit: '2Gi' } }],
        containers: [
          { name: 'job', ...jobContainer, volumeMounts: [{ name: 'tmp', mountPath: '/tmp' }] },
          { name: '$services', ...jobContainer },
        ],
      },
    },
  },
};
const ciConfig = new k8s.core.v1.ConfigMap('gitea-runner-config', {
  metadata: { name: 'runner-config', namespace: ciNs.metadata.name, labels: ciLabels },
  data: { 'config.yaml': JSON.stringify(runnerConfig, null, 2) },
});

new k8s.apps.v1.StatefulSet(
  'gitea-runner',
  {
    metadata: { name: 'runner', namespace: ciNs.metadata.name, labels: ciLabels },
    spec: {
      serviceName: 'runner',
      replicas: 1,
      selector: { matchLabels: ciLabels },
      template: {
        metadata: {
          labels: ciLabels,
          // A changed config restarts the runner.
          annotations: { 'homelab/config': ciConfig.data.apply((d) => String(d['config.yaml'].length)) },
        },
        spec: {
          serviceAccountName: ciAccount.metadata.name,
          enableServiceLinks: false,
          terminationGracePeriodSeconds: 60,
          securityContext: {
            runAsNonRoot: true,
            runAsUser: 1000,
            runAsGroup: 1000,
            fsGroup: 1000,
            seccompProfile: { type: 'RuntimeDefault' },
          },
          containers: [
            {
              name: 'runner',
              image: RUNNER_IMAGE,
              env: [
                // In-cluster address of Gitea (ExposedWebApp Service, port 80).
                { name: 'GITEA_INSTANCE_URL', value: 'http://gitea.gitea.svc.cluster.local' },
                { name: 'GITEA_RUNNER_REGISTRATION_TOKEN', valueFrom: { secretKeyRef: { name: ciToken.metadata.name, key: 'token' } } },
                { name: 'GITEA_RUNNER_NAME', value: 'homelab-k8s' },
                { name: 'GITEA_RUNNER_LABELS', value: runnerLabels.join(',') },
                { name: 'CONFIG_FILE', value: '/config/config.yaml' },
                { name: 'HOME', value: '/data' },
              ],
              securityContext: restrictedContainer,
              resources: { requests: { cpu: '20m', memory: '64Mi' }, limits: { memory: '256Mi' } },
              volumeMounts: [
                { name: 'data', mountPath: '/data' },
                { name: 'config', mountPath: '/config', readOnly: true },
              ],
            },
          ],
          volumes: [{ name: 'config', configMap: { name: ciConfig.metadata.name } }],
        },
      },
      volumeClaimTemplates: [
        {
          metadata: { name: 'data' },
          spec: {
            accessModes: ['ReadWriteOnce'],
            storageClassName: 'longhorn-uncritical',
            resources: { requests: { storage: '1Gi' } },
          },
        },
      ],
    },
  },
  { dependsOn: [ciBinding, app.deployment] },
);

// ---------------------------------------------------------------------------
// Platform smoke test: a non-admin user ci-smoke gets repository platform-smoke with workflow
// smoke/smoke.yml; the Job waits for the runner to finish it and logs "SMOKE OK" or "SMOKE FAILED"
// (kubectl -n gitea logs job/<name>). Runs again when the scripts or SMOKE_REVISION change. The
// deploy does not wait for it (skipAwait), so a failing test does not block deploys.
// ---------------------------------------------------------------------------

const SMOKE_REVISION = 1;
const smokeDir = path.join(__dirname, '..', 'smoke');
const smokeFiles = {
  'smoke.sh': readFileSync(path.join(smokeDir, 'smoke.sh'), 'utf8'),
  'smoke.yml': readFileSync(path.join(smokeDir, 'smoke.yml'), 'utf8'),
};
const smokeHash = createHash('sha256')
  .update(`${SMOKE_REVISION}\n${smokeFiles['smoke.sh']}\n${smokeFiles['smoke.yml']}`)
  .digest('hex')
  .slice(0, 8);
const smokeConfig = new k8s.core.v1.ConfigMap('gitea-platform-smoke', {
  metadata: { name: `gitea-platform-smoke-${smokeHash}`, namespace: ns.metadata.name, labels },
  data: smokeFiles,
});
new k8s.batch.v1.Job(
  'gitea-platform-smoke',
  {
    metadata: {
      name: `gitea-platform-smoke-${smokeHash}`,
      namespace: ns.metadata.name,
      labels,
      annotations: { 'pulumi.com/skipAwait': 'true' },
    },
    spec: {
      backoffLimit: 0,
      ttlSecondsAfterFinished: 7 * 24 * 3600,
      template: {
        spec: {
          restartPolicy: 'Never',
          enableServiceLinks: false,
          securityContext: { runAsUser: RUN_AS, runAsGroup: RUN_AS, fsGroup: RUN_AS, runAsNonRoot: true },
          containers: [
            {
              name: 'smoke',
              image,
              command: ['/usr/local/bin/docker-entrypoint.sh', 'sh', '/smoke/smoke.sh'],
              env: giteaEnv,
              securityContext: restrictedContainer,
              volumeMounts: [
                { name: 'data', mountPath: DATA_MOUNT },
                { name: 'data', mountPath: CONFIG_MOUNT },
                { name: 'smoke', mountPath: '/smoke', readOnly: true },
              ],
            },
          ],
          volumes: [
            { name: 'data', persistentVolumeClaim: { claimName: DATA_CLAIM } },
            { name: 'smoke', configMap: { name: smokeConfig.metadata.name } },
          ],
        },
      },
    },
  },
  { dependsOn: [app.deployment], deleteBeforeReplace: true },
);

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

export const url = pulumi.interpolate`https://${APP_NAME}.${domain}`;
export const namespace = APP_NAME;
