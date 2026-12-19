import { access, lstat, stat, realpath, readdir, open } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path'
import { closeSync, constants, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import { inspectResourceMetadata, RESOURCE_LIMITS } from './resources.js'
import { BACKENDS } from './backends.js'
import { discoverLocalAppPaths, huggingFaceHubPath } from './local-app-paths.js'

/**
 * Complete offline inventory: await scanLibrary({roots:string[], signal?}).
 *
 * Returns {entries,files,errors,roots,totals,scannedAt,complete}. Every physical file
 * is inventoried, including hidden/unknown files, invalid containers and broken links.
 * GGUF shards form one entry; native .ninfer.partNNN files occur only in files and in
 * their parent's entry.files. Symlink/overlapping-root aliases share physical identity.
 *
 * entries: {id,path,realPath,name,format,engineType,kind,architecture,components,
 *   nativeContext,contextWindow,bytes,totalBytes,files,shards,available,warnings,
 *   errors,compatibility:'unverified'}. kind is main|draft|projector|auxiliary|unknown.
 * Entry files contain {path,realPath,bytes,aliases,shardIndex?}; shard indices are
 * one-based, while GGUF split.no is zero-based. shards is null or
 * {expected,present,missing:number[],duplicates:[{index,paths}],complete}.
 *
 * available means valid container/directory and complete, consistent physical shards.
 * It does NOT assert runtime architecture/quantization support. Only available main
 * entries are candidates for host registration; auxiliaries must never auto-register.
 * bytes is the first file size; totalBytes counts each physical group file once.
 * complete describes traversal, not model validity: corrupt/incomplete models remain
 * listed with errors and available:false. Missing/unreadable directories set complete
 * false. Cancellation throws signal.reason/AbortError, rather than returning a partial
 * inventory for import. There is no traversal depth/file-count cap or network/GPU work.
 *
 * Metadata inspection reuses the existing explicitly bounded header/tensor-directory
 * parser. Parser limits become visible entry errors. Tensor payload is never loaded.
 * Valid GGUF split counts are uint16; malformed larger counts get an explicit error.
 */
const NINFER_MAGIC = Buffer.from([78, 73, 78, 70, 69, 82, 0, 3])
const BASALT_MAGIC = Buffer.from('BASALTMF', 'ascii')
const PART = /^(.*\.ninfer)\.part[-_]?\d+$/i
const GGUF_PART = /^(.*)-(\d{1,6})-of-(\d{1,6})\.gguf$/i
const HF_PART = /^(.*)-(\d{1,6})-of-(\d{1,6})\.safetensors$/i
const IN_PROGRESS = /(?:\.part(?:ial)?(?:[-_]?\d+)?|\.incomplete|\.download|\.crdownload|\.aria2|\.tmp)$/i
const MAIN_CONTAINERS = new Map([['.gguf', 'gguf'], ['.ninfer', 'ninfer'], ['.basalt', 'basalt'], ['.rad', 'rad']])
const DEFAULT_BACKENDS = { gguf: 'llamacpp', 'hf-directory': 'sglang', mlx: 'tensorfold', exl3: 'tensorfold', ninfer: 'ninfer', basalt: 'basalt', rad: 'radiance' }
const BACKEND_HINTS = {
  avalon: /(?:^|[^a-z0-9])avalon(?:[^a-z0-9]|$)/i,
  llamacpp: /(?:^|[^a-z0-9])llama[. _-]?cpp(?:[^a-z0-9]|$)/i,
  radiance: /(?:^|[^a-z0-9])radiance(?:[^a-z0-9]|$)/i,
  sglang: /(?:^|[^a-z0-9])sglang(?:[^a-z0-9]|$)/i,
  vllm: /(?:^|[^a-z0-9])vllm(?:[^a-z0-9]|$)/i,
}
const EXPLICIT_AVALON_ONLY = /(?:^|[^a-z0-9])(?:avalon[-_ .]only|requires[-_ .]avalon)(?:[^a-z0-9]|$)/i
const DRAFT_NAME = /(?:^|[\/_. -])(?:dflash\d*|dspark|drafter|drafts?|eagle\d*|mtp[-_ ]?only|nextn[-_ ]?only)(?:[\/_. -]|$)/i
const MAX_DIRECTORY = 32 * 1024 * 1024
const MAX_SHARDS = 65535
const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0
const hash = value => createHash('sha256').update(value).digest('hex').slice(0, 24)
const clean = value => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 1000) : ''
const safeSize = value => typeof value === 'bigint' ? value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null : Number.isSafeInteger(value) && value >= 0 ? value : null
const positive = value => Number.isSafeInteger(value) && value > 0
const unique = values => [...new Set(values)]
const physicalKey = (s, path) => s.ino > 0n ? `${s.dev}:${s.ino}` : 'path:' + path
const issues = values => [...new Map(values.map(item => [JSON.stringify(item), item])).values()].sort((a, b) => cmp(a.path, b.path) || cmp(a.code, b.code) || cmp(a.message, b.message))
const shardName = path => { const match = GGUF_PART.exec(basename(path)); return match ? { stem: match[1], index: Number(match[2]), count: Number(match[3]), indexWidth: match[2].length, countWidth: match[3].length } : null }
export function ggufShardPaths(path) {
  const part = shardName(path)
  if (!part) return null
  const directory = dirname(path)
  const siblings = readdirSync(directory).filter(name => shardName(name)?.stem === part.stem)
    .map(name => join(directory, name))
  return unique([path, ...siblings]).sort(cmp)
}

const containerSuffix = path => MAIN_CONTAINERS.get(extname(path).toLowerCase())
const cacheRepoName = path => path.split(sep).findLast(part => /^models--[^-].*--.+$/.test(part))?.slice('models--'.length).replace('--', '/')
const nearbyNames = path => [basename(path), basename(dirname(path)), basename(dirname(dirname(path))), cacheRepoName(path)].filter(Boolean)

function displayName(path, format, metadataName) {
  const name = clean(metadataName).trim()
  if (name) return name
  const repo = cacheRepoName(path)
  if (format === 'hf-directory' && repo) return repo
  const stem = shardName(path)?.stem ?? basename(path, format === 'hf-directory' ? '' : extname(path))
  if (!/^(?:model|weights|consolidated|pytorch_model|checkpoint)(?:[-_.](?:(?:[BI]?Q|F|BF)\d.*|FP\d.*))?$/i.test(stem)) return stem
  const parent = basename(dirname(path))
  return repo || (!/^(?:models?|weights?|checkpoints?|snapshots?|blobs?)$/i.test(parent) && parent ? parent : stem)
}

export function modelBindingFormat(entry) {
  if (entry.format !== 'hf-directory') return entry.format
  const config = entry.config ?? entry.modelConfig
  const quant = config?.quantization ?? config?.quantization_config
  const method = config?.quantization_config?.quant_method ?? quant?.quant_method
  if (/^(?:exl3|exllamav3)$/i.test(method ?? '')) return 'exl3'
  if ((!method || method === 'mlx') && quant?.mode === 'affine' &&
      [2, 3, 4, 5, 6, 8].includes(quant.bits) && [32, 64, 128].includes(quant.group_size)) return 'mlx'
  return entry.format
}

