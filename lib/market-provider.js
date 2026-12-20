import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { compareRecipeVersions, MAX_CATALOG_BYTES, validateCatalog } from './recipe-schema.js'

const MAX_SOURCES = 16, MAX_RECIPES = 256, MAX_HISTORY = 4096
const MAX_CACHE_BYTES = 2 * 1024 * 1024
const RAW = 'https://raw.githubusercontent.com/'
const privateText = /(?:^|[^a-z0-9])(?:sk-|hf_|gh[pousr]_|github_pat_|npm_|api[-_ ]?key\b|bearer\b|secret\b|token\b|passw(?:or)?d\b|credentials?\b|authorization\b)|\b(?:\d{1,3}\.){3}\d{1,3}\b/i
const hash = text => createHash('sha256').update(text).digest('hex')
const error = (code, message, status = 400) => Object.assign(new Error(message), { code: `MARKET_${code}`, status })
const invalid = () => error('INVALID', '配方来源或操作无效 / Invalid recipe source or action')
const stale = () => error('STALE', '配方来源已改变，请刷新 / Recipe sources changed; reload and retry', 409)
const limit = () => error('LIMIT', '最多 16 个外部来源、256 条配方、共 1 MiB / Limit: 16 external sources, 256 recipes, 1 MiB total')
const storage = () => error('STORAGE', '无法安全访问配方缓存，请检查本地数据目录 / Check access to the local recipe cache', 409)
const cancelled = () => error('CANCELLED', '配方同步已取消 / Recipe sync cancelled', 409)
const tooLarge = () => error('TOO_LARGE', '配方目录不能超过 512 KiB / Catalog exceeds 512 KiB')
const parseJSON = bytes => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))

function exact(value, keys) {
  return value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.getOwnPropertyDescriptor(value, key)?.value !== undefined)
}

function localSource(label) {
  if (typeof label !== 'string' || label.length > 64 || label !== label.trim() || privateText.test(label) ||
      /^(?:built[- ]?in(?: +recipes)?|bundled +recipes|LocalInfer|内置(?:配方)?)$/i.test(label) || /--|\p{Default_Ignorable_Code_Point}/u.test(label) ||
      !/^[\p{L}\p{N}][\p{L}\p{N} ._()-]*$/u.test(label)) {
    throw error('LABEL', '请输入不含路径或凭据的来源名（1–64 字符） / Use a source name without paths or credentials (1–64 characters)')
  }
  return { id: 'local-' + hash(label).slice(0, 32), label }
}

function githubSource(url) {
  // Validate the original spelling, not a URL parser's normalized path. Nothing
  // from the downloaded document can change the request target or its headers.
  const parts = typeof url === 'string' && url.length <= 512 && url.startsWith(RAW) ? url.slice(RAW.length).split('/') : []
  const [owner, repo, ...path] = parts
  if (parts.length < 4 || parts.length > 16 || !/^[a-z0-9][a-z0-9-]{0,38}$/i.test(owner) ||
      parts.some(part => !/^[a-z0-9_][a-z0-9_.-]{0,99}$/i.test(part) || part.includes('..') || part.endsWith('.') || privateText.test(part)) ||
      !url.endsWith('.json')) {
    throw error('URL', '仅支持不含凭据或查询参数的 GitHub Raw HTTPS JSON 地址 / Use a public raw.githubusercontent.com HTTPS JSON URL without credentials or queries')
  }
  const label = `${owner}/${repo}`
  const origin = `${label.toLowerCase()}/${path.join('/')}`
  return { id: 'github-' + hash(origin).slice(0, 32), label, url }
}

