import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { gatewayConfig, routerModels } from '../src/config';

// Renders the program with mocks (the renderer CI's data-loss check uses) and checks it against the
// facts in README.md, "## Upstream facts".
const root = path.resolve(__dirname, '../../..');
type Rendered = { type: string; name: string; inputs: any };
const rendered: Rendered[] = JSON.parse(
  execFileSync('node', [path.join(root, '.github/scripts/render_app.cjs'), path.join(root, 'apps/litellm')], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  }),
);
const ofType = (type: string) => rendered.filter((r) => r.type === `kubernetes:${type}`);
const deployment = ofType('apps/v1:Deployment').find((d) => d.inputs.metadata?.name === 'litellm')!.inputs;
const pod = deployment.spec.template.spec;
const app = pod.containers.find((c: any) => c.name === 'app');

describe('litellm', () => {
  it('runs the pinned image (release v1.113.5, index digest) as its own user', () => {
    expect(app.image).toMatch(/^ghcr\.io\/berriai\/litellm:v1\.113\.5@sha256:[0-9a-f]{64}$/);
    expect(pod.securityContext.runAsUser).toBe(65532);
  });

  it('reads the mounted config and listens on 4000', () => {
    expect(app.args).toEqual(['--config', '/app/config/config.yaml', '--port', '4000']);
    expect(app.volumeMounts.find((m: any) => m.name === 'config').mountPath).toBe('/app/config');
    expect(app.ports[0].containerPort).toBe(4000);
  });

  it('gets keys from ESC and the database URL from the Postgres instance', () => {
    const es = rendered.find((r) => r.inputs.kind === 'ExternalSecret')!.inputs;
    expect(es.spec.data.map((d: any) => d.secretKey)).toEqual(['LITELLM_MASTER_KEY', 'LITELLM_SALT_KEY', 'OPENROUTER_API_KEY']);
    expect(app.envFrom.map((e: any) => e.secretRef.name)).toContain('litellm-secrets');
    expect(app.envFrom).toHaveLength(2);
  });

  it('probes the health endpoints', () => {
    expect(app.readinessProbe.httpGet).toEqual({ path: '/health/readiness', port: 4000 });
    expect(app.livenessProbe.httpGet).toEqual({ path: '/health/liveliness', port: 4000 });
  });

  it('exposes the API on flinker through NodePort 30400 only', () => {
    const node = ofType('core/v1:Service').find((s) => s.inputs.metadata?.name === 'litellm-node')!.inputs;
    expect(node.spec.type).toBe('NodePort');
    expect(node.spec.ports[0]).toMatchObject({ port: 4000, targetPort: 4000, nodePort: 30400 });
  });
});

describe('gatewayConfig', () => {
  it('lists each router model and OpenRouter as a wildcard, with secrets from the environment', () => {
    const c = gatewayConfig('http://router/v1', ['bienenelfe-1.1']);
    expect(c.model_list[0]).toEqual({
      model_name: 'local-ai/bienenelfe-1.1',
      litellm_params: { model: 'hosted_vllm/bienenelfe-1.1', api_base: 'http://router/v1', api_key: 'none' },
      model_info: { input_cost_per_token: 0, output_cost_per_token: 0 },
    });
    expect(c.model_list[1].litellm_params).toEqual({ model: 'openrouter/*', api_key: 'os.environ/OPENROUTER_API_KEY' });
    expect(c.general_settings.master_key).toBe('os.environ/LITELLM_MASTER_KEY');
  });
});

describe('routerModels', () => {
  const orig = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = orig;
  });

  it('returns the router models without excluded ones', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: [{ id: 'bienenelfe-1.1' }, { id: 'bge-m3' }] })),
    );
    expect(await routerModels('http://router/v1', ['bge-m3'])).toEqual(['bienenelfe-1.1']);
  });

  it('returns nothing when the router is unreachable', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('down'));
    expect(await routerModels('http://router/v1', [])).toEqual([]);
  });
});
