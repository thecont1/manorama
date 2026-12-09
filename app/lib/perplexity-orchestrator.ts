import OpenAI, { APIError } from 'openai'
import type {
  ChatCompletion,
  ChatCompletionChunk,
  ChatCompletionCreateParamsBase,
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionCreateParamsStreaming,
  ChatCompletionMessageParam,
  ChatCompletionTool,
  ChatCompletionToolChoiceOption,
} from 'openai/resources/chat/completions'
import { retryAfterMs } from './transient-retry'

/** Server-side Perplexity Orchestrator access. This module belongs in
 *  app/lib, never packages/core or a client bundle: PERPLEXITY_API_KEY is a
 *  Worker secret and must not ship to the browser or native webview. */
export const PERPLEXITY_ORCHESTRATOR_BASE_URL = 'https://api.perplexity.ai/orchestrator/v1'
export const PERPLEXITY_ORCHESTRATOR_MODELS_URL = `${PERPLEXITY_ORCHESTRATOR_BASE_URL}/models`

/** The least-privileged default documented for every usage tier at the time
 *  of integration. It is still validated against the key's live catalog
 *  before use — this constant is a default, not an allowlist. */
export const DEFAULT_ORCHESTRATOR_MODEL = 'perplexity/glm-5.3-flash'
export const AUTO_ORCHESTRATOR_MODEL = 'perplexity/auto'

export type PerplexityOrchestratorEnv = {
  PERPLEXITY_API_KEY?: string
  PERPLEXITY_ORCHESTRATOR_MODEL?: string
}

export type OrchestratorModelPricing = {
  input: number
  output: number
  cache_write?: number
  cache_read?: number
  unit: 'usd_per_1m_tokens'
}

export type OrchestratorModel = {
  id: string
  object: 'model'
  created: number
  owned_by: string
  pricing: OrchestratorModelPricing
}

export type OrchestratorRoute = {
  name: string
  description: string
  model: string
}

export type OrchestratorRouting = {
  default_model: string
  routes: OrchestratorRoute[]
  reasoning_effort?: 'auto'
}

/** The Orchestrator's supported Chat Completions subset, in the API's own
 *  snake_case. Unsupported OpenAI-only fields are deliberately absent:
 *  Perplexity rejects them with a 400 rather than ignoring them. */
export type OrchestratorChatCompletionInput = {
  model?: string
  messages: ChatCompletionMessageParam[]
  max_completion_tokens?: number | null
  max_tokens?: number | null
  temperature?: number | null
  top_p?: number | null
  stop?: string | string[] | null
  reasoning_effort?: ChatCompletionCreateParamsBase['reasoning_effort']
  service_tier?: 'auto' | 'default' | 'flex' | 'priority' | null
  response_format?: ChatCompletionCreateParamsBase['response_format']
  tools?: ChatCompletionTool[]
  tool_choice?: ChatCompletionToolChoiceOption
  parallel_tool_calls?: boolean | null
  prompt_cache_key?: string | null
  prompt_cache_options?: { mode?: 'implicit' | 'explicit'; ttl?: '30m' | '1h' } | null
  user?: string | null
  safety_identifier?: string | null
  metadata?: Record<string, string> | null
  routing?: OrchestratorRouting | null
}

export type OrchestratorChatCompletionStreamInput = OrchestratorChatCompletionInput & {
  stream_options?: { include_usage?: boolean } | null
}

export type PerplexityOrchestratorOptions = {
  fetch?: typeof fetch
  maxRetries?: number
  timeout?: number
  /** Cloudflare Workers are server-side and identify themselves as
   *  `Cloudflare-Workers`, so production leaves the SDK guard on. The DOM-
   *  preloaded unit environment is browser-like anyway; only there do tests
   *  pass this explicitly. Never set it for a client bundle. */
  dangerouslyAllowBrowser?: boolean
}

export class PerplexityOrchestratorError extends Error {
  readonly status: number | undefined
  readonly retryAfterMs: number | null
  readonly type: string | undefined
  readonly code: string | null | undefined

  constructor(message: string, init: { status?: number; retryAfterMs?: number | null; type?: string; code?: string | null; cause?: unknown } = {}) {
    super(message)
    this.name = 'PerplexityOrchestratorError'
    this.status = init.status
    this.retryAfterMs = init.retryAfterMs ?? null
    this.type = init.type
    this.code = init.code
    if (init.cause !== undefined) this.cause = init.cause
  }
}

export class PerplexityOrchestratorConfigurationError extends Error {
  constructor(message = 'PERPLEXITY_API_KEY is not configured') {
    super(message)
    this.name = 'PerplexityOrchestratorConfigurationError'
  }
}

const apiKeyOf = (env: PerplexityOrchestratorEnv) => {
  const key = env.PERPLEXITY_API_KEY?.trim()
  if (!key) throw new PerplexityOrchestratorConfigurationError()
  return key
}

type ErrorPayload = {
  error?: { message?: unknown; type?: unknown; code?: unknown }
}

const errorPayload = async (response: Response): Promise<ErrorPayload | null> => {
  const text = await response.text().catch(() => '')
  if (!text) return null
  try {
    return JSON.parse(text) as ErrorPayload
  } catch {
    return null
  }
}

const catalogError = async (response: Response) => {
  const payload = await errorPayload(response)
  const detail = typeof payload?.error?.message === 'string' ? `: ${payload.error.message.slice(0, 220)}` : ''
  const type = typeof payload?.error?.type === 'string' ? payload.error.type : undefined
  const code = typeof payload?.error?.code === 'string' ? payload.error.code : null
  return new PerplexityOrchestratorError(`Perplexity model catalog failed (${response.status})${detail}`, {
    status: response.status,
    retryAfterMs: retryAfterMs(response.headers),
    type,
    code,
  })
}

