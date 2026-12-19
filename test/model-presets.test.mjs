import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigStore } from '../lib/config.js'
import { ClusterManager } from '../lib/cluster.js'
import { NinferManager } from '../lib/manager.js'
import { sshNodeIdentity } from '../lib/remote-bindings.js'

function fixture(t, fetchImpl = () => assert.fail('Unexpected HTTP request')) {
  const root = mkdtempSync(join(tmpdir(), 'localinfer-preset-'))
  const store = new ConfigStore({ dataDir: root })
  store.update(value => { value.settings.startupTimeoutMs = 5000 })
  const manager = new NinferManager({ store, fetchImpl, hardwareProbe: async () => ({}) })
  t.after(async () => {
    await manager.close()
    await manager.cluster?.close()
    const target = realpathSync(root)
    assert(target.startsWith(join(realpathSync(tmpdir()), 'localinfer-preset-')))
    rmSync(target, { recursive: true, force: true })
  })
  return { manager, store, root }
}

const catalog = id => Response.json({ data: [{ id }] })
const status = async (manager, id) => (await manager.status()).models.find(model => model.id === id)
const active = async (manager, id) => (await status(manager, id)).activeLaunchPreset
const selected = (manager, id, name) => {
  const item = manager.model(id).launchPresets.find(preset => preset.name === name)
  return { name, updatedAt: item.updatedAt }
}

async function listener() {
  const socket = createServer()
  await new Promise((resolve, reject) => socket.once('error', reject).listen(0, '127.0.0.1', resolve))
  return socket
}

async function local(t, { manual = false } = {}) {
  const f = fixture(t, (url, options) => {
    assert.equal(new URL(url).hostname, '127.0.0.1')
    return fetch(url, options)
  })
  const { manager, root } = f
  const path = join(root, 'test.gguf'), bin = join(root, 'llama-server.mjs')
  const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b }
  const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b }
  const name = Buffer.from('token_embd.weight')
  const header = Buffer.concat([Buffer.from('GGUF'), u32(3), u64(1), u64(0), u64(name.length), name, u32(2), u64(4), u64(4), u32(30), u64(0)])
  const gguf = Buffer.alloc(Math.ceil(header.length / 32) * 32 + 32)
  header.copy(gguf); writeFileSync(path, gguf)
  const engine = new URL('./fixtures/engine.mjs', import.meta.url).href
  writeFileSync(bin, `#!${process.execPath}
if (process.argv.includes('--version')) console.log('llama.cpp version: fixture')
else if (process.argv.includes('--help')) console.log('llama.cpp --model FILE --host HOST --port PORT --alias ID --api-key KEY --ctx-size N --n-predict N --batch-size N --threads N --rpc SERVERS')
else await import(${JSON.stringify(engine)})
`, {mode: 0o700})
  if (!manual) await manager.runtimes.import({ id:'fixture', backendId:'llamacpp', path:bin })
  const reserved = await listener(), port = reserved.address().port
  await new Promise(resolve => reserved.close(resolve))
  const { id } = manager.createModel({ id:'unit', engineType:'llamacpp', modelPath:path, port,
    ...(manual ? { enginePath:bin } : { engineRuntimeId:'fixture' }), options:{'ctx-size':4096} })
  return { ...f, id }
}

const posixOnly = { skip: process.platform === 'win32' && 'Uses a temporary shebang CLI fixture' }

