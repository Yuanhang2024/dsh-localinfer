import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ClusterManager } from '../lib/cluster.js'
import { ConfigStore } from '../lib/config.js'
import { NinferManager } from '../lib/manager.js'
import { sshNodeIdentity } from '../lib/remote-bindings.js'
import { estimateResources } from '../lib/resources.js'

const GiB = 1024 ** 3
const posixOnly = {skip: process.platform === 'win32' && 'Temporary shebang server fixture'}
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b }
const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b }
const text = s => Buffer.concat([u64(Buffer.byteLength(s)),Buffer.from(s)])
const cpu = (free = 24) => ({cpu:{availableCores:12},gpus:[],memoryTotalBytes:32*GiB,memoryAvailableBytes:Math.floor(free*GiB)})
const gpu = (...free) => ({...cpu(),memoryKind:'discrete',gpus:free.map(value=>({vendor:'nvidia',name:'test-card',
  memoryTotalBytes:16*GiB,memoryAvailableBytes:Math.floor(value*GiB)}))})
const catalog = id => Response.json({data:[{id}]})
const llamaFlags = ['model','host','port','api-key','alias','ctx-size','parallel','gpu-layers','device','batch-size','ubatch-size',
  'kv-unified','threads','threads-batch','offline','rpc','spec-type','spec-draft-model']

function fixture(t, hardware = cpu()) {
  const root = mkdtempSync(join(tmpdir(),'localinfer-auto-'))
  const store = new ConfigStore({dataDir:root})
  store.update(config => { config.settings.startupTimeoutMs = 5000 })
  const manager = new NinferManager({store, hardwareProbe:async()=>structuredClone(hardware),
    fetchImpl:()=>assert.fail('Unexpected network request')})
  t.after(async () => {
    await manager.close()
    await manager.cluster?.close()
    const path = realpathSync(root)
    assert(path.startsWith(join(realpathSync(tmpdir()),'localinfer-auto-')))
    rmSync(path,{recursive:true,force:true})
  })
  return {root,store,manager}
}

function gguf(path, native = 32768, extra = {}) {
  const fields = native ? {'general.architecture':'llama','llama.context_length':native,'llama.block_count':32,
    'llama.embedding_length':4096,'llama.attention.head_count':32,'llama.attention.head_count_kv':8,...extra} : {}
  const body = Object.entries(fields).flatMap(([key,value]) => [text(key),u32(typeof value==='string'?8:4),typeof value==='string'?text(value):u32(value)])
  const header = Buffer.concat([Buffer.from('GGUF'),u32(3),u64(1),u64(body.length/3),...body,
    text('token_embd.weight'),u32(2),u64(4),u64(4),u32(30),u64(0)])
  const out = Buffer.alloc(Math.ceil(header.length/32)*32+32)
  header.copy(out); writeFileSync(path,out)
}

function ninfer(path) {
  const config = {model_type:'llama',num_hidden_layers:32,hidden_size:4096,num_attention_heads:32,num_key_value_heads:8,
    head_dim:128,max_position_embeddings:16384}
  const json = Buffer.from(JSON.stringify({components:{text:{config}},files:[{payload_bytes:64}],
    bindings:{'text/token_embedding':{object:'x'}},objects:[{id:'x',kind:'tensor',bytes:64,offset:0}]}))
  const out = Buffer.alloc(4096+64)
  Buffer.from([78,73,78,70,69,82,0,3]).copy(out); u64(json.length).copy(out,8); json.copy(out,32)
  writeFileSync(path,out)
}

function mockRuntime(manager, flags = llamaFlags) {
  manager.prepareRuntime = async model => ({path:process.execPath,status:'ready',source:'registered',backendId:model.engineType,
    capabilities:{acceleratorEvidence:{cuda:'cli'}},env:{},flags})
}

