import { validateExtraArguments } from './backends.js'
import { launchError, MAX_PRESETS, presetName } from './launch-script.js'

const invalid = () => launchError('部署启动预设参数无效。', 'INVALID_LAUNCH_PRESET')
const stale = () => launchError('启动预设已更新或删除，请刷新后重新选择。', 'LAUNCH_PRESET_STALE', 409)
const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value))
const credential = /(?:^|[-_])(?:api[-_]?key|auth(?:orization)?|secret|password|passphrase|token|credential|private[-_]?key)(?:$|[-_=])/i
const secretText = /(?:\bbearer\s+|(?:api[-_]?key|password|secret|(?:access[-_]?|hf[-_]?)?token)\s*[:=]\s*\S|:\/\/[^/\s]+:[^/\s]+@)/i

export function publicRecipeField(key) {
  return !credential.test(key) && !['__proto__', 'prototype', 'constructor'].includes(key)
}

export function checkPresetRequest(body) {
  const name = presetName(body.name)
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}$/.test(body.id) || secretText.test(name) ||
      body.action !== 'save-preset' && name !== body.name ||
      (body.action !== 'save-preset' || Object.hasOwn(body, 'updatedAt')) && !timestamp(body.updatedAt) ||
      Object.hasOwn(body, 'restart') && body.restart !== true) throw invalid()
  return { ...body, name }
}

function presetsOf(saved) {
  const presets = saved.presets ?? []
  if (!Array.isArray(presets) || presets.length > MAX_PRESETS ||
      presets.some(item => !item || typeof item.name !== 'string' || item.name !== presetName(item.name) ||
        secretText.test(item.name) || !timestamp(item.updatedAt)) ||
      new Set(presets.map(item => item.name)).size !== presets.length) throw invalid()
  return presets
}

export function presetSummaries(saved, binding) {
  // A malformed private list must not disable the deployment's ordinary
  // lifecycle (in particular, the operator must still be able to stop it).
  let presets
  try { presets = presetsOf(saved) } catch { return [] }
  return presets.map(item => ({ name: item.name, updatedAt: item.updatedAt,
    ...presetCapacity(item.capacity ?? {}),
    ...(binding && item.binding !== binding ? { stale: true } : {}) }))
}

export function presetCapacity({ contextMode, context, contextWindow = context, parallel, poolTokens, defaultMaxTokens } = {}) {
  const summary = contextMode === 'auto' ? { contextMode } : {}
  if (contextMode === 'auto') contextWindow = undefined
  for (const [key, value] of Object.entries({ contextWindow, parallel, poolTokens, defaultMaxTokens })) {
    if (Number.isSafeInteger(value) && value > 0) summary[key] = value
  }
  return summary
}

export function selectedPreset(saved, { action, name, updatedAt }) {
  const preset = presetsOf(saved).find(item => item.name === name)
  if (!preset && action !== 'save-preset') throw launchError('此部署没有该启动预设。', 'UNKNOWN_LAUNCH_PRESET', 404)
  if (preset?.updatedAt !== updatedAt) throw stale()
  return preset
}

// The named snapshots travel with the ordinary launch profile through the
// catalog's atomic remove/restore transaction, but never enter its draft.
export function changePreset(saved, body, binding, config) {
  const previous = selectedPreset(saved, body)
  const presets = [...presetsOf(saved)]
  if (!config) presets.splice(presets.indexOf(previous), 1)
  else {
    if (!previous && presets.length >= MAX_PRESETS) throw launchError(`每个部署最多保存 ${MAX_PRESETS} 个启动预设。`, 'INVALID_LAUNCH_PRESET')
    // Keep a high-water mark even after deletion so a rapid delete/recreate
    // cannot accidentally authorize a start from an old dropdown selection.
    const at = Math.max(Date.now(), (Date.parse(saved.presetUpdatedAt) || 0) + 1, (Date.parse(previous?.updatedAt) || 0) + 1)
    saved.presetUpdatedAt = new Date(at).toISOString()
    const next = { name: body.name, updatedAt: saved.presetUpdatedAt, binding, ...config }
    if (previous) presets[presets.indexOf(previous)] = next
    else presets.push(next)
  }
  saved.presets = presets
}

// Treat persisted drafts just like HTTP input. The fixed adapter additionally
// validates cross-field constraints and the precise forms of its extra flags.
export function validatePresetDraft(fields, { values, extraArgs, laneContexts }) {
  if (!values || typeof values !== 'object' || Array.isArray(values) || !Array.isArray(extraArgs) || !Array.isArray(laneContexts)) throw invalid()
  validateExtraArguments(extraArgs)
  if (extraArgs.some(arg => secretText.test(arg) || arg.startsWith('-') && credential.test(arg))) throw invalid()
  const allowed = new Map(fields.map(field => [field.key, field]))
  for (const [key, value] of Object.entries(values)) {
    const field = allowed.get(key)
    if (!field || !publicRecipeField(key) || !['number', 'string', 'boolean'].includes(typeof value) ||
        typeof value === 'string' && (secretText.test(value) || /[\x00-\x1f\x7f]/.test(value))) throw invalid()
    if (field.readonly || field.allowAuto && value === 'auto' || field.optional && value === '') continue
    if (['CONTEXT', 'PARALLEL', 'POOL_TOKENS', 'MAX_TOKENS'].includes(key) && (!Number.isSafeInteger(value) || value <= 0)) throw invalid()
    if (field.type === 'integer' || field.type === 'number') {
      if (value === 0 && field.zeroOk) continue
      if (!Number.isFinite(value) || field.type === 'integer' && !Number.isSafeInteger(value) ||
          value < field.min || value > field.max || field.step && Math.abs(value / field.step - Math.round(value / field.step)) > 1e-9) throw invalid()
    } else if (field.type === 'boolean' && typeof value !== 'boolean' || field.type === 'string' && typeof value !== 'string' ||
        field.type === 'select' && !field.choices?.includes(value)) throw invalid()
  }
}
