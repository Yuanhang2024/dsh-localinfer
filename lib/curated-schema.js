// Portable metadata only. No filesystem, network, controller or plugin dependencies.
export const MAX_CURATED_BYTES = 512 * 1024
export const MAX_CURATED_ENTRIES = 128
export const MAX_CURATED_ENTRY_BYTES = 16 * 1024

function check(ok, field) {
  if (!ok) throw Object.assign(new Error(`Invalid curated catalog: ${field}`), {
    code: 'INVALID_CURATED', status: 400,
  })
}

// Copy only own JSON data in schema order; never evaluate accessors or toJSON.
function data(input, key, field) {
  const descriptor = Object.getOwnPropertyDescriptor(input, key)
  check(descriptor?.enumerable && Object.hasOwn(descriptor, 'value') && descriptor.value !== undefined, field)
  return descriptor.value
}

function record(input, keys, field) {
  check(input && typeof input === 'object' && !Array.isArray(input) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(input)), field)
  const result = Object.create(null)
  for (const key of keys) if (Object.hasOwn(input, key)) result[key] = data(input, key, field)
  check(Reflect.ownKeys(input).length === Object.keys(result).length, field)
  return result
}

function list(input, max, field, validate) {
  check(Array.isArray(input) && Object.getPrototypeOf(input) === Array.prototype &&
    input.length <= max && Reflect.ownKeys(input).length === input.length + 1, field)
  return Array.from({ length: input.length }, (_, i) => validate(data(input, i, field)))
}

function positive(value, max) {
  return Number.isSafeInteger(value) && value > 0 && value <= max
}

function versionParts(value) {
  check(typeof value === 'string' && value.length <= 20 && /^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/.test(value), 'version')
  return value.split('.').map(Number)
}

export function compareCuratedVersions(a, b) {
  const left = versionParts(a), right = versionParts(b)
  return Math.sign(left[0] - right[0] || left[1] - right[1] || left[2] - right[2])
}

const reserved = /^(?:constructor|prototype|con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i
const privateText = /(?:^|[^a-z0-9])(?:sk-|hf_|gh[pousr]_|github_pat_|npm_|api[-_ ]?key\b|bearer\b|secret\b|passw(?:or)?d\b|credentials?\b|authorization\b)|\b(?:\d{1,3}\.){3}\d{1,3}\b/i

function label(value, max) {
  return typeof value === 'string' && value.length <= max && !/--|\.\./.test(value) && !privateText.test(value)
}

function githubOwner(value) {
  return label(value, 39) && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(value) && !reserved.test(value)
}

function repository(value, github) {
  if (!label(value, github ? 140 : 193) || /\.git$/i.test(value)) return false
  const parts = value.split('/')
  if (parts.length !== 2) return false
  const segment = part => part.length <= (github ? 100 : 96) && /^[a-z0-9_][a-z0-9_.-]*$/i.test(part) &&
    !/[.-]$/.test(part) && !reserved.test(part)
  const [owner, name] = parts
  if (!segment(name)) return false
  return github ? githubOwner(owner) && !/^(?:login|logout|new|orgs|search|settings|users)$/i.test(owner) :
    segment(owner) && !/^(?:api|collections|datasets|docs|organizations|spaces)$/i.test(owner)
}

const pinned = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value) && !/^0+$/.test(value)

function project(input) {
  const item = record(input, ['repo', 'author', 'commit', 'tag', 'license', 'licenseFile', 'noticeFile'], 'upstream')
  check(repository(item.repo, true) && githubOwner(item.author) &&
    item.repo.split('/')[0].toLowerCase() === item.author.toLowerCase(), 'upstream.repo/author')
  check(pinned(item.commit), 'upstream.commit')
  if (item.tag !== undefined) {
    check(typeof item.tag === 'string' && item.tag.length <= 21, 'upstream.tag')
    versionParts(item.tag.replace(/^v/, ''))
  }
  check(['Apache-2.0', 'MIT', 'AGPL-3.0-only', 'AGPL-3.0-or-later', 'NOASSERTION'].includes(item.license), 'upstream.license')
  check(item.license === 'NOASSERTION' && item.licenseFile === undefined ||
    ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'COPYING'].includes(item.licenseFile), 'upstream.licenseFile')
  check(item.noticeFile === undefined || ['NOTICE', 'NOTICE.md', 'NOTICE.txt'].includes(item.noticeFile), 'upstream.noticeFile')
  return { ...item }
}

function weight(input) {
  const item = record(input, ['repo', 'revision', 'format'], 'weights')
  check(repository(item.repo, false), 'weights.repo')
  check(item.revision === undefined || pinned(item.revision), 'weights.revision')
  check(['EXL3', 'NVFP4', 'GGUF', 'BF16', 'FP8', 'other'].includes(item.format), 'weights.format')
  return { ...item }
}

