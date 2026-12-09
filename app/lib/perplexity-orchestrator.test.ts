import { describe, expect, test } from 'bun:test'
import {
  AUTO_ORCHESTRATOR_MODEL,
  DEFAULT_ORCHESTRATOR_MODEL,
  PERPLEXITY_ORCHESTRATOR_BASE_URL,
  PERPLEXITY_ORCHESTRATOR_MODELS_URL,
  PerplexityOrchestratorConfigurationError,
  PerplexityOrchestratorError,
  createPerplexityOrchestrator,
  listOrchestratorModels,
} from './perplexity-orchestrator'

const env = { PERPLEXITY_API_KEY: 'test-perplexity-key' }

const json = (payload: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })

const catalogPayload = {
  object: 'list',
  data: [
    {
      id: DEFAULT_ORCHESTRATOR_MODEL,
      object: 'model',
      created: 1,
      owned_by: 'perplexity',
      pricing: { input: 0, output: 0, cache_write: 0, cache_read: 0, unit: 'usd_per_1m_tokens' },
    },
    {
      id: 'google/gemini-3.5-flash',
      object: 'model',
      created: 1,
      owned_by: 'google',
      pricing: { input: 1.5, output: 9, cache_write: 0, cache_read: 0.15, unit: 'usd_per_1m_tokens' },
    },
  ],
}

const completionPayload = {
  id: 'chatcmpl-test',
  object: 'chat.completion',
  created: 1,
  model: DEFAULT_ORCHESTRATOR_MODEL,
  choices: [
    {
      index: 0,
      finish_reason: 'stop',
      message: { role: 'assistant', content: 'ok' },
    },
  ],
  usage: {
    prompt_tokens: 3,
    completion_tokens: 1,
    total_tokens: 4,
    prompt_tokens_details: { cached_tokens: 0 },
  },
}

const requestOf = (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
  input instanceof Request ? input : new Request(input, init)

describe('listOrchestratorModels', () => {
  test('queries the tier-aware catalog with the configured bearer key', async () => {
    let seen: Request | undefined
    const fetchImpl = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      seen = requestOf(input, init)
      return json(catalogPayload)
    }

    const models = await listOrchestratorModels(env, fetchImpl as typeof fetch)

    expect(seen?.url).toBe(PERPLEXITY_ORCHESTRATOR_MODELS_URL)
    expect(seen?.method).toBe('GET')
    expect(seen?.headers.get('authorization')).toBe('Bearer test-perplexity-key')
    expect(models[1]?.id).toBe('google/gemini-3.5-flash')
    expect(models[1]?.pricing.cache_read).toBe(0.15)
  })

  test('missing key fails closed before any network request', async () => {
    let requested = false
    const fetchImpl = async () => {
      requested = true
      return json(catalogPayload)
    }

    await expect(listOrchestratorModels({}, fetchImpl as typeof fetch)).rejects.toBeInstanceOf(PerplexityOrchestratorConfigurationError)
    expect(requested).toBe(false)
  })
})

