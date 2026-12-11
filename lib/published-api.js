import { randomBytes, randomUUID, X509Certificate } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { createServer } from 'node:https'
import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { isAbsolute } from 'node:path'
import { createSecureContext } from 'node:tls'
import { availablePublishedModels, makePublishedInferenceHandler, PUBLISHED_CONCURRENCY_LIMITS, sendPublicationStopping } from './gateway.js'

const MAX_TLS_FILE_BYTES = 1024 * 1024
const MAX_PUBLISHED_MODELS = 128
const MAX_ALLOWED_ORIGINS = 32

function normalizeAllowedOrigins(values) {
  const invalidOrigins = () => new PublishedApiError('请填写最多 32 个完整的 HTTP(S) 浏览器来源，每行一个', 'PUBLISHED_API_INVALID_ORIGINS')
  if (!Array.isArray(values) || values.length > MAX_ALLOWED_ORIGINS) throw invalidOrigins()
  const origins = new Set()
  for (const value of values) {
    if (typeof value !== 'string' || value.length > 2048 || !/^https?:\/\/[^/?#\\@\s*\x00-\x1f\x7f]+\/?$/i.test(value)) {
      throw invalidOrigins()
    }
    let url
    try { url = new URL(value) } catch { throw invalidOrigins() }
    if (url.hostname.includes('*') || url.origin === 'null') throw invalidOrigins()
    origins.add(url.origin)
  }
  return Object.freeze([...origins])
}

class PublishedApiError extends Error {
  constructor(message, code, status = 400) {
    super(message)
    this.name = 'PublishedApiError'
    this.code = code
    this.status = status
  }
}

function stoppedSnapshot() {
  return { status: 'stopped', baseURL: null, host: null, port: null, modelIds: [], sessionId: null }
}

function canonicalIP(address) {
  if (typeof address !== 'string' || address.length > 64 || address.includes('%')) return null
  const family = isIP(address)
  if (family === 4) return address
  if (family === 6) return new URL(`http://[${address}]`).hostname.slice(1, -1)
  return null
}

export function listPublicationAddresses(interfaces) {
  if (interfaces === undefined) {
    try { interfaces = networkInterfaces() } catch { return [] }
  }
  const addresses = new Map()
  for (const [interfaceName, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      const address = canonicalIP(entry.address)
      if (!address || address === '0.0.0.0' || address === '::' || address.startsWith('::ffff:') ||
        entry.scopeid > 0 || /^fe[89ab][\da-f]:/.test(address)) continue
      if (!addresses.has(address)) {
        addresses.set(address, { address, family: isIP(address), interfaceName, internal: entry.internal === true })
      }
    }
  }
  return [...addresses.values()].sort((a, b) => b.family - a.family || Number(a.internal) - Number(b.internal) ||
    a.interfaceName.localeCompare(b.interfaceName) || a.address.localeCompare(b.address))
}

function publicationIP(host) {
  const address = canonicalIP(host)
  if (!address || address === '0.0.0.0' || address === '::') {
    throw new PublishedApiError('请选择本机明确的 IPv4 或 IPv6 地址', 'PUBLISHED_API_INVALID_HOST')
  }
  return address
}

function publicationAddress(host, port) {
  const address = publicationIP(host)
  const assigned = Object.values(networkInterfaces()).flat().some(item => canonicalIP(item?.address) === address)
  if (!assigned) {
    throw new PublishedApiError('监听地址须已分配给本机网络接口', 'PUBLISHED_API_INVALID_HOST')
  }
  if (!Number.isInteger(port) || (port !== 0 && (port < 1024 || port > 65535))) {
    throw new PublishedApiError('监听端口须为 0 或 1024–65535', 'PUBLISHED_API_INVALID_PORT')
  }
  return { host: address, port }
}

function publicationHostname(value) {
  if (value === undefined || value === '') return null
  const invalid = () => new PublishedApiError('请填写客户端访问用的域名', 'PUBLISHED_API_INVALID_HOSTNAME')
  if (typeof value !== 'string' || value.length > 254 || /[\s\x00-\x1f\x7f%/:\\@?#*\[\]]/.test(value)) throw invalid()
  let hostname
  try { hostname = new URL(`https://${value}`).hostname.replace(/\.$/, '') } catch { throw invalid() }
  if (hostname.length > 253 || isIP(hostname) || hostname.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw invalid()
  }
  return hostname
}

function publicationModelIds(modelIds) {
  const invalid = () => new PublishedApiError('请明确选择 1–128 个不同的模型', 'PUBLISHED_API_INVALID_MODELS')
  if (!Array.isArray(modelIds) || modelIds.length < 1 || modelIds.length > MAX_PUBLISHED_MODELS) throw invalid()
  const selected = Object.freeze([...modelIds])
  if (selected.some(id => typeof id !== 'string' || id.length > 4096 || !/^[a-z0-9][a-z0-9_.-]*$/.test(id)) ||
      new Set(selected).size !== selected.length) throw invalid()
  return selected
}

function captureBindings(manager, modelIds) {
  const loaded = new Set(manager.loadedCatalog().map(model => model.id))
  const bindings = new Map()
  for (const id of modelIds) {
    const binding = loaded.has(id) && manager.publicationBinding(id)
    if (!binding) throw new PublishedApiError('请选择当前已加载且启用的模型', 'PUBLISHED_API_MODEL_UNAVAILABLE', 409)
    bindings.set(id, binding)
  }
  return bindings
}

async function readTLSFile(path) {
  if (typeof path !== 'string' || path.length > 4096 || !isAbsolute(path) || /[\x00-\x1f\x7f]/.test(path)) {
    throw new PublishedApiError('证书和私钥需要本机绝对路径', 'PUBLISHED_API_INVALID_TLS_FILES')
  }
  let handle
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
    const info = await handle.stat()
    if (!info.isFile() || info.size < 1 || info.size > MAX_TLS_FILE_BYTES) throw new Error()
    const buffer = Buffer.alloc(info.size + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== info.size) throw new Error()
    return buffer.subarray(0, offset)
  } catch {
    throw new PublishedApiError('证书和私钥须为可读取的普通文件，每个文件最多 1 MiB', 'PUBLISHED_API_INVALID_TLS_FILES')
  } finally {
    await handle?.close().catch(() => {})
  }
}

function invalidTLS() {
  return new PublishedApiError('证书或私钥无效，请检查配置及其匹配关系', 'PUBLISHED_API_INVALID_TLS')
}

async function loadTLS(paths, name) {
  const [cert, key] = await Promise.all([readTLSFile(paths.certPath), readTLSFile(paths.keyPath)])
  try {
    const leaf = new X509Certificate(cert)
    const validFrom = Date.parse(leaf.validFrom)
    const validUntil = Date.parse(leaf.validTo)
    const now = Date.now()
    if (!Number.isFinite(validFrom) || !Number.isFinite(validUntil) || now < validFrom || now >= validUntil) {
      throw new PublishedApiError('证书当前不在有效期内', 'PUBLISHED_API_TLS_OUTSIDE_VALIDITY')
    }
    if (isIP(name)) {
      if (!leaf.checkIP(name)) {
        throw new PublishedApiError('证书的主题备用名称与客户端 IP 不匹配', 'PUBLISHED_API_TLS_IP_MISMATCH')
      }
    } else if (!leaf.checkHost(name, { subject: 'never' })) {
      throw new PublishedApiError('证书的主题备用名称与客户端域名不匹配', 'PUBLISHED_API_TLS_HOSTNAME_MISMATCH')
    }
    const options = {
      cert, key, minVersion: 'TLSv1.2',
      sessionIdContext: randomBytes(16).toString('hex'), ticketKeys: randomBytes(48),
    }
    return { options, tlsExpiresAt: new Date(validUntil).toISOString() }
  } catch (error) {
    if (error instanceof PublishedApiError) throw error
    throw invalidTLS()
  }
}

export async function inspectPublicationTLS({ host, publicHostname, certPath, keyPath }) {
  const name = publicationHostname(publicHostname) ?? publicationIP(host)
  const tls = await loadTLS({ certPath, keyPath }, name)
  try {
    createSecureContext(tls.options)
  } catch {
    throw invalidTLS()
  }
  return { name, tlsExpiresAt: tls.tlsExpiresAt }
}

function listen(server, options) {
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
    try {
      server.listen(options)
    } catch (error) {
      onError(error)
    }
  })
}

