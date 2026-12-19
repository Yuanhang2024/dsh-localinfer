import test from 'node:test'
import assert from 'node:assert/strict'
import {occupancySnapshot,OccupancyMonitor} from '../lib/occupancy.js'
import {estimateResources} from '../lib/resources.js'
const GiB=1024**3

test('unified memory has one measured pool and never sums GPU allocation or model estimates',()=>{
 const s=occupancySnapshot({hardware:{unifiedMemory:true,memoryTotalBytes:128*GiB,memoryAvailableBytes:96*GiB},models:[{id:'external',name:'External',engineType:'vllm',connectMode:'endpoint',status:'running',bytes:80*GiB}],gpuDevices:[{id:'0',totalBytes:128*GiB,usedBytes:24*GiB,freeBytes:104*GiB}],gpuProcesses:[{pid:999999999,bytes:24*GiB}]})
 assert.equal(s.pools.length,1);assert.equal(s.pools[0].usedBytes,32*GiB)
 assert.equal(s.models[0].rssBytes,null);assert.equal(s.models[0].gpuAllocationBytes,null);assert.equal(s.models[0].additive,false)
})
test('discrete GPU and system capacities remain separate physical pools',()=>{
 const s=occupancySnapshot({hardware:{unifiedMemory:false,memoryTotalBytes:64*GiB,memoryAvailableBytes:40*GiB},gpuDevices:[{id:'0',name:'GPU A',totalBytes:24*GiB,usedBytes:10*GiB,freeBytes:14*GiB}]})
 assert.deepEqual(s.pools.map(p=>[p.kind,p.usedBytes]),[['system',24*GiB],['gpu',10*GiB]])
})
test('other backends keep unreported component budgets unknown rather than borrowing Ninfer formulas',()=>{
 for(const engineType of ['radiance','avalon','sglang','vllm']){
  const estimate=estimateResources({hardware:{unifiedMemory:true,memoryTotalBytes:128*GiB,memoryAvailableBytes:100*GiB},models:[{id:engineType,engineType,options:{'max-model-len':8192},artifact:{bytes:20*GiB,available:true},enabled:true}]})
  const row=estimate.models[0]
  assert.equal(row.breakdown.workspaceBytes,null);assert.equal(row.breakdown.cudaGraphBytes,null)
  assert.equal(row.breakdown.weightsBytes,null);assert.equal(row.context.logicalTokens,8192)
  assert.equal(row.context.selectedTokens,0);assert.equal(estimate.capacity.complete,false)
  assert.equal(row.totals.physicalBytes,0);assert.equal(estimate.capacity.systemUsedBytes,28*GiB)
 }
})
test('backend-provided measured weights are displayed as components but never added to machine occupancy',()=>{
 const row=estimateResources({models:[{id:'v',engineType:'vllm',status:'running',options:{},resourceMeasurements:{weightsBytes:16*GiB}}]}).models[0]
 assert.equal(row.activeResources.breakdown.weightsBytes,16*GiB)
 assert.equal(row.activeResources.components.find(c=>c.key==='weightsBytes').fidelity,'measured')
 assert.equal(row.activeResources.breakdown.deviceKVBytes,null)
})
test('GPU polling is cached and unavailable driver values stay unknown',async()=>{
 let calls=0
 const monitor=new OccupancyMonitor({query:async(_file,args)=>{calls++;return {stdout:args[0].includes('compute-apps')?'999999999, [N/A]\n':'0, NVIDIA GB10, [N/A], [N/A], [N/A]\n'}}})
 const one=await monitor.snapshot({hardware:{unifiedMemory:true},models:[]})
 const two=await monitor.snapshot({hardware:{unifiedMemory:true},models:[]})
 assert.equal(calls,2);assert.equal(one.pools.length,1);assert.equal(two.pools[0].totalBytes,null)
})

test('unified idle hosts skip discarded VRAM queries; live local models still sample attribution',async()=>{
 let calls=0
 const monitor=new OccupancyMonitor({query:async()=>{calls++;return {stdout:''}}})
 const hardware={memoryKind:'unified',unifiedMemory:true,memoryTotalBytes:100,memoryAvailableBytes:62}
 const idle=await monitor.snapshot({hardware,models:[{status:'stopped'},{status:'running',external:true}]})
 assert.equal(calls,0);assert.equal(idle.pools[0].usedBytes,38)
 await monitor.snapshot({hardware,models:[{pid:process.pid,id:'fixture',status:'running'}]})
 assert.equal(calls,2)
})
