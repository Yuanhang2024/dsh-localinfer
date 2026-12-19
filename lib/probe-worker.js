import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { basename } from 'node:path'
import { detectHardware, unsupportedNvidiaQuery } from './hardware.js'
import { collectLocalHardware, runProbeProcess } from './cluster.js'
import { GPU_DEVICES, GPU_PROCESSES, LEGACY_GPU_DEVICES, LEGACY_GPU_PROCESSES, processCounters } from './occupancy.js'
import { systemCounters } from './telemetry-samples.js'

// On Linux even async execFile() allocates the child synchronously. Forking
// from a large desktop Host can monopolize its event loop for hundreds of ms.
// This worker only accepts internally constructed, read-only probes. No route
// takes argv, cwd, timeout, environment or executable from an HTTP request.
const command = promisify(execFile)
const stopped = () => Object.assign(new Error('探测服务暂不可用，请稍后重试。'), {code:'PROBE_UNAVAILABLE', status:503})
const allowed = (program, args) => {
  if (program === 'nvidia-smi') return args.length === 2 && args[1] === '--format=csv,noheader,nounits' &&
    [GPU_PROCESSES,GPU_DEVICES,LEGACY_GPU_PROCESSES,LEGACY_GPU_DEVICES].includes(args[0])
  if (basename(program) === 'bash') return basename(args[0]) === 'launch_localinfer.sh' &&
    ['--defaults','--defaults-32k','--status','--preview'].includes(args[1])
  return /^python(?:3|\.exe)?$/.test(basename(program)) && args[0] === '-B' &&
    ['deployment_control.py','mia_serving_control.py'].includes(basename(args[1])) &&
    (args[2] === 'rank-status' || args[2] === 'start' && args.includes('--dry-run'))
}

async function run(message,signal) {
  signal.throwIfAborted()
  if (message.kind === 'hardware') return detectHardware({root:message.root})
  if (message.kind === 'local') return collectLocalHardware()
  if (message.kind === 'system') {
    const counters = await systemCounters()
    signal.throwIfAborted()
    return { ...counters, processes: processCounters(message.pids) }
  }
  if (message.kind === 'ssh') {
    const spec=message.invocation
    if (spec.file !== 'ssh' || JSON.parse(spec.input).action !== 'probe') throw stopped()
    return runProbeProcess(spec,{signal,timeoutMs:message.timeoutMs})
  }
  const {program,args,options}=message
  if (message.kind !== 'query' || !allowed(program,args)) throw stopped()
  const env = options.profile ? {...process.env,...options.env} : options.env
  return command(program,args,{env,signal,cwd:options.cwd,windowsHide:true,timeout:options.timeout,maxBuffer:options.maxBuffer,
    ...(program==='nvidia-smi' && {killSignal:'SIGKILL'})})
}

if (!isMainThread && workerData?.studioProbe) {
  const active=new Map()
  parentPort.on('message', async message => {
    const {id} = message
    if (message.abort) {active.get(id)?.abort();return}
    const controller = new AbortController()
    active.set(id,controller)
    try { parentPort.postMessage({id,result:await run(message,controller.signal)}) }
    catch (failure) {
      // Controller diagnostics parse the original JSON stdout locally. Never
      // propagate a Node child-process exception containing its command line.
      const code = message.program === 'nvidia-smi' && unsupportedNvidiaQuery(failure) ? 'GPU_QUERY_UNSUPPORTED'
        : typeof failure.code === 'string' ? failure.code : 'PROBE_FAILED'
      parentPort.postMessage({id,error:{code,status:failure.status,stdout:failure.stdout,
        message:message.kind==='ssh' ? String(failure.message).slice(0,600) : '只读探测未完成。'}})
    } finally {active.delete(id)}
  })
}

export class ProbeWorker {
  #worker
  #pending = new Map()
  #closed = false
  #serial = 0
  #hardware

  hardware = ({root}) => {
    if (!this.#hardware) this.#hardware = this.#send({kind:'hardware',root}).finally(()=>{this.#hardware=null})
    return this.#hardware.then(value => structuredClone(value))
  }
  local = () => this.#send({kind:'local'})
  system = (pids,signal) => this.#send({kind:'system',pids},signal)
  ssh = (invocation,{timeoutMs,signal}) => this.#send({kind:'ssh',invocation,timeoutMs},signal)
  query = (program,args,{cwd,timeout,maxBuffer,env,signal}={}) => {
    const profile = args[0] === '-B'
    // The controller already inherits the Host environment in its worker.
    // Send only its explicit offline-policy overrides, not a copy of secrets.
    if (profile) env=Object.fromEntries(['PYTHONDONTWRITEBYTECODE','HF_HUB_OFFLINE','TRANSFORMERS_OFFLINE','NINFER_IPV6_ONLY']
      .filter(key=>env?.[key]!==undefined).map(key=>[key,env[key]]))
    return this.#send({kind:'query',program,args,options:{cwd,timeout,maxBuffer,profile,env}},signal)
  }

  #create() {
    const worker = new Worker(new URL('./probe-worker.js',import.meta.url),{execArgv:[],workerData:{studioProbe:true}})
    this.#worker=worker
    worker.on('message', ({id,result,error}) => {
      if (this.#worker!==worker) return
      const waiter=this.#pending.get(id)
      if (waiter) {
        this.#pending.delete(id);waiter.cleanup()
        if (error) waiter.reject(Object.assign(stopped(),error)); else waiter.resolve(result)
      }
      if (!this.#pending.size) worker.unref()
    })
    worker.once('error',()=>this.#reset(worker))
    worker.once('exit',()=>this.#reset(worker))
    return worker
  }
  #reset(worker) {
    if (worker !== this.#worker) return
    this.#worker=null
    for (const waiter of this.#pending.values()) {waiter.cleanup();waiter.reject(stopped())}
    this.#pending.clear()
  }
  #send(message,signal) {
    return new Promise((resolve,reject)=>{
      signal?.throwIfAborted()
      if (this.#closed || this.#pending.size>=48) throw stopped()
      const worker=this.#worker??this.#create(), id=++this.#serial
      const abort=()=>{ if (this.#pending.has(id)) worker.postMessage({id,abort:true}) }
      const cleanup=()=>signal?.removeEventListener('abort',abort)
      const settle=value=>signal?.aborted ? reject(signal.reason) : resolve(value)
      this.#pending.set(id,{resolve:settle,reject,cleanup})
      signal?.addEventListener('abort',abort,{once:true});worker.ref()
      try {worker.postMessage({...message,id})} catch (err) {
        this.#pending.delete(id);cleanup();if (!this.#pending.size) worker.unref();reject(err)
      }
    })
  }
  async close() {
    this.#closed=true
    const worker=this.#worker
    if (!worker) return
    for (const id of this.#pending.keys()) worker.postMessage({id,abort:true})
    if(this.#pending.size) await new Promise(resolve => {
      const done=()=>{ if(!this.#pending.size){clearTimeout(timer);worker.off('message',done);resolve()} }
      const timer=setTimeout(()=>{worker.off('message',done);resolve()},4500)
      worker.on('message',done)
    })
    this.#reset(worker);await worker.terminate()
  }
}
