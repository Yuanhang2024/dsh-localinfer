import { randomUUID } from 'node:crypto'
import { createWeightVerifier } from './weight-verifier.js'

const missing = () => Object.assign(new Error('校验已结束或配置已变化，请重新预览。 / Verification ended or inputs changed. Preview again.'), {code:'RECIPE_STALE',status:409})
const busy = () => Object.assign(new Error('已有权重正在校验，请先完成或取消。 / Finish or cancel the current weight check first.'), {code:'RECIPE_CHECK_BUSY',status:409})
const terminal = new Set(['failed','completed','cancelled'])

// Only a preview may detach from its HTTP request. A task is a short lease on
// one read-only worker, never permission to write, download or start a model.
// Heartbeats keep a slow disk alive, but not a tab that has gone away.
export function createPreviewTasks({factory = createWeightVerifier, discard = () => {}, leaseMs = 120_000} = {}) {
  const tasks = new Map()
  const draining = new Set()
  function release(row) {
    if (!row.verifier) return
    const closing = Promise.resolve(row.verifier.close()).catch(() => {}).finally(() => draining.delete(closing))
    draining.add(closing)
    row.verifier = null
  }
  function forget(row) {
    clearTimeout(row.timer)
    tasks.delete(row.id)
    row.status = 'cancelled'
    row.controller.abort()
    release(row)
    if (row.plan) discard(row.plan)
  }
  function renew(row) {
    clearTimeout(row.timer)
    row.timer = setTimeout(() => forget(row), leaseMs)
    row.timer.unref?.()
  }
  const progress = ({id,status,bytesDone,bytesTotal}) => ({task:{id,status,bytesDone,bytesTotal}})
  function invalidate(token) {
    for (const row of tasks.values()) if (row.token !== token) forget(row)
  }
  function start(token, valid, run) {
    invalidate(token)
    for (const task of tasks.values()) {
      if (!task.valid()) forget(task)
      else if (!terminal.has(task.status)) throw busy()
    }
    while (tasks.size >= 8) forget(tasks.values().next().value)
    const row = {id:randomUUID(), token, valid, status:'preparing', controller:new AbortController()}
    const verifier = factory({onProgress({status,bytesDone,bytesTotal}) {
      // Pausing exactly on the last chunk still withholds the worker's final
      // acknowledgement. The user must be able to resume even at 100%.
      if (!terminal.has(row.status)) Object.assign(row, {status:status === 'running' && bytesDone === bytesTotal ? 'finalizing' : status,bytesDone,bytesTotal})
    }})
    row.verifier = verifier
    tasks.set(row.id,row)
    renew(row)
    const signal = row.controller.signal
    Promise.resolve().then(() => {
      signal.throwIfAborted()
      return run(verifier,signal)
    }).then(({plan}) => {
      if (signal.aborted) return discard(plan)
      Object.assign(row, {status:'completed',plan})
    }).catch(error => {
      if (!signal.aborted) Object.assign(row, {status:'failed',error})
    }).finally(() => release(row))
    return progress(row)
  }
  function control(token, id, command) {
    const row = tasks.get(id)
    if (!row || row.token !== token) throw missing()
    if (command === 'cancel') { forget(row); return progress(row) }
    if (!row.valid()) { forget(row); throw missing() }
    if (terminal.has(row.status)) {
      // Only the polling request takes the result. A pause racing completion
      // must not consume the plan or cause a second preview.
      if (command !== 'status') return progress(row)
      clearTimeout(row.timer)
      tasks.delete(id)
      if (row.status !== 'completed') throw row.error || missing()
      return {...progress(row),plan:row.plan}
    }
    if (command === 'pause' && row.status === 'running' && row.verifier.pause() && row.status === 'running') row.status = 'pausing'
    if (command === 'resume' && row.status === 'paused' && row.verifier.resume() && row.status === 'paused') row.status = 'resuming'
    renew(row)
    return progress(row)
  }
  function clear() {
    for (const row of tasks.values()) forget(row)
    return Promise.allSettled([...draining])
  }
  return {start,control,clear,invalidate}
}
