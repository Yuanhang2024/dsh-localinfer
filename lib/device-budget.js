import { gpuSharesSystemMemory, memoryKindFor } from './hardware.js'
import { isGpuUuid } from './device-binding.js'

const bytes = value => Number.isSafeInteger(value) && value >= 0 ? value : null

// Keep CUDA's ordered visibility list, not probe order or physical indices.
// An unresolved entry is a constraint, never permission to try another card.
export function selectedCudaCards(binding, hardware) {
  const ids = binding?.uuids
  if (binding?.type !== 'cuda' || !Array.isArray(ids) || !ids.length || ids.length > 256 ||
      !ids.every(isGpuUuid) || new Set(ids.map(id => id.toLowerCase())).size !== ids.length) return []
  const cards = new Map()
  for (const gpu of hardware?.gpus ?? []) {
    if (!isGpuUuid(gpu?.uuid)) continue
    const key = gpu.uuid.toLowerCase()
    cards.set(key, cards.has(key) ? null : gpu)
  }
  return ids.map((uuid, ordinal) => {
    const card = cards.get(uuid.toLowerCase())
    const status = hardware?.identityCached || card?.measurementStale ? 'stale'
      : card === undefined ? 'missing' : card === null ? 'ambiguous'
      : card.vendor !== 'nvidia' || card.available === false ? 'unsupported' : 'ready'
    return {uuid, ordinal, status, card:status === 'ready' ? card : null}
  })
}

export function cardMemory(card, kind) {
  const total = bytes(card?.memoryTotalBytes) || null, used = bytes(card?.memoryUsedBytes)
  const free = [bytes(card?.memoryAvailableBytes), bytes(card?.memoryFreeBytes),
    total !== null && used !== null ? Math.max(0, total - used) : null].filter(value => value !== null)
  return {
    index:bytes(card?.index),
    sharesSystemMemory:card ? gpuSharesSystemMemory(card) ?? (kind === 'unified' ? true : kind === 'discrete' ? false : null) : null,
    totalBytes:total,
    availableBytes:free.length ? Math.min(...free, total ?? Number.MAX_SAFE_INTEGER) : null,
  }
}

// Ratios describe weight targets, not exact layer boundaries, KV, scratch or
// measured allocations. Only use a verified, unambiguous CUDA order and CLI.
function splitRatios(model, devices) {
  const options = model.options ?? {}, runtime = model.resolvedRuntime, split = options['tensor-split']
  const flags = runtime?.flags, evidence = runtime?.capabilities?.acceleratorEvidence ?? {}
  if (model.engineType !== 'llamacpp' || runtime?.backendId !== 'llamacpp' || runtime.status !== 'ready' ||
      !(runtime.capabilities?.cuda === true || evidence.cuda) || Object.keys(evidence).some(key => key !== 'cuda' && evidence[key]) ||
      !Array.isArray(flags) || !flags.includes('tensor-split') || runtime.extraArgs?.length || model.extraArgs?.length ||
      typeof split !== 'string' || split.length > 4096 ||
      options['split-mode'] && (!['layer','row'].includes(options['split-mode']) || !flags.includes('split-mode')) ||
      options.device && options.device !== devices.map(({ordinal}) => `CUDA${ordinal}`).join(',') ||
      options.devices || options['override-tensor'] || options['cpu-moe'] || options['n-cpu-moe'] || options['n-cpu-ffn'] ||
      options['main-gpu'] != null || model.draftPath || model.engramPath) return null
  const fields = split.split(',').map(part => part.trim())
  if (fields.length !== devices.length || !fields.every(part => /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(part))) return null
  const values = fields.map(Number), sum = values.reduce((total, value) => total + value, 0)
  if (!Number.isFinite(sum) || sum <= 0) return null
  return values.map(value => value / sum)
}

// Project on the host. No runtime, environment, argv, RPC address, GPU name,
// unvalidated option string or unselected card crosses the worker boundary.
export function deviceBudgetInput(model, hardware = {}) {
  if (model.deviceBinding == null) return null
  const kind = memoryKindFor(hardware)
  const devices = selectedCudaCards(model.deviceBinding, hardware).map(({uuid, ordinal, status, card}) => {
    const memory = cardMemory(card, kind)
    if (memory.sharesSystemMemory) memory.totalBytes = memory.availableBytes = null
    return {uuid, ordinal, status, ...memory}
  })
  const options = model.options ?? {}
  const unavailable = !devices.length || devices.some(device => device.status !== 'ready') ||
    model.remoteBinding || model.deploymentId || model.connectMode === 'endpoint' || (model.nodeId ?? 'local') !== 'local' ||
    options.device === 'none' || Number(options['n-gpu-layers'] ?? options['gpu-layers'] ?? options.ngl) === 0
  const rpc = model.resourceRpc || model.rpcNodeIds?.length || options.rpc
  const ratios = !unavailable && !rpc && devices.length > 1 ? splitRatios(model, devices) : null
  const distribution = unavailable ? 'unavailable' : rpc ? 'rpc' : devices.length === 1 ? 'single' : ratios ? 'tensor-split' : 'unknown'
  return {distribution, devices, ratios}
}

export function deviceBudget(input, plan) {
  const {distribution, devices, ratios} = input
  const weights = bytes(plan.components.find(part => part.key === 'weightsBytes')?.deviceBytes)
  const single = distribution === 'single'
  return {distribution, authoritative:false, devices:devices.map(device => {
    const ratio = ratios?.[device.ordinal] ?? null
    return {...device, ratio, weightsBytes:single ? weights : ratio !== null && weights !== null ? Math.ceil(weights * ratio) : null,
      requiredBytes:single && plan.totals.complete ? bytes(plan.totals.deviceBytes) : null}
  })}
}
