# Provider onboarding and no-spend controls

**All provider entries below are staged only. No account was connected, no API key was created, and no inference request was sent.**

## Existing xAI connection â€” verified SuperGrok OAuth

Read-only OpenCode DB metadata confirms xai, type=oauth, methodID=device. OpenCode v2.2.0 source maps this device method to **SuperGrok Subscription**. Do not replace it with an API key.

The weekly pool is shared across Grok products, including API and consumer use. The plugin requires:
- owner-confirmed Auto Top Up disabled;
- owner-confirmed Additional Usage monthly spending cap set to $0;
- a fresh usage observation before subscription routing;
- owner-approved data classification.

Current staged state: included_subscription, but noPaidOverageConfirmed=false, quota unknown, public-only. It cannot be selected yet.

## Groq Free Plan

Candidate models:
- qwen/qwen3.8-27b (Preview, tool calling, 131k context / 16k output)
- openai/gpt-oss-120b
- openai/gpt-oss-20b

The official Free Plan table currently lists 30 RPM, 1,000 RPD, 8,000 TPM and 200,000 TPD for these model IDs. Limits can change and account entitlements are authoritative.

Candidate environment variable: GROQ_API_KEY.

No-spend guard: provider is marked paidOverageRisk=true; it remains ineligible until the owner confirms the account is on Free Plan and cannot fall through to Developer billing. Data class is public-only until privacy controls are reviewed.

## OpenRouter exact free variants

Candidate environment variable: OPENROUTER_API_KEY.

Only these exact :free IDs are allowlisted:
- NVIDIA Nemotron 3 Ultra 550B A55B
- NVIDIA Nemotron 3.5 Super VL
- NVIDIA Nemotron 3.5 Lightning
- ERNIE 5.5 Flash Preview
- Particle-1
- Flint v1.0
- Gemma 4 26B A4B IT
- Gemma 4 31B IT

Official free-variant limits: 20 RPM and 50 requests/day. The 1,000/day option requires a $10 credit purchase and is excluded. Do not add credits. Upstream provider data terms vary. NVIDIA free endpoint is public-only and explicitly warns against confidential or personal data.

## Z.AI free models

Candidate environment variable: ZAI_API_KEY.

Only exact free IDs:
- glm-4.7-flash
- glm-4.5-flash
- glm-4.6v-flash

Do not enable paid GLM IDs, bundles or other billable tools. Rate limits and data handling still require account-level verification. Public-only until reviewed.

## Google Gemini Free Tier

Candidate environment variable: GOOGLE_GENERATIVE_AI_API_KEY.

Candidate models:
- gemini-3.8-flash
- gemini-3.6-flash

Both are listed as free tier with 1,048,576 input tokens, 65,536 output tokens and function calling. The same models have paid-tier pricing; do not attach billing to the AI Studio project. Google says free-tier prompts/responses may be used to improve products and reviewed by humans. Public-only. Paid Search/Maps grounding tools are not included in the free tier and must not be enabled.

## Runcrate â€” disabled pending zero-balance proof

Candidate API: https://api.runcrate.ai/v1; candidate environment variable: RUNCRATE_API_KEY.

Five free weekly models are documented, but the service automatically falls through to paid shared capacity when free usage is exhausted or overloaded if the workspace has credit. All five model entries are explicitly disabled=true and absent from the routing allowlist. Do not connect until a dedicated workspace with zero balance and no paid credits is verified. Even then, require an explicit no-paid-fallback guard and account monitoring before enabling.

## Not yet added as active candidates

- Cloudflare Workers AI: free daily Neuron allowance; requires account ID and token. Need exact model list, endpoint interpolation and no-paid-overage guard validation.
- NVIDIA NIM: free developer experimentation, not accepted as a production fallback.
- GitHub Models: excluded from current shortlist pending current availability confirmation.

## Credential handling

- Never put API keys, OAuth tokens, passwords or private keys in OpenCode JSON, plugin options, skills or source code.
- The candidate config contains environment variable names only, not values.
- Do not send credentials to this chat or OpenCode agents.
- Use OpenCode's supported provider authentication when available; otherwise use a protected OS credential mechanism and scoped process environment. Do not persist secrets in plaintext scripts or repository files.

## Current eligibility

All provider/model entries remain availability=unknown, with no health or benchmark evidence. Task data classification defaults to internal; cloud providers are public-only. Therefore none of the new cloud models is eligible for automatic routing yet. This is deliberate: provider discovery does not equal entitlement, availability, quality or privacy approval.


## Cloudflare Workers AI Free Allocation

Candidate API uses the OpenAI-compatible endpoint with an account ID in the base URL and a Cloudflare API token. Candidate environment variables: CLOUDFLARE_ACCOUNT_ID (non-secret identifier) and CLOUDFLARE_API_TOKEN (secret). OpenCode environment interpolation is used for the account ID placeholder.

Candidate models, selected because they are not in Cloudflare's paid-only model list:
- @cf/qwen/qwen3.8-27b
- @cf/openai/gpt-oss-120b
- @cf/openai/gpt-oss-20b
- @cf/deepseek-ai/deepseek-r1-distill-qwen-32b
- @cf/meta/llama-3.3-70b-instruct-fp8-fast
- @cf/qwen/qwen3-30b-a3b-fp8

