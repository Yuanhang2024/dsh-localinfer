import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { estimateProjection, estimateResources, resourceProjection } from '../lib/resources.js'
import { planResources, resourceInput } from '../lib/resource-pool.js'
import { prepareAutoLaunch } from '../lib/auto-launch.js'
import { NinferManager } from '../lib/manager.js'

const GiB = 2**30
const uuid = i => `GPU-abcdef00-1234-1234-1234-${String(i).padStart(12,'0')}`
const binding = (...ids) => ({type:'cuda',uuids:ids.map(uuid)})
const gpu = (index,free=14) => ({vendor:'nvidia',uuid:uuid(index),index,name:'private-name',memoryTotalBytes:16*GiB,memoryAvailableBytes:free*GiB})
const hardware = {memoryKind:'discrete',memoryTotalBytes:64*GiB,memoryAvailableBytes:45*GiB,gpus:[gpu(0,1),gpu(1),gpu(2)]}
const runtime = {backendId:'llamacpp',status:'ready',capabilities:{acceleratorEvidence:{cuda:'cli'}},
  flags:['model','host','port','alias','api-key','parallel','ctx-size','gpu-layers','tensor-split','split-mode']}
const model = {id:'test',engineType:'llamacpp',deviceBinding:binding(2,1),resolvedRuntime:runtime,
  options:{'tensor-split':'1,3','split-mode':'layer','ctx-size':512},resourceEstimates:{weightsBytes:8*GiB},
  modelConfig:{num_hidden_layers:1,num_key_value_heads:1,head_dim:64}}
const report = (changes={}, hw=hardware) => estimateResources({models:[{...model,...changes}],hardware:hw}).models[0].deviceBudget

test('ordered bound cards only, weights only, no untrusted selector or runtime data in worker projection', () => {
  const input = {models:[{...model,env:{PRIVATE:'private-env'},apiKey:'private-key',deviceBinding:{...binding(2,1),opaque:'private-extra'}}],hardware}
  const projection = resourceProjection(input)
  assert.doesNotMatch(JSON.stringify(projection),/private-|tensor-split.*1,3/)
  assert(!JSON.stringify(projection).includes(uuid(0)))
  const result = estimateProjection(projection).models[0].deviceBudget
  assert.deepEqual(result,report())
  assert.deepEqual(result.devices.map(d=>[d.index,d.weightsBytes,d.requiredBytes]),[[2,2*GiB,null],[1,6*GiB,null]])
  assert.equal(result.authoritative,false)
  for (const changes of [{resolvedRuntime:null},{options:{}},{options:{'tensor-split':'1'}},{options:{'tensor-split':'1,1','split-mode':'none'}},
    {options:{'tensor-split':'1,1',device:'CUDA1,CUDA0'}},{extraArgs:['--main-gpu','0']},{rpcNodeIds:['worker']}]) {
    assert(report(changes).devices.every(row=>row.weightsBytes===null))
  }
  const loaded = estimateResources({models:[{...model,status:'running',loadedModel:{...model,deviceBinding:binding(1),options:{}}}],hardware}).models[0]
  assert.equal(loaded.activeResources.deviceBudget.devices[0].index,1)
  assert.equal(loaded.deviceBudget.devices.length,2)
})

test('missing, stale, ambiguous, unsupported and shared devices are not assigned replacement capacity', () => {
  for (const [gpus,issue] of [[[], 'missing'],[[gpu(2),gpu(2)],'ambiguous'],[[{...gpu(2),measurementStale:true}],'stale'],[[{...gpu(2),vendor:'amd'}],'unsupported']]) {
    const result = report({}, {...hardware,gpus:[...gpus,gpu(1)]})
    assert.equal(result.distribution,'unavailable'); assert.equal(result.devices[0].status,issue)
    assert.equal(result.devices[0].totalBytes,null); assert.equal(result.devices[1].weightsBytes,null)
  }
  const shared = report({deviceBinding:binding(2)}, {...hardware,gpus:[{...gpu(2),sharesSystemMemory:true}]})
  assert.equal(shared.devices[0].totalBytes,null); assert.equal(shared.devices[0].availableBytes,null)
  assert.equal(report({deviceBinding:null}),undefined)
})