export function backendCandidatesFor(entry) {
  if (entry.kind !== 'main') return { compatibleBackends: [], backendHint: null }
  const bindingFormat = modelBindingFormat(entry)
  const candidates = BACKENDS.filter(backend => !backend.endpointOnly && backend.formats.includes(bindingFormat)).map(backend => backend.id)
  const hints = [...nearbyNames(entry.path), ...(entry.aliases ?? []).flatMap(nearbyNames), entry.name].filter(Boolean)
  if (candidates.includes('avalon') && hints.some(hint => EXPLICIT_AVALON_ONLY.test(hint))) {
    return { compatibleBackends: ['avalon'], backendHint: 'avalon' }
  }
  const preferred = hints.map(hint => candidates.find(id => BACKEND_HINTS[id]?.test(hint))).find(Boolean)
  const fallback = DEFAULT_BACKENDS[bindingFormat]
  const compatibleBackends = unique([preferred, fallback, ...candidates].filter(id => candidates.includes(id)))
  return { compatibleBackends, backendHint: preferred ?? null }
}

function classify(record, info) {
  const metadata = info?.metadata ?? {}, directory = info?.directory, names = (info?.tensors ?? []).map(tensor => tensor.name)
  const arch = clean(metadata['general.architecture'] ?? info?.config?.model_type ?? info?.config?.architectures?.[0]) || null
  const hint = [...nearbyNames(record.path), clean(metadata['general.name']), clean(metadata['general.type'])].join(' ')
  if (record.partial) return { kind: 'auxiliary', architecture: null, components: ['partial'] }
  if (record.format === 'safetensors') return { kind: 'auxiliary', architecture: null, components: [] }
  const type = clean(metadata['general.type']).toLowerCase()
  const hasBase = names.some(name => /^blk\.\d+\./.test(name)) || names.some(name => /^(?:token_embd|word_embd|token_embedding|transformer\.wte)\./.test(name))
  const nextn = names.some(name => /(?:^|\.)(?:nextn|next_n|mtp)(?:\.|_)/i.test(name)) || Object.entries(metadata).some(([key, value]) => /(?:nextn|next_n|mtp)(?:_|\.)/i.test(key) && value !== 0 && value !== false)
  const nativeComponents = directory?.components && typeof directory.components === 'object' ? Object.keys(directory.components) : []
  if (record.format === 'rad' || record.format === 'basalt') return {kind:'main',architecture:info?.architecture??null,components:info?.components??['text']}
  if (record.format === 'gguf' && !hasBase && names.includes('per_layer_token_embd.weight')) {
    return { kind: 'auxiliary', architecture: arch, components: ['engram'] }
  }
  if (record.format === 'ninfer') {
    if (nativeComponents.includes('text')) return { kind: 'main', architecture: arch, components: nativeComponents }
    if (nativeComponents.some(key => /dflash|dspark|mtp|draft|eagle/i.test(key))) return { kind: 'draft', architecture: arch, components: nativeComponents }
    if (nativeComponents.includes('vision')) return { kind: 'projector', architecture: arch, components: nativeComponents }
    return { kind: 'unknown', architecture: arch, components: nativeComponents }
  }
  const auxiliaryName = !hasBase && /(?:^|[\/_.-])(?:imatrix|importance[-_]?matrix|lora|adapter)(?:[\/_.-]|$)/i.test(record.path) && (record.format !== 'gguf' || /^(?:imatrix|importance[-_]?matrix|lora|adapter)(?:[-_.]|$)/i.test(basename(record.path)))
  if (auxiliaryName || /^(?:adapter|lora|imatrix|importance_matrix)$/.test(type) || metadata['adapter.type'] === 'lora') return { kind: 'auxiliary', architecture: arch, components: [/imatrix|importance/i.test(hint) ? 'imatrix' : 'adapter'] }
  if (record.format !== 'gguf') return { kind: 'unknown', architecture: arch, components: [] }
  if (/^(?:clip|siglip|mmproj|projector|vision_encoder)$/i.test(arch ?? '') || /^(?:projector|mmproj)$/.test(type) || /(?:^|[\/_.-])mmproj(?:[\/_.-]|$)/i.test(record.path) || !hasBase && metadata['clip.has_vision_encoder'] === true) return { kind: 'projector', architecture: arch, components: ['vision'] }
  const draft = DRAFT_NAME.test(hint) || /^(?:draft|drafter|mtp|nextn|dflash\d*|dspark|eagle\d*)$/i.test(type) || /^(?:dflash|dspark|draft|mtp|nextn|eagle)/i.test(arch ?? '') || nextn && !hasBase
  if (draft) return { kind: 'draft', architecture: arch, components: [/dflash2/i.test(hint) ? 'dflash2' : /dflash/i.test(hint) ? 'dflash' : /dspark/i.test(hint) ? 'dspark' : /eagle/i.test(hint) ? 'eagle' : nextn || /mtp|nextn/i.test(hint) ? 'mtp' : 'draft'] }
  if (record.format === 'gguf' && hasBase) return { kind: 'main', architecture: arch, components: ['text', ...(nextn || /(?:^|[-_. ])mtp(?:[-_. ]|$)/i.test(basename(record.path)) ? ['mtp'] : [])] }
  return { kind: 'unknown', architecture: arch, components: [] }
}

function descriptor(record, index) {
  return { path: record.path, realPath: record.realPath, identity: record.identity, bytes: record.bytes, aliases: [...record.aliases].sort(cmp), ...(index !== undefined ? { shardIndex: index } : {}) }
}
const fileIdentity = file => file.identity ?? file.realPath ?? file.path
function totalBytes(records) {
  const values = [...new Map(records.map(record => [fileIdentity(record), record])).values()]
  if (values.some(record => record.bytes === null)) return null
  const total = values.reduce((sum, record) => sum + record.bytes, 0)
  return Number.isSafeInteger(total) ? total : null
}

function libraryTotals(files, entries, errors) {
  const totals = { files: files.length, entries: entries.length, main: 0, draft: 0, projector: 0, auxiliary: 0, unknown: 0, bytes: totalBytes(files), errors: errors.length, availableMain: 0 }
  for (const entry of entries) { totals[entry.kind]++; if (entry.kind === 'main' && entry.available) totals.availableMain++ }
  return totals
}

const libraryIssue = (path, code, message, operation) => ({ path, code, message: clean(message), ...(operation ? { operation } : {}) })