test('managed preset is associated with this exact launch only, including startup, overwrite, restart and stop', posixOnly, async t => {
  const { manager, store, id } = await local(t)
  const patch = { options:{'ctx-size':8192}, laneContexts:[4000], enabled:false }
  const first = manager.saveLaunchPreset(id, { name:'first', patch, updatedAt:null })
  first.patch.options['ctx-size'] = 64 // API results cannot mutate a stored plan behind the CAS.
  const a = selected(manager,id,'first')
  const b = manager.saveLaunchPreset(id, { name:'second', patch:{ options:{'ctx-size':2048} } }).presets.at(-1)
  const saved = structuredClone(store.value)
  const started = await manager.startLaunchPreset(id,a)
  assert.equal(started.status,'starting'); assert.equal(started.activeLaunchPreset,'first')
  const state = manager.entry(id)
  assert.equal(await active(manager,id),'first')
  await state.startup
  const old = state.child
  assert.equal(state.loadedModel.enabled,true)
  assert.equal(manager.loadLaunchPreset(id,'first').patch.enabled,false)
  assert.equal(state.loadedModel.options['ctx-size'],8192)
  assert.deepEqual(state.loadedModel.laneContexts,[4000])
  assert.match(state.loadedModel.launchScript,/--ctx-size 8192/)
  assert.equal(await active(manager,id),'first')
  await assert.rejects(manager.startLaunchPreset(id,b),{ code:'MODEL_ALREADY_RUNNING' })
  const lease = await manager.lease(id,undefined,{requireLoaded:true})
  await assert.rejects(manager.startLaunchPreset(id,{ ...b,restart:true }),{ code:'MODEL_BUSY' })
  lease.release()
  assert.equal(state.child,old)
  await manager.startLaunchPreset(id,{ ...b,restart:true }); await state.startup
  assert.notEqual(state.child,old); assert.equal(await active(manager,id),'second')
  assert.equal(state.loadedModel.options['ctx-size'],2048)
  assert.deepEqual(store.value,saved)
  manager.saveLaunchPreset(id,{...b,patch})
  assert.equal(await active(manager,id),null)
  await assert.rejects(manager.startLaunchPreset(id,{...b,restart:true}),{code:'LAUNCH_PRESET_STALE'})
  assert.throws(() => manager.deleteLaunchPreset(id,b.name,b.updatedAt),{code:'LAUNCH_PRESET_STALE'})
  await manager.stop(id)
  await manager.startLaunchPreset(id,a); await state.startup
  await manager.stop(id)
  assert.equal(await active(manager,id),null)
  await manager.ensureRunning(id)
  assert.equal(state.loadedModel.options['ctx-size'],4096)
  assert.equal(await active(manager,id),null)
})

test('preflight rejects changed scripts, assets, occupied ports, busy/request races and foreign children without stopping', posixOnly, async t => {
  const { manager, store, id } = await local(t)
  const plan = manager.saveLaunchPreset(id,{name:'safe'}).presets[0]
  for (const input of [{name:plan.name},{...plan,restart:'yes'},{...plan,name:' safe '},{...plan,patch:{}},{...plan,script:'bad'}]) {
    await assert.rejects(manager.startLaunchPreset(id,input),{code:'INVALID_LAUNCH_PRESET'})
  }
  manager.conversions.set(id,{})
  try { await assert.rejects(manager.startLaunchPreset(id,plan),{code:'MODEL_BUSY'}) }
  finally { manager.conversions.delete(id) }
  manager.configure(id,{enabled:false})
  await assert.rejects(manager.startLaunchPreset(id,plan),{code:'MODEL_DISABLED'})
  manager.configure(id,{enabled:true})
  await manager.ensureRunning(id)
  const state = manager.entry(id), old = state.child
  const restart = { ...plan,restart:true }
  const ownership = manager.ownedChildren.get(old)
  manager.ownedChildren.delete(old)
  try { await assert.rejects(manager.startLaunchPreset(id,restart),{code:'MODEL_NOT_OWNED'}) }
  finally { manager.ownedChildren.set(old,ownership) }
  const occupied = await listener()
  try {
    const other = manager.saveLaunchPreset(id,{name:'busy',patch:{port:occupied.address().port}}).presets.at(-1)
    await assert.rejects(manager.startLaunchPreset(id,{ ...other,restart:true }),{code:'PORT_BUSY'})
  } finally { await new Promise(resolve => occupied.close(resolve)) }
  const script = manager.loadLaunchPreset(id,'safe').script
  const replace = text => store.update(config => { config.models[0].launchPresets[0].script = text })
  replace(script.replace(/^[^ ]+/, '/unregistered'))
  await assert.rejects(manager.startLaunchPreset(id,restart),{code:'LAUNCH_EXECUTABLE_MISMATCH'})
  replace(script.replace(manager.model(id).artifactPath,'/does/not/exist.gguf'))
  await assert.rejects(manager.startLaunchPreset(id,restart),{code:'MODEL_NOT_READY'})
  replace(script)
  const prepare = manager.prepareRuntime.bind(manager)
  let pin
  manager.prepareRuntime = async (...args) => {
    pin = await manager.lease(id,undefined,{requireLoaded:true})
    return prepare(...args)
  }
  await assert.rejects(manager.startLaunchPreset(id,restart),{code:'MODEL_BUSY'})
  pin.release()
  manager.prepareRuntime = async (...args) => {
    manager.saveLaunchPreset(id,plan)
    return prepare(...args)
  }
  await assert.rejects(manager.startLaunchPreset(id,restart),{code:'LAUNCH_PRESET_STALE'})
  assert.equal(state.child,old); assert.equal(state.status,'running'); assert.equal(old.exitCode,null)
  manager.prepareRuntime = prepare
  const changed = {...selected(manager,id,'safe'),restart:true}
  writeFileSync(state.loadedModel.resolvedEnginePath,'#!/usr/bin/env node\nprocess.exit(1)\n')
  await assert.rejects(manager.startLaunchPreset(id,changed),{code:'RUNTIME_CHANGED'})
  assert.equal(state.child,old); assert.equal(old.exitCode,null)
})