Cloudflare Free plan includes 10,000 Neurons per day. On the Free plan, operations fail when the free allocation is exceeded; Workers Paid can incur charges beyond the free allocation. The staged provider is marked paidOverageRisk=true and remains unavailable until the owner verifies the account is on Workers Free with no paid usage path. No model has yet been validated for OpenCode tool calling; tool capability is intentionally not asserted, so these models cannot qualify for tool-dependent research/coding tasks yet.

Source: https://developers.cloudflare.com/workers-ai/platform/pricing/ and https://developers.cloudflare.com/workers-ai/configuration/open-ai-compatibility/


## Existing OpenCode Go subscription credential â€” discovered in local metadata

Read-only SQLite metadata in OpenCode's own database shows an active credential row for integration_id opencode-go. Only the integration ID and active flag were read; the credential value was never read or exported. The OpenCode model catalogue exposes 30 opencode-go models. This establishes that a key is stored and active in the local credential database, but it does not independently establish that the subscription is currently entitled or which Go tier is active. The CLI auth list currently reports no authenticated integrations, so the database and CLI surfaces are inconsistent; the official usage endpoint is the authoritative entitlement check.

The Go allowance is shared across all paid models: 20% of the monthly allowance per 5-hour window, 50% weekly (Monday 00:00 UTC), and 100% monthly. Extra Usage can draw from the Console credit balance after included usage is exhausted. The plugin marks this provider included_subscription, provider priority 1 (after direct xAI), paid-overage-risk true, noPaidOverageConfirmed=false, and quota unknown. It cannot be selected until the owner confirms Extra Usage OFF and current entitlement/quota is known.

Official read-only usage endpoint: GET https://opencode.ai/inference/go/v1/usage with the same Go API key. It returns rolling, weekly and monthly status/percent/resetsAt. The plugin SDK exposes credential.activate but no credential-read API. We will not scrape the database or extract the stored key. A pure response parser is implemented; automated polling remains blocked until a supported secure credential-access method is available or the owner explicitly supplies a protected process-scoped credential.

The 30 staged Go model IDs are the current OpenCode model catalogue inventory. Kimi K2.7 Code is restricted to coding/debugging/testing. Direct xAI is preferred over Go for R&D by explicit owner provider priority; Go is next, then free cloud providers.

Sources:
- https://opencode.ai/docs/console/go/
- https://opencode.ai/docs/console/go/#usage

## OpenCode free model provider

The local OpenCode model catalogue exposes 11 exact opencode/ free model IDs: beam-free, big-pickle, deepseek-v4.1-flash-free, flint-40b-free, hy4-flash-free, iceman-free, mimo-v2.6-flash-free, nemotron-3.5-lightning-free, nemotron-3.5-super-vl-free, seaglass-alpha-free and tidepool-alpha-free. The OpenCode documentation lists these as free for a limited time; availability may change and they may disappear from the catalogue. They are staged as billing=free, public-only, availability unknown, with no paid fallback.

Privacy differs by model: DeepSeek V4.1 Flash Free has zero retention/no training; Beam Free does not train but retains data 30 days for safety; Hy4 Flash Free is zero-retention/no-training; other promotional models are used to collect feedback and improve the model. Public-only is mandatory until exact model terms are reviewed.

Sources:
- https://opencode.ai/docs/console/models/
- https://opencode.ai/docs/models/


## OpenCode Go privacy/eligibility refinement

The current Go Console privacy page distinguishes model retention and training. Default workspace privacy blocks paid endpoints that train on request data and permits Europe/US regions. The staged model policy therefore permits internal data only for the 18 zero-retention models that do not require extra privacy/region approval: GLM-5.3, GLM-5.3-Flash, Kimi K2.7 Code, Kimi K3, Kimi K3.1 Pro, MiMo-V2.6-Pro, MiMo-V2.6-Flash, Qwen3.7 Plus, Qwen3.8 Flash, Qwen3.8 Max, Qwen4 Max, MiniMax M3, MiniMax M3.1 Flash, Hy3, Hy4, Hy4 Preview, Hy4 Flash and Step 5. Kimi K2.7 Code is further limited to coding/debugging/testing.

Public-only Go models have 30/55-day retention (Grok 4.7, GPT 6/5.6 Luna, Claude Haiku 5.5, Gemini 4 Argon) or are free/limited-time (Beam Free). DeepSeek V4.1 Flash, DeepSeek V4 Pro and LongCat 2.5 are marked unavailable until the owner explicitly enables Global regions. Muse Spark 1.2/1.3 are unavailable because they require permission to train on prompts/completions. Iceman Contributor Free is unavailable because it uses prompts/completions to improve the model. These six models are visible in the catalogue but are not eligible for routing.

The Console Go page currently lists 31 models, while the local OpenCode v2.2.0 model inventory exposed 30. The candidate uses only exact IDs visible in the local v2.2.0 inventory; it does not invent the missing 31st model. Of those 30, 23 are included-subscription candidates, Beam Free is treated as a free public-only candidate, and six are explicitly unavailable for privacy/region reasons.

Official Go docs: https://opencode.ai/docs/console/go/ (usage, privacy, model availability, limits). Current model/plan inventory: https://opencode.ai/console/go
