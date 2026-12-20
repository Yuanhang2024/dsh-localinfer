import { createHash, hash, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path'
import { BACKENDS, isEndpoint } from './backends.js'

// This is a read model, not launch admission. Only project evidence the manager
// has already collected. In particular, never stat a weight, resolve a symlink,
// inspect an endpoint, or refresh a download while rendering the catalog.
const list = value => Array.isArray(value) ? value : []
const ordered = values => [...new Set(values)].sort()
const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0
const idFor = (prefix, ...identity) => prefix + '-' + hash('sha256', JSON.stringify(identity)).slice(0, 32)
const localId = path => idFor('w', 'local', path)
const identifier = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_.-]*$/i.test(value)
const repoName = value => typeof value === 'string' && /^[\w][\w.-]{0,95}\/[\w][\w.-]{0,95}$/.test(value) && !value.includes('..') && !privateText.test(value)
const commit = value => typeof value === 'string' && /^[a-f\d]{40}$/i.test(value)
const digest = value => typeof value === 'string' && /^[a-f\d]{64}$/i.test(value) ? value.toLowerCase() : undefined
const size = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined
const privateText = /[\p{Cc}\p{Cf}\p{Cs}]|:\/\/|\bbearer\s|(?:api[-_]?key|password|secret|token)\s*[:=]|\b(?:sk-|hf_|gh[pousr]_|github_pat_|npm_)[\w-]{12,}/iu
const pathOf = value => typeof value === 'string' && value.length <= 32768 && isAbsolute(value) && !/^[\\/]{2}/.test(value) && !privateText.test(value) ? value : undefined
const label = value => typeof value === 'string' && value.length <= 255 && !privateText.test(value) && !/[\\/<>]/.test(value) && value.trim() ? value : undefined
const metadata = value => typeof value === 'string' && /^[\w][\w.+-]{0,127}$/.test(value) && !privateText.test(value) ? value : undefined
const formats = new Set(BACKENDS.flatMap(backend => backend.formats))
const knownFormat = value => formats.has(value) ? value : undefined
const fileFormat = path => knownFormat(extname(path).slice(1).toLowerCase())
const directoryFormat = format => ['hf-directory', 'exl3', 'mlx'].includes(format)
const primary = model => model.artifactPath || model.modelPath || model.sourcePath
const single = values => {
  if (values.length < 2) return values[0]
  const unique = new Set(values.filter(value => value !== undefined))
  if (unique.size === 1) return unique.values().next().value
}

function quantization(entry, filename) {
  const explicit = metadata(entry?.quantization) ?? metadata(entry?.config?.quantization_config?.quant_method)
  // A filename hint is useful for display only; never include it in a family key.
  return explicit ?? /(?:^|[. -])((?:I?Q\d[A-Z0-9_]*|BF16|F16|F32|FP8|FP16|FP32))(?=$|[. -])/i.exec(filename ?? '')?.[1]
}

function scanComplete(entry) {
  if (entry.available === false || entry.complete === false || entry.shards?.complete === false || list(entry.errors).length) return false
  return entry.available === true || entry.complete === true ? true : null
}

// The scanner already collapsed hardlinks, symlinks and shards. Directory
// contents (e.g. a shared tokenizer) cannot identify their parent checkpoint.
function scannedRows(library) {
  const rows = new Map(), aliases = new Map()
  const reference = (row, item) => {
    for (const value of [item?.path, item?.realPath, ...list(item?.aliases)]) {
      const path = pathOf(value)
      if (path) aliases.set(path, aliases.has(path) && aliases.get(path) !== row ? null : row)
    }
  }
  const entries = library?.nodeId === undefined || library.nodeId === 'local' ? list(library?.entries) : []
  for (const entry of entries) {
    const path = pathOf(entry?.path)
    if (!path || entry.nodeId !== undefined && entry.nodeId !== 'local') continue
    if (entry.kind !== 'main' && !((entry.kind === 'unknown' || !entry.kind) && knownFormat(entry.format))) continue
    const row = { path, entry, instances: [] }
    rows.set(path, row)
    reference(row, entry)
    if (!directoryFormat(entry.format)) for (const file of list(entry.files)) reference(row, file)
  }
  return { rows, get(path) {
    if (!rows.has(path) && !aliases.get(path)) rows.set(path, { path, instances: [] })
    return rows.get(path) ?? aliases.get(path)
  } }
}

