import { backendFor, ENGRAM_CPU_OVERRIDE, isLlamaBackend, servedModelId } from './backends.js'
import { bindRPCPlan } from './rpc-plan.js'
import { validateModel } from './config.js'
import { usesExternalDraft } from './auto-launch.js'
import { launchError } from './launch-script.js'
import { executable } from './status-catalog.js'
import { isGpuUuid, validateDeviceBinding } from './device-binding.js'

const fields = new Set(['action', 'id', 'expectedRevision', 'name', 'port', 'enabled', 'engineRuntimeId',
  'deviceBinding', 'rpcNodeIds', 'tensorSplit', 'enableOffload', 'options'])
const inherited = ['sourcePath', 'modelPath', 'artifactPath', 'draftPath', 'engramPath', 'libraryEntryId',
  'reasoningMode', 'reasoningEfforts', 'defaultReasoningEffort', 'contextWindow', 'laneContexts', 'inputModalities', 'options', 'env']
const object = value => value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype
const identifier = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_.-]{0,159}$/.test(value)
const privateName = /[\x00-\x1f\x7f/\\]|\bbearer\s|(?:api[-_]?key|password|secret|token)\s*[:=]|(?:^|\s)--[a-z]/i
const privateEnv = /(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE|AUTH|(?:^|_)KEY(?:_|$)|APIKEY)/i
const visibility = /^(?:CUDA|GGML_CUDA|NVIDIA|HIP|ROCR|GGML_VK)_VISIBLE_DEVICES$/i
const invalid = () => launchError('请检查实例名称、端口、节点、设备和配置版本。', 'INVALID_MODEL_COPY')
const conflict = (message, code = 'MODEL_COPY_CONFLICT') => launchError(message, code, 409)

// Only bounded numbers and closed enums may enter through the copy form or
// leave through its summary. Never echo arbitrary strings from model.options.
const controls = new Set(['ctx-size', 'parallel', 'n-predict', 'temp', 'top-p', 'top-k', 'cache-type-k', 'cache-type-v',
  'flash-attn', 'batch-size', 'ubatch-size', 'threads', 'split-mode', 'n-gpu-layers', 'max-context', 'max-concurrency',
  'prefill-chunk', 'default-max-tokens', 'kv-dtype', 'temperature', 'context', 'context-length', 'max-running-requests',
  'mem-fraction-static', 'max-model-len', 'max-num-seqs', 'max-running', 'gpu-memory-utilization'])
const fractions = new Set(['temp', 'temperature', 'top-p', 'mem-fraction-static', 'gpu-memory-utilization'])
function validControl(backend, key, value) {
  if (!controls.has(key) || key === 'temperature' && isLlamaBackend(backend.id)) return false
  const row = backend.parameters.find(row => row.key === key)
  if (!row || typeof value !== row.type) return false
  if (key === 'split-mode') return ['none', 'layer', 'row'].includes(value)
  if (row.type === 'string') return row.choices?.includes(value) === true
  const min = row.min ?? (key === 'n-predict' ? -1 : key === 'default-max-tokens' ? 1 : 0)
  const max = row.max ?? (key === 'n-gpu-layers' ? 999 : key === 'top-k' ? 65536 : 10485760)
  return (fractions.has(key) ? Number.isFinite(value) : Number.isSafeInteger(value)) && value >= min && value <= max
}

const cpuOnly = options => options.device === 'none' || options['gpu-layers'] === 0 || options['n-gpu-layers'] === 0

function binding(value) {
  if (value === null) return null
  if (!object(value) || Object.keys(value).length !== 2 || value.type !== 'cuda' || !Array.isArray(value.uuids) ||
      !value.uuids.length || value.uuids.length > 256 || value.uuids.some(id => !isGpuUuid(id)) ||
      new Set(value.uuids.map(id => id.toLowerCase())).size !== value.uuids.length) throw invalid()
  return { type: 'cuda', uuids: [...value.uuids] }
}

function copyId(manager, source) {
  const { models, archivedModels, settings, revision } = manager.config
  const reserved = new Set([...manager.runtime.keys(), ...(settings.pinnedModelIds ?? [])])
  for (const row of [...models, ...(archivedModels ?? [])]) {
    reserved.add(row.id)
    reserved.add(servedModelId(row))
  }
  // The revision distinguishes even a deleted and re-created copy of the same
  // weights, whose old launch preferences would otherwise match by id + path.
  const base = `${source.id.slice(0, 80)}-copy-${revision}`
  let id = base, suffix = 1
  while (reserved.has(id)) id = `${base}-${suffix++}`
  return id
}