function describeEntry(members, metadata, issue, { path, first, shards, extra = [], warnings = [] }) {
  const representative = first && metadata.get(first)?.available ? first : members.find(record => metadata.get(record)?.available) ?? first ?? members[0]
  let info = metadata.get(representative)
  if (representative.format === 'gguf' && members.length > 1) {
    const all = members.map(record => metadata.get(record)).filter(Boolean)
    const mergedMetadata = Object.assign(Object.create(null), ...all.map(item => item.metadata ?? {}), info?.metadata ?? {})
    const mergedConfig = Object.assign({}, ...all.map(item => Object.fromEntries(Object.entries(item.config ?? {}).filter(([, value]) => value !== undefined && value !== null))), Object.fromEntries(Object.entries(info?.config ?? {}).filter(([, value]) => value !== undefined && value !== null)))
    info = { ...info, metadata: mergedMetadata, config: mergedConfig, tensors: all.flatMap(item => item.tensors ?? []) }
  }
  const classification = classify(representative, info)
  const nativeContext = info?.config?.max_position_embeddings
  const errors = issues([...members.flatMap(record => record.errors), ...extra])
  const format = representative.format === 'ninfer-part' ? 'ninfer' : representative.format
  const aliases = [...(first?.aliases ?? [])].sort(cmp)
  const name = displayName(path, format, info?.name ?? info?.directory?.metadata?.name ?? info?.metadata?.['general.name'])
  const backends = backendCandidatesFor({ path, aliases, name, format, kind: classification.kind })
  const entry = {
    id: format + '-' + hash(path), path, aliases, realPath: first?.realPath ?? (path === representative.path ? representative.realPath : null),
    name, format, engineType: backends.compatibleBackends[0] ?? DEFAULT_BACKENDS[format] ?? null, ...backends, ...classification,
    nativeContext: positive(nativeContext) ? nativeContext : null, contextWindow: positive(nativeContext) ? nativeContext : null,
    bytes: first?.bytes ?? null, totalBytes: totalBytes(members),
    files: members.map(record => descriptor(record, record.shardIndex)).sort((a, b) => (a.shardIndex ?? 0) - (b.shardIndex ?? 0) || cmp(a.path, b.path)),
    shards, available: errors.length === 0 && members.every(record => record.available) && (!shards || shards.complete),
    warnings: unique([...members.flatMap(record => record.warnings), ...warnings]), errors, compatibility: 'unverified',
  }
  if (entry.totalBytes === null) {
    entry.errors.push(issue(path, 'UNKNOWN_TOTAL_BYTES', 'Physical byte total is unknown or exceeds the exact numeric range'))
    entry.available = false
  }
  return entry
}

function validateGgufGroup(members, metadata, issue) {
  const counts = [], extra = [], warnings = [], positions = new Map()
  let named = null, indexWidth = 1, countWidth = 1, split = members.length > 1
  for (const record of members) {
    const meta = metadata.get(record)?.metadata ?? {}, part = shardName(record.path)
    if (part) {
      named ??= part
      indexWidth = Math.max(indexWidth, part.indexWidth)
      countWidth = Math.max(countWidth, part.countWidth)
      counts.push(part.count)
      split = true
    }
    if (meta['split.count'] !== undefined) {
      counts.push(meta['split.count'])
      if (meta['split.count'] !== 1) split = true
    }
    const metadataIndex = meta['split.no']
    if (metadataIndex !== undefined && (!Number.isSafeInteger(metadataIndex) || metadataIndex < 0 || metadataIndex >= MAX_SHARDS)) {
      extra.push(issue(record.path, 'INVALID_SHARD_INDEX', 'split.no must be a zero-based uint16 shard index'))
    }
    const index = part?.index ?? (Number.isSafeInteger(metadataIndex) && metadataIndex >= 0 ? metadataIndex + 1 : split ? null : 1)
    if (part && metadataIndex !== undefined && metadataIndex + 1 !== part.index) {
      extra.push(issue(record.path, 'SHARD_INDEX_MISMATCH', 'Filename index does not match split.no'))
    }
    if (index === null) extra.push(issue(record.path, 'MISSING_SHARD_INDEX', 'Split GGUF has no usable shard index'))
    else {
      record.shardIndex = index
      if (!positions.has(index)) positions.set(index, [])
      positions.get(index).push(record)
    }
  }
  const validCounts = counts.filter(count => positive(count) && count <= MAX_SHARDS)
  if (validCounts.length !== counts.length) extra.push(issue(members[0].path, 'INVALID_SHARD_COUNT', 'Shard count must be an integer between 1 and 65535'))
  const expected = validCounts.reduce((maximum, count) => Math.max(maximum, count), 1)
  if (new Set(validCounts).size > 1) extra.push(issue(members[0].path, 'SHARD_COUNT_MISMATCH', 'Filename/split.count shard totals disagree'))
  for (const [index, recordsAtIndex] of positions) if (index < 1 || index > expected) extra.push(issue(recordsAtIndex[0].path, 'SHARD_INDEX_OUT_OF_RANGE', 'Shard index is outside the declared total'))
  const architectures = unique(members.map(record => metadata.get(record)?.metadata?.['general.architecture']).filter(Boolean))
  const types = unique(members.map(record => metadata.get(record)?.metadata?.['general.file_type']).filter(value => value !== undefined))
  if (architectures.length > 1 || types.length > 1) extra.push(issue(members[0].path, 'SHARD_METADATA_MISMATCH', 'Shard architecture or quantization metadata differs'))
  const tensorCounts = unique(members.map(record => metadata.get(record)?.metadata?.['split.tensors.count']).filter(value => value !== undefined))
  if (tensorCounts.some(count => !Number.isSafeInteger(count) || count < 0) || tensorCounts.length > 1) extra.push(issue(members[0].path, 'SHARD_TENSOR_COUNT_MISMATCH', 'Declared total tensor counts disagree or are invalid'))
  else if (tensorCounts.length && members.every(record => metadata.get(record)?.available)) {
    const actual = members.reduce((sum, record) => sum + (metadata.get(record).tensors?.length ?? 0), 0)
    if (actual !== tensorCounts[0]) extra.push(issue(members[0].path, 'SHARD_TENSOR_COUNT_MISMATCH', `Shard tensor directories contain ${actual} tensors, expected ${tensorCounts[0]}`))
  }
  const first = positions.get(1)?.[0] ?? null
  const path = first?.path ?? (named ? join(dirname(members[0].path), `${named.stem}-${String(1).padStart(indexWidth, '0')}-of-${String(expected).padStart(countWidth, '0')}.gguf`) : members[0].path)
  const missing = []
  for (let index = 1; index <= expected; index++) if (!positions.has(index) || !positions.get(index).some(record => record.type === 'file')) missing.push(index)
  const duplicates = [...positions].filter(([, recordsAtIndex]) => recordsAtIndex.length > 1).map(([index, recordsAtIndex]) => ({ index, paths: recordsAtIndex.map(record => record.path).sort(cmp) })).sort((a, b) => a.index - b.index)
  for (const index of missing) extra.push(issue(path, 'MISSING_SHARD', `Missing GGUF shard ${index} of ${expected}`))
  for (const duplicate of duplicates) extra.push(issue(path, 'DUPLICATE_SHARD', `Duplicate GGUF shard index ${duplicate.index}: ${duplicate.paths.join(', ')}`))
  if (split && !named) warnings.push('Nonstandard shard names were grouped using declared model metadata; runtime compatibility is unverified')
  const shards = split ? { expected, present: [...positions.values()].filter(group => group.some(record => record.type === 'file')).length, missing, duplicates, complete: missing.length === 0 && duplicates.length === 0 && extra.length === 0 } : null
  return { path, first: first ?? (shards ? null : members[0]), shards, extra, warnings }
}

