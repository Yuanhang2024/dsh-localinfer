import { Worker } from 'node:worker_threads'
import { isDeepStrictEqual } from 'node:util'
import { isEndpoint } from './backends.js'
import { estimateResources, resourceProjection } from './resources.js'

// Route on the host so no RPC address, node configuration or physical host
// identifier is needed for the calculations. Sync and async use the same plan.
export function resourceInput(rows, nodes, hardware, settings) {
  const jobs = [], bindings = [], rpc = []
  const workers = profile => {
    const manual = typeof profile.options?.rpc === 'string' ? profile.options.rpc.split(',').map(value => value.trim()).filter(Boolean) : []
    return [...new Set([...(profile.rpcNodeIds ?? []), ...manual.map(address => nodes.find(item => item.rpcEndpoint === address)?.id ?? address)])]
  }
  // An edited RPC plan and a running RPC snapshot may differ. Neither is a
  // reason to attribute the other one's full demand to the coordinator.
  const sharded = new Map(rows.map(model => [model, [...new Set([
    ...workers(model), ...(model.loadedModel ? workers(model.loadedModel) : []),
  ])]]).filter(([, peers]) => peers.length))
  for (const node of nodes) {
    if (node.resource?.aliasOf) continue
    const observed = node.id === 'local' ? hardware : node.hardware
    if (!observed) continue
    const aliases = nodes.filter(other => other.id === node.id || other.resource?.aliasOf === node.id).map(other => other.id)
    const models = rows.filter(model => aliases.includes(model.nodeId ?? 'local') && !sharded.has(model) && !model.deploymentId && !isEndpoint(model))
    bindings.push({nodeId:node.id, physicalNodeId:node.resource?.physicalNodeId, aliases})
    jobs.push({models,hardware:observed,settings})
  }
  const fallback = jobs.length
  if (!bindings.some(row => row.aliases.includes('local'))) jobs.push({models:[],hardware,settings})
  for (const [model,peers] of sharded) {
    rpc.push({id:model.id,nodeIds:[model.nodeId ?? 'local',...peers],status:model.status,index:jobs.length})
    // Expose only the coordinator's selected cards for inspection. This job is
    // never folded into a physical host's usage or any worker's allocation.
    const local = (model.nodeId ?? 'local') === 'local' && (model.deviceBinding || model.loadedModel?.deviceBinding)
    const loadedModel = model.loadedModel && {...model.loadedModel,resourceRpc:true}
    jobs.push({models:[{...model,loadedModel,resourceRpc:true}],hardware:local ? hardware : {},settings})
  }
  return {jobs, assemble(estimates) {
    const byNode = {}
    bindings.forEach((binding,index) => {
      const {nodeId,aliases} = binding
      byNode[nodeId] = {...estimates[index],...binding}
      for (const alias of aliases) if (alias !== nodeId) byNode[alias] = {...byNode[nodeId],nodeId:alias,aliasOf:nodeId}
    })
    const rpcPlans = rpc.map(({index,...binding}) => ({...binding,distributionKnown:false,
      aggregateDemandEstimate:estimates[index].models[0],message:'RPC 分片用量待运行时逐节点测量'}))
    return {...(byNode.local ?? estimates[fallback]),byNode,rpcPlans}
  }}
}

export function planResources({jobs,assemble}) {
  return assemble(jobs.map(estimateResources))
}

const closed = () => Object.assign(new Error('LocalInfer 正在重新加载，请稍后重试'),{code:'MANAGER_RELOADING',status:503})
const failed = () => Object.assign(new Error('无法完成本地资源计算，请稍后重试'),{code:'RESOURCE_WORKER_FAILED',status:503})

// One lazy, reusable worker per manager. Keep only one message in flight:
// cancellation can then discard queued previews before any expensive I/O.
export class ResourcePool {
  queue = []
  worker = null
  active = null
  closed = false

  async estimate({jobs,assemble},{signal,scope}={}) {
    signal?.throwIfAborted()
    if (this.closed) throw closed()
    const input = jobs.map(resourceProjection)
    // Only full status, never user previews, reuses completed estimates. The
    // scope is the exact (short-lived) catalog containing the file checks.
    if (scope && this.cache?.scope === scope && isDeepStrictEqual(input,this.cache.input)) {
      return assemble(structuredClone(this.cache.result))
    }
    const result = await this.run('resources',input,signal)
    if (scope && !this.closed) this.cache = {scope,input,result}
    return assemble(structuredClone(result))
  }

  run(kind,input,signal) {
    return new Promise((resolve,reject) => {
      signal?.throwIfAborted()
      if (this.closed) throw closed()
      let job = this.queue.find(job => job.kind === kind && isDeepStrictEqual(job.input,input))
      if (!job) {
        // Keep the original 12-job budget. Reserve just one extra, coalesced
        // slot for the library's path-only lookup (no model header reads).
        const hasLibrary = this.queue.some(row => row.kind === 'library')
        if (kind === 'library' ? hasLibrary : this.queue.length - Number(hasLibrary) >= 12) {
          throw Object.assign(new Error('资源计算队列已满，请稍后重试'),{code:'RESOURCE_QUEUE_FULL',status:429})
        }
        job = {kind,input,waiters:new Set()}
        this.queue.push(job)
      }
      const abort = () => {
        job.waiters.delete(waiter)
        if (!job.waiters.size && job !== this.active) this.queue.splice(this.queue.indexOf(job),1)
        reject(signal.reason)
      }
      const waiter = {resolve,reject,cleanup:() => signal?.removeEventListener('abort',abort)}
      job.waiters.add(waiter)
      signal?.addEventListener('abort',abort,{once:true})
      this.#dispatch()
    })
  }

  #dispatch() {
    if (this.active || this.closed) return
    const job = this.queue[0]
    if (!job) { this.worker?.unref(); return }
    this.active = job
    try {
      if (!this.worker) {
        const worker = new Worker(new URL('./resource-worker.js',import.meta.url), {
          env:{}, execArgv:[], resourceLimits:{maxOldGenerationSizeMb:768},
        })
        this.worker = worker
        worker.on('message',message => {
          if (this.worker !== worker || !this.active) return
          this.#finish(message.ok ? null : failed(), message.result)
          this.#dispatch()
        })
        worker.once('error',() => this.#fail(worker))
        worker.once('exit',() => this.#fail(worker))
      }
      this.worker.ref()
      job.timer = setTimeout(() => this.#fail(this.worker),30000)
      this.worker.postMessage({kind:job.kind,input:job.input})
    } catch { this.#fail(this.worker) }
  }

  #finish(error,result) {
    const job = this.queue.shift()
    clearTimeout(job.timer)
    this.active = null
    for (const waiter of job.waiters) {
      waiter.cleanup()
      if (error) waiter.reject(error)
      else waiter.resolve(result)
    }
  }

  #fail(worker) {
    if (this.worker !== worker) return
    this.worker = null
    void worker?.terminate()
    while (this.queue.length) this.#finish(failed())
  }

  async close() {
    this.closed = true
    const worker = this.worker
    this.worker = this.cache = null
    while (this.queue.length) this.#finish(closed())
    await worker?.terminate()
  }
}