function checkSource(manager, source) {
  if (!manager.supportsLaunchScript(source) || source.remoteBinding || source.deploymentId || source.remoteModelId ||
      source.baseUrl || source.nodeIds && (!Array.isArray(source.nodeIds) || source.nodeIds.some(id => id !== 'local')) || source.options.rpc) {
    throw conflict('仅可复制使用本机权重的托管模型；跨机方案须使用已登记的 RPC 节点。', 'MODEL_COPY_NOT_MANAGED')
  }
  if (manager.conversions.has(source.id)) throw conflict('请等权重转换完成后再复制。', 'MODEL_BUSY')
  const backend = backendFor(source.engineType)
  const known = new Set(['host', ...Object.keys(backend.defaults), ...backend.parameters.map(row => row.key)])
  // Do not clone an identity, an opaque argv extension, external tools, secondary
  // unvalidated weights, or a shared writable log/cache destination.
  const unsafe = new Set([backend.modelIdFlag, 'alias', 'model-id', 'port', 'api-key', 'api-key-file', 'ssl-key-file',
    'ssl-cert-file', 'tools', 'tools-runtime', 'mcp-servers-config', 'ui-mcp-proxy', 'webui-mcp-proxy', 'ui-config',
    'webui-config', 'lora', 'lora-scaled', 'control-vector', 'control-vector-scaled', 'mmproj', 'path', 'list-devices',
    'request-log-jsonl', 'ngram-table'])
  if (source.apiKey || source.alias || source.extraArgs.length || Object.keys(source.env).some(key => privateEnv.test(key)) ||
      Object.entries(source.options).some(([key, value]) => value != null && value !== false && value !== '' &&
        (!known.has(key) || unsafe.has(key) || /-(?:path|file|dir|url|token)$/.test(key) ||
          typeof value === 'string' && /^--?[a-z]/i.test(value)))) {
    throw conflict('原配置含自定义标识、凭据、附加参数或非独立资源，请先在模型详情中核对。', 'MODEL_COPY_UNSAFE')
  }
}

// Snapshot an allowlisted configuration, never a live model or a preset patch.
export function instanceDraft(manager, input) {
  if (!object(input) || Object.keys(input).some(key => !fields.has(key)) || !['copy', 'preview-copy'].includes(input.action) ||
      !identifier(input.id) || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1 ||
      typeof input.name !== 'string' || !input.name.trim() || input.name.length > 120 || privateName.test(input.name) ||
      'port' in input && (!Number.isInteger(input.port) || input.port < 1024 || input.port > 65535) ||
      'enabled' in input && typeof input.enabled !== 'boolean' || 'enableOffload' in input && typeof input.enableOffload !== 'boolean' ||
      'engineRuntimeId' in input && !identifier(input.engineRuntimeId) || 'tensorSplit' in input && typeof input.tensorSplit !== 'string') throw invalid()
  const config = manager.config
  if (config.revision !== input.expectedRevision) throw conflict('模型配置已变化，请刷新后重新确认。', 'MODEL_CONFIG_CHANGED')
  const source = config.models.find(row => row.id === input.id)
  if (!source) throw launchError('本机模型不存在或已移除。', 'UNKNOWN_MODEL', 404)
  checkSource(manager, source)
  const name = input.name.trim()
  const secrets = [manager.store.token, ...config.models.flatMap(row => [row.apiKey, row.options['api-key']]),
    ...(config.nodes ?? []).map(node => node.apiKey)]
  if (secrets.some(key => key && (key === name || key.length >= 6 && name.includes(key)))) throw invalid()
  const ids = 'rpcNodeIds' in input ? input.rpcNodeIds : source.rpcNodeIds ?? []
  if (!Array.isArray(ids) || ids.length > 16 || ids.some(id => !identifier(id) || id === 'local') || new Set(ids).size !== ids.length) throw invalid()
  if (ids.length && source.engineType !== 'llamacpp') throw conflict('跨机 RPC 只支持本机 llama.cpp 协调器。')
  const engineRuntimeId = input.engineRuntimeId ?? source.engineRuntimeId ?? ''
  const model = {
    ...structuredClone(Object.fromEntries(inherited.filter(key => Object.hasOwn(source, key)).map(key => [key, source[key]]))),
    id: copyId(manager, source), name, port: input.port, enabled: input.enabled ?? source.enabled ?? true,
    engineType: source.engineType ?? 'ninfer', engineRuntimeId, enginePath: engineRuntimeId ? '' : source.enginePath ?? '',
    nodeId: 'local', connectMode: 'managed', rpcNodeIds: [...ids], extraArgs: [],
    deviceBinding: binding('deviceBinding' in input ? input.deviceBinding : source.deviceBinding ?? null),
  }
  for (const key of ['alias', 'model-id', 'api-key', 'port', 'rpc']) delete model.options[key]
  const overrides = 'options' in input ? input.options : {}
  const backend = backendFor(model.engineType)
  if (!object(overrides) || Object.entries(overrides).some(([key, value]) => !validControl(backend, key, value)) ||
      input.enableOffload && overrides['n-gpu-layers'] === 0) {
    throw launchError('实例调优项无效，或超出所选后端的范围。', 'INVALID_COPY_OPTIONS')
  }
  if ((ids.length || model.deviceBinding) && isLlamaBackend(model.engineType) && cpuOnly(model.options) && !input.enableOffload) {
    throw conflict('原配置仅用 CPU，请明确启用 GPU 卸载后重新预览。', 'MODEL_COPY_OFFLOAD_REQUIRED')
  }
  if ('n-gpu-layers' in overrides) delete model.options['gpu-layers']
  if ('temp' in overrides) delete model.options.temperature
  Object.assign(model.options, overrides)
  if (input.tensorSplit !== undefined) {
    if (input.tensorSplit === '') delete model.options['tensor-split']
    else model.options['tensor-split'] = input.tensorSplit
  }
  return { model, preview: input.action === 'preview-copy', enableOffload: input.enableOffload === true, overrides: Object.keys(overrides) }
}

