import { createHmac, randomBytes } from 'node:crypto'
import { closeSync, constants, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { normalizeBaseUrl } from './backends.js'
import { deploymentEndpoint } from './deployment-model-defaults.js'
import { launchError, presetName } from './launch-script.js'
import { connectionModel, stalePreset } from './model-presets.js'
import { sshNodeIdentity } from './remote-bindings.js'

const invalid = () => launchError('启动偏好参数无效。', 'INVALID_LAUNCH_PREFERENCE')
const changed = () => launchError('模型或启动偏好已变化，请刷新后重新选择。', 'LAUNCH_PREFERENCE_STALE', 409)
const unavailable = () => launchError('启动偏好存储不可用，请检查本地配置目录。', 'LAUNCH_PREFERENCE_STORAGE', 503)
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const exact = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
const opaque = (store, data) => createHmac('sha256', store.token ?? store.dataDir)
  .update('launch-preferences\0').update(JSON.stringify(data)).digest('hex')
const MAX_BYTES = 4 * 1024 * 1024
const privateLabel = /(?:\bbearer\s|(?:api[-_]?key|password|secret|token)\s*[:=]|:\/\/|(?:^|\s)(?:--[a-z]|(?:[a-z]:|~|\.{1,2})?[\\/]\S))/i

// Keep references, not preset snapshots. In particular an overwritten or deleted
// preset must remain visibly stale; never resolve a saved choice by name alone.
function choiceOf(value) {
  if (exact(value, ['mode']) && ['auto', 'manual'].includes(value.mode)) return { mode: value.mode }
  if (!exact(value, ['mode', 'name', 'updatedAt']) || value.mode !== 'preset' ||
      presetName(value.name) !== value.name || privateLabel.test(value.name) ||
      typeof value.updatedAt !== 'string' || !/^[\dT:.+Z-]{10,40}$/.test(value.updatedAt) || !Number.isFinite(Date.parse(value.updatedAt))) throw invalid()
  return { mode: 'preset', name: value.name, updatedAt: value.updatedAt }
}

function readPreferences(store) {
  try {
    const path = join(realpathSync(store.dataDir), 'launch-preferences.json')
    const info = lstatSync(path, { throwIfNoEntry: false })
    if (!info) return { path, entries: {} }
    if (!info.isFile() || info.nlink !== 1 || info.size > MAX_BYTES) throw unavailable()
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    let data
    try { data = JSON.parse(readFileSync(fd, 'utf8')) } finally { closeSync(fd) }
    if (!exact(data, ['version', 'entries']) || data.version !== 1 || !object(data.entries)) throw unavailable()
    for (const [key, item] of Object.entries(data.entries)) {
      if (!/^[a-f0-9]{64}$/.test(key) || !exact(item, ['serial', 'last', 'default']) ||
          typeof item.serial !== 'string' || !/^[a-f0-9]{32}$/.test(item.serial)) throw unavailable()
      if (item.last !== null) choiceOf(item.last)
      if (item.default !== null) choiceOf(item.default)
    }
    return { path, entries: data.entries }
  } catch { throw unavailable() } // Neither disclose a path nor overwrite a damaged file.
}

function savePreferences({ path, entries }, key, item) {
  const temporary = `${path}.${item.serial}.tmp`
  let created = false
  try {
    const data = JSON.stringify({ version: 1, entries: { ...entries, [key]: item } })
    if (Buffer.byteLength(data) > MAX_BYTES) throw unavailable()
    const fd = openSync(temporary, 'wx', 0o600)
    created = true
    try { writeFileSync(fd, data) } finally { closeSync(fd) }
    renameSync(temporary, path)
  } catch {
    if (created) try { unlinkSync(temporary) } catch { /* Preserve the write failure. */ }
    throw unavailable()
  }
}

// One local read per synchronous status batch, including failures. Don't keep a
// plan or preferences from another request (or a previous Host installation).
const preferences = new WeakMap(), plans = new WeakMap()
function batch(cache, owner, read) {
  if (!cache.has(owner)) {
    cache.set(owner, null)
    queueMicrotask(() => cache.delete(owner))
    cache.set(owner, read())
  }
  return cache.get(owner)
}

// Bind a card to the actual weight or service, not to the mutable options,
// display name, API key, or the spelling of legacy defaults.
function modelIdentity(store, row) {
  const nodeId = row.nodeId ?? 'local'
  const node = nodeId === 'local' ? null : store.value?.nodes?.find(item => item.id === nodeId)
  if (nodeId !== 'local' && !node) throw changed()
  if (row.remoteBinding && (node?.kind !== 'ssh' || sshNodeIdentity(node) !== row.remoteBinding.connection)) throw changed()
  const address = row.baseUrl || node?.baseURL
  const binding = connectionModel(row)
    ? ['endpoint', normalizeBaseUrl(address), row.remoteModelId || row.id]
    : ['managed', row.artifactPath || row.modelPath || row.sourcePath || '', row.remoteBinding?.connection, row.remoteBinding?.runtimeId]
  if (node?.baseURL && row.baseUrl && normalizeBaseUrl(node.baseURL) !== normalizeBaseUrl(row.baseUrl)) throw changed()
  return opaque(store, ['model', row.id, row.engineType ?? 'ninfer', nodeId, binding])
}

function targetOf(manager, deployments, scope, id, writing = false) {
  if (!['model', 'deployment'].includes(scope) || typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}$/.test(id)) throw invalid()
  if (manager.closed) throw changed()
  const { store } = manager
  if (scope === 'model') {
    let row
    try { row = manager.model(id) } catch { /* Do not echo request or private configuration. */ }
    if (!row) throw launchError('模型不存在或已移除。', 'UNKNOWN_MODEL', 404)
    if (row.id !== id || row.deploymentId || row.nodeId?.startsWith('deployment-')) throw changed()
    return { key: modelIdentity(store, row), row }
  }
  if (!deployments || deployments.manager && deployments.manager !== manager) throw changed()
  let plan
  try { plan = writing ? deployments.plan() : batch(plans, deployments, () => deployments.plan()) }
  catch { throw launchError('部署清单不可用。', 'DEPLOYMENT_NOT_CONFIGURED', 409) }
  const row = plan?.models.find(item => item.id === id)
  if (!row) throw launchError('部署清单中没有此模型。', 'DEPLOYMENT_NOT_FOUND', 404)
  const { catalog } = deployments
  catalog.assertActive(id)
  // Full binding verification can inspect local upgrade files. It belongs on
  // edits, not the status loop, and never invokes controllers or probes nodes.
  if (writing && catalog.binding(plan, row).problem) throw changed()
  const catalogKey = catalog.key(id)
  const generation = store.value?.deploymentCatalog?.[catalogKey]?.generation
  const key = opaque(store, [scope, id, catalogKey, generation, plan.generation, row.repo, row.revision,
    deploymentEndpoint(row), row.remoteModelId ?? id])
  return { key, row }
}