test('RPC coordinator GPU inventory carries no inferred shard demand into node budgets', () => {
  const result = planResources(resourceInput([{...model,rpcNodeIds:['worker']}],[{id:'local'},{id:'worker',hardware}],hardware,{}))
  const budget = result.rpcPlans[0].aggregateDemandEstimate.deviceBudget
  assert.equal(budget.distribution,'rpc'); assert.equal(budget.devices[0].index,2)
  assert(budget.devices.every(device=>device.weightsBytes===null && device.requiredBytes===null))
  assert.equal(result.byNode.local.planned.count,0); assert.equal(result.byNode.worker.planned.count,0)
  const draft = {...model,status:'running',rpcNodeIds:['worker'],loadedModel:{...model,deviceBinding:binding(1)}}
  const pending = planResources(resourceInput([draft],[{id:'local'},{id:'worker',hardware}],hardware,{}))
  assert.equal(pending.byNode.local.planned.count,0)
  assert.equal(pending.rpcPlans[0].aggregateDemandEstimate.activeResources.deviceBudget.devices[0].requiredBytes,null)
})

function fixture(t) {
  const dir = realpathSync(tmpdir()), root = mkdtempSync(join(dir,'device-budget-'))
  t.after(()=>{assert.equal(dirname(realpathSync(root)),dir);assert(root.startsWith(join(dir,'device-budget-')));rmSync(root,{recursive:true,force:true})})
  return root
}

test('automatic launch checks only selected GPUs, each independently, and fails closed on CPU or visibility fallback', async t => {
  const root = fixture(t)
  const path = join(root,'fixture.gguf'), header = Buffer.alloc(32)
  header.write('GGUF');header.writeUInt32LE(3,4);writeFileSync(path,header)
  const run = (changes={},hw=hardware,drop=false) => {
    const configured = {...model,modelPath:path,contextWindow:2048,options:{},...changes}
    return prepareAutoLaunch({store:{dataDir:root},hardwareProbe:async()=>hw,prepareRuntime:async()=>runtime,
      supportsLaunchScript:()=>true,artifact:()=>({available:true,bytes:GiB,format:'gguf'}),launchTarget:(id,patch)=>({...configured,...patch}),
      validateLaunchAssets:()=>{}, command:target=>({env:{CUDA_VISIBLE_DEVICES:drop?'':target.deviceBinding.uuids.join(',')}})},configured)
  }
  const result = await run()
  assert.equal(result.plan.blocked,undefined);assert.deepEqual(result.patch.deviceBinding,binding(2,1))
  assert.deepEqual(result.plan.budget.pools.slice(1).map(pool=>pool.index),[2,1])
  assert.doesNotMatch(JSON.stringify(result.plan),/private-|GPU-abcdef|fixture.gguf/)
  for (const changes of [{deviceBinding:binding(0,1)},{deviceBinding:binding(4)},{deviceBinding:binding(1,1)},
    {options:{device:'none'}},{options:{'main-gpu':0}},{options:{'tensor-split':'1,1'}},{options:{'n-gpu-layers':0}}]) {
    const rejected = await run(changes);assert.ok(rejected.plan.blocked);assert.equal(rejected.patch,undefined)
  }
  assert.ok((await run({},hardware,true)).plan.blocked)
  assert.ok((await run({},{...hardware,identityCached:true})).plan.blocked)
  for (const key of ['fit-device-limit','fit-unified-limit','fit_device_limit','kv-headroom-mib',
    'cuda-graph-allowance-mib','gpu-memory-utilization','mem-fraction-static','memory-limit','no-kv-offload']) {
    const rejected = await run({options:{[key]:'private-value'}})
    assert.match(rejected.plan.blocked,/显存.*手动/)
    assert.doesNotMatch(JSON.stringify(rejected.plan),/private-value/)
    assert.equal(rejected.patch,undefined)
  }
  const basalt = await run({engineType:'basalt',options:{'vram-reserve-mib':4096}})
  assert.match(basalt.plan.blocked,/显存.*手动/); assert.equal(basalt.patch,undefined)
  const unified = await run({deviceBinding:binding(2)}, {...hardware,memoryKind:'unified',gpus:[{vendor:'nvidia',uuid:uuid(2),sharesSystemMemory:true}]})
  assert.deepEqual(unified.plan.budget.pools.map(pool=>pool.kind),['unified'])
})

