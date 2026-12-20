import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { checkCuratedUpdates, compareCuratedVersions, MAX_CURATED_BYTES, parseCurated, validateCurated } from './curated-schema.js'

const OFFICIAL = 'https://raw.githubusercontent.com/Yuanhang2024/dsh-localinfer-recipes/main/index-v3.json'
const messages = {
  BUNDLED: '内置项目目录不可用 / Bundled project catalog unavailable',
  STORAGE: '无法安全读写项目缓存，请检查本地数据目录 / Check access to the local project cache',
  STALE: '项目缓存已改变，请重新加载 / Project cache changed; reload and retry',
  BUSY: '项目目录正在刷新 / Project refresh in progress',
  CANCELLED: '项目刷新已取消 / Project refresh cancelled',
  TIMEOUT: '项目刷新超时 / Project refresh timed out',
  NETWORK: '无法获取项目目录，缓存未更改 / Project catalog unavailable; cache unchanged',
  INVALID: '项目目录无效，缓存未更改 / Invalid project catalog; cache unchanged',
  VERSION: '项目版本或来源冲突，缓存未更改 / Project version or source conflict; cache unchanged',
}
const failure = key => Object.assign(new Error(messages[key]), { code: `CURATED_${key}`, status: 409 })
const decode = bytes => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

// Only a manual refresh reaches the network. Neither a request nor a row can
// supply the destination, headers or credentials. A late fetch has no writer.
async function download(fetchImpl, parent) {
  const deadline = AbortSignal.timeout(12_000)
  const signal = parent ? AbortSignal.any([parent, deadline]) : deadline
  const { promise: interrupted, reject: interrupt } = Promise.withResolvers()
  let reader
  async function receive() {
    signal.throwIfAborted()
    const response = await fetchImpl(OFFICIAL, {
      method: 'GET', signal, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
      headers: { accept: 'application/json, text/plain', 'accept-encoding': 'identity' },
    })
    if (signal.aborted) { response.body?.cancel().catch(() => {}); throw failure('CANCELLED') }
    reader = response.body.getReader()
    const length = response.headers.get('content-length'), encoding = response.headers.get('content-encoding')
    if (response.status !== 200 || response.redirected || response.url && response.url !== OFFICIAL ||
        response.headers.has('content-range') || encoding !== null && encoding.toLowerCase() !== 'identity' ||
        length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_CURATED_BYTES)) throw failure('NETWORK')
    const bytes = Buffer.alloc(MAX_CURATED_BYTES)
    let used = 0
    for (;;) {
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      if (!(value instanceof Uint8Array) || !value.byteLength || used + value.byteLength > bytes.length) throw failure('NETWORK')
      bytes.set(value, used)
      used += value.byteLength
    }
    if (length !== null && Number(length) !== used) throw failure('NETWORK')
    return bytes.subarray(0, used)
  }
  let bytes
  signal.addEventListener('abort', interrupt, { once: true })
  try { bytes = await Promise.race([receive(), interrupted]) } catch {
    reader?.cancel().catch(() => {})
    throw failure(parent?.aborted ? 'CANCELLED' : deadline.aborted ? 'TIMEOUT' : 'NETWORK')
  } finally {
    signal.removeEventListener('abort', interrupt)
    reader?.releaseLock()
  }
  try { return parseCurated(decode(bytes)) } catch { throw failure('INVALID') }
}

const stat = path => lstatSync(path, { bigint: true, throwIfNoEntry: false })
const identity = info => `${info.dev}:${info.ino}`
const stamp = info => `${identity(info)}:${info.size}:${info.mtimeNs}:${info.ctimeNs}:${info.nlink}`
function readBytes(file, info, limit) {
  if (!info?.isFile() || info.size > limit) throw failure('STORAGE')
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    if (stamp(fstatSync(fd, { bigint: true })) !== stamp(info)) throw failure('STALE')
    const bytes = Buffer.alloc(Number(info.size))
    let used = 0
    while (used < bytes.length) {
      const n = readSync(fd, bytes, used, bytes.length - used, used)
      if (!n) throw failure('STALE')
      used += n
    }
    if (stamp(fstatSync(fd, { bigint: true })) !== stamp(info)) throw failure('STALE')
    return bytes
  } finally { closeSync(fd) }
}

function loadPackage() {
  const file = new URL('./curated-builtin.json', import.meta.url)
  return decode(readBytes(file, stat(file), MAX_CURATED_BYTES))
}