function checkWorkers(manager, model, runtime, warnings) {
  const rpc = manager.cluster?.rpc
  const inspected = rpc?.verified === true && rpc.serverPath === runtime.path
  const declared = runtime.status === 'ready' && runtime.capabilities?.rpc === true && runtime.flags.includes('rpc')
  if (!manager.cluster || !(inspected ? rpc.clientSupported === true : declared)) {
    throw conflict('请选择已登记且支持 RPC 的 llama.cpp 运行时，或先验证对应的客户端。', 'RPC_CLIENT_UNAVAILABLE')
  }
  if (!inspected) warnings.push('运行时已声明 RPC 参数；启动时还会实测该客户端是否编译了 RPC 支持。')
  model.rpcPlan = bindRPCPlan(manager.cluster, model, [], warnings)
}

function placement(model, runtime, enableOffload, warnings) {
  const options = model.options, workers = model.rpcNodeIds.length, local = model.deviceBinding?.uuids.length
  const split = options['tensor-split']
  if (enableOffload && (!(workers || local) || !isLlamaBackend(model.engineType))) throw invalid()
  if (!isLlamaBackend(model.engineType)) {
    if (split) throw invalid()
    return
  }
  if (enableOffload) {
    if (!runtime.flags.some(flag => ['gpu-layers', 'n-gpu-layers'].includes(flag))) {
      throw conflict('运行时未报告 GPU 卸载层数参数。', 'RUNTIME_OPTIONS_UNSUPPORTED')
    }
    if (options.device === 'none') delete options.device
    if (!(options['n-gpu-layers'] ?? options['gpu-layers'])) {
      delete options['gpu-layers']
      options['n-gpu-layers'] = 999
      warnings.push('已为新实例启用 GPU 卸载（999 层）；请核对各设备显存。')
    }
  }
  if (options['gpu-layers'] != null && options['n-gpu-layers'] != null) {
    throw conflict('请先清除重复的 GPU 卸载层数设置。', 'INVALID_MODEL_PLACEMENT')
  }
  if ((workers || local || split) && cpuOnly(options)) {
    throw conflict('原配置仅用 CPU，请明确启用 GPU 卸载后重新预览。', 'MODEL_COPY_OFFLOAD_REQUIRED')
  }
  if ((workers || split) && (options['split-mode'] && !['layer', 'row'].includes(options['split-mode']) ||
      workers && options.device || options['override-tensor'] && !(model.engramPath && options['override-tensor'] === ENGRAM_CPU_OVERRIDE))) {
    throw conflict('原配置限制了分片方式或设备，请先在详情中调整。', 'INVALID_MODEL_PLACEMENT')
  }
  if (!split) return
  if (!runtime.flags.includes('tensor-split')) throw conflict('运行时未报告分片比例参数。', 'RUNTIME_OPTIONS_UNSUPPORTED')
  if (typeof split !== 'string' || split.length > 1024 || /[^0-9., ]/.test(split)) throw invalid()
  const ratios = split.split(',').map(part => part.trim())
  if (ratios.length < 2 || ratios.length > 256 || ratios.some(part => !/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(part) ||
      Math.fround(Number(part)) <= 0) || !Number.isFinite(Math.fround(ratios.reduce((sum, part) => sum + Number(part), 0))) ||
      (workers || local) && ratios.length !== workers + (local ?? 1)) {
    throw launchError('分片比例应按引擎设备顺序逐个填写正数，以逗号分隔；每个 RPC 节点计一个设备。', 'INVALID_TENSOR_SPLIT')
  }
  if (!local) warnings.push('未绑定本机设备，请核对引擎实际设备顺序和数量；RPC 自定义比例按一张本机卡计算。')
  options['tensor-split'] = ratios.join(',')
}

