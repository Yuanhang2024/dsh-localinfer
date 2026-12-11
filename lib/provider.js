import { hostService, loadNativeProviderSupport } from './host-compat.js'
import { RuntimeError } from './manager.js'
import { LOCALINFER_PROVIDER, LOCALINFER_NAME, LOCALINFER_ROUTES, effectiveModel, loadedLocalModels, backendName, modelDescription, setLegacyModelCatalog } from './discovery.js'

const defaultEfforts = [{ id: 'none', name: '关闭' }, { id: 'low', name: '低' }, { id: 'medium', name: '中' }, { id: 'xhigh', name: '极高' }]
const retryPolicy = { mode: 'normal', maxRetries: 0, retryableCodes: ['TRANSPORT'], initialDelayMs: 1000, maxDelayMs: 30000, jitterRatio: 0.2 }
const positiveInteger = (value, fallback) => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : fallback
function contextWindow(model) {
  const options = model.options ?? {}
  const fallback = positiveInteger(model.contextWindow ?? model.artifact?.contextWindow, 262144)
  if (model.engineType === 'llamacpp') return Math.max(1, Math.floor(positiveInteger(options['ctx-size'], fallback) / positiveInteger(options.parallel, 1)))
  if (model.engineType === 'tensorfold') return positiveInteger(options.context, fallback)
  return positiveInteger(options['max-context'] ?? options['context-length'] ?? options['max-model-len'] ?? options.max_model_len, fallback)
}
function maxTokens(model) {
  return positiveInteger(model.options?.['default-max-tokens'] ?? model.options?.predict, 32768)
}
function modalities(model) {
  return model.options?.vision || model.options?.mmproj ? ['text', 'image'] : model.inputModalities ?? ['text']
}
const assertProvider = provider => { if (!LOCALINFER_ROUTES.includes(provider)) throw new RuntimeError('无效的本地推理供应商', 'NO_ADAPTER', 400) }
const effortsFor = model => model.reasoningEfforts ?? defaultEfforts
function description(model) {
  return model.status === 'running' ? modelDescription(model) : `${backendName(model)} · 按需加载 · 旧会话兼容`
}
function modelInfo(provider, model) {
  const efforts = effortsFor(model)
  return {
    provider, id: model.id, name: model.name, description: description(model), inputModalities: [...modalities(model)],
    context: { contextWindow: contextWindow(model) }, defaultMaxTokens: maxTokens(model),
    systemPromptUpdate: 'in-history', toolUpdate: 'addition-only',
    ...(efforts.length && model.reasoningMode !== 'none' ? { reasoning: {
      efforts: efforts.map(effort => ({ id: effort.id, name: effort.name ?? effort.id })),
      ...(model.defaultReasoningEffort ? { defaultEffort: model.defaultReasoningEffort } : {}),
    } } : {}),
  }
}

