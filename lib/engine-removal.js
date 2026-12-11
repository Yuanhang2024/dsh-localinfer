import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { LocalInferAssetError, markRuntimePackageUnavailable } from './asset-management.js'
import { backendFor } from './backends.js'
import { tokenizeLaunchScript } from './launch-script.js'

const MAX_RUNTIME_IDS = 64
const MAX_PROFILES = 128
const MAX_CHALLENGES = 64
const CONFIRMATION_TTL_MS = 90_000
const RUNTIME_ID = /^[a-z0-9][a-z0-9_.-]{0,95}$/
const TOKEN = /^[a-f0-9]{64}$/
const BUSY_MODEL = new Set(['running', 'starting', 'stopping', 'converting', 'loading'])

const fail = (message, code, status = 409, details) => { throw new LocalInferAssetError(message, code, status, details) }
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const engineType = model => model.engineType ?? 'ninfer'
const localProfile = model => model.connectMode !== 'endpoint' && !model.deploymentId && (model.nodeId ?? 'local') === 'local'
const weightKind = row => row.kind === 'weight' || row.kind === 'shard'

function requestFor(input, action) {
  const allowed = ['action', 'backendId', 'runtimeIds', 'includeModels', ...(action === 'remove' ? ['confirmation'] : [])]
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !allowed.includes(key)) || (input.action !== undefined && input.action !== action) || typeof input.backendId !== 'string' || input.backendId.length > 48) {
    fail('无效的引擎管理请求。', 'INVALID_ENGINE_REMOVAL', 400)
  }
  const { backendId, runtimeIds = [], includeModels = false, confirmation } = input
  backendFor(backendId)
  if (!Array.isArray(runtimeIds) || runtimeIds.length > MAX_RUNTIME_IDS || runtimeIds.some(id => typeof id !== 'string' || !RUNTIME_ID.test(id)) || new Set(runtimeIds).size !== runtimeIds.length || typeof includeModels !== 'boolean') {
    fail('请选择有效且不重复的运行时标识。', 'INVALID_ENGINE_SELECTION', 400)
  }
  if (action === 'remove' && (!runtimeIds.length || !TOKEN.test(typeof confirmation === 'string' ? confirmation : ''))) {
    fail('引擎移除需要明确选择和当前界面确认。', 'ENGINE_CONFIRMATION_REQUIRED', 400)
  }
  return { backendId, runtimeIds: [...runtimeIds].sort(compare), includeModels, confirmation }
}

function pathAliases(path) {
  if (typeof path !== 'string' || path.length > 4096 || !isAbsolute(path) || /[\x00-\x1f\x7f]/.test(path)) return []
  const names = [resolve(path)]
  try { names.push(realpathSync.native(path)) } catch {}
  return names
}

function existingFile(path) {
  try { return Boolean(path && statSync(path).isFile()) }
  catch (error) { return !['ENOENT', 'ENOTDIR'].includes(error.code) }
}

function builtinPath(settings, backendId) {
  if (backendId === 'ninfer') return settings.enginePath
  if (backendId === 'llamacpp') return settings.llamaEnginePath
  return null
}

function hasDeploymentPlan(manager, backendId) {
  try {
    const plan = manager.deployments?.plan?.()
    return (plan?.models ?? []).some(row => {
      const engine = row.backendId ?? (/TensorFold/i.test(row.engine ?? '') ? 'tensorfold' : row.engineType)
      return engine === backendId
    })
  } catch { return false }
}

function stateFor(manager, model) {
  const state = manager.runtime?.get(model.id)
  if (manager.conversions?.has(model.id)) return { status: 'converting', busy: true, loaded: state?.loadedModel }
  const busy = Boolean(state && (state.child || state.remotePID || state.inflight > 0 || BUSY_MODEL.has(state.status)))
  return { status: state?.status ?? 'stopped', busy, loaded: state?.loadedModel }
}

function runtimeBindings(runtimePaths, model, settings, { effective = true, loaded = false } = {}) {
  const explicitPath = pathAliases(model.enginePath)
  const currentPath = explicitPath.length || model.engineRuntimeId || !effective || !localProfile(model) ? explicitPath : pathAliases(builtinPath(settings, engineType(model)))
  const observed = loaded ? [...pathAliases(model.resolvedEnginePath), ...pathAliases(model.resolvedRuntime?.path)] : []
  const refs = new Map()
  for (const { record, paths } of runtimePaths) {
    const runtimeId = model.engineRuntimeId === record.id
    const enginePath = explicitPath.some(path => paths.has(path))
    const implicit = !enginePath && engineType(model) === record.backendId && currentPath.some(path => paths.has(path))
    if (runtimeId || enginePath || implicit || loaded && (model.resolvedRuntime?.id === record.id || observed.some(path => paths.has(path)))) {
      refs.set(record.id, { runtimeId, enginePath, implicit, effective: runtimeId || !model.engineRuntimeId && (enginePath || implicit) })
    }
  }
  return refs
}

