import { createHash } from 'node:crypto';
import * as k8s from '@pulumi/kubernetes';
import * as pulumi from '@pulumi/pulumi';
import {
  AuthType,
  createAppNamespace,
  createHomelabContextFromStack,
} from '@mrsimpson/homelab-core-components';

// ---------------------------------------------------------------------------
// Tonspur: audio-only Spotify web player (PKCE + Web Playback SDK).
// The app itself (web files, nginx.conf, CSP) lives in https://github.com/mrsimpson/tonspur, which
// publishes the image; this stack deploys it and provides its runtime config.
// ---------------------------------------------------------------------------

const APP_NAME = 'tonspur';
const NAMESPACE = APP_NAME;
const APP_PORT = 8080;
// nginxinc/nginx-unprivileged runs as UID/GID 101 (nginx).
const RUN_AS = 101;
// Where the image expects config.json.
const CONFIG_DIR = '/etc/tonspur';

const DEFAULT_ACCOUNTS_BASE = 'https://accounts.spotify.com';
const DEFAULT_API_BASE = 'https://api.spotify.com/v1';
const DEFAULT_SDK_URL = 'https://sdk.scdn.co/spotify-player.js';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const cfg = new pulumi.Config(APP_NAME);
const homelabStack = new pulumi.StackReference(cfg.require('homelabStack'));
const domain = homelabStack.getOutput('domain') as pulumi.Output<string>;
const homelab = createHomelabContextFromStack(homelabStack);

const spotifyClientId = cfg.require('spotifyClientId');
const domainPrefix = cfg.get('domainPrefix') ?? APP_NAME;
const webImage = cfg.require('webImage');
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
// ConfigMap: runtime config.json
// ---------------------------------------------------------------------------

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

// A changed config gets a new ConfigMap name, so the pod is replaced.
const configMapName = configJson.apply(
  (json) => `${APP_NAME}-config-${createHash('sha256').update(json).digest('hex').slice(0, 8)}`,
);

const configMap = new k8s.core.v1.ConfigMap(
  `${APP_NAME}-config`,
  {
    metadata: { name: configMapName, namespace: ns.metadata.name, labels },
    data: { 'config.json': configJson },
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
// App: unprivileged nginx serving the static SPA, AuthType.NONE
// ---------------------------------------------------------------------------

export const app = homelab.createExposedWebApp(
  APP_NAME,
  {
    namespace: ns,
    image: webImage,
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
      { name: 'config', configMap: { name: configMap.metadata.name } },
    ],
    extraVolumeMounts: [
      { name: 'tmp', mountPath: '/tmp' },
      { name: 'nginx-cache', mountPath: '/var/cache/nginx' },
      { name: 'config', mountPath: CONFIG_DIR, readOnly: true },
    ],
    tags: ['music', 'audio'],
  },
  {
    dependsOn: [configMap],
    transformations: [enforceReadOnlyRootFs],
  },
);

export const url = pulumi.interpolate`https://${appDomain}`;
export const namespace = NAMESPACE;
