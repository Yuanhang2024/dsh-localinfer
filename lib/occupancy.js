import { readFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const exec=promisify(execFile)
const finite=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null
const first=(...values)=>values.map(finite).find(value=>value!==null)??null
const MiB=1024**2
export function processRSS(pid){
  if(!Number.isInteger(pid)||pid<1)return null
  try{const status=readFileSync(`/proc/${pid}/status`,'utf8');const value=/^VmRSS:\s+(\d+)\s+kB$/m.exec(status);return value?Number(value[1])*1024:null}catch{return null}
}
function processChildren(pid){
  try{return readFileSync(`/proc/${pid}/task/${pid}/children`,'utf8').trim().split(/\s+/).map(Number).filter(value=>Number.isInteger(value)&&value>0)}catch{return []}
}
function ownedTree(pid){
  if(!Number.isInteger(pid)||pid<1)return []
  const seen=new Set(),stack=[pid]
  while(stack.length&&seen.size<256){const current=stack.pop();if(seen.has(current))continue;seen.add(current);stack.push(...processChildren(current))}
  return [...seen]
}
/** GPU values are overlapping allocation views, never extra physical memory. */
export function occupancySnapshot({hardware={},models=[],gpuProcesses=[],gpuDevices=[],now=new Date().toISOString()}={}){
  const unified=hardware.unifiedMemory===true
  const total=first(hardware.memoryTotalBytes,hardware.systemTotalBytes,hardware.memory?.totalBytes)
  const available=first(hardware.memoryAvailableBytes,hardware.systemAvailableBytes,hardware.memory?.availableBytes)
  const used=total!==null&&available!==null?Math.max(0,total-Math.min(total,available)):first(hardware.systemUsedBytes,hardware.memoryUsedBytes)
  const pools=[{id:unified?'unified':'system',name:unified?'统一内存':'系统内存',kind:unified?'unified':'system',totalBytes:total,usedBytes:used,availableBytes:available===null?null:total===null?available:Math.min(total,available),source:'os-memavailable',includesAllProcesses:true}]
  if(!unified)for(const gpu of gpuDevices){const capacity=first(gpu.totalBytes,gpu.memoryTotalBytes),free=first(gpu.freeBytes,gpu.memoryAvailableBytes),allocated=first(gpu.usedBytes,capacity!==null&&free!==null?Math.max(0,capacity-free):null);pools.push({id:String(gpu.id??gpu.uuid??pools.length),name:gpu.name??'GPU',kind:'gpu',totalBytes:capacity,usedBytes:allocated,availableBytes:free,source:'gpu-driver',includesAllProcesses:true})}
  const rows=models.filter(model=>['running','starting','stopping','loading','ready'].includes(model.status)).map(model=>{
    const pid=Number.isInteger(model.pid)&&model.pid>0?model.pid:null
    const pids=pid?ownedTree(pid):[]
    const measured=gpuProcesses.filter(process=>pids.includes(process.pid))
    const gpuKnown=measured.length>0&&measured.every(process=>finite(process.bytes)!==null)
    return {id:model.id,name:model.name,backendId:model.loadedModel?.engineType??model.engineType??'unknown',status:model.status,pid,rssBytes:pid?processRSS(pid):null,gpuAllocationBytes:gpuKnown?measured.reduce((sum,process)=>sum+process.bytes,0):null,gpuProcessCount:measured.length,source:pid?'process-rss-and-driver-view':'external-service-unattributed',additive:false,external:model.external===true||model.connectMode==='endpoint',notes:['RSS 与 GPU 分配用于归属参考，不与系统占用相加。',...(pids.length>1?['多进程后端的 RSS 仅展示主进程，工作进程与共享页未作为独立物理总量相加。']:[])]}
  })
  return {sampledAt:now,unified,pools,models:rows,notes:[unified?'统一内存只计一个物理池；GPU 分配已包含在其中。':'系统内存与独立 GPU 显存分别展示。','机器实际占用包含操作系统及其他任务；模型预算另列。','未知或外部服务占用保持未知，不以权重文件大小代替。']}
}
export class OccupancyMonitor{
  constructor({sampleMs=3000,query=exec}={}){this.sampleMs=sampleMs;this.query=query;this.sample=null;this.sampleAt=0;this.pending=null}
  async gpuViews(){
    if(this.sample&&Date.now()-this.sampleAt<this.sampleMs)return this.sample
    if(this.pending)return this.pending
    this.pending=(async()=>{
      const result={processes:[],devices:[]}
      const responses=await Promise.allSettled([
        this.query('nvidia-smi',['--query-compute-apps=pid,used_gpu_memory','--format=csv,noheader,nounits'],{timeout:2500,maxBuffer:1024*1024,windowsHide:true}),
        this.query('nvidia-smi',['--query-gpu=index,name,memory.total,memory.free,memory.used','--format=csv,noheader,nounits'],{timeout:2500,maxBuffer:1024*1024,windowsHide:true}),
      ])
      if(responses[0].status==='fulfilled')for(const line of responses[0].value.stdout.trim().split(/\r?\n/)){const [pid,memory]=line.split(',').map(value=>value.trim());if(/^\d+$/.test(pid))result.processes.push({pid:Number(pid),bytes:/^\d+(?:\.\d+)?$/.test(memory)?Number(memory)*MiB:null})}
      if(responses[1].status==='fulfilled')for(const line of responses[1].value.stdout.trim().split(/\r?\n/)){const [id,name,total,free,used]=line.split(',').map(value=>value.trim());if(id!==undefined&&/^\d+$/.test(id)){const bytes=value=>/^\d+(?:\.\d+)?$/.test(value)?Number(value)*MiB:null;result.devices.push({id:'gpu-'+id,name,totalBytes:bytes(total),freeBytes:bytes(free),usedBytes:bytes(used)})}}
      this.sample=result;this.sampleAt=Date.now();return result
    })()
    try{return await this.pending}finally{this.pending=null}
  }
  async snapshot(status){const gpu=await this.gpuViews();return occupancySnapshot({hardware:status.hardware,models:status.models,gpuProcesses:gpu.processes,gpuDevices:gpu.devices})}
}
