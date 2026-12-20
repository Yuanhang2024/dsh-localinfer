import { realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { usesExternalDraft } from './auto-launch.js'
import { backendFor, servedModelId } from './backends.js'
import { preflightInstance } from './instance-copy.js'
import { backendCandidatesFor, ggufShardPaths, inspectNumberedGguf } from './library.js'
import { initialGgufOptions, requireFreePort } from './manager.js'
import { recipeOptionKeys, validateRecipe, validateRecipeOptions } from './recipe-schema.js'
import { createWeightVerifier } from './weight-verifier.js'

const matchKeys = new Set(['repo', 'revision', 'filename', 'sha256', 'architecture'])

// Discovery only. A format match never confers permission to use a location,
// executable, RPC worker, GPU, or stored configuration.
export function matchesRecipe(weight, recipe) {
  if (!weight || !['gguf', 'basalt'].includes(recipe?.format) || weight.format !== recipe.format) return false
  const { match } = recipe
  if (match === undefined) return true
  // The cache layout is not proof of upstream provenance. It can suggest a
  // digest-pinned recipe only. inspectWeights + verifyDigest must then match
  // the bytes on the opened descriptor before issuing a preview handle.
  const hint = match?.sha256 && weight.hubCache
  const evidence = hint && !weight.repo && !weight.revision && !weight.sha256
    ? { ...weight, repo:hint.repo, revision:hint.revision, sha256:hint.sha256 } : weight
  return Boolean(match && typeof match === 'object' && !Array.isArray(match) &&
    Object.entries(match).every(([key, value]) => matchKeys.has(key) && typeof value === 'string' &&
      value.length > 0 && Object.hasOwn(evidence, key) && evidence[key] === value))
}

class PlanError extends Error {
  constructor(code, message, status = 409) {
    super(message)
    this.code = code
    this.status = status
  }
}

const invalid = () => new PlanError('INVALID_RECIPE_SELECTION', '请选择一个本机权重、同后端运行时和有效预设。 / Select one local weight, matching runtime and preset.', 400)
const mismatch = () => new PlanError('RECIPE_WEIGHT_MISMATCH', '权重与配方或本机位置不符，请刷新后重新选择。 / Weight, recipe or local location mismatch. Refresh and select again.')
const stale = () => new PlanError('RECIPE_PLAN_STALE', '方案已过期或配置、运行时、权重已变化，请重新预览。 / Plan expired or inputs changed. Preview again.')
const runtimeError = () => new PlanError('RUNTIME_NOT_READY', '请先验证同后端的本机运行时。 / Verify a local runtime for the same backend first.')
const unavailable = () => new PlanError('MODEL_NOT_READY', '需要完整、可读取的本机主模型及配套文件。 / Complete, readable local model files are required.')

// Manager exceptions may contain a path, command or private runtime details.
function publicError(error, signal) {
  signal?.throwIfAborted()
  if (error instanceof PlanError || error?.code === 'INVALID_RECIPE') return error
  switch (error?.code) {
    case 'MODEL_CONFIG_CHANGED': case 'MANAGER_RELOADING': case 'RECIPE_STALE': return stale()
    case 'RUNTIME_NOT_READY': case 'UNKNOWN_RUNTIME': return runtimeError()
    case 'MODEL_NOT_READY': return unavailable()
    case 'PORT_BUSY': case 'LAUNCH_PORT_IN_USE': case 'MODEL_PORT_UNAVAILABLE':
      return new PlanError('MODEL_PORT_UNAVAILABLE', '端口不可用，请重新预览。 / Port unavailable. Preview again.')
    case 'RUNTIME_OPTIONS_UNSUPPORTED': case 'INVALID_COPY_OPTIONS':
      return new PlanError('RUNTIME_OPTIONS_UNSUPPORTED', '运行时不支持这些参数，请更换预设或先验证引擎。 / Unsupported options. Change preset or verify the runtime.')
    case 'MODEL_COPY_UNSAFE': case 'MODEL_COPY_NOT_MANAGED':
      return new PlanError('MODEL_COPY_UNSAFE', '此实例含非独立资源或私有参数，请选择本机权重。 / Select local weights without shared resources or private arguments.')
    default:
      return new PlanError('RECIPE_PLAN_FAILED', '无法创建独立实例，请检查本机配置、设备和存储。 / Cannot create an independent instance. Check local settings, devices and storage.')
  }
}

const primaryPath = model => model.artifactPath || model.modelPath || model.sourcePath
const layers = options => options['n-gpu-layers'] ?? options['gpu-layers']
const cpuOnly = options => options.device === 'none' || options['gpu-layers'] === 0 || options['n-gpu-layers'] === 0
const localOnly = options => options.host === undefined || options.host === '127.0.0.1' || options.host === '::1'

function select(manager, { modelId, entry, downloadEntry, runtimeId, weight }, recipe) {
  if ([modelId, entry, downloadEntry].filter(value => value != null).length !== 1) throw invalid()
  const { backendId, format } = recipe
  let model, scanned, path
  if (modelId != null) {
    model = manager.config.models.find(row => row.id === modelId)
    if (!model || runtimeId != null || model.engineType !== backendId || !manager.supportsLaunchScript(model) ||
        model.remoteBinding || model.deploymentId || model.remoteModelId || model.baseUrl || model.rpcNodeIds?.length ||
        model.options.rpc || model.nodeIds?.some(id => id !== 'local')) throw invalid()
    // manager.localHost rewrites wildcard addresses for the *probe*, not
    // for the server. Never import a wildcard listen address into a quick plan.
    if (!localOnly(model.options)) throw new PlanError('RECIPE_NONLOCAL_HOST', '快速部署仅允许本机回环地址。 / Quick deployment requires a loopback address.')
    path = primaryPath(model)
  } else {
    if (!runtimeId || !manager.config.runtimes.some(row => row.id === runtimeId && row.backendId === backendId)) throw runtimeError()
    if (entry != null) {
      // Never read a path from the request's entry, even if its ID is known.
      scanned = manager.library.entries.find(row => row.id === entry.id)
      if (!entry.id || !scanned) throw mismatch()
      path = scanned.path
    } else {
      // Host-only: resolved by the studio from a completed job's importPaths.
      if (!weight) throw mismatch()
      path = downloadEntry.path
    }
  }
  if (weight) {
    if (!matchesRecipe(weight, recipe) || weight.complete === false) throw mismatch()
    const location = weight.locations.find(row => row.nodeId === 'local' && (model ?
      row.modelIds.includes(model.id) && weight.modelIds.includes(model.id) :
      scanned ? row.entryId === scanned.id : row.downloadId && row.path === path && row.complete === true))
    if (!location?.path || location.complete === false) throw mismatch()
    if (model && location.entryId) {
      scanned = manager.library.entries.find(row => row.id === location.entryId)
      if (!scanned) throw mismatch()
    }
    if (location.path !== (scanned?.path ?? path) || location.path !== path && !scanned?.aliases?.includes(path)) throw mismatch()
  } else if (recipe.match?.repo || recipe.match?.sha256) throw mismatch()
  if (scanned && ((scanned.nodeId ?? 'local') !== 'local' || !scanned.available || scanned.kind !== 'main' || scanned.format !== format ||
      scanned.shards?.complete === false || !scanned.compatibleBackends?.includes(backendId))) throw mismatch()
  if (recipe.match?.filename && basename(path) !== recipe.match.filename) throw mismatch()
  return { model, scanned, path, runtimeId: model?.engineRuntimeId ?? runtimeId }
}

function fileStamp(path) {
  try {
    if (!isAbsolute(path) || /^[\\/]{2}|[\x00-\x1f\x7f]/.test(path)) throw unavailable()
    const real = realpathSync(path), stat = statSync(real, { bigint: true })
    if (!stat.isFile() || stat.size <= 0n || stat.size > BigInt(Number.MAX_SAFE_INTEGER)) throw unavailable()
    return { path, real, identity: `${stat.dev}:${stat.ino}`, size: stat.size, mtime: stat.mtimeNs, ctime: stat.ctimeNs }
  } catch { throw unavailable() }
}

function inspectWeights({ path, scanned, model }, recipe, weight) {
  const main = fileStamp(path)
  const paths = recipe.format === 'gguf' ? ggufShardPaths(path) ?? [path] : [path]
  if (!paths.includes(path) || paths.length > 1024) throw unavailable()
  const files = paths.map(file => file === path ? main : fileStamp(file))
  if (files.length === 1 && weight?.bytes != null && weight.bytes !== Number(main.size)) throw stale()
  const digest = recipe.match?.sha256 ?? (recipe.match?.repo ? weight.sha256 : undefined)
  if (digest && files.length !== 1) throw mismatch()
  if (scanned) {
    const byPath = new Map(scanned.files.map(file => [file.path, file]))
    if (byPath.size !== files.length || files.some(file => {
      const known = byPath.get(file === main ? scanned.path : file.path)
      return !known || known.bytes !== Number(file.size) || known.realPath !== file.real ||
        known.identity && /^\d+:\d+$/.test(known.identity) && known.identity !== file.identity
    })) throw stale()
    // A model may have been bound through a scanned alias. Pin the registry
    // location as well: replacing its symlink must invalidate both paths.
    if (scanned.path !== path) {
      const alias = fileStamp(scanned.path)
      if (alias.real !== main.real || alias.identity !== main.identity) throw stale()
      files.push(alias)
    }
  } else if (files.some(file => file.real !== file.path)) {
    throw new PlanError('RECIPE_LOCATION_UNVERIFIED', '请重新扫描符号链接及其真实权重。 / Rescan the symlink and its target before quick deployment.')
  }
  // Check current metadata rather than trusting a cached filename, download
  // receipt or old scan. The normal manager preflight also validates sidecars.
  let nativeContext
  if (recipe.format === 'gguf') {
    const info = inspectNumberedGguf(paths)
    if (!info.available || info.kind !== 'main' || info.path !== path ||
        !backendCandidatesFor(info).compatibleBackends.includes(recipe.backendId)) throw unavailable()
    if (recipe.match?.architecture && info.architecture !== recipe.match.architecture) throw mismatch()
    nativeContext = info.nativeContext
  } else if (recipe.match?.architecture) throw mismatch() // Basalt v2 exposes sections, not architecture.
  if (model?.engramPath) files.push(fileStamp(model.engramPath))
  if (model?.draftPath && usesExternalDraft(model.options)) files.push(fileStamp(model.draftPath))
  return { files, nativeContext, digest }
}

async function verifyDigest(file, expected, signal, verifier = createWeightVerifier({timeoutMs: 45_000})) {
  try {
    await verifier.verify(file, expected, signal)
  } catch (error) {
    signal?.throwIfAborted()
    if (error?.code === 'stale') throw stale()
    if (error?.code === 'mismatch') throw mismatch()
    throw new PlanError('RECIPE_CHECKSUM_UNAVAILABLE', '无法在时限内校验权重，请重试。 / Could not verify the weight within the time limit. Retry.')
  }
  signal?.throwIfAborted()
}

function currentRuntime(manager, model) {
  let runtime
  try { runtime = manager.resolvedRuntimeFor(model) } catch { throw runtimeError() }
  if (runtime.status !== 'ready' || runtime.backendId !== model.engineType ||
      model.engineRuntimeId && runtime.id !== model.engineRuntimeId) throw runtimeError()
  if ([model.env, runtime.env].some(env => Object.keys(env ?? {}).some(key => /^(?:LLAMA_ARG_|GGML_RPC|LLAMA_RPC|RPC_|LD_PRELOAD$|DYLD_INSERT_LIBRARIES$)/i.test(key)))) throw invalid()
  return runtime
}

function reservedPorts(manager) {
  const { settings, models, archivedModels } = manager.config
  const ports = new Set([settings.routerPort, ...(archivedModels ?? []).map(model => model.port)])
  for (const model of models) {
    ports.add(model.port)
    for (const preset of model.launchPresets ?? []) ports.add(preset.patch.port)
  }
  for (const state of manager.runtime.values()) if (state.loadedModel) ports.add(state.loadedModel.port)
  return ports
}

function assertFree(manager, id, port) {
  const { settings, models, archivedModels } = manager.config
  if (manager.runtime.has(id) || settings.pinnedModelIds?.includes(id) || reservedPorts(manager).has(port) ||
      [...models, ...(archivedModels ?? [])].some(row => row.id === id || servedModelId(row) === id)) throw stale()
}

function registration(manager, plan) {
  const { path, runtimeId, backendId, runtime, options, nativeContext, port, name, revision } = plan
  const defaults = backendId === 'llamacpp' ? initialGgufOptions(nativeContext, runtime.flags) : backendFor(backendId).defaults
  if (backendId === 'llamacpp' && (!runtime.flags.length || !cpuOnly(defaults))) throw runtimeError()
  const model = {
    id: `recipe-${backendId}-${revision}-${port}`, name, port, enabled: true,
    nodeId: 'local', connectMode: 'managed', engineType: backendId, engineRuntimeId: runtimeId, enginePath: '',
    modelPath: path, artifactPath: path, sourcePath: path, draftPath: '', engramPath: '', rpcNodeIds: [],
    ...(nativeContext ? { contextWindow: nativeContext } : {}), options: { ...defaults, ...options }, env: {}, extraArgs: [],
  }
  assertFree(manager, model.id, port)
  const result = preflightInstance(manager, { model, preview: true, enableOffload: false, overrides: Object.keys(options) })
  return { model, result }
}

function publicOptions(result) {
  const options = { ...result.options, 'n-gpu-layers': result.gpuLayers }
  return Object.fromEntries(recipeOptionKeys(result.engineType).filter(key => Number.isFinite(options[key])).map(key => [key, options[key]]))
}

export function createDeploymentPlanner({ manager }) {
  // The browser only gets the studio's plan ID. This opaque handle is single
  // use, scoped to this planner, and contains no serializable authority.
  const plans = new WeakMap()

  async function preview(input = {}) {
    const { signal, presetId, overrides = {} } = input
    try {
      signal?.throwIfAborted()
      if (manager.closed) throw stale()
      const { sourceId, key, ...raw } = input.recipe ?? {}
      const recipe = validateRecipe(raw), { backendId } = recipe
      const preset = recipe.presets.find(row => row.id === presetId)
      if (!preset) throw invalid()
      const options = { ...preset.options, ...validateRecipeOptions(backendId, overrides) }
      const { model, scanned, path, runtimeId } = select(manager, input, recipe)
      const original = model?.options ?? {}
      if (layers(options) > 0 && (cpuOnly(original) || !(layers(original) > 0 || layers(original) === -1))) {
        throw new PlanError('MODEL_COPY_OFFLOAD_REQUIRED', '请先在本机实例中明确启用 GPU 卸载。 / Explicitly enable GPU offload on a local instance first.')
      }
      const revision = manager.config.revision, library = manager.library
      const target = model ?? { engineType: backendId, engineRuntimeId: runtimeId, env: {} }
      const runtime = currentRuntime(manager, target)
      const { files, nativeContext, digest } = inspectWeights({ model, scanned, path }, recipe, input.weight)
      const check = () => {
        if (manager.closed || revision !== manager.config.revision || manager.library !== library ||
            scanned && !library.entries.includes(scanned) || files.some(file => !isDeepStrictEqual(file, fileStamp(file.path)))) throw stale()
        const current = currentRuntime(manager, target)
        if (current.id !== runtime.id || current.path !== runtime.path || !isDeepStrictEqual(current.file, runtime.file)) throw stale()
      }
      if (digest) {
        await verifyDigest(files[0], digest, signal, input.verifier)
        check()
      }
      const name = `${recipe.title.slice(0, 50)} · ${preset.title.slice(0, 40)} · ${revision}`
      const copy = model && { id: model.id, name, enabled: true, expectedRevision: revision, options }
      let result, candidate
      if (copy) {
        result = await manager.copyModel({ action: 'preview-copy', ...copy }, { signal, onPreview: input.onCandidate })
      } else {
        const port = await manager.allocateLocalModelPort('127.0.0.1', reservedPorts(manager), signal)
        signal?.throwIfAborted()
        check()
        const registrationPlan = registration(manager, { path, runtimeId, backendId, runtime, options, nativeContext, port, name, revision })
        candidate = registrationPlan.model
        result = registrationPlan.result
        input.onCandidate?.(structuredClone(candidate))
      }
      signal?.throwIfAborted()
      check()
      const warnings = []
      if (backendId === 'basalt') warnings.push('Basalt 启动时需要 NVIDIA CUDA。 / Basalt requires NVIDIA CUDA at launch.')
      else if (model && !cpuOnly(original) && layers(options) !== 0) warnings.push('沿用本机设备设置，启动时可能使用 GPU。 / Inherited device settings may use a GPU at launch.')
      if (recipe.match?.repo && !digest) warnings.push('仅匹配来源记录，未校验文件摘要。 / Source record matched; file digest not verified.')
      const draft = Object.freeze({})
      plans.set(draft, { check, copy, candidate, entryId: scanned?.id, result, path, options })
      return { draft, name, port: result.port, enabled: result.enabled, backendId, options: publicOptions(result), warnings,
        ...(model && { modelId: model.id }), ...(runtimeId && { runtimeId }), recipeId: recipe.id, presetId }
    } catch (error) { throw publicError(error, signal) }
  }

  async function apply(draft, { signal, onRegister } = {}) {
    const plan = plans.get(draft)
    if (!plan) throw stale()
    plans.delete(draft)
    const { check, copy, candidate, entryId, result, path, options } = plan
    try {
      signal?.throwIfAborted()
      check()
      const register = created => {
        signal?.throwIfAborted()
        check()
        assertFree(manager, result.id, result.port)
        if (created.id !== result.id || created.port !== result.port || primaryPath(created) !== path || !localOnly(created.options) ||
            created.engineType !== result.engineType || created.engineRuntimeId !== result.engineRuntimeId ||
            candidate && !isDeepStrictEqual(created.options, candidate.options)) throw stale()
        if (entryId) created.libraryEntryId = entryId
        onRegister?.(created)
      }
      let saved
      if (copy) {
        saved = await manager.copyModel({ action: 'copy', ...copy, port: result.port }, { signal, onRegister: register })
      } else {
        await requireFreePort(candidate)
        signal?.throwIfAborted()
        check()
        assertFree(manager, candidate.id, candidate.port)
        preflightInstance(manager, { model: candidate, preview: false, enableOffload: false, overrides: Object.keys(options) })
        saved = await manager.importLocalModel(candidate, { signal, onRegister: register })
      }
      return { id: saved.id, revision: saved.revision }
    } catch (error) { throw publicError(error, signal) }
  }
  return { preview, apply }
}
