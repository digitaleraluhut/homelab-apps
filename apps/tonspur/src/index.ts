import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import * as path from 'node:path';
import * as k8s from '@pulumi/kubernetes';
import * as pulumi from '@pulumi/pulumi';
import {
  AuthType,
  createAppNamespace,
  createHomelabContextFromStack,
} from '@mrsimpson/homelab-core-components';

// ---------------------------------------------------------------------------
// Tonspur: audio-only Spotify web player (PKCE + Web Playback SDK).
// Plain HTML/CSS/JS served directly from a ConfigMap by pinned nginx-unprivileged.
// Sources: README.md, "## Upstream facts".
// ---------------------------------------------------------------------------

const APP_NAME = 'tonspur';
const NAMESPACE = APP_NAME;
const APP_PORT = 8080;
// nginxinc/nginx-unprivileged runs as UID/GID 101 (nginx).
const RUN_AS = 101;
// Keep ConfigMap well below Kubernetes's 1 MiB etcd object limit.
const MAX_WEB_BYTES = 512 * 1024;

// Multi-arch index digest for nginxinc/nginx-unprivileged:1.31.7-alpine (same as apps/wiki).
const DEFAULT_NGINX_IMAGE =
  'docker.io/nginxinc/nginx-unprivileged:1.31.7-alpine@sha256:b5047b9b76845eac124358373c6852377c52e4b05834a47647e955dd91cb8f1e';

const DEFAULT_ACCOUNTS_BASE = 'https://accounts.spotify.com';
const DEFAULT_API_BASE = 'https://api.spotify.com/v1';
const DEFAULT_SDK_URL = 'https://sdk.scdn.co/spotify-player.js';

const WEB_DIR = path.join(__dirname, '..', 'web');

function loadWebFiles(dir: string): Record<string, string> {
  const entries = readdirSync(dir).sort();
  const files: Record<string, string> = {};
  let totalBytes = 0;

  for (const name of entries) {
    const full = path.join(dir, name);
    if (!statSync(full).isFile()) {
      throw new Error(`apps/tonspur/web must be flat (ConfigMap keys cannot contain '/'): found ${name}`);
    }
    if (!/^[-._a-zA-Z0-9]+$/.test(name)) {
      throw new Error(`Invalid ConfigMap key in apps/tonspur/web: ${name}`);
    }
    const content = readFileSync(full, 'utf8');
    totalBytes += Buffer.byteLength(content, 'utf8');
    files[name] = content;
  }

  if (totalBytes > MAX_WEB_BYTES) {
    throw new Error(`apps/tonspur/web total size (${totalBytes} B) exceeds ${MAX_WEB_BYTES} B safety limit`);
  }

  return files;
}

const CSP = [
  "default-src 'self'",
  "script-src 'self' https://sdk.scdn.co",
  "frame-src https://sdk.scdn.co",
  "style-src 'self'",
  "img-src 'self' https://i.scdn.co https://*.scdn.co https://*.spotifycdn.com data:",
  "connect-src 'self' https://accounts.spotify.com https://api.spotify.com",
  "media-src 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
].join('; ');