function local(t, {hardware = gpu(16), native = 32768, flags = llamaFlags, options = {}, engineType = 'llamacpp'} = {}) {
  const f = fixture(t,hardware), path = join(f.root,'model.gguf')
  gguf(path,native); mockRuntime(f.manager,flags)
  const {id} = f.manager.createModel({id:'local',modelPath:path,engineType,enginePath:process.execPath,options})
  return {...f,id,path}
}

async function managed(t, {manual = false} = {}) {
  const f = fixture(t,gpu(12)), path = join(f.root,'secret-model.gguf'), bin = join(f.root,'llama-server.mjs')
  gguf(path)
  const engine = new URL('./fixtures/engine.mjs',import.meta.url).href
  writeFileSync(bin, `#!${process.execPath}
if (process.argv.includes('--version')) console.log('llama.cpp built with CUDA')
else if (process.argv.includes('--help')) console.log('llama.cpp ${llamaFlags.map(key=>'--'+key).join(' ')}')
else await import(${JSON.stringify(engine)})
`,{mode:0o700})
  const socket = createServer()
  await new Promise((resolve,reject) => socket.once('error',reject).listen(0,'127.0.0.1',resolve))
  const {port} = socket.address()
  await new Promise(resolve => socket.close(resolve))
  if (!manual) await f.manager.runtimes.import({id:'mock',backendId:'llamacpp',path:bin})
  const {id} = f.manager.createModel({id:'local',port,engineType:'llamacpp',modelPath:path,
    ...(manual ? {enginePath:bin} : {engineRuntimeId:'mock'}),env:{PRIVATE:'fixture-private'},
    options:{host:'127.0.0.1',alias:'private-identity','api-key':'fixture-token','ctx-size':512,'n-gpu-layers':0,device:'none'}})
  f.manager.fetch = (url,options) => {
    assert.equal(new URL(url).origin,`http://127.0.0.1:${port}`)
    assert.equal(options.headers.authorization,'Bearer fixture-token')
    return fetch(url,options)
  }
  return {...f,id,path,bin}
}

test('automatic launch reprices at start, keeps live identity/auth, and leaves all manual choices untouched', posixOnly, async t => {
  const {store,manager,id,root} = await managed(t)
  manager.saveLaunchPreset(id,{name:'manual'})
  const saved = structuredClone(store.value)
  const preview = await manager.autoLaunchPlan(id)
  assert.equal(preview.blocked,undefined)
  assert.equal(preview.mode,'auto'); assert.equal(preview.supported,true)
  assert.equal(preview.values['ctx-size'],32768); assert.equal(preview.values.parallel,4)
  assert.equal(preview.values['n-gpu-layers'],999)
  assert(!JSON.stringify(preview).includes(root)); assert.doesNotMatch(JSON.stringify(preview),/private|token-secret|fixture-token|--api-key|--model/)
  assert.equal(manager.entry(id).status,'stopped'); assert.deepEqual(store.value,saved)
  preview.values['ctx-size'] = 128
  manager.hardwareProbe = async () => gpu(4)
  const result = await manager.startAuto(id)
  assert.deepEqual(Object.keys(result).sort(),['id','ok','plan','status'])
  assert.equal(result.status,'starting')
  assert.equal(result.plan.values.parallel,1); assert(result.plan.values['ctx-size'] < 32768 && result.plan.values['ctx-size'] >= 8192)
  assert.equal(result.plan.values['ctx-size']%256,0)
  const state = manager.entry(id), child = state.child
  assert.equal((await manager.status()).models[0].activeLaunchMode,'auto')
  await state.startup
  assert.equal(state.loadedModel.options.alias,'private-identity')
  assert.equal(state.loadedModel.options['ctx-size'],result.plan.values['ctx-size'])
  assert.equal(state.loadedModel.env.PRIVATE,'fixture-private')
  assert.match(state.loadedModel.launchScript,/--gpu-layers 999/)
  assert.doesNotMatch(state.loadedModel.launchScript,/fixture-token|--device none/)
  const row = (await manager.status()).models[0]
  assert.equal(row.activeLaunchMode,'auto'); assert.equal(row.activeLaunchPreset,null)
  await assert.rejects(manager.startAuto(id),{code:'MODEL_ALREADY_RUNNING'})
  assert.equal(state.child,child); assert.deepEqual(store.value,saved)
  await manager.stop(id)
  assert.equal((await manager.status()).models[0].activeLaunchMode,null)
  await manager.ensureRunning(id)
  assert.equal(state.loadedModel.options['ctx-size'],512); assert.equal((await manager.status()).models[0].activeLaunchMode,null)
  await manager.stop(id)
})

