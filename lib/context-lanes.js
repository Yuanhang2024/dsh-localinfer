import { isLlamaBackend } from './backends.js'

export const MAX_CONTEXT_LANES = 64
export const MAX_LANE_TOKENS = 10_485_760
const ESTIMATE_MARGIN = 64
const TOKEN_COUNT_TIMEOUT = 6000
const MAX_COUNT_RESPONSE_BYTES = 16 * 1024 * 1024
const unavailableTokenizerStatuses = new Set([404, 405, 415, 501])
const knownTemplateTokenizers = new Set(['tensorfold', 'vllm', 'sglang'])
const ninferResponsesCountFields = new Set(['chat_template_kwargs', 'conversation', 'graft', 'input', 'instructions',
  'lora', 'model', 'parallel_tool_calls', 'personality', 'previous_response_id', 'preserve_thinking', 'reasoning', 'text',
  'tool_choice', 'tools', 'truncation'])

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

export function engineContextWindow(model, fallback = 262144) {
  const options = model.options ?? {}
  const native = positiveInteger(model.contextWindow) ?? positiveInteger(model.artifact?.contextWindow) ?? fallback
  if (isLlamaBackend(model.engineType)) {
    const total = positiveInteger(options['ctx-size'])
    return total ? Math.max(1, Math.floor(total / (options['kv-unified'] === true ? 1 : positiveInteger(options.parallel) ?? 1))) : native
  }
  if (model.engineType === 'tensorfold') return positiveInteger(options.context) ?? native
  return positiveInteger(options['max-context'] ?? options['context-length'] ?? options['max-model-len'] ?? options.max_model_len) ?? native
}

export function laneContextProblem(values, { context, parallel, poolTokens } = {}) {
  if (values === undefined) return null
  if (!Array.isArray(values) || values.length > MAX_CONTEXT_LANES || values.some(size => !positiveInteger(size) || size > MAX_LANE_TOKENS)) {
    return `逐路上下文需要 0–${MAX_CONTEXT_LANES} 路，每路为 1–${MAX_LANE_TOKENS} 的整数 token 数。`
  }
  if (values.length && parallel && values.length > parallel) return `配置了 ${values.length} 路，上游并发上限为 ${parallel} 路。`
  if (context && values.some(size => size > context)) return `每路上下文须在引擎单路上限 ${context} token 以内。`
  if (poolTokens && values.reduce((sum, size) => sum + size, 0) > poolTokens) return `逐路上下文之和须在共享 KV 池 ${poolTokens} token 以内。`
  return null
}

export function validateModelLaneContexts(model) {
  const options = model.options ?? {}
  const parallel = positiveInteger(options.parallel ?? options['max-concurrency'] ?? options['max-running-requests'] ?? options['max-num-seqs'])
  return laneContextProblem(model.laneContexts, {
    context: engineContextWindow(model, MAX_LANE_TOKENS),
    // Generic endpoint profiles can have previously imported CLI defaults that do not describe the endpoint.
    parallel: model.connectMode === 'endpoint' && !model.deploymentId ? undefined : parallel,
    poolTokens: positiveInteger(model.contextPoolTokens ?? options['pool-tokens']),
  })
}

function laneError(message, code, status) {
  return Object.assign(new Error(message), { code, status })
}

function tokenIds(value) {
  return Array.isArray(value) && value.length > 0 && value.every(id => Number.isSafeInteger(id) && id >= 0)
}

function exactTextInputs(path, body) {
  if (path === '/v1/embeddings') return body.input
  if (path === '/v1/completions') return body.prompt
  return undefined
}

function inputItems(input) {
  // A list of token IDs describes one input. A list of strings or token arrays describes separate inputs.
  return !Array.isArray(input) || tokenIds(input) ? [input] : input
}

