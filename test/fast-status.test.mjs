import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { ConfigStore } from '../lib/config.js'
import { NinferManager } from '../lib/manager.js'

const hardware = {memoryTotalBytes:32*2**30,memoryAvailableBytes:16*2**30,gpus:[],cpu:{model:'Fixture CPU'}}
const secret = 'sensitive-fixture-credential'

function fixture(t, fetchImpl = () => assert.fail('Unexpected network request')) {
  const dir = mkdtempSync(join(tmpdir(),'localinfer-fast-'))
  const store = new ConfigStore({dataDir:join(dir,'state')})
  const manager = new NinferManager({store,fetchImpl,hardwareProbe:async()=>assert.fail('Unexpected hardware probe')})
  manager.hardware = hardware
  manager.hardwareInfo = async () => hardware
  t.after(async () => {
    await manager.close()
    const target = realpathSync(dir)
    assert(target.startsWith(join(realpathSync(tmpdir()),'localinfer-fast-')))
    rmSync(target,{recursive:true,force:true})
  })
  return {dir,store,manager}
}

function profile(id,path,port) {
  return {id,name:id,port,engineType:'ninfer',enginePath:process.execPath,artifactPath:path,sourcePath:path,draftPath:'',
    options:{'max-context':8192,'api-key':secret},env:{PRIVATE:secret},extraArgs:['--private-option',secret]}
}

function artifact(dir) {
  const path = join(dir,'tiny.ninfer')
  const config = {model_type:'llama',max_position_embeddings:8192,head_dim:256,num_key_value_heads:1,num_hidden_layers:1}
  const text = Buffer.from(JSON.stringify({components:{text:{config}},files:[{payload_bytes:32}],
    objects:[{id:'x',kind:'tensor',bytes:32,offset:0}],bindings:{'text/token_embedding':{object:'x'}}}))
  const data = Buffer.alloc(4096+32)
  Buffer.from([78,73,78,70,69,82,0,3]).copy(data)
  data.writeBigUInt64LE(BigInt(text.length),8)
  text.copy(data,32)
  writeFileSync(path,data)
  return path
}

function observeMessages(t) {
  const send = Worker.prototype.postMessage, messages = []
  t.mock.method(Worker.prototype,'postMessage',function(message,...args) {
    messages.push(message)
    return send.call(this,message,...args)
  })
  return messages
}

test('live deltas are bounded, memory-only, and retain unavailable without copying logs, private options or paths', async t => {
  const {dir,manager,store} = fixture(t), path = artifact(dir)
  store.update(value => {
    value.models = Array.from({length:24},(_,i) => profile(`local-profile-${i}`,i ? path : join(dir,'missing'),19000+i))
  })
  assert.equal(manager.liveStatus().models[0].status,undefined)
  assert.equal(manager.runtime.size,0)
  assert.equal(manager.resourcePool.worker,null)
  const snapshot = await manager.status()
  assert.equal(snapshot.models[0].status,'unavailable')
  const model = manager.model('local-profile-1')
  const state = manager.entry(model.id)
  Object.assign(state,{status:'running',startedAt:new Date().toISOString(),inflight:2,child:{pid:4321},
    loadedModel:manager.loadedSnapshot(model,{auto:true}),lastError:secret,metrics:{private:secret}})
  manager.entry('local-profile-2').status='starting'
  const full = await manager.status()
  const events = []
  manager.on('model-log',id => events.push(id))
  manager.log(model.id,`--api-key ${secret}\n\n  \n${dir}/private-log`)
  assert.deepEqual(events,[model.id]); assert.equal(state.logCursor,2)
  for (const key of ['artifact','resources','hardwareInfo','refreshEndpoints','defaultLaunchScript','catalog','entry']) {
    manager[key] = () => assert.fail('Live status must not call '+key)
  }
  manager.runtimes.list = () => assert.fail('Registry access')
  manager.resourcePool.run = () => assert.fail('Worker access')
  const live = manager.liveStatus()
  assert(!(live instanceof Promise))
  assert.equal(live.models[0].status,'unavailable'); assert.equal(live.models[3].status,'stopped')
  assert.deepEqual(live.activeModelIds,[model.id,'local-profile-2']); assert.equal(live.runningCount,1)
  assert.deepEqual(live.residentImpact,full.residentImpact)
  for (const [key,value] of Object.entries(live.models[1])) assert.deepEqual(full.models[1][key],value,key)
  assert.equal(live.models[1].activeLaunchMode,'auto'); assert.equal(live.models[1].availableToAgents,true)
  const json = JSON.stringify(live)
  assert(!json.includes(secret)); assert(!json.includes(dir)); assert(!json.includes(store.token))
  assert.doesNotMatch(json,/api-key|private-log|launchScript|metrics|lastError|loadedModel/)
  assert(Buffer.byteLength(json)<9*1024)
})