test('manual executable and RPC plan are verified without registering or changing defaults', posixOnly, async t => {
  const { manager, store, id } = await local(t,{manual:true})
  const cluster = manager.cluster = new ClusterManager({store})
  cluster.upsert({id:'worker',kind:'endpoint',baseURL:'https://worker.invalid',rpcEndpoint:'127.0.0.1:48888'})
  cluster.rpc.clientSupported = true
  const plan = manager.saveLaunchPreset(id,{name:'RPC',patch:{rpcNodeIds:['worker']}}).presets[0]
  manager.configure(id,{enabled:false})
  const version = store.value.revision
  assert.throws(()=>manager.configure(id,{enabled:true},{localLaunch:{mode:'preset',...plan},expectedRevision:version}), {code:'MODEL_CONFIG_CHANGED'})
  assert.equal(store.value.revision,version);assert.equal(manager.model(id).enabled,false)
  manager.configure(id,{enabled:true})
  cluster.inspectRPC = async () => (cluster.rpc = {clientSupported:false})
  await assert.rejects(manager.startLaunchPreset(id,plan),{code:'RPC_CLIENT_UNAVAILABLE'})
  cluster.inspectRPC = async () => (cluster.rpc = {clientSupported:true})
  await manager.startLaunchPreset(id,plan); await manager.entry(id).startup
  assert.match(manager.entry(id).loadedModel.launchScript,/--rpc 127.0.0.1:48888/)
  assert.equal(manager.model(id).rpcNodeIds,undefined)
  assert.deepEqual(store.value.runtimes,[])
  cluster.upsert({id:'worker',rpcEndpoint:'127.0.0.1:48889'})
  await assert.rejects(manager.startLaunchPreset(id,{...plan,restart:true}),{code:'MANAGED_LAUNCH_ARGUMENT'})
  assert.equal(manager.entry(id).status,'running')
})

