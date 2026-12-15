import { createHash } from 'node:crypto';
import * as k8s from '@pulumi/kubernetes';
import * as pulumi from '@pulumi/pulumi';
import {
  AuthType,
  createAppNamespace,
  createHomelabContextFromStack,
  PostgresInstance,
} from '@mrsimpson/homelab-core-components';
import { gatewayConfig, routerModels } from './config';

// LiteLLM: one OpenAI-compatible endpoint for the local-ai router and OpenRouter, with virtual keys
// and budgets per client (owner, 2026-12-15). Admin UI at https://litellm.<domain> behind OAuth2-Proxy
// (group developers); the API only inside the cluster (Service litellm, port 80) and on flinker via
// NodePort 30400. Sources: README.md, "## Upstream facts".

const APP_NAME = 'litellm';
const PORT = 4000;
const NODE_PORT = 30400;
const RUN_AS = 65532;

const DEFAULT_IMAGE =
  'ghcr.io/berriai/litellm:v1.113.5@sha256:929120feb76d45552a9514f1b22a30a18d1ba1fbd0518a70dae63be5dc956759';

const cfg = new pulumi.Config(APP_NAME);
const homelabStack = new pulumi.StackReference(cfg.require('homelabStack'));
const domain = homelabStack.getOutput('domain') as pulumi.Output<string>;
const homelab = createHomelabContextFromStack(homelabStack);
const image = cfg.get('image') ?? DEFAULT_IMAGE;
const routerBaseUrl = cfg.get('routerBaseUrl') ?? 'http://flinker:8080/v1';
const excludeModels = (cfg.get('excludeModels') ?? 'bge-m3').split(',').filter(Boolean);

const { namespace: ns } = createAppNamespace(APP_NAME);

// Keys, budgets and spend live in Postgres; without a database LiteLLM has no virtual keys.
const db = new PostgresInstance(`${APP_NAME}-db`, {
  namespace: ns,
  databaseName: APP_NAME,
  storageSize: '5Gi',
});

// Master key (admin), salt key (encrypts provider credentials stored in the database) and the
// OpenRouter key, from Pulumi ESC; the keys of the secret are the variables LiteLLM reads.
const secrets = new k8s.apiextensions.CustomResource(`${APP_NAME}-secrets`, {
  apiVersion: 'external-secrets.io/v1beta1',
  kind: 'ExternalSecret',
  metadata: { name: `${APP_NAME}-secrets`, namespace: ns.metadata.name },
  spec: {
    refreshInterval: '1h',
    secretStoreRef: { name: 'pulumi-esc', kind: 'ClusterSecretStore' },
    target: { name: `${APP_NAME}-secrets`, creationPolicy: 'Owner' },
    data: [
      { secretKey: 'LITELLM_MASTER_KEY', remoteRef: { key: 'litellmMasterKey' } },
      { secretKey: 'LITELLM_SALT_KEY', remoteRef: { key: 'litellmSaltKey' } },
      { secretKey: 'OPENROUTER_API_KEY', remoteRef: { key: 'openrouterApiKey' } },
    ],
  },
}, { dependsOn: [ns] });

// The router's chat models, read at deploy time: a new router model appears after the next deploy.
const models = routerModels(routerBaseUrl, excludeModels);
const configYaml = pulumi.output(models).apply((m) => JSON.stringify(gatewayConfig(routerBaseUrl, m), null, 2));

const configMap = new k8s.core.v1.ConfigMap(`${APP_NAME}-config`, {
  metadata: { name: `${APP_NAME}-config`, namespace: ns.metadata.name },
  data: { 'config.yaml': configYaml },
}, { dependsOn: [ns] });

const app = homelab.createExposedWebApp(APP_NAME, {
  namespace: ns,
  image,
  domain: pulumi.interpolate`${APP_NAME}.${domain}`,
  port: PORT,
  auth: AuthType.OAUTH2_PROXY,
  oauth2Proxy: { group: 'developers' },
  enableServiceLinks: false,
  args: ['--config', '/app/config/config.yaml', '--port', String(PORT)],
  securityContext: { runAsUser: RUN_AS, runAsGroup: RUN_AS, fsGroup: RUN_AS },
  envFrom: [{ secretRef: { name: `${APP_NAME}-secrets` } }, { secretRef: { name: db.credentialsSecretName } }],
  // Restarts the pod when the model list changes.
  env: [{ name: 'CONFIG_HASH', value: configYaml.apply((c) => createHash('sha256').update(c).digest('hex').slice(0, 16)) }],
  resources: { requests: { cpu: '100m', memory: '512Mi' }, limits: { cpu: '2', memory: '2Gi' } },
  probes: {
    readinessProbe: { httpGet: { path: '/health/readiness', port: PORT }, initialDelaySeconds: 20, periodSeconds: 10 },
    livenessProbe: { httpGet: { path: '/health/liveliness', port: PORT }, initialDelaySeconds: 60, periodSeconds: 30 },
  },
  extraVolumes: [{ name: 'config', configMap: { name: `${APP_NAME}-config` } }],
  extraVolumeMounts: [{ name: 'config', mountPath: '/app/config', readOnly: true }],
  tags: ['ai', 'tools'],
}, { dependsOn: [secrets, configMap, db] });

// The API for clients on flinker (the coder account): NodePort, no OAuth; LiteLLM checks the key.
new k8s.core.v1.Service(`${APP_NAME}-node`, {
  metadata: { name: `${APP_NAME}-node`, namespace: ns.metadata.name, labels: { app: APP_NAME } },
  spec: {
    type: 'NodePort',
    selector: { app: APP_NAME },
    ports: [{ name: 'api', port: PORT, targetPort: PORT, nodePort: NODE_PORT, protocol: 'TCP' }],
  },
}, { dependsOn: [ns, app] });

export const url = pulumi.interpolate`https://${APP_NAME}.${domain}`;
export const apiInCluster = `http://${APP_NAME}.${APP_NAME}.svc.cluster.local/v1`;
export const apiOnFlinker = `http://127.0.0.1:${NODE_PORT}/v1`;
export const namespace = APP_NAME;