export function validateEntry(value) {
  const row = record(value, ['id', 'version', 'title', 'source', 'maintainer', 'claim', 'level', 'checkedAt',
    'upstream', 'runtime', 'weights', 'hardware', 'adapter', 'evidence', 'retired'], 'entry')
  check(label(row.id, 129) && row.id.split('/').length === 2 && row.id.split('/').every(part =>
    /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(part) && !reserved.test(part)), 'id')
  versionParts(row.version)
  check(label(row.title, 100) && row.title === row.title.trim() && /^[a-z0-9][a-z0-9 ._+()-]*$/i.test(row.title), 'title')
  check(['curated', 'indexed', 'community', 'author'].includes(row.source), 'source')
  check(githubOwner(row.maintainer), 'maintainer')
  check(typeof row.checkedAt === 'string' && /^[1-9]\d{3}-\d\d-\d\d$/.test(row.checkedAt) &&
    new Date(row.checkedAt).toJSON() === `${row.checkedAt}T00:00:00.000Z`, 'checkedAt')
  row.upstream = project(row.upstream)
  check(row.source === 'author' ? positive(row.claim, Number.MAX_SAFE_INTEGER) &&
    row.maintainer.toLowerCase() === row.upstream.author.toLowerCase() : row.claim === undefined, 'claim/maintainer')

  const runtime = record(row.runtime, ['engine', 'commit'], 'runtime')
  check(['tensorfold', 'llamacpp', 'vllm', 'sglang', 'basalt', 'other'].includes(runtime.engine), 'runtime.engine')
  check(runtime.commit === undefined || pinned(runtime.commit), 'runtime.commit')
  row.runtime = { ...runtime }
  row.weights = list(row.weights, 4, 'weights', weight)
  check(new Set(row.weights.map(item => item.repo.toLowerCase())).size === row.weights.length, 'duplicate weights.repo')
  const hardware = record(row.hardware, ['platform', 'nodes', 'tp'], 'hardware')
  check(['dgx-spark', 'cuda', 'cpu'].includes(hardware.platform), 'hardware.platform')
  check(positive(hardware.nodes, 16) && positive(row.level, 4) && (row.level === 4) === (hardware.nodes > 1), 'level/nodes')
  check(hardware.tp === undefined || positive(hardware.tp, 64), 'hardware.tp')
  row.hardware = { ...hardware }

  check(row.evidence === 'metadata', 'evidence')
  check(row.retired === undefined || row.retired === true && row.adapter === 'none' && row.source !== 'author', 'retired')
  // The alias describes the pin set. Only a consumer can match it to a trusted local build.
  check(row.adapter === 'none' || row.adapter === 'mia-tensorfold-tp2' &&
    ['curated', 'author'].includes(row.source) && row.upstream.license !== 'NOASSERTION' &&
    runtime.engine === 'tensorfold' && pinned(runtime.commit) && hardware.platform === 'dgx-spark' &&
    hardware.nodes === 2 && hardware.tp === 2 && row.weights.length === 1 &&
    row.weights[0].format === 'EXL3' && pinned(row.weights[0].revision), 'adapter')
  return { ...row }
}

export function validateCurated(value) {
  const input = record(value, ['formatVersion', 'entries'], 'catalog')
  check(input.formatVersion === 3, 'formatVersion')
  const entries = list(input.entries, MAX_CURATED_ENTRIES, 'entries', validateEntry)
  check(entries.length > 0, 'empty catalog')
  check(new Set(entries.map(row => row.id)).size === entries.length, 'duplicate id')
  check(new Set(entries.map(row => row.upstream.repo.toLowerCase())).size === entries.length, 'duplicate upstream.repo')
  const claims = entries.filter(row => row.claim !== undefined).map(row => row.claim)
  check(new Set(claims).size === claims.length, 'duplicate claim issue')
  entries.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  const catalog = { formatVersion: 3, entries }
  check(Buffer.byteLength(JSON.stringify(catalog)) <= MAX_CURATED_BYTES, 'catalog bytes')
  return catalog
}

// JSON.parse keeps the last duplicate key, including escapes. In this closed
// schema every accepted member survives normalization, so compare the counts.
function members(text) {
  let quoted = false, count = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quoted && ch === '\\') i++
    else if (ch === '"') quoted = !quoted
    else if (!quoted && ch === ':') count++
    // Only positive integers are used. Do not round 1.0000000000000001 to 1.
    else if (!quoted && (ch === '.' || ch === 'E' || ch === 'e' && /\d/.test(text[i - 1]))) check(false, 'integer')
  }
  return count
}

function parse(text, max, validate) {
  check(typeof text === 'string' && text.length <= max && Buffer.byteLength(text) <= max, 'JSON bytes')
  let value
  try { value = JSON.parse(text) } catch { throw new Error('Invalid curated JSON') }
  const result = validate(value)
  check(members(text) === members(JSON.stringify(result)), 'duplicate JSON field')
  return result
}

export const parseCurated = text => parse(text, MAX_CURATED_BYTES, validateCurated)
export const parseCuratedEntry = text => parse(text, MAX_CURATED_ENTRY_BYTES, validateEntry)

export function checkCuratedUpdates(previousCatalog, nextCatalog) {
  const previous = validateCurated(previousCatalog)
  const next = new Map(validateCurated(nextCatalog).entries.map(row => [row.id, row]))
  const claims = new Map(previous.entries.filter(row => row.claim !== undefined).map(row => [row.claim, row.id]))
  for (const row of next.values()) {
    check(!claims.has(row.claim) || claims.get(row.claim) === row.id, `${row.id}: transferred claim issue`)
  }
  for (const old of previous.entries) {
    const row = next.get(old.id)
    check(row, `${old.id}: removal or rename`)
    check(old.upstream.repo.toLowerCase() === row.upstream.repo.toLowerCase(), `${old.id}: changed upstream.repo`)
    check(!old.retired || row.retired, `${old.id}: cannot restore retired entry`)
    check(compareCuratedVersions(row.version, old.version) > 0 || JSON.stringify(row) === JSON.stringify(old),
      `${old.id}: bump version above ${old.version} for any change`)
  }
}