const NGINX_CONF = `worker_processes 1;
pid /tmp/nginx.pid;
error_log /dev/stderr warn;
events { worker_connections 256; }
http {
  include /etc/nginx/mime.types;
  default_type application/octet-stream;
  access_log off;
  sendfile on;
  gzip on;
  gzip_types text/css application/javascript application/json image/svg+xml text/plain;
  client_body_temp_path /tmp/client_temp;
  proxy_temp_path /tmp/proxy_temp;
  fastcgi_temp_path /tmp/fastcgi_temp;
  uwsgi_temp_path /tmp/uwsgi_temp;
  scgi_temp_path /tmp/scgi_temp;
  server {
    listen ${APP_PORT};
    server_tokens off;
    root /usr/share/nginx/html;
    index index.html;
    add_header X-Content-Type-Options nosniff always;
    add_header Referrer-Policy strict-origin-when-cross-origin always;
    add_header X-Frame-Options DENY always;
    add_header Content-Security-Policy "${CSP}" always;
    # Revalidate every file on each load: a browser that mixed a cached app.js with a newer
    # index.html broke after an update (Safari, 2026-12-21). ETags keep the checks cheap.
    add_header Cache-Control "no-cache" always;
    location = /healthz { access_log off; default_type text/plain; return 200 "ok\\n"; }
    location = /config.json {
      add_header X-Content-Type-Options nosniff always;
      add_header Referrer-Policy strict-origin-when-cross-origin always;
      add_header X-Frame-Options DENY always;
      add_header Content-Security-Policy "${CSP}" always;
      add_header Cache-Control "no-store" always;
      try_files $uri =404;
    }
    # Missing static assets must return 404 instead of falling back to index.html.
    location ~* \\.(?:js|mjs|css|json|map|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|webmanifest)$ { try_files $uri =404; }
    # Unknown navigation paths (including deep links or .html paths) serve the SPA shell with 200.
    location / { try_files $uri /index.html; }
  }
}
`;

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const cfg = new pulumi.Config(APP_NAME);
const homelabStack = new pulumi.StackReference(cfg.require('homelabStack'));
const domain = homelabStack.getOutput('domain') as pulumi.Output<string>;
const homelab = createHomelabContextFromStack(homelabStack);

const spotifyClientId = cfg.require('spotifyClientId');
const domainPrefix = cfg.get('domainPrefix') ?? APP_NAME;
const nginxImage = cfg.get('nginxImage') ?? DEFAULT_NGINX_IMAGE;
const accountsBase = cfg.get('accountsBase') ?? DEFAULT_ACCOUNTS_BASE;
const apiBase = cfg.get('apiBase') ?? DEFAULT_API_BASE;
const sdkUrl = cfg.get('sdkUrl') ?? DEFAULT_SDK_URL;
const appDomain = pulumi.interpolate`${domainPrefix}.${domain}`;

// ---------------------------------------------------------------------------
// Namespace: created here, with the CI's deployer rights (createAppNamespace).
// ---------------------------------------------------------------------------

const { namespace: ns } = createAppNamespace(NAMESPACE);

const labels = { app: APP_NAME };

// ---------------------------------------------------------------------------
// ConfigMaps: nginx.conf + static web files & runtime config.json
// ---------------------------------------------------------------------------

const nginxHash = createHash('sha256').update(NGINX_CONF).digest('hex').slice(0, 8);
const nginxConf = new k8s.core.v1.ConfigMap(
  `${APP_NAME}-nginx`,
  {
    metadata: { name: `${APP_NAME}-nginx-${nginxHash}`, namespace: ns.metadata.name, labels },
    data: { 'nginx.conf': NGINX_CONF },
  },
  { dependsOn: [ns] },
);