// A completed job's importPaths came from a successful scan of main artifacts.
// Neither the requested URL nor every file in a repository is such an artifact.
function attachDownloads(index, downloads) {
  for (const job of list(downloads)) {
    const root = pathOf(job?.path)
    if (!root || job.status !== 'completed' || !identifier(job.id) || job.nodeId && job.nodeId !== 'local') continue
    const files = new Map(list(job.files).map(file => [file?.path, file]))
    for (const path of list(job.importPaths)) {
      if (!pathOf(path)) continue
      const part = relative(root, path)
      if (part === '..' || part.startsWith('..' + sep) || isAbsolute(part) || join(root, part) !== path) continue
      const key = part.split(sep).join('/')
      const file = files.get(key)
      const directory = !file && files.has(key ? key + '/config.json' : 'config.json')
      if (files.size && !file && !directory) continue
      const row = index.get(path)
      // Never transplant a first-file digest or origin through another shard,
      // or onto a scan that already contradicts the historical download.
      if (row.path !== path || row.entry && (scanComplete(row.entry) === false ||
        size(file?.size) !== undefined && size(row.entry.bytes) !== undefined && file.size !== row.entry.bytes ||
        digest(file?.sha256) && digest(row.entry.sha256) && digest(file.sha256) !== digest(row.entry.sha256))) continue
      const evidence = { id: job.id, key, directory, size: size(file?.size), sha256: digest(file?.sha256), architecture: metadata(file?.architecture) }
      if (repoName(job.repo) && commit(job.revision) && ['huggingface', 'modelscope'].includes(job.provider)) {
        Object.assign(evidence, { provider: job.provider, repo: job.repo, revision: job.revision.toLowerCase() })
      }
      // Ambiguous history is not evidence for either origin.
      row.download = row.download === undefined ? evidence : null
    }
  }
}

// A conventional Hub cache layout is useful as a search hint, never a
// download receipt. Only the scanner's exact snapshot → same-repo blob pair
// qualifies. Do not promote or merge by a digest-shaped filename alone.
function hubHint(entry, filename) {
  if (!filename || entry?.kind !== 'main' || scanComplete(entry) !== true || list(entry.files).length !== 1) return
  const file = entry.files[0], real = pathOf(entry.realPath)
  if (!real || file?.path !== entry.path || file.realPath !== real || file.bytes !== entry.bytes || !(size(file.bytes) > 0)) return
  const folder = dirname(entry.path), revision = basename(folder), root = dirname(dirname(folder))
  const parts = basename(root).split('--'), sha256 = digest(basename(real))
  if (parts.length !== 3 || parts[0] !== 'models' || !commit(revision) || !sha256 ||
      entry.path !== join(root, 'snapshots', revision, filename) || real !== join(root, 'blobs', sha256)) return
  const repo = `${parts[1]}/${parts[2]}`
  if (repoName(repo)) return {repo, revision:revision.toLowerCase(), sha256}
}

function localFact({ path, entry, download, instances }, needAliases) {
  const format = knownFormat(entry?.bindingFormat) ?? knownFormat(entry?.format) ??
    (download?.directory ? 'hf-directory' : fileFormat(path)) ?? 'unknown'
  const filename = !directoryFormat(format) ? label(basename(path)) : undefined
  const multiple = directoryFormat(format) || list(entry?.files).length > 1 || entry?.shards?.expected > 1 ||
    /-\d+-of-\d+\.gguf$/i.test(path) || format === 'ninfer' && !entry
  const sha256 = multiple ? undefined : digest(entry?.sha256) ?? download?.sha256
  const hubCache = !multiple && download === undefined && !sha256 && ['gguf','basalt'].includes(format) ? hubHint(entry, filename) : undefined
  const bytes = size(entry?.totalBytes) ?? (multiple ? undefined : size(entry?.bytes) ?? download?.size)
  const complete = entry ? scanComplete(entry) : download ? true : null
  const origin = download?.repo && [download.provider, download.repo, download.revision, download.key]
  // A hash alone cannot carry repository/filename matches between sources.
  const id = origin ? idFor('w', 'source', origin, sha256) : sha256 ? idFor('w', 'file', format, sha256, filename, bytes) : localId(path)
  const location = { nodeId: 'local', path, modelIds: ordered(instances.map(model => model.id)), complete }
  if (identifier(entry?.id) && entry.kind === 'main') location.entryId = entry.id
  else if (download) location.downloadId = download.id
  const candidates = BACKENDS.filter(backend => backend.formats.includes(format)).map(backend => backend.id)
  const compatibleBackends = Array.isArray(entry?.compatibleBackends) ? entry.compatibleBackends.filter(id => candidates.includes(id)) : candidates
  const title = filename ?? download?.repo ?? label(basename(path)) ?? location.modelIds[0] ?? id
  // Alias IDs are for resolving or writing manual associations only. Most
  // catalogs have none; avoid digesting the same location for every instance.
  const aliases = needAliases ? [...new Set([path, entry?.realPath, ...list(entry?.aliases), ...instances.map(primary)])]
    .filter(pathOf).map(alias => alias === path && !origin && !sha256 ? id : localId(alias)) : undefined
  return { id, aliases, title, format, location, compatibleBackends, filename, bytes, sha256, hubCache,
    architecture: entry ? metadata(entry.architecture) : download?.architecture, quantization: quantization(entry, filename),
    family: origin && idFor('m', 'repo', download.provider, download.repo), familyTitle: download?.repo ?? title,
    // An unqualified recipe repo denotes Hugging Face, not a same-named mirror.
    ...(download?.provider === 'huggingface' ? { repo: download.repo, revision: download.revision } : {}) }
}