async function download(fetchImpl, url, parent) {
  const deadline = AbortSignal.timeout(12_000)
  const signal = parent ? AbortSignal.any([parent, deadline]) : deadline
  let reader, interrupt
  const interrupted = new Promise((_, reject) => {
    interrupt = () => reject(cancelled())
    signal.addEventListener('abort', interrupt, { once: true })
  })
  async function receive() {
    const response = await fetchImpl(url, {
      method: 'GET', signal, redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store',
      headers: { accept: 'application/json, text/plain', 'accept-encoding': 'identity' },
    })
    if (signal.aborted) { response.body?.cancel().catch(() => {}); throw cancelled() }
    reader = response.body.getReader()
    const size = response.headers.get('content-length'), encoding = response.headers.get('content-encoding')
    if (response.status !== 200 || response.redirected || response.url && response.url !== url ||
        encoding && encoding !== 'identity') throw invalid()
    if (size !== null && (!/^\d+$/.test(size) || Number(size) > MAX_CATALOG_BYTES)) throw tooLarge()
    const bytes = Buffer.alloc(MAX_CATALOG_BYTES)
    let used = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (signal.aborted) throw cancelled()
      if (done) break
      if (!value.byteLength) throw invalid()
      if (used + value.byteLength > bytes.length) throw tooLarge()
      bytes.set(value, used)
      used += value.byteLength
    }
    if (size !== null && Number(size) !== used) throw invalid()
    return bytes.subarray(0, used)
  }
  let bytes
  try {
    // Bound even an injected transport that ignores AbortSignal. The receiving
    // side has no access to storage and cannot commit a late result.
    bytes = await Promise.race([receive(), interrupted])
  } catch (cause) {
    reader?.cancel().catch(() => {})
    if (parent?.aborted) throw cancelled()
    if (deadline.aborted) throw error('TIMEOUT', '配方同步超时 / Recipe sync timed out', 409)
    if (cause?.code === 'MARKET_TOO_LARGE') throw tooLarge()
    throw error('NETWORK', '无法同步 GitHub 配方，缓存未更改 / Could not sync from GitHub; cache unchanged', 409)
  } finally {
    signal.removeEventListener('abort', interrupt)
    reader?.releaseLock()
  }
  let raw
  try { raw = parseJSON(bytes) } catch { throw error('JSON', '配方目录需要 UTF-8 JSON / Catalog must be UTF-8 JSON') }
  return validateCatalog(raw)
}

// Pin the highest version and its canonical content separately for every origin
// and recipe. A temporary delisting (or remove/re-add) must not reset it. Keep
// only digests and version numbers for removed entries, evicting oldest first.
function indexSources(sources, history, reading = false) {
  const next = new Map(history), seen = new Set()
  let count = 0, bytes = 0
  if (sources.length > MAX_SOURCES) throw limit()
  for (const { id, catalog } of sources) {
    if (seen.has(id)) throw invalid()
    seen.add(id)
    count += catalog.recipes.length
    bytes += Buffer.byteLength(JSON.stringify(catalog))
    if (count > MAX_RECIPES || bytes > 1024 * 1024) throw limit()
    for (const recipe of catalog.recipes) {
      const key = hash(`${id}\0${recipe.id}`), digest = hash(JSON.stringify(recipe))
      const previous = next.get(key)
      const order = previous ? compareRecipeVersions(recipe.version, previous[0]) : 1
      if (reading && order !== 0) throw invalid()
      if (order < 0 || order === 0 && previous[1] !== digest) {
        throw error('VERSION', '同源配方（含已移除项）不允许降版或同版本改写 / No downgrades or same-version edits, including removed recipes from this source', 409)
      }
      next.delete(key)
      next.set(key, [recipe.version, digest])
    }
  }
  // Active recipes were moved to the end, so only inactive history can age out.
  while (next.size > MAX_HISTORY) next.delete(next.keys().next().value)
  return next
}

