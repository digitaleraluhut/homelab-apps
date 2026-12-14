import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverModels, withModelSettings } from '../src/models';

// Renders the program with mocks (the renderer CI's data-loss check uses).
const root = path.resolve(__dirname, '../../..');
type Rendered = { type: string; name: string; inputs: any };
const rendered: Rendered[] = JSON.parse(
  execFileSync('node', [path.join(root, '.github/scripts/render_app.cjs'), path.join(root, 'apps/opencode')], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  }),
);
const of = (type: string) => rendered.filter((r) => r.type === `kubernetes:${type}`);
const pod = of('apps/v1:Deployment').find((d) => d.inputs.metadata?.name === 'opencode')!.inputs.spec.template.spec;
const app = pod.containers.find((c: any) => c.name === 'app');

// ---------------------------------------------------------------------------
// Unit tests for discoverModels (the renderer's fetch returns { data: [] }).
// ---------------------------------------------------------------------------
describe('discoverModels', () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
  });

  it('returns only the default model when fetch fails', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('network error'));
    const result = await discoverModels('http://localhost:8080/v1', 'qwen4-35b-a3b', ['bge-m3']);
    expect(result).toEqual({ 'qwen4-35b-a3b': { name: 'qwen4-35b-a3b' } });
  });

  it('returns only the default model when fetch returns non-200', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: [] }), { status: 503, headers: { 'content-type': 'application/json' } }),
    );
    const result = await discoverModels('http://localhost:8080/v1', 'qwen4-35b-a3b', ['bge-m3']);
    expect(result).toEqual({ 'qwen4-35b-a3b': { name: 'qwen4-35b-a3b' } });
  });

  it('returns all models when fetch succeeds and there is nothing to exclude', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [
            { id: 'qwen4-35b-a3b' },
            { id: 'qwen3.6-35b-a3b' },
            { id: 'bge-m3' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const result = await discoverModels('http://localhost:8080/v1', 'qwen4-35b-a3b', []);
    expect(result).toEqual({
      'qwen4-35b-a3b': { name: 'qwen4-35b-a3b' },
      'qwen3.6-35b-a3b': { name: 'qwen3.6-35b-a3b' },
      'bge-m3': { name: 'bge-m3' },
    });
  });

  it('excludes the listed models and keeps the default', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [
            { id: 'bienefele-1.1' },
            { id: 'qwen4-35b-a3b' },
            { id: 'qwen3.6-35b-a3b' },
            { id: 'qwen3.8-27b' },
            { id: 'bge-m3' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const result = await discoverModels(
      'http://localhost:8080/v1',
      'qwen4-35b-a3b',
      ['bge-m3'],
    );
    expect(result).toEqual({
      'bienefele-1.1': { name: 'bienefele-1.1' },
      'qwen4-35b-a3b': { name: 'qwen4-35b-a3b' },
      'qwen3.6-35b-a3b': { name: 'qwen3.6-35b-a3b' },
      'qwen3.8-27b': { name: 'qwen3.8-27b' },
    });
    // bge-m3 excluded, default qwen4-35b-a3b present
    expect(Object.keys(result)).not.toContain('bge-m3');
    expect(result['qwen4-35b-a3b']).toBeDefined();
  });

  it('keeps the default model even when it is not in the fetched list', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [
            { id: 'bienefele-1.1' },
            { id: 'bge-m3' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const result = await discoverModels(
      'http://localhost:8080/v1',
      'qwen4-35b-a3b',
      ['bge-m3'],
    );
    expect(result).toEqual({
      'bienefele-1.1': { name: 'bienefele-1.1' },
      'qwen4-35b-a3b': { name: 'qwen4-35b-a3b' },
    });
  });

  it('excludes multiple models from the comma-separated list', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [
            { id: 'qwen4-35b-a3b' },
            { id: 'qwen3.6-35b-a3b' },
            { id: 'bge-m3' },
            { id: 'llama-embeddings' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const result = await discoverModels(
      'http://localhost:8080/v1',
      'qwen4-35b-a3b',
      ['bge-m3', 'llama-embeddings'],
    );
    expect(result).toEqual({
      'qwen4-35b-a3b': { name: 'qwen4-35b-a3b' },
      'qwen3.6-35b-a3b': { name: 'qwen3.6-35b-a3b' },
    });
    expect(Object.keys(result)).not.toContain('bge-m3');
    expect(Object.keys(result)).not.toContain('llama-embeddings');
  });
});

// ---------------------------------------------------------------------------
// Existing integration tests (via the renderer).
// ---------------------------------------------------------------------------
describe('opencode projects volume', () => {
  it('claims opencode-projects on longhorn-uncritical (no backup), apart from the config volume', () => {
    const claims = of('core/v1:PersistentVolumeClaim').map((c) => c.inputs);
    const data = claims.find((c) => c.metadata.name === 'opencode-projects');
    expect(data.spec).toMatchObject({ accessModes: ['ReadWriteOnce'], storageClassName: 'longhorn-uncritical' });
    expect(data.spec.resources.requests.storage).toBe('20Gi');
    expect(claims.length).toBeGreaterThanOrEqual(2);
  });

  it('mounts it at ~/projects (HOME is /data/home)', () => {
    const env = Object.fromEntries(app.env.map((e: any) => [e.name, e.value]));
    expect(env.HOME).toBe('/data/home');
    const vol = pod.volumes.find((v: any) => v.persistentVolumeClaim?.claimName === 'opencode-projects');
    expect(app.volumeMounts.find((m: any) => m.name === vol.name).mountPath).toBe('/data/home/projects');
  });

  it('starts opencode serve in ~/projects (serve has no directory argument; Alpine image with /bin/sh)', () => {
    expect(app.command).toEqual(['/bin/sh', '-c']);
    expect(app.args).toEqual(['cd /data/home/projects && exec opencode serve --hostname 0.0.0.0 --port 4096']);
  });
});

describe('opencode plugins', () => {
  const env = Object.fromEntries(app.env.map((e: any) => [e.name, e.value]));
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT);

  it('lists the plugins under `plugins` (opencode 2.x), each pinned to an exact version', () => {
    expect(config.plugin).toBeUndefined();
    expect(config.plugins).toEqual([
      '@ex-machina/opencode-anthropic-auth@2.0.0-next.8',
      '@codemcp/workflows-opencode@6.25.0',
      'opencode-antigravity-auth@2.1.2',
    ]);
    for (const p of config.plugins) expect(p).toMatch(/@\d+\.\d+\.\d+(-[\w.]+)?$/);
  });

  it('keeps the local-ai provider and model', () => {
    expect(config.model).toBe('local-ai/qwen4-35b-a3b');
    expect(config.provider['local-ai'].options.baseURL).toBe('http://flinker:8080/v1');
  });
});

describe('opencode agent and global instructions', () => {
  const env = Object.fromEntries(app.env.map((e: any) => [e.name, e.value]));
  const cm = of('core/v1:ConfigMap').find((c) => c.name === 'opencode-agents')!.inputs;
  const mount = (p: string) => app.volumeMounts.find((m: any) => m.mountPath === p);

  it('makes the workflow agent the default', () => {
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT).default_agent).toBe('workflow');
    expect(cm.data['workflow.md']).toMatch(/^---\n[\s\S]*mode: primary[\s\S]*\n---\n/);
  });

  it('carries the router base permissions, e.g. no .env reads and no rm -rf', () => {
    expect(cm.data['workflow.md']).toContain('"*.env": deny');
    expect(cm.data['workflow.md']).toContain('"rm -rf *": deny');
  });

  it('puts the global AGENTS.md with the worktree rule into ~/.config/opencode', () => {
    expect(cm.data['AGENTS.md']).toContain('Always work in worktrees');
    expect(env.XDG_CONFIG_HOME).toBe('/data/config');
    expect(mount('/data/config/opencode/AGENTS.md')).toMatchObject({ subPath: 'AGENTS.md', readOnly: true });
    expect(mount('/data/config/opencode/agents/workflow.md')).toMatchObject({ subPath: 'workflow.md' });
    expect(cm.metadata.name).toMatch(/^opencode-agents-[0-9a-f]{8}$/);
  });
});