test('bound Python memory fractions cap admission, per-device budgets and launch arguments together', async t => {
  const root = fixture(t)
  writeFileSync(join(root,'config.json'),'{}')
  const {command,launchBindings,checkLaunchOptions} = NinferManager.prototype
  for (const [engineType,key,ctx,modelFlag] of [
    ['vllm','gpu-memory-utilization','max-model-len','model'],
    ['sglang','mem-fraction-static','context-length','model-path'],
  ]) {
    const run = async (cap, {free=14,deviceBinding=binding(2,1),extra={},support=true}={}) => {
      const configured = {id:'test',engineType,modelPath:root,contextWindow:1024,port:19000,extraArgs:[],deviceBinding,options:{[key]:cap,...extra}}
      const flags = ['host','port','api-key','served-model-name',modelFlag,ctx,...(support?[key]:[])]
      let args
      const result = await prepareAutoLaunch({store:{dataDir:root},launchBindings,checkLaunchOptions,
        supportsLaunchScript:()=>true,artifact:()=>({available:true,bytes:GiB,format:'hf-directory'}),
        hardwareProbe:async()=>({...hardware,gpus:[gpu(1,free),{...gpu(2,28),memoryTotalBytes:32*GiB}]}),
        prepareRuntime:async()=>({backendId:engineType,flags,status:'ready',path:join(root,'python')}),
        launchTarget:(id,patch)=>({...configured,...patch}),validateLaunchAssets:()=>{},
        command(target,params) {
          // Exercise the real argv builder without importing host visibility or spawning a process.
          args = command.call(this,target,{...params,scriptOnly:true}).args
          return {env:{CUDA_VISIBLE_DEVICES:target.deviceBinding?.uuids.join(',')}}
        }},configured)
      assert.equal(configured.options[key],cap)
      return {...result,args}
    }
    for (const [cap,free,expected] of [[0.25,14,0.25],[0.255,14,0.255],[0.7,5,0.25],[0.99,14,0.8]]) {
      const {plan,patch,args} = await run(cap,{free})
      assert.equal(plan.blocked,undefined)
      assert.equal(plan.values[key],expected); assert.equal(patch.options[key],expected)
      assert.deepEqual(plan.budget.pools.slice(1).map(pool=>pool.availableBytes),[32,16].map(size=>Math.floor(size*GiB*expected)))
      assert.equal(args.filter(arg=>arg==='--'+key).length,1)
      assert.equal(args[args.indexOf('--'+key)+1],String(expected))
    }
    const tooSmall = await run(0.2)
    assert.match(tooSmall.plan.blocked,/预算/); assert.equal(tooSmall.patch,undefined); assert.equal(tooSmall.args,undefined)
    for (const cap of [0,1.1,NaN,'0.25']) assert.match((await run(cap)).plan.blocked,/显存比例/)
    assert.match((await run(0.25,{support:false})).plan.blocked,/内存比例/)
    assert.match((await run(0.25,{extra:{[key.replaceAll('-','_')]:0.1}})).plan.blocked,/手动/)
    const legacy = await run(0.2,{deviceBinding:null})
    assert.equal(legacy.plan.blocked,undefined); assert.equal(legacy.patch.options[key],0.8)
  }
})