const DRAIN_STOP_SECONDS = 10

function tcpConnectionKey(socket) {
  // TLS wraps the accepted socket. Both views expose the same TCP addresses and ports.
  return `${socket.localAddress}/${socket.localPort}/${socket.remoteAddress}/${socket.remotePort}`
}

function closeListener({ server, sockets }, graceMs = 0) {
  return new Promise(resolve => {
    let deadline
    const force = () => {
      // HTTP connection tracking starts after TLS. Keep the raw sockets for shutdown too.
      for (const { socket } of sockets.values()) socket.destroy()
      server.closeAllConnections()
    }
    server.close(() => {
      clearTimeout(deadline)
      resolve()
    })
    if (graceMs > 0) {
      for (const { socket, tlsReady } of sockets.values()) {
        if (!tlsReady) socket.destroy()
      }
      deadline = setTimeout(force, graceMs)
    } else force()
  })
}

export class PublishedInferenceGateway {
  #manager
  #makeHandler
  #state = stoppedSnapshot()
  #listener = null
  #disposed = false
  #queue = Promise.resolve()

  constructor({ manager, makeHandler = makePublishedInferenceHandler }) {
    this.#manager = manager
    this.#makeHandler = makeHandler
  }

  snapshot() {
    return {
      ...this.#state, modelIds: [...this.#state.modelIds], supportsCors: true, supportsPublicHostname: true, supportsTLSCheck: true,
      concurrencyLimits: { ...PUBLISHED_CONCURRENCY_LIMITS },
      ...(this.#state.status === 'stopped' ? { bindAddresses: listPublicationAddresses() } : {}),
      ...(this.#state.allowedOrigins ? { allowedOrigins: [...this.#state.allowedOrigins] } : {}),
      ...(this.#state.status === 'running' ? {
        canRotateKey: true,
        canReloadTLS: true,
        canStopBySession: true,
        canUpdateModels: true,
        drainStopSeconds: DRAIN_STOP_SECONDS,
        availableModelIds: availablePublishedModels(this.#manager, this.#listener.selection.bindings).map(model => model.id),
        ...(this.#listener.handler.requestStats ? { requestStats: this.#listener.handler.requestStats() } : {}),
      } : {}),
    }
  }

  #serialize(operation) {
    const pending = this.#queue.then(operation)
    this.#queue = pending.catch(() => {})
    return pending
  }

  async start(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new PublishedApiError('请提供对外推理 API 配置', 'PUBLISHED_API_INVALID_CONFIG')
    }
    const { host, port, modelIds, certPath, keyPath, allowedOrigins: requestedOrigins = [],
      concurrencyLimit = PUBLISHED_CONCURRENCY_LIMITS.default } = input
    const { min, max } = PUBLISHED_CONCURRENCY_LIMITS
    if (!Number.isInteger(concurrencyLimit) || concurrencyLimit < min || concurrencyLimit > max) {
      throw new PublishedApiError(`并发请求上限须为 ${min}–${max} 的整数`, 'PUBLISHED_API_INVALID_CONCURRENCY_LIMIT')
    }
    const allowedOrigins = normalizeAllowedOrigins(requestedOrigins)
    const publicHostname = publicationHostname(input.publicHostname)
    const selected = publicationModelIds(modelIds)
    return this.#serialize(async () => {
      if (this.#disposed) throw new PublishedApiError('对外推理 API 已关闭', 'PUBLISHED_API_CLOSED', 409)
      if (this.#listener) throw new PublishedApiError('请先停止当前的对外推理 API', 'PUBLISHED_API_ALREADY_RUNNING', 409)
      try {
        const address = publicationAddress(host, port)
        const bindings = captureBindings(this.#manager, selected)
        const sessionId = randomUUID()
        this.#state = { ...address, status: 'starting', baseURL: null, modelIds: selected, sessionId, allowedOrigins }
        const paths = { certPath, keyPath }
        const tls = await loadTLS(paths, publicHostname ?? address.host)
        const credential = { apiKey: randomBytes(32).toString('hex') }
        const selection = { bindings }
        const admission = new AbortController()
        const handler = this.#makeHandler(this.#manager, {
          getApiKey: () => credential.apiKey, modelIds: selected, bindings, getBindings: () => selection.bindings,
          admissionSignal: admission.signal, allowedOrigins, concurrencyLimit,
        })
        if (typeof handler !== 'function') throw new Error()

        let server
        try {
          server = createServer({
            ...tls.options, handshakeTimeout: 10_000, headersTimeout: 15_000,
            requestTimeout: 60_000, keepAliveTimeout: 5_000, connectionsCheckingInterval: 1_000, maxHeaderSize: 16 * 1024,
          }, (request, response) => {
            Promise.resolve().then(() => {
              if (response.destroyed) return
              if (!credential.apiKey) return sendPublicationStopping(response)
              response.once('finish', () => {
                if (!credential.apiKey) setImmediate(() => server.closeIdleConnections())
              })
              return handler(request, response)
            }).catch(() => {
              if (response.destroyed || response.writableEnded) return
              if (response.headersSent) response.destroy()
              else {
                response.writeHead(500, { 'content-type': 'application/json', 'cache-control': 'no-store' })
                response.end(JSON.stringify({ error: { code: 'PUBLISHED_API_REQUEST_FAILED', message: '推理请求失败' } }))
              }
            })
          })
        } catch {
          throw invalidTLS()
        }

        const sockets = new Map()
        const listener = { server, sockets, credential, paths, selection, handler, admission }
        this.#listener = listener
        server.maxConnections = PUBLISHED_CONCURRENCY_LIMITS.max
        server.maxRequestsPerSocket = 64
        server.setTimeout(120_000, socket => socket.destroy())
        server.on('connection', socket => {
          if (!credential.apiKey) return socket.destroy()
          const key = tcpConnectionKey(socket)
          const connection = { socket, tlsReady: false }
          sockets.set(key, connection)
          socket.once('close', () => {
            if (sockets.get(key) === connection) sockets.delete(key)
          })
        })
        server.on('secureConnection', socket => {
          if (!credential.apiKey) return socket.destroy()
          const connection = sockets.get(tcpConnectionKey(socket))
          if (connection) connection.tlsReady = true
        })
        server.on('tlsClientError', (error, socket) => socket.destroy())
        server.on('clientError', (error, socket) => socket.destroy())
        server.on('error', () => {
          if (this.#state.status !== 'running') return
          void this.#serialize(async () => {
            if (this.#listener === listener) await this.#stopListener()
          }).catch(() => {})
        })

        const ipv6 = isIP(address.host) === 6
        try {
          await listen(server, { ...address, ...(ipv6 ? { ipv6Only: true } : {}) })
        } catch (error) {
          if (error.code === 'EADDRINUSE') throw new PublishedApiError('监听端口已被占用', 'PUBLISHED_API_PORT_IN_USE', 409)
          throw new PublishedApiError('无法监听指定的本机地址和端口', 'PUBLISHED_API_BIND_FAILED', 503)
        }
        const current = captureBindings(this.#manager, selected)
        if (selected.some(id => current.get(id) !== bindings.get(id))) {
          throw new PublishedApiError('启动期间模型的发布绑定发生变化，请重新发布', 'PUBLISHED_API_MODEL_CHANGED', 409)
        }
        const actualPort = server.address().port
        const urlHost = publicHostname ?? (ipv6 ? `[${address.host}]` : address.host)
        this.#state = { status: 'running', host: address.host, port: actualPort,
          baseURL: `https://${urlHost}:${actualPort}/v1`, modelIds: selected, modelRevision: 1, sessionId, allowedOrigins,
          ...(publicHostname ? { publicHostname } : {}), tlsExpiresAt: tls.tlsExpiresAt }
        return { publishedApi: this.snapshot(), apiKey: credential.apiKey }
      } catch (error) {
        await this.#stopListener()
        if (error instanceof PublishedApiError) throw error
        throw new PublishedApiError('无法启动对外推理 API', 'PUBLISHED_API_START_FAILED', 503)
      }
    })
  }

