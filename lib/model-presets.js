import { isDeepStrictEqual } from 'node:util'
import { isEndpoint } from './backends.js'
import { launchError, presetName, tokenizeLaunchScript } from './launch-script.js'

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const effortIds = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const numberOptions = new Set([
  'ctx-size', 'max-context', 'context', 'context-length', 'max-model-len', 'max_model_len',
  'parallel', 'max-concurrency', 'max-running-requests', 'max-num-seqs', 'pool-tokens',
  'default-max-tokens', 'predict', 'n-predict', 'max-tokens', 'default-thinking-budget', 'thinking-budget',
  'temperature', 'temp', 'top-p', 'top-k', 'min-p', 'repeat-penalty', 'seed',
])
const booleanOptions = new Set(['kv-unified', 'vision', 'thinking', 'no-thinking'])
const effortOptions = new Set(['default-reasoning-effort', 'reasoning-effort'])

function safeOption(key, value) {
  return numberOptions.has(key) && Number.isFinite(value) || booleanOptions.has(key) && typeof value === 'boolean' ||
    effortOptions.has(key) && effortIds.has(value)
}

// An imported API catalog record can live on an SSH-capable node. It has no
// executable or weights and must never fall through to the SSH process APIs.
export function apiNodeModel(model) {
  return Boolean(model && !model.remoteBinding && !model.deploymentId && (model.nodeId ?? 'local') !== 'local' &&
    model.remoteModelId && (isEndpoint(model) || !model.engineRuntimeId && !model.enginePath && !model.artifactPath && !model.modelPath && !model.sourcePath))
}

export function connectionModel(model) {
  return !model.deploymentId && !model.remoteBinding && (isEndpoint(model) || apiNodeModel(model))
}

// Project the saved profile, never a request body. In particular do not copy
// free-form option values, labels, headers, environment or connection fields.
export function connectionPatch(model) {
  const options = Object.fromEntries(Object.entries(model.options ?? {}).filter(([key, value]) => safeOption(key, value)))
  return {
    options,
    reasoningMode: model.reasoningMode ?? 'none',
    ...(Array.isArray(model.reasoningEfforts) && { reasoningEfforts: model.reasoningEfforts.map(e => ({ id: e?.id })) }),
    defaultReasoningEffort: effortIds.has(model.defaultReasoningEffort) ? model.defaultReasoningEffort : '',
    laneContexts: Array.isArray(model.laneContexts) ? [...model.laneContexts] : [],
  }
}

export function connectionTarget(model, preset) {
  const { patch } = preset
  if (preset.kind !== 'connection' || Object.keys(preset).some(key => !['kind','name','updatedAt','patch'].includes(key)) ||
      !object(patch) || !isDeepStrictEqual(patch, connectionPatch(patch))) {
    throw launchError('连接预设包含不支持的参数', 'INVALID_LAUNCH_PRESET')
  }
  // Replace only the allowlisted portion, including clearing settings absent
  // from this preset. Transport, model identity and credentials stay current.
  const options = Object.fromEntries(Object.entries(model.options).filter(([key, value]) => !safeOption(key, value)))
  const names = new Map(model.reasoningEfforts?.map(e => [e.id, e.name]))
  return {
    ...model, ...patch, launchPresets: undefined, options: { ...options, ...patch.options },
    reasoningEfforts: patch.reasoningEfforts?.map(({ id }) => names.has(id) ? { id, name: names.get(id) } : { id }),
  }
}

export function stalePreset() {
  return launchError('启动预设或模型配置已变化，请刷新后重新选择', 'LAUNCH_PRESET_STALE', 409)
}

export function checkPresetVersion(preset, updatedAt) {
  if (updatedAt === undefined) return // Existing editor clients do not send a version.
  if (updatedAt === null ? preset : typeof updatedAt !== 'string' || preset?.updatedAt !== updatedAt) throw stalePreset()
}

export function selectedPreset(model, input) {
  if (!object(input) || Object.keys(input).some(key => !['name', 'updatedAt', 'restart'].includes(key)) ||
      presetName(input.name) !== input.name || typeof input.updatedAt !== 'string' || !Number.isFinite(Date.parse(input.updatedAt)) ||
      input.restart !== undefined && typeof input.restart !== 'boolean') {
    throw launchError('请提供已保存的预设名称、版本和有效的重启选项', 'INVALID_LAUNCH_PRESET')
  }
  const preset = model.launchPresets?.find(item => item.name === input.name)
  if (!preset) throw launchError('此模型没有该启动预设', 'UNKNOWN_LAUNCH_PRESET', 404)
  checkPresetVersion(preset, input.updatedAt)
  if (model.deploymentId || connectionModel(model) !== (preset.kind === 'connection')) {
    throw launchError('当前连接方式与此预设不匹配，请重新保存预设', 'LAUNCH_NOT_MANAGED', 409)
  }
  if (!object(preset.patch)) throw launchError('预设参数无效', 'INVALID_LAUNCH_PRESET')
  if (preset.kind !== 'connection') tokenizeLaunchScript(preset.script)
  return preset
}
