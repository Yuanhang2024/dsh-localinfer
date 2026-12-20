// Portable v2 wire format. Keep this file identical in the submission directory.
// No manager, runtime, filesystem or network access. Validate before adding source IDs.
export const MAX_CATALOG_BYTES = 512 * 1024
export const MAX_CATALOG_RECIPES = 128

// Intersection of static backend parameters and the reviewed instance-copy controls.
// Do not infer public keys from runtime help or a particular machine's configuration.
const limits = {
  llamacpp: {
    'ctx-size': [128, 1048576], parallel: [1, 8], 'n-gpu-layers': [0, 999], threads: [1, 20],
    'batch-size': [128, 32768], 'ubatch-size': [128, 16384], 'n-predict': [1, 1048576],
    'top-k': [0, 65536], temp: [0, 2], 'top-p': [0, 1],
  },
  basalt: { 'max-context': [128, 1048576], 'max-running': [1, 8] },
}
const matchKeys = ['repo', 'revision', 'filename', 'sha256', 'architecture']
const reserved = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i
const privateText = /(?:^|[^a-z0-9])(?:sk-|hf_|gh[pousr]_|github_pat_|npm_|api[-_ ]?key\b|bearer\b|secret\b|passw(?:or)?d\b|credentials?\b|authorization\b)|\b(?:\d{1,3}\.){3}\d{1,3}\b/i

function check(ok, part) {
  // Only fixed field names (never rejected values, arbitrary keys or credentials).
  if (!ok) throw Object.assign(new Error(`LocalInfer 配方字段无效 / Invalid recipe field: ${part}`), {
    status: 400, code: 'INVALID_RECIPE',
  })
}

function dataValue(input, key, part) {
  const descriptor = Object.getOwnPropertyDescriptor(input, key)
  check(descriptor?.enumerable && descriptor.value !== undefined, part)
  return descriptor.value
}

function record(input, keys, part) {
  check(input && typeof input === 'object' && !Array.isArray(input) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(input)), part)
  const values = Object.create(null)
  for (const key of Reflect.ownKeys(input)) {
    check(keys.includes(key), part)
    values[key] = dataValue(input, key, part)
  }
  return values
}

function uniqueList(input, max, part, validate) {
  check(Array.isArray(input) && Object.getPrototypeOf(input) === Array.prototype && input.length > 0 &&
    input.length <= max && Reflect.ownKeys(input).length === input.length + 1, part)
  const ids = new Set(), output = []
  for (let i = 0; i < input.length; i++) {
    const row = validate(dataValue(input, i, part))
    check(!ids.has(row.id), `${part}.id`)
    ids.add(row.id)
    output.push(row)
  }
  return output
}

function versionParts(value) {
  check(typeof value === 'string' && value.length <= 20 && /^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/.test(value), 'version')
  return value.split('.').map(Number)
}

export function compareRecipeVersions(a, b) {
  const left = versionParts(a), right = versionParts(b)
  return Math.sign(left[0] - right[0] || left[1] - right[1] || left[2] - right[2])
}

function identity(id, title, namespaced) {
  check(typeof id === 'string' && id.length <= 129 && !privateText.test(id), 'id')
  const parts = id.split('/')
  check(parts.length <= (namespaced ? 2 : 1) && parts.every(part =>
    /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(part) && !part.includes('--') &&
    !['constructor', 'prototype'].includes(part) && !reserved.test(part)), 'id')
  check(typeof title === 'string' && title.length <= 100 && title === title.trim() &&
    /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._+()（）·-]*$/u.test(title) &&
    !/--|\p{Default_Ignorable_Code_Point}/u.test(title) && !privateText.test(title), 'title')
}

function validateMatch(input, format) {
  const values = record(input, matchKeys, 'match'), match = {}
  for (const key of matchKeys) {
    const value = values[key]
    if (value === undefined) continue
    check(typeof value === 'string' && value.length <= 255, `match.${key}`)
    if (key === 'revision') check(values.repo && /^[a-f0-9]{40}$/.test(value), 'match.revision')
    else if (key === 'sha256') check(/^[a-f0-9]{64}$/.test(value), 'match.sha256')
    else {
      check(!privateText.test(value) && !value.includes('..'), `match.${key}`)
      if (key === 'repo') {
        const parts = value.split('/')
        check(parts.length === 2 && parts.every(part => /^[a-z0-9_][a-z0-9_.-]{0,95}$/i.test(part) &&
          !/[.-]$/.test(part) && !reserved.test(part)) && !/\.git$/i.test(value) &&
          !/^(?:api|collections|datasets|docs|organizations|spaces)$/i.test(parts[0]), 'match.repo')
      } else if (key === 'filename') {
        check(/^[a-z0-9_][a-z0-9_.+-]*$/i.test(value) && !reserved.test(value) &&
          value.toLowerCase().endsWith(`.${format}`), 'match.filename')
        const part = /-(\d+)-of-(\d+)\.gguf$/i.exec(value)
        // The scanner identifies the first shard, never an arbitrary member.
        // A single-file digest cannot attest to a set of numbered files.
        if (part) check(part[1].length <= 6 && part[2].length <= 6 && Number(part[1]) === 1 &&
          Number(part[2]) >= 1 && Number(part[2]) <= 1024 && !values.sha256, 'match.filename')
      } else check(format === 'gguf' && /^[a-z0-9][a-z0-9_.-]{0,63}$/i.test(value), 'match.architecture')
    }
    match[key] = value
  }
  return match
}

export function recipeOptionKeys(backendId) {
  check(typeof backendId === 'string' && Object.hasOwn(limits, backendId), 'backendId')
  return Object.keys(limits[backendId])
}

export function validateRecipeOptions(backendId, input) {
  const keys = recipeOptionKeys(backendId), values = record(input, keys, 'options'), options = {}
  for (const key of keys) {
    const value = values[key]
    if (value === undefined) continue
    const [min, max] = limits[backendId][key]
    const valid = key === 'temp' || key === 'top-p' ? Number.isFinite(value) : Number.isSafeInteger(value)
    check(valid && value >= min && value <= max, `options.${key}`)
    options[key] = value === 0 ? 0 : value
  }
  return options
}

export function validateRecipe(raw) {
  const { id, version, title, backendId, format, match, presets } = record(raw,
    ['id', 'version', 'title', 'backendId', 'format', 'match', 'presets'], 'recipe')
  identity(id, title, true)
  versionParts(version)
  check(backendId === 'llamacpp' && format === 'gguf' || backendId === 'basalt' && format === 'basalt', 'backendId/format')
  const recipe = { id, version, title, backendId, format }
  if (match !== undefined) recipe.match = validateMatch(match, format)
  recipe.presets = uniqueList(presets, 16, 'presets', preset => {
    const { id, title, options } = record(preset, ['id', 'title', 'options'], 'preset')
    identity(id, title, false)
    return { id, title, options: validateRecipeOptions(backendId, options) }
  })
  return recipe
}

export function validateCatalog(raw) {
  const { formatVersion, recipes } = record(raw, ['formatVersion', 'recipes'], 'catalog')
  check(formatVersion === 2, 'formatVersion')
  const catalog = { formatVersion, recipes: uniqueList(recipes, MAX_CATALOG_RECIPES, 'recipes', validateRecipe) }
  // Readers must also bound the original bytes *before* parsing JSON.
  check(Buffer.byteLength(JSON.stringify(catalog)) <= MAX_CATALOG_BYTES, 'catalog bytes')
  return catalog
}