export function inspectNumberedGguf(paths) {
  const records = new Map(), metadata = new Map()
  for (const path of paths) {
    const record = { path, realPath: null, aliases: [path], identity: path, type: 'unknown', format: 'gguf', bytes: null, errors: [], warnings: [] }
    try {
      const canonical = realpathSync(path)
      const stat = statSync(canonical, { bigint: true })
      if (!stat.isFile()) throw new Error('GGUF shard is not a regular file')
      Object.assign(record, { realPath: canonical, identity: physicalKey(stat, canonical), type: 'file', bytes: safeSize(stat.size) })
      if (IN_PROGRESS.test(canonical)) throw new Error('File has an unfinished download name')
      if (canonical !== path) record.aliases.push(canonical)
      const existing = records.get(record.identity)
      if (existing) {
        existing.aliases = unique([...existing.aliases, ...record.aliases])
        continue
      }
      const info = inspectResourceMetadata(path)
      metadata.set(record, info)
      record.available = info.available === true && info.format === 'gguf'
      if (!record.available) throw new Error(info.error ?? 'Invalid GGUF shard')
    } catch (error) {
      record.errors.push(libraryIssue(path, 'INVALID_GGUF', error.message, 'metadata'))
    }
    records.set(record.identity, record)
  }
  const members = [...records.values()]
  return describeEntry(members, metadata, libraryIssue, validateGgufGroup(members, metadata, libraryIssue))
}

function boundedJSON(path) {
  const info = statSync(path)
  if (!info.isFile() || info.size > MAX_DIRECTORY) throw new Error('JSON metadata must be a regular file within the parser limit')
  return JSON.parse(readFileSync(path, 'utf8'))
}

function isHfWeight(name) {
  return /\.safetensors$/i.test(name) && !/(?:^|[._-])(?:adapter|lora|optimizer|engram|mmproj|projector|scheduler)(?:[._-]|$)/i.test(basename(name))
}

function validateNamedHfShards(weights) {
  const groups = new Map()
  for (const file of weights) {
    const match = HF_PART.exec(file)
    if (!match) continue
    const [, base, position, total] = match
    const part = Number(position), count = Number(total)
    if (count < 1 || count > MAX_SHARDS || part < 1 || part > count) throw new Error(`Invalid safetensors shard name: ${file}`)
    if (!groups.has(base)) groups.set(base, { count, positions: new Set() })
    const group = groups.get(base)
    if (group.count !== count || group.positions.has(part)) throw new Error(`Conflicting safetensors shard name: ${file}`)
    group.positions.add(part)
  }
  for (const [base, group] of groups) {
    if (group.positions.size !== group.count) throw new Error(`Incomplete safetensors shards for ${base}`)
  }
}
export function inspectBasaltArtifact(path) {
  let fd
  try {
    const file = statSync(path)
    const header = Buffer.alloc(65536)
    fd = openSync(path, 'r')
    if (readSync(fd, header, 0, header.length, 0) !== header.length ||
      !header.subarray(0, 8).equals(BASALT_MAGIC) || header.readUInt32LE(8) !== 2 ||
      safeSize(header.readBigUInt64LE(16)) !== file.size) throw new Error('Basalt v2 模型包未完成或头部无效')
    const count = header.readUInt32LE(12), sections = new Set()
    if (count < 2 || 64 + count * 128 > header.length) throw new Error('Basalt 文件段目录无效')
    for (let index = 0; index < count; index++) {
      const at = 64 + index * 128
      const name = header.subarray(at, at + 64).toString('utf8').split('\0')[0]
      const offset = safeSize(header.readBigUInt64LE(at + 64)), bytes = safeSize(header.readBigUInt64LE(at + 72))
      if (!name || sections.has(name) || offset === null || offset < header.length ||
        bytes === null || bytes > file.size - offset) throw new Error('Basalt 文件段数据不完整')
      sections.add(name)
    }
    if (!sections.has('gguf') || !sections.has('meta')) throw new Error('Basalt 模型包缺少 GGUF 或元数据段')
    return { available: true, format: 'basalt', diskBytes: file.size, components: ['text',
      ...(sections.has('mtp/dense') ? ['mtp'] : []), ...(sections.has('dflash2') ? ['dflash2'] : []),
      ...(sections.has('vision/mmproj') ? ['vision'] : [])] }
  } catch (error) { return { available: false, format: 'basalt', error: error.message } }
  finally { if (fd !== undefined) closeSync(fd) }
}

function inspectSafetensors(path) {
  const s = statSync(path)
  if (!s.isFile() || s.size < 10) throw new Error('Safetensors file is incomplete')
  const fd = openSync(path, 'r')
  try {
    const head = Buffer.alloc(8)
    if (readSync(fd, head, 0, 8, 0) !== 8) throw new Error('Safetensors header is incomplete')
    const size = safeSize(head.readBigUInt64LE(0))
    if (!positive(size) || size > MAX_DIRECTORY || size > s.size - 8) throw new Error('Safetensors header exceeds parser bound or is incomplete')
    const data = Buffer.alloc(size)
    if (readSync(fd, data, 0, size, 8) !== size) throw new Error('Safetensors header is incomplete')
    const header = JSON.parse(data.toString('utf8')), tensors = Object.entries(header).filter(([key]) => key !== '__metadata__')
    if (!tensors.length) throw new Error('Safetensors contains no tensors')
    const ranges = []
    for (const [name, tensor] of tensors) {
      const offsets = tensor?.data_offsets
      if (!Array.isArray(offsets) || offsets.length !== 2 || offsets.some(n => !Number.isSafeInteger(n) || n < 0) || offsets[0] > offsets[1] || offsets[1] > s.size - 8 - size || !Array.isArray(tensor.shape) || tensor.shape.some(n => !Number.isSafeInteger(n) || n < 0) || typeof tensor.dtype !== 'string') throw new Error(`Safetensors tensor ${name} is incomplete or invalid`)
      ranges.push(offsets)
    }
    ranges.sort((a, b) => a[0] - b[0]); if (ranges.some((range, i) => i && range[0] < ranges[i - 1][1])) throw new Error('Safetensors tensor payloads overlap')
    return { bytes: s.size, tensors: tensors.map(([name]) => name) }
  } finally { closeSync(fd) }
}