// A single checksum line detects damaged local bytes; it is not a signature.
// Keep retired rows in the same atomic file as the rest of the version floor.
function cache(directory) {
  const file = join(directory, 'curated-v3.cache'), temporary = file + '.tmp'
  function inspect() {
    const root = stat(directory)
    if (root && !root.isDirectory()) throw failure('STORAGE')
    const info = root && stat(file)
    if (info && (!info.isFile() || info.nlink !== 1n)) throw failure('STORAGE')
    return { root: root && identity(root), info, stamp: info && stamp(info) }
  }
  function check(base) {
    const now = inspect()
    if (base.root !== now.root || base.stamp !== now.stamp) throw failure('STALE')
  }
  function read() {
    const base = inspect()
    if (!base.info) return base
    const bytes = readBytes(file, base.info, MAX_CURATED_BYTES + 65), data = bytes.subarray(65)
    check(base)
    if (bytes[64] !== 10 || decode(bytes.subarray(0, 64)) !== digest(data)) throw failure('STORAGE')
    return { ...base, cached: parseCurated(decode(data)) }
  }
  function commit(base, catalog) {
    const data = JSON.stringify(catalog), text = `${digest(data)}\n${data}`
    if (Buffer.byteLength(data) > MAX_CURATED_BYTES) throw failure('INVALID')
    let created
    try {
      check(base)
      if (!base.root) {
        mkdirSync(directory, { recursive: true, mode: 0o700 })
        base = { ...base, root: inspect().root }
      }
      // The exclusive sibling serializes independent Host writers. No await
      // between the freshness checks and atomic replacement.
      const fd = openSync(temporary, 'wx', 0o600)
      try {
        created = identity(fstatSync(fd, { bigint: true }))
        check(base)
        writeFileSync(fd, text)
        fsyncSync(fd)
      } finally { closeSync(fd) }
      const info = stat(temporary)
      if (!info?.isFile() || info.nlink !== 1n || identity(info) !== created || info.size !== BigInt(Buffer.byteLength(text))) throw failure('STALE')
      check(base)
      renameSync(temporary, file)
    } catch (error) {
      if (created) try {
        const info = stat(temporary)
        if (info && identity(info) === created) unlinkSync(temporary)
      } catch { /* Never delete another writer's staging file. */ }
      throw failure(error?.code === 'CURATED_STALE' ? 'STALE' : 'STORAGE')
    }
  }
  return { read, commit }
}

// A plugin upgrade can bring newer bundled pins for only part of the catalog.
// Check BOTH histories, including same-version rewrites and tombstones.
function reconcile(bundled, cached) {
  const rows = new Map(bundled.entries.map(row => [row.id, row]))
  for (const row of cached.entries) {
    const prior = rows.get(row.id)
    if (!prior || compareCuratedVersions(row.version, prior.version) > 0) rows.set(row.id, row)
  }
  const catalog = validateCurated({ formatVersion: 3, entries: [...rows.values()] })
  checkCuratedUpdates(bundled, catalog)
  checkCuratedUpdates(cached, catalog)
  const origin = isDeepStrictEqual(catalog, bundled) && !isDeepStrictEqual(catalog, cached) ? 'bundled' : 'cached'
  return { catalog, origin }
}

// Even if two individually valid histories conflict, a known withdrawal must
// not reappear via the warning view. Never enable adapters from a warning view.
function fallback(view, cached) {
  const retired = cached?.entries.filter(row => row.retired) ?? []
  const entries = view.catalog.entries.filter(row => row.retired || !retired.some(old =>
    row.id === old.id || row.upstream.repo.toLowerCase() === old.upstream.repo.toLowerCase()))
  return {
    catalog: { formatVersion: 3, entries: entries.length ? entries : retired },
    origin: entries.length ? view.origin : 'cached', warning: 'CURATED_CACHE',
  }
}

export function createCuratedProvider({ directory, fetchImpl = globalThis.fetch, loadBundled = loadPackage }) {
  const store = cache(directory)
  let bundled, last, busy = false
  function current() {
    try { bundled ??= parseCurated(loadBundled()) } catch { throw failure('BUNDLED') }
    let base
    try {
      base = store.read()
      if (!base.cached) {
        if (last) throw failure('STALE')
        return { base, view: { catalog: bundled, origin: 'bundled' } }
      }
      if (last) checkCuratedUpdates(last.cached, base.cached)
      const view = reconcile(bundled, base.cached)
      last = { cached: base.cached, view }
      return { base, view }
    } catch {
      return { view: fallback(last?.view ?? { catalog: bundled, origin: 'bundled' }, base?.cached) }
    }
  }
  const read = () => structuredClone(current().view)
  async function refresh({ signal, beforeCommit } = {}) {
    if (signal?.aborted) throw failure('CANCELLED')
    if (busy) throw failure('BUSY')
    busy = true
    try {
      const { base } = current()
      if (!base) throw failure('STORAGE')
      const catalog = await download(fetchImpl, signal)
      if (signal?.aborted) throw failure('CANCELLED')
      // The merged view may no longer show an old claim from either input.
      // Validate both floors before replacing the cache, just as on restart.
      try {
        checkCuratedUpdates(bundled, catalog)
        if (base.cached) checkCuratedUpdates(base.cached, catalog)
      } catch { throw failure('VERSION') }
      beforeCommit?.() // Synchronous studio token guard, never a network callback.
      if (signal?.aborted) throw failure('CANCELLED')
      store.commit(base, catalog)
      last = { cached: catalog, view: { catalog, origin: 'cached' } }
      return structuredClone(last.view)
    } finally { busy = false }
  }
  return { read, refresh }
}
