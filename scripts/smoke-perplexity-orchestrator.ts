import {
  PerplexityOrchestratorError,
  createPerplexityOrchestrator,
} from '../app/lib/perplexity-orchestrator'

/* Run with bun scripts/smoke-perplexity-orchestrator.ts after exporting
   PERPLEXITY_API_KEY. The key is never printed; the output is only the
   response envelope and usage shape. */
if (!process.env.PERPLEXITY_API_KEY?.trim()) {
  console.error('PERPLEXITY_API_KEY is not set. Create a key in the Perplexity API Console and export it in your terminal first.')
  process.exit(1)
}

const orchestrator = createPerplexityOrchestrator(process.env)

try {
  const completion = await orchestrator.chat({
    messages: [{ role: 'user', content: 'Reply with the single word ok' }],
    max_completion_tokens: 8,
    temperature: 0,
  })
  console.log(JSON.stringify({
    status: 200,
    response: {
      object: completion.object,
      model: completion.model,
      choices: completion.choices.length,
      finishReasons: completion.choices.map((choice) => choice.finish_reason),
      usage: completion.usage ? {
        prompt_tokens: completion.usage.prompt_tokens,
        cached_tokens: completion.usage.prompt_tokens_details?.cached_tokens ?? 0,
        completion_tokens: completion.usage.completion_tokens,
        reasoning_tokens: completion.usage.completion_tokens_details?.reasoning_tokens ?? 0,
        total_tokens: completion.usage.total_tokens,
      } : null,
    },
  }, null, 2))
} catch (error) {
  if (error instanceof PerplexityOrchestratorError) {
    console.error(JSON.stringify({
      status: error.status ?? null,
      type: error.type ?? null,
      retryAfterMs: error.retryAfterMs,
    }, null, 2))
  } else {
    console.error(JSON.stringify({ status: null, type: 'network_or_sdk_error', retryAfterMs: null }, null, 2))
  }
  process.exit(1)
}
