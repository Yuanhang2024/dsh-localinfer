import dns from 'node:dns/promises'
import { validateHeaderValue } from 'node:http'
import https from 'node:https'
import { BlockList, isIP } from 'node:net'

const HF = 'huggingface'
const MS = 'modelscope'
const sourceHosts = new Map([
  ['huggingface.co', HF], ['www.huggingface.co', HF],
  ['modelscope.cn', MS], ['www.modelscope.cn', MS],
  ['modelscope.ai', MS], ['www.modelscope.ai', MS],
])
const hfCdn = new Set([
  'cdn-lfs.huggingface.co', 'cdn-lfs.hf.co', 'cdn-lfs-us-1.hf.co', 'cdn-lfs-eu-1.hf.co',
  'cas-bridge.xethub.hf.co', 'cas-server.xethub.hf.co', 'transfer.xethub.hf.co',
  'cas-bridge.xethub-eu.hf.co', 'cas-server.xethub-eu.hf.co', 'transfer.xethub-eu.hf.co',
  'us.aws.cdn.hf.co', 'us.gcp.cdn.hf.co',
])
const redirects = new Set([301, 302, 303, 307, 308])
const forwardedHeaders = new Set(['range', 'if-range', 'if-match', 'if-none-match', 'if-modified-since', 'if-unmodified-since'])
const repoPart = /^[a-z0-9_][a-z0-9_.-]{0,95}$/i
const hfReserved = new Set(['api', 'collections', 'datasets', 'docs', 'organizations', 'spaces'])
const reservedFilename = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(?: *\.|$)/i
const commitId = /^[a-f0-9]{40}$/i
const sha256Id = /^[a-f0-9]{64}$/i
const ggufPart = /^(.*)-(\d{1,6})-of-(\d{1,6})\.gguf$/i
const MAX_SOURCE_URL = 4096
const MAX_HTTP_URL = 16 * 1024
const MAX_REDIRECTS = 5
const MAX_ADDRESSES = 6
const DNS_TIMEOUT = 5_000
const HEADERS_TIMEOUT = 8_000
const BODY_IDLE_TIMEOUT = 30_000
const METADATA_TIMEOUT = 45_000
const MAX_METADATA_BYTES = 8 * 1024 * 1024
const MAX_ENTRIES = 8192
const MAX_PAGES = 16

export class ModelDownloadError extends Error {
  constructor(message, code = 'MODEL_DOWNLOAD_ERROR', status = 400) {
    super(message)
    this.name = 'ModelDownloadError'
    this.code = code
    this.status = status
  }
}

const invalidUrl = () => new ModelDownloadError('请输入有效的 Hugging Face 或 ModelScope HTTPS 模型仓库或文件链接。', 'MODEL_DOWNLOAD_URL')
const invalidPath = (status = 400) => new ModelDownloadError('来源包含不能安全保存到本机的文件路径。', 'MODEL_DOWNLOAD_PATH', status)
const missingPath = () => new ModelDownloadError('指定的仓库文件或目录不存在，或目录内没有文件。', 'MODEL_DOWNLOAD_FILE_NOT_FOUND', 404)
const metadataError = () => new ModelDownloadError('来源未返回可验证的仓库版本或文件清单。', 'MODEL_DOWNLOAD_METADATA', 502)
const tooMuchMetadata = () => new ModelDownloadError('仓库文件清单超过可处理范围。', 'MODEL_DOWNLOAD_METADATA_LIMIT', 422)
const redirectError = () => new ModelDownloadError('模型来源重定向到了不受支持的 HTTPS 地址。', 'MODEL_DOWNLOAD_REDIRECT', 502)
const aborted = () => new ModelDownloadError('模型下载请求已取消。', 'MODEL_DOWNLOAD_ABORTED', 499)
const timedOut = host => new ModelDownloadError(`连接 ${host} 超时，请检查网络后重试。`, 'MODEL_DOWNLOAD_TIMEOUT', 504)