function decodeCache(bytes) {
  const raw = parseJSON(bytes)
  if (!exact(raw, ['version', 'sources', 'history']) || raw.version !== 1 || !Array.isArray(raw.sources) ||
      raw.sources.length > MAX_SOURCES || !raw.history || typeof raw.history !== 'object' || Array.isArray(raw.history)) throw invalid()
  const history = new Map(Object.entries(raw.history))
  if (history.size > MAX_HISTORY) throw invalid()
  for (const [key, pin] of history) {
    if (!/^[a-f0-9]{64}$/.test(key) || !Array.isArray(pin) || pin.length !== 2 ||
        typeof pin[1] !== 'string' || !/^[a-f0-9]{64}$/.test(pin[1])) throw invalid()
    compareRecipeVersions(pin[0], pin[0])
  }
  const sources = raw.sources.map(entry => {
    const meta = Object.hasOwn(entry, 'url') ? githubSource(entry.url) : localSource(entry.label)
    if (!exact(entry, [...Object.keys(meta), 'updatedAt', 'catalog']) || entry.id !== meta.id || entry.label !== meta.label ||
        typeof entry.updatedAt !== 'string' || entry.updatedAt.length !== 24 || new Date(entry.updatedAt).toISOString() !== entry.updatedAt) throw invalid()
    return { ...meta, updatedAt: entry.updatedAt, catalog: validateCatalog(entry.catalog) }
  })
  return { sources, history: indexSources(sources, history, true) }
}