function profileDisposition(profile, selectedIds, eligibleRuntimeIds, includeModels, catalog) {
  const affected = [...profile.refs].some(([id]) => selectedIds.has(id))
  const removedBindings = [...profile.refs].filter(([id, ref]) => selectedIds.has(id) && eligibleRuntimeIds.has(id) && (ref.runtimeId || ref.enginePath))
  const detach = affected && profile.canDetach && removedBindings.length > 0
  const removesEffectiveRuntime = detach && removedBindings.some(([, ref]) => ref.effective)
  const primary = catalog?.assets.filter(row => row.primary && weightKind(row)) ?? []
  const entireGroupEligible = primary.some(row => row.eligible) && primary.every(row => !row.exists || row.eligible)
  const assets = (catalog?.assets ?? []).map(row => {
    const selected = includeModels && removesEffectiveRuntime && entireGroupEligible && row.primary && weightKind(row) && row.eligible
    let retainedReason = row.reason
    if (!selected && row.eligible && includeModels && affected) {
      retainedReason = !row.primary || !weightKind(row) ? '保留辅助文件或独立来源文件。' : !entireGroupEligible ? '需保留有受保护或共用分片的整组权重。' : null
    }
    return { ...row, selected, ...(retainedReason ? { reason: retainedReason } : {}) }
  })
  let profileAction = 'none'
  if (affected) profileAction = !detach ? 'blocked' : assets.some(row => row.selected) ? 'archive-if-missing' : 'detach'
  return {
    id: profile.model.id, name: profile.model.name ?? profile.model.id, status: profile.status,
    runtimeIds: [...profile.refs.keys()].sort(compare), affected, profileAction, assets,
    ...(catalog?.reason ? { reason: catalog.reason } : {}),
  }
}

/** The engine plan and the standalone asset API share file, containment and reference checks. */
export class LocalInferEngineRemoval {
  #challenges = new Map()

  constructor({ store, manager, assets, pendingActivities = () => [] }) {
    if (!store?.value || !manager || typeof assets?.planEngineBatch !== 'function' || typeof pendingActivities !== 'function') throw new TypeError('Engine removal requires its config, manager and asset service')
    this.store = store
    this.manager = manager
    this.assets = assets
    this.pendingActivities = pendingActivities
  }

  inspect(input) {
    const request = requestFor(input, 'inspect')
    const plan = this.#plan(request)
    if (!plan.selection) return plan.view
    const now = Date.now()
    for (const [token, challenge] of this.#challenges) if (challenge.expires <= now) this.#challenges.delete(token)
    if (this.#challenges.size >= MAX_CHALLENGES) this.#challenges.delete(this.#challenges.keys().next().value)
    const token = randomBytes(32).toString('hex')
    const expires = now + CONFIRMATION_TTL_MS
    this.#challenges.set(token, { expires, revision: this.store.value.revision, request: digest([request.backendId, request.runtimeIds, request.includeModels]), fingerprint: plan.fingerprint })
    return { ...plan.view, confirmation: { token, expiresAt: new Date(expires).toISOString(), runtimeIds: request.runtimeIds, includeModels: request.includeModels } }
  }

  async remove(input) {
    const request = requestFor(input, 'remove')
    const execute = () => this.#remove(request)
    const registry = this.manager.runtimes
    const guarded = () => typeof registry?.serial === 'function' ? registry.serial(execute) : execute()
    return typeof this.manager.serial === 'function' ? this.manager.serial(guarded) : guarded()
  }

  #registered() {
    const records = this.store.value.runtimes ?? []
    if (!Array.isArray(records) || records.length > MAX_RUNTIME_IDS) fail('无法验证运行时登记清单。', 'ENGINE_REMOVAL_LIMIT')
    const status = new Map((this.manager.runtimes?.list?.() ?? records).map(row => [row.id, row.status]))
    return records.map(record => ({ record, status: status.get(record.id) ?? 'unavailable', paths: new Set([...pathAliases(record.path), ...pathAliases(record.file?.realPath)]) }))
  }

  #canHide(backendId, remaining, modelRows, settings) {
    if (remaining.some(row => row.status === 'ready') || existingFile(builtinPath(settings, backendId))) return false
    return !modelRows.some(model => engineType(model) === backendId && (!localProfile(model) || existingFile(model.enginePath)))
  }