function facts({ models, library, bindings, downloads }, needAliases) {
  const index = scannedRows(library), result = [], pins = new Map(), remote = new Map()
  attachDownloads(index, downloads)
  for (const binding of list(bindings)) {
    if (!identifier(binding?.id) || !repoName(binding.repo) || !commit(binding.revision) ||
      binding.kind !== 'mia-tensorfold-tp2' || binding.tp !== 2 || !repoName(binding.recipe) ||
      !commit(binding.engineCommit) || !commit(binding.recipeCommit) || typeof binding.version !== 'string' ||
      !/^v\d+\.\d+\.\d+$/.test(binding.version)) continue
    const { repo } = binding, revision = binding.revision.toLowerCase()
    const pin = { id: idFor('w', 'deployment', repo, revision), deploymentId: binding.id, repo, revision,
      title: repo, family: idFor('m', 'repo', 'huggingface', repo), familyTitle: repo,
      format: 'unknown', compatibleBackends: ['tensorfold'] }
    pins.set(binding.id, pin)
    result.push(pin)
  }
  for (const model of list(models)) {
    if (!identifier(model?.id)) continue
    const nodeId = model.nodeId === undefined ? 'local' : identifier(model.nodeId) ? model.nodeId : 'unknown'
    const path = primary(model)
    const managed = !isEndpoint(model) && !model.deploymentId && !model.baseUrl && !model.remoteModelId && model.engineType !== 'openai-compatible'
    if (managed && nodeId === 'local' && !model.remoteBinding && !list(model.nodeIds).some(id => id !== 'local') && pathOf(path)) {
      index.get(path).instances.push(model)
      continue
    }
    const location = { nodeId, modelIds: [model.id], complete: null }
    const pin = pins.get(model.deploymentId)
    if (pin) { result.push({ ...pin, location }); continue }
    // SSH paths are identity material only. API endpoints, templates and
    // legacy imports without weights stay independent, even if names match.
    const ssh = managed && nodeId !== 'local' && digest(model.remoteBinding?.connection) && typeof path === 'string' && path.startsWith('/')
    if (!ssh) {
      result.push({ id: idFor('w', 'instance', nodeId, model.id), location, title: model.id, familyTitle: model.id,
        format: 'unknown', compatibleBackends: [] })
      continue
    }
    const format = knownFormat(model.remoteBinding.format) ?? 'unknown', bytes = size(model.remoteBinding.bytes)
    const id = idFor('w', 'ssh', nodeId, model.remoteBinding.connection, path, format, bytes)
    if (remote.has(id)) remote.get(id).location.modelIds.push(model.id)
    else remote.set(id, { id, location, format, bytes,
      compatibleBackends: BACKENDS.filter(backend => backend.formats.includes(format)).map(backend => backend.id) })
  }
  for (const row of remote.values()) {
    const title = row.location.modelIds.sort()[0]
    result.push({ ...row, title, familyTitle: title })
  }
  for (const row of index.rows.values()) result.push(localFact(row, needAliases))
  return result
}

