import { normalizeBaseUrl } from './backends.js'

const effortNames = { none: '关闭', minimal: '最少', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最大' }
const modalities = new Set(['text', 'image', 'video', 'audio'])
const endpointDefaultsVersion = 1
const isEffort = id => typeof id === 'string' && Object.hasOwn(effortNames, id)
const tokens = value => Number.isSafeInteger(value) && value > 0 ? value : undefined

function supportedModalities(values) {
  return Array.isArray(values) ? [...new Set(values.filter(value => modalities.has(value)))] : undefined
}

/** Read optional, model-specific metadata without inventing fields for OpenAI-compatible servers. */
export function readEndpointModelDefaults(model) {
  const caps = model.capabilities
  const limits = caps?.limits
  let inputModalities = supportedModalities(model.input_types ?? model.inputModalities ?? model.input_modalities ?? model.modalities?.input)
  if (!inputModalities?.length && (typeof caps?.vision === 'boolean' || typeof caps?.pictures === 'boolean' || typeof caps?.video === 'boolean')) {
    inputModalities = ['text']
    if (caps.vision === true || caps.pictures === true) inputModalities.push('image')
    if (caps.video === true) inputModalities.push('video')
  }
  const reasoning = model.reasoning
  const reasoningEfforts = Array.isArray(reasoning?.supported_efforts) ? [...new Set(reasoning.supported_efforts.filter(isEffort))] : undefined
  const thinkingEnabled = typeof reasoning?.default_enabled === 'boolean' ? reasoning.default_enabled : undefined
  const defaultReasoningEffort = isEffort(reasoning?.default_effort) ? reasoning.default_effort : undefined
  const contextWindow = tokens(limits?.context_window ?? model.context_length ?? model.max_model_len ?? model.contextWindow)
  const defaultMaxTokens = tokens(limits?.default_output_tokens)
  return {
    ...(inputModalities?.length ? { inputModalities } : {}),
    ...(reasoningEfforts?.length ? { reasoningEfforts } : {}),
    ...(thinkingEnabled === undefined ? {} : { thinkingEnabled }),
    ...(defaultReasoningEffort === undefined ? {} : { defaultReasoningEffort }),
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(defaultMaxTokens === undefined ? {} : { defaultMaxTokens }),
  }
}

/** The selected recipe supplies launch values, while the bound checkpoint supplies its capabilities. */
export function deploymentRecipeDefaults(row, recipe = {}) {
  const capabilities = row.modelCapabilities
  if (!capabilities) return undefined
  recipe ??= {}
  const values = recipe.defaults ?? {}
  const context = tokens(values.CONTEXT) ?? tokens(recipe.contextMax) ?? tokens(recipe.context) ?? capabilities.contextWindow
  const declaredModalities = supportedModalities(capabilities.inputModalities)
  return {
    contextWindow: context,
    contextMode: values.CONTEXT === 'auto' || recipe.contextMode === 'auto' ? 'auto'
      : tokens(values.CONTEXT) ? 'fixed' : capabilities.contextMode ?? 'fixed',
    parallel: tokens(values.PARALLEL) ?? tokens(recipe.parallel) ?? capabilities.parallel,
    poolTokens: tokens(values.POOL_TOKENS) ?? capabilities.poolTokens,
    defaultMaxTokens: tokens(values.MAX_TOKENS) ?? tokens(recipe.defaultMaxTokens) ?? capabilities.defaultMaxTokens,
    inputModalities: values.VISION === false ? ['text'] : declaredModalities,
    reasoningEfforts: capabilities.reasoningEfforts?.filter(isEffort),
    thinkingEnabled: typeof values.THINKING === 'boolean' ? values.THINKING : recipe.thinking ?? capabilities.thinkingEnabled,
    defaultReasoningEffort: values.REASONING_EFFORT || recipe.reasoningEffort || capabilities.defaultReasoningEffort,
  }
}

/** Use the same HTTP(S) base and optional /v1 suffix as endpoint registration. */
export function deploymentEndpoint(row) {
  try { return normalizeBaseUrl(row.endpoint ?? `http://127.0.0.1:${row.port}`) } catch { return null }
}

export function matchesDeploymentService(row, model) {
  const endpoint = deploymentEndpoint(row)
  return Boolean(endpoint && model?.connectMode === 'endpoint' && model.remoteModelId === (row.remoteModelId ?? row.id) &&
    deploymentEndpoint({ endpoint: model.baseUrl }) === endpoint)
}

/** Metadata is anchored to the exact configured deployment and verified model ID. */
export function isDeploymentEndpoint(row, model) {
  return Boolean(row.modelCapabilities && model?.deploymentId === row.id && matchesDeploymentService(row, model))
}

function profileFields(defaults) {
  const efforts = defaults.reasoningEfforts?.filter(isEffort) ?? []
  const defaultEffort = defaults.thinkingEnabled === false ? 'none' : defaults.defaultReasoningEffort
  return {
    ...(defaults.inputModalities?.length ? { inputModalities: defaults.inputModalities.slice() } : {}),
    ...(efforts.length ? {
      reasoningMode: 'engine', reasoningEfforts: efforts.map(id => ({ id, name: effortNames[id] })),
      defaultReasoningEffort: efforts.includes(defaultEffort) ? defaultEffort : '',
    } : {}),
  }
}

export function applyDeploymentModelDefaults(model, row, defaults, { advertised, launched, keepPreferences = false, reuseActive = false } = {}) {
  if (!defaults || !isDeploymentEndpoint(row, model)) return false
  const actual = { ...defaults, ...advertised, reasoningEfforts: defaults.reasoningEfforts ?? advertised?.reasoningEfforts }
  if (reuseActive && model.deploymentDefaultsVersion === endpointDefaultsVersion) {
    if (!advertised?.inputModalities && model.inputModalities?.length) actual.inputModalities = model.inputModalities
    if (advertised?.thinkingEnabled === undefined && isEffort(model.defaultReasoningEffort)) {
      actual.thinkingEnabled = model.defaultReasoningEffort !== 'none'
      if (!advertised?.defaultReasoningEffort) actual.defaultReasoningEffort = model.defaultReasoningEffort
    }
  }
  if (launched) {
    if (typeof launched.vision === 'boolean' && !advertised?.inputModalities && !launched.vision) actual.inputModalities = ['text']
    if (typeof launched.thinking === 'boolean' && advertised?.thinkingEnabled === undefined) actual.thinkingEnabled = launched.thinking
    if (launched.reasoningEffort && !advertised?.defaultReasoningEffort) actual.defaultReasoningEffort = launched.reasoningEffort
  }
  const alias = row.modelCapabilities.reasoningEffortAliases?.[actual.defaultReasoningEffort]
  if (isEffort(alias)) actual.defaultReasoningEffort = alias
  const fields = profileFields(actual)
  if (keepPreferences) {
    delete fields.reasoningMode
    delete fields.reasoningEfforts
    delete fields.defaultReasoningEffort
  }
  Object.assign(model, fields)
  // The engine's verified context controls routing even when a larger recipe has been proposed.
  const contextWindow = advertised?.contextWindow ?? tokens(launched?.context)
  const defaultMaxTokens = advertised?.defaultMaxTokens ?? tokens(launched?.defaultMaxTokens)
    ?? tokens(model.options?.['default-max-tokens']) ?? defaults.defaultMaxTokens
  if (contextWindow) model.contextWindow = contextWindow
  model.options = {
    ...model.options,
    ...(contextWindow ? { context: contextWindow } : {}),
    ...(defaultMaxTokens ? { 'default-max-tokens': defaultMaxTokens } : {}),
    ...(tokens(launched?.parallel) ? { parallel: launched.parallel } : {}),
    ...(tokens(launched?.poolTokens) ? { 'pool-tokens': launched.poolTokens } : {}),
  }
  model.deploymentDefaultsVersion = endpointDefaultsVersion
  return true
}

export function needsDeploymentDefaults(model, rows) {
  return model.deploymentDefaultsVersion !== endpointDefaultsVersion && Boolean(rows.find(row => isDeploymentEndpoint(row, model)))
}