  #activeListener(expectedSessionId) {
    const listener = this.#listener
    if (!listener || this.#state.status !== 'running' || this.#state.sessionId !== expectedSessionId) {
      throw new PublishedApiError('发布状态已变更，请刷新状态后重试', 'PUBLISHED_API_SESSION_CHANGED', 409)
    }
    return listener
  }

  async rotateKey(expectedSessionId) {
    return this.#serialize(() => {
      const listener = this.#activeListener(expectedSessionId)
      const apiKey = randomBytes(32).toString('hex')
      const sessionId = randomUUID()
      listener.credential.apiKey = apiKey
      this.#state = { ...this.#state, sessionId }
      return { publishedApi: this.snapshot(), apiKey }
    })
  }

  async updateModels(expectedSessionId, expectedModelRevision, modelIds) {
    const selected = publicationModelIds(modelIds)
    return this.#serialize(() => {
      const listener = this.#activeListener(expectedSessionId)
      const currentRevision = this.#state.modelRevision
      if (currentRevision !== expectedModelRevision) {
        throw new PublishedApiError('已发布的模型名单发生变化，请核对当前名单后重试', 'PUBLISHED_API_MODELS_CHANGED', 409)
      }
      const bindings = captureBindings(this.#manager, selected)
      listener.selection.bindings = bindings
      this.#state = { ...this.#state, modelIds: selected, modelRevision: currentRevision + 1 }
      return { publishedApi: this.snapshot() }
    })
  }

  async reloadTLS(expectedSessionId) {
    return this.#serialize(async () => {
      const listener = this.#activeListener(expectedSessionId)
      const { publicHostname, host } = this.#state
      const tls = await loadTLS(listener.paths, publicHostname ?? host)
      try {
        createSecureContext(tls.options)
        listener.server.setSecureContext(tls.options)
      } catch {
        throw invalidTLS()
      }
      this.#state = { ...this.#state, tlsExpiresAt: tls.tlsExpiresAt }
      return { publishedApi: this.snapshot() }
    })
  }

  async #stopListener(graceMs = 0) {
    const listener = this.#listener
    if (listener) {
      this.#state = { ...this.#state, status: 'stopping' }
      listener.credential.apiKey = null
      try {
        const closed = closeListener(listener, graceMs)
        if (graceMs > 0) listener.admission.abort()
        await closed
      } finally {
        this.#listener = null
        this.#state = stoppedSnapshot()
      }
    } else this.#state = stoppedSnapshot()
  }

  async stop(expectedSessionId, { drain = false } = {}) {
    return this.#serialize(async () => {
      if (drain || expectedSessionId !== undefined) this.#activeListener(expectedSessionId)
      await this.#stopListener(drain ? DRAIN_STOP_SECONDS * 1000 : 0)
      return { publishedApi: this.snapshot() }
    })
  }

  async close() {
    return this.#serialize(async () => {
      this.#disposed = true
      await this.#stopListener()
    })
  }
}
