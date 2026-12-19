import { isAbsolute, sep } from 'node:path'
import { BACKEND_IDS, backendFor } from './backends.js'
import { validateOptions } from './config.js'
import { MAX_CONTEXT_LANES, MAX_LANE_TOKENS, validateModelLaneContexts } from './context-lanes.js'
import { validateDeviceBinding } from './device-binding.js'

// Static schema only: imported CLI help, runtime defaults and user strings are not public metadata.
const controls = new Set(`temp temperature top-k top-p min-p presence-penalty frequency-penalty greedy
  ctx-size context max-context max-model-len context-length parallel max-concurrency max-running max-num-seqs
  max-running-requests n-predict max-tokens default-max-tokens batch-size ubatch-size prefill-chunk threads threads-batch
  n-gpu-layers gpu-layers flash-attn kv-unified kv-offload no-kv-offload cache-type-k cache-type-v cache-ram
  kv-dtype kv-cache kv-cache-dtype kvmem-budget kvmem-gen-reserve kvmem-host-mib kvmem-lrfu kvmem-lrfu-lambda
  kvmem-lrfu-top-frac kvmem-sessions dtype tensor-parallel-size tp tp-size gpu-memory-utilization mem-fraction-static
  reasoning reasoning-effort default-reasoning-effort default-thinking-budget thinking-budget reasoning-preserve
  spec-type spec draft-tokens ngram-draft-tokens num-speculative-tokens no-drafts`.split(/\s+/))
const decimals = new Set(['temp','temperature','top-p','min-p','presence-penalty','frequency-penalty',
  'kvmem-lrfu-lambda','kvmem-lrfu-top-frac','gpu-memory-utilization','mem-fraction-static'])
const bounds = { temperature:[0,2], 'top-k':[0,65536], 'n-predict':[-1,MAX_LANE_TOKENS], 'gpu-layers':[-1,999],
  'n-gpu-layers':[-1,999], 'presence-penalty':[-2,2], 'frequency-penalty':[-2,2], 'cache-ram':[0,4194304] }

function allowed(backend, key, value) {
  if (!controls.has(key)) return false
  const row = backend.parameters.find(field => field.key === key)
  if (!row || row.readOnly || row.readonly || typeof value !== row.type) return false
  if (row.type === 'boolean') return true
  if (row.type === 'string') return row.choices?.includes(value) === true
  const [min, max] = bounds[key] ?? [1, MAX_LANE_TOKENS]
  return (decimals.has(key) ? Number.isFinite(value) : Number.isSafeInteger(value)) &&
    value >= (row.min ?? min) && value <= (row.max ?? max)
}

function check(condition) { if (!condition) throw new Error() }
function fields(object, keys) {
  check(object && typeof object === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(object)))
  const names = Reflect.ownKeys(object)
  check(names.length <= keys.size && names.every(key => {
    const field = Object.getOwnPropertyDescriptor(object, key)
    return keys.has(key) && field.enumerable && field.value !== undefined
  }))
  return names
}

function optionsFor(backend, input, model) {
  const keys = fields(input, controls)
  check(!model || keys.length)
  const patch = {}
  for (const key of keys) {
    check(allowed(backend, key, input[key]))
    patch[key] = input[key]
  }
  validateOptions(patch, backend.id)
  const options = { ...model?.options, ...patch }
  for (const [a,b] of [['temp','temperature'], ['n-gpu-layers','gpu-layers'], ['n-predict','predict'],
    ['kv-unified','no-kv-unified'], ['kv-offload','no-kv-offload']]) {
    if (keys.includes(a) || keys.includes(b)) check([a,b].some(key => options[key] == null || options[key] === false))
  }
  if (model) {
    const proposed = { ...model, options }
    check(!validateModelLaneContexts(proposed))
    validateDeviceBinding(proposed)
  }
  return patch
}

const privateText = /(?:^|[^a-z0-9])(?:sk-|hf_|gh[pousr]_|github_pat_|npm_|api[-_ ]?key|bearer|secret|passw(?:or)?d|token|credentials?|authorization)|[a-f0-9]{64}|\b(?:\d{1,3}\.){3}\d{1,3}\b|(?:^|[\s/\\])--/i
// Even syntactically valid IDs may accidentally be copied from a saved credential.
function publicText({ models = [], nodes = [] }) {
  const secrets = new Set()
  for (const rows of [models, nodes]) for (const row of rows) {
    for (const key of [row.apiKey, row.options?.['api-key']]) {
      if (typeof key === 'string' && key && key.length <= 4096) secrets.add(key.toLowerCase())
    }
  }
  return value => {
    const text = value.toLowerCase()
    for (const key of secrets) if (text === key || key.length >= 6 && text.includes(key)) return false
    return !privateText.test(value)
  }
}
const identifier = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_.-]{0,159}$/.test(value) &&
  !/[a-f0-9]{32}|\.(?:local|internal|com|net|org)$/.test(value) && !['localhost','constructor','prototype'].includes(value)
function localPath(value) {
  if (typeof value !== 'string' || value.length > 4096 || value !== value.trim() || !isAbsolute(value)) return false
  const path = sep === '\\' ? value.replace(/^[a-z]:/i, '').replaceAll('\\','/') : value
  return (sep !== '\\' || /^[a-z]:/i.test(value)) && !/^\/(?:dev|proc|sys|etc)(?:\/|$)/i.test(path) &&
    /^\/[\p{L}\p{N}\p{M} ._+/-]+$/u.test(path) && !/\/\/|\/(?:\.{1,2}|\.ssh|\.env|\.netrc)(?:\/|$)/i.test(path) &&
    !/\.(?:bat|cmd|exe|ps1|sh|bash|zsh|fish|ksh|csh|py|[cm]?js|pem|key|log)(?:\/|$)/i.test(path)
}

