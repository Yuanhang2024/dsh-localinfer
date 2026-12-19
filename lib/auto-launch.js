import { statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { backendFor, ENGRAM_CPU_OVERRIDE, isLlamaBackend } from './backends.js'
import { sanitizeHardware, validateRPCEndpoint } from './cluster.js'
import { inspectHfDirectory } from './library.js'
import { tokenizeLaunchScript } from './launch-script.js'
import { apiNodeModel, connectionModel } from './model-presets.js'
import { remoteContextKey, remoteTuningKeys } from './remote-bindings.js'
import { estimateResources, inspectResourceMetadata } from './resources.js'
import { cardMemory, selectedCudaCards } from './device-budget.js'

const MiB = 1024 ** 2, GiB = 1024 ** 3
const positive = n => Number.isSafeInteger(n) && n > 0
const gib = bytes => (bytes / GiB).toFixed(2) + ' GiB'
const down = n => n < 256 ? n : Math.floor(n / 256) * 256
const parallelKeys = { ninfer:'max-concurrency', basalt:'max-running', sglang:'max-running-requests', vllm:'max-num-seqs', radiance:'max-num-seqs' }
const fractionKeys = {vllm:'gpu-memory-utilization',sglang:'mem-fraction-static'}
const manualMemoryLayout = new Set([
  'fit','fit-target','fit-ctx','fit-device-limit','fit-unified-limit','vram-reserve-mib','gpu-headroom-mib',
  'kv-capacity','kv-headroom-mib','kvmem-budget','kvmem-gen-reserve','kvmem-host-mib','cuda-graph-allowance-mib',
  'wddm-evictable-budget','expert-cache-mib','moe-cache-mib','prompt-cache-gib','num-gpu-blocks-override','max-total-tokens',
  'cpu-moe','n-cpu-moe','n-cpu-ffn','n-gpu-layers-draft','gpu-layers-draft','spec-draft-override-tensor','override-tensor-draft',
  'spec-draft-cpu-moe','cpu-moe-draft','spec-draft-n-cpu-moe','spec-draft-ncmoe','n-cpu-moe-draft','mmproj-device',
  ...Object.values(fractionKeys),
])
export const usesExternalDraft = options => /(?:draft-dflash|draft-dspark|draft-simple|draft-eagle3|draft-lilicorr)/.test(options['spec-type'] ?? '')

// Never include an exception, a device name, a path, or an option taken from
// the profile in the public explanation. Even CLI diagnostics may contain keys.
class Blocked extends Error {}
function block(message) { throw new Blocked(message) }

function budget(free, total, floor) {
  if (!Number.isSafeInteger(free) || free < 0) return null
  const capacity = positive(total) ? total : free
  return Math.max(0, Math.min(free, capacity) - Math.max(floor, Math.ceil(capacity * 0.06)))
}

// Only a backend's own numeric fraction can be composed with our per-card
// safety margin. Never drop a different cap, reserve or offload policy.
function boundFraction(backend, options) {
  const key = fractionKeys[backend]
  const cap = key ? options[key] : null
  if (cap != null && (!Number.isFinite(cap) || cap < 0.01 || cap > 1)) block('绑定设备的显存比例无效，请检查已保存的配置。')
  for (const [name, value] of Object.entries(options)) {
    if (name === key || value == null || value === false || value === '') continue
    const flag = name.replaceAll('_','-')
    if (manualMemoryLayout.has(flag) || /(?:^|-)(?:mem|memory|vram|offload|headroom)(?:-|$)/.test(flag)) {
      block('自动方案无法保留指定的显存上限、预留或卸载布局，请使用手动方案。')
    }
  }
  return cap ?? 1
}

function nodeBudget(hardware, role, backend, runtime, format, {deviceBinding:binding, options} = {}) {
  if (!hardware || hardware.identityCached) block(`${role}没有新鲜的内存数据，请重新探测。`)
  const view = estimateResources({hardware}).hardware
  const host = budget(view.systemAvailableBytes, view.systemTotalBytes, GiB)
  if (host === null) block(`${role}没有报告可用内存，不能自动规划。`)
  const selected = binding == null ? null : selectedCudaCards(binding, hardware)
  if (selected && (!selected.length || selected.some(row => !row.card))) {
    block('绑定的 NVIDIA GPU 缺失、重复或采样已过期，请重新探测并确认设备。')
  }
  const cards = (selected ? selected.map(row => row.card) : hardware.gpus ?? []).filter(card => {
    if (backend === 'ninfer' || backend === 'basalt') return card.vendor === 'nvidia'
    // TensorFold reads MLX-format checkpoints on CUDA as well as Metal.
    if (backend === 'tensorfold') return card.vendor === 'nvidia' || format === 'mlx' && card.vendor === 'apple'
    if (backend === 'radiance') return card.vendor === 'amd'
    if (!isLlamaBackend(backend)) return ['nvidia', 'amd'].includes(card.vendor)
    if (!runtime) return true // A peer is validated by its own Agent, not by the local binary.
    const evidence = runtime.capabilities?.acceleratorEvidence ?? {}
    return !selected && evidence.vulkan || card.vendor === 'nvidia' && (evidence.cuda || runtime.capabilities?.cuda === true) ||
      card.vendor === 'amd' && evidence.rocm || card.vendor === 'apple' && evidence.metal
  })
  if (selected && cards.length !== selected.length) block('所选运行时未确认支持绑定的 CUDA 设备。')
  const memory = cards.map(card => cardMemory(card, view.memoryKind))
  const unified = memory.length ? memory.every(row => row.sharesSystemMemory === true) : view.unifiedMemory === true
  const discrete = memory.length ? memory.every(row => row.sharesSystemMemory === false) : view.unifiedMemory === false
  const budgets = memory.map(({totalBytes,availableBytes,sharesSystemMemory}, i) => {
    if (cards[i].measurementStale) return null
    const limit = budget(availableBytes, totalBytes, 512 * MiB)
    return sharesSystemMemory ? Math.min(limit ?? host, host) : limit
  })
  const totals = memory.map(row => row.totalBytes ?? (row.sharesSystemMemory ? view.systemTotalBytes : null))
  const cap = selected ? boundFraction(backend, options) : 1
  const fraction = budgets.length && !budgets.includes(null) && totals.every(positive)
    ? Math.min(0.8, cap, ...totals.map((total, i) => Math.floor(budgets[i] / total * 100) / 100)) : 0
  // Admission, the displayed budgets and the generated argv share one ceiling.
  const limits = selected && fractionKeys[backend] && fraction
    ? budgets.map((bytes, i) => Math.min(bytes, Math.floor(totals[i] * fraction))) : budgets
  // Visibility is not a split. Charge the entire load to *each* possible
  // device. Never add VRAM across GPUs or across RPC workers.
  const device = !limits.length || limits.includes(null) ? null : Math.min(...limits)
  if (selected && device === null) block('绑定设备的可用显存未知，不能自动规划。')
  const constraints = selected?.map(({ordinal}, i) => ({ordinal,index:memory[i].index,availableBytes:limits[i]}))
  return { role, host, device, unified, discrete, constraints, count: cards.length, fraction, hasGPU: !!hardware.gpus?.length,
    cpu: hardware.cpu ?? {}, tensorBackend: cards.some(card => card.vendor === 'nvidia') ? 'cuda' : 'mlx',
    fits(bytes, useGPU) {
      if (!useGPU || !cards.length) return bytes.host + bytes.device <= host
      if (device === null || bytes.device > device) return false
      if (fractionKeys[backend] && (!fraction || totals.some(total => bytes.device > total * fraction))) return false
      return bytes.host + (discrete ? 0 : bytes.device) <= host
    },
  }
}

async function peer(manager, model, id, role, signal) {
  // The normal status cache may retain a previous sample, use an HTTP hardware
  // endpoint, or substitute the receipt time for an invalid timestamp. Admission
  // needs the actual worker's own reading, before that normalization.
  const node = manager.cluster.inventoryNode(id)
  if (manager.model(model.id) !== model || !node.remoteRoot) block(`${role}登记已变化，请重新检查。`)
  const result = await manager.cluster.ssh(node, {action:'probe', ...(node.rpcEndpoint && {rpcEndpoint:node.rpcEndpoint})}, {signal})
  signal?.throwIfAborted()
  const stamp = result.hardware?.observedAt ?? result.hardware?.sampledAt
  const age = typeof stamp === 'string' ? Date.now() - Date.parse(stamp) : NaN
  if (manager.model(model.id) !== model || !Number.isFinite(age) || age < -15_000 || age > 60_000) {
    block(`${role}硬件数据缺失、过期或时钟偏差过大，请先检查节点。`)
  }
  return {...result, hardware:sanitizeHardware(result.hardware)}
}

async function nodes(manager, model, runtime, format, plan, signal) {
  const { backend } = plan
  if (model.remoteBinding) {
    manager.cluster.routeFor(model)
    const remote = await peer(manager, model, model.nodeId, 'SSH 节点', signal)
    if (remote.launchPreview !== true || !(remote.agentVersion >= 2)) block('SSH Agent 不支持受管参数验证，请先更新。')
    return [nodeBudget(remote.hardware, 'SSH 节点', backend, null, format)]
  }
  const workers = []
  if (model.rpcNodeIds?.length || model.options.rpc) {
    if (backend !== 'llamacpp' || !manager.cluster || !runtime.flags.includes('rpc')) block('当前运行时未报告 llama.cpp RPC 支持。')
    if (model.rpcNodeIds?.length && model.options.rpc) block('RPC 节点与手工地址不能同时启用。')
    const registered = manager.cluster.list()
    const ids = model.rpcNodeIds?.length ? model.rpcNodeIds : model.options.rpc.split(',').map(address => {
      const matches = registered.filter(row => row.rpcEndpoint === validateRPCEndpoint(address))
      if (matches.length !== 1) block('手工 RPC 地址没有唯一对应的已登记节点，无法核算远端预算。')
      return matches[0].id
    })
    if (ids.length > 16 || new Set(ids).size !== ids.length) block('RPC 节点过多或重复，请使用手动方案。')
    for (const [i, id] of ids.entries()) {
      const role = `RPC 节点 ${i + 1}`
      const target = manager.cluster.node(id)
      if (id === 'local' || !target.enabled || !target.rpcEndpoint) block(`${role}未启用或缺少 RPC 地址。`)
      const node = await peer(manager, model, id, role, signal)
      if (node.rpcWorker?.status !== 'running') block(`${role}未报告运行中的工作进程，请先单独验证并启动。`)
      workers.push(nodeBudget(node.hardware, role, backend, null, format))
    }
    plan.warnings.push('RPC 分片比例由引擎决定，按各节点单独容纳全部负载预检；不启动或停止工作进程。')
  }
  // Do not reuse the status page's cached GPU free-memory sample on Start.
  const hardware = await manager.hardwareProbe({root:manager.store.dataDir, signal})
  signal?.throwIfAborted()
  return [nodeBudget(hardware, '本机', backend, runtime, format, model), ...workers]
}

// The signature is private and lives only until spawn. A file replaced while a
// port, RPC client or staged pack was being checked invalidates the estimate.
function signature(paths) {
  return paths.map(path => {
    const s = statSync(path, {bigint:true})
    return [s.dev, s.ino, s.size, s.ctimeNs, s.mtimeNs]
  })
}

function assets(manager, model, info) {
  if (!info.available || !positive(info.bytes)) block('主模型不完整或没有可核实的权重大小，请先检查模型文件。')
  if (model.remoteBinding) {
    if (model.draftPath) block('SSH 清单没有草稿权重大小，不能安全估算；请使用手动方案。')
    if (model.engramPath && !isLlamaBackend(model.engineType)) block('无法验证远端 Engram 的放置方式。')
    // Only the Agent's verified CPU-only, unlocked mmap binding is eligible.
    // File-backed pages are reclaimable, unlike a draft or a fixed allocation.
    return { weights: info.bytes, host: model.engramPath ? 4 * GiB : 0, mapped: !!model.engramPath,
      native: model.contextWindow, format: info.format }
  }
  const path = info.firstShardPath ?? (model.artifactPath || model.modelPath || model.sourcePath)
  const metadata = isLlamaBackend(model.engineType) || model.engineType === 'ninfer' || !model.engineType ? inspectResourceMetadata(path) : null
  if (metadata && !metadata.available) block('无法验证模型目录或分片，请先检查本地权重。')
  const config = metadata?.config ?? info.modelConfig?.text_config ?? info.modelConfig
  const paths = new Set([path, ...(info.files ?? []).map(file => file.path)])
  if (info.format === 'hf-directory') paths.add(join(path, 'config.json'))
  if (metadata?.format === 'ninfer') {
    for (const file of metadata.directory.files.slice(1)) {
      const part = join(dirname(path), file.path)
      if (statSync(part).size !== file.payload_bytes + 4096) block('NInfer 分片已变更，请重新检查模型。')
      paths.add(part)
    }
  }
  let weights = Math.max(info.bytes, metadata?.diskBytes ?? 0), host = 0
  if (metadata?.format === 'gguf' && metadata.splitCount > 1) {
    const files = info.files ?? manager.library.entries.find(row => row.path === path)?.files
    if (files?.length !== metadata.splitCount) block('无法确认全部 GGUF 分片，不能只按主文件规划。')
    weights = files.reduce((sum, file) => { paths.add(file.path); return sum + statSync(file.path).size }, 0)
  }
  if (model.engramPath) {
    paths.add(model.engramPath)
    host += statSync(model.engramPath).size
  }
  let draft
  if (model.draftPath && (model.engineType === 'tensorfold' || usesExternalDraft(model.options))) {
    draft = model.engineType === 'tensorfold' ? inspectHfDirectory(model.draftPath) : inspectResourceMetadata(model.draftPath)
    if (!draft.available || draft.splitCount > 1 || !positive(draft.diskBytes ?? draft.bytes)) block('无法核算所选草稿权重，不能自动启动。')
    weights += draft.diskBytes ?? draft.bytes
    paths.add(model.draftPath)
    for (const file of draft.files ?? []) paths.add(file.path)
  }
  const files = [...paths], initial = signature(files)
  const native = config?.max_position_embeddings ?? info.nativeContext ?? model.contextWindow
  const draftLimit = draft?.config?.max_position_embeddings ?? metadata?.components?.[model.options.spec]?.config?.max_position_embeddings
  return { weights, host, config, components:metadata?.components, draft:!!draft, format:info.bindingFormat ?? info.format,
    native: positive(draftLimit) && positive(native) ? Math.min(native, draftLimit) : native,
    verify() { try { return isDeepStrictEqual(initial, signature(files)) } catch { return false } },
  }
}

function tuning(model, runtime, data, primary, plan) {
  const {backend} = plan, llama = isLlamaBackend(backend), ninfer = backend === 'ninfer'
  const flags = new Set(runtime?.flags ?? remoteTuningKeys(backend))
  const supports = key => flags.has(key) || key === 'n-gpu-layers' && flags.has('gpu-layers')
  const contextKey = remoteContextKey(backend), parallelKey = parallelKeys[backend] ?? 'parallel'
  if (!supports(contextKey)) block('当前运行时不支持明确限制上下文，请先验证服务 CLI。')
  if (runtime) {
    const definition = backendFor(backend)
    const required = ['host','port','api-key',definition.modelIdFlag]
    if (definition.modelFlag && !definition.launchSubcommand) required.push(definition.modelFlag)
    if (model.engramPath && llama && (!supports('override-tensor') || !supports('ple') && !supports('shard'))) block('当前运行时无法绑定 Engram。')
    if (data.draft && llama && !supports('spec-draft-model') && !supports('model-draft')) block('当前运行时无法绑定草稿模型。')
    if (required.some(key => !supports(key))) block('运行时未报告受管服务、模型标识或认证参数。')
  }
  if (model.extraArgs?.length || runtime?.extraArgs?.length) block('存在额外命令参数，无法排除覆盖自动预算；请使用手动方案。')
  const original = model.options, keep = {}
  const setByUser = key => original[key] != null && original[key] !== '' && original[key] !== false
  // Custom layouts need a manual plan. Never erase a selector and then
  // validate a different, apparently compatible launch in its place.
  if (['main-gpu','split-mode','tensor-split','devices','stage-layers','spec-draft-device','device-draft'].some(setByUser) ||
      !ninfer && setByUser('device') && original.device !== 'none' ||
      model.deviceBinding != null && (original.device === 'none' || original.backend === 'mlx' ||
        ['n-gpu-layers','gpu-layers','ngl'].some(key => setByUser(key) && Number(original[key]) !== 999))) {
    block('自动方案不能覆盖指定的设备、分片或卸载布局，请使用手动方案。')
  }
  // A fresh plan does not inherit the manual profile's context, offload, cache,
  // sampling or batch knobs. Keep identity, explicit assets and template policy.
  for (const key of ['host','port','alias','model-id','rpc','chat-template','chat-template-file','jinja','no-jinja',
    'reasoning','reasoning-format','reasoning-effort','default-reasoning-effort','thinking','no-thinking','vision','vision-residency',
    'spec-type','spec','draft-tokens','no-mmproj','no-webui']) {
    const value = original[key]
    if (value == null || value === false || value === '' || key === 'spec-type' && value === 'none') continue
    if (!['host','port','alias','model-id','rpc'].includes(key) && !supports(key)) {
      if (['no-webui','jinja','reasoning','reasoning-format','default-reasoning-effort'].includes(key)) continue
      block('所选运行时不支持登记的模型组件或模板参数。')
    }
    keep[key] = value
  }
  if (['mmproj','lora','lora-scaled','control-vector','control-vector-scaled','ngram-table','expert-residency'].some(key => original[key]) ||
      original['override-tensor'] && !(model.engramPath && original['override-tensor'] === ENGRAM_CPU_OVERRIDE) ||
      ['tensor-parallel-size','tp','tp-size'].some(key => original[key] > 1)) block('额外权重或指定分片布局无法可靠估算，请使用手动方案。')
  if (llama && usesExternalDraft(keep) && !data.draft) block('所选推测模式需要明确且可验证的草稿模型。')
  if (ninfer && original.device !== undefined) {
    if (!supports('device') || !Number.isInteger(original.device) || original.device < 0 || original.device >= primary.count) block('无法确认指定的 NInfer 设备。')
    keep.device = original.device
  }
  const values = {}
  const set = (key, value) => { if (supports(key)) values[key] = value }
  let slots = 1
  if (llama) {
    if (data.mapped) {
      set('mmap', true)
      plan.warnings.push('远端未报告 Engram 表大小，仅允许 CPU 文件映射，不锁页；另预留 4 GiB 页缓存，实际驻留量及读盘开销取决于访问模式。')
    }
    if (runtime && supports('parallel') && supports('kv-unified')) slots = 4
    const cores = primary.cpu.availableCores ?? primary.cpu.logicalCores
    if (runtime && positive(cores)) {
      set('threads', Math.max(1, Math.min(12, Math.floor(cores / 2))))
      set('threads-batch', Math.min(20, Math.max(1, cores - 1)))
    }
    if (runtime) {
      set('offline', true)
      set('batch-size', 1024)
      set('ubatch-size', 256)
      set('cache-ram', 0)
    }
  } else if (ninfer) {
    if (supports('kv-capacity') && supports(parallelKey)) slots = 4
    if (runtime) {
      set('device-profile', 'off')
      set('no-prefix-reuse', true)
      set('kv-dtype', 'bf16')
    }
  } else {
    if (backend === 'tensorfold') {
      if (!supports(parallelKey)) block('TensorFold 未报告并发上限参数，无法限制自动分配的槽数。')
      set('backend', primary.tensorBackend)
    }
    if (backend === 'basalt') set('ple-io', 'direct')
    if (backend === 'radiance') set('num-speculative-tokens', 0)
    if (primary.count) {
      const key = fractionKeys[backend]
      if (key && (!supports(key) || !primary.fraction)) block('不能约束此后端的设备内存比例。')
      if (key) set(key, primary.fraction)
    }
    plan.warnings.push('后端自行管理权重展开、工作区和 KV 分配，采用单路短上下文保守估算。')
  }
  if (!supports(parallelKey)) plan.warnings.push('运行时未报告并发参数，使用引擎默认并发，实际槽数需在启动后确认。')
  return {keep, values, supports, contextKey, parallelKey, slots, llama, ninfer}
}

function footprint(data, knobs, options, context, slots) {
  const { llama, ninfer } = knobs
  // The whole file set is the conservative weight floor (also for split GGUF).
  // Feed only the bounded geometry to the existing estimator: re-walking a
  // multi-GB model's tensor directory on every binary-search step is unnecessary.
  const sample = { engineType: llama ? 'llamacpp' : 'ninfer', resourceMetadata:{available:true,config:data.config,components:data.components},
    resourceEstimates:{weightsBytes:data.weights}, options: { ...options, 'n-gpu-layers':999,
      ...(ninfer && {spec:options.spec ?? '', 'kvmem-budget':0, 'kvmem-gen-reserve':0, 'kvmem-host-mib':0,
        'kv-dtype':'bf16', 'kv-capacity':context * slots}) } }
  const row = llama || ninfer ? estimateResources({models:[sample],hardware:{cpuOnly:false}}).models[0] : null
  if (row?.fidelity === 'unknown') block('模型维度超出可安全估算的范围。')
  const incomplete = !row?.context.mainBytesPerToken || row.breakdown.gdnStateBytes === null || data.draft ||
    llama && options['spec-type']?.includes('draft-mtp')
  const tokens = context * (llama ? 1 : slots)
  const kv = Math.max(row?.breakdown.deviceKVBytes ?? 0, incomplete ? tokens * MiB : 0) + (data.draft ? tokens * MiB : 0)
  const scratch = Math.max(GiB, (row?.breakdown.workspaceBytes ?? 0) + (row?.details.otherDeviceBytes ?? 0)) +
    (row?.breakdown.cudaGraphBytes ?? 0) + slots * 128 * MiB + 4 * tokens * (options['ubatch-size'] ?? 512)
  const device = Math.ceil(data.weights * (row ? 1.03 : 1.15)) + kv + scratch + (row?.breakdown.gdnStateBytes ?? 0)
  const host = data.host + (row?.totals.hostBytes ?? 256 * MiB)
  if (![device,host].every(positive)) block('内存估算超出可验证范围。')
  return {device,host,kv,incomplete}
}

function fit(model, data, pools, knobs, plan) {
  const { llama, ninfer, supports, contextKey, parallelKey } = knobs
  const primary = pools[0], rpc = pools.length > 1
  if (primary.constraints) {
    if (llama && !supports('n-gpu-layers')) block('所选运行时不能明确控制 GPU 卸载，已保留绑定并拒绝 CPU 回退。')
    plan.reasons.push('仅核算绑定的本机 CUDA 设备；每张卡独立校验全部负载，不合并显存，不回退 CPU。')
  }
  if (['ninfer','basalt','tensorfold'].includes(plan.backend) && !primary.count) block('没有发现此后端与权重格式所需的加速设备。')
  if (llama && !supports('n-gpu-layers') && (rpc || primary.hasGPU && !supports('device'))) block('运行时没有报告可控制设备放置的参数。')
  const complete = !footprint(data, knobs, knobs.keep, 256, 1).incomplete
  const native = positive(data.native) ? data.native : null
  const ceiling = down(Math.min(native ?? 4096, complete ? 4_194_304 : 4096))
  if (ceiling < 128) block('模型原生上下文低于安全启动下限。')
  const requestedSlots = complete && native ? knobs.slots : 1
  if (!complete || !native) plan.warnings.push('缺少完整的原生上下文或缓存布局，限制为单路、最多 4096 token，并预留额外 KV 空间。')
  const minSlots = Math.max(1, model.laneContexts?.length ?? 0)
  const minContext = Math.max(Math.min(ceiling, 8192), ...(model.laneContexts ?? []))
  if (minSlots > requestedSlots || minContext > ceiling) block('已登记的逐路上下文无法由自动方案安全满足，请使用手动方案。')
  const candidate = (context, slots, gpu) => {
    const values = {...knobs.values, [contextKey]:context}
    if (supports(parallelKey)) values[parallelKey] = slots
    if (llama) {
      if (slots > 1) values['kv-unified'] = true
      if (supports('n-gpu-layers')) values['n-gpu-layers'] = gpu ? 999 : 0
      if (!gpu && supports('device')) values.device = 'none'
    }
    if (ninfer) {
      if (supports('kv-capacity')) values['kv-capacity'] = String(context * slots)
      if (supports('prefill-chunk')) values['prefill-chunk'] = Math.min(256, Math.floor(context / 128) * 128)
    }
    const bytes = footprint(data, knobs, {...knobs.keep, ...values}, context, slots)
    if (!pools.every(pool => pool.fits(bytes, gpu))) return null
    return {context, slots, values, bytes, gpu}
  }
  function search(gpu) {
    // Preserve the native ceiling by reducing concurrency first. Only then
    // search the largest aligned context that the final slot count supports.
    for (let slots = requestedSlots; slots >= minSlots; slots--) {
      const result = candidate(ceiling, slots, gpu)
      if (result) return result
    }
    let best = null, low = Math.ceil(minContext / 256), high = Math.floor(ceiling / 256) - 1
    while (low <= high) {
      const mid = Math.floor((low + high) / 2), attempt = candidate(mid * 256, minSlots, gpu)
      if (attempt) { best = attempt; low = mid + 1 } else high = mid - 1
    }
    return best
  }
  for (const node of pools) {
    const device = node.count ? `，${node.count} 个设备分别核算，最小可用预算 ${node.device === null ? '未知' : gib(node.device)}` : ''
    plan.reasons.push(`${node.role}：扣除安全余量后可用内存 ${gib(node.host)}${device}${node.unified ? '（共享内存不叠加）' : ''}。`)
  }
  const gpu = rpc || !!primary.count && (!llama || supports('n-gpu-layers'))
  const choice = search(gpu) ?? (gpu && llama && !rpc && !primary.constraints ? search(false) : null)
  if (!choice) block('权重、KV、运行缓冲及安全余量无法在各节点独立预算内放下，请释放资源或使用手动方案。')
  if (!choice.gpu && llama) plan.warnings.push('未确认可安全全层卸载，采用 CPU 方案；速度可能较慢。')
  if (choice.slots < requestedSlots) plan.reasons.push(`为保留上下文，先将并发从 ${requestedSlots} 路降至 ${choice.slots} 路。`)
  if (native && choice.context < native) plan.reasons.push(`在原生上限 ${native} token 内缩短上下文，按当前设备预算重新核算。`)
  if (choice.values['kv-unified']) plan.reasons.push('多路共用统一 KV 池，总容量不等于每路都能同时占满。')
  plan.reasons.push(`权重及伴随文件预算 ${gib(data.weights + data.host)}，KV 估算 ${gib(choice.bytes.kv)}，含运行缓冲合计约 ${gib(choice.bytes.device + choice.bytes.host)}。`)
  // Project only the winning estimate. A worker plan has no trustworthy split;
  // never turn the sum of separate device budgets into a capacity gauge.
  if (!rpc) {
    const {host, device, kv} = choice.bytes
    const weightsBytes = data.weights + data.host
    const stats = {weightsBytes,cacheBytes:kv,scratchBytes:host+device-weightsBytes-kv}
    const offload = choice.gpu && primary.count > 0
    if (offload && primary.discrete) {
      plan.budget = {...stats,requiredBytes:null,availableBytes:null,pools:[
        {kind:'host',requiredBytes:host,availableBytes:primary.host},
        ...(primary.constraints ?? [{availableBytes:primary.device}]).map(limit => ({kind:'device',requiredBytes:device,...limit})),
      ]}
    } else if (!offload || primary.unified) {
      const requiredBytes = host + device, availableBytes = primary.host
      plan.budget = {...stats,requiredBytes,availableBytes,pools:[
        {kind:primary.unified?'unified':'host',requiredBytes,availableBytes},
      ]}
    }
  }
  plan.values = choice.values
}

/** The manager returns only .plan; launch material never crosses the public boundary. */
export async function prepareAutoLaunch(manager, model, {signal} = {}) {
  const {id, remoteBinding} = model
  const plan = {id, mode:'auto', supported:true, backend:model.engineType ?? 'ninfer', values:{}, reasons:[], warnings:[]}
  let failure = '请检查模型、运行时和节点的登记状态。'
  try {
    signal?.throwIfAborted()
    // Previewing a local file is read-only. Execution still checks the live
    // permission in checkPresetStart; never probe a disabled remote binding.
    if (model.enabled === false && (remoteBinding || connectionModel(model) || model.deploymentId ||
        (model.nodeId ?? 'local') !== 'local' || model.rpcNodeIds?.length || model.options?.rpc)) block('请先启用模型。')
    if (model.deploymentId) block('此模型由部署控制器管理，请在部署卡片上启动。')
    if (model.deviceBinding != null && (remoteBinding || connectionModel(model) || (model.nodeId ?? 'local') !== 'local' ||
        !backendFor(plan.backend).supportedHardware.includes('cuda'))) block('本机 CUDA 设备绑定不能用于此模型或节点。')
    if (connectionModel(model)) {
      if (apiNodeModel(model)) manager.cluster.routeFor(model)
      plan.reasons.push('仅用当前登记的连接和凭据验证服务是否提供该模型，不启动、重启或停止服务。',
        '上下文、并发、权重放置、KV 缓存和显存分配均由服务端管理。')
      return {plan}
    }
    if (!remoteBinding && !manager.supportsLaunchScript(model)) block('此节点未登记受管模型和运行时，请先扫描登记。')
    const info = manager.artifact(model)
    const data = assets(manager, model, info)
    failure = '所选运行时不可用或已更改，请先验证运行时。'
    const runtime = remoteBinding ? null : await manager.prepareRuntime(model, {verify:true})
    signal?.throwIfAborted()
    failure = '无法核实节点、内存或设备状态，请重新探测。'
    const pools = await nodes(manager, model, runtime, data.format, plan, signal)
    const knobs = tuning(model, runtime, data, pools[0], plan)
    fit(model, data, pools, knobs, plan)
    const patch = {options:{...knobs.keep, ...plan.values}}
    if (model.deviceBinding != null) patch.deviceBinding = structuredClone(model.deviceBinding)
    failure = '自动方案未通过模型、端口、配套文件或运行时参数检查。'
    if (remoteBinding) {
      failure = 'SSH Agent 未能验证所选模型、运行时或自动参数，请检查节点 CLI 支持。'
      let launch
      try { launch = await manager.remoteLaunch(id, patch, {signal}) }
      catch (error) {
        signal?.throwIfAborted()
        if (!data.mapped || error.code !== 'REMOTE_OPTION_UNSUPPORTED') throw error
        delete plan.values.mmap
        plan.values['load-mode'] = 'mmap'
        patch.options = {...knobs.keep, ...plan.values}
        launch = await manager.remoteLaunch(id, patch, {signal})
      }
      signal?.throwIfAborted()
      if (!isDeepStrictEqual(launch.patch.options, patch.options)) block('SSH Agent 返回了不同的调优参数，已拒绝启动。')
      if (data.mapped) {
        const words = tokenizeLaunchScript(launch.script)
        const hasPair = (key, value) => words.includes(key) && words[words.indexOf(key) + 1] === value
        if (!(hasPair('--ple', model.engramPath) || hasPair('--shard', model.engramPath)) ||
            !hasPair('--override-tensor', ENGRAM_CPU_OVERRIDE) || words.includes('--mlock') || words.includes('--no-mmap') ||
            !(words.includes('--mmap') || hasPair('--load-mode', 'mmap'))) block('远端未验证 Engram 的 CPU 文件映射，已拒绝启动。')
      }
      return {plan, patch, script:launch.script}
    }
    const target = manager.launchTarget(id, patch)
    if (model.deviceBinding != null && !isDeepStrictEqual(target.deviceBinding, model.deviceBinding)) block('自动方案未能保留设备绑定，已拒绝启动。')
    manager.validateLaunchAssets(target)
    const command = manager.command(target, {preview:true, runtime, automatic:true})
    if (model.deviceBinding != null && command?.env?.CUDA_VISIBLE_DEVICES !== model.deviceBinding.uuids.join(',')) {
      block('自动方案未能保留设备绑定，已拒绝启动。')
    }
    if (!data.verify()) block('模型文件已变化，请重新规划。')
    return {plan, patch, verifyAssets:data.verify}
  } catch (error) {
    signal?.throwIfAborted()
    return {plan:{...plan, blocked:error instanceof Blocked ? error.message : failure}}
  }
}