describe('createPerplexityOrchestrator', () => {
  test('posts Chat Completions to the Orchestrator base URL with the validated model', async () => {
    const seen: Request[] = []
    const fetchImpl = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request = requestOf(input, init)
      seen.push(request)
      if (request.url.endsWith('/models')) return json(catalogPayload)
      if (request.url.endsWith('/chat/completions')) return json(completionPayload)
      return json({ error: { message: 'unexpected', type: 'invalid_request_error' } }, 404)
    }
    const orchestrator = createPerplexityOrchestrator(env, { fetch: fetchImpl as typeof fetch, dangerouslyAllowBrowser: true })

    const completion = await orchestrator.chat({
      messages: [{ role: 'user', content: 'Reply with the single word ok' }],
      max_completion_tokens: 16,
      temperature: 0,
    })

    expect(completion.choices).toHaveLength(1)
    expect(completion.choices[0]?.message.content).toBe('ok')
    const chatRequest = seen.find((request) => request.url.endsWith('/chat/completions'))
    expect(chatRequest?.url).toBe(`${PERPLEXITY_ORCHESTRATOR_BASE_URL}/chat/completions`)
    expect(chatRequest?.method).toBe('POST')
    expect(chatRequest?.headers.get('authorization')).toBe('Bearer test-perplexity-key')
    expect(await chatRequest?.json()).toEqual({
      messages: [{ role: 'user', content: 'Reply with the single word ok' }],
      max_completion_tokens: 16,
      temperature: 0,
      model: DEFAULT_ORCHESTRATOR_MODEL,
    })
  })

  test('reuses one catalog lookup across chat calls', async () => {
    let catalogReads = 0
    const fetchImpl = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request = requestOf(input, init)
      if (request.url.endsWith('/models')) {
        catalogReads += 1
        return json(catalogPayload)
      }
      return json(completionPayload)
    }
    const orchestrator = createPerplexityOrchestrator(env, { fetch: fetchImpl as typeof fetch, dangerouslyAllowBrowser: true })
    const input = { messages: [{ role: 'user' as const, content: 'ok' }], max_tokens: 4 }

    await orchestrator.chat(input)
    await orchestrator.chat(input)

    expect(catalogReads).toBe(1)
  })

  test('rejects a model absent from the key catalog before posting a completion', async () => {
    let completionRequested = false
    const fetchImpl = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request = requestOf(input, init)
      if (request.url.endsWith('/models')) return json(catalogPayload)
      completionRequested = true
      return json(completionPayload)
    }
    const orchestrator = createPerplexityOrchestrator(env, { fetch: fetchImpl as typeof fetch, dangerouslyAllowBrowser: true })

    const failure = await orchestrator.chat({
      model: 'openai/not-in-catalog',
      messages: [{ role: 'user', content: 'ok' }],
    }).catch((error) => error)

    expect(failure).toBeInstanceOf(PerplexityOrchestratorError)
    expect(failure.status).toBe(400)
    expect(completionRequested).toBe(false)
  })

  test('allows perplexity/auto even though the catalog does not list it, and passes routing through', async () => {
    const bodies: unknown[] = []
    const fetchImpl = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request = requestOf(input, init)
      if (request.url.endsWith('/models')) return json(catalogPayload)
      bodies.push(await request.clone().json())
      return json({ ...completionPayload, model: 'google/gemini-3.5-flash' })
    }
    const orchestrator = createPerplexityOrchestrator(env, { fetch: fetchImpl as typeof fetch, dangerouslyAllowBrowser: true })

    await orchestrator.chat({
      model: AUTO_ORCHESTRATOR_MODEL,
      routing: {
        default_model: DEFAULT_ORCHESTRATOR_MODEL,
        routes: [
          {
            name: 'visual_reasoning',
            description: 'The latest request asks for visual or structured layout reasoning.',
            model: 'google/gemini-3.5-flash',
          },
        ],
      },
      messages: [{ role: 'user', content: 'Choose the best model for this turn.' }],
      max_completion_tokens: 32,
    })

    expect(bodies[0]).toMatchObject({
      model: AUTO_ORCHESTRATOR_MODEL,
      routing: {
        default_model: DEFAULT_ORCHESTRATOR_MODEL,
        routes: [{ name: 'visual_reasoning', model: 'google/gemini-3.5-flash' }],
      },
    })
  })

  test('rejects auto and uncatalogued models inside routing before posting', async () => {
    for (const routing of [
      { default_model: AUTO_ORCHESTRATOR_MODEL, routes: [{ name: 'bad', description: 'bad', model: DEFAULT_ORCHESTRATOR_MODEL }] },
      { default_model: DEFAULT_ORCHESTRATOR_MODEL, routes: [{ name: 'bad', description: 'bad', model: 'openai/not-in-catalog' }] },
    ]) {
      let completionRequested = false
      const fetchImpl = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = requestOf(input, init)
        if (request.url.endsWith('/models')) return json(catalogPayload)
        completionRequested = true
        return json(completionPayload)
      }
      const orchestrator = createPerplexityOrchestrator(env, { fetch: fetchImpl as typeof fetch, dangerouslyAllowBrowser: true })

      const failure = await orchestrator.chat({
        model: AUTO_ORCHESTRATOR_MODEL,
        routing,
        messages: [{ role: 'user', content: 'ok' }],
      }).catch((error) => error)

      expect(failure).toBeInstanceOf(PerplexityOrchestratorError)
      expect(failure.status).toBe(400)
      expect(completionRequested).toBe(false)
    }
  })

  test('streams with stream_options.include_usage by default', async () => {
    const bodies: unknown[] = []
    const fetchImpl = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request = requestOf(input, init)
      if (request.url.endsWith('/models')) return json(catalogPayload)
      bodies.push(await request.clone().json())
      return new Response('data: [DONE]\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }
    const orchestrator = createPerplexityOrchestrator(env, { fetch: fetchImpl as typeof fetch, dangerouslyAllowBrowser: true })

    const chunks = orchestrator.stream({
      messages: [{ role: 'user', content: 'ok' }],
      max_completion_tokens: 4,
    })
    for await (const _chunk of await chunks) {
      // The smoke shape only proves the stream is iterable; [DONE] yields no chunks.
    }

    expect(bodies[0]).toMatchObject({
      stream: true,
      stream_options: { include_usage: true },
      model: DEFAULT_ORCHESTRATOR_MODEL,
    })
  })

  test('normalizes a 429 and exposes the Retry-After interval', async () => {
    const fetchImpl = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request = requestOf(input, init)
      if (request.url.endsWith('/models')) return json(catalogPayload)
      return json(
        { error: { message: 'upstream model is overloaded', type: 'rate_limit_error', code: null } },
        429,
        { 'Retry-After': '2' },
      )
    }
    const orchestrator = createPerplexityOrchestrator(env, { fetch: fetchImpl as typeof fetch, dangerouslyAllowBrowser: true, maxRetries: 0 })

    const failure = await orchestrator.chat({
      messages: [{ role: 'user', content: 'ok' }],
    }).catch((error) => error)

    expect(failure).toBeInstanceOf(PerplexityOrchestratorError)
    expect(failure.status).toBe(429)
    expect(failure.retryAfterMs).toBe(2000)
    expect(failure.type).toBe('rate_limit_error')
  })
})