test('coalesced worker snapshots reuse only file facts; launch checks remain authoritative and revisions invalidate display data', async t => {
  const {dir,manager,store} = fixture(t), messages = observeMessages(t)
  const weights = join(dir,'model.safetensors'), exe = join(dir,'fixture-server')
  writeFileSync(join(dir,'config.json'),JSON.stringify({model_type:'llama',max_position_embeddings:8192,extra:secret}))
  const header = Buffer.from(JSON.stringify(Object.fromEntries(Array.from({length:2500},(_,i) =>
    [`w${i}`,{dtype:'F32',shape:[1],data_offsets:[i*4,i*4+4]}]))))
  const data = Buffer.alloc(8+header.length+10000)
  data.writeBigUInt64LE(BigInt(header.length)); header.copy(data,8); writeFileSync(weights,data)
  writeFileSync(exe,'test-only',{mode:0o700})
  const {dev:device,ino:inode,size,mtimeMs,ctimeMs} = statSync(exe)
  store.update(value => {
    value.runtimes = [{id:'runtime',name:'fixture',path:exe,backendId:'vllm',status:'ready',compatible:true,cliValidated:true,
      file:{realPath:realpathSync(exe),device,inode,size,mtimeMs,ctimeMs},env:{PRIVATE:secret},helpText:secret}]
    value.models = Array.from({length:24},(_,i) => ({...profile(`hf-${i}`,dir,20000+i),engineRuntimeId:'runtime',enginePath:'',engineType:'vllm',options:{}}))
  })
  manager.library.entries = [{kind:'main',path:dir,format:'hf-directory',files:[],available:true}]
  let yielded = false
  setImmediate(() => { yielded=true })
  const [a,b] = await Promise.all([manager.status(),manager.status()])
  assert(yielded,'cold status must yield while processing model headers')
  assert.equal(a.models.length,24); assert.equal(a.models[0].available,true)
  assert.equal(a.library.entries[0].profileIds.length,24)
  assert.deepEqual(a.runtimes,manager.runtimes.list())
  assert.equal(a.models[0].resolvedRuntime.status,'ready')
  assert.equal(a.models[0].launchScript,manager.defaultLaunchScript(manager.model('hf-0')))
  assert.deepEqual(a.resources,b.resources)
  assert.deepEqual(messages.map(m => m.kind),['catalog','resources'])
  assert(!JSON.stringify(messages).includes(secret))
  const worker = manager.resourcePool.worker
  truncateSync(exe,1); truncateSync(weights,1)
  assert.equal(manager.artifact(manager.model('hf-0')).available,false)
  assert.throws(() => manager.runtimes.resolve('runtime'),{code:'RUNTIME_CHANGED'})
  const warm = await manager.status()
  assert.equal(warm.models[0].status,'stopped'); assert.equal(messages.length,2)
  manager.statusFiles.expires = 0
  const reread = await manager.status()
  assert.equal(reread.models[0].status,'unavailable'); assert.equal(reread.runtimes[0].status,'unavailable')
  assert.equal(reread.models[0].resolvedRuntime.status,'unavailable')
  store.update(config => { config.models[0].name = 'revised' })
  const revised = await manager.status()
  assert.equal(revised.revision,store.value.revision); assert.equal(revised.models[0].name,'revised')
  assert.equal(messages.filter(m=>m.kind==='catalog').length,3); assert.equal(manager.resourcePool.worker,worker)
})

