import { readFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { gpuIdentity, gpuSharesSystemMemory, isNvidia, memoryKindFor, mergeGpuReadings, parseNvidiaCsv, staleGpu, unsupportedNvidiaQuery } from './hardware.js'
import { DisplaySample } from './telemetry-samples.js'

const exec=promisify(execFile)
const finite=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null
const first=(...values)=>values.map(finite).find(value=>value!==null)??null
const MiB=1024**2
export { isNvidia }
export const LEGACY_GPU_DEVICES = '--query-gpu=index,name,memory.total,memory.free,memory.used,temperature.gpu,utilization.gpu'
export const LEGACY_GPU_PROCESSES = '--query-compute-apps=pid,used_gpu_memory'
export const GPU_DEVICES = LEGACY_GPU_DEVICES + ',uuid,pci.bus_id,power.draw'
export const GPU_PROCESSES = LEGACY_GPU_PROCESSES + ',gpu_uuid'
const active = model => ['running','starting','stopping','loading','ready'].includes(model.status)
const externalModel = model => model.external===true || model.connectMode==='endpoint' || (model.nodeId??'local')!=='local'
export const localPids = models => models.filter(model => active(model) && !externalModel(model) && Number.isInteger(model.pid) && model.pid > 0).slice(0,256).map(model => model.pid)
export function processRSS(pid){
  if(!Number.isInteger(pid)||pid<1)return null
  if(process.platform!=='linux')return pid===process.pid?process.memoryUsage.rss():null
  try{const status=readFileSync(`/proc/${pid}/status`,'utf8');const value=/^VmRSS:\s+(\d+)\s+kB$/m.exec(status);return value?Number(value[1])*1024:null}catch{return null}
}
function processChildren(pid){
  if(process.platform!=='linux')return []
  try{return readFileSync(`/proc/${pid}/task/${pid}/children`,'utf8').trim().split(/\s+/).map(Number).filter(value=>Number.isInteger(value)&&value>0)}catch{return []}
}
function ownedTree(pid){
  if(!Number.isInteger(pid)||pid<1)return []
  const seen=new Set(),stack=[pid]
  while(stack.length&&seen.size<256){const current=stack.pop();if(seen.has(current))continue;seen.add(current);stack.push(...processChildren(current))}
  return [...seen]
}
export function processCounters(pids) {
  return new Map([...new Set(pids)].map(pid => [pid, { pids: ownedTree(pid), rssBytes: processRSS(pid) }]))
}

// One PID may span several GPUs; a parent and multiple workers may share one.
// Older drivers identify only the PID: retain the aggregate, never guess a GPU.
function deviceAllocations(measured, devices) {
  const rows = new Map()
  for (const process of measured) {
    const { uuid } = gpuIdentity({ uuid: process.uuid ?? process.gpu_uuid })
    if (!uuid) continue
    const key = uuid.toLowerCase()
    if (!rows.has(key)) {
      const cards = devices.filter(card => gpuIdentity(card).uuid?.toLowerCase() === key)
      const card = cards.length === 1 ? gpuIdentity(cards[0]) : {}
      rows.set(key, { uuid: card.uuid ?? uuid, index: card.index ?? null, bytes: 0 })
    }
    const row = rows.get(key)
    row.bytes = row.bytes !== null && finite(process.bytes) !== null ? row.bytes + process.bytes : null
  }
  return [...rows.values()]
}
/** GPU counters are reported separately and never added to the OS snapshot. */
export function occupancySnapshot({hardware={},models=[],gpuProcesses=[],gpuDevices=[],processes,now=new Date().toISOString()}={}){
  const memoryKind=memoryKindFor(hardware),unified=memoryKind==='unified'?true:memoryKind==='discrete'?false:null
  const total=first(hardware.memoryTotalBytes,hardware.systemTotalBytes,hardware.memory?.physicalTotalBytes,hardware.memory?.totalBytes)
  const available=first(hardware.memoryAvailableBytes,hardware.systemAvailableBytes,hardware.memory?.availableBytes)
  const used=total!==null&&available!==null?Math.max(0,total-Math.min(total,available)):first(hardware.systemUsedBytes,hardware.memoryUsedBytes,hardware.memory?.usedBytes)
  const pools=[{id:unified?'unified':'system',name:unified?'统一内存':'系统内存',kind:unified?'unified':'system',totalBytes:total,usedBytes:used,availableBytes:available===null?null:total===null?available:Math.min(total,available),source:'os-snapshot',includesAllProcesses:true}]
  const devices=mergeGpuReadings(hardware.gpus,gpuDevices)
  if(!unified)for(const gpu of devices){
    const sharesSystemMemory=gpuSharesSystemMemory(gpu)??(unified===false?false:null)
    if(sharesSystemMemory===true)continue
    const capacity=first(gpu.totalBytes,gpu.memoryTotalBytes),free=gpu.measurementStale?null:first(gpu.freeBytes,gpu.memoryAvailableBytes,gpu.memoryFreeBytes)
    const allocated=gpu.measurementStale?null:first(gpu.usedBytes,gpu.memoryUsedBytes,capacity!==null&&free!==null?Math.max(0,capacity-free):null)
    if(capacity===null&&allocated===null&&free===null)continue
    const identity=gpuIdentity(gpu)
    pools.push({id:String(identity.uuid??gpu.id??`device-${pools.length}`),...identity,name:gpu.name??'GPU',kind:'gpu',totalBytes:capacity,usedBytes:allocated,
      availableBytes:free??(capacity!==null&&allocated!==null?Math.max(0,capacity-allocated):null),source:gpu.evidence??'gpu-driver',includesAllProcesses:true,sharesSystemMemory,additive:false})
  }
  const rows=models.filter(active).map(model=>{
    const external=externalModel(model)
    const pid=!external&&Number.isInteger(model.pid)&&model.pid>0?model.pid:null
    // The display path supplies a worker snapshot. Never fall back to sync
    // procfs reads on the Host when the PID is new or a sample is pending.
    const reading=pid?processes?.get(pid):null
    const pids=processes?reading?.pids??[]:pid?ownedTree(pid):[]
    const rssBytes=processes?reading?.rssBytes??null:pid?processRSS(pid):null
    const owners=new Set(pids)
    const measured=gpuProcesses.filter(process=>owners.has(process.pid))
    const gpuKnown=measured.length>0&&measured.every(process=>finite(process.bytes)!==null)
    return {id:model.id,name:model.name,backendId:model.loadedModel?.engineType??model.engineType??'unknown',status:model.status,pid,rssBytes,
      gpuAllocations:deviceAllocations(measured,devices),gpuAllocationBytes:gpuKnown?measured.reduce((sum,process)=>sum+process.bytes,0):null,
      gpuProcessCount:measured.length,source:pid?'process-rss-and-driver-view':'external-service-unattributed',additive:false,external,notes:['RSS 与 GPU 分配用于归属参考，不与系统占用相加。',...(pids.length>1?['多进程后端的 RSS 仅展示主进程，工作进程与共享页未作为独立物理总量相加。']:[])]}
  })
  const note=unified?'统一内存只计一个物理池。':pools.length===1?'仅显示系统内存。':unified===false?'系统内存与独立 GPU 显存分别展示。':'显存共享关系不确定，设备读数与系统占用不可相加。'
  return {sampledAt:now,unified,memoryKind,pools,models:rows,notes:[note,'机器实际占用包含操作系统及其他任务；模型预算另列。','未知或外部服务占用保持未知，不以权重文件大小代替。']}
}
const number = (value, max) => /^\d+(?:\.\d+)?$/.test(value) && Number(value) <= max ? Number(value) : null
const bytes = value => {
  const mib = number(value,Number.MAX_SAFE_INTEGER / MiB)
  return mib === null ? null : mib * MiB
}
function parseProcesses(output) {
  const rows = []
  for (const line of output.trim().split(/\r?\n/)) {
    const [pid, memory, uuid] = line.split(',').map(s => s.trim())
    if (!/^\d+$/.test(pid) || !Number.isSafeInteger(Number(pid)) || Number(pid) < 1) continue
    rows.push({ pid: Number(pid), bytes: bytes(memory), ...gpuIdentity({ uuid }) })
  }
  return rows
}

export class OccupancyMonitor{
  constructor({sampleMs=3000,query=exec,now=Date.now}={}){
    this.query=query
    this.legacy=new Set()
    this.devices=new DisplaySample(sampleMs,now)
    this.processes=new DisplaySample(sampleMs,now)
  }
  async read(query,signal){
    const devices=query===GPU_DEVICES
    const legacy=devices?LEGACY_GPU_DEVICES:LEGACY_GPU_PROCESSES
    const read=async fields=>{
      const {stdout}=await this.query('nvidia-smi',[fields,'--format=csv,noheader,nounits'],
        {timeout:2000,maxBuffer:devices?65536:1024*1024,windowsHide:true,signal})
      return devices?parseNvidiaCsv(stdout,{query:fields}).map(gpu=>({...gpu,id:gpu.uuid??`gpu-${gpu.index}`})):parseProcesses(stdout)
    }
    if(this.legacy.has(query))return read(legacy)
    try{return await read(query)}catch(error){
      if(signal?.aborted || !(error.code==='GPU_QUERY_UNSUPPORTED'||unsupportedNvidiaQuery(error)))throw error
      const rows=await read(legacy)
      this.legacy.add(query)
      return rows
    }
  }
  // Catalog and live display share both reads. Idle unified hosts still need
  // GPU load and temperature in the live strip, but not a process listing.
  observe(hardware,attribute){
    if(!hardware?.gpus?.some(isNvidia))return {devices:[],processes:[],sampledAt:null}
    this.devices.refresh(signal=>this.read(GPU_DEVICES,signal))
    if(attribute)this.processes.refresh(signal=>this.read(GPU_PROCESSES,signal))
    const devices=this.devices.current()??[]
    return {devices,processes:attribute?this.processes.current()??[]:[],
      sampledAt:devices.length?new Date(this.devices.sampledAt).toISOString():null}
  }
  async gpuViews(){
    await Promise.all([this.devices.refresh(signal=>this.read(GPU_DEVICES,signal)),
      this.processes.refresh(signal=>this.read(GPU_PROCESSES,signal))])
    return {devices:this.devices.current()??[],processes:this.processes.current()??[]}
  }
  close(){this.devices.close();this.processes.close()}
  async snapshot(status){
    const gpus=status.hardware?.gpus
    const hasNvidia=!Array.isArray(gpus)||gpus.some(isNvidia)
    // A unified system has no additive VRAM pool. With no local process to
    // attribute, both driver queries would be thrown away by occupancySnapshot.
    const idleUnified=status.hardware?.memoryKind==='unified' && !(status.models??[]).some(model=>
      model.pid && !model.external && (model.nodeId??'local')==='local')
    const gpu=hasNvidia&&!idleUnified?await this.gpuViews():{}
    const hardware=hasNvidia&&!idleUnified&&!gpu.devices?.length&&gpus ?
      {...status.hardware,gpus:gpus.map(card=>isNvidia(card)?staleGpu(card):card)} : status.hardware
    return occupancySnapshot({hardware,models:status.models,gpuProcesses:gpu.processes,gpuDevices:gpu.devices})
  }
}
