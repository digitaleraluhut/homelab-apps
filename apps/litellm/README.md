# litellm

One OpenAI-compatible endpoint for the local-ai router (`flinker:8080`) and OpenRouter, with virtual keys
and budgets per client (owner, 2026-12-15). Clients: the `coder` account on flinker (10 € a month), the
cluster's opencode. Subscriptions (Claude Pro/Max, Google AI Pro) are not routed through it: Anthropic's
terms forbid intermediating subscription credentials; they are used only in their own clients.

## Upstream facts

| Question | Answer | Source |
|----------|--------|--------|
| Release and image | v1.113.5 (2026-12-15), `ghcr.io/berriai/litellm:v1.113.5`, index digest `sha256:929120feb76d45552a9514f1b22a30a18d1ba1fbd0518a70dae63be5dc956759` (registry API) | <https://github.com/BerriAI/litellm/releases/tag/v1.113.5> |
| Port, user | proxy on 4000; image user 65532 (no separate non-root tag since v1.111.0) | <https://docs.litellm.ai/docs/proxy/docker_quick_start> |
| Config file | `--config <file>`; `model_list`, `general_settings`, `os.environ/<VAR>` references | <https://docs.litellm.ai/docs/proxy/configs> |
| Database | virtual keys, budgets and spend need Postgres (`DATABASE_URL`) | <https://docs.litellm.ai/docs/proxy/virtual_keys> |
| Health | `GET /health/liveliness`, `GET /health/readiness` | <https://docs.litellm.ai/docs/proxy/health> |
| Router models | provider `hosted_vllm/<model>` with `api_base`; a wildcard routes but lists no models (checked against v1.113.5 on flinker) | <https://docs.litellm.ai/docs/providers/vllm> |

## Deployment notes

- Admin UI at `https://litellm.<domain>/ui` behind OAuth2-Proxy (group `developers`); sign in there with the
  master key, then create keys and budgets.
- API inside the cluster: `http://litellm.litellm.svc.cluster.local/v1`; on flinker: NodePort
  `http://127.0.0.1:30400/v1`. Not public. Every request needs a LiteLLM key.
- Models: `local-ai/<id>` for each router model, read from the router at deploy time (new router models
  appear after the next deploy; `litellm:excludeModels`, default `bge-m3`), cost 0; `openrouter/*` for
  OpenRouter. Parameters such as `chat_template_kwargs` pass through (checked).
- Postgres via `PostgresInstance` (`longhorn-persistent`, nightly backup).
- Owner steps before the first deploy: `pulumi stack init mrsimpson/litellm/dev` (in `apps/litellm`), and in ESC `mrsimpson/homelab/dev`: `litellmMasterKey` (starts with
  `sk-`), `litellmSaltKey` (never change it once keys exist), `openrouterApiKey`.