/** GET /orchestrator/v1/models with the same key that will serve chat
 *  requests. The response is tier-aware, so it is the key's live catalog and
 *  allowlist; do not treat the public pricing table as proof of access. */
export const listOrchestratorModels = async (
  env: PerplexityOrchestratorEnv,
  fetchImpl: typeof fetch = fetch,
): Promise<OrchestratorModel[]> => {
  const response = await fetchImpl(PERPLEXITY_ORCHESTRATOR_MODELS_URL, {
    headers: { Authorization: `Bearer ${apiKeyOf(env)}` },
  })
  if (!response.ok) throw await catalogError(response)
  const payload = await response.json() as { object?: unknown; data?: unknown }
  if (payload.object !== 'list' || !Array.isArray(payload.data)) {
    throw new PerplexityOrchestratorError('Perplexity model catalog returned an unexpected shape')
  }
  return payload.data as OrchestratorModel[]
}

const normalizedError = (error: unknown) => {
  if (error instanceof APIError) {
    return new PerplexityOrchestratorError(error.message, {
      status: error.status,
      retryAfterMs: error.headers ? retryAfterMs(error.headers) : null,
      type: error.type,
      code: error.code ?? null,
      cause: error,
    })
  }
  return error
}

const call = async <T>(run: () => Promise<T>): Promise<T> => {
  try {
    return await run()
  } catch (error) {
    throw normalizedError(error)
  }
}

const modelAllowed = (model: string, catalog: readonly OrchestratorModel[]) =>
  model === AUTO_ORCHESTRATOR_MODEL || catalog.some((entry) => entry.id === model)

const unavailableModel = (model: string) =>
  new PerplexityOrchestratorError(
    `Perplexity model '${model}' is not in this key's Orchestrator catalog`,
    { status: 400, type: 'invalid_request_error' },
  )

const assertCatalogModel = (model: string, catalog: readonly OrchestratorModel[], allowAuto = true) => {
  if ((!allowAuto && model === AUTO_ORCHESTRATOR_MODEL) || !modelAllowed(model, catalog)) throw unavailableModel(model)
}

const assertRoutingModels = (routing: OrchestratorRouting | null | undefined, catalog: readonly OrchestratorModel[]) => {
  if (!routing) return
  assertCatalogModel(routing.default_model, catalog, false)
  for (const route of routing.routes) assertCatalogModel(route.model, catalog, false)
}

/** Creates one server-side Orchestrator gateway. Chat traffic uses the
 *  OpenAI SDK against the OpenAI-compatible endpoint; the model catalog is
 *  queried once per gateway instance and reused inside the isolate. The SDK's
 *  retry loop honors Retry-After for retryable 429/5xx responses. */
export const createPerplexityOrchestrator = (
  env: PerplexityOrchestratorEnv,
  options: PerplexityOrchestratorOptions = {},
) => {
  const fetchImpl = options.fetch ?? fetch
  const client = new OpenAI({
    apiKey: apiKeyOf(env),
    baseURL: PERPLEXITY_ORCHESTRATOR_BASE_URL,
    fetch: fetchImpl,
    maxRetries: options.maxRetries ?? 2,
    timeout: options.timeout ?? 60_000,
    dangerouslyAllowBrowser: options.dangerouslyAllowBrowser ?? false,
  })

  let catalogPromise: Promise<OrchestratorModel[]> | undefined
  const models = async (refresh = false) => {
    if (refresh || !catalogPromise) {
      const pending = listOrchestratorModels(env, fetchImpl)
      catalogPromise = pending
      pending.catch(() => {
        if (catalogPromise === pending) catalogPromise = undefined
      })
    }
    return [...await catalogPromise]
  }

  const catalogModel = async (input: OrchestratorChatCompletionInput) => {
    const requested = input.model?.trim() || env.PERPLEXITY_ORCHESTRATOR_MODEL?.trim() || DEFAULT_ORCHESTRATOR_MODEL
    const catalog = await models()
    if (requested !== AUTO_ORCHESTRATOR_MODEL) assertCatalogModel(requested, catalog)
    assertRoutingModels(input.routing, catalog)
    return requested
  }

  const bodyFor = (input: OrchestratorChatCompletionInput, model: string, streaming: boolean) => {
    const { model: _configuredModel, routing, stream_options: _streamOptions, ...rest } = input as OrchestratorChatCompletionStreamInput
    return {
      ...rest,
      model,
      ...(routing !== undefined ? { routing } : {}),
      ...(streaming ? { stream: true as const } : {}),
    }
  }

  const chat = async (input: OrchestratorChatCompletionInput): Promise<ChatCompletion> => {
    const model = await catalogModel(input)
    const body = bodyFor(input, model, false) as unknown as ChatCompletionCreateParamsNonStreaming
    return call(() => client.chat.completions.create(body))
  }

  const stream = async (input: OrchestratorChatCompletionStreamInput): Promise<AsyncIterable<ChatCompletionChunk>> => {
    const model = await catalogModel(input)
    const body = {
      ...bodyFor(input, model, true),
      stream_options: input.stream_options === undefined ? { include_usage: true } : input.stream_options,
    } as unknown as ChatCompletionCreateParamsStreaming
    return call(() => client.chat.completions.create(body))
  }

  return { models, chat, stream }
}
