import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { deploymentData, maintenanceData } from './handoff-data.js'

const lifetime = 15 * 60_000
const expired = () => Object.assign(new Error('交接已失效，请重新提交。'), { code:'HANDOFF_EXPIRED', status:409 })

// The two skill plugins receive only the service. Neither can consume a draft,
// retrieve another session's proposal, or act as a Studio operator.
export function createHandoff(manager, notify, now = Date.now) {
  const connected = new Set(), pending = new Map()
  let closed = false
  function remove(id) {
    const row = pending.get(id)
    if (row) { clearTimeout(row.timer); pending.delete(id) }
  }
  function sweep() {
    for (const [id, {item}] of pending) {
      if (item.expiresAt <= now() || item.revision !== manager.config.revision) remove(id)
    }
  }
  function deployment(args) {
    const data = deploymentData(manager, args)
    if (data.draft && !data.draft.engineRuntimeId) return data
    // Saved validation may say ready after a registered binary has moved.
    // Match Studio's local signature check. Never inspect an agent-supplied
    // executable or copy the registry's paths, environment or diagnostics.
    let rows
    try { rows = manager.runtimes.list() }
    catch { throw new Error('LocalInfer: runtime metadata unavailable.') }
    const ready = (id, backendId) => rows.some(row => row.id === id && row.backendId === backendId && row.status === 'ready')
    if (data.draft) {
      if (!ready(data.draft.engineRuntimeId, data.draft.engineType)) throw new Error('LocalInfer: select a ready runtime.')
    } else for (const row of data.runtimes) {
      if (row.status === 'ready' && !ready(row.id, row.backendId)) row.status = 'unavailable'
    }
    return data
  }
  function handle(kind, args, signal) {
    signal?.throwIfAborted()
    if (closed || manager.closed || !connected.has(kind)) throw expired()
    const result = kind === 'deploy' ? deployment(args) : maintenanceData(manager, args)
    if (!result.draft) return result
    sweep()
    // Retries may not change the proposal or extend its lifetime.
    const existing = [...pending.values()].find(({item}) => item.kind === kind && isDeepStrictEqual(item.draft, result.draft))
    if (existing) return receipt(existing.item)
    if (pending.size >= 8) throw new Error('LocalInfer: review pending drafts in the model library first.')
    const id = randomUUID()
    const item = {id, kind, revision:manager.config.revision, expiresAt:now() + lifetime, draft:result.draft}
    const timer = setTimeout(() => { remove(id); notify() }, lifetime)
    timer.unref?.()
    pending.set(id, { item, timer })
    notify()
    return receipt(item)
  }
  const receipt = item => ({ status:'pending-user-review', reference:item.id.slice(0,8), expiresAt:item.expiresAt })
  const service = {
    attach(kind) {
      if (closed || !['deploy','maintain'].includes(kind)) throw expired()
      connected.add(kind); notify()
    },
    withdraw(kind) {
      if (!connected.delete(kind)) return
      for (const [id, {item}] of pending) if (item.kind === kind) remove(id)
      notify()
    },
    deploy: (args, signal) => handle('deploy', args, signal),
    maintain: (args, signal) => handle('maintain', args, signal),
  }
  return {
    service,
    snapshot() {
      sweep()
      return { deploy:connected.has('deploy'), maintain:connected.has('maintain'),
        items:[...pending.values()].map(({item}) => structuredClone(item)) }
    },
    // This loopback owner-only action consumes one reviewed proposal. It does
    // not import, configure or launch; normal editors still own those actions.
    decide(body) {
      sweep()
      const item = pending.get(body?.id)?.item
      if (closed || manager.closed || !item || !connected.has(item.kind) || body.revision !== item.revision ||
          !['take','dismiss'].includes(body.action) || Object.keys(body).length !== 3) throw expired()
      if (body.action === 'take') {
        const { draft } = item.kind === 'deploy' ? deployment(item.draft)
          : maintenanceData(manager, {id:item.draft.id, options:item.draft.options})
        if (!isDeepStrictEqual(draft, item.draft)) throw expired()
      }
      remove(item.id); notify()
      return {ok:true, action:body.action, id:item.id, revision:item.revision}
    },
    close() {
      closed = true; connected.clear()
      for (const id of pending.keys()) remove(id)
    },
  }
}
