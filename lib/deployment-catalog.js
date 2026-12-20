import { createHash, createHmac, randomUUID } from 'node:crypto'
import { normalizeBaseUrl } from './backends.js'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const conflict = (message, code = 'DEPLOYMENT_CATALOG_CONFLICT') => Object.assign(new Error(message), { code, status: 409 })
const changed = () => conflict('部署清单或登记已变化，请刷新后重新确认。', 'DEPLOYMENT_CATALOG_CHANGED')
const removedError = () => conflict('此部署登记已删除，请先在多机部署中恢复。', 'DEPLOYMENT_REMOVED')
const working = new Set(['starting', 'stopping', 'testing', 'syncing', 'verifying', 'downloading', 'provisioning'])
const endpoint = value => { try { return normalizeBaseUrl(value) } catch { return null } }
const sameService = (model, url, served) => Boolean(url && model?.connectMode === 'endpoint' &&
  endpoint(model.baseUrl) === url && model.remoteModelId === served)
const savedLaunch = (state, id) => Object.hasOwn(state.deploymentLaunchProfiles ?? {}, id) ? state.deploymentLaunchProfiles[id] : undefined

/** The private overlay lives in the same atomic ConfigStore transaction as the endpoint and launch preferences.
 * The operator plan remains authoritative, including its weight protections while an entry is removed. */
export class DeploymentCatalog {
  constructor(deployments) {
    this.deployments = deployments
    this.manager = deployments.manager
    this.store = this.manager?.store
    this.secret = this.store?.token ?? randomUUID()
    this.pending = new Map()
  }

  get config() { return this.store?.value ?? this.manager?.config ?? {} }
  key(id) { return digest([this.deployments.planPath, id]) }
  removed(id) { return this.config.deploymentCatalog?.[this.key(id)]?.removed }
  assertActive(id) { if (this.removed(id)) throw removedError() }

  // Cover the asynchronous window before a controller, preview or save has created a job record.
  async run(id, action, operation) {
    if (action !== 'restore') this.assertActive(id)
    if (this.pending.has(id)) throw conflict('此部署正在执行其他操作，请稍后重试。', 'DEPLOYMENT_BUSY')
    this.pending.set(id, action)
    try { return await operation() } finally { this.pending.delete(id) }
  }

  binding(plan, input) {
    const { id } = input, state = this.config, key = this.key(id)
    const { row, upgrade, superseded } = this.deployments.effectiveRow(plan, input)
    const identity = digest([key, input, row, upgrade])
    const entry = state.deploymentCatalog?.[key] ?? {}, removed = entry.removed
    // An opt-out belongs to a particular plan, never to a reused deployment id.
    const stopWithPlugin = entry.keepRunning !== identity
    const url = endpoint(row.endpoint ?? `http://127.0.0.1:${row.port}`), served = row.remoteModelId ?? id
    const nodeId = 'deployment-' + id, node = state.nodes?.find(item => item.id === nodeId)
    const authority = digest([node?.id, node?.kind, endpoint(node?.baseURL)])
    const related = model => model.deploymentId === id || model.nodeId === nodeId || sameService(model, url, served)
    const matches = (state.models ?? []).filter(related)
    const exact = model => model?.deploymentId === id && (!model.nodeId || model.nodeId === nodeId) && sameService(model, url, served)
    const profile = matches.length === 1 && exact(matches[0]) ? matches[0] : undefined
    const launch = savedLaunch(state, id)
    const pinned = Boolean(profile && state.settings?.pinnedModelIds?.includes(profile.id) || entry.pinned === identity)
    // Include private connection settings in conflict detection without exposing an offline key verifier.
    const catalogRevision = createHmac('sha256', this.secret).update('deployment-catalog\0')
      .update(JSON.stringify([identity, entry, node, matches, launch, pinned])).digest('hex')
    let problem
    if (!this.store?.update || this.manager.closed || this.deployments.exit?.closed) problem = '部署登记存储不可用。'
    else if (!url || !served || superseded || plan.retiredModels?.some(item => item.id === id && item.repo === row.repo && item.revision === row.revision)) {
      problem = '当前清单未绑定此部署的确切版本或端点。'
    } else if ((node && endpoint(node.baseURL) !== url) || (matches.length && !profile)) {
      problem = '部署的节点、端点或模型登记不一致，请先核对绑定。'
    } else if (removed) {
      const saved = removed.profile
      if (removed.identity !== identity || removed.authority !== authority || saved && !exact(saved)) problem = '原部署的清单或端点已变化，无法安全恢复。'
      else if (matches.length || launch !== undefined || saved && [...state.models, ...(state.archivedModels ?? [])]
        .some(model => model.id === saved.id || model.port === saved.port || related(model))) {
        problem = '原登记的模型、端口或启动配置已被占用，请先处理冲突。'
      }
    }
    return { id, key, identity, authority, catalogRevision, url, served, node, profile, launch, pinned, removed, problem, related, stopWithPlugin }
  }