/** Read official RAD1/version-2 section bounds (abi/rad_format.h), never tensor payloads. */
export function inspectRadianceArtifact(input) {
  const path=resolve(input||'.'),errors=[];let info={path,format:'rad',kind:'main',engineType:'radiance',compatibleBackends:['radiance'],name:basename(path,'.rad'),architecture:null,components:['text'],bytes:0,totalBytes:0,files:[],shards:null,compatibility:'unverified'}
  let fd
  try {
    if(!isAbsolute(input))throw new Error('Radiance container must be an absolute downloaded local path')
    const s=statSync(path);if(!s.isFile()||s.size<248)throw new Error('Radiance container header is incomplete')
    fd=openSync(path,'r');const head=Buffer.alloc(248);if(readSync(fd,head,0,248,0)!==248)throw new Error('Radiance header is incomplete')
    if(head.readUInt32LE(0)!==0x31444152||head.readUInt32LE(4)!==2)throw new Error('Unsupported Radiance container magic/version; RAD1 version 2 required')
    const u64=offset=>{const value=safeSize(head.readBigUInt64LE(offset));if(value===null)throw new Error('Radiance header integer exceeds exact parser range');return value}
    if(u64(8)!==s.size)throw new Error('Radiance declared file size does not match downloaded bytes')
    const section=(offset,bytes,label)=>{if(bytes===0&&offset===0)return;if(offset<248||!Number.isSafeInteger(bytes)||bytes<0||offset>s.size||bytes>s.size-offset)throw new Error(`Radiance ${label} section is incomplete or invalid`)}
    const strOff=u64(56),strBytes=u64(64);section(strOff,strBytes,'strings');if(strBytes>MAX_DIRECTORY)throw new Error('Radiance strings exceed metadata parser bound')
    for(const [off,multiplier,label]of [[72,24,'metadata'],[104,16,'planes'],[152,16,'profiles']])section(u64(off),u64(off+8)*multiplier,label)
    section(u64(136),u64(144),'vocabulary');section(u64(168),u64(176),'data')
    for(const offset of [88,120])if(!positive(u64(offset+8))||u64(offset)<248||u64(offset)>=s.size)throw new Error('Radiance weight/encoding directory is empty or incomplete')
    const strings=Buffer.alloc(strBytes);if(readSync(fd,strings,0,strBytes,strOff)!==strBytes)throw new Error('Radiance strings are incomplete')
    const text=offset=>{const position=u64(offset);if(position>=strBytes)throw new Error('Radiance string reference is outside the string section');const end=strings.indexOf(0,position);if(end<0)throw new Error('Radiance string is not terminated');return clean(strings.subarray(position,end).toString('utf8'))}
    const architecture=text(16),name=text(24),planes=u64(112),planeOff=u64(104)
    if(planes>MAX_DIRECTORY/16)throw new Error('Radiance plane directory exceeds parser bound')
    const table=Buffer.alloc(planes*16);if(readSync(fd,table,0,table.length,planeOff)!==table.length)throw new Error('Radiance plane directory is incomplete')
    for(let i=0;i<planes;i++){const offset=safeSize(table.readBigUInt64LE(i*16)),bytes=safeSize(table.readBigUInt64LE(i*16+8));if(offset===null||bytes===null||offset%256!==0||offset<u64(168)||bytes>s.size-offset)throw new Error('Radiance tensor plane is incomplete or invalid')}
    info={...info,name:name||info.name,architecture,config:{model_type:architecture},bytes:s.size,totalBytes:s.size,files:[{path,realPath:realpathSync(path),bytes:s.size,aliases:[path]}]}
  } catch(error){errors.push({path,code:'INVALID_RAD_CONTAINER',message:clean(error.message)})} finally{if(fd!==undefined)closeSync(fd)}
  return {...info,available:errors.length===0,error:errors[0]?.message,errors,warnings:[]}
}

/** Validate a downloaded local Hugging Face snapshot without importing Python or fetching anything. */
export function inspectHfDirectory(input) {
  const path = resolve(input || '.'), errors = [], files = [], warnings = []
  let config, realPath = path, weights = [], recognized = false, weightBytes = 0, kind = 'main'
  const addError = (code, message, target = path) => errors.push({ path: target, code, message: clean(message) })
  try {
    if (!isAbsolute(input) || !statSync(path).isDirectory()) throw new Error('Hugging Face model needs an absolute local directory')
    realPath = realpathSync(path)
    config = boundedJSON(join(path, 'config.json'))
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('config.json must contain an object')
    recognized = Boolean(typeof config.model_type === 'string' && config.model_type.trim() || Array.isArray(config.architectures) && config.architectures.some(value => typeof value === 'string' && value.trim()))
    if (!recognized) throw new Error('config.json does not identify a model architecture')
    const hint = nearbyNames(path).join(' ')
    if (DRAFT_NAME.test(hint) || /^(?:dflash|dspark|draft|eagle|mtp)/i.test(config.model_type ?? '')) kind = 'draft'
    else if (/^(?:clip|siglip|vision_encoder|projector)$/i.test(config.model_type ?? '') || /(?:^|[\/_. -])(?:mmproj|projector)(?:[\/_. -]|$)/i.test(hint)) kind = 'projector'
    const names = readdirSync(path)
    const indexed = names.includes('model.safetensors.index.json')
    let weightMap
    if (indexed) {
      weightMap = boundedJSON(join(path, 'model.safetensors.index.json'))?.weight_map
      if (!weightMap || typeof weightMap !== 'object' || Array.isArray(weightMap) || !Object.keys(weightMap).length) throw new Error('Safetensors index has no weight_map')
      weights = unique(Object.values(weightMap))
      if (weights.some(name => typeof name !== 'string' || !isHfWeight(name) || isAbsolute(name) || name.split(/[\\/]/).some(part => !part || part === '..' || part === '.') || /[\x00-\x1f]/.test(name))) throw new Error('Safetensors index must reference local files inside the model directory')
    } else weights = names.filter(isHfWeight)
    if (!weights.length) throw new Error('No downloaded safetensors model weights found')
    validateNamedHfShards(weights)
    const namesByFile = new Map(), identities = new Set()
    for (const name of weights) {
      const target = join(path, name)
      try {
        const weightPath = realpathSync(target)
        if (IN_PROGRESS.test(weightPath)) throw new Error('Safetensors weight is still downloading')
        const identity = physicalKey(statSync(weightPath, {bigint:true}), weightPath)
        if (identities.has(identity)) throw new Error('Safetensors shards refer to the same physical file')
        const info = inspectSafetensors(weightPath)
        identities.add(identity)
        weightBytes += info.bytes
        namesByFile.set(name, new Set(info.tensors))
        files.push({ path: target, realPath: weightPath, bytes: info.bytes, aliases: [target, ...(target === weightPath ? [] : [weightPath])] })
      } catch (error) { addError('INCOMPLETE_HF_WEIGHTS', error.message, target) }
    }
    if (weightMap) for (const [name, file] of Object.entries(weightMap)) {
      if (namesByFile.has(file) && !namesByFile.get(file).has(name)) addError('HF_INDEX_TENSOR_MISSING', `Index tensor ${name} is absent from ${file}`, join(path, file))
    }
    const tokenizerAvailable = names.some(name => /^(?:tokenizer\.json|tokenizer\.model|spiece\.model|vocab\.txt|vocab\.json)$/.test(name))
    if (!tokenizerAvailable) warnings.push('Tokenizer files were not found; the offline runtime may reject this snapshot')
  } catch (error) { addError('INVALID_HF_DIRECTORY', error.message) }
  const format = 'hf-directory'
  const name = displayName(path, format)
  const metadata = {path, format, kind, name, config}
  const backends = backendCandidatesFor(metadata)
  const components = kind === 'main' ? ['text'] : kind === 'projector' ? ['vision'] : ['draft']
  const contextWindow = config?.max_position_embeddings ?? config?.text_config?.max_position_embeddings ?? null
  return { path, realPath, recognized, available: recognized && errors.length === 0, error: errors[0]?.message, errors, warnings, format, bindingFormat: modelBindingFormat(metadata), kind, ...backends, engineType: backends.compatibleBackends[0] ?? null, name, architecture: config?.model_type ?? config?.architectures?.[0] ?? null, components, config, modelConfig: config, contextWindow, nativeContext: contextWindow, bytes: weightBytes, totalBytes: weightBytes, files, weights, compatibility: 'unverified' }
}