  #plan(request) {
    const { backendId, runtimeIds, includeModels } = request
    const value = this.store.value
    const settings = value.settings ?? {}
    const blockers = []
    const backend = backendFor(backendId)
    const registered = this.#registered().filter(({ record }) => record.backendId === backendId)
    const selectedIds = new Set(runtimeIds)
    const knownIds = new Set(registered.map(({ record }) => record.id))
    if (runtimeIds.some(id => !knownIds.has(id))) fail('所选运行时不属于此引擎。', 'UNKNOWN_ENGINE_RUNTIME', 404)
    const hasDeploymentScope = backend.management === 'local-and-deployment' && (
      (value.models ?? []).some(model => engineType(model) === backendId && !localProfile(model)) || hasDeploymentPlan(this.manager, backendId)
    )
    if (backend.endpointOnly) blockers.push({ code: 'DEPLOYMENT_MANAGED_BACKEND', message: '此引擎由部署或外部端点管理。' })
    const pending = this.pendingActivities(backendId)
    if (pending === true || Array.isArray(pending) && pending.length > 0) blockers.push({ code: 'ENGINE_ACTIVITY_PENDING', message: '此引擎仍有安装、编译或登记任务。' })
    if (this.manager.scanPromise) blockers.push({ code: 'MODEL_SCAN_PENDING', message: '模型扫描正在运行，请等待完成。' })