function project(input, links, editing = false) {
  const groups = new Map(), models = new Map(), aliases = new Map(), weights = []
  const needAliases = editing || links.size > 0
  for (const fact of facts(input, needAliases)) {
    if (!groups.has(fact.id)) groups.set(fact.id, [])
    groups.get(fact.id).push(fact)
  }
  for (const id of ordered(groups.keys())) {
    const items = groups.get(id).sort((a, b) => cmp(a.title, b.title))
    const first = items[0], natural = first.family || idFor('m', 'weight', id)
    const paths = needAliases ? ordered(items.flatMap(item => item.aliases ?? [])) : null
    if (editing) aliases.set(id, [id, ...paths])
    // A user can split a previously associated download before its history
    // loads again. A consistent current path choice must beat the old ID.
    const modelId = paths ? single(paths.map(key => links.get(key))) ?? links.get(id) ?? natural : natural
    const locations = items.map(item => item.location).filter(Boolean).sort((a, b) =>
      cmp(a.nodeId, b.nodeId) || cmp(a.path, b.path) || cmp(a.modelIds[0], b.modelIds[0]))
    const complete = locations.some(row => row.complete === true) ? true : locations.length && locations.every(row => row.complete === false) ? false : null
    const weight = { id, modelId, title: first.title, format: single(items.map(item => item.format)) ?? 'unknown',
      complete, locations, modelIds: ordered(locations.flatMap(row => row.modelIds)),
      compatibleBackends: ordered(first.compatibleBackends.filter(backend => items.every(item => item.compatibleBackends.includes(backend)))) }
    for (const key of ['quantization', 'architecture', 'bytes', 'repo', 'revision', 'filename', 'sha256']) {
      const value = single(items.map(item => item[key]))
      if (value !== undefined) weight[key] = value
    }
    if (items.length === 1 && first.hubCache) weight.hubCache = first.hubCache
    if (first.deploymentId) weight.deploymentIds = ordered(items.map(item => item.deploymentId))
    weights.push(weight)
    if (!models.has(modelId)) models.set(modelId, { id: modelId, title: first.familyTitle, weightIds: [] })
    const group = models.get(modelId)
    if (modelId === natural) group.title = first.familyTitle
    group.weightIds.push(id)
  }
  const snapshot = { models: [...models.values()].sort((a, b) => cmp(a.title, b.title) || cmp(a.id, b.id)), weights }
  return { snapshot, aliases }
}

export function buildRegistry(input) {
  return project(input, new Map()).snapshot
}

// Only call this on DTOs built here or detached from their original owners.
export function freezeProjection(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeProjection(child)
    Object.freeze(value)
  }
  return value
}

// A revision alone cannot detect an edited job, binding or library row. Track
// just the facts read above, not credentials, launch settings, scanner metadata
// or whole download records. Don't keep copies of SSH paths in the cache key.
function evidenceKey({ models, library, bindings, downloads }) {
  const local = row => row?.nodeId === undefined || row.nodeId === 'local'
  return createHash('sha256').update(JSON.stringify([
    list(models).map(row => row && [row.id, row.nodeId === undefined ? 'local' : row.nodeId, primary(row),
      isEndpoint(row), row.deploymentId, !!row.baseUrl, !!row.remoteModelId, row.engineType === 'openai-compatible',
      list(row.nodeIds).some(id => id !== 'local'), !!row.remoteBinding, row.remoteBinding?.connection,
      row.remoteBinding?.format, row.remoteBinding?.bytes]),
    local(library) && list(library?.entries).map(row => row && local(row) && [row.id, row.kind, row.path, row.realPath,
      row.aliases, row.format, row.bindingFormat, scanComplete(row), row.shards?.expected > 1,
      row.architecture, row.quantization, row.config?.quantization_config?.quant_method,
      row.bytes, row.totalBytes, row.sha256, row.compatibleBackends,
      list(row.files).map(file => [file?.path, file?.realPath, file?.aliases, file?.bytes])]),
    list(bindings).map(row => row && [row.id, row.kind, row.tp, row.repo, row.revision, row.recipe,
      row.engineCommit, row.recipeCommit, row.version]),
    list(downloads).map(row => row && [row.id, row.status, row.path, row.nodeId, row.provider, row.repo,
      row.revision, row.importPaths, list(row.files).map(file => [file?.path, file?.size, file?.sha256, file?.architecture])]),
  ])).digest('hex')
}

