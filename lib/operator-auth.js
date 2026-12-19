import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'

function isLoopback(address) {
  const family = isIP(address)
  if (family === 4) return address.startsWith('127.')
  if (family !== 6 || address.includes('%')) return false
  const { hostname } = new URL(`http://[${address}]`)
  return hostname === '[::1]' || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(hostname)
}

const forbiddenOrigin = () => ({ ok: false, status: 403, message: '请求来源与 DSH 不匹配。' })
const unauthorized = () => ({ ok: false, status: 401, message: '需要有效的 DSH 操作会话。' })
const unavailable = () => ({ ok: false, status: 503, message: '无法验证 DSH 操作会话。' })

function legacyAuthority(headers, port) {
  const host = headers.host
  if (typeof host !== 'string' || /[\s\\/?#@]/.test(host) || headers['sec-fetch-site'] === 'cross-site') return null
  const address = new URL('http://' + host)
  const hostname = address.hostname.replace(/^\[|\]$/g, '')
  if ((hostname !== 'localhost' && !isLoopback(hostname)) || Number(address.port || 80) !== port) return null
  if (headers.origin !== undefined) {
    if (typeof headers.origin !== 'string') return null
    const source = new URL(headers.origin)
    if (source.protocol !== 'dsh-app:' && source.origin !== address.origin) return null
  }
  return address.host
}

/** Use the Host's authorization for the original request whenever it is available. */
export async function authorizeRequest(request, fetchImpl = globalThis.fetch, connection, admittedPeer) {
  if (!isLoopback(request.socket?.remoteAddress)) {
    return { ok: false, status: 403, message: '请通过本机 DSH 操作此推理控制台。' }
  }
  // A WebServer authenticated route supplies a trusted peer, not an HTTP
  // header. This is also important for single-use credentials. When a carrier
  // does not supply one, use its own source and credential verifier directly.
  if (admittedPeer !== undefined || typeof connection?.admit === 'function') {
    try {
      const admission = admittedPeer !== undefined ? {peer:admittedPeer} : await connection.admit(request)
      if (!admission || typeof admission !== 'object') return unavailable()
      if ('rejection' in admission) {
        return admission.rejection === 401 ? unauthorized() : admission.rejection === 403 ? forbiddenOrigin() : unavailable()
      }
      const peer = admission.peer
      if (peer?.signal?.aborted !== false) return unauthorized()
      if (peer.principal?.kind !== 'owner') return forbiddenOrigin()
      return { ok:true }
    } catch { return unavailable() }
  }
  if (typeof connection?.requestRejection === 'function') {
    try {
      const status = await connection.requestRejection(request)
      if (status === undefined) return { ok: true }
      if (status === 401) return unauthorized()
      if (status === 403) return forbiddenOrigin()
      return unavailable()
    } catch {
      return unavailable()
    }
  }

  const port = request.socket.localPort
  if (!Number.isInteger(port) || port < 1 || port > 65535) return unavailable()
  const headers = request.headers ?? {}
  let authority
  try { authority = legacyAuthority(headers, port) } catch { return forbiddenOrigin() }
  if (!authority) return forbiddenOrigin()

  const loopback = request.socket.localAddress === '::1' ? '[::1]' : '127.0.0.1'
  try {
    const response = await fetchImpl(`http://${loopback}:${port}/api/llm/listProviders`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(2500),
      headers: {
        host: authority, 'content-type': 'application/json',
        ...(typeof headers.cookie === 'string' && headers.cookie ? { cookie: headers.cookie } : {}),
      },
      body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: 'llm/listProviders', payload: { args: {} } }),
    })
    if (response.status === 401) return unauthorized()
    if (response.status === 403) return forbiddenOrigin()
    if (!response.ok) return unavailable()
    const body = await response.json()
    return body?.result?.ok === true && Array.isArray(body.result.value) ? { ok: true } : unavailable()
  } catch {
    return unavailable()
  }
}