// Every release gets its own URLs (?v=<hash of the web files>) for the stylesheet, the entry module and
// the modules it imports: a browser or CDN that still holds an older file can never combine it with a
// newer index.html (Cloudflare sets a 4-hour browser cache on .js and .css).
function versionWebFiles(files: Record<string, string>): Record<string, string> {
  const version = createHash('sha256').update(JSON.stringify(files)).digest('hex').slice(0, 12);
  const out: Record<string, string> = {};
  for (const [name, content] of Object.entries(files)) {
    if (name === 'index.html') {
      out[name] = content.replace(/(src|href)="\/([\w.-]+\.(?:js|css))"/g, `$1="/$2?v=${version}"`);
    } else if (name.endsWith('.js')) {
      out[name] = content.replace(/(from\s+['"]\.\/[\w.-]+\.js)(['"])/g, `$1?v=${version}$2`);
    } else {
      out[name] = content;
    }
  }
  return out;
}

const webFiles = versionWebFiles(loadWebFiles(WEB_DIR));
const configJson = appDomain.apply(
  (d) =>
    JSON.stringify(
      {
        clientId: spotifyClientId,
        redirectUri: `https://${d}/callback`,
        accountsBase,
        apiBase,
        sdkUrl,
      },
      null,
      2,
    ) + '\n',
);

const webConfigMapName = configJson.apply((cfgJson) => {
  const hash = createHash('sha256')
    .update(JSON.stringify({ ...webFiles, 'config.json': cfgJson }))
    .digest('hex')
    .slice(0, 8);
  return `${APP_NAME}-web-${hash}`;
});

const webConfigMapData: Record<string, pulumi.Input<string>> = {
  ...webFiles,
  'config.json': configJson,
};

const webConfigMap = new k8s.core.v1.ConfigMap(
  `${APP_NAME}-web`,
  {
    metadata: { name: webConfigMapName, namespace: ns.metadata.name, labels },
    data: webConfigMapData,
  },
  { dependsOn: [ns] },
);

// Ensure readOnlyRootFilesystem: true is set on the main container even if ExposedWebApp
// does not expose that field in its securityContext option.
const enforceReadOnlyRootFs: pulumi.ResourceTransformation = (args) => {
  if (args.type !== 'kubernetes:apps/v1:Deployment') return undefined;
  const props = { ...args.props };
  props.spec = pulumi.output(props.spec).apply((spec: Record<string, any>) => {
    const containers = spec?.template?.spec?.containers;
    if (!Array.isArray(containers)) return spec;
    return {
      ...spec,
      template: {
        ...spec.template,
        spec: {
          ...spec.template.spec,
          containers: containers.map((c: Record<string, any>) => ({
            ...c,
            securityContext: {
              ...(c.securityContext ?? {}),
              readOnlyRootFilesystem: true,
            },
          })),
        },
      },
    };
  });
  return { props, opts: args.opts };
};

// ---------------------------------------------------------------------------
// App: unprivileged nginx serving the static SPA from ConfigMap, AuthType.NONE
// ---------------------------------------------------------------------------

export const app = homelab.createExposedWebApp(
  APP_NAME,
  {
    namespace: ns,
    image: nginxImage,
    domain: appDomain,
    port: APP_PORT,
    replicas: 1,
    // Spotify OAuth (PKCE) is the only login; no oauth2-proxy in front.
    auth: AuthType.NONE,
    enableServiceLinks: false,
    command: ['nginx', '-g', 'daemon off;'],
    securityContext: { runAsUser: RUN_AS, runAsGroup: RUN_AS, fsGroup: RUN_AS },
    resources: {
      requests: { cpu: '10m', memory: '16Mi' },
      limits: { cpu: '200m', memory: '64Mi' },
    },
    probes: {
      readinessProbe: {
        httpGet: { path: '/healthz', port: APP_PORT },
        initialDelaySeconds: 2,
        periodSeconds: 10,
      },
      livenessProbe: {
        httpGet: { path: '/healthz', port: APP_PORT },
        initialDelaySeconds: 5,
        periodSeconds: 30,
      },
    },
    extraVolumes: [
      { name: 'tmp', emptyDir: { sizeLimit: '32Mi' } },
      { name: 'nginx-cache', emptyDir: { sizeLimit: '32Mi' } },
      { name: 'nginx-conf', configMap: { name: nginxConf.metadata.name } },
      { name: 'web', configMap: { name: webConfigMap.metadata.name } },
    ],
    extraVolumeMounts: [
      { name: 'tmp', mountPath: '/tmp' },
      { name: 'nginx-cache', mountPath: '/var/cache/nginx' },
      { name: 'nginx-conf', mountPath: '/etc/nginx/nginx.conf', subPath: 'nginx.conf', readOnly: true },
      { name: 'web', mountPath: '/usr/share/nginx/html', readOnly: true },
    ],
    tags: ['music', 'audio'],
  },
  {
    dependsOn: [nginxConf, webConfigMap],
    transformations: [enforceReadOnlyRootFs],
  },
);

export const url = pulumi.interpolate`https://${appDomain}`;
export const namespace = NAMESPACE;