  inUse(binding) {
    const { id, profile, related } = binding, manager = this.manager, target = profile ?? binding.removed?.profile
    const editor = this.deployments.launchEditor
    if (editor.busy(id) || this.deployments.children.has(id) ||
      this.pending.has(id) && !['delete', 'restore'].includes(this.pending.get(id))) return '此部署有操作正在进行，请稍后重试。'
    if (target && this.isPublished?.(target.id)) return '请先从对外推理 API 的已选模型中移除此部署。'
    if (target && manager?.conversions?.has(target.id)) return '此模型正在转换。'
    const runtime = manager?.runtime ?? (target && manager?.entry ? [[target.id, manager.entry(target.id)]] : [])
    for (const [modelId, state] of runtime) {
      if (modelId !== target?.id && !(state.loadedModel && related(state.loadedModel))) continue
      if (state.inflight || state.child || state.remotePID || state.startup || !['stopped', 'error'].includes(state.status)) {
        return '模型仍在连接、运行或处理请求，请先停止并等待请求完成。'
      }
    }
  }

  describe(plan, input, { pair, live, active, controllerAlive, cleanupRequired, previous, stateMatches, progress }) {
    const binding = this.binding(plan, input)
    const { profile, pinned, catalogRevision, node } = binding
    let deleteBlocker = binding.problem ?? this.inUse(binding)
    if (!deleteBlocker) {
      if (active || controllerAlive || cleanupRequired || working.has(progress.status) || working.has(previous.status)) {
        deleteBlocker = '部署任务仍在执行或有资源待清理，请先停止任务。'
      } else if (live.endpointHealthy || ['running', 'partial'].includes(pair?.status) || ['running', 'partial'].includes(previous.status)) {
        deleteBlocker = '仍有服务或部分 Rank 在运行，请先停止部署。'
      } else if (((node || live.source === 'cluster-endpoint-model-discovery') && live.status !== 'offline') ||
        previous.status === 'unknown' || (pair ? pair.status !== 'stopped' :
          !stateMatches || previous.status !== 'stopped' || live.status !== 'offline')) {
        deleteBlocker = '尚未确认所有 Rank 和端点均已停止，请核对节点状态。'
      }
    }
    const exit = this.deployments.exit
    const policy = exit?.supports(input) && !binding.problem ? {
      stopWithPlugin: binding.stopWithPlugin, exitManaged: exit.managed(binding.identity),
    } : {}
    return { ...(profile ? { profileId: profile.id } : {}), pinned, catalogRevision, ...policy, canDelete: !deleteBlocker,
      ...(deleteBlocker ? { deleteBlocker } : {}) }
  }

  removedSummary(plan, input) {
    const { id, removed, catalogRevision, problem } = this.binding(plan, input)
    return { id, name: removed.name, removedAt: removed.removedAt, catalogRevision, canRestore: !problem,
      ...(problem ? { restoreBlocker: problem } : {}) }
  }

  assertRegistration(model) {
    for (const [key, { removed }] of Object.entries(this.config.deploymentCatalog ?? {})) {
      if (removed && key === this.key(removed.id) && (model.id === removed.profile?.id || model.deploymentId === removed.id ||
        model.nodeId === 'deployment-' + removed.id || sameService(model, removed.url, removed.served))) throw removedError()
    }
    if (model.connectMode !== 'endpoint') return
    const url = endpoint(model.baseUrl)
    const duplicate = this.config.models.some(item => item.id !== model.id && (item.deploymentId || model.deploymentId) &&
      (model.deploymentId && item.deploymentId === model.deploymentId || sameService(item, url, model.remoteModelId)))
    if (duplicate) throw conflict('此部署端点已登记，请使用已有模型。')
    if (!model.deploymentId && url) {
      let plan
      try { plan = this.deployments.plan() } catch { return } // Independent endpoints also work without an available source plan.
      if (plan.models.some(row => sameService(model, endpoint(row.endpoint ?? `http://127.0.0.1:${row.port}`), row.remoteModelId ?? row.id))) {
        throw conflict('请通过对应的部署节点登记此模型。')
      }
    }
  }