    const profiles = [], references = new Map(), detachments = new Map()
    const addReference = (runtimeId, owner) => {
      if (!references.has(runtimeId)) references.set(runtimeId, [])
      const rows = references.get(runtimeId)
      if (rows.length >= 1024) fail('引擎的引用清单过大。', 'ENGINE_REMOVAL_LIMIT')
      rows.push(owner)
    }
    const knownModels = new Set()
    for (const [type, models] of [['model', value.models ?? []], ['archive', value.archivedModels ?? []]]) {
      for (const model of models) {
        knownModels.add(model.id)
        const refs = runtimeBindings(registered, model, settings)
        const state = stateFor(this.manager, model)
        const canDetach = type === 'model' && localProfile(model) && !state.busy && engineType(model) === backendId
        const status = type === 'archive' ? 'archived' : state.status
        for (const [id, ref] of refs) {
          addReference(id, { type, modelId: model.id, name: model.name ?? model.id, status })
          if (!canDetach || ref.implicit || !ref.runtimeId && !ref.enginePath) continue
          if (!detachments.has(id)) detachments.set(id, new Map())
          detachments.get(id).set(model.id, ref)
        }
        for (const preset of model.launchPresets ?? []) {
          const patched = runtimeBindings(registered, preset.patch ?? {}, settings, { effective: false })
          const executable = typeof preset.script === 'string' ? tokenizeLaunchScript(preset.script)[0] : undefined
          const scripted = runtimeBindings(registered, { enginePath: executable }, settings, { effective: false })
          for (const id of new Set([...patched.keys(), ...scripted.keys()])) addReference(id, { type: 'preset', modelId: model.id, name: preset.name, status })
        }
        if (state.busy && state.loaded) {
          for (const [id, ref] of runtimeBindings(registered, state.loaded, settings, { loaded: true })) {
            addReference(id, { type: 'loaded', modelId: model.id, name: model.name ?? model.id, status })
            if (!refs.has(id)) refs.set(id, ref)
          }
        }
        if (engineType(model) !== backendId && !refs.size) continue
        if (profiles.length >= MAX_PROFILES) fail('关联的模型配置过多，无法完整预览。', 'ENGINE_REMOVAL_LIMIT')
        profiles.push({ model, refs, canDetach, status })
      }
    }
    for (const [id, state] of this.manager.runtime ?? []) {
      if (knownModels.has(id) || !state.loadedModel || !stateFor(this.manager, { id }).busy) continue
      for (const runtimeId of runtimeBindings(registered, state.loadedModel, settings, { loaded: true }).keys()) {
        addReference(runtimeId, { type: 'loaded', modelId: id, name: state.loadedModel.name ?? id, status: state.status })
      }
    }
    const targets = [
      ...registered.map(({ record }) => ({ kind: 'runtime', id: record.id })),
      ...profiles.map(({ model }) => ({ kind: 'model', id: model.id })),
    ]
    const batch = this.assets.planEngineBatch(targets, detachments)
    const catalogs = new Map(batch.catalogs.map(catalog => [`${catalog.kind}:${catalog.id}`, catalog]))
    const runtimes = registered.map(({ record, status }) => {
      const catalog = catalogs.get(`runtime:${record.id}`)
      const picked = selectedIds.has(record.id)
      const packageAsset = catalog.assets.find(asset => asset.kind === 'runtime-package')
      const eligible = !backend.endpointOnly && packageAsset?.eligible === true
      const reason = eligible ? null : packageAsset?.reason ?? catalog.assets[0]?.reason ?? catalog.reason ?? '运行时没有可验证的本机包。'
      const owners = references.get(record.id) ?? []
      return {
        id: record.id, name: record.name ?? record.id, path: packageAsset?.path ?? record.path, status, selected: picked, eligible, reason,
        boundModelIds: [...new Set(owners.map(owner => owner.modelId))].sort(compare), references: owners,
        assets: catalog.assets.map(asset => ({ ...asset, selected: picked && eligible && asset.id === packageAsset.id })),
      }
    }).sort((a, b) => compare(a.id, b.id))
    if (hasDeploymentScope && !backend.endpointOnly && !runtimes.some(runtime => runtime.eligible)) {
      blockers.push({ code: 'DEPLOYMENT_MANAGED_BACKEND', message: '部署和外部端点由各自的服务管理。当前没有可移除的本机运行时。' })
    }
    for (const runtime of runtimes) {
      if (runtime.selected && !runtime.eligible) blockers.push({ code: 'RUNTIME_NOT_ELIGIBLE', runtimeId: runtime.id, message: runtime.reason })
    }
    const eligibleRuntimeIds = new Set(runtimes.filter(runtime => runtime.eligible).map(runtime => runtime.id))
    const models = profiles.map(profile => profileDisposition(profile, selectedIds, eligibleRuntimeIds, includeModels, catalogs.get(`model:${profile.model.id}`))).sort((a, b) => compare(a.id, b.id))
    const runtimeAssets = runtimes.flatMap(runtime => runtime.assets.filter(asset => asset.selected).map(asset => ({ ...asset, recordId: runtime.id })))
    const modelAssets = models.flatMap(model => model.assets.filter(asset => asset.selected).map(asset => ({ ...asset, recordId: model.id })))
    if (runtimeAssets.length + modelAssets.length > 256) blockers.push({ code: 'ENGINE_REMOVAL_LIMIT', message: '一次确认最多可移除 256 项文件或运行时包。' })
    const afterModels = (value.models ?? []).map(model => this.#detach(model, runtimeIds, detachments))
    const remaining = registered.filter(({ record }) => !selectedIds.has(record.id))
    const hideBackend = Boolean(runtimeIds.length && !blockers.length && !hasDeploymentScope && this.#canHide(backendId, remaining, afterModels, settings))
    const view = { backendId, runtimes, models, blockers, hideBackend, hiddenBackend: (settings.hiddenBackends ?? []).includes(backendId) }
    const selection = runtimeIds.length && !blockers.length ? batch.select([...runtimeAssets, ...modelAssets].map(asset => asset.id)) : null
    const fingerprint = selection ? digest([backendId, runtimeIds, includeModels, view, selection.fingerprint]) : null
    return { view, selection, fingerprint, runtimeAssets, modelAssets, detachments }
  }

  #detach(model, removedIds, detachments) {
    let runtimeId = false, enginePath = false, effective = false
    for (const id of removedIds) {
      const effect = detachments.get(id)?.get(model.id)
      runtimeId ||= effect?.runtimeId === true
      enginePath ||= effect?.enginePath === true
      effective ||= effect?.effective === true
    }
    if (!runtimeId && !enginePath) return model
    return { ...model, ...(runtimeId ? { engineRuntimeId: '' } : {}), ...(enginePath ? { enginePath: '' } : {}), ...(effective ? { enabled: false } : {}) }
  }