function messageFields(body) {
  const fields = {}
  for (const key of ['model', 'messages', 'tools', 'tool_choice', 'functions', 'function_call',
    'add_generation_prompt', 'add_special_tokens', 'chat_template', 'chat_template_kwargs', 'reasoning_effort', 'thinking',
    'enable_thinking', 'continue_final_message', 'response_format', 'grammar', 'documents', 'mm_processor_kwargs', 'media_io_kwargs']) {
    if (Object.hasOwn(body, key)) fields[key] = body[key]
  }
  return fields
}

function estimatePromptTokens(path, body) {
  const input = exactTextInputs(path, body)
  if (input !== undefined) {
    return inputItems(input).reduce((largest, item) => {
      const size = tokenIds(item) ? item.length : Buffer.byteLength(typeof item === 'string' ? item : JSON.stringify(item ?? ''))
      return Math.max(largest, size + ESTIMATE_MARGIN)
    }, ESTIMATE_MARGIN)
  }
  const parts = { ...messageFields(body), input: body.input, instructions: body.instructions, system: body.system,
    text: body.text, prompt: body.prompt, context: body.context, prediction: body.prediction }
  delete parts.model
  return Buffer.byteLength(JSON.stringify(parts)) + ESTIMATE_MARGIN + 16 * (Array.isArray(body.messages) ? body.messages.length : 0)
}

function inspectStructure(body) {
  // Invisible server-side history and media expansion require an engine-specific exact counter.
  const stack = [body.messages, body.input, body.system, body.context]
  let media = false
  while (stack.length) {
    const value = stack.pop()
    if (!value || typeof value !== 'object') continue
    if (typeof value.type === 'string' && /(?:image|video|audio|document|file)/i.test(value.type) ||
      value.image_url || value.video_url || value.audio_url || value.input_audio || value.file_url) media = true
    for (const child of Object.values(value)) if (child && typeof child === 'object') stack.push(child)
  }
  const prior = [body.previous_response_id, body.conversation, body.session_id, body.cache_id].some(Boolean)
  return { media, prior }
}

async function readCountPayload(response) {
  if (!response.body) return null
  const reader = response.body.getReader(), chunks = []
  let bytes = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > MAX_COUNT_RESPONSE_BYTES) {
        await reader.cancel()
        return null
      }
      chunks.push(Buffer.from(value))
    }
    return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'))
  } catch { return null }
  finally { reader.releaseLock() }
}

async function counterRequest(fetch, target, path, body, signal, { required = false } = {}) {
  signal?.throwIfAborted()
  let response
  try {
    const timeout = AbortSignal.timeout(TOKEN_COUNT_TIMEOUT)
    response = await fetch(target.baseURL + path, {
      method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { 'content-type': 'application/json', ...(target.apiKey ? { authorization: 'Bearer ' + target.apiKey } : {}) },
      body: JSON.stringify(body),
    })
  } catch {
    signal?.throwIfAborted()
    if (required) throw laneError('暂时无法向引擎核算此请求的输入 token。', 'CONTEXT_COUNT_UNAVAILABLE', 502)
    return null
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    if (!required || unavailableTokenizerStatuses.has(response.status)) return null
    if (response.status === 400 || response.status === 413 || response.status === 422) {
      throw laneError('引擎无法核算输入，请检查请求内容和引擎上下文上限。', 'CONTEXT_COUNT_FAILED', 400)
    }
    throw laneError('暂时无法向引擎核算此请求的输入 token。', 'CONTEXT_COUNT_UNAVAILABLE', 502)
  }
  const result = await readCountPayload(response)
  signal?.throwIfAborted()
  return result
}

