import { createServer } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { Readable } from 'node:stream'
import { finished, pipeline } from 'node:stream/promises'
import { RuntimeError } from './manager.js'
import { isLlamaBackend, servedModelId } from './backends.js'

function authorized(request, token) {
  const header = request.headers.authorization
  if (typeof header !== 'string' || typeof token !== 'string' || !token) return false
  const value = Buffer.from(header)
  const wanted = Buffer.from('Bearer ' + token)
  return value.length === wanted.length && timingSafeEqual(value, wanted)
}
function send(response,status,value){if(response.headersSent){response.destroy();return}response.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});response.end(JSON.stringify(value))}
export async function readJSON(request, limit = 4 * 1024 * 1024, { destroyOnReturn = true } = {}) {
  let bytes = 0
  const chunks = []
  const body = destroyOnReturn ? request : request.iterator({ destroyOnReturn: false })
  for await (const chunk of body) {
    bytes += chunk.length
    if (bytes > limit) throw new RuntimeError('请求内容超过限制', 'REQUEST_TOO_LARGE', 413)
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
  } catch {
    throw new RuntimeError('无效的 JSON 请求', 'INVALID_REQUEST', 400)
  }
}
const CLUSTER_DEPLOYMENTS = /^deployment-[a-z0-9][a-z0-9_.-]*$/i
export function hasExternalMedia(value, { embeddedOnly = false } = {}) {
  const stack = [value]
  while (stack.length) {
    const current = stack.pop()
    if (!current || typeof current !== 'object') continue
    const mediaType = typeof current.type === 'string' && /(?:image|video|audio|document|file)/i.test(current.type)
    const candidates = [current.image_url, current.video_url, current.audio_url, current.file_url]
    if (mediaType) candidates.push(current.url, current.source?.url)
    for (const candidate of candidates) {
      const url = typeof candidate === 'string' ? candidate : candidate?.url
      if (typeof url !== 'string') continue
      if (embeddedOnly ? !/^data:/i.test(url) : /^\s*(?:https?:\/\/|\/\/)/i.test(url)) return true
    }
    for (const child of Object.values(current)) if (child && typeof child === 'object') stack.push(child)
  }
  return false
}
function enforceDeploymentMedia(model,body){
  if((model?.remoteBinding || model?.deploymentId || CLUSTER_DEPLOYMENTS.test(model?.nodeId??''))&&hasExternalMedia(body))throw new RuntimeError('远端推理请使用已上传或 data: 内嵌媒体，外部媒体 URL 需先通过 IPv6 下载。','MEDIA_DOWNLOAD_REQUIRES_IPV6',400)
}
const EMBEDDINGS_PATH = '/v1/embeddings'
const MODEL_LIST_PATH = '/v1/models'
const PUBLISHED_HEALTH_PATH = '/v1/health'
const MODEL_PATH_PREFIX = MODEL_LIST_PATH + '/'
const OPENAI_PATHS = new Set(['/v1/chat/completions', '/v1/completions', '/v1/responses', EMBEDDINGS_PATH])
const PUBLISHED_BODY_LIMIT = 4 * 1024 * 1024
export const PUBLISHED_CONCURRENCY_LIMITS = Object.freeze({ min: 1, max: 64, default: 4 })

function modelIdFromPath(pathname) {
  if (!pathname.startsWith(MODEL_PATH_PREFIX)) return null
  try {
    const id = decodeURIComponent(pathname.slice(MODEL_PATH_PREFIX.length))
    return /^[a-z0-9][a-z0-9_.-]*$/.test(id) ? id : null
  } catch {
    return null
  }
}

function modelObject(model) {
  // Use zero as the compatibility value for an unknown creation time.
  return { id: model.id, object: 'model', created: 0, owned_by: 'localinfer', name: model.name }
}

function sendModelCatalog(response, models, id) {
  if (id === null) return send(response, 200, { object: 'list', data: models.map(modelObject) })
  const model = models.find(row => row.id === id)
  if (model) return send(response, 200, modelObject(model))
  return send(response, 404, { error: { message: '未提供该模型', code: 'NOT_FOUND' } })
}

function enforcePublishedMedia(body) {
  if (hasExternalMedia(body, { embeddedOnly: true })) {
    throw new RuntimeError('对外推理 API 的媒体必须随请求内嵌', 'EXTERNAL_MEDIA_BLOCKED', 400)
  }
}