  #remove(request) {
    const challenge = this.#challenges.get(request.confirmation)
    this.#challenges.delete(request.confirmation)
    const requestFingerprint = digest([request.backendId, request.runtimeIds, request.includeModels])
    if (!challenge || challenge.expires <= Date.now() || challenge.revision !== this.store.value.revision || challenge.request !== requestFingerprint) {
      fail('引擎移除确认已失效，请重新检查并确认。', 'ENGINE_CONFIRMATION_STALE')
    }
    const plan = this.#plan(request)
    if (!plan.selection || plan.fingerprint !== challenge.fingerprint) fail('引擎、模型引用或已选文件有变化，请重新确认。', 'ENGINE_CONFIRMATION_STALE', 409, { blockers: plan.view.blockers })
    const receipt = { id: randomUUID(), backendId: request.backendId, at: new Date().toISOString(), status: 'failed', items: [], profiles: [], hiddenBackend: plan.view.hiddenBackend }
    const selected = new Set(request.runtimeIds)
    const skipped = (asset, reason) => ({ id: asset.id, recordId: asset.recordId, path: asset.path, status: 'skipped', reason })
    try {
      // After a process crash, an incomplete uninstall must not leave a ready runtime record.
      this.store.update(value => {
        for (const runtime of value.runtimes ?? []) if (selected.has(runtime.id)) markRuntimePackageUnavailable(runtime)
      })
    } catch (error) {
      receipt.configError = '无法保存运行时移除状态。'
      receipt.items = [...plan.runtimeAssets, ...plan.modelAssets].map(asset => skipped(asset, receipt.configError))
      receipt.profiles = plan.view.models.filter(row => row.affected).map(row => ({ id: row.id, action: 'retained' }))
      return this.#finish(request, receipt, plan.view)
    }

    const removedIds = []
    const deletedWeights = new Map()
    let changes = 0
    for (const asset of plan.runtimeAssets) {
      const { item, changes: count } = plan.selection.remove(asset.id)
      receipt.items.push(item)
      changes += count
      if (item.status === 'deleted') removedIds.push(asset.recordId)
    }
    const runtimeComplete = removedIds.length === selected.size
    for (const asset of plan.modelAssets) {
      if (!runtimeComplete) {
        receipt.items.push(skipped(asset, '运行时包尚未全部移除，已保留模型权重。'))
        continue
      }
      const { item, changes: count } = plan.selection.remove(asset.id)
      receipt.items.push(item)
      changes += count
      if (item.status === 'deleted') {
        if (!deletedWeights.has(asset.recordId)) deletedWeights.set(asset.recordId, [])
        deletedWeights.get(asset.recordId).push(asset.id)
      }
    }
    const complete = runtimeComplete && receipt.items.every(item => item.status === 'deleted')
    const outcomes = new Map()
    if (removedIds.length) {
      try {
        this.store.update(value => {
          const archives = [...value.archivedModels ?? []]
          value.models = (value.models ?? []).flatMap(model => {
            const detached = this.#detach(model, removedIds, plan.detachments)
            if (detached === model) return [model]
            const deleted = deletedWeights.get(model.id)
            if (!deleted?.length) {
              outcomes.set(model.id, 'detached')
              return [detached]
            }
            archives.push({ ...detached, archivedAt: receipt.at, archiveReason: 'engine-removal-model-files', archiveEvidence: { receiptId: receipt.id, runtimeIds: removedIds, deletedAssetIds: deleted }, restorable: true })
            outcomes.set(model.id, 'archived')
            return []
          })
          value.archivedModels = archives
          value.runtimes = (value.runtimes ?? []).filter(runtime => !removedIds.includes(runtime.id))
          if (complete && plan.view.hideBackend) value.settings.hiddenBackends = [...new Set([...(value.settings.hiddenBackends ?? []), request.backendId])]
        })
      } catch (error) {
        outcomes.clear()
        receipt.configError = '文件移除后无法保存模型与运行时登记的最终状态。'
      }
    }
    receipt.profiles = plan.view.models.filter(row => row.affected).map(row => ({ id: row.id, action: outcomes.get(row.id) ?? 'retained' }))
    receipt.hiddenBackend = (this.store.value.settings?.hiddenBackends ?? []).includes(request.backendId)
    receipt.status = complete && !receipt.configError ? 'removed' : changes ? 'partial' : 'failed'
    return this.#finish(request, receipt, plan.view)
  }

  #finish(request, receipt, previous) {
    try {
      for (const item of receipt.items) this.manager.log?.(null, 'LocalInfer engine removal ' + JSON.stringify({ receiptId: receipt.id, backendId: receipt.backendId, ...item }))
      this.manager.log?.(null, 'LocalInfer engine removal ' + JSON.stringify({ receiptId: receipt.id, backendId: receipt.backendId, status: receipt.status, profiles: receipt.profiles, hiddenBackend: receipt.hiddenBackend, configError: receipt.configError }))
    } catch { receipt.logError = '无法写入完整的引擎移除回执。' }
    this.manager.artifactCache?.clear()
    try { this.manager.emit?.('catalog'); this.manager.emit?.('change') } catch {}
    let view
    try { view = this.#plan({ backendId: request.backendId, runtimeIds: [], includeModels: false }).view }
    catch { view = { ...previous, stale: true } }
    return { ...view, receipt }
  }
}