export async function discoverLibraryRoots({ home = homedir(), env = process.env, platform = process.platform, signal } = {}) {
  const absolute = path => typeof path === 'string' && path.length <= 4096 && isAbsolute(path) && !/[\x00-\x1f\x7f]/.test(path) ? path : null
  const [studio, unsloth] = await discoverLocalAppPaths({ home, env, hostPlatform: platform, signal })
  const roots = [
    ...studio.modelRoots.map(path => [studio.id, path]),
    ['huggingface', huggingFaceHubPath({ home, env })],
    ...unsloth.modelRoots.map(path => [unsloth.id, path]),
  ]
  let gpt4allDataHome
  if (platform === 'darwin') gpt4allDataHome = join(home, 'Library', 'Application Support')
  if (platform === 'win32') gpt4allDataHome = absolute(env.LOCALAPPDATA) ?? join(home, 'AppData', 'Local')
  if (platform === 'linux') gpt4allDataHome = absolute(env.XDG_DATA_HOME) ?? join(home, '.local', 'share')
  if (gpt4allDataHome) roots.push(['gpt4all', join(gpt4allDataHome, 'nomic.ai', 'GPT4All')])

  const candidates = new Map()
  for (const [source, path] of roots) {
    signal?.throwIfAborted()
    if (!absolute(path)) continue
    try {
      const canonical = await realpath(path)
      if (!absolute(canonical) || candidates.has(canonical) || !(await stat(canonical)).isDirectory()) continue
      await access(canonical, constants.R_OK | constants.X_OK)
      candidates.set(canonical, { source, path: canonical })
    } catch { /* A missing or unreadable cache is not a scan candidate. */ }
  }
  signal?.throwIfAborted()
  return [...candidates.values()]
}