function retryAfterSeconds(value) {
  if (typeof value !== 'string') return null
  if (/^[0-9]+$/.test(value)) {
    const seconds = Number(value)
    return Number.isSafeInteger(seconds) ? seconds : null
  }

  const now = Date.now()
  let date = value
  const rfc850 = /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-([A-Z][a-z]{2})-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/.exec(value)
  const asctime = /^([A-Z][a-z]{2}) ([A-Z][a-z]{2}) (\d{2}| \d) (\d{2}:\d{2}:\d{2}) (\d{4})$/.exec(value)
  if (rfc850) {
    const [, weekday, day, month, shortYear, time] = rfc850
    // Interpret an obsolete two-digit year within the HTTP 50-year window.
    const limit = new Date(now)
    limit.setUTCFullYear(limit.getUTCFullYear() + 50)
    let year = Math.floor(limit.getUTCFullYear() / 100) * 100 + Number(shortYear)
    const candidate = Date.parse(`${day} ${month} ${year} ${time.replace(/:60$/, ':59')} GMT`)
    if (year > limit.getUTCFullYear() || candidate > limit.getTime()) year -= 100
    date = `${weekday.slice(0, 3)}, ${day} ${month} ${year} ${time} GMT`
  } else if (asctime) {
    const [, weekday, month, day, time, year] = asctime
    date = `${weekday}, ${day.trim().padStart(2, '0')} ${month} ${year} ${time} GMT`
  }
  if (!/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(date)) return null
  const leapSecond = date.endsWith(' 23:59:60 GMT')
  const comparable = leapSecond ? date.replace('23:59:60', '23:59:59') : date
  const deadline = new Date(Date.parse(comparable))
  if (deadline.toUTCString() !== comparable) return null
  return Math.max(0, Math.ceil((deadline.getTime() - now) / 1000) + Number(leapSecond))
}

function setRetryAfter(response, seconds) {
  response.setHeader('Retry-After', String(seconds))
  if (response.hasHeader('Access-Control-Allow-Origin')) response.setHeader('Access-Control-Expose-Headers', 'Retry-After')
}