const stat = path => lstatSync(path, { bigint: true, throwIfNoEntry: false })
const identity = info => `${info.dev}:${info.ino}`
function stamp(info) {
  if (!info) return ''
  if (!info.isFile() || info.nlink !== 1n || info.size > MAX_CACHE_BYTES) throw storage()
  return `${identity(info)}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
}

function readBytes(file, expected) {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const info = fstatSync(fd, { bigint: true })
    if (stamp(info) !== expected) throw stale()
    const bytes = Buffer.alloc(Number(info.size))
    let offset = 0
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset)
      if (!n) throw stale()
      offset += n
    }
    if (stamp(fstatSync(fd, { bigint: true })) !== expected) throw stale()
    return bytes
  } finally { closeSync(fd) }
}

function cache(directory) {
  const file = join(directory, 'market-sources.json'), temporary = file + '.tmp'
  let previous
  function inspect() {
    const root = stat(directory)
    if (root && !root.isDirectory()) throw storage()
    return { root: root ? identity(root) : '', stamp: root ? stamp(stat(file)) : '' }
  }
  function check(base) {
    const now = inspect()
    if (now.root !== base.root || now.stamp !== base.stamp) throw stale()
  }
  function read() {
    try {
      const base = inspect()
      if (previous && previous.root === base.root && previous.stamp === base.stamp) return previous
      let state = { sources: [], history: new Map() }
      if (base.stamp) {
        const bytes = readBytes(file, base.stamp)
        check(base)
        try { state = decodeCache(bytes) } catch {
          state.damaged = bytes
          state.warning = '配方缓存损坏；下次导入或添加来源时将备份并重建 / Damaged recipe cache; the next import or subscription will back it up and rebuild it'
        }
      }
      return previous = { ...base, ...state }
    } catch { throw storage() }
  }
  function commit(base, sources) {
    const history = indexSources(sources, base.history)
    const data = JSON.stringify({ version: 1, sources, history: Object.fromEntries(history) })
    if (Buffer.byteLength(data) > MAX_CACHE_BYTES) throw limit()
    let created
    try {
      // No await from the fresh identity check through atomic replacement. An
      // exclusive sibling doubles as a lock between independent Host writers.
      check(base)
      if (!base.root) {
        mkdirSync(directory, { recursive: true, mode: 0o700 })
        base = { ...base, root: inspect().root }
      }
      const fd = openSync(temporary, 'wx', 0o600)
      try {
        const info = fstatSync(fd, { bigint: true })
        if (!info.isFile() || info.nlink !== 1n) throw storage()
        created = identity(info)
        check(base)
        writeFileSync(fd, data)
        fsyncSync(fd)
      } finally { closeSync(fd) }
      // Last-write timestamps on Windows may be finalized only at close.
      const temp = stat(temporary), staged = stamp(temp)
      if (!staged || identity(temp) !== created || Number(temp.size) !== Buffer.byteLength(data)) throw stale()
      if (base.damaged) writeFileSync(`${file}.${randomUUID()}.bak`, base.damaged, { flag: 'wx', mode: 0o600, flush: true })
      if (stamp(stat(temporary)) !== staged) throw stale()
      check(base)
      renameSync(temporary, file)
      previous = undefined
    } catch (cause) {
      if (created) try {
        const temp = stat(temporary)
        if (temp && identity(temp) === created) unlinkSync(temporary)
      } catch { /* Never unlink someone else's staging file. */ }
      if (cause?.code === 'MARKET_STALE') throw stale()
      throw storage()
    }
  }
  return { read, commit }
}

// Only validated catalog data and freshly allocated metadata reach this view.
// The public snapshot API still hands each caller an independent, editable copy.
function freezeCatalog(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeCatalog(child)
    Object.freeze(value)
  }
  return value
}

export function createMarketProvider({ directory, fetchImpl = globalThis.fetch }) {
  const store = cache(directory)
  let builtins, previous, syncing = false
  function view() {
    // read() always checks both the directory identity and the cache stamp.
    // Do not reuse an earlier success on a storage error or a failed builtin load.
    let state
    try { state = store.read() } catch { /* Show builtins only until storage recovers. */ }
    if (builtins && previous && previous.state === state) return previous.value
    let sources = state?.sources ?? [], warning = state ? state.warning : storage().message
    try {
      builtins ??= validateCatalog(parseJSON(readFileSync(new URL('./builtin-recipes.json', import.meta.url))))
      sources = [{ id: 'builtin', label: 'LocalInfer', catalog: builtins }, ...sources]
    } catch { warning = '内置配方不可用 / Bundled recipes unavailable' }
    const value = freezeCatalog({
      sources: sources.map(({ catalog, ...meta }) => meta),
      recipes: sources.flatMap(({ id, catalog }) => catalog.recipes.map(recipe => ({ ...recipe, sourceId: id }))),
      ...(warning ? { warning } : {}),
    })
    previous = { state, value }
    return value
  }
  function snapshot() { return structuredClone(view()) }
  async function change(body, { signal } = {}) {
    if (signal?.aborted) throw cancelled()
    const base = store.read(), sources = [...base.sources]
    let meta, catalog, previous
    if (exact(body, ['action', 'catalog', 'label']) || exact(body, ['action', 'catalog'])) {
      if (body.action !== 'import') throw invalid()
      catalog = validateCatalog(body.catalog)
      meta = localSource(Object.hasOwn(body, 'label') ? body.label : `Local-${hash(JSON.stringify(catalog)).slice(0, 12)}`)
      previous = sources.find(source => source.id === meta.id)
      if (previous && (Object.hasOwn(previous, 'url') || previous.label !== meta.label)) throw stale()
    } else if (exact(body, ['action', 'url']) && body.action === 'subscribe') {
      meta = githubSource(body.url)
      if (sources.some(source => source.id === meta.id)) throw error('DUPLICATE', '已添加该来源，请刷新 / Already subscribed; use refresh', 409)
    } else if (exact(body, ['action', 'sourceId'])) {
      previous = sources.find(source => source.id === body.sourceId)
      if (!previous) throw invalid()
      if (body.action === 'remove') {
        store.commit(base, sources.filter(item => item !== previous))
        return snapshot()
      }
      if (body.action !== 'refresh' || !Object.hasOwn(previous, 'url')) throw invalid()
      meta = githubSource(previous.url)
    } else throw invalid()
    if (!previous && sources.length >= MAX_SOURCES) throw limit()
    if (Object.hasOwn(meta, 'url')) {
      if (syncing) throw error('BUSY', '配方正在同步 / Recipe sync in progress', 409)
      syncing = true
      try { catalog = await download(fetchImpl, meta.url, signal) } finally { syncing = false }
    }
    if (signal?.aborted) throw cancelled()
    const now = Date.now()
    const updatedAt = new Date(previous && Date.parse(previous.updatedAt) === now ? now + 1 : now).toISOString()
    sources[previous ? sources.indexOf(previous) : sources.length] = { ...meta, updatedAt, catalog }
    store.commit(base, sources)
    return snapshot()
  }
  return { snapshot, view, change }
}