export async function scanLibrary({ roots, signal } = {}) {
  if (!Array.isArray(roots) || roots.some(path => typeof path !== 'string' || !path || path.includes('\0'))) throw Object.assign(new TypeError('roots must be an array of nonempty local paths'), { code: 'INVALID_LIBRARY_ROOTS', status: 400 })
  const check = () => signal?.throwIfAborted()
  check()
  const rootRows = roots.map(path => ({ path: resolve(path), realPath: null, status: 'scanned', files: 0, directories: 0, errors: [], skippedDirectories: [] })).sort((a, b) => cmp(a.path, b.path))
  const records = new Map(), directories = new Set(), active = new Set(), allIssues = [], metadata = new Map()
  let complete = true
  const issue = (path, code, message, operation) => {
    const out = libraryIssue(path, code, message, operation)
    allIssues.push(out); return out
  }
  const walkError = (root, path, error, operation) => {
    complete = false; root.status = 'error'
    const out = issue(path, error.code ?? 'FILE_ACCESS', error.message ?? String(error), operation)
    root.errors.push(out); return out
  }
  const add = (path, actual, s, root, error, type = 'file', symlink = false) => {
    const identity = s ? physicalKey(s, actual ?? path) : 'unresolved:' + path
    let record = records.get(identity)
    if (record) {
      record.aliases.add(path)
      if (actual) { record.aliases.add(actual); record.realPaths.add(actual); record.resolvedAliases.set(path, actual) }
      if (actual && (!record.realPath || cmp(actual, record.realPath) < 0)) { record.realPath = actual; record.path = actual; record.name = basename(actual) }
      record.symlink ||= symlink
      return record
    }
    record = { id: 'file-' + hash(actual ?? path), identity, path: actual ?? path, realPath: actual, name: basename(actual ?? path), bytes: s ? safeSize(s.size) : null, type, symlink, aliases: new Set([path, ...(actual ? [actual] : [])]), realPaths: new Set(actual ? [actual] : []), resolvedAliases: new Map(actual ? [[path, actual]] : []), format: 'unknown', kind: 'unknown', available: false, warnings: [], errors: error ? [error] : [], entryId: null }
    if (s && record.bytes === null) record.errors.push(issue(record.path, 'UNSAFE_FILE_SIZE', 'File size exceeds the exact numeric range', 'stat'))
    records.set(identity, record); if (root) root.files++
    return record
  }

  // Iterative DFS has no depth limit. Exit markers distinguish cycles from overlap.
  for (const root of rootRows) {
    const stack = [{ path: root.path, actual: null, root: true }]
    while (stack.length) {
      check()
      const current = stack.pop()
      if (current.exit) { active.delete(current.exit); continue }
      let s, actual, link = false
      try {
        const observed = await lstat(current.actual ?? current.path, { bigint: true }); check()
        link = observed.isSymbolicLink()
        actual = link || !current.actual ? await realpath(current.actual ?? current.path) : current.actual
        s = link ? await stat(actual, { bigint: true }) : observed
        check()
      } catch (error) {
        check()
        const out = walkError(root, current.path, error, 'resolve')
        if (!current.directoryHint) add(current.path, null, null, root, out, link ? 'symlink' : 'unknown', link)
        continue
      }
      if (current.root) root.realPath = actual
      if (s.isDirectory()) {
        const identity = physicalKey(s, actual)
        if (directories.has(identity)) {
          root.skippedDirectories.push({ path: current.path, realPath: actual, reason: active.has(identity) ? 'cycle' : 'overlap' })
          if (current.root && root.status !== 'error') root.status = 'overlap'
          continue
        }
        directories.add(identity); active.add(identity); root.directories++
        let children
        try { children = await readdir(actual, { withFileTypes: true }); check() }
        catch (error) { check(); walkError(root, current.path, error, 'readdir'); active.delete(identity); continue }
        children.sort((a, b) => cmp(a.name, b.name))
        stack.push({ exit: identity })
        for (let index = children.length - 1; index >= 0; index--) {
          const child = children[index]
          stack.push({ path: join(current.path, child.name), actual: join(actual, child.name), directoryHint: child.isDirectory() })
        }
      } else if (s.isFile()) add(current.path, actual, s, root, null, 'file', link)
      else {
        const record = add(current.path, actual, s, root, null, 'special', link)
        record.warnings.push('Not a regular file; not opened')
      }
    }
  }
  check()
  // Load split GGUF through its standard shard name, even when it points to a cache blob.
  for (const record of records.values()) {
    const priority = path => {
      const actual = Number(!record.realPaths.has(path))
      if (shardName(path)) return actual
      if (containerSuffix(path) || PART.test(path)) return 2 + actual
      return 4 + actual
    }
    const selected = [...record.aliases].sort((a, b) => priority(a) - priority(b) || cmp(a, b))[0]
    record.path = selected
    record.realPath = record.resolvedAliases.get(selected) ?? (record.realPaths.has(selected) ? selected : record.realPath)
    record.name = basename(selected)
  }
  const ordered = [...records.values()].sort((a, b) => cmp(a.path, b.path))
  for (const record of ordered) {
    check()
    record.id = 'file-' + hash(record.path)
    if (PART.test(record.path)) { record.format = 'ninfer-part'; record.kind = 'auxiliary'; record.available = record.type === 'file' && !record.errors.length; continue }
    const extension = extname(record.path).toLowerCase()
    const hinted = containerSuffix(record.path) ?? (extension === '.safetensors' ? 'safetensors' : 'unknown')
    if (IN_PROGRESS.test(record.path) || record.realPath && IN_PROGRESS.test(record.realPath)) {
      record.partial = true
      record.format = containerSuffix(record.path.replace(IN_PROGRESS, '')) ?? hinted
      record.kind = 'auxiliary'
      record.warnings.push('File has an unfinished download name')
      continue
    }
    if (record.type !== 'file' || record.errors.length) {
      record.format = hinted
      continue
    }
    let handle, magic
    try {
      handle = await open(record.realPath, 'r'); check()
      const header = Buffer.alloc(Math.min(8, record.bytes))
      const result = await handle.read(header, 0, header.length, 0); check()
      magic = header.subarray(0, result.bytesRead)
    } catch (error) {
      check(); record.errors.push(issue(record.path, error.code ?? 'FILE_READ', error.message, 'read-header'))
      record.format = hinted
      continue
    } finally { await handle?.close() }
    const prefix = magic.subarray(0, 4).toString('ascii')
    if (prefix === 'GGUF') record.format = 'gguf'
    else if (magic.equals(NINFER_MAGIC)) record.format = 'ninfer'
    else if (prefix === 'RAD1') record.format = 'rad'
    else if (magic.equals(BASALT_MAGIC)) record.format = 'basalt'
    else record.format = hinted
    if (record.format === 'unknown' || record.format === 'safetensors') {
      const result = classify(record, null); record.kind = result.kind
      continue
    }
    await yieldTurn(); check()
    let info = record.format === 'basalt' ? inspectBasaltArtifact(record.realPath)
      : record.format === 'rad' ? inspectRadianceArtifact(record.realPath) : inspectResourceMetadata(record.path)
    check()
    // A missing native part makes the shared strict parser unavailable. Still read its
    // bounded directory so all declared parts/errors can be presented under the parent.
    if (record.format === 'ninfer' && !info.directory && magic.equals(NINFER_MAGIC)) {
      let file
      try {
        file = await open(record.realPath, 'r'); const head = Buffer.alloc(32)
        if ((await file.read(head, 0, 32, 0)).bytesRead !== 32) throw new Error('Incomplete Ninfer header')
        const size = safeSize(head.readBigUInt64LE(8))
        if (!positive(size) || size > MAX_DIRECTORY || size > record.bytes - 32) throw new Error('Ninfer directory exceeds parser bound or is incomplete')
        const data = Buffer.alloc(size)
        if ((await file.read(data, 0, size, 32)).bytesRead !== size) throw new Error('Incomplete Ninfer directory')
        const directory = JSON.parse(data.toString('utf8'))
        info = { ...info, directory, components: directory.components ?? {}, config: directory.components?.text?.config ?? {} }
      } catch (error) { if (!info.error) info = { ...info, error: error.message, available: false } }
      finally { await file?.close() }
      check()
    }
    metadata.set(record, info)
    record.available = info.available === true && info.format === record.format
    if (!record.available) record.errors.push(issue(record.path, record.bytes > RESOURCE_LIMITS.metadataBytes && /parser bound/.test(info.error ?? '') || /safe range/.test(info.error ?? '') ? 'METADATA_LIMIT' : 'INVALID_' + record.format.toUpperCase(), info.error ?? 'Invalid model container', 'metadata'))
    const result = classify(record, info); record.kind = result.kind
  }

  const entries = [], consumed = new Set()
  const make = (members, group) => {
    const entry = describeEntry(members, metadata, issue, group)
    for (const record of members) { consumed.add(record); record.entryId = entry.id }
    entries.push(entry); return entry
  }

  const ggufGroups = new Map()
  for (const record of ordered.filter(record => record.format === 'gguf')) {
    const info = metadata.get(record), meta = info?.metadata ?? {}, part = shardName(record.path)
    if (!part && classify(record, info).components.includes('engram')) {
      make([record], { path: record.path, first: record, shards: null })
      continue
    }
    const declared = meta['split.count']
    const split = part || declared !== undefined && declared !== 1 || meta['split.no'] !== undefined && meta['split.no'] !== 0
    const key = part ? dirname(record.path) + '\0named\0' + part.stem : split ? dirname(record.path) + '\0metadata\0' + [meta['general.basename'] ?? meta['general.name'] ?? basename(record.path), meta['general.architecture'] ?? '', meta['general.file_type'] ?? ''].join('\0') : 'single\0' + record.identity
    if (!ggufGroups.has(key)) ggufGroups.set(key, [])
    ggufGroups.get(key).push(record)
  }
  for (const members of ggufGroups.values()) {
    check()
    make(members, validateGgufGroup(members, metadata, issue))
  }

  const byPath = new Map()
  for (const record of ordered) for (const path of record.aliases) byPath.set(path, record)
  for (const record of ordered.filter(record => record.format === 'ninfer')) {
    check()
    const info = metadata.get(record), declarations = info?.directory?.files
    if (!Array.isArray(declarations) || declarations.length < 1 || declarations.length > MAX_SHARDS) {
      make([record], { path: record.path, first: record, shards: null })
      continue
    }
    const members = [record], extra = [], missing = [], references = new Map(), duplicatePositions = []
    record.shardIndex = 1
    for (let index = 0; index < declarations.length; index++) {
      const declaration = declarations[index]
      if (index === 0) { references.set(record.identity, [1]); continue }
      if (typeof declaration?.path !== 'string' || !declaration.path || basename(declaration.path) !== declaration.path || /[\\\x00-\x1f]/.test(declaration.path) || ['.', '..'].includes(declaration.path)) { extra.push(issue(record.path, 'INVALID_NATIVE_SHARD_PATH', 'Native shard references must be sibling basenames')); missing.push(index + 1); continue }
      const path = join(dirname(record.path), declaration.path)
      const part = byPath.get(path)
      if (!part || part.type !== 'file') { missing.push(index + 1); extra.push(issue(path, 'MISSING_SHARD', `Missing native shard ${index + 1} of ${declarations.length}`)); continue }
      if (!references.has(part.identity)) { references.set(part.identity, []); members.push(part); part.shardIndex = index + 1 }
      references.get(part.identity).push(index + 1)
      part.format = 'ninfer-part'; part.kind = 'auxiliary'; part.available = !part.errors.length
    }
    for (const [identity, indices] of references) if (indices.length > 1) { const same = members.find(member => member.identity === identity); duplicatePositions.push({ index: indices[0], paths: indices.map(() => same.path) }); extra.push(issue(record.path, 'DUPLICATE_SHARD', 'Native directory references the same physical file more than once')) }
    const shards = declarations.length > 1 ? { expected: declarations.length, present: members.length, missing, duplicates: duplicatePositions, complete: missing.length === 0 && duplicatePositions.length === 0 && extra.length === 0 } : null
    make(members, { path: record.path, first: record, shards, extra })
  }
  // A Hub snapshot may use content-addressed blobs for every file, including config.json.
  const hfDirectories = new Map()
  const hfWeightDirectories = new Set()
  for (const [path, record] of byPath) {
    const name = basename(path)
    if (name === 'config.json' && record.type === 'file' && !record.partial) hfDirectories.set(dirname(path), record)
    if (name === 'model.safetensors.index.json' || isHfWeight(name.replace(IN_PROGRESS, ''))) hfWeightDirectories.add(dirname(path))
  }
  const hfByRealPath = new Map()
  const hfPaths = [...hfDirectories.keys()].filter(path => hfWeightDirectories.has(path)).sort((a,b) => b.length - a.length || cmp(a,b))
  for (const path of hfPaths) {
    check()
    const info = inspectHfDirectory(path)
    if (!info.recognized) continue
    const existing = hfByRealPath.get(info.realPath)
    if (existing) { existing.aliases.push(path); continue }
    const members = ordered.filter(record => !record.partial && (!consumed.has(record) || !DEFAULT_BACKENDS[record.format]) && [...record.aliases].some(alias => alias.startsWith(path + sep)))
    const id = 'hf-directory-' + hash(info.realPath)
    const errors = issues(info.errors)
    const inspectedPaths = new Set(info.files.map(file => file.path))
    const entry = {
      ...info, id, aliases:[path], totalBytes:totalBytes(members), files:members.map(record => descriptor(record)).sort((a,b) => cmp(a.path,b.path)),
      shards:{expected:info.weights.length,present:info.files.length,missing:info.weights.filter(name => !inspectedPaths.has(join(path,name))),duplicates:[],complete:info.available},
      errors, available:info.available,
    }
    for (const record of members) {
      consumed.add(record)
      record.entryId ??= id
      if ([...record.aliases].some(alias => /\.safetensors$/i.test(alias))) record.format = 'safetensors'
      record.kind = 'auxiliary'
      record.available ||= entry.available
    }
    entries.push(entry)
    hfByRealPath.set(info.realPath,entry)
  }
  for (const record of ordered) {
    if (consumed.has(record)) continue
    if (record.format === 'ninfer-part') { record.warnings.push('Native shard has no scanned parent entry'); continue }
    make([record], { path: record.path, first: record, shards: null })
  }
  check()
  entries.sort((a, b) => cmp(a.path, b.path))
  const files = ordered.map(record => ({ ...descriptor(record), id: record.id, identity: record.identity, name: record.name, type: record.type, symlink: record.symlink, format: record.format, kind: record.kind, available: record.available, warnings: record.warnings, errors: record.errors, entryId: record.entryId }))
  const errors = issues([...allIssues, ...entries.flatMap(entry => entry.errors)])
  const totals = libraryTotals(files, entries, errors)
  for (const root of rootRows) { root.errors = issues(root.errors); root.skippedDirectories.sort((a, b) => cmp(a.path, b.path)) }
  return { entries, files, errors, roots: rootRows, totals, scannedAt: new Date().toISOString(), complete }
}

