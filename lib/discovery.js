import { hostService, loadModelToolSupport } from './host-compat.js'

export const LOCALINFER_PROVIDER = 'localinfer'
export const LOCALINFER_NAME = 'LocalInfer · 本地模型'
export const LEGACY_PROVIDERS = Object.freeze(['ninfer'])
export const LOCALINFER_ROUTES = Object.freeze([LOCALINFER_PROVIDER, ...LEGACY_PROVIDERS])
const BACKEND_NAMES = { ninfer: 'Ninfer', llamacpp: 'llama.cpp', radiance: 'Radiance', avalon: 'Avalon', sglang: 'SGLang', vllm: 'vLLM' }
export const SUBAGENT_SELECTION_NAMESPACE = 'subagent-model-selection-settings'
const selectionSync = new WeakMap()
const legacyModelCatalogs = new WeakMap()
export function setLegacyModelCatalog(manager, ids) { legacyModelCatalogs.set(manager, new Set(ids)) }

/** Keep live descriptors bound to the configuration actually loaded by the engine. */
export function effectiveModel(model) {
  return model.status === 'running' && model.loadedModel
    ? { ...model, ...model.loadedModel, status: model.status, artifact: model.loadedModel.artifact ?? model.artifact }
    : model
}

/** No model start, endpoint contact, or configuration write occurs during discovery. */
export function loadedLocalModels(manager) {
  const rows = typeof manager.loadedCatalog === 'function'
    ? manager.loadedCatalog()
    : manager.catalog().filter(model => model.status === 'running' && model.availableToAgents !== false)
  return rows.map(effectiveModel)
}

export function backendName(model) {
  return model.backendName || BACKEND_NAMES[model.backendId ?? model.engineType] || model.backendId || model.engineType || 'LocalInfer'
}

export function modelDescription(model) {
  return `${backendName(model)} · 已加载${model.external ? ' · 已连接的外部服务' : ''}`
}

const detachRoutes = routes => Array.isArray(routes)
  ? routes.filter(route => typeof route?.provider === 'string' && typeof route?.model === 'string').map(({ provider, model }) => ({ provider, model }))
  : []
const hasRoute = (routes, provider, model) => routes.some(route => route.provider === provider && route.model === model)

/** Read the same policy as native delegation. Discovery grants no selection authority. */
function selectionState(ctx, session, agent) {
  const service = hostService(ctx, 'subagentModelSelection')
  const live = typeof service?.allowedRoutes === 'function'
  const requiresFreshSession = !live && typeof service?.current === 'function'
  let enabled = null, allowedModels = [], settingsError
  let currentSessionPolicy = 'not-inspected', currentSessionAllowedModels = []
  try {
    if (live) {
      // One live read covers all Sessions. Never consult a stale projection on error.
      const routes = service.allowedRoutes()
      enabled = routes !== undefined
      if (enabled) {
        allowedModels = detachRoutes(routes)
        currentSessionPolicy = 'allowlist'
        currentSessionAllowedModels = detachRoutes(routes)
      } else {
        // A disabled setting only permits the calling Agent's current route.
        // This exception never authorizes a new parent through the management API.
        currentSessionAllowedModels = detachRoutes([agent?.model?.current?.()])
        if (currentSessionAllowedModels.length) currentSessionPolicy = 'parent-only'
      }
    } else if (requiresFreshSession) {
      const settings = service.current()
      if (settings) { enabled = settings.enabled; allowedModels = detachRoutes(settings.allowedModels) }
    }
  } catch (error) { settingsError = error.message }
  if (requiresFreshSession && session) {
    const projections = hostService(ctx, 'sessionProjections', ['stateOf'])
    if (projections) {
      try {
        const policy = projections.stateOf(session, 'subagentModelSelectionPolicy')
        currentSessionPolicy = Array.isArray(policy) ? 'allowlist' : 'disabled'
        currentSessionAllowedModels = detachRoutes(policy)
      } catch { /* A Host without the native projection cannot assert Session authority. */ }
    }
  }
  return { enabled, allowedModels, requiresFreshSession, currentSessionPolicy, currentSessionAllowedModels, ...(settingsError ? { settingsError } : {}) }
}