  setPinned(state, binding, pinned, profile = binding.profile) {
    if (profile) {
      const ids = new Set(state.settings.pinnedModelIds ?? [])
      if (pinned) ids.add(profile.id)
      else ids.delete(profile.id)
      state.settings.pinnedModelIds = [...ids]
    }
    state.deploymentCatalog ??= {}
    const entry = state.deploymentCatalog[binding.key] ??= {}
    if (pinned && !profile) entry.pinned = binding.identity
    else delete entry.pinned
  }

  async change(plan, row, { action, revision, stopWithPlugin }, signal) {
    const binding = this.binding(plan, row), { id } = row
    signal?.throwIfAborted()
    if (action === 'set-exit-policy') {
      if (binding.problem || binding.removed || binding.catalogRevision !== revision) throw changed()
      if (!this.deployments.exit?.supports(row)) throw conflict('该部署没有支持退出回收的托管配方。')
      if (binding.stopWithPlugin !== stopWithPlugin) {
        this.store.update(state => {
          state.deploymentCatalog ??= {}
          const entry = state.deploymentCatalog[binding.key] ??= {}
          if (stopWithPlugin) delete entry.keepRunning
          else entry.keepRunning = binding.identity
        })
        this.deployments.exit.setPolicy(binding.identity, stopWithPlugin)
        this.manager.emit?.('change')
      }
      return { ok: true, id, stopWithPlugin }
    }
    if (action === 'pin' || action === 'unpin') {
      if (binding.problem) throw conflict(binding.problem)
      const pinned = action === 'pin'
      this.store.update(state => this.setPinned(state, binding, pinned))
      this.manager.emit?.('change')
      return { ok: true, id, pinned }
    }
    const restore = action === 'restore'
    if (restore !== Boolean(binding.removed) || revision !== binding.catalogRevision) throw changed()
    const problem = binding.problem ?? this.inUse(binding)
    if (problem) throw conflict(problem)
    if (binding.node && this.manager.cluster?.probe) {
      await this.manager.cluster.probe(binding.node.id, { signal })
      signal?.throwIfAborted()
    }
    const activity = this.deployments.activityKey(id)
    const current = await this.deployments.model(row, plan, { force: true })
    const observedAt = Date.now()
    if (current.catalogRevision !== revision) throw changed()
    if (!current.canDelete) throw conflict(current.deleteBlocker)
    const commit = () => {
      signal?.throwIfAborted()
      const latest = this.deployments.plan(), input = latest.models.find(item => item.id === id)
      if (!input) throw changed()
      const checked = this.binding(latest, input)
      if (revision !== checked.catalogRevision || activity !== this.deployments.activityKey(id) || Date.now() - observedAt > 8000) throw changed()
      if (checked.node && this.deployments.live(input, {}).status !== 'offline') throw changed()
      const blocker = checked.problem ?? this.inUse(checked)
      if (blocker) throw conflict(blocker)
      const { key, identity, authority, profile, launch, removed, url, served } = checked
      this.store.update(state => {
        state.deploymentCatalog ??= {}
        // A new generation prevents replaying an earlier delete after a restore.
        const entry = state.deploymentCatalog[key] = { generation: randomUUID() }
        if (!checked.stopWithPlugin) entry.keepRunning = identity
        if (restore) {
          if (removed.profile) state.models.push(structuredClone(removed.profile))
          if (removed.launch !== undefined) state.deploymentLaunchProfiles = { ...state.deploymentLaunchProfiles, [id]: structuredClone(removed.launch) }
        } else {
          entry.removed = structuredClone({ id, name: row.name ?? id, identity, authority, removedAt: new Date().toISOString(), url, served, profile, launch })
          if (profile) state.models = state.models.filter(model => model.id !== profile.id)
          delete state.deploymentLaunchProfiles?.[id]
          this.setPinned(state, checked, false)
        }
      })
      if (profile) {
        this.manager.runtime?.delete(profile.id)
        this.manager.endpointChecks?.delete(profile.id)
      }
      const editor = this.deployments.launchEditor
      this.deployments.exit?.release(id)
      editor.previews.delete(id)
      editor.jobs.delete(id)
      editor.rankChecks.delete(id)
      this.manager.emit?.('catalog')
      this.manager.emit?.('change')
      return { ok: true, id, ...(restore ? { restored: true } : { deleted: true }) }
    }
    return this.manager.serial ? this.manager.serial(commit) : commit()
  }
}