function unique(rows, id, safe) {
  check(identifier(id) && safe(id))
  let match
  for (const row of rows) if (row.id === id) { check(!match); match = row }
  check(match)
  return match
}
function listing(key, rows, safe, project) {
  const items = []
  for (const row of rows) {
    if (!identifier(row.id) || !safe(row.id)) continue
    const item = project(row)
    if (item) items.push(item)
    if (items.length > 100) break
  }
  return { [key]: items.slice(0, 100), truncated: items.length > 100 }
}

// Replace validator errors at the boundary: ConfigError may quote input or private configuration.
function invalid() {
  return Object.assign(new Error('Invalid LocalInfer handoff.'), { code:'INVALID_HANDOFF', status:400 })
}
export function deploymentData(manager, args) {
  try {
    const keys = fields(args, new Set(['engineType','modelPath','engineRuntimeId','name','options','port']))
    const config = manager.config, { runtimes = [], models = [], settings } = config, safe = publicText(config)
    if (!keys.length) return listing('runtimes', runtimes, safe, ({ id, backendId, status }) =>
      BACKEND_IDS.includes(backendId) && !backendFor(backendId).endpointOnly &&
      ({ id, backendId, status: ['ready','unavailable','invalid','incompatible'].includes(status) ? status : 'unknown' }))
    const { engineType, modelPath, engineRuntimeId = '', name = '', port } = args
    check(BACKEND_IDS.includes(engineType) && !backendFor(engineType).endpointOnly && localPath(modelPath) && safe(modelPath))
    check(typeof name === 'string' && name.length <= 120 && name === name.trim() && safe(name) &&
      (!name || /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._+()-]*$/u.test(name)))
    if (engineRuntimeId !== '') {
      const runtime = unique(runtimes, engineRuntimeId, safe)
      check(runtime.backendId === engineType && runtime.status === 'ready')
    }
    if (port !== undefined) check(Number.isInteger(port) && port >= 1024 && port <= 65535 &&
      port !== settings?.routerPort && !models.some(row => row.port === port))
    const options = optionsFor(backendFor(engineType), keys.includes('options') ? args.options : {})
    // Only the authenticated local review UI may receive this draft, never the requesting agent.
    return { draft: { engineType, modelPath, engineRuntimeId, name, options, ...(port === undefined ? {} : { port }) } }
  } catch { throw invalid() }
}

function placement(model) {
  if (model.deploymentId) return 'deployment'
  if (model.connectMode === 'endpoint' || model.baseUrl || model.remoteModelId) return 'endpoint'
  if (model.remoteBinding || (model.nodeId ?? 'local') !== 'local' || model.nodeIds?.some(id => id !== 'local')) return 'remote'
  if (model.options?.rpc || model.rpcNodeIds?.length || model.rpcPlan?.length) return 'rpc'
  return 'local'
}
function snapshot(model, backend) {
  const options = {}
  for (const key of controls) {
    const value = model.options?.[key]
    if (allowed(backend, key, value)) options[key] = value
  }
  const result = { options, placement: placement(model), enabled: model.enabled !== false }
  const count = n => Number.isInteger(n) && n > 0 && n <= MAX_LANE_TOKENS
  for (const key of ['contextWindow','contextPoolTokens']) if (count(model[key])) result[key] = model[key]
  const lanes = model.laneContexts
  if (Array.isArray(lanes) && lanes.length <= MAX_CONTEXT_LANES && [...lanes].every(count)) result.laneContexts = [...lanes]
  return result
}
function statusOf(state) {
  if (!state) return 'stopped'
  return ['running','starting','stopped','stopping','error','converting','unavailable'].includes(state.status) ? state.status : 'unknown'
}

export function maintenanceData(manager, args) {
  try {
    const keys = fields(args, new Set(['id','options']))
    const config = manager.config, { models } = config, safe = publicText(config)
    // Reuse Studio's synchronous, memory-only view: an idle process may
    // correspond to a conversion, unknown availability, or missing weights.
    const live = new Map(manager.liveStatus?.().models.map(row => [row.id,row]))
    const statusFor = id => statusOf(live.get(id) ?? manager.runtime?.get(id))
    if (!keys.length) return listing('models', models, safe, ({ id, engineType = 'ninfer' }) =>
      BACKEND_IDS.includes(engineType) && ({ id, engineType, status: statusFor(id) }))
    const model = unique(models, args.id, safe), { id, engineType = 'ninfer' } = model
    const backend = backendFor(engineType), state = manager.runtime?.get(id), status = statusFor(id)
    const active = status === 'running' || status === 'starting'
    const loaded = active && state.loadedModel
    const current = loaded?.id === id && (loaded.engineType ?? 'ninfer') === engineType ? snapshot(loaded, backend) : null
    const saved = snapshot(model, backend)
    const canTune = !backend.endpointOnly && !['starting','stopping','converting'].includes(status) &&
      (model.connectMode ?? 'managed') === 'managed' && saved.placement === 'local' &&
      model.options?.port === undefined && (!active || current?.placement === 'local' && !state.external && !state.remote)
    if (!keys.includes('options')) return { id, engineType, status, canTune, saved, current }
    check(canTune)
    const options = optionsFor(backend, args.options, model)
    for (const key of Object.keys(options)) if (options[key] === saved.options[key]) delete options[key]
    if (!Object.keys(options).length) return {id,status:'unchanged'}
    return { draft: { id, engineType, options } }
  } catch { throw invalid() }
}
