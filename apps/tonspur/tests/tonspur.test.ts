import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

// Renders the Pulumi program with mocks (the same renderer CI's data-loss check uses) and
// verifies the rendered Kubernetes resources against the contract in README.md.
const root = path.resolve(__dirname, '../../..');

type Rendered = { urn: string; type: string; name: string; inputs: any };
const rendered: Rendered[] = JSON.parse(
  execFileSync('node', [path.join(root, '.github/scripts/render_app.cjs'), path.join(root, 'apps/tonspur')], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  }),
);

const ofType = (type: string) => rendered.filter((r) => r.type === `kubernetes:${type}`);
const deployment = ofType('apps/v1:Deployment').find((d) => d.inputs.metadata?.name === 'tonspur')!.inputs;
const pod = deployment.spec.template.spec;
const app = pod.containers.find((c: any) => c.name === 'app');
const configMap = ofType('core/v1:ConfigMap').find((c) => c.name === 'tonspur-config')!.inputs;

describe('tonspur rendered resources', () => {
  it('lives in its own pod-security restricted namespace', () => {
    const ns = ofType('core/v1:Namespace').find((n) => n.name === 'tonspur-ns');
    expect(ns?.inputs.metadata.labels['pod-security.kubernetes.io/enforce']).toBe('restricted');
  });

  it('pins the app image by version and sha256 digest', () => {
    expect(app.image).toMatch(/^ghcr\.io\/mrsimpson\/tonspur:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
  });

  it('provides config.json where the image expects it', () => {
    expect(JSON.parse(configMap.data['config.json'])).toEqual({
      // The client id is the stack's own value (Pulumi.dev.yaml); the contract is only that one is set.
      clientId: expect.stringMatching(/\S/),
      redirectUri: 'https://tonspur.example.org/callback',
      accountsBase: 'https://accounts.spotify.com',
      apiBase: 'https://api.spotify.com/v1',
      sdkUrl: 'https://sdk.scdn.co/spotify-player.js',
    });
    const volume = pod.volumes.find((v: any) => v.name === 'config');
    expect(volume.configMap.name).toBe(configMap.metadata.name);
    expect(app.volumeMounts.find((m: any) => m.name === 'config')).toMatchObject({
      mountPath: '/etc/tonspur',
      readOnly: true,
    });
  });

  it('satisfies pod-security restricted with readOnlyRootFilesystem, emptyDir temp/cache, and no service links', () => {
    expect(pod.enableServiceLinks).toBe(false);
    expect(pod.securityContext).toMatchObject({
      runAsUser: 101,
      runAsGroup: 101,
      fsGroup: 101,
    });
    expect(app.securityContext).toMatchObject({
      allowPrivilegeEscalation: false,
      runAsNonRoot: true,
      readOnlyRootFilesystem: true,
    });

    const volByName = (name: string) => pod.volumes.find((v: any) => v.name === name);
    const mountByPath = (mountPath: string) => app.volumeMounts.find((m: any) => m.mountPath === mountPath);

    expect(volByName('tmp')?.emptyDir).toBeDefined();
    expect(volByName('nginx-cache')?.emptyDir).toBeDefined();
    expect(mountByPath('/tmp')).toBeDefined();
    expect(mountByPath('/var/cache/nginx')).toBeDefined();
  });

  it('uses AuthType.NONE (no oauth2-proxy middleware in front of Spotify PKCE)', () => {
    const routes = rendered.filter((r) => /IngressRoute|HTTPRoute/i.test(r.type));
    expect(routes.length).toBeGreaterThan(0);
    for (const route of routes) {
      expect(JSON.stringify(route.inputs)).not.toMatch(/oauth2/i);
    }
  });

  it('probes /healthz on port 8080', () => {
    expect(app.ports[0].containerPort).toBe(8080);
    expect(app.readinessProbe.httpGet).toEqual({ path: '/healthz', port: 8080 });
    expect(app.livenessProbe.httpGet).toEqual({ path: '/healthz', port: 8080 });
  });
});