function reportedCount(payload) {
  const value = payload?.count ?? payload?.input_tokens ?? payload?.tokens?.length
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

export async function measureLanePrompt(fetch, lease, path, body, signal) {
  const { media, prior } = inspectStructure(body)
  if (prior) throw laneError('此请求包含服务端保存的会话。请发送完整上下文，以便按路核算输入。', 'CONTEXT_COUNT_UNAVAILABLE', 400)
  const backend = lease.model.engineType
  const input = exactTextInputs(path, body)
  const items = inputItems(input)
  if (input !== undefined && items.length && items.every(tokenIds)) {
    return { tokens: items.reduce((largest, ids) => Math.max(largest, ids.length), 0) + 1, method: 'token-ids-plus-special' }
  }
  let count
  const llamaStyle = isLlamaBackend(backend) || backend === 'ninfer' || !backend || backend === 'basalt'
  const nativeCount = path === '/v1/responses' ? '/v1/responses/input_tokens'
    : path === '/v1/messages' ? '/v1/messages/count_tokens'
      : path === '/v1/chat/completions' && isLlamaBackend(backend) ? '/v1/chat/completions/input_tokens' : null
  if (nativeCount && (llamaStyle || backend === 'tensorfold') && !(media && path === '/v1/messages' && !isLlamaBackend(backend))) {
    const { stream, ...request } = body
    const countBody = (backend === 'ninfer' || !backend) && path === '/v1/responses'
      ? Object.fromEntries(Object.entries(request).filter(([key]) => ninferResponsesCountFields.has(key)))
      : request
    count = reportedCount(await counterRequest(fetch, lease, nativeCount, countBody, signal, { required: backend === 'tensorfold' }))
  }
  if (count === undefined && path === '/v1/chat/completions' && knownTemplateTokenizers.has(backend)) {
    count = reportedCount(await counterRequest(fetch, lease, '/tokenize', messageFields(body), signal, { required: backend === 'tensorfold' }))
  } else if (count === undefined && typeof input === 'string' && (knownTemplateTokenizers.has(backend) || llamaStyle)) {
    const tokenBody = llamaStyle ? { model: body.model, content: input, add_special: true, parse_special: true }
      : { model: body.model, prompt: input, add_special_tokens: true }
    count = reportedCount(await counterRequest(fetch, lease, '/tokenize', tokenBody, signal))
  }
  if (count !== undefined && (count > 0 || input === '')) return { tokens: count, method: 'engine-tokenizer' }
  if (media) throw laneError('当前引擎的计数接口未能核算媒体展开后的上下文。', 'CONTEXT_COUNT_UNAVAILABLE', 400)
  return { tokens: estimatePromptTokens(path, body), method: 'conservative-estimate' }
}

export class ContextLaneReservations {
  #reservations = new Map()

  reserve(id, limits, minimum, count = 1, preferred = minimum) {
    const ordered = limits.map((context, index) => ({ context, index })).filter(lane => lane.context >= minimum)
      .sort((a, b) => a.context - b.context || a.index - b.index)
    if (ordered.length < count) {
      throw laneError(`此请求需要 ${minimum} token 的上下文，满足该容量的并发路不足 ${count} 路。`, 'LANE_CONTEXT_LIMIT', 400)
    }
    const held = this.#reservations.get(id) ?? new Set()
    const free = ordered.filter(lane => !held.has(lane.index))
    const matching = free.filter(lane => lane.context >= preferred)
    const lanes = matching.length >= count ? matching.slice(0, count) : free.slice(-count)
    if (lanes.length < count || held.size + count > limits.length) {
      throw laneError('满足本次上下文的并发路正在使用，请在请求完成后重试。', 'CONTEXT_LANES_BUSY', 429)
    }
    this.#reservations.set(id, held)
    for (const lane of lanes) held.add(lane.index)
    let released = false
    return {
      lanes,
      release: () => {
        if (released) return
        released = true
        for (const lane of lanes) held.delete(lane.index)
        if (!held.size) this.#reservations.delete(id)
      },
    }
  }
}

function outputField(path, body) {
  if (path === '/v1/responses') return 'max_output_tokens'
  return path === '/v1/chat/completions' && Object.hasOwn(body, 'max_completion_tokens') ? 'max_completion_tokens' : 'max_tokens'
}

// A shared KV pool is not a set of fixed-size lanes. Enforce the named
// preset's generation cap even when the engine is choosing lanes dynamically.
// TensorFold's --max-tokens by itself only supplies a default for clients.
function capPresetOutput(model, body, path) {
  const ceiling = positiveInteger(model.presetMaxOutputTokens)
  if (!ceiling || path === '/v1/embeddings') return
  const fields = ['max_tokens', 'max_completion_tokens', 'max_output_tokens'].filter(key => body[key] != null)
  const alias = fields[0]
  const valid = path === '/v1/responses' ? alias === 'max_output_tokens' : alias === 'max_tokens' ||
    alias === 'max_completion_tokens' && (path === '/v1/chat/completions' || path === '/v1/completions')
  if (fields.length > 1 || alias && !valid || ['max_new_tokens', 'n_predict', 'num_predict'].some(key => body[key] != null)) {
    throw laneError('请使用该接口支持的单个输出 token 上限。', 'INVALID_REQUEST', 400)
  }
  const target = path === '/v1/responses' ? 'max_output_tokens' : path === '/v1/chat/completions' && alias === 'max_completion_tokens' ? alias : 'max_tokens'
  const value = alias ? body[alias] : ceiling
  if (value === 0 && path === '/v1/completions' && body.echo === true) return
  if (!positiveInteger(value)) throw laneError('输出 token 上限需要正整数。', 'INVALID_REQUEST', 400)
  // Normalize null/alternate spellings so downstream clients cannot disagree
  // about which bound to apply. Keep requests for fewer tokens intact.
  for (const key of ['max_tokens', 'max_completion_tokens', 'max_output_tokens']) if (key !== target) delete body[key]
  body[target] = Math.min(ceiling, value)
}

/** Pin occupied lanes until both streaming and non-streaming upstream responses finish. */
export async function reserveRequestContext(pool, fetch, lease, body, path, signal, limits = lease.model.laneContexts) {
  capPresetOutput(lease.model, body, path)
  if (!limits?.length) return null
  const generates = path !== '/v1/embeddings'
  const outputKey = outputField(path, body)
  const requestedOutput = generates ? body[outputKey] : undefined
  if (requestedOutput != null && !positiveInteger(requestedOutput)) {
    throw laneError('输出 token 上限需要正整数。', 'INVALID_REQUEST', 400)
  }
  if (path === '/v1/chat/completions' && body.max_tokens != null && body.max_completion_tokens != null) {
    throw laneError('请只设置一个输出 token 上限。', 'INVALID_REQUEST', 400)
  }
  if (path === '/v1/responses' && body.background) {
    throw laneError('启用逐路上下文时需要前台生成，以便推理完成后释放并发路。', 'INVALID_REQUEST', 400)
  }
  if (generates && ['n_predict', 'max_new_tokens', 'num_predict', 'num_beams', 'id_slot', 'slot_id'].some(key => body[key] != null)) {
    throw laneError(`启用逐路上下文时请使用 ${outputKey} 并由 LocalInfer 分配并发路。`, 'INVALID_REQUEST', 400)
  }
  const copies = generates ? body.n ?? 1 : 1
  const candidates = generates ? body.best_of ?? copies : 1
  const inputs = path === '/v1/completions' ? Math.max(1, inputItems(body.prompt).length) : 1
  const choices = Math.max(copies, candidates) * inputs
  if (!positiveInteger(copies) || !positiveInteger(candidates) || choices > MAX_CONTEXT_LANES) {
    throw laneError('生成份数超出支持范围。', 'INVALID_REQUEST', 400)
  }
  const count = await measureLanePrompt(fetch, lease, path, body, signal)
  signal?.throwIfAborted()
  const minimum = count.tokens + (generates ? 1 : 0)
  const deploymentDefault = generates && lease.model.deploymentId ? positiveInteger(lease.model.options?.['default-max-tokens']) : undefined
  const outputLimit = requestedOutput ?? deploymentDefault
  const preferred = outputLimit ? count.tokens + outputLimit : minimum
  const reservation = pool.reserve(lease.model.id, limits, minimum, choices, preferred)
  const budget = reservation.lanes[0].context - count.tokens
  const outputTokens = generates ? Math.min(outputLimit ?? budget, budget) : null
  if (generates) body[outputKey] = outputTokens
  return { ...reservation, promptTokens: count.tokens, countMethod: count.method, outputTokens }
}