test('endpoint presets project only safe knobs, reverify the current target and never stop upstream or persist overrides', async t => {
  const requests = []
  let current = 'upstream/v1'
  const {manager,store,root} = fixture(t, async (url,options) => {
    requests.push([url,options.headers.authorization]); return catalog(current)
  })
  const {id} = await manager.importEndpoint({id:'external',baseUrl:'https://old.invalid/api',remoteModelId:current,
    apiKey:'old-credential',reasoningMode:'toggle',reasoningEfforts:[{id:'low',name:'free-form-label'}],defaultReasoningEffort:'low',
    options:{'default-max-tokens':512,'api-key':'secondary-credential',alias:'old-alias',custom:'custom-secret',temperature:0.5},
    env:{PRIVATE:'env-secret'},laneContexts:[1024]})
  const first = manager.saveConnectionPreset(id,'short',null)
  assert.deepEqual(Object.keys(first).sort(),['id','ok','presets'])
  const plan = first.presets[0]
  assert.throws(() => manager.saveConnectionPreset(id,'short',null),{code:'LAUNCH_PRESET_STALE'})
  const persisted = new ConfigStore({dataDir:root}).value.models[0].launchPresets[0]
  assert.deepEqual(persisted,{...plan,kind:'connection',patch:{
    options:{'default-max-tokens':512,temperature:0.5},laneContexts:[1024],reasoningMode:'toggle',reasoningEfforts:[{id:'low'}],defaultReasoningEffort:'low',
  }})
  assert.deepEqual(manager.loadLaunchPreset(id,plan.name).patch,persisted.patch)
  for (const patch of [{baseUrl:'https://bad.invalid'}, {apiKey:'bad'}, {options:{'api-key':'bad'}}, {options:{temperature:'bad'}}, {reasoningEfforts:[{id:'low',name:'bad'}]}]) {
    assert.throws(() => store.update(value => Object.assign(value.models[0].launchPresets[0].patch,patch)))
  }
  current = 'upstream/v2'
  manager.configure(id,{baseUrl:'https://new.invalid/root',apiKey:'new-credential',remoteModelId:current,
    reasoningMode:'none',reasoningEfforts:[{id:'none'}],defaultReasoningEffort:'',options:{'default-max-tokens':8000,alias:'new-alias'},laneContexts:[]})
  const saved = structuredClone(store.value)
  assert.equal((await status(manager,id)).connectionPresetsSupported,true)
  const result = await manager.startLaunchPreset(id,plan)
  assert.equal(result.processOwned,false); assert.equal(result.status,'running'); assert.equal(result.activeLaunchPreset,'short')
  assert.deepEqual(requests.at(-1),['https://new.invalid/root/v1/models','Bearer new-credential'])
  const lease = await manager.lease(id,undefined,{requireLoaded:true})
  assert.equal(lease.remoteModelId,current); assert.equal(lease.model.options.alias,'new-alias')
  assert.equal(lease.model.defaultReasoningEffort,'low'); assert.equal(lease.model.options['default-max-tokens'],512)
  assert.deepEqual(lease.model.laneContexts,[1024]); lease.release()
  const loaded = manager.entry(id).loadedModel
  manager.stopInternal = () => assert.fail('Connection restart must not stop any process')
  current = 'not-offered'
  await assert.rejects(manager.startLaunchPreset(id,{...plan,restart:true}),{code:'ENDPOINT_MODEL_MISMATCH'})
  assert.equal(manager.entry(id).loadedModel,loaded)
  current = 'upstream/v2'
  await manager.startLaunchPreset(id,{...plan,restart:true})
  assert.notEqual(manager.entry(id).loadedModel,loaded)
  assert.deepEqual(store.value,saved)
  assert(!JSON.stringify(await status(manager,id)).includes('new-credential'))
  delete manager.stopInternal
  await manager.stop(id); assert.equal(await active(manager,id),null)
  assert.deepEqual(manager.deleteLaunchPreset(id,plan.name,plan.updatedAt).presets,[])
  await assert.rejects(manager.startLaunchPreset(id,plan),{code:'UNKNOWN_LAUNCH_PRESET'})
})