// Only explicit display choices are persisted. Identifiers and path aliases
// are opaque; recipe eligibility, instance ownership and files never change.
const MAX_BYTES = 2 * 1024 * 1024
const unavailable = () => Object.assign(new Error('无法读写权重关联记录，请检查本地数据目录。 / Cannot access weight associations. Check the local data directory.'), { status: 409, code: 'WEIGHT_REGISTRY_STORAGE' })

function readLinks(path, previous) {
  try {
    const info = lstatSync(path, { throwIfNoEntry: false })
    if (!info) return previous && !previous.bytes ? previous : { links: new Map() }
    if (!info.isFile() || info.nlink !== 1 || info.size > MAX_BYTES) throw unavailable()
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    let bytes
    try {
      const opened = fstatSync(fd)
      if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== info.ino || opened.dev !== info.dev || opened.size !== info.size) throw unavailable()
      bytes = Buffer.alloc(info.size)
      if (readSync(fd, bytes) !== bytes.length) throw unavailable()
    } finally { closeSync(fd) }
    // Keep the original per-read descriptor checks even for a same-size edit
    // with unchanged timestamps. Only parsing and projecting can be skipped.
    if (previous?.bytes?.equals(bytes)) return previous
    const data = JSON.parse(bytes.toString('utf8'))
    if (data?.version !== 1 || Object.keys(data).length !== 2 || !data.links || typeof data.links !== 'object' || Array.isArray(data.links)) throw unavailable()
    const links = new Map(Object.entries(data.links))
    for (const [key, value] of links) {
      if (!/^w-[a-f\d]{32}$/.test(key) || typeof value !== 'string' || !/^m-[a-f\d]{32}$/.test(value)) throw unavailable()
    }
    return { links, bytes }
  } catch { throw unavailable() }
}

function saveLinks(directory, path, links) {
  const temp = `${path}.${randomUUID()}.tmp`
  let created = false
  try {
    const payload = JSON.stringify({ version: 1, links: Object.fromEntries(links) })
    if (Buffer.byteLength(payload) > MAX_BYTES) throw unavailable()
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const fd = openSync(temp, 'wx', 0o600)
    created = true
    try { writeFileSync(fd, payload) } finally { closeSync(fd) }
    renameSync(temp, path)
  } catch {
    if (created) try { unlinkSync(temp) } catch { /* Preserve the original error. */ }
    throw unavailable()
  }
}

export function createWeightRegistry({ directory }) {
  const path = join(directory, 'weight-registry.json')
  let previous
  function view(input) {
    let overlay, warning
    try { overlay = readLinks(path, previous?.overlay) } catch (error) { warning = error.message }
    const key = evidenceKey(input)
    if (previous?.key === key && previous.overlay === overlay) return previous.value
    const value = project(input, overlay?.links ?? new Map()).snapshot
    if (warning) value.warning = warning
    previous = { key, overlay, value: freezeProjection(value) }
    return value
  }
  return {
    view,
    snapshot(input) { return structuredClone(view(input)) },
    relate(body, input) {
      const associate = body?.action === 'associate'
      const allowed = ['action', 'weightId', 'token', ...(associate ? ['targetModelId'] : [])]
      if (!associate && body?.action !== 'separate' || typeof body.weightId !== 'string' ||
        associate && typeof body.targetModelId !== 'string' || Object.keys(body).some(key => !allowed.includes(key))) {
        throw Object.assign(new Error('权重关联参数无效。 / Invalid weight association.'), { status: 400, code: 'INVALID_WEIGHT_RELATION' })
      }
      const { links } = readLinks(path)
      const { snapshot, aliases } = project(input, links, true)
      const weight = snapshot.weights.find(row => row.id === body.weightId)
      const target = associate && snapshot.models.find(row => row.id === body.targetModelId)
      if (!weight || associate && !target) throw Object.assign(new Error('权重或模型已变化，请刷新后重试。 / Weight or model changed. Refresh and try again.'), { status: 409, code: 'STALE_WEIGHT_RELATION' })
      if (target?.id === weight.modelId) return snapshot
      // Repeated splits of the same weight must not rejoin an older split
      // group that is still in use by other weights.
      const modelId = target?.id ?? idFor('m', 'separate', randomUUID())
      if (target) for (const key of aliases.get(target.weightIds[0])) links.set(key, target.id)
      for (const key of aliases.get(weight.id)) links.set(key, modelId)
      saveLinks(directory, path, links)
      return project(input, links).snapshot
    },
  }
}
