import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { launchPhase, safeLaunchMessage } from './launch-progress.js'

const operations = {
  model: ['start', 'start-auto', 'start-preset', 'stop', 'convert'],
  deployment: ['start', 'start-auto', 'start-preset', 'stop'],
  node: ['probe'],
}
const idPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}$/
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const timestamp = () => new Date().toISOString()
const rows = value => Array.isArray(value) ? value : []
const active = status => status === 'starting' || status === 'stopping' || status === 'converting'
const issue = (code, message, status = 409) => Object.assign(new Error(message), { code, status })
const invalid = () => issue('INVALID_OPERATION', '请提供有效的操作、目标和请求标识。', 400)
const busy = () => issue('OPERATION_BUSY', '此模型、端口或所在节点有任务正在执行，请等待完成后再操作。')
const checkOverlap = (left, right) => { for (const key of right) if (left.has(key)) throw busy() }
const stale = () => issue('OPERATION_STALE', '模型、节点或部署配置已变化，请刷新后重新确认。')
const missing = () => issue('OPERATION_STATUS_CHANGED', '无法继续确认原操作的状态，请刷新并检查实际运行状态。')
const closed = () => issue('OPERATION_CLOSED', 'LocalInfer 正在关闭，请重新检查运行状态。', 503)
const labels = {
  queued: '等待执行', waiting: '等待检查', starting: '正在启动', converting: '正在转换', probe: '正在探测节点',
  cancelling: '正在取消', cancelled: '已取消', succeeded: '已完成', failed: '操作失败',
}
const phase = stage => typeof stage === 'string' && (Object.hasOwn(labels, stage) ? labels[stage] : launchPhase(stage))

// Keep this allowlist separate from editable/manual settings. Even an unknown
// *key* (e.g. a user-defined environment variable) can contain private data.
const autoFields = {
  model: ['ctx-size', 'context', 'max-context', 'max-model-len', 'context-length', 'parallel', 'max-concurrency',
    'max-num-seqs', 'max-running', 'max-running-requests', 'n-gpu-layers', 'threads', 'threads-batch', 'batch-size',
    'ubatch-size', 'cache-ram', 'kv-capacity', 'prefill-chunk', 'num-speculative-tokens', 'gpu-memory-utilization',
    'mem-fraction-static', 'mmap', 'offline', 'kv-unified', 'no-prefix-reuse', 'device', 'load-mode', 'device-profile',
    'kv-dtype', 'backend', 'ple-io'],
  deployment: ['CONTEXT', 'PARALLEL', 'POOL_TOKENS', 'MAX_TOKENS', 'VISION', 'SESSIONS', 'TENSORFOLD_MEMORY_RESERVE_GIB',
    'MIN_AVAIL_GIB', 'FLOOR_GIB', 'FLOOR_HARD_GIB', 'SERVE_DIP_GIB', 'MEMGUARD_GIB', 'MEMGUARD_HARD_GIB', 'POST_BOOT_GIB'],
}
const enumValues = { CONTEXT: ['auto'], device: ['none'], 'load-mode': ['mmap'], 'device-profile': ['off'],
  'kv-dtype': ['bf16'], backend: ['cuda', 'mlx'], 'ple-io': ['direct'] }

function projectPlan(job, plan) {
  if (job.operation !== 'start-auto' || !plan?.values || typeof plan.values !== 'object' || Array.isArray(plan.values) ||
      plan.id !== undefined && plan.id !== job.id || plan.mode !== undefined && plan.mode !== 'auto') return
  const values = {}
  for (const key of autoFields[job.scope].slice(0, 32)) {
    if (!Object.hasOwn(plan.values, key)) continue
    let value = plan.values[key]
    if (key === 'kv-capacity' && typeof value === 'string' && /^\d{1,12}$/.test(value)) value = Number(value)
    if (Number.isFinite(value) || typeof value === 'boolean' || enumValues[key]?.includes(value)) values[key] = value
  }
  job.plan = { id: job.id, mode: 'auto', values }
}

