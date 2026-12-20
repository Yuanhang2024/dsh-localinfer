import { setImmediate } from 'node:timers/promises'
import { launchPreference } from './launch-preferences.js'

const REFRESH_MS = 5000
const MAX_AGE_MS = 30000
const empty = () => ({ schemaVersion: 2, models: [], removedModels: [], topology: {} })
const jobKey = job => job ? `${job.operation}:${job.startedAt}:${job.pid}:${job.status}:${job.completedAt}` : null

// Disconnecting one browser cancels its wait, never the shared refresh.
function waitFor(task, signal) {
  if (!signal) return task
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    task.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

function disable(row) {
  row.actionsDisabled = true
  row.actions = []
  row.canStart = row.canDelete = false
  row.actionBlockers.push({ action: '*', code: 'DEPLOYMENT_REFRESH_REQUIRED', message: '部署状态需要重新核验。' })
}

/** Read-through for the legacy endpoint; stale-while-revalidate for the UI.
 * Neither path supplies evidence to a lifecycle or catalog mutation. */
export class DeploymentSnapshots {
  constructor(owner) {
    this.owner = owner
    this.controller = new AbortController()
    this.generation = 0
    this.invalidate()
  }

  invalidate() {
    ++this.generation
    this.plan = null
    this.nextRead = 0
  }

  close() {
    this.controller.abort()
    this.invalidate()
    this.current = null
  }

  async update() {
    const { owner, controller: { signal } } = this
    // Defer even the synchronous prelude of plan/cluster discovery until after
    // the first UI response. Invalidation collapses into one trailing scan.
    for (;;) {
      await setImmediate(undefined, { signal })
      const generation = this.generation
      try {
        const result = await owner.collectSnapshot(signal)
        signal.throwIfAborted()
        if (generation !== this.generation) continue
        if (result.probeFailed) {
          // Legacy callers still get their collected evidence. The live view
          // keeps its last confirmed timestamp and cannot reuse its actions.
          this.plan = null
          this.failure = { code: 'DEPLOYMENT_PROBE_FAILED', message: '无法核验部署节点，请稍后刷新。' }
          this.nextRead = Date.now() + REFRESH_MS
          owner.probeAt = 0
          return result.snapshot
        }
        const { manager, catalog } = owner
        const source = { manager, catalog, plan: () => result.plan }
        for (const row of result.snapshot.models) {
          row.launchPreference = launchPreference(manager, source, 'deployment', row.id)
        }
        this.plan = result.plan
        this.current = result
        this.updated = Date.now()
        this.nextRead = this.updated + REFRESH_MS
        this.failure = null
        return result.snapshot
      } catch (error) {
        signal.throwIfAborted()
        if (generation !== this.generation) continue
        this.plan = null
        this.nextRead = Date.now() + REFRESH_MS
        // Do not echo stack traces, raw controller output or local paths.
        this.failure = { code: 'DEPLOYMENT_REFRESH_FAILED', message: error?.code === 'CLUSTER_DEPLOYMENT'
          ? '无法读取部署清单，请核对清单和部署目录。' : '部署状态刷新失败，请稍后重试。' }
        throw error
      }
    }
  }

  refresh(notify) {
    this.controller.signal.throwIfAborted()
    this.notify ||= notify
    if (!this.pending) {
      this.pending = waitFor(this.update(), this.controller.signal).finally(() => {
        this.pending = null
        const emit = this.notify
        this.notify = false
        if (emit && !this.controller.signal.aborted) this.owner.manager?.emit?.('deployment-snapshot')
      })
      // The UI may have no waiting reader at all.
      this.pending.catch(() => {})
    }
    return this.pending
  }

  async legacy() { return structuredClone(await this.refresh(false)) }

  // Only project activity known to the manager. In particular, a completed
  // launch or a running rank is not proof that the right endpoint is serving.
  overlay(row, stale) {
    const { launchEditor: editor, catalog, children } = this.owner
    const job = editor.status(row.id)
    const detached = children.has(row.id) && this.owner.controllerStatus(row.id)
    const changedJob = jobKey(job) !== jobKey(row.launchJob)
    if (job) row.launchJob = structuredClone(job)
    else delete row.launchJob
    const check = editor.rankChecks.get(row.id), previous = this.current.checks.get(row.id)
    const changedKey = previous && (!check || check.key !== previous.key || check.value &&
      editor.recipeIdentities.get(check.value) !== editor.recipeIdentities.get(previous.value))
    const changedPair = previous && !changedKey && check.value && check.value !== previous.value &&
      JSON.stringify(check.value) !== JSON.stringify(row.pair)
    if (changedPair) row.pair = structuredClone(check.value)
    else if (changedKey) row.pair = { status: 'unknown', ranks: [] }
    const busy = editor.busy(row.id)
    const changed = changedJob || changedKey || changedPair
    const expired = row.live.checkedAt && Date.now() - Date.parse(row.live.checkedAt) >= 60000
    if (changed || busy || expired) {
      row.live.endpointHealthy = false
      row.live.status = 'unknown'
      row.endpoint = null
      if (row.runtime.currentAcceptance) {
        delete row.runtime.currentAcceptance
        row.runtime.wholeModelInferencePassed = false
      }
      if (changed) row.activeLaunchPreset = row.activeLaunchMode = null
      if (busy) {
        row.status = job.status
        row.stage = job.progress?.stage ?? (job.status === 'starting' ? 'launch' : 'stopping')
      } else if (row.pair?.status === 'partial') {
        row.status = 'partial'; row.stage = 'cleanup_required'
      } else if (changedJob && job?.status === 'error') {
        row.status = 'error'; row.stage = 'failed'
      } else if (row.pair?.status === 'stopped') {
        row.status = row.stage = 'stopped'
      } else {
        row.status = 'unknown'; row.stage = 'rank_verification_required'
      }
    }
    if (detached && !busy) {
      row.controllerJob = detached
      row.status = detached.status
    }
    const invalid = stale || changed || busy || expired || catalog.pending.has(row.id)
    // A foreground serving bridge stays alive until stopped. Its stop/start
    // actions remain locked, but changing its exit policy is not a restart.
    if (!invalid && detached?.operation === 'start' && typeof row.stopWithPlugin === 'boolean' && row.exitManaged) {
      row.exitPolicyEditable = true
    }
    if (invalid || children.has(row.id) && !row.actions.includes('pause')) disable(row)
    return changed
  }

  async read({ fresh = false, signal } = {}) {
    signal?.throwIfAborted()
    this.controller.signal.throwIfAborted()
    if (fresh || this.pending || Date.now() >= this.nextRead) {
      const task = this.refresh(true)
      if (fresh) await waitFor(task.catch(() => {}), signal)
    }
    this.controller.signal.throwIfAborted()
    const snapshot = this.current ? structuredClone(this.current.snapshot) : empty()
    const stale = !this.plan || Date.now() - this.updated >= MAX_AGE_MS
    const { catalog } = this.owner
    snapshot.models = snapshot.models.filter(row => !catalog.removed(row.id))
    snapshot.removedModels = snapshot.removedModels.filter(row => catalog.removed(row.id))
    let changed = false
    for (const row of snapshot.models) if (this.overlay(row, stale)) changed = true
    for (const row of snapshot.removedModels) if (stale || catalog.pending.has(row.id)) {
      row.actionsDisabled = true
      row.canRestore = false
    }
    if (changed && !this.failure) this.refresh(true)
    return { ...snapshot, stale, refreshing: Boolean(this.pending), lastUpdatedAt: this.current?.snapshot.updatedAt ?? null,
      refreshError: this.failure ? { ...this.failure } : null }
  }
}