/** Public status/GET contract and the model-facing tool share this safe, detached snapshot. */
export function nativeModelDiscovery(ctx, manager, { agent, session = agent?.session } = {}) {
  const reported = hostService(ctx, 'llm', ['listProviders'])?.listProviders()
  const providers = Array.isArray(reported) ? reported : []
  const registered = providers.some(provider => provider.id === LOCALINFER_PROVIDER)
  const isAdvertised = (provider, id) => provider === LOCALINFER_PROVIDER ? registered : providers.some(row => row.id === provider) && (legacyModelCatalogs.get(manager)?.has(id) ?? false)
  const selection = selectionState(ctx, session, agent)
  const forNew = (provider, id) => selection.enabled === null ? null : selection.enabled && hasRoute(selection.allowedModels, provider, id)
  const forCurrent = (provider, id) => selection.currentSessionPolicy === 'not-inspected' ? null : hasRoute(selection.currentSessionAllowedModels, provider, id)
  const models = loadedLocalModels(manager).map(model => ({
    id: model.id,
    provider: LOCALINFER_PROVIDER,
    name: model.name,
    backendId: model.backendId ?? model.engineType,
    backendName: backendName(model),
    description: modelDescription(model),
    status: 'running',
    mainPicker: registered,
    subagentPicker: registered,
    allowedForNewSubagents: forNew(LOCALINFER_PROVIDER, model.id),
    allowedForCurrentSubagents: forCurrent(LOCALINFER_PROVIDER, model.id),
    routes: LOCALINFER_ROUTES.map(provider => ({ provider, model: model.id, advertised: isAdvertised(provider, model.id), allowedForNewSubagents: forNew(provider, model.id), allowedForCurrentSubagents: forCurrent(provider, model.id) })),
    reasoningEfforts: model.reasoningMode === 'none' ? [] : (model.reasoningEfforts ?? []).map(({ id, name }) => ({ id, name: name ?? id })),
    ...(model.reasoningMode !== 'none' && model.defaultReasoningEffort ? { defaultReasoningEffort: model.defaultReasoningEffort } : {}),
  }))
  return {
    provider: { id: LOCALINFER_PROVIDER, name: LOCALINFER_NAME, aliases: [...LEGACY_PROVIDERS], registered },
    models,
    modelCount: models.length,
    subagentSelection: { ...selection, sync: structuredClone(selectionSync.get(manager) ?? { enabled: false, state: 'not-registered' }) },
    usage: 'Use an allowed exact provider/model pair with a native delegation tool that exposes provider and model. Reasoning efforts belong to that model. '
      + (selection.requiresFreshSession ? 'Settings changes apply to fresh Sessions. ' : 'Native delegation checks the current setting on each call. ')
      + 'Discovery never starts a model or changes a selection.',
  }
}

/**
 * Append loaded exact routes through DSH's revision-checked settings service.
 * User-owned routes, enabled=false, and durable Session policies stay authoritative.
 * Host setup opts in after obtaining the settings service; no inference waits for it.
 */