test('native ceiling, shared KV, concurrency reduction, per-card budgeting and conservative CPU fallback', async t => {
  const {manager,id,path} = local(t,{hardware:gpu(6.35)})
  let plan = await manager.autoLaunchPlan(id)
  assert.equal(plan.budget.availableBytes,null)
  assert.equal(plan.budget.requiredBytes,null)
  assert.deepEqual(plan.budget.pools.map(pool=>pool.kind),['host','device'])
  assert(plan.budget.pools.every(pool=>pool.availableBytes >= pool.requiredBytes))
  assert.equal(plan.values['ctx-size'],32768)
  assert(plan.values.parallel >= 1 && plan.values.parallel < 4)
  assert(plan.reasons.some(text=>text.includes('并发')))
  manager.hardwareProbe = async () => gpu(4,4)
  plan = await manager.autoLaunchPlan(id)
  assert(plan.values['ctx-size'] < 32768); assert.equal(plan.values.parallel,1)
  assert.equal(plan.values['n-gpu-layers'],999)
  manager.hardwareProbe = async () => gpu(16,1)
  plan = await manager.autoLaunchPlan(id)
  assert.equal(plan.values['n-gpu-layers'],0); assert.equal(plan.values.device,'none')
  assert.equal(plan.budget.pools.length,1)
  assert.equal(plan.budget.pools[0].kind,'host')
  assert.equal(plan.budget.requiredBytes,plan.budget.weightsBytes+plan.budget.cacheBytes+plan.budget.scratchBytes)
  assert(plan.budget.availableBytes < cpu().memoryAvailableBytes)
  mockRuntime(manager,llamaFlags.filter(flag=>!['kv-unified','threads-batch'].includes(flag)))
  manager.hardwareProbe = async () => gpu(16)
  plan = await manager.autoLaunchPlan(id)
  assert.equal(plan.values.parallel,1); assert(!Object.hasOwn(plan.values,'kv-unified')); assert(!Object.hasOwn(plan.values,'threads-batch'))
  gguf(path,4095)
  plan = await manager.autoLaunchPlan(id)
  assert(plan.values['ctx-size']<=4095); assert.equal(plan.values['ctx-size']%256,0)
  manager.hardwareProbe = async () => ({...gpu(16),...cpu(3),memoryKind:'unified',gpus:[{vendor:'nvidia',memoryAvailableBytes:16*GiB}]})
  truncateSync(path,2*GiB)
  assert.match((await manager.autoLaunchPlan(id)).blocked,/预算/)
})

test('GB10 CUDA builds can offload against a single shared physical pool without VRAM counters', async t => {
  const hardware = {cpu:{architecture:'arm64',availableCores:20},memory:{kind:'unified',physicalTotalBytes:121*GiB,availableBytes:110*GiB},
    gpus:[{vendor:'nvidia',name:'NVIDIA GB10',memoryTotalBytes:null,memoryAvailableBytes:null,sharesSystemMemory:true}]}
  const {manager,id} = local(t,{hardware,options:{'spec-type':'draft-mtp','n-gpu-layers':0,device:'none'}})
  const plan = await manager.autoLaunchPlan(id)
  assert.equal(plan.blocked,undefined); assert.equal(plan.values['n-gpu-layers'],999)
  assert.match(plan.reasons.join(''),/共享内存不叠加/)
  assert.equal(plan.values.parallel,1)
  manager.hardwareProbe = async () => ({...hardware,memory:{...hardware.memory,availableBytes:7*GiB}})
  assert.match((await manager.autoLaunchPlan(id)).blocked,/预算/)
})