describe('opencode image', () => {
  it('runs the development image, pinned by tag and digest (opencode:devImage)', () => {
    expect(app.image).toMatch(/^ghcr\.io\/digitaleraluhut\/opencode-dev:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
  });
});

describe('opencode worktrees', () => {
  it('creates worktrees on the projects volume, not in the data directory', () => {
    const env = Object.fromEntries(app.env.map((e: any) => [e.name, e.value]));
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT).worktree).toEqual({ directory: '~/projects/.worktrees' });
  });
});

describe('opencode models (renderer fallback)', () => {
  const env = Object.fromEntries(app.env.map((e: any) => [e.name, e.value]));
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT);

  it('falls back to the default model when fetch returns empty list (renderer mock)', () => {
    // The renderer's fetch returns { data: [] }, so discoverModels falls back to default only.
    expect(config.provider['local-ai'].models).toEqual({
      'qwen4-35b-a3b': { name: 'qwen4-35b-a3b' },
    });
  });
});

describe('withModelSettings', () => {
  const settings = { 'bienenelfe-1.1': { options: { a: 1 }, variants: { fast: { b: 2 } } } };

  it('adds options and variants to the listed model', () => {
    const out = withModelSettings({ 'bienenelfe-1.1': { name: 'bienenelfe-1.1' } }, settings);
    expect(out['bienenelfe-1.1']).toEqual({ name: 'bienenelfe-1.1', options: { a: 1 }, variants: { fast: { b: 2 } } });
  });

  it('leaves other models alone and adds no model the router did not list', () => {
    const out = withModelSettings({ 'qwen4-35b-a3b': { name: 'qwen4-35b-a3b' } }, settings);
    expect(out).toEqual({ 'qwen4-35b-a3b': { name: 'qwen4-35b-a3b' } });
  });
});