function validRevision(value) {
  return value.length <= 256 && value !== '@' && !value.includes('..') && !value.includes('@{')
    && !/[~^:?*\[\\%\s\p{Cc}\p{Cf}\p{Cs}]/u.test(value)
    && value.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.') && !part.endsWith('.lock'))
}

function validFilePath(value) {
  return typeof value === 'string' && value.length <= 1024 && value.split('/').every(part => (
    part && Buffer.byteLength(part) <= 255 && !/[<>:"\\|?*\p{Cc}\p{Cf}\p{Cs}]/u.test(part)
    && !/[. ]$/.test(part) && !/%[a-f0-9]{2}/i.test(part) && !/^\.git$/i.test(part)
    && !/~\d+(?:\.|$)/.test(part) && !reservedFilename.test(part)
  ))
}

function decodeSegment(value) {
  try { return decodeURIComponent(value) } catch { throw invalidUrl() }
}

// Read path components before URL normalizes literal and percent-encoded dot segments.
function splitSourceUrl(input) {
  if (typeof input !== 'string') throw invalidUrl()
  const text = input.trim()
  if (text.length > MAX_SOURCE_URL || /[\x00-\x1f\x7f\\]/.test(text)) throw invalidUrl()
  const match = /^https:\/\/([a-z0-9.-]+)(?::443)?(\/[^?#]*)?(?:\?[^#]*)?(?:#.*)?$/i.exec(text)
  if (!match) throw invalidUrl()
  const hostname = match[1].toLowerCase()
  const provider = sourceHosts.get(hostname)
  if (!provider) throw invalidUrl()
  const parts = (match[2] ?? '').split('/').slice(1)
  if (parts.at(-1) === '') parts.pop()
  if (parts.some(part => !part || /^(?:\.|%2e){1,2}$/i.test(part))) throw invalidUrl()
  return { provider, parts, url: new URL(text) }
}

function readFilePath(parts) {
  const decoded = parts.map(decodeSegment)
  if (decoded.some(part => part.includes('/'))) throw invalidPath()
  const path = decoded.join('/')
  if (!validFilePath(path)) throw invalidPath()
  return path
}

function modelScopeQuery(url) {
  // URLSearchParams otherwise substitutes invalid percent-encoded UTF-8.
  decodeSegment(url.search)
  const relevant = new Map()
  for (const [name, value] of url.searchParams) {
    const key = name.toLowerCase()
    if (key !== 'revision' && key !== 'filepath') continue
    if (relevant.has(key) || !value) throw invalidUrl()
    relevant.set(key, value)
  }
  const revision = relevant.get('revision') ?? null
  const path = relevant.get('filepath') ?? null
  if (path !== null && !validFilePath(path)) throw invalidPath()
  url.search = ''
  if (revision !== null) url.searchParams.set('Revision', revision)
  if (path !== null) url.searchParams.set('FilePath', path)
  return { revision, path }
}

export function parseModelDownloadUrl(input) {
  const { provider, parts, url } = splitSourceUrl(input)
  const msApiFile = provider === MS && parts.slice(0, 3).join('/') === 'api/v1/models'
  if (provider === MS) {
    if (msApiFile) parts.splice(0, 3)
    else if (parts.shift() !== 'models') throw invalidUrl()
  }
  const [owner, name] = parts.splice(0, 2).map(decodeSegment)
  if (!owner || !name || !repoPart.test(owner) || !repoPart.test(name) || /[.]git$/i.test(name)
    || !validFilePath(`${owner}/${name}`) || (provider === HF && hfReserved.has(owner.toLowerCase()))) throw invalidUrl()

  const [route, ...rest] = parts
  let revision = null
  let path = null
  let pathType
  if (msApiFile || (provider === MS && route === 'files')) {
    if ((msApiFile && route !== 'repo') || rest.length) throw invalidUrl()
    const query = modelScopeQuery(url)
    revision = query.revision
    path = query.path
    if (msApiFile && path === null) throw invalidUrl()
    if (path !== null) pathType = 'file'
  } else {
    url.search = ''
    if (route !== undefined) {
      const tree = route === 'tree' && provider === HF
      const file = route === 'resolve' || (provider === HF && route === 'blob') || (provider === MS && route === 'file')
      if ((!tree && !file) || !rest.length) throw invalidUrl()
      revision = decodeSegment(rest.shift())
      if (rest.length) {
        path = readFilePath(rest)
        pathType = tree ? 'directory' : 'file'
      } else if (file) throw invalidUrl()
    }
  }
  if (revision !== null && !validRevision(revision)) throw invalidUrl()
  url.hash = ''
  return { provider, repo: `${owner}/${name}`, revision, path, sourceUrl: url.href, ...(pathType && { pathType }) }
}

export function validateDownloadNetwork(value = 'dual') {
  if (value === 'ipv6' || value === 'ipv4' || value === 'dual') return value
  throw new ModelDownloadError('请选择 IPv4、原生 IPv6 或双栈下载。', 'MODEL_DOWNLOAD_NETWORK')
}

function hostProvider(host) {
  if (hfCdn.has(host)) return HF
  if (/^cdn-lfs(?:-[a-z]{2}-\d{1,2})?\.modelscope\.(?:cn|ai)$/.test(host)) return MS
  return sourceHosts.get(host)
}

function secureUrl(input, base) {
  const text = input instanceof URL ? input.href : input
  if (typeof text !== 'string' || !text || text.length > MAX_HTTP_URL || /[\x00-\x20\x7f\\]/.test(text)) throw redirectError()
  if ((!base || /^[a-z][a-z\d+.-]*:/i.test(text)) && !/^https:\/\/[^/?#]+/i.test(text)) throw redirectError()
  if (/^(?:https:)?\/\/[^/?#]*@/i.test(text) || text.startsWith('///')) throw redirectError()
  let url
  try { url = new URL(text, base) } catch { throw redirectError() }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash || !hostProvider(url.hostname)) throw redirectError()
  return url
}

function subnets(family, ranges) {
  const list = new BlockList()
  for (const [address, bits] of ranges) list.addSubnet(address, bits, family)
  return list
}

const nonPublicV4 = subnets('ipv4', [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
])
const globalV6 = subnets('ipv6', [['2000::', 3]])
const nonNativeV6 = subnets('ipv6', [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]])

function publicAddress({ address, family }) {
  if (isIP(address) !== family) return false
  if (family === 4) return !nonPublicV4.check(address, 'ipv4')
  // Global unicast excludes ULA, link-local, mapped IPv4 and the standard NAT64 prefixes.
  return family === 6 && !address.includes('%') && globalV6.check(address, 'ipv6') && !nonNativeV6.check(address, 'ipv6')
}

async function lookupHost(host, signal) {
  if (signal?.aborted) throw aborted()
  let timeout, onAbort
  const interrupted = new Promise((_, reject) => {
    timeout = setTimeout(() => reject(timedOut(host)), DNS_TIMEOUT)
    onAbort = () => reject(aborted())
    signal?.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([dns.lookup(host, { all: true, order: 'verbatim' }), interrupted])
  } catch (error) {
    if (error instanceof ModelDownloadError) throw error
    throw new ModelDownloadError(`无法解析模型来源 ${host}，请检查 DNS。`, 'MODEL_DOWNLOAD_DNS', 502)
  } finally {
    clearTimeout(timeout)
    signal?.removeEventListener('abort', onAbort)
  }
}

const ipv6Unavailable = host => new ModelDownloadError(`${host} 没有可用的公网原生 IPv6 地址（AAAA）。`, 'MODEL_DOWNLOAD_IPV6_UNAVAILABLE', 422)

function ipv6Bytes(address) {
  const [head, tail] = new URL(`https://[${address}]`).hostname.slice(1, -1).split('::')
  const start = head ? head.split(':') : []
  const end = tail ? tail.split(':') : []
  const words = [...start, ...Array(8 - start.length - end.length).fill('0'), ...end]
  return words.flatMap(word => {
    const value = Number.parseInt(word, 16)
    return [value >> 8, value & 255]
  })
}

async function discoverNat64(signal) {
  // RFC 7050 uses the synthesized AAAA records for 192.0.0.170 and .171 to expose a DNS64 prefix.
  const results = await lookupHost('ipv4only.arpa', signal).catch(error => {
    if (signal?.aborted) throw error
    return []
  })
  const prefixes = new BlockList()
  const layouts = [
    [32, 4, 5, 6, 7], [40, 5, 6, 7, 9], [48, 6, 7, 9, 10],
    [56, 7, 9, 10, 11], [64, 9, 10, 11, 12], [96, 12, 13, 14, 15],
  ]
  for (const item of results) {
    if (item.family !== 6 || !publicAddress(item)) continue
    const bytes = ipv6Bytes(item.address)
    for (const [bits, a, b, c, d] of layouts) {
      if (bits < 96 && bytes[8] !== 0) continue
      if (bytes[a] === 192 && bytes[b] === 0 && bytes[c] === 0 && (bytes[d] === 170 || bytes[d] === 171)) {
        prefixes.addSubnet(item.address, bits, 'ipv6')
      }
    }
  }
  return prefixes
}

async function approvedAddresses(host, network, signal, dns64) {
  const results = await lookupHost(host, signal)
  const approved = [...new Map(results.filter(publicAddress).map(item => [item.address, item])).values()]
  if (network === 'ipv4') {
    const ipv4 = approved.filter(item => item.family === 4)
    if (!ipv4.length) throw new ModelDownloadError(`${host} 没有可用的公网 IPv4 地址。`, 'MODEL_DOWNLOAD_IPV4_UNAVAILABLE', 422)
    return ipv4.slice(0, MAX_ADDRESSES)
  }
  if (network === 'ipv6') {
    const global = approved.filter(item => item.family === 6)
    if (!global.length) throw ipv6Unavailable(host)
    dns64.prefixes ??= discoverNat64(signal)
    const prefixes = await dns64.prefixes
    const native = global.filter(item => !prefixes.check(item.address, 'ipv6'))
    if (!native.length) throw ipv6Unavailable(host)
    return native.slice(0, MAX_ADDRESSES)
  }
  if (!approved.length) throw new ModelDownloadError(`${host} 没有可用的公网 IP 地址。`, 'MODEL_DOWNLOAD_ADDRESS_BLOCKED', 422)
  const preferred = approved.filter(item => item.family === approved[0].family)
  const alternate = approved.filter(item => item.family !== approved[0].family)
  const interleaved = []
  for (let index = 0; interleaved.length < MAX_ADDRESSES && (preferred[index] || alternate[index]); index++) {
    if (preferred[index]) interleaved.push(preferred[index])
    if (alternate[index]) interleaved.push(alternate[index])
  }
  return interleaved.slice(0, MAX_ADDRESSES)
}

function requestAt(url, { address, family }, headers, signal) {
  if (signal?.aborted) return Promise.reject(aborted())
  const host = url.hostname
  return new Promise((resolve, reject) => {
    let response
    const cleanup = () => {
      clearTimeout(headerTimer)
      signal?.removeEventListener('abort', onAbort)
    }
    const connectionFailed = () => new ModelDownloadError(`无法与 ${host} 建立 HTTPS 连接，请检查网络。`, 'MODEL_DOWNLOAD_CONNECTION', 502)
    const request = https.request({
      // The socket connects to the validated IP. TLS and HTTP still use the original hostname.
      hostname: address, family, port: 443, autoSelectFamily: false, servername: host, rejectUnauthorized: true,
      agent: false, method: 'GET', path: url.pathname + url.search, maxHeaderSize: 32 * 1024,
      headers: { ...headers, host },
    }, incoming => {
      response = incoming
      clearTimeout(headerTimer)
      response.once('close', cleanup)
      response.on('error', () => {})
      response.setTimeout(BODY_IDLE_TIMEOUT, () => response.destroy(timedOut(host)))
      resolve(response)
    })
    const headerTimer = setTimeout(() => request.destroy(timedOut(host)), HEADERS_TIMEOUT)
    const onAbort = () => (response ?? request).destroy(aborted())
    request.on('error', error => {
      if (response) return
      cleanup()
      reject(error instanceof ModelDownloadError ? error : connectionFailed())
    })
    signal?.addEventListener('abort', onAbort, { once: true })
    request.end()
  })
}

function publicHeaders(extra, metadata) {
  const headers = {
    accept: metadata ? 'application/json' : '*/*',
    'accept-encoding': 'identity',
    'user-agent': 'Mozilla/5.0 (compatible; LocalInfer/1.0)',
  }
  for (const [name, value] of Object.entries(extra ?? {})) {
    const key = name.toLowerCase()
    if (!forwardedHeaders.has(key)) continue
    try { validateHeaderValue(key, value) } catch {
      throw new ModelDownloadError('下载请求头无效。', 'MODEL_DOWNLOAD_HEADERS')
    }
    headers[key] = value
  }
  return headers
}

async function openHttps(input, { network, signal, headers: extra, metadataPath, dns64 = {} }) {
  let url = secureUrl(input)
  const provider = hostProvider(url.hostname)
  const headers = publicHeaders(extra, Boolean(metadataPath))
  for (let hop = 0; ; hop++) {
    if (hostProvider(url.hostname) !== provider || (metadataPath && (!sourceHosts.has(url.hostname) || !metadataPath(url)))) throw redirectError()
    const candidates = await approvedAddresses(url.hostname, network, signal, dns64)
    let response, lastError
    for (const address of candidates) {
      try {
        response = await requestAt(url, address, headers, signal)
        break
      } catch (error) {
        if (signal?.aborted) throw aborted()
        lastError = error
      }
    }
    if (!response) throw lastError
    if (!redirects.has(response.statusCode)) return response
    const location = response.headers.location
    response.destroy()
    if (hop >= MAX_REDIRECTS) throw new ModelDownloadError('模型来源重定向次数过多。', 'MODEL_DOWNLOAD_REDIRECT_LIMIT', 502)
    if (!location) throw redirectError()
    url = secureUrl(location, url)
  }
}

export async function openModelDownload(url, { network, signal, headers } = {}) {
  return openHttps(url, { network: validateDownloadNetwork(network), signal, headers })
}

function upstreamError(status) {
  if (status === 401 || status === 403) return new ModelDownloadError('来源需要登录、授权或同意访问条款，仅支持可匿名访问的公开仓库。', 'MODEL_DOWNLOAD_ACCESS', 403)
  if (status === 404) return new ModelDownloadError('公开仓库、仓库版本或指定路径不存在。', 'MODEL_DOWNLOAD_NOT_FOUND', 404)
  if (status === 429) return new ModelDownloadError('来源限制了请求频率，请稍后重试。', 'MODEL_DOWNLOAD_RATE_LIMIT', 429)
  if (!Number.isInteger(status)) return metadataError()
  return new ModelDownloadError(`读取模型来源信息失败（HTTP ${status}）。`, 'MODEL_DOWNLOAD_HTTP', 502)
}

async function readJson(url, options) {
  const matches = candidate => candidate.pathname === url.pathname && candidate.search === url.search
  const response = await openHttps(url, { ...options, metadataPath: matches })
  try {
    if (response.statusCode !== 200) throw upstreamError(response.statusCode)
    if (!/^application\/(?:[a-z0-9.+-]+\+)?json(?:\s*;|$)/i.test(response.headers['content-type'] ?? '')) throw metadataError()
    if (Number(response.headers['content-length']) > MAX_METADATA_BYTES) throw tooMuchMetadata()
    let size = 0
    const buffers = []
    for await (const buffer of response) {
      size += buffer.length
      if (size > MAX_METADATA_BYTES) throw tooMuchMetadata()
      buffers.push(buffer)
    }
    return { body: JSON.parse(Buffer.concat(buffers, size).toString('utf8')), link: response.headers.link }
  } catch (error) {
    if (options.signal?.aborted) throw aborted()
    if (error instanceof ModelDownloadError) throw error
    throw metadataError()
  } finally {
    response.destroy()
  }
}

const encodePath = path => path.split('/').map(encodeURIComponent).join('/')
const parentPath = path => path.slice(0, Math.max(0, path.lastIndexOf('/')))
const treeRoot = source => source.pathType === 'directory' ? source.path : source.path ? parentPath(source.path) : ''

function hfPage(link, url, first) {
  if (!link) return null
  const match = /<([^<>]+)>\s*;\s*rel=(?:"next"|next)(?:\s*[,;]|$)/i.exec(link)
  if (!match) return null
  const next = secureUrl(match[1], url)
  if (next.origin !== first.origin || next.pathname !== first.pathname || !next.searchParams.get('cursor')
    || [...next.searchParams.keys()].some(key => !['cursor', 'recursive', 'expand'].includes(key))) throw metadataError()
  return next
}

async function hfMetadata(source, options) {
  const base = `https://huggingface.co/api/models/${encodePath(source.repo)}`
  const info = new URL(source.revision === null ? base : `${base}/revision/${encodeURIComponent(source.revision)}`)
  for (const field of ['sha', 'private', 'gated']) info.searchParams.append('expand', field)
  const { body } = await readJson(info, options)
  if (body?.private || body?.gated) throw upstreamError(403)
  if (typeof body?.sha !== 'string' || !commitId.test(body.sha)) throw metadataError()
  const revision = body.sha.toLowerCase()
  const root = treeRoot(source)
  const first = new URL(`${base}/tree/${revision}${root ? `/${encodePath(root)}` : ''}`)
  first.searchParams.set('recursive', String(source.pathType !== 'file'))
  const entries = []
  const visited = new Set()
  let count = 0
  for (let page = first; page; ) {
    if (visited.size >= MAX_PAGES) throw tooMuchMetadata()
    if (visited.has(page.href)) throw metadataError()
    visited.add(page.href)
    const { body: chunk, link } = await readJson(page, options)
    if (!Array.isArray(chunk)) throw metadataError()
    count += chunk.length
    if (count > MAX_ENTRIES) throw tooMuchMetadata()
    for (const item of chunk) {
      if (item?.type !== 'file') continue
      const lfs = item.lfs
      const file = { path: item.path, size: lfs?.size ?? item.size }
      if (lfs != null) {
        if (typeof lfs.oid !== 'string' || !sha256Id.test(lfs.oid)) throw metadataError()
        file.sha256 = lfs.oid.toLowerCase()
      } else if (!item.xetHash && typeof item.oid === 'string' && commitId.test(item.oid)) {
        file.gitBlobId = item.oid.toLowerCase()
      }
      entries.push(file)
    }
    page = hfPage(link, page, first)
  }
  const downloadUrl = path => `https://huggingface.co/${encodePath(source.repo)}/resolve/${revision}/${encodePath(path)}`
  return { revision, entries, downloadUrl }
}

async function msJson(url, options) {
  const { body } = await readJson(url, options)
  const code = body?.Code
  if (typeof code === 'number' && code >= 400 && code < 600) throw upstreamError(code)
  if (code !== 200 || body.Success === false || !body.Data || typeof body.Data !== 'object') throw metadataError()
  return body.Data
}

async function modelScopeMetadata(source, options) {
  const host = new URL(source.sourceUrl).hostname.replace(/^www\./, '')
  const api = `https://${host}/api/v1/models/${encodePath(source.repo)}`
  const ref = source.revision
  let revision = ref
  if (ref === null || !commitId.test(ref)) {
    const { RevisionMap: refs } = await msJson(new URL(`${api}/revisions`), options)
    if (!refs || !Array.isArray(refs.Branches) || !Array.isArray(refs.Tags)) throw metadataError()
    const branchRef = ref?.startsWith('refs/heads/')
    const tagRef = ref?.startsWith('refs/tags/')
    const branches = branchRef || !tagRef ? refs.Branches : []
    const tags = tagRef || !branchRef ? refs.Tags : []
    const name = ref?.replace(/^refs\/(?:heads|tags)\//, '') ?? 'master'
    const match = [...branches, ...tags].find(item => item?.Revision === name)
      ?? (ref === null ? refs.Branches.find(item => item?.Revision === 'main') : undefined)
    if (!match) throw upstreamError(404)
    revision = match.Sha
  }
  if (typeof revision !== 'string' || !commitId.test(revision)) throw metadataError()
  revision = revision.toLowerCase()
  const list = new URL(`${api}/repo/files`)
  list.searchParams.set('Revision', revision)
  list.searchParams.set('Recursive', String(source.pathType !== 'file'))
  const root = treeRoot(source)
  if (root) list.searchParams.set('Root', root)
  const { Files: files } = await msJson(list, options)
  if (files === null && root) throw missingPath()
  if (!Array.isArray(files)) throw metadataError()
  if (files.length > MAX_ENTRIES) throw tooMuchMetadata()
  const entries = []
  for (const item of files) {
    if (item?.Type !== 'blob' || ['120000', '40960'].includes(String(item.Mode))) continue
    const file = { path: item.Path, size: item.Size }
    if (typeof item.Sha256 === 'string' && sha256Id.test(item.Sha256)) file.sha256 = item.Sha256.toLowerCase()
    entries.push(file)
  }
  const downloadUrl = path => {
    const url = new URL(`${api}/repo`)
    url.searchParams.set('Revision', revision)
    url.searchParams.set('FilePath', path)
    return url.href
  }
  return { revision, entries, downloadUrl }
}

function selectEntries(source, entries) {
  if (source.path === null) return entries
  if (source.pathType === 'directory') return entries.filter(file => typeof file.path === 'string' && file.path.startsWith(`${source.path}/`))
  const file = entries.find(item => item.path === source.path)
  if (!file) throw missingPath()
  const wanted = ggufPart.exec(source.path)
  if (!wanted || Number(wanted[2]) < 1 || Number(wanted[2]) > Number(wanted[3])) return [file]
  return entries.filter(item => {
    if (typeof item.path !== 'string') return false
    const part = ggufPart.exec(item.path)
    return part && part[1] === wanted[1] && part[3] === wanted[3] && part[2].length === wanted[2].length
      && Number(part[2]) > 0 && Number(part[2]) <= Number(wanted[3])
  })
}

function buildFiles(entries, downloadUrl) {
  if (!entries.length) throw missingPath()
  if (entries.length > 4096) throw tooMuchMetadata()
  const seen = new Map()
  return entries.map(file => {
    if (!validFilePath(file.path)) throw invalidPath(422)
    if (!Number.isSafeInteger(file.size) || file.size < 0) throw metadataError()
    const parts = file.path.split('/')
    let prefix = ''
    for (const [index, segment] of parts.entries()) {
      prefix += (index ? '/' : '') + segment
      const key = prefix.normalize('NFC').toUpperCase()
      const isFile = index === parts.length - 1
      const entry = seen.get(key)
      if (entry && (entry.isFile || isFile || entry.prefix !== prefix)) throw invalidPath(422)
      seen.set(key, { prefix, isFile })
    }
    const url = downloadUrl(file.path)
    if (url.length > MAX_SOURCE_URL) throw invalidPath(422)
    return { ...file, url }
  }).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
}

export async function resolveModelDownload(source, { network, signal } = {}) {
  const parsed = parseModelDownloadUrl(source?.sourceUrl)
  network = validateDownloadNetwork(network)
  const deadline = AbortSignal.timeout(METADATA_TIMEOUT)
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline
  try {
    const options = { network, signal: combined, dns64: {} }
    const { revision, entries, downloadUrl } = await (parsed.provider === HF ? hfMetadata(parsed, options) : modelScopeMetadata(parsed, options))
    return { revision, files: buildFiles(selectEntries(parsed, entries), downloadUrl) }
  } catch (error) {
    if (deadline.aborted && !signal?.aborted) throw new ModelDownloadError('读取模型来源信息超时，请检查网络后重试。', 'MODEL_DOWNLOAD_TIMEOUT', 504)
    throw error
  }
}