async function forwardInference(manager, request, response, pathname, body, { publishedBinding } = {}) {
  const published = publishedBinding !== undefined
  const controller = new AbortController()
  const cancel = () => {
    if (!response.writableEnded) controller.abort(new RuntimeError('推理请求已取消', 'ABORTED', 499))
  }
  response.once('close', cancel)
  request.once('aborted', cancel)
  if (response.destroyed || request.aborted) cancel()
  const signal = published ? AbortSignal.any([controller.signal, AbortSignal.timeout(600000)]) : controller.signal
  let lease, laneContext
  try {
    lease = await manager.lease(body.model, signal, { publishedBinding })
    enforceDeploymentMedia(lease.model, body)
    const embedding = pathname === EMBEDDINGS_PATH
    const effort = published || embedding ? undefined : request.headers['x-dsh-localinfer-effort'] ?? request.headers['x-dsh-ninfer-effort']
    if (effort === 'default') delete body.reasoning_effort
    else if (typeof effort === 'string') {
      const available = lease.model.reasoningEfforts ?? []
      if (available.length && !available.some(item => item.id === effort)) throw new RuntimeError('模型未启用该思考档位', 'INVALID_REQUEST', 400)
      body.reasoning_effort = effort
      if (lease.model.deploymentId && lease.model.engineType === 'tensorfold') {
        body.chat_template_kwargs = { ...body.chat_template_kwargs, enable_thinking: effort !== 'none' }
      }
      if (lease.model.engineType === 'llamacpp') {
        body.chat_template_kwargs = { ...body.chat_template_kwargs, enable_thinking: effort !== 'none' }
        if (lease.model.reasoningMode === 'toggle') delete body.reasoning_effort
        else body.chat_template_kwargs.reasoning_effort = effort
      }
    }
    if (!embedding && lease.model.reasoningMode === 'none') {
      delete body.reasoning_effort
      if (lease.model.remoteBinding && isLlamaBackend(lease.model.engineType)) {
        body.chat_template_kwargs = { enable_thinking: false, reasoning_effort: 'off', ...body.chat_template_kwargs }
      }
    }
    body.model = lease.remoteModelId ?? servedModelId(lease.model)
    laneContext = await manager.reserveLaneContext?.(lease, body, pathname, signal)
    if (!embedding && !laneContext && lease.model.presetMaxOutputTokens) {
      const bound = body.max_output_tokens ?? body.max_completion_tokens ?? body.max_tokens
      if (Number.isSafeInteger(bound)) response.setHeader('X-LocalInfer-Output-Limit', String(bound))
    }
    // Reuse the verified engine default on native calls so prompt tokens count against its remaining window.
    if (!laneContext && !lease.model.presetMaxOutputTokens && pathname === '/v1/chat/completions' && effort !== undefined && lease.model.deploymentId &&
        lease.model.engineType === 'tensorfold' && body.max_tokens != null && body.max_tokens === lease.engineDefaultMaxTokens) {
      delete body.max_tokens
    }
    if (laneContext) {
      response.setHeader('X-LocalInfer-Context-Lanes', laneContext.lanes.map(lane => lane.index + 1).join(','))
      response.setHeader('X-LocalInfer-Context-Limit', String(laneContext.lanes[0].context))
      response.setHeader('X-LocalInfer-Context-Count', laneContext.countMethod)
      if (laneContext.outputTokens !== null) response.setHeader('X-LocalInfer-Output-Limit', String(laneContext.outputTokens))
    }
    const draftSession = published || embedding ? undefined : request.headers['x-ninfer-draft-session']
    const upstream = await manager.fetch(lease.baseURL + pathname, {
      method: 'POST', headers: {
        'content-type': 'application/json',
        ...(lease.apiKey ? { authorization: 'Bearer ' + lease.apiKey } : {}),
        'user-agent': 'deepseek-harness/dsh-localinfer',
        ...(draftSession ? { 'x-ninfer-draft-session': draftSession } : {}),
      },
      body: JSON.stringify(body), redirect: 'error', signal,
    })
    if (published && !upstream.ok) {
      await upstream.body?.cancel()
      const status = upstream.status >= 400 && upstream.status < 500 && ![401, 403].includes(upstream.status) ? upstream.status : 502
      if (upstream.status === 429) {
        const connection = upstream.headers.get('connection')?.split(',') ?? []
        if (!connection.some(name => name.trim().toLowerCase() === 'retry-after')) {
          const seconds = retryAfterSeconds(upstream.headers.get('retry-after'))
          if (seconds !== null) setRetryAfter(response, seconds)
        }
      }
      return send(response, status, { error: { message: '上游推理端点拒绝请求', code: 'UPSTREAM_ERROR' } })
    }
    const upstreamType = upstream.headers.get('content-type') ?? 'application/json'
    response.writeHead(upstream.status, {
      'content-type': published && !/^text\/event-stream(?:;|$)/i.test(upstreamType) ? 'application/json' : upstreamType,
      'cache-control': 'no-store', 'x-accel-buffering': 'no', 'x-content-type-options': 'nosniff',
    })
    if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), response, { signal })
    else {
      response.end()
      if (published && !response.writableFinished) await finished(response, { cleanup: true })
    }
  } finally {
    response.off('close', cancel)
    request.off('aborted', cancel)
    laneContext?.release()
    lease?.release()
  }
}

export function availablePublishedModels(manager, bindings) {
  return manager.loadedCatalog().filter(model => {
    const expected = bindings.get(model.id)
    return expected && manager.publicationBinding(model.id) === expected
  })
}

const BROWSER_REQUEST_HEADERS = new Set(['accept', 'authorization', 'content-type', 'openai-beta', 'openai-organization', 'openai-project', 'openai-version'])

function publishedRoute(pathname, method) {
  return (method === 'GET' && (pathname === MODEL_LIST_PATH || pathname === PUBLISHED_HEALTH_PATH || modelIdFromPath(pathname) !== null)) ||
    (method === 'POST' && OPENAI_PATHS.has(pathname))
}