test('local estimates do not require membership in the plan and never grant it', async t=>{
  const {manager,id,store}=local(t);
  manager.configure(id,{enabled:false});
  const previous=structuredClone(store.value);
  const estimate=await manager.autoLaunchPlan(id);
  assert.equal(estimate.blocked,undefined);
  assert.equal(estimate.values['ctx-size'],32768);
  assert.deepEqual(store.value,previous);
  await assert.rejects(manager.startAuto(id),{code:'MODEL_DISABLED'});
  assert.equal(manager.entry(id).child,null);
  const revision=store.value.revision;
  assert.throws(()=>manager.configure(id,{enabled:true},{localLaunch:{mode:'auto'},expectedRevision:revision-1}),{code:'MODEL_CONFIG_CHANGED'});
  assert.throws(()=>manager.configure(id,{enabled:true,rpcNodeIds:['worker']},{localLaunch:{mode:'manual'},expectedRevision:revision}),{code:'MODEL_CONFIG_CHANGED'});
  assert.deepEqual(store.value,previous);
  const ack=manager.configure(id,{enabled:true},{localLaunch:{mode:'auto'},expectedRevision:revision});
  assert.equal(ack.revision,revision+1);
  assert.equal(manager.model(id).enabled,true);
  assert.equal(manager.entry(id).child,null);
});

test('missing data, unverified flags, stale assets, parameter overrides, cancellation and concurrent edits fail closed', async t => {
  const {manager,id,store} = local(t,{native:null,engineType:'avalon'})
  const plan = await manager.autoLaunchPlan(id)
  assert.equal(plan.values['ctx-size'],4096); assert.equal(plan.values.parallel,1); assert(plan.warnings.length)
  mockRuntime(manager,llamaFlags.filter(key=>key!=='ctx-size'))
  assert.match((await manager.autoLaunchPlan(id)).blocked,/上下文/)
  mockRuntime(manager)
  manager.hardwareProbe = async () => ({gpus:[]})
  await assert.rejects(manager.startAuto(id),{code:'AUTO_LAUNCH_BLOCKED'})
  await assert.rejects(manager.startAuto(id,{restart:true}),{code:'NINFER_CONFIG'})
  await assert.rejects(manager.startAuto(id,{signal:AbortSignal.abort()}),{name:'AbortError'})
  manager.hardwareProbe = async () => { store.update(value=>{value.models[0].enabled=false}); return cpu() }
  await assert.rejects(manager.startAuto(id),{code:'AUTO_LAUNCH_STALE'})
  await assert.rejects(manager.startAuto(id),{code:'MODEL_DISABLED'})
  assert.equal(manager.entry(id).child,null)
  manager.configure(id,{enabled:true,extraArgs:['--ctx-size','4096']})
  manager.hardwareProbe = async () => cpu()
  assert.match((await manager.autoLaunchPlan(id)).blocked,/额外/)
})

test('manual runtime validation, no eviction, and revocation on executable or asset changes', posixOnly, async t => {
  const {manager,id,path,bin,store} = await managed(t,{manual:true})
  store.update(config => { config.settings.multiModel=false })
  const other = manager.entry('other')
  other.child = {pid:1234}; other.status = 'running'
  manager.stopInternal = () => assert.fail('No other process may be stopped')
  await assert.rejects(manager.startAuto(id),{code:'MODEL_BUSY'})
  assert.equal(other.status,'running'); other.child = null
  const original = manager.prepareRuntime.bind(manager)
  let count = 0
  manager.prepareRuntime = async (...args) => {
    const runtime = await original(...args)
    if (++count===2) gguf(path,2048)
    return runtime
  }
  await assert.rejects(manager.startAuto(id),{code:'AUTO_LAUNCH_STALE'})
  writeFileSync(bin,'#!/usr/bin/env node\nprocess.exit(99)\n')
  assert.match((await manager.autoLaunchPlan(id)).blocked,/运行时/)
  assert.deepEqual(store.value.runtimes,[]); assert.equal(manager.entry(id).child,null)
})