// No prepareRuntime, inspectRPC, worker probe or launch. Read only registered
// capabilities and local file signatures. Never propagate diagnostics containing
// filesystem paths, private environments, arguments or registry error.details.
export function preflightInstance(manager, { model, preview, enableOffload, overrides }) {
  const warnings = []
  let runtime
  // Resolve capabilities before normalizing the CPU → GPU opt-in and ratios.
  // The final device constraints are checked below and again at actual start.
  try { runtime = manager.resolvedRuntimeFor({ ...model, deviceBinding:null }) }
  catch { throw conflict('所选运行时不存在或与模型后端不匹配。', 'RUNTIME_NOT_READY') }
  if (runtime.backendId !== model.engineType || !executable(runtime.path) || runtime.status !== 'ready' &&
      (model.engineRuntimeId || !['ninfer', 'llamacpp'].includes(model.engineType) || model.engramPath ||
        manager.config.runtimes.some(row => row.path === runtime.path))) {
    throw conflict('运行时未就绪、已变更或与模型后端不匹配。', 'RUNTIME_NOT_READY')
  }
  const env = runtime.status === 'ready' ? Object.keys(runtime.env ?? {}) : []
  if (runtime.extraArgs?.length || env.some(key => privateEnv.test(key)) ||
      (model.deviceBinding || model.rpcNodeIds.length) && [...env, ...Object.keys(model.env)].some(key => visibility.test(key))) {
    throw conflict('运行时含有凭据、额外参数或冲突的设备可见性设置。', 'MODEL_COPY_UNSAFE')
  }
  if (overrides.some(key => !runtime.flags.includes(key) && !(key === 'n-gpu-layers' && runtime.flags.includes('gpu-layers')))) {
    throw conflict('运行时未报告所选调优参数，请先验证该运行时。', 'RUNTIME_OPTIONS_UNSUPPORTED')
  }
  if (model.rpcNodeIds.length) checkWorkers(manager, model, runtime, warnings)
  placement(model, runtime, enableOffload, warnings)
  validateDeviceBinding(model,runtime)
  try {
    validateModel(model)
    manager.deployments?.catalog?.assertRegistration(model)
  } catch { throw conflict('请核对模型配置、设备绑定和实例标识。', 'INVALID_MODEL_PLACEMENT') }
  try {
    if (isLlamaBackend(model.engineType) && usesExternalDraft(model.options) && !model.draftPath) throw invalid()
    manager.validateLaunchAssets(model, { fresh: true })
  } catch { throw conflict('本机权重、草稿或所需组件缺失、不完整或与后端不匹配。', 'MODEL_NOT_READY') }
  try { manager.command(model, { runtime, preview: true, automatic: true, scriptOnly: true }) }
  catch { throw conflict('所选运行时不支持此模型的启动参数或设备配置。', 'RUNTIME_OPTIONS_UNSUPPORTED') }
  const { id, name, port, enabled, engineType, engineRuntimeId, rpcNodeIds, deviceBinding, options } = model
  const gpuLayers = options['n-gpu-layers'] ?? options['gpu-layers'] ?? null
  const backend = backendFor(engineType)
  return { ok: true, preview, id, name, port, enabled, engineType, engineRuntimeId, rpcNodeIds: [...rpcNodeIds],
    deviceBinding: structuredClone(deviceBinding), tensorSplit: options['tensor-split'] ?? '',
    options: Object.fromEntries(Object.entries(options).filter(([key, value]) => validControl(backend, key, value))),
    gpuLayers, offloadEnabled: gpuLayers !== null && gpuLayers !== 0 && options.device !== 'none', warnings }
}