// Neither the text nor the code of an engine/SSH failure is trustworthy. Only
// locally authored messages and the launch monitor's exact diagnostics cross
// the boundary; arbitrary result, log, progress and request fields never do.
const messages = {
  OPERATION_BUSY: busy().message, OPERATION_STALE: stale().message, OPERATION_STATUS_CHANGED: missing().message,
  OPERATION_CLOSED: closed().message, MODEL_BUSY: '模型忙或驻留模型已达上限，请先等待或手动停止其他模型。',
  MODEL_CONFIG_CHANGED: stale().message, AUTO_LAUNCH_STALE: stale().message, DEPLOYMENT_LAUNCH_CHANGED: stale().message,
  MODEL_DISABLED: '请先启用模型。', MODEL_ALREADY_RUNNING: '模型已在运行，请先确认是否需要停止。',
  MODEL_NOT_OWNED: '无法确认运行进程的归属，未停止该进程。', MODEL_NOT_READY: '请检查主模型文件是否完整且可访问。',
  LAUNCH_PRESET_STALE: '启动预设或模型已更改，请刷新后重新选择。', UNKNOWN_LAUNCH_PRESET: '没有找到所选启动预设，请重新选择。',
  INVALID_LAUNCH_PRESET: '预设参数无效，请重新检查。', RUNTIME_CHANGED: '运行时已更改，请重新验证。',
  RUNTIME_OPTIONS_UNSUPPORTED: '当前运行时不支持所选参数，请检查启动配置。', RUNTIME_NOT_READY: '请先验证运行时。',
  ENDPOINT_UNAVAILABLE: '无法连接服务端点，请检查网络和认证设置。', ENDPOINT_MODEL_MISMATCH: '端点未提供所选模型。',
  CONVERTER_NOT_READY: '请先配置模型转换器及其解释器。', OUTPUT_EXISTS: '目标产物已存在，请更改输出位置。',
  DRAFT_NOT_READY: '请检查草稿模型是否完整。', SOURCE_NOT_READY: '请先扫描或选择可用的源权重。',
  AUTO_LAUNCH_BLOCKED: '自动启动预检未通过，请检查内存、模型和运行时配置。',
  DEPLOYMENT_LAUNCH_BLOCKED: '部署预检未通过，请检查各节点内存、配方和模型绑定。',
  DEPLOYMENT_LAUNCH_BUSY: '部署正在启停，请稍后重试。', DEPLOYMENT_PREVIEW_REQUIRED: '请先保存并重新预览启动配置。',
  DEPLOYMENT_RECIPE_STOP_REQUIRED: '请先确认所有 Rank 均已停止。', DEPLOYMENT_REMOVED: '请先恢复已删除的部署登记。',
  ENGINE_NOT_READY: '引擎尚未就绪，请检查运行时。', ENGINE_EXITED: '引擎已退出，请检查模型日志。',
  LAUNCH_PORT_IN_USE: '启动端口已被占用，请检查端口设置。', PORT_BUSY: '启动端口已有其他服务，请更换端口。',
  REMOTE_PORT_UNAVAILABLE: '远端启动端口不可用，请更换端口。', TIMEOUT: '操作超时，请检查运行状态。',
  NODE_DISABLED: '节点已禁用。', NODE_PROBE_FAILED: '节点探测失败，请检查节点连接。',
  OPERATION_FAILED: '操作未完成，请检查配置和运行日志。',
}
function failure(error, fallback = 'OPERATION_FAILED') {
  const code = typeof error?.code === 'string' && Object.hasOwn(messages, error.code) ? error.code : fallback
  const message = typeof error?.message === 'string' && safeLaunchMessage(error.message)
  return { code, message: message || messages[code] }
}