function publishedPreflight(request, response, pathname, allowedOrigin) {
  response.setHeader('Vary', 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers')
  const method = request.headers['access-control-request-method']
  const rawHeaders = request.headers['access-control-request-headers']
  const headers = typeof rawHeaders === 'string' ? rawHeaders.split(',').map(name => name.trim().toLowerCase()) : []
  const headersAllowed = typeof rawHeaders === 'undefined' || (typeof rawHeaders === 'string' && rawHeaders.length <= 4096 && headers.every(name =>
    BROWSER_REQUEST_HEADERS.has(name) || /^x-stainless-[a-z0-9-]+$/.test(name)))
  if (!allowedOrigin || !publishedRoute(pathname, method) || !headersAllowed) {
    return send(response, 403, { error: { message: '此浏览器跨域请求未获允许', code: 'CORS_NOT_ALLOWED' } })
  }
  response.setHeader('Access-Control-Allow-Origin', allowedOrigin)
  response.setHeader('Access-Control-Allow-Methods', method)
  if (headers.length) response.setHeader('Access-Control-Allow-Headers', headers.join(', '))
  response.writeHead(204, { 'cache-control': 'no-store' })
  response.end()
}

export function sendPublicationStopping(response) {
  if (response.destroyed || response.writableEnded) return
  if (response.headersSent) return response.destroy()
  response.setHeader('Connection', 'close')
  send(response, 503, { error: { code: 'PUBLISHED_API_STOPPING', message: '对外推理 API 正在关闭' } })
}

export function makePublishedInferenceHandler(manager, {
  apiKey, getApiKey = () => apiKey, modelIds, bindings, getBindings, admissionSignal,
  allowedOrigins = [], concurrencyLimit = PUBLISHED_CONCURRENCY_LIMITS.default,
}) {
  let readBindings = getBindings
  if (!readBindings) {
    const approved = new Map(bindings ?? modelIds.map(id => [id, manager.publicationBinding(id)]))
    readBindings = () => approved
  }
  const origins = new Set(allowedOrigins)
  const enabled = id => manager.config.models.some(model => model.id === id && model.enabled !== false)
  const notFound = response => send(response, 404, { error: { message: '未提供该路由或模型', code: 'NOT_FOUND' } })
  const counts = { active: 0, succeeded: 0, failed: 0, rateLimited: 0 }
  const handle = async (request, response) => {
    const pathname = new URL(request.url, 'http://localhost').pathname
    const origin = request.headers.origin
    const allowedOrigin = origins.has(origin) ? origin : null
    if (request.method === 'OPTIONS' && origin !== undefined) return publishedPreflight(request, response, pathname, allowedOrigin)
    if (origins.size && publishedRoute(pathname, request.method)) {
      response.setHeader('Vary', 'Origin')
      if (allowedOrigin) response.setHeader('Access-Control-Allow-Origin', allowedOrigin)
    }
    if (!authorized(request, getApiKey())) return send(response, 401, { error: { message: '需要推理 API 密钥', code: 'AUTH_REQUIRED' } })
    if (request.method === 'GET') {
      const approved = readBindings()
      if (pathname === PUBLISHED_HEALTH_PATH) {
        const availableModelCount = availablePublishedModels(manager, approved).length
        const ready = availableModelCount > 0
        return send(response, ready ? 200 : 503, {
          status: ready ? 'ready' : 'unavailable', availableModelCount, publishedModelCount: approved.size,
        })
      }
      const modelId = modelIdFromPath(pathname)
      if (pathname === MODEL_LIST_PATH || modelId !== null) {
        return sendModelCatalog(response, availablePublishedModels(manager, approved), modelId)
      }
    }
    if (request.method !== 'POST' || !OPENAI_PATHS.has(pathname)) return notFound(response)
    if (request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
      counts.failed++
      return send(response, 415, { error: { message: '请求需要 application/json', code: 'UNSUPPORTED_MEDIA_TYPE' } })
    }
    if (counts.active >= concurrencyLimit) {
      counts.rateLimited++
      setRetryAfter(response, 1)
      return send(response, 429, { error: { message: '对外推理 API 已达到并发上限', code: 'RATE_LIMITED' } })
    }
    counts.active++
    const rejectPendingUpload = () => sendPublicationStopping(response)
    try {
      if (Number(request.headers['content-length']) > PUBLISHED_BODY_LIMIT) {
        throw new RuntimeError('请求内容超过限制', 'REQUEST_TOO_LARGE', 413)
      }
      if (admissionSignal?.aborted) return rejectPendingUpload()
      admissionSignal?.addEventListener('abort', rejectPendingUpload, { once: true })
      // Keep the connection writable when a chunked body exceeds the limit.
      const body = await readJSON(request, PUBLISHED_BODY_LIMIT, { destroyOnReturn: false })
      if (admissionSignal?.aborted) return rejectPendingUpload()
      if (typeof body?.model !== 'string') throw new RuntimeError('请求必须指定模型', 'INVALID_REQUEST', 400)
      // A slow upload must use the selection in force when it requests a model lease.
      const publishedBinding = readBindings().get(body.model)
      if (!publishedBinding || !enabled(body.model)) return notFound(response)
      enforcePublishedMedia(body)
      admissionSignal?.removeEventListener('abort', rejectPendingUpload)
      await forwardInference(manager, request, response, pathname, body, { publishedBinding })
    } catch (error) {
      if (response.destroyed || response.writableEnded) return
      if (error.code === 'REQUEST_TOO_LARGE') response.setHeader('Connection', 'close')
      if (error.code === 'CONTEXT_LANES_BUSY') setRetryAfter(response, 1)
      if (['REQUEST_TOO_LARGE', 'INVALID_REQUEST', 'EXTERNAL_MEDIA_BLOCKED', 'MODEL_NOT_LOADED', 'PUBLISHED_MODEL_CHANGED',
        'LANE_CONTEXT_LIMIT', 'CONTEXT_LANES_BUSY', 'CONTEXT_COUNT_FAILED', 'CONTEXT_COUNT_UNAVAILABLE'].includes(error.code)) {
        return send(response, error.status, { error: { message: error.message, code: error.code } })
      }
      send(response, 502, { error: { message: '推理服务暂不可用', code: 'UPSTREAM_UNAVAILABLE' } })
    } finally {
      admissionSignal?.removeEventListener('abort', rejectPendingUpload)
      counts.active--
      if (response.writableFinished && response.statusCode >= 200 && response.statusCode < 300) counts.succeeded++
      else counts.failed++
    }
  }
  handle.requestStats = () => ({ ...counts, concurrencyLimit })
  return handle
}

const IPV6_UNAVAILABLE = new Set(['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EPROTONOSUPPORT'])

function listenOn(server, options) {
  return new Promise((resolve, reject) => {
    const onError = error => {
      server.off('listening', onListening)
      server.off('error', onError)
      reject(error)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    try { server.listen(options) } catch (error) { onError(error) }
  })
}

export class InferenceGateway {
  constructor(manager, { serverFactory = createServer } = {}) {
    this.manager = manager
    this.serverFactory = serverFactory
    this.server = null
    this.startup = null
  }
  get port() { return this.server?.address()?.port ?? null }
  get host() { return this.server?.address()?.address ?? null }
  get baseURL() {
    const host = this.host === '127.0.0.1' ? '127.0.0.1' : '[::1]'
    return `http://${host}:${this.port ?? this.manager.config.settings.routerPort}/v1`
  }
  async listen() {
    if (this.server) throw new Error('The inference gateway is already starting or listening.')
    const manager = this.manager
    const port = manager.config.settings.routerPort
    const server = this.serverFactory((request, response) => this.handle(request, response).catch(error =>
      send(response, error.status ?? 500, { error: { message: error.message, code: error.code ?? 'NINFER_GATEWAY' } })))
    server.requestTimeout = 0
    server.headersTimeout = 30000
    this.server = server
    this.startup = (async () => {
      try {
        await listenOn(server, { host: '::1', port, ipv6Only: true })
      } catch (error) {
        if (!IPV6_UNAVAILABLE.has(error.code)) throw error
        await listenOn(server, { host: '127.0.0.1', port })
      }
    })()
    try {
      await this.startup
    } catch (error) {
      this.server = null
      throw error
    } finally {
      this.startup = null
    }
    manager.log(null, `本地模型路由已就绪 ${this.baseURL}`)
  }
  async handle(request,response){
    const manager=this.manager
    if(!authorized(request,manager.store.token))return send(response,401,{error:{message:'需要本地推理认证',code:'AUTH_REQUIRED'}})
    const pathname=new URL(request.url,'http://localhost').pathname
    if (request.method === 'GET') {
      const modelId = modelIdFromPath(pathname)
      if (pathname === MODEL_LIST_PATH || modelId !== null) return sendModelCatalog(response, manager.catalog(), modelId)
      if (pathname === '/health') return send(response, 200, { status: 'ok' })
    }
    if (request.method !== 'POST' || (!OPENAI_PATHS.has(pathname) && pathname !== '/v1/messages')) {
      return send(response, 404, { error: { message: '未提供此推理路由', code: 'NOT_FOUND' } })
    }
    const body = await readJSON(request, 384 * 1024 * 1024)
    if (typeof body?.model !== 'string') throw new RuntimeError('请求必须指定模型', 'INVALID_REQUEST', 400)
    enforceDeploymentMedia(manager.config.models?.find(model => model.id === body.model), body)
    return forwardInference(manager, request, response, pathname, body)
  }
  async close() {
    if (this.startup) await this.startup.catch(() => {})
    const server = this.server
    if (!server) return
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    if (this.server === server) this.server = null
  }
}