function view(store, { key }, item) {
  const revision = opaque(store, ['revision', key, item])
  return { identity: key, revision, last: item?.last ? { ...item.last } : null, default: item?.default ? { ...item.default } : null }
}

// A placeholder, removed model or unreadable preference file must not take down
// the status response. null is unavailable, distinct from a valid empty choice.
export function launchPreference(manager, deployments, scope, id) {
  try {
    const target = targetOf(manager, deployments, scope, id)
    const state = batch(preferences, manager.store, () => readPreferences(manager.store))
    return state && view(manager.store, target, state.entries[target.key])
  } catch { return null }
}

function checkPreset(store, deployments, scope, row, choice) {
  const presets = scope === 'model' ? row.launchPresets : deployments.launchEditor.saved(row)?.presets
  const matches = Array.isArray(presets) ? presets.filter(item => item?.name === choice.name) : []
  if (!matches.length) throw launchError('此模型没有该启动预设。', 'UNKNOWN_LAUNCH_PRESET', 404)
  const [preset] = matches
  if (matches.length !== 1 || preset.stale || preset.updatedAt !== choice.updatedAt ||
      scope === 'model' && connectionModel(row) !== (preset.kind === 'connection')) throw stalePreset()
  // A free-form preset label must not double as a copy of a saved credential.
  const profile = scope === 'model' ? row : store.value?.models?.find(model => model.deploymentId === row.id)
  const nodeId = scope === 'model' ? row.nodeId : 'deployment-' + row.id
  const node = store.value?.nodes?.find(item => item.id === nodeId)
  const credentials = [store.token, row.apiKey, profile?.apiKey, profile?.options?.['api-key'], node?.apiKey]
  if (credentials.some(key => key && (choice.name === key || key.length >= 6 && choice.name.includes(key)))) throw invalid()
}

export async function editLaunchPreference(manager, deployments, body) {
  const clear = body?.action === 'clear-default'
  if (!exact(body, ['scope', 'id', 'action', 'revision', ...(clear ? [] : ['choice'])]) ||
      !['select', 'set-default', 'clear-default'].includes(body.action) || typeof body.revision !== 'string' || !body.revision) throw invalid()
  const { scope, id, action, revision } = body, { store } = manager
  const choice = clear ? null : choiceOf(body.choice)
  // No await between the fresh read, per-target CAS and atomic replace. This is
  // independent of ConfigStore.update, which replaces every in-flight model.
  preferences.delete(store)
  plans.delete(deployments)
  const target = targetOf(manager, deployments, scope, id, true)
  const state = readPreferences(store), current = view(store, target, state.entries[target.key])
  if (revision !== current.revision) throw changed()
  if (choice?.mode === 'preset') checkPreset(store, deployments, scope, target.row, choice)
  const item = { serial: randomBytes(16).toString('hex'), last: current.last, default: current.default }
  if (action === 'select') item.last = choice
  else item.default = choice
  savePreferences(state, target.key, item)
  return { ok: true, id, scope, preference: view(store, target, item) }
}
