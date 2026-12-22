import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

// Renders the Pulumi program with mocks (the same renderer CI's data-loss check uses) and
// verifies the rendered Kubernetes resources against the contract in README.md.
const root = path.resolve(__dirname, '../../..');
const webDir = path.resolve(__dirname, '../web');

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
const webConfigMap = ofType('core/v1:ConfigMap').find((c) => c.name === 'tonspur-web')!.inputs;
const nginxConfigMap = ofType('core/v1:ConfigMap').find((c) => c.name === 'tonspur-nginx')!.inputs;

describe('tonspur rendered resources', () => {
  it('lives in its own pod-security restricted namespace', () => {
    const ns = ofType('core/v1:Namespace').find((n) => n.name === 'tonspur-ns');
    expect(ns?.inputs.metadata.labels['pod-security.kubernetes.io/enforce']).toBe('restricted');
  });

  it('pins nginx-unprivileged by tag and sha256 digest', () => {
    expect(app.image).toMatch(
      /^docker\.io\/nginxinc\/nginx-unprivileged:1\.31\.7-alpine@sha256:[0-9a-f]{64}$/,
    );
  });

  it('packages every file in apps/tonspur/web plus config.json into the ConfigMap (well under 1 MiB)', () => {
    const diskFiles = readdirSync(webDir).sort();
    // Each release references its files with one version (?v=<hash>), so no cache mixes releases;
    // apart from that the served files are the files on disk.
    const html = webConfigMap.data['index.html'];
    const version = html.match(/src="\/app\.js\?v=([0-9a-f]{12})"/)?.[1];
    expect(version).toBeTruthy();
    expect(html).toContain(`href="/styles.css?v=${version}"`);
    const unversion = (text: string) => text.split(`?v=${version}`).join('');
    for (const file of diskFiles) {
      expect(unversion(webConfigMap.data[file])).toBe(readFileSync(path.join(webDir, file), 'utf8'));
      if (file.endsWith('.js')) {
        const imports = [...webConfigMap.data[file].matchAll(/from\s+['"](\.\/[^'"]+)['"]/g)].map((m) => m[1]);
        for (const spec of imports) expect(spec).toMatch(new RegExp(`\\.js\\?v=${version}$`));
      }
    }

    const cfg = JSON.parse(webConfigMap.data['config.json']);
    // The client id is the stack's own value (Pulumi.dev.yaml); the contract is only that one is set.
    expect(cfg).toEqual({
      clientId: expect.stringMatching(/\S/),
      redirectUri: 'https://tonspur.example.org/callback',
      accountsBase: 'https://accounts.spotify.com',
      apiBase: 'https://api.spotify.com/v1',
      sdkUrl: 'https://sdk.scdn.co/spotify-player.js',
    });

    const totalBytes = Object.values(webConfigMap.data as Record<string, string>).reduce(
      (sum, v) => sum + Buffer.byteLength(v, 'utf8'),
      0,
    );
    expect(totalBytes).toBeLessThan(256 * 1024);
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
    expect(mountByPath('/usr/share/nginx/html')).toMatchObject({ readOnly: true });
    expect(mountByPath('/etc/nginx/nginx.conf')).toMatchObject({ subPath: 'nginx.conf', readOnly: true });
    expect(nginxConfigMap.data['nginx.conf']).toContain('listen 8080;');
    // Files are revalidated on every load, so an update never mixes old and new modules.
    expect(nginxConfigMap.data['nginx.conf']).toContain('add_header Cache-Control "no-cache" always;');
    expect(nginxConfigMap.data['nginx.conf']).toContain("script-src 'self' https://sdk.scdn.co");
    expect(nginxConfigMap.data['nginx.conf']).toContain('frame-src https://sdk.scdn.co');
    expect(nginxConfigMap.data['nginx.conf']).toContain(
      "connect-src 'self' https://accounts.spotify.com https://api.spotify.com",
    );
    expect(nginxConfigMap.data['nginx.conf']).toContain("media-src 'none'");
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

  it('serves index.html for unknown navigation paths while returning 404 for missing static assets and keeping security headers', () => {
    const conf: string = nginxConfigMap.data['nginx.conf'];
    // Navigation fallback serves the SPA shell with HTTP 200.
    expect(conf).toContain('location / { try_files $uri /index.html; }');
    // Real missing static assets (including .js like /config.js, .css, .json, images) must return 404,
    // while .html navigation paths are NOT matched by the asset regex so they fall back to /index.html.
    const assetLocMatch = conf.match(/location\s+~\*\s+([^\s{]+)\s*\{\s*try_files\s+\$uri\s+=404;\s*\}/);
    expect(assetLocMatch).toBeTruthy();
    const assetRe = new RegExp(assetLocMatch![1], 'i');
    expect(assetRe.test('/config.js')).toBe(true);
    expect(assetRe.test('/missing.css')).toBe(true);
    expect(assetRe.test('/favicon.ico')).toBe(true);
    expect(assetRe.test('/missing.json')).toBe(true);
    expect(assetRe.test('/track/abc123')).toBe(false);
    expect(assetRe.test('/embedded/index.html')).toBe(false);
    expect(assetRe.test('/callback')).toBe(false);

    // /config.json keeps no-store and all security headers (nginx does not inherit server add_header when location adds headers).
    const configLoc = conf.match(/location\s*=\s*\/config\.json\s*\{[\s\S]*?\}/)?.[0] || '';
    expect(configLoc).toContain('add_header Cache-Control "no-store" always;');
    expect(configLoc).toContain('add_header X-Content-Type-Options nosniff always;');
    expect(configLoc).toContain('add_header X-Frame-Options DENY always;');
    expect(configLoc).toContain('add_header Content-Security-Policy');
    expect(configLoc).toContain('try_files $uri =404;');

    // Web App Manifest defines root start_url and scope and is linked with a root-relative path.
    const manifest = JSON.parse(webConfigMap.data['manifest.json']);
    expect(manifest.start_url).toBe('/');
    expect(manifest.scope).toBe('/');
    expect(manifest.display).toBe('standalone');
    expect(webConfigMap.data['index.html']).toContain('href="/manifest.json"');
    expect(webConfigMap.data['index.html']).toMatch(/href="\/styles\.css\?v=[0-9a-f]{12}"/);
    expect(webConfigMap.data['index.html']).toMatch(/src="\/app\.js\?v=[0-9a-f]{12}"/);
  });
});
