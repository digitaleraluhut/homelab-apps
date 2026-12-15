import * as pulumi from '@pulumi/pulumi';

// LiteLLM's config.yaml (JSON is valid YAML). Router models are listed one by one: a wildcard
// (`hosted_vllm/*`) routes but lists nothing, and `openai/*` lists LiteLLM's own OpenAI catalogue
// (both checked against v1.113.5 on flinker, 2026-12-15). OpenRouter stays a wildcard.

export function gatewayConfig(routerBaseUrl: string, routerModelIds: string[]) {
  return {
    model_list: [
      ...routerModelIds.map((id) => ({
        model_name: `local-ai/${id}`,
        litellm_params: { model: `hosted_vllm/${id}`, api_base: routerBaseUrl, api_key: 'none' },
        model_info: { input_cost_per_token: 0, output_cost_per_token: 0 },
      })),
      {
        model_name: 'openrouter/*',
        litellm_params: { model: 'openrouter/*', api_key: 'os.environ/OPENROUTER_API_KEY' },
      },
    ],
    general_settings: {
      master_key: 'os.environ/LITELLM_MASTER_KEY',
      database_url: 'os.environ/DATABASE_URL',
    },
    litellm_settings: { drop_params: false },
  };
}

/** The router's model ids at deploy time, without excluded ones; empty if the router is unreachable. */
export async function routerModels(routerBaseUrl: string, exclude: string[]): Promise<string[]> {
  try {
    const res = await fetch(`${routerBaseUrl}/models`);
    if (!res.ok) {
      pulumi.log.warn(`local-ai at ${routerBaseUrl} returned ${res.status}; no router models listed`);
      return [];
    }
    const data = (await res.json()) as { data: { id: string }[] };
    return data.data.map((m) => m.id).filter((id) => !exclude.includes(id));
  } catch {
    pulumi.log.warn(`could not reach local-ai at ${routerBaseUrl}; no router models listed`);
    return [];
  }
}