// The UI sends JSON. Keep only a private digest for replay comparison, never
// the launch script, preset name, config, result, or a callback in history.
function signature({ scope, id, operation, payload }) {
  try {
    const json = JSON.stringify([scope, id, operation, payload], (_, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)
    return createHash('sha256').update(json).digest('hex')
  } catch { throw invalid() }
}

function hostKey(value) {
  if (!value || typeof value !== 'string') return
  try {
    const address = value.includes('://') ? value : 'http://' + (value.split(':').length > 2 && !value.startsWith('[') ? `[${value}]` : value)
    const host = new URL(address).hostname.toLowerCase().replace(/\.$/, '')
    if (['localhost', '[::]', '[::1]', '0.0.0.0'].includes(host) || /^127\./.test(host)) return 'node:local'
    return 'host:' + host
  } catch { return 'host:' + value.toLowerCase() }
}

// Build alias groups exclusively from in-memory registrations and the last
// trusted topology. A machine lock covers *all* of its ports; a port number
// alone must not serialize unrelated machines. No DNS, files, probes or scans.
function resources(manager, plan) {
  const { config, cluster } = manager, aliases = new Map()
  const key = id => 'node:' + id
  const nodes = rows(config.nodes)
  const observed = cluster?.cache ? [] : rows(cluster?.list?.())
  const topology = rows(plan?.topology?.nodes).filter(node => ![node.kind, node.type, node.role].includes('switch'))
  for (const node of [...nodes, ...observed, ...topology]) {
    const hardware = cluster?.cache?.get(node.id)?.hardware ?? node.hardware
    const physical = hardware?.physicalNodeId ?? node.resource?.physicalNodeId ?? node.physicalNodeId
    const names = [node.host, node.hostname, hardware?.hostname, node.baseURL, node.rpcEndpoint, ...rows(node.aliases)]
    const group = new Set([key(node.id), physical && 'physical:' + physical,
      node.resource?.aliasOf && key(node.resource.aliasOf), ...names.map(hostKey), ...rows(node.aliases).map(key)].filter(Boolean))
    const connected = new Set([...group].map(name => aliases.get(name)))
    for (const prior of connected) for (const alias of prior ?? []) group.add(alias)
    for (const name of group) aliases.set(name, group)
  }
  return ({ scope, id, operation, payload }) => {
    const keys = new Set([scope + ':' + id])
    const add = name => { if (name) for (const alias of aliases.get(name) ?? [name]) keys.add(alias) }
    const node = id => add(key(id))
    const deployment = id => {
      keys.add('deployment:' + id)
      node('deployment-' + id)
      const row = plan?.models?.find(item => item.id === id)
      const participants = [...rows(row?.nodeIds), ...rows(row?.launchRecipe?.nodeIds), ...rows(row?.placement)]
      for (const member of participants.length ? participants : topology.map(item => item.id)) {
        node(member); add(hostKey(member))
      }
      if (!participants.length && !topology.length) {
        // A legacy controller can omit placement until its dry run. Do not
        // guess that it avoids the local coordinator or registered workers.
        node('local')
        for (const worker of nodes) if (worker.kind === 'ssh') node(worker.id)
      }
      add(hostKey(row?.endpoint ?? (row?.port ? 'localhost' : null)))
      for (const model of config.models) if (model.deploymentId === id || model.nodeId === 'deployment-' + id) {
        keys.add('model:' + model.id)
        add(hostKey(model.baseUrl))
      }
    }
    if (scope === 'deployment') deployment(id)
    else if (scope === 'node') {
      node(id)
      if (id.startsWith('deployment-')) deployment(id.slice(11))
    } else {
      const configured = config.models.find(model => model.id === id)
      const preset = operation === 'start-preset' && configured?.launchPresets?.find(item => item.name === payload?.name)
      const patch = preset?.patch ?? payload?.patch
      for (const model of [configured, manager.runtime?.get(id)?.loadedModel, patch]) {
        if (!model) continue
        const deploymentId = model.deploymentId ?? (typeof model.nodeId === 'string' && model.nodeId.startsWith('deployment-') && model.nodeId.slice(11))
        if (deploymentId) deployment(deploymentId)
        if (model.nodeId && model.nodeId !== 'local') node(model.nodeId)
        else if (model !== patch && !deploymentId && model.connectMode !== 'endpoint') node('local')
        add(hostKey(model.baseUrl))
        if ((model.nodeId ?? configured?.nodeId ?? 'local') === 'local') add(hostKey(model.options?.host))
        for (const worker of [...rows(model.nodeIds), ...rows(model.rpcNodeIds)]) node(worker)
        if (typeof model.options?.rpc === 'string') for (const rpc of model.options.rpc.split(',')) add(hostKey(rpc.trim()))
      }
      if (operation === 'convert') node('local')
    }
    return keys
  }
}

/** An admission ledger, not a backlog. No retries, persistence, implicit
 * starts, preemption or recovery. The caller still owns every authorization,
 * fresh preflight and commit; this class never starts/stops a process. */
export class OperationQueue {
  #manager
  #deployments
  #onChange
  #maxJobs
  #maxActive
  #pollMs
  #jobs = new Map()
  #retired = new Set()
  #timer
  #closed = false

  constructor({ manager, deployments = manager.deployments, onChange, maxJobs = 64, maxActive = 8, pollMs = 400 }) {
    this.#manager = manager
    this.#deployments = deployments
    this.#onChange = onChange
    this.#maxJobs = Number.isSafeInteger(maxJobs) && maxJobs > 0 ? Math.min(256, maxJobs) : 64
    this.#maxActive = Number.isSafeInteger(maxActive) && maxActive > 0 ? Math.min(maxActive, this.#maxJobs) : 8
    this.#pollMs = Number.isSafeInteger(pollMs) && pollMs > 0 ? Math.max(10, pollMs) : 400
  }

  list({ limit = this.#maxJobs } = {}) {
    const newest = [...this.#jobs.values()].reverse()
    return newest.filter((item, index) => item.keys || index < limit).map(item => structuredClone(item.job))
  }

  // Compatibility routes still use their original validation and execution.
  // They do not acquire receipts or depend on a warm deployment snapshot.
  assertAvailable(input) {
    if (typeof input?.id !== 'string' || !Object.hasOwn(operations, input.scope)) return
    let keys
    for (const item of this.#jobs.values()) if (item.keys) {
      if (this.#stopsConversion(input, item)) continue
      keys ??= resources(this.#manager, this.#deployments?.snapshotPlan)(input)
      checkOverlap(keys, item.keys)
    }
  }

  #stopsConversion(input, item) {
    return input.scope === 'model' && input.operation === 'stop' && item.job.scope === 'model' &&
      input.id === item.job.id && item.job.operation === 'convert' && item.watch?.conversion &&
      this.#manager.conversions?.get(input.id) === item.watch.conversion
  }

  #notify(item) {
    if (!this.#closed && this.#onChange) {
      try { Promise.resolve(this.#onChange(structuredClone(item.job))).catch(() => {}) }
      catch { /* An observer cannot alter execution or its outcome. */ }
    }
  }

  #admit(input, plan, except) {
    const manager = this.#manager, deployments = this.#deployments
    const { scope, id, operation } = input
    const model = scope === 'model' && manager.config.models.find(row => row.id === id)
    if (scope === 'model' && !model) throw issue('UNKNOWN_MODEL', '模型不存在或已移除。', 404)
    if (scope === 'node' && id !== 'local' && !manager.config.nodes?.some(node => node.id === id)) {
      throw issue('UNKNOWN_NODE', '节点不存在或已移除。', 404)
    }
    if (scope === 'deployment') {
      if (!deployments || !plan) throw issue('DEPLOYMENT_NOT_CONFIGURED', '请先刷新部署清单，再重新确认操作。')
      if (!plan.models.some(row => row.id === id)) throw issue('DEPLOYMENT_NOT_FOUND', '部署不存在或已移除。', 404)
      if (deployments.catalog?.removed?.(id)) throw issue('DEPLOYMENT_REMOVED', messages.DEPLOYMENT_REMOVED)
    }
    const keysFor = resources(manager, plan), keys = keysFor(input)
    const jobs = [...this.#jobs.values()].filter(item => item.keys && item !== except)
    for (const item of jobs) if (!this.#stopsConversion(input,item)) checkOverlap(keys, item.keys)
    if (jobs.length >= this.#maxActive) throw busy()
    // Also respect operations begun through older APIs or before this queue.
    let resident = 0
    for (const [other, state] of manager.runtime ?? []) {
      if (state.child && other !== id) resident++
      if (active(state.status) || manager.presetCommits?.has(other)) checkOverlap(keys, keysFor({ scope: 'model', id: other }))
    }
    for (const other of manager.conversions?.keys() ?? []) {
      if (scope === 'model' && operation === 'stop' && id === other) continue
      checkOverlap(keys, keysFor({ scope: 'model', id: other, operation: 'convert' }))
    }
    const editor = deployments?.launchEditor
    const pending = new Set([...(deployments?.children?.keys() ?? []), ...(deployments?.catalog?.pending?.keys() ?? [])])
    for (const [other, job] of editor?.jobs ?? []) if (active(job.status)) pending.add(other)
    for (const other of pending) checkOverlap(keys, keysFor({ scope: 'deployment', id: other }))
    if (model && operation.startsWith('start') && model.connectMode !== 'endpoint' && (model.nodeId ?? 'local') === 'local') {
      const settings = manager.config.settings ?? {}
      const limit = settings.multiModel === true ? settings.maxLoadedModels : 1
      if (limit > 0 && resident >= limit) throw issue('MODEL_BUSY', messages.MODEL_BUSY)
    }
    return { model, keys }
  }

  submit(input, execute) {
    const manager = this.#manager
    if (this.#closed || manager.closed) throw closed()
    const { scope, id, operation, requestId, payload } = input ?? {}
    if (typeof scope !== 'string' || !Object.hasOwn(operations, scope) || !operations[scope].includes(operation) ||
        typeof id !== 'string' || !idPattern.test(id) || typeof requestId !== 'string' || !uuid.test(requestId) ||
        typeof execute !== 'function' || payload !== undefined && (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
          payload.id !== undefined && payload.id !== id || payload.action !== undefined && payload.action !== operation)) throw invalid()
    const token = requestId.toLowerCase(), digest = signature(input)
    const previous = [...this.#jobs.values()].find(item => item.job.requestId === token)
    if (previous || this.#retired.has(token)) {
      if (previous?.digest === digest) return structuredClone(previous.job)
      throw issue('OPERATION_REQUEST_REUSED', '该请求标识已使用，请检查任务状态并重新确认。')
    }
    const plan = this.#deployments?.snapshotPlan
    const { model, keys } = this.#admit(input, plan)
    if (this.#jobs.size >= this.#maxJobs) {
      const oldest = [...this.#jobs.values()].find(item => !item.keys)
      if (!oldest) throw busy()
      this.#jobs.delete(oldest.job.jobId)
      this.#retired.add(oldest.job.requestId)
      if (this.#retired.size > 512) this.#retired.delete(this.#retired.values().next().value)
    }
    const config = manager.config, revision = config.revision
    const node = scope === 'node' && config.nodes?.find(row => row.id === id)
    const entry = model && manager.runtime?.get(id), loaded = entry?.loadedModel, state = entry?.status
    const now = timestamp()
    const job = { jobId: randomUUID(), requestId: token, scope, id, operation, status: 'queued', stage: 'queued',
      label: labels.queued, startedAt: now, updatedAt: now, cancellable: true }
    const item = { job, keys, digest, controller: new AbortController() }
    this.#jobs.set(job.jobId, item)
    item.immediate = setImmediate(() => {
      item.immediate = null
      if (this.#closed || !item.keys) return
      try {
        if (manager.closed) throw closed()
        const current = model && manager.runtime?.get(id)
        if (config !== manager.config || revision !== config.revision || signature(input) !== digest ||
            scope === 'node' && config.nodes?.find(row => row.id === id) !== node ||
            model && (manager.config.models.find(row => row.id === id) !== model || (entry && current !== entry) ||
              current?.loadedModel !== loaded || (current?.status ?? 'stopped') !== (state ?? 'stopped'))) throw stale()
        const fresh = scope === 'deployment' ? this.#deployments.plan() : this.#deployments?.snapshotPlan
        if (scope === 'deployment' && !isDeepStrictEqual(fresh, plan)) throw stale()
        item.keys = this.#admit(input, fresh, item).keys
        this.#run(item, execute).catch(error => this.#fail(item, error))
      } catch (error) { this.#fail(item, error) }
    })
    this.#notify(item)
    return structuredClone(job)
  }

  #progress(item, source, fallback, cancellable = false, force = false) {
    const { job } = item
    const stage = phase(source?.stage) && !['queued', 'cancelled', 'cancelling', 'failed', 'succeeded'].includes(source.stage) ? source.stage : fallback
    const label = stage === 'stopping' && job.scope === 'model' ? '正在停止模型' : phase(stage)
    const percent = Number.isFinite(source?.percent) && source.percent >= 0 && source.percent <= 100 ? source.percent : undefined
    const at = typeof source?.updatedAt === 'string' && Date.parse(source.updatedAt)
    const updatedAt = at ? new Date(at).toISOString() : undefined
    if (!force && job.stage === stage && job.cancellable === cancellable && job.progress?.percent === percent &&
        (!updatedAt || updatedAt === job.progress?.updatedAt)) return
    const now = timestamp(), progress = { stage, label, updatedAt: updatedAt ?? now }
    if (percent !== undefined) progress.percent = percent
    Object.assign(job, { status: 'running', stage, label, updatedAt: now, progress, cancellable })
    this.#notify(item)
  }

  async #run(item, execute) {
    const { job, controller: { signal } } = item
    const expected = this.#manager.config
    const probe = job.operation === 'probe'
    this.#progress(item, null, probe ? 'probe' : job.operation === 'stop' ? 'stopping' : 'preflight', probe)
    // Execution is non-cancellable by default. Only a cooperating preflight
    // may opt in, and a committed launch can never opt back in.
    let committed = false, accepting = true
    const report = update => {
      if (!accepting || !item.keys) return
      signal.throwIfAborted()
      if (this.#closed) return
      const safe = ['waiting', 'preflight', 'probe'].includes(update?.stage)
      if (committed && safe) return
      if (!safe || update.cancellable === false) {
        if (!committed && job.cancellable && this.#manager.config !== expected) throw stale()
        committed = true
      }
      this.#progress(item, update, job.stage, !committed && update?.cancellable === true)
      signal.throwIfAborted()
    }
    if (this.#closed || signal.aborted) return this.#finish(item, 'cancelled')
    let result
    try { result = await execute(signal, report) } finally { accepting = false }
    if (this.#closed || !item.keys) return
    if (signal.aborted) return this.#finish(item, 'cancelled')
    if (result?.ok === false || ['failed', 'error'].includes(result?.status)) return this.#fail(item, result.error)
    if (result?.id !== undefined && result.id !== job.id) throw missing()
    const detached = job.scope === 'deployment' && result?.status === 'accepted'
    const stage = job.operation === 'stop' ? 'stopping' : job.operation === 'convert' ? 'converting' : 'starting'
    if (detached && (!Number.isSafeInteger(result.pid) || result.pid < 2) || active(result?.status) && result.status !== stage) throw missing()
    projectPlan(job, result?.plan)
    if (!active(result?.status) && !detached) {
      const expected = job.operation === 'probe' ? 'completed' : stage === 'starting' ? 'running' : 'stopped'
      if (result?.status !== undefined && result.status !== expected) throw missing()
      return this.#finish(item, 'succeeded')
    }
    item.watch = { detached, pid: result.pid, stage }
    if (job.scope === 'model' && ['convert','stop'].includes(job.operation)) item.watch.conversion = this.#manager.conversions?.get(job.id)
    this.#poll(item)
    if (!this.#closed && item.watch && !this.#timer) {
      this.#timer = setInterval(() => {
        for (const current of this.#jobs.values()) if (current.watch) this.#poll(current)
      }, this.#pollMs)
      this.#timer.unref()
    }
  }

  #poll(item) {
    const { job, watch } = item, { id } = job
    try {
      if (this.#manager.closed) throw closed()
      const model = job.scope === 'model'
      const state = model ? this.#manager.runtime?.get(id) ?? (!this.#manager.runtime && this.#manager.entry?.(id))
        : watch.detached ? this.#deployments.controllerStatus(id) : this.#deployments.launchEditor.status(id)
      if (!state || state.id && state.id !== id || watch.detached && state.pid !== watch.pid ||
          !model && state.operation && state.operation !== (job.operation === 'stop' ? 'stop' : 'start')) throw missing()
      const identity = model ? state : watch.detached ? state.pid : this.#deployments.launchEditor?.jobs?.get(id) ?? state.startedAt
      if (watch.identity && watch.identity !== identity || watch.loaded && watch.loaded !== state.loadedModel ||
          watch.startedAt && watch.startedAt !== state.startedAt) throw missing()
      const initialPlan = job.plan && !Object.hasOwn(watch, 'identity'), lastActivity = job.lastActivityAt
      watch.identity = identity
      watch.startedAt = state.startedAt
      if (watch.stage === 'starting') watch.loaded = state.loadedModel
      if (typeof state.lastActivityAt === 'string' && Number.isFinite(Date.parse(state.lastActivityAt))) {
        job.lastActivityAt = new Date(state.lastActivityAt).toISOString()
      }
      const converting = model && this.#manager.conversions?.has(id)
      if (watch.conversion && converting && this.#manager.conversions.get(id) !== watch.conversion) throw missing()
      if (watch.conversion?.stopRequested && job.operation === 'convert') {
        if (!converting) return this.#finish(item,'cancelled')
        return this.#progress(item,null,'cancelling')
      }
      const status = converting ? watch.stage : state.status
      if (status === watch.stage) return this.#progress(item, state.progress, watch.stage, false, initialPlan || lastActivity !== job.lastActivityAt)
      const expected = watch.detached ? 'completed' : watch.stage === 'starting' ? 'running' : 'stopped'
      if (status === expected) return this.#finish(item, 'succeeded')
      if (!['failed', 'error'].includes(status)) throw missing()
      const error = state.error ?? state.lastError
      this.#fail(item, typeof error === 'string' ? { message: error } : error)
    } catch (error) { this.#fail(item, error) }
  }

  #fail(item, error) {
    if (item.controller?.signal.aborted) return this.#finish(item, 'cancelled')
    this.#finish(item, 'failed', failure(error, item.job.scope === 'node' ? 'NODE_PROBE_FAILED' : 'OPERATION_FAILED'))
  }

  #finish(item, status, error) {
    if (this.#closed || !item.keys) return
    const now = timestamp(), { job } = item
    const label = status === 'succeeded' && item.watch?.detached ? '控制器执行完成' : labels[status]
    Object.assign(job, { status, stage: status, label, updatedAt: now, completedAt: now, cancellable: false })
    if (error) job.error = error
    delete job.progress
    delete item.keys
    delete item.controller
    delete item.watch
    if (this.#timer && ![...this.#jobs.values()].some(current => current.watch)) {
      clearInterval(this.#timer)
      this.#timer = null
    }
    this.#notify(item)
  }

  #canCancel({ job, watch }) {
    if (!job.cancellable || watch) return false
    if (job.status === 'queued' || job.scope === 'node') return true
    const { id } = job
    if (job.scope === 'deployment') return !this.#deployments.children?.has(id) && !active(this.#deployments.launchEditor?.jobs?.get(id)?.status)
    return !this.#manager.conversions?.has(id) && !this.#manager.presetCommits?.has(id) && !active(this.#manager.runtime?.get(id)?.status)
  }

  cancel(jobId) {
    const item = this.#jobs.get(jobId)
    if (!item) throw issue('OPERATION_NOT_FOUND', '找不到此操作。', 404)
    const { job } = item
    if (job.status === 'cancelled' || job.stage === 'cancelling') return structuredClone(job)
    if (!this.#canCancel(item)) throw issue('OPERATION_NOT_CANCELLABLE', '任务已提交或结束，不能取消。')
    item.controller.abort()
    if (job.status === 'queued') {
      clearImmediate(item.immediate)
      item.immediate = null
      this.#finish(item, 'cancelled')
    } else {
      // Keep the lock until the cooperative callback has actually unwound.
      this.#progress(item, null, 'cancelling')
    }
    return structuredClone(job)
  }

  close() {
    if (this.#closed) return
    this.#closed = true
    if (this.#timer) clearInterval(this.#timer)
    this.#timer = null
    for (const item of this.#jobs.values()) {
      if (item.immediate) clearImmediate(item.immediate)
      if (this.#canCancel(item)) item.controller.abort()
    }
    this.#jobs.clear()
    this.#retired.clear()
  }
}