test('NInfer charges the whole shared KV pool per lane without inheriting stale KVMem or nonexistent draft defaults', async t => {
  const {manager,root} = fixture(t,gpu(7))
  const path = join(root,'model.ninfer'); ninfer(path)
  mockRuntime(manager,['host','port','api-key','model-id','max-context','max-concurrency','prefill-chunk','kv-dtype','kv-capacity','no-prefix-reuse'])
  const {id} = manager.createModel({id:'packed',modelPath:path,engineType:'ninfer',enginePath:process.execPath})
  const {values,blocked} = await manager.autoLaunchPlan(id)
  assert.equal(blocked,undefined); assert.equal(values['max-context'],16384)
  assert.equal(values['max-concurrency'],2)
  assert.equal(values['kv-capacity'],'32768'); assert.equal(values['kv-dtype'],'bf16'); assert.equal(values['no-prefix-reuse'],true)
  assert(!Object.hasOwn(values,'kvmem-budget')); assert(!Object.hasOwn(values,'spec'))
  const row = estimateResources({models:[{...manager.model(id),activeLaunchMode:'auto',status:'running',loadedModel:{...manager.model(id),options:values}}],hardware:gpu(7)}).models[0]
  assert.equal(row.activeResources.context.devicePoolTokens,32768)
  assert.equal(row.activeResources.context.selectedTokens,0)
  manager.hardwareProbe = async () => cpu()
  assert.match((await manager.autoLaunchPlan(id)).blocked,/设备/)
})

test('TensorFold, Basalt and Python services use native context/concurrency keys, hardware and CLI limits', async t => {
  const {manager,root} = fixture(t,gpu(16))
  const pack = Buffer.alloc(65538); pack.write('BASALTMF'); pack.writeUInt32LE(2,8); pack.writeUInt32LE(2,12); pack.writeBigUInt64LE(BigInt(pack.length),16)
  for (const [i,key] of ['gguf','meta'].entries()) {
    const offset = 64+128*i
    pack.write(key,offset); pack.writeBigUInt64LE(BigInt(65536+i),offset+64); pack.writeBigUInt64LE(1n,offset+72)
  }
  const basalt = join(root,'model.basalt'); writeFileSync(basalt,pack)
  const hf = join(root,'hf'); mkdirSync(hf)
  const header = Buffer.from(JSON.stringify({w:{dtype:'F16',shape:[1],data_offsets:[0,2]}}))
  writeFileSync(join(hf,'model.safetensors'),Buffer.concat([u64(header.length),header,Buffer.alloc(2)]))
  for (const [backend,ctx,parallel,idKey,modelKey,extra] of [
    ['basalt','max-context','max-running','alias','model','ple-io'],
    ['tensorfold','context','parallel','name','drafter','backend'],
    ['vllm','max-model-len','max-num-seqs','served-model-name','model','gpu-memory-utilization'],
    ['sglang','context-length','max-running-requests','served-model-name','model-path','mem-fraction-static'],
  ]) {
    writeFileSync(join(hf,'config.json'),JSON.stringify({model_type:'llama',max_position_embeddings:2048,
      ...(backend==='tensorfold'&&{quantization:{mode:'affine',bits:4,group_size:64}})}))
    mockRuntime(manager,['host','port','api-key',idKey,modelKey,ctx,parallel,extra,'no-update-check'])
    const {id} = manager.createModel({id:backend,modelPath:backend==='basalt'?basalt:hf,enginePath:process.execPath,engineType:backend})
    const plan = await manager.autoLaunchPlan(id)
    assert.equal(plan.blocked,undefined,backend); assert.equal(plan.values[parallel],1)
    assert.equal(plan.values[ctx],backend==='basalt'?4096:2048)
    assert.equal(plan.values[extra],backend==='tensorfold'?'cuda':backend==='basalt'?'direct':0.8)
    assert(!Object.hasOwn(plan.values,'ctx-size')); assert(plan.warnings.length)
  }
})