test('endpoint verification and configuration changes cannot be hidden by a hot file snapshot', async t => {
  let online = true, calls = 0
  const {manager,store} = fixture(t,async () => {
    ++calls
    return online ? Response.json({data:[{id:'served'}]}) : new Response('offline',{status:503})
  })
  const {id} = await manager.importEndpoint({id:'endpoint',baseUrl:'https://private.invalid',apiKey:secret,remoteModelId:'served'})
  await manager.start(id)
  assert.equal((await manager.status()).provider.modelCount,1)
  const state = manager.entry(id), previous = calls
  state.endpointVerification.verifiedAt = '2001-01-01T00:00:00Z'; online=false
  assert.equal(manager.liveStatus().models[0].status,'running'); assert.equal(calls,previous)
  const failed = await manager.status()
  assert.equal(calls,previous+1); assert.equal(failed.models[0].status,'error')
  assert(!failed.models[0].availableToAgents); assert.equal(failed.provider.modelCount,0)
  assert(!manager.liveStatus().models[0].availableToAgents)
  const pending = manager.status()
  store.update(value => { value.models[0].name='new config' })
  const current = await pending
  assert.equal(current.revision,store.value.revision); assert.equal(current.models[0].name,'new config')
  assert(!JSON.stringify(current).includes(secret))
})

test('async budget matches sync snapshots, RPC, node aliases, selected options and numeric log measurements, without worker secrets', async t => {
  const {manager,store,dir} = fixture(t), path = artifact(dir), messages = observeMessages(t)
  store.update(config => {
    config.models = [profile('a',path,19001),
      {...profile('b',path,19002),engineType:'llamacpp',options:{rpc:'worker.invalid:4545','ctx-size':8192}},
      {...profile('c',path,19003),engineType:'vllm',options:{},nodeId:'worker'}]
  })
  manager.cluster = {isRemote:model => model.nodeId === 'worker',list:() => [{id:'local',resource:{physicalNodeId:'local'}},
    {id:'worker',rpcEndpoint:'worker.invalid:4545',resource:{physicalNodeId:'peer'},hardware:{...hardware,credentials:secret},apiKey:secret},
    {id:'worker-alias',resource:{aliasOf:'worker',physicalNodeId:'peer'},apiKey:secret}]}
  const loaded = manager.loadedSnapshot({...manager.model('a'),options:{'max-context':2048},launchScript:secret},{auto:true})
  Object.assign(manager.entry('a'),{status:'running',loadedModel:loaded})
  manager.log('a',`raw-private ${secret} device 0 | weights 2 MiB | state 3 MiB | workspace 4 MiB`)
  const patch = {options:{'max-context':4096,'api-key':secret,'custom-flag':secret},extraArgs:['--private',secret,'--max-concurrency','2'],
    modelConfig:{hidden_size:256,num_hidden_layers:1,private:secret},env:{PRIVATE:secret},apiKey:secret,launchPresets:[{script:secret}]}
  const sync = manager.previewResources('a',patch)
  const controller = new AbortController()
  const canceled = manager.previewResourcesAsync('a',patch,{signal:controller.signal})
  const kept = manager.previewResourcesAsync('a',patch)
  controller.abort()
  await assert.rejects(canceled,{name:'AbortError'})
  const result = await kept
  assert.deepEqual(result,sync)
  assert.equal(result.models[0].context.concurrency,2)
  assert.equal(result.models[0].activeResources.observed.weightsBytes,2*2**20)
  assert.equal(result.models[0].activeResources.observed.source,'engine-log-rounded')
  assert.equal(result.byNode['worker-alias'].aliasOf,'worker'); assert.deepEqual(result.rpcPlans[0].nodeIds,['local','worker'])
  assert.equal(messages.length,1); assert(!JSON.stringify(messages).includes(secret))
  assert.doesNotMatch(JSON.stringify(messages),/api-key|launchScript|private|worker.invalid|raw-private/)
  const worker = manager.resourcePool.worker
  await manager.previewResourcesAsync('a',{options:{'max-context':1024}})
  assert.equal(manager.resourcePool.worker,worker); assert.equal(messages.length,2)
  await assert.rejects(manager.previewResourcesAsync('a',{}, {signal:AbortSignal.abort()}),{name:'AbortError'})
  assert.equal(messages.length,2)
})