export function syncLoadedSubagentModels(ctx, manager, { enabled = true } = {}) {
  const status = { enabled, state: enabled ? 'pending' : 'disabled', lastSyncAt: null, lastError: null, lastFailure: null, lastAddedRoutes: [] }
  selectionSync.set(manager, status)
  let pending = false, running = null, disposed = false
  const report = error => {
    if (disposed) return
    status.state = 'error'; status.lastError = error.message ?? String(error)
    status.lastFailure = { message: status.lastError, code: error.code ?? null, at: new Date().toISOString() }
    manager.log?.(null, 'LocalInfer 子代理模型登记失败：' + status.lastError)
    ctx.logger?.warn?.('localinfer: native subagent model synchronization failed: ' + status.lastError)
  }
  async function synchronize() {
    await manager.refreshEndpoints?.()
    if (disposed) return
    const providers = hostService(ctx, 'llm', ['listProviders'])?.listProviders()
    if (!Array.isArray(providers) || !providers.some(provider => provider.id === LOCALINFER_PROVIDER)) { status.state = 'waiting-for-provider'; return }
    const settings = hostService(ctx, 'settings', ['describe', 'mutate'])
    if (!settings) { status.state = 'unavailable'; status.lastError = 'DSH settings service is unavailable'; return }
    for (let attempt = 0; attempt < 3 && !disposed; attempt++) {
      // Native describe returns an array, unlike the remote controller envelope.
      const descriptors = await settings.describe({ redactSecrets: true })
      if (disposed) return
      const descriptor = descriptors.find(row => row.ns === SUBAGENT_SELECTION_NAMESPACE)
      if (!descriptor) { status.state = 'unavailable'; status.lastError = 'Native subagent model selection settings are unavailable'; return }
      if (descriptor.value?.enabled !== true) { status.state = 'disabled'; return }
      const existing = descriptor.value.allowedModels
      if (!Array.isArray(existing) || existing.some(route => typeof route?.provider !== 'string' || !route.provider || typeof route?.model !== 'string' || !route.model)) throw new Error('Native subagent allowedModels is invalid; existing settings were preserved')
      const loaded = loadedLocalModels(manager)
      // An empty catalog proves no route was registered. In particular, stopping
      // a failed test model must not erase the failure or manufacture success.
      if (!loaded.length) { status.state = status.lastError ? 'error' : 'idle'; return }
      const additions = loaded.map(model => ({ provider: LOCALINFER_PROVIDER, model: model.id })).filter(route => !hasRoute(existing, route.provider, route.model))
      if (!additions.length) { status.state = 'synchronized'; status.lastError = null; status.lastSyncAt = new Date().toISOString(); return }
      if (!Number.isSafeInteger(descriptor.revision)) throw new Error('Native settings revision is unavailable; refusing an unchecked write')
      try {
        await settings.mutate(SUBAGENT_SELECTION_NAMESPACE, [{ op: 'set', path: ['allowedModels'], value: [...detachRoutes(existing), ...additions] }], descriptor.revision)
        if (disposed) return
        status.state = 'synchronized'; status.lastError = null; status.lastSyncAt = new Date().toISOString(); status.lastAddedRoutes = additions
        return
      } catch (error) {
        if (error.code !== 'SETTINGS_CONFLICT' || attempt === 2) throw error
        // Re-read both enabled and the current route list after a concurrent edit.
      }
    }
  }
  function refresh() {
    if (disposed || !enabled) return Promise.resolve()
    pending = true
    if (!running) {
      const enqueue = () => Promise.resolve().then(async () => {
        while (pending && !disposed) { pending = false; await synchronize() }
      }).catch(error => { pending = false; report(error) }).finally(() => { running = null; if (pending && !disposed) void refresh() })
      try {
        const hmr = ctx.get('hmr')
        // Engine callbacks created during plugin HMR retain its ALS context even
        // after the transaction ends. Hmr.watchConfig() uses this same exit seam.
        // Create the whole async queue outside that context; settings.mutate()
        // then enters ConfigEditor's normal runExclusive queue exactly once.
        if (hmr) {
          if (typeof hmr.executing?.exit !== 'function') throw new Error('DSH HMR cannot detach native model registration safely')
          running = hmr.executing.exit(enqueue)
        } else running = enqueue()
      } catch (error) { pending = false; report(error); return Promise.resolve() }
    }
    return running
  }
  const changed = () => { void refresh() }
  const settingsChanged = namespace => { if (namespace === SUBAGENT_SELECTION_NAMESPACE) void refresh() }
  const offSettings = enabled ? ctx.on('settings/document-updated', settingsChanged) : null
  const offAdapters = enabled ? ctx.on('llm/adapters-updated', changed) : null
  if (enabled) manager.on('catalog', changed)
  const dispose = () => {
    disposed = true; pending = false; manager.off('catalog', changed); offSettings?.(); offAdapters?.()
    status.state = 'disposed'
  }
  ctx.effect(() => dispose, 'localinfer: native subagent route synchronization')
  void refresh()
  return { refresh, async flush() { while (running) await running }, status: () => structuredClone(status), dispose }
}

/** Register through the normal DSH tool registry, with the calling Agent's policy. */
export async function registerModelDiscovery(ctx, manager) {
  const tools = hostService(ctx, 'tools', ['register']) ?? (typeof ctx?.tools?.register === 'function' ? ctx.tools : null)
  const support = tools ? await loadModelToolSupport() : null
  if (!support || manager.closed) return null
  return tools.register(support.defineTool({
    name: 'localinfer_models',
    description: 'Discover loaded LocalInfer models available in the main and subagent model pickers, exact provider/model ids, backend, reasoning efforts, and the calling Session\'s native subagent allowlist. Use a route whose allowedForCurrentSubagents is true with a native delegation tool exposing provider and model. This read-only query does not start models, call an LLM, or change model selections or permissions.',
    parameters: { model: { type: 'string', description: 'Optional exact LocalInfer model id; omit to list all loaded models.' } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      exec.signal?.throwIfAborted()
      await manager.refreshEndpoints?.()
      exec.signal?.throwIfAborted()
      const snapshot = nativeModelDiscovery(ctx, manager, { agent: exec.agent })
      if (args.model !== undefined) {
        if (!args.model.length) throw new Error('model must be a non-empty exact model id')
        snapshot.models = snapshot.models.filter(model => model.id === args.model)
        snapshot.modelCount = snapshot.models.length
        if (!snapshot.modelCount) snapshot.message = 'This model is not currently loaded and advertised. Load or reconnect it in LocalInfer before selecting it.'
      }
      return JSON.stringify(snapshot, null, 2)
    },
  }))
}