test('API endpoints verify current identity only, never leak credentials, own an upstream or persist a plan', async t => {
  const {manager,store} = fixture(t)
  let calls = 0, advertised = 'tenant/model'
  manager.fetch = async (url,{headers}) => {
    assert.equal(url,'https://private.invalid/path/v1/models'); assert.equal(headers.authorization,'Bearer access-secret'); calls++
    return catalog(advertised)
  }
  const {id} = await manager.importEndpoint({id:'api',baseUrl:'https://private.invalid/path',remoteModelId:advertised,apiKey:'access-secret',
    options:{alias:'do-not-leak',temperature:0.4}})
  const saved = structuredClone(store.value)
  const plan = await manager.autoLaunchPlan(id)
  assert.equal(calls,1); assert.deepEqual(plan.values,{}); assert.match(plan.reasons.join(''),/服务端管理/)
  assert.doesNotMatch(JSON.stringify(plan),/private|secret|tenant|do-not-leak/)
  const result = await manager.startAuto(id)
  assert.equal(result.status,'running'); assert.equal(calls,2)
  const row = (await manager.status()).models[0]
  assert.equal(row.activeLaunchMode,'auto'); assert.equal(row.processOwned,false); assert.equal(row.external,true)
  await manager.stop(id); advertised='other'
  await assert.rejects(manager.startAuto(id),{code:'ENDPOINT_MODEL_MISMATCH'})
  assert.deepEqual(store.value,saved)
})