test('trial receipts distinguish two activations of the same saved preset and expire with the binding', t => {
  const {manager,dir} = fixture(t), model=profile('a',artifact(dir),19001)
  const preset={name:'test',updatedAt:'2026-12-18T07:00:00.000Z'}
  model.launchPresets=[preset]
  const state=manager.entry('a')
  Object.assign(state,{status:'running',loadedModel:manager.loadedSnapshot(model,{preset})})
  const first=manager.trialRun(model)
  assert.match(first,/^[a-f0-9-]{36}$/)
  assert.equal(manager.trialRun(model),first)
  state.loadedModel=manager.loadedSnapshot(model,{preset})
  assert.notEqual(manager.trialRun(model),first)
  assert.equal(manager.trialRun({...model,launchPresets:[]}),undefined)
  state.status='stopped'
  assert.equal(manager.trialRun(model),undefined)
})

test('library detail reads only path evidence when cold and needs no worker on a hot catalog', async t => {
  const {manager,store,dir} = fixture(t), messages = observeMessages(t), path = artifact(dir)
  store.update(config => {config.models = [profile('a',path,19001),profile('b',path,19002)]})
  manager.library.entries = [{path,kind:'main',format:'ninfer',available:true,files:[]}]
  const cold = await manager.libraryDetail()
  assert.deepEqual(cold.library,manager.librarySnapshot())
  assert.deepEqual(cold.library.entries[0].profileIds,['a','b'])
  assert.equal(messages.length,1)
  assert.deepEqual(messages[0].input.artifacts,[])
  assert.deepEqual(messages[0].input.paths,[])
  const full = await manager.status({lazy:true})
  assert.equal(full.library.token,cold.token)
  const count = messages.length
  assert.deepEqual(await manager.libraryDetail(),cold)
  assert.equal(messages.length,count)
})

test('a saturated preview queue still admits a single coalesced nonempty library read', async t => {
  const {manager,store,dir} = fixture(t), path = artifact(dir), messages = observeMessages(t)
  store.update(config => {config.models = [profile('a',path,19001)]})
  manager.library.entries = [{path,kind:'main',format:'ninfer',available:true,files:[]}]
  const pending = Array.from({length:12},(_,i) => manager.previewResourcesAsync('a',{options:{'max-context':8192+i}}))
  const readings = Promise.all([manager.libraryDetail(),manager.libraryDetail()])
  assert.equal(manager.resourcePool.queue.length,13)
  await assert.rejects(manager.previewResourcesAsync('a',{options:{'max-context':7777}}),{code:'RESOURCE_QUEUE_FULL'})
  const [first,second] = await readings
  assert.equal(first.library.entries[0].profileIds[0],'a')
  assert.deepEqual(first,second)
  await Promise.all(pending)
  assert.equal(messages.filter(row=>row.kind==='library').length,1)
})

