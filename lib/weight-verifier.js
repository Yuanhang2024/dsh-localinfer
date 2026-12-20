import { Worker } from 'node:worker_threads'

const lifetime = 6 * 60 * 60_000 // Includes all pauses; never extended by progress.
const pauseLimit = 30 * 60_000
// The studio admits one background task. Bound legacy direct previews too,
// including workers still winding down after an abort or an I/O timeout.
let workers = 0
const failure = (code = 'unavailable') => Object.assign(new Error('Weight verification failed.'), {code})
const cancelled = () => new DOMException('Weight verification cancelled.', 'AbortError')

// Host-only, one file per verifier. The worker never sends back a path, bytes,
// checksum or a native exception. Only the planner translates the error codes.
export function createWeightVerifier({onProgress, timeoutMs = lifetime} = {}) {
  let state = 'idle', worker, finish, pauseTimer, stopped

  async function verify(file, expected, signal) {
    if (state !== 'idle') throw failure()
    state = 'closed'
    signal?.throwIfAborted()
    const bytesTotal = Number(file?.size)
    if (workers >= 2 || !Number.isSafeInteger(bytesTotal) || bytesTotal < 1 ||
        !Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw failure()
    try {
      const {path, real, identity, size, mtime, ctime} = file
      worker = new Worker(new URL('./weight-verifier-worker.mjs', import.meta.url), {
        argv: [], execArgv: [], env: {}, trackUnmanagedFds: true, resourceLimits: {maxOldGenerationSizeMb: 64},
        workerData: {file: {path, real, identity, size, mtime, ctime}, expected},
      })
    } catch { throw failure() }
    workers++
    state = 'running'
    let bytesDone = 0
    const {promise, resolve, reject} = Promise.withResolvers()
    const abort = () => finish(signal.reason)
    const fail = () => finish(failure())
    const timer = setTimeout(fail, Math.min(timeoutMs, lifetime))
    finish = error => {
      if (state === 'closed') return
      state = 'closed'
      clearTimeout(timer)
      clearTimeout(pauseTimer)
      signal?.removeEventListener('abort', abort)
      // Don't hold up a timeout on slow native I/O. close() can await teardown.
      stopped = worker.terminate()
      if (error !== undefined) reject(error)
      else resolve()
    }
    const progress = status => {
      try { onProgress?.({status, bytesDone, bytesTotal}) } catch { fail() }
    }
    worker.once('exit', () => {
      workers--
      if (state !== 'closed') fail()
    })
    worker.once('error', fail)
    worker.once('messageerror', fail)
    worker.on('message', value => {
      if (state === 'closed') return
      if (value === 'ok' && state === 'finalizing' && bytesDone === bytesTotal) return finish()
      if (value === 'stale' || value === 'mismatch') return finish(failure(value))
      if (!Number.isSafeInteger(value) || value < bytesDone || value > bytesTotal) return fail()
      bytesDone = value
      if (state === 'resuming') state = 'running'
      if (state === 'running') progress('running')
      // Each checkpoint needs exactly one acknowledgement. A pause withholds
      // it, including when requested by the progress callback for the last byte.
      if (state === 'pausing') {
        state = 'paused'
        pauseTimer = setTimeout(fail, pauseLimit)
        progress('paused')
      } else if (state === 'running') {
        if (bytesDone === bytesTotal) state = 'finalizing'
        worker.postMessage('read')
      }
    })
    signal?.addEventListener('abort', abort, {once: true})
    progress('running')
    return promise
  }

  function pause() {
    if (state !== 'running') return false
    state = 'pausing'
    return true
  }
  function resume() {
    if (state !== 'paused') return false
    state = 'resuming'
    clearTimeout(pauseTimer)
    worker.postMessage('resume')
    return true
  }
  function cancel() {
    if (state === 'idle') state = 'closed'
    else if (state !== 'closed') finish(cancelled())
  }
  return {verify, pause, resume, cancel, async close() { cancel(); await stopped }}
}
