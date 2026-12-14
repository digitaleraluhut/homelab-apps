/**
 * Model discovery for the opencode Pulumi program.
 *
 * Called at deploy time to fetch the model list from the local-ai router.
 * On failure: warns and falls back to the default model only.
 * Excludes embedding models via `excludeModels` (default: `bge-m3`).
 * The default model is always present in the result.
 */

/**
 * Fetch models from an OpenAI-compatible API and build the provider config.
 *
 * @param llmBaseUrl - Base URL of the local-ai router (e.g. `http://flinker:8080/v1`).
 * @param defaultModel - The model id to always include (e.g. `qwen4-35b-a3b`).
 * @param excludeModels - Model IDs to skip (e.g. `['bge-m3']` for embeddings).
 * @returns A record mapping model id → `{ name: id }`, suitable for `provider['local-ai'].models`.
 *
 * Error handling: on failure warns (via `pulumi.log.warn`) and returns only the default model.
 */
export async function discoverModels(
  llmBaseUrl: string,
  defaultModel: string,
  excludeModels: string[],
): Promise<{ [id: string]: { name: string } }> {
  // Dynamic import so tests (which call discoverModels directly without a Pulumi context)
  // do not need to mock @pulumi/pulumi at the module level.
  const pulumi = await import('@pulumi/pulumi');
  try {
    const res = await fetch(`${llmBaseUrl}/models`);
    if (!res.ok) {
      pulumi.log.warn(
        `local-ai at ${llmBaseUrl} returned ${res.status} — using default model only`,
      );
      return { [defaultModel]: { name: defaultModel } };
    }
    const data = (await res.json()) as { data: { id: string }[] };
    const excluded = new Set(excludeModels);
    const models: { [id: string]: { name: string } } = {};
    for (const m of data.data) {
      if (!excluded.has(m.id)) {
        models[m.id] = { name: m.id };
      }
    }
    // Always include the default model.
    if (!models[defaultModel]) {
      models[defaultModel] = { name: defaultModel };
    }
    return models;
  } catch {
    pulumi.log.warn(
      `Could not reach local-ai at ${llmBaseUrl} — using default model only`,
    );
    return { [defaultModel]: { name: defaultModel } };
  }
}

/** Per-model settings (opencode `options`, `variants`), applied only to models the router lists. */
export type ModelSettings = Record<string, { options?: object; variants?: Record<string, object> }>;

export function withModelSettings(
  models: { [id: string]: { name: string } },
  settings: ModelSettings,
): { [id: string]: { name: string; options?: object; variants?: Record<string, object> } } {
  return Object.fromEntries(Object.entries(models).map(([id, m]) => [id, { ...m, ...settings[id] }]));
}