const fileReferences = row => [row.path, row.realPath, ...(row.aliases ?? [])].filter(Boolean)

function deletedHfPrimary(entry, deleted, removedMembers) {
  const directories = fileReferences(entry).map(path => path.endsWith(sep) ? path : path + sep)
  const weights = new Set(entry.weights)
  const isPrimary = (path, member = false) => directories.some(directory => {
    if (!path.startsWith(directory)) return false
    const name = path.slice(directory.length)
    return name === 'config.json' || weights.has(name) ||
      (member && entry.weights == null && name === basename(name) && isHfWeight(name))
  })
  for (const path of deleted) if (isPrimary(path)) return true
  return removedMembers.some(file => fileReferences(file).some(path => isPrimary(path, true)))
}

/** Reconcile a scan snapshot with exact, confirmed deletions of regular model files.
 * Uses cached canonical paths, aliases and group membership without filesystem access.
 * The original scan's time, traversal status and per-root diagnostics remain historical.
 */
export function pruneDeletedLibraryFiles(library, paths) {
  const deleted = new Set(paths)
  if (!deleted.size) return library
  const matches = row => deleted.has(row.path) || deleted.has(row.realPath) || row.aliases?.some(path => deleted.has(path))
  const removedFiles = new Map()
  let files = library.files.filter(file => {
    if (!matches(file)) return true
    removedFiles.set(fileIdentity(file), file)
    return false
  })
  const fileDeleted = file => removedFiles.has(fileIdentity(file)) || matches(file)
  const removedEntries = new Set(), entries = []
  let changed = removedFiles.size > 0
  for (const entry of library.entries) {
    const removedMembers = entry.files.filter(fileDeleted)
    let drop = entry.format === 'hf-directory' ? deletedHfPrimary(entry, deleted, removedMembers) : matches(entry)
    if (!drop && entry.format !== 'hf-directory' && removedMembers.length) {
      const primary = new Set(fileReferences(entry))
      drop = removedMembers.some(file => positive(file.shardIndex) ||
        (entry.format === 'gguf' && entry.shards && removedFiles.get(fileIdentity(file))?.format === 'gguf') ||
        fileReferences(file).some(path => primary.has(path)))
    }
    if (drop) {
      removedEntries.add(entry.id)
      changed = true
    } else if (removedMembers.length) {
      const members = entry.files.filter(file => !fileDeleted(file))
      entries.push({ ...entry, files: members, totalBytes: totalBytes(members) })
      changed = true
    } else entries.push(entry)
  }
  if (!changed) return library

  if (removedEntries.size) {
    // A raw file can belong to several groups even though it lists just one entryId.
    const owners = new Map()
    for (const entry of entries) for (const file of entry.files) {
      const identity = fileIdentity(file)
      if (!owners.has(identity)) owners.set(identity, entry.id)
    }
    files = files.map(file => removedEntries.has(file.entryId)
      ? { ...file, entryId: owners.get(fileIdentity(file)) ?? null }
      : file)
  }
  const errors = issues([
    ...library.roots.flatMap(root => root.errors ?? []),
    ...files.flatMap(file => file.errors ?? []),
    ...entries.flatMap(entry => entry.errors ?? []),
  ])
  return { ...library, entries, files, errors, totals: { ...library.totals, ...libraryTotals(files, entries, errors) } }
}