test('SSH uses only a freshly measured bound node, verifies the exact Agent plan twice and rejects adoption', async t => {
  const {manager,store} = fixture(t)
  const id = 'ssh-model', path = '/srv/private.gguf'
  let available = 2, changed = false, occupied = false, starts = 0, previews = 0, pid = null, mapped = false
  let observedAt = new Date(Date.now()+4800).toISOString()
  const cluster = manager.cluster = new ClusterManager({store,
    tunnelFactory:async () => {const closed = Promise.withResolvers(); return {baseURL:'http://127.0.0.1:19111',closed:closed.promise,close:async()=>closed.resolve()}},
    sshRunner:async ({input}) => {
      const {action,model,enginePath,script} = JSON.parse(input)
      const reply = fields => ({stdout:JSON.stringify({ok:true,id,...fields})})
      if (action==='probe') return reply({agentVersion:2,launchPreview:true,hardware:{...cpu(available),observedAt}})
      if (action==='preview-tunnel') {
        previews++
        const {host,...options} = model.options
        if (changed && script) options.parallel=2
        const args = ['--model',path,'--host',host,'--port',String(model.port),'--alias',id,'--api-key','<managed>',
          ...(mapped?['--ple',model.engramPath,'--override-tensor','per_layer_token_embd=CPU']:[]),
          ...Object.entries(options).flatMap(([key,value])=>['--'+key,String(value)])]
        return reply({file:enginePath,args,options})
      }
      if (action==='status') return reply({status:occupied || pid?'running':'stopped',pid:pid??(occupied?3333:null)})
      if (action==='stop') {pid=null; return reply({status:'stopped'})}
      assert.equal(action,'start-tunnel'); assert.equal(model.artifactPath,path); assert.equal(model.options['ctx-size'],2048)
      starts++; pid=3334; return reply({status:'starting',pid})
    }})
  cluster.upsert({id:'peer',kind:'ssh',host:'peer.invalid',agentPath:'/opt/agent.mjs',remoteRoot:'/srv'})
  store.update(config=>config.models.push({id,name:'test',port:19001,enabled:true,nodeId:'peer',engineType:'llamacpp',enginePath:'/opt/llama-server',
    sourcePath:path,artifactPath:path,modelPath:path,draftPath:'',connectMode:'managed',contextWindow:2048,options:{'ctx-size':128},env:{},extraArgs:[],
    remoteBinding:{connection:sshNodeIdentity(cluster.node('peer')),runtimeId:'mock',runtimeName:'mock',format:'gguf',bytes:GiB,components:['text'],modelRoots:['/srv'],runtimeRoots:['/opt']}}))
  const saved = structuredClone(store.value)
  manager.fetch = async ()=>catalog(id)
  manager.hardwareProbe = () => assert.fail('SSH should not spend host memory')
  assert.match((await manager.autoLaunchPlan(id)).blocked,/预算/)
  available=12; changed=true
  await assert.rejects(manager.startAuto(id),{code:'AUTO_LAUNCH_STALE'})
  changed=false; occupied=true
  await assert.rejects(manager.startAuto(id),{code:'MODEL_NOT_OWNED'}); assert.equal(starts,0)
  occupied=false
  const result = await manager.startAuto(id); await manager.entry(id).startup
  assert.equal(starts,1); assert.equal(previews,6); assert.doesNotMatch(JSON.stringify(result),/private|\/srv|\/opt|--api-key/)
  assert.equal(manager.entry(id).loadedModel.options['ctx-size'],2048); assert.deepEqual(store.value,saved)
  await manager.stop(id)
  for (observedAt of [undefined,'invalid',new Date(Date.now()-90_000).toISOString(),new Date(Date.now()+90_000).toISOString()]) {
    assert.match((await manager.autoLaunchPlan(id)).blocked,/时钟/)
  }
  observedAt = new Date().toISOString()
  store.update(config=>{config.models[0].engramPath='/srv/table.gguf'})
  assert.match((await manager.autoLaunchPlan(id)).blocked,/Engram/)
  mapped=true
  const plan = await manager.autoLaunchPlan(id)
  assert.equal(plan.blocked,undefined); assert.equal(plan.values.mmap,true)
  assert.match(plan.warnings.join(''),/Engram/); assert.doesNotMatch(JSON.stringify(plan),/table.gguf|\/srv/)
})

test('RPC never pools devices or starts workers and verifies the bound local client before spawn', posixOnly, async t => {
  const {manager,id,store,bin} = await managed(t)
  let free = 1, clientSupported = false, status = 'running'
  const cluster = manager.cluster = new ClusterManager({store,sshRunner:async ({input})=>{
    assert.equal(JSON.parse(input).action,'probe')
    return {stdout:JSON.stringify({ok:true,hardware:{...gpu(free),observedAt:new Date().toISOString()},rpcWorker:{status,pid:9012}})}
  }})
  cluster.upsert({id:'worker',kind:'ssh',host:'worker.invalid',agentPath:'/opt/agent.mjs',remoteRoot:'/srv',rpcEndpoint:'127.0.0.1:49001'})
  cluster.inspectRPC = async path => {assert.equal(path,bin); return cluster.rpc={clientSupported}}
  manager.configure(id,{rpcNodeIds:['worker']})
  assert.match((await manager.autoLaunchPlan(id)).blocked,/预算/)
  free=12; status='stopped'
  assert.match((await manager.autoLaunchPlan(id)).blocked,/工作进程/)
  status='running'
  await assert.rejects(manager.startAuto(id),{code:'RPC_CLIENT_UNAVAILABLE'})
  clientSupported=true
  const result = await manager.startAuto(id); await manager.entry(id).startup
  assert.doesNotMatch(JSON.stringify(result),/49001|--rpc/)
  assert.match(manager.entry(id).loadedModel.launchScript,/--rpc 127.0.0.1:49001/)
  await manager.stop(id)
})