test('preview queue bounds work, cancels superseded jobs and closes with no stranded waiters', async t => {
  const {manager,store,dir} = fixture(t)
  store.update(config => {config.models = [profile('a',artifact(dir),19001)]})
  const controller = new AbortController()
  const pending = Array.from({length:12},(_,i) => manager.previewResourcesAsync('a',{options:{'max-context':8192+i}},
    i === 3 ? {signal:controller.signal} : {}))
  const outcomes = Promise.allSettled(pending)
  await assert.rejects(manager.previewResourcesAsync('a',{options:{'max-context':7777}}),{code:'RESOURCE_QUEUE_FULL'})
  const empty = await manager.libraryDetail()
  assert.deepEqual(empty.library.entries,[])
  assert.equal((await manager.libraryDetail()).token,empty.token)
  controller.abort()
  const worker = manager.resourcePool.worker
  await manager.close()
  const result = await outcomes
  assert.equal(result[3].reason.name,'AbortError')
  assert(result.every((row,i) => row.status === 'rejected' && (i === 3 || row.reason.code === 'MANAGER_RELOADING')))
  assert.equal(worker.threadId,-1); assert(!manager.resourcePool.worker)
  await assert.rejects(manager.previewResourcesAsync('a'),{code:'MANAGER_RELOADING'})
})

test('guarded queue operations reject stale configuration and implicit eviction; legacy manual start checks ports before stopping', async t => {
  const {manager,store,dir} = fixture(t), path = artifact(dir)
  const listener = createServer()
  await new Promise((resolve,reject) => listener.once('error',reject).listen(0,'127.0.0.1',resolve))
  t.after(() => listener.close())
  store.update(config => {
    const port = listener.address().port
    config.models = [profile('a',path,port === 18000 ? 18001 : 18000),profile('b',path,port)]
    config.settings.multiModel = false
  })
  Object.assign(manager.entry('a'),{status:'running',child:{pid:123},startedAt:'2026-01-01T00:00:00Z'})
  manager.stopInternal = () => assert.fail('No eviction or stale stop permitted')
  const guard = {expectedConfig:manager.config,allowStopIds:[]}
  const queued = [manager.stop('a',guard),manager.convert('b',guard),manager.start('b',{},guard)]
  store.update(config => {config.models[0].name = 'changed'})
  await Promise.all(queued.map(pending => assert.rejects(pending,{code:'MODEL_CONFIG_CHANGED',status:409})))
  await assert.rejects(manager.start('b',{}, {expectedConfig:manager.config,allowStopIds:[]}),{code:'MODEL_BUSY'})
  await assert.rejects(manager.start('b'),{code:'PORT_BUSY'})
  assert.equal(manager.entry('a').status,'running')
})

test('coexistence confirmation binds the survivor, resident set and launch times inside the serial queue', async t => {
  const {manager} = fixture(t)
  const a = Object.assign(manager.entry('a'),{status:'running',startedAt:'2026-01-01T00:00:00Z',lastUsed:1})
  const b = Object.assign(manager.entry('b'),{status:'running',startedAt:'2026-01-02T00:00:00Z',lastUsed:2})
  const stopped = []
  manager.stopInternal = async id => { stopped.push(id); manager.entry(id).status='stopped' }
  const confirm = expectedResidents => manager.updateSettings({multiModel:false},{expectedResidents})
  const captured = manager.residentImpact()
  assert.equal(captured[0].id,'b')
  const stale = confirm(captured)
  a.lastUsed = 3
  await assert.rejects(stale,{code:'RESIDENTS_CHANGED'})
  b.lastUsed = 4; a.startedAt = '2026-01-03T00:00:00Z'
  await assert.rejects(confirm(captured),{code:'RESIDENTS_CHANGED'})
  await assert.rejects(confirm([]),{code:'RESIDENTS_CHANGED'})
  assert.deepEqual(stopped,[]); assert.equal(manager.config.settings.multiModel,true)
  await confirm(manager.liveStatus().residentImpact)
  assert.deepEqual(stopped,['a']); assert.equal(manager.config.settings.multiModel,false)
})