test('concurrent preset rewrite, cancellation or second activation cannot commit an outdated endpoint selection', async t => {
  const {manager,store} = fixture(t, async () => catalog('api'))
  const { id } = await manager.importEndpoint({baseUrl:'https://api.invalid',remoteModelId:'api'})
  const plan = manager.saveConnectionPreset(id,'current').presets[0]
  const started = Promise.withResolvers(), pending = Promise.withResolvers()
  manager.fetch = () => { started.resolve(); return pending.promise }
  const connecting = manager.startLaunchPreset(id,plan)
  await started.promise
  const newer = manager.saveConnectionPreset(id,plan.name,plan.updatedAt).presets[0]
  assert.notEqual(newer.updatedAt,plan.updatedAt)
  pending.resolve(catalog('api'))
  await assert.rejects(connecting,{code:'LAUNCH_PRESET_STALE'})
  await assert.rejects(manager.startLaunchPreset(id,newer,{signal:AbortSignal.abort()}),{name:'AbortError'})
  assert.equal(await active(manager,id),null)
  manager.fetch = async () => catalog('api')
  const one = manager.startLaunchPreset(id,newer), two = manager.startLaunchPreset(id,{...newer,restart:true})
  await one
  await assert.rejects(two,{code:'LAUNCH_PRESET_STALE'})
  assert.equal(await active(manager,id),newer.name)
  manager.deleteLaunchPreset(id,newer.name,newer.updatedAt)
  assert.equal(await active(manager,id),null)
  await manager.stop(id)
  store.update(config => { config.models[0].deploymentId = 'controller' })
  assert.equal((await status(manager,id)).connectionPresetsSupported,false)
  assert.throws(() => manager.saveConnectionPreset(id,'invalid'),{code:'LAUNCH_NOT_MANAGED'})
})

test('API node imports verify only the catalog, even if the node has SSH lifecycle credentials', async t => {
  const {manager,store} = fixture(t)
  const calls = []
  const cluster = manager.cluster = new ClusterManager({store,
    sshRunner:async () => assert.fail('No SSH for an API node import'),
    fetchImpl:async (url,options) => { calls.push([url,options.headers.authorization]); return catalog('model/one') },
  })
  cluster.upsert({id:'node',kind:'ssh',host:'peer.invalid',baseURL:'https://api.invalid',apiKey:'node-secret',
    agentPath:'/opt/agent.mjs',remoteRoot:'/srv',enginePath:'/opt/llama-server'})
  const id = 'imported'
  store.update(config => config.models.push({id,nodeId:'node',engineType:'ninfer',remoteModelId:'model/one',
    sourcePath:'',artifactPath:'',draftPath:'',port:19000,options:{'default-max-tokens':1536},env:{},extraArgs:[]}))
  cluster.start = cluster.stop = () => assert.fail('API imports have no process controls')
  const plan = manager.saveConnectionPreset(id,'API').presets[0]
  assert.equal((await status(manager,id)).connectionPresetsSupported,true)
  await manager.startLaunchPreset(id,plan)
  await manager.startLaunchPreset(id,{...plan,restart:true})
  assert.equal(await active(manager,id),'API')
  const lease = await manager.lease(id,undefined,{requireLoaded:true})
  assert.equal(lease.remoteModelId,'model/one'); assert.equal(lease.apiKey,'node-secret'); lease.release()
  assert(!JSON.stringify(manager.model(id).launchPresets).includes('node-secret'))
  await manager.stop(id); await manager.start(id); await manager.stop(id)
  assert.deepEqual(calls,Array(3).fill(['https://api.invalid/v1/models','Bearer node-secret']))
})