/** Native pi-ai owns content projection, tools, SSE, and durable replay for both routes. */
export async function registerProvider(ctx, manager, gateway, { legacyModelIds } = {}) {
  const llm = hostService(ctx, 'llm', ['registerAdapter', 'listProviders'])
  const support = llm ? await loadNativeProviderSupport() : null
  if (!support || manager.closed) return null
  const {PiAiAdapter, openAICompletionsApi, resolveImageAttachmentAccess} = support
  const api = openAICompletionsApi()
  const models = () => manager.catalog().map(effectiveModel)
  // Existing GUI sessions are catalog-gated by DSH, even though core routing is not.
  // Keep their original ids advertised. Newly imported profiles use the canonical group.
  const legacyIds = new Set(legacyModelIds ?? models().map(model => model.id))
  setLegacyModelCatalog(manager, legacyIds)
  const find = (provider, id, catalog = models()) => {
    assertProvider(provider)
    const model = catalog.find(model => model.id === id)
    if (!model) throw new RuntimeError(`模型 ${id} 尚未准备就绪`, 'UNKNOWN_MODEL', 404)
    return model
  }
  const profileFor = (provider, effort, catalog) => {
    const descriptors = catalog.map(model => ({
      id: model.id, name: model.name, provider, api: 'openai-completions', baseUrl: gateway.baseURL,
      reasoning: model.reasoningMode !== 'none', input: [...modalities(model)], contextWindow: contextWindow(model), maxTokens: maxTokens(model),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      thinkingLevelMap: { off: 'none', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
      compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: true, supportsUsageInStreaming: true, supportsStrictMode: false, supportsMidConvoToolAdditions: true, maxTokensField: 'max_tokens', requiresReasoningContentOnAssistantMessages: true },
    }))
    const piProvider = {
      id: provider, name: LOCALINFER_NAME, baseUrl: gateway.baseURL,
      auth: { apiKey: { name: '本地推理', resolve: ({ credential }) => Promise.resolve({ auth: { apiKey: credential?.key ?? manager.store.token }, source: 'dsh-localinfer' }) } },
      getModels: () => descriptors,
      stream: (model, context, options) => api.stream(model, context, options),
      streamSimple: (model, context, options) => api.streamSimple(model, context, options),
    }
    return new Map([[provider, {
      provider, displayName: LOCALINFER_NAME, baseURL: gateway.baseURL, piProvider,
      // The gateway intentionally accepts the established header for old engines too.
      headers: { 'x-dsh-ninfer-effort': effort ?? 'default' },
      configuredMaxTokens: new Map(descriptors.map(model => [model.id, model.maxTokens])), modelErrors: new Map(),
      streamIdleTimeoutMs: 600000, maxRequestImageBytes: 20 * 1024 * 1024, requestImagePixelBudget: 4194304, requestImageMaxBytes: 1024 * 1024,
      retryPolicy,
    }]])
  }
  const native = (provider, effort, catalog) => {
    const profile = profileFor(provider, effort, catalog)
    return new PiAiAdapter({
      profiles: () => profile, resolveApiKey: async () => manager.store.token,
      resolveAttachments: () => ctx.get('attachments'),
      ...(resolveImageAttachmentAccess ? {
        resolveImageAccess: (attachments, ref) => resolveImageAttachmentAccess(attachments, hostPath => hostService(ctx, 'fs', ['processPathFromHostPath'])?.processPathFromHostPath(hostPath), ref),
      } : {}),
      onReplayDegrade: ({ reason }) => ctx.logger?.warn?.(`localinfer: historical replay simplified (${reason})`),
    })
  }
  async function* streamBound(options, catalog, model) {
    if (model.reasoningMode === 'none' && options.reasoningEffort !== undefined) throw new RuntimeError('此模型未启用思考档位', 'UNSUPPORTED_REASONING_EFFORT', 400)
    const effort = model.reasoningMode === 'none' ? undefined : options.reasoningEffort ?? (model.defaultReasoningEffort || undefined)
    if (effort !== undefined && !effortsFor(model).some(candidate => candidate.id === effort)) throw new RuntimeError(`此模型未启用思考档位 ${effort}`, 'UNSUPPORTED_REASONING_EFFORT', 400)
    const inner = native(options.provider, effort, catalog), mapped = effort === 'none' ? 'off' : effort
    yield* inner.stream({ ...options, ...(mapped === undefined ? {} : { reasoningEffort: mapped }) })
  }
  const adapter = {
    providerInfo(provider) { assertProvider(provider); return { id: provider, name: provider === LOCALINFER_PROVIDER ? LOCALINFER_NAME : 'LocalInfer · 旧会话兼容' } },
    providerRetryPolicy: () => retryPolicy,
    async listModels(provider) {
      assertProvider(provider)
      await manager.refreshEndpoints?.()
      const catalog = provider === LOCALINFER_PROVIDER ? loadedLocalModels(manager) : models().filter(model => legacyIds.has(model.id))
      return catalog.map(model => ({ provider, id: model.id, name: model.name, description: description(model), inputModalities: [...modalities(model)] }))
    },
    async resolveModel(provider, id) { return modelInfo(provider, find(provider, id)) },
    imageRequestPricing: () => undefined,
    imageRequestTarget(provider, id, image) { const catalog = models(); find(provider, id, catalog); return native(provider, undefined, catalog).imageRequestTarget(provider, id, image) },
    async prepareCall(provider, id, signal) {
      signal?.throwIfAborted()
      // Freeze one catalog before DSH logs metadata, so a concurrent edit cannot
      // change context, effort support, or the native descriptor before dispatch.
      const catalog = structuredClone(models()), model = find(provider, id, catalog)
      return { model: modelInfo(provider, model), stream: options => streamBound(options, catalog, model) }
    },
    stream(options) { const catalog = structuredClone(models()); return streamBound(options, catalog, find(options.provider, options.model, catalog)) },
  }
  const registration = llm.registerAdapter([...LOCALINFER_ROUTES], adapter)
  if (typeof registration?.replace === 'function') {
    const changed = () => registration.replace([...LOCALINFER_ROUTES])
    manager.on('catalog', changed)
    ctx.effect(() => () => manager.off('catalog', changed), 'localinfer: model catalog synchronization')
  }
  return adapter
}
