import { constants, realpathSync, statSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'

// Same file boundary for a normal record, a cache hit and a worker read. In
// particular a symlink replacement cannot inherit an earlier trusted result.
export function deploymentFile(root, path) {
  if (typeof path !== 'string' || !isAbsolute(path)) return null
  const inside = relative(root, path)
  if (!inside || inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside)) return null
  try {
    if (realpathSync(path) !== join(realpathSync(root), inside)) return null
    const info = statSync(path, { bigint: true })
    return info.isFile() ? info : null
  } catch { return null }
}

// Benchmark transcripts and image inspection results can contain megabytes of
// unrelated data. Never queue that data back to the Host, or send the worker a
// manager, configuration, controller, or credentials.
function summary(kind, data) {
  if (!data) return null
  const pick = (value, keys) => value && Object.fromEntries(keys.map(key => [key, value[key]]))
  if (kind === 'benchmark') return pick(data, ['qualityGatePassed', 'all18MatchedRequestTokenIDsEqual', 'checkedAt', 'context', 'parallelLimit'])
  if (kind === 'images') return {
    completed: data.completed, time: data.time,
    images: Array.isArray(data.images) ? data.images.map(item => ({ Id: item.Id, tag: item.tag,
      kernel_set: pick(item.kernel_set, ['engine_version', 'tensorfold_version']) })) : [],
  }
  return {
    ...pick(data, ['installed', 'installedOnBoth', 'selectionEnabled', 'engineVersion', 'installedAt', 'nativeBenchmarkRecord',
      'nativeBenchmarkPassed', 'currentPhysicalRankHosts', 'backendId']),
    image: pick(data.image, ['id', 'tag']),
    verification: pick(data.verification, ['allRanksImageVerified', 'bothNodesImageVerified', 'wholeModelInferencePassed']),
  }
}

const stampOf = info => info && `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`

async function project({ path, kind, stamp }) {
  let file
  try {
    file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK)
    if (stampOf(await file.stat({ bigint: true })) !== stamp) return null
    const data = JSON.parse(await file.readFile('utf8'))
    if (stampOf(await file.stat({ bigint: true })) !== stamp) return null
    return summary(kind, data)
  } catch { return null } finally { await file?.close() }
}

if (!isMainThread && workerData?.deploymentReceipt) {
  project(workerData.deploymentReceipt).then(value => parentPort.postMessage(value))
}

/** Only immutable, display-only receipt projections are memoized. Mutable
 * controller state, plan, ownership and actual weight sizes are never cached. */
export class DeploymentReceipts {
  constructor(root) {
    this.root = root
    this.cache = new Map()
    this.queue = Promise.resolve()
  }

  async read(path, kind, force) {
    const info = deploymentFile(this.root, path)
    if (!info) return null
    const key = kind + ':' + path
    const stamp = stampOf(info)
    const cached = this.cache.get(key)
    if (!force && cached?.stamp === stamp) return cached.result
    const request = { path, kind, stamp }
    const read = info.size > 128n * 1024n ? this.large(request) : project(request)
    const result = read.then(value => {
      // The descriptor may still refer to a previous file after an atomic
      // replacement. Never use such a receipt to describe or start a model.
      if (stampOf(deploymentFile(this.root, path)) !== stamp) throw new Error('部署记录已变化，请重新核验。')
      return value
    })
    if (!force) {
      if (this.cache.size >= 48) this.cache.delete(this.cache.keys().next().value)
      this.cache.set(key, { stamp, result })
      let value
      try { value = await result; return value } finally {
        if (!value && this.cache.get(key)?.result === result) this.cache.delete(key)
      }
    }
    return result
  }

  large(request) {
    // Bound concurrent JSON parses even if a plan names dozens of transcripts.
    const result = this.queue.then(() => new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error('部署记录读取已中止。'))
      const worker = new Worker(new URL(import.meta.url), { execArgv: [], env: {},
        workerData: { deploymentReceipt: request } })
      this.worker = worker
      worker.once('message', resolve)
      worker.once('error', reject)
      worker.once('exit', () => {
        if (this.worker === worker) this.worker = null
        reject(new Error('部署记录读取已中止。'))
      })
    }))
    this.queue = result.then(() => {}, () => {})
    return result
  }

  close() {
    this.closed = true
    this.cache.clear()
    void this.worker?.terminate()
  }
}