test('SSH presets are revalidated by the bound agent and restart requires the matching owned tunnel and PID', async t => {
  const id = 'ssh-model'
  const {manager,store} = fixture(t, async () => catalog(id))
  let pid = null, starts = 0, stops = 0, valid = true, adopted = false
  const cluster = manager.cluster = new ClusterManager({store,
    tunnelFactory:async () => {
      const closed = Promise.withResolvers()
      return { baseURL:'http://127.0.0.1:19001', closed:closed.promise, close:async () => closed.resolve() }
    },
    sshRunner:async ({input}) => {
      const {action,model,enginePath,script} = JSON.parse(input)
      const reply = fields => ({stdout:JSON.stringify({ok:true,id,...fields})})
      if (action==='probe') return reply({agentVersion:2,launchPreview:true,hardware:{}})
      if (action==='preview-tunnel') {
        if (!valid) return reply({ok:false,error:{code:'REMOTE_MODEL_INVALID',message:'Invalid fixture'}})
        const context = model.options['ctx-size']
        if (script) assert(script.includes('--ctx-size '+context))
        return reply({file:enginePath,args:['--model',model.artifactPath,'--alias',id,'--host','::1','--port',String(model.port),
          '--api-key','<managed>','--offline','--ctx-size',String(context)],options:{'ctx-size':context}})
      }
      if (action==='status') return reply({status:pid?'running':'stopped',pid})
      if (action==='stop') { stops++; pid=null; return reply({status:'stopped'}) }
      assert.equal(action,'start-tunnel'); assert.equal(model.options['ctx-size'],2048)
      if (adopted) return reply({status:'running',pid:9999})
      starts++; pid=5550+starts; return reply({status:'starting',pid})
    },
  })
  cluster.upsert({id:'peer',kind:'ssh',host:'unit.invalid',agentPath:'/opt/agent.mjs',remoteRoot:'/srv'})
  const artifactPath = '/srv/model.gguf'
  const remoteBinding = {connection:sshNodeIdentity(cluster.node('peer')),runtimeId:'fixture',runtimeName:'test',format:'gguf',
    bytes:100,components:['text'],modelRoots:['/srv'],runtimeRoots:['/opt']}
  store.update(config => config.models.push({id,name:'SSH',nodeId:'peer',enabled:true,connectMode:'managed',remoteBinding,
    engineType:'llamacpp',enginePath:'/opt/llama-server',sourcePath:artifactPath,artifactPath,modelPath:artifactPath,draftPath:'',
    port:19001,options:{'ctx-size':4096},env:{},extraArgs:[]}))
  const {presets:[plan]} = await manager.saveLaunchPreset(id,{name:'SSH preset',patch:{options:{'ctx-size':2048},laneContexts:[1024]}})
  assert.deepEqual(manager.loadLaunchPreset(id,plan.name).patch.laneContexts,[1024])
  const saved = structuredClone(store.value)
  pid = 9999
  await assert.rejects(manager.startLaunchPreset(id,plan),{code:'MODEL_NOT_OWNED'})
  pid = null
  await manager.startLaunchPreset(id,plan); await manager.entry(id).startup
  assert.equal(await active(manager,id),'SSH preset')
  assert.deepEqual(manager.entry(id).loadedModel.laneContexts,[1024])
  const restart = {...plan,restart:true}
  valid = false
  await assert.rejects(manager.startLaunchPreset(id,restart),{code:'REMOTE_MODEL_INVALID'})
  valid = true; pid = 9999
  await assert.rejects(manager.startLaunchPreset(id,restart),{code:'MODEL_NOT_OWNED'})
  assert.equal(stops,0); assert.equal(starts,1)
  pid = 5551
  await manager.startLaunchPreset(id,restart); await manager.entry(id).startup
  assert.equal(stops,1); assert.equal(starts,2)
  assert.deepEqual(store.value,saved)
  await manager.stop(id)
  assert.equal(await active(manager,id),null)
  adopted = true // A foreign controller won the race after a stopped observation.
  await assert.rejects(manager.startLaunchPreset(id,plan),{code:'MODEL_NOT_OWNED'})
  assert.equal(stops,2); assert.equal(cluster.tunnels.size,0)
  assert.equal(await active(manager,id),null)
})

test('deployment serving overrides reach the frozen lease and model test without persisting runtime defaults', async t => {
  const {manager,store} = fixture(t, async url => url.endsWith('/v1/models') ? catalog('served') : Response.json({choices:[]}))
  const {id} = await manager.importEndpoint({baseUrl:'https://controller.invalid',engineType:'tensorfold',remoteModelId:'served'})
  store.update(value => { value.models[0].deploymentId = 'controller' })
  const saved = structuredClone(store.value)
  manager.deployments = { launchEditor:{ applyServingPreset(model) { model.presetMaxOutputTokens = 128; return true } } }
  manager.applyDeploymentEndpointDefaults = model => { model.options.context = 9000; return true }
  await manager.start(id)
  assert.equal((await status(manager,id)).loadedModel.presetMaxOutputTokens,128)
  let called = false
  manager.reserveLaneContext = lease => { called=true; assert.equal(lease.model.presetMaxOutputTokens,128) }
  await manager.test(id,'fixture',64)
  assert(called); assert.deepEqual(store.value,saved)
})
