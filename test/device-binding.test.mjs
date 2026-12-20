import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { syncBuiltinESMExports } from 'node:module'
import childProcess from 'node:child_process'
import net from 'node:net'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { ConfigStore } from '../lib/config.js'
import { NinferManager } from '../lib/manager.js'
import { applyDeviceBinding, assertBoundGpus, validateDeviceBinding } from '../lib/device-binding.js'

const a = 'GPU-11111111-aaaa-bbbb-cccc-000000000001'
const b = 'GPU-22222222-aaaa-bbbb-cccc-000000000002'
const bind = (...uuids) => ({type:'cuda',uuids})
const gpu = (uuid,index) => ({vendor:'nvidia',uuid,index,name:'identical',memoryTotalBytes:32 * 2 ** 30,memoryAvailableBytes:28 * 2 ** 30})
const conflict = {code:'DEVICE_BINDING_CONFLICT'}
const unavailable = {code:'DEVICE_BINDING_UNAVAILABLE'}

test('only exact CUDA bindings on managed, local CUDA-capable backends are accepted', () => {
  for (const deviceBinding of [false,'cuda',{},[],{type:'cpu',uuids:[a]},bind(),bind(1),bind('0'),bind('GPU-deadbeef'),
    bind('MIG-' + a),bind(a+'\n'),bind(a+' '),bind(a.toLowerCase()),bind(a,a.toUpperCase()),bind(...Array(257).fill(a)),
    {...bind(a),index:0},{type:'cuda',uuids:'0'}]) {
    assert.throws(() => validateDeviceBinding({deviceBinding}),{code:'INVALID_DEVICE_BINDING'})
  }
  for (const engineType of ['llamacpp','avalon','vllm','sglang','tensorfold','ninfer','basalt']) {
    validateDeviceBinding({deviceBinding:bind(b,a),engineType})
  }
  for (const variant of [{engineType:'radiance'},{engineType:'openai-compatible'},{nodeId:'ssh'},{connectMode:'endpoint'},
    {deploymentId:'fixed'},{remoteBinding:{}},{launchProfile:'cpu'}]) {
    assert.throws(() => validateDeviceBinding({deviceBinding:bind(a),...variant}),{code:'INVALID_DEVICE_BINDING'})
  }
  validateDeviceBinding({deviceBinding:null,engineType:'radiance',env:{CUDA_VISIBLE_DEVICES:'1,0'}})
})

test('manual selectors, script aliases and extra arguments use logical mask indices', () => {
  const check = (engineType,options,extraArgs=[],runtime={}) => validateDeviceBinding({deviceBinding:bind(b,a),engineType,options,extraArgs},runtime)
  check('ninfer',{devices:'1,0'})
  check('tensorfold',{backend:'cuda',device:1})
  check('llamacpp',{device:'CUDA1,CUDA0','main-gpu':'1','tensor-split':'0.2,0.8','n-gpu-layers':99,'override-tensor':'layer=CPU'})
  check('vllm',{'tensor-parallel-size':2})
  check('sglang',{'tp-size':1,'base-gpu-id':1})
  validateDeviceBinding({engineType:'llamacpp',deviceBinding:bind(a),rpcNodeIds:['peer'],options:{'tensor-split':'1,2'}})
  for (const args of [ ['ninfer',{devices:'2,1'}],['ninfer',{device:0.5}],['ninfer',{devices:'0,0'}],
    ['tensorfold',{backend:'mlx'}],['tensorfold',{device:7}],['llamacpp',{device:'none'}],['avalon',{device:'Vulkan0'}],
    ['llamacpp',{'main-gpu':'3'}],['llamacpp',{'n-gpu-layers':0}],['llamacpp',{'tensor-split':'1,2,3'}],
    ['llamacpp',{'tensor-split':'0,0'}],['llamacpp',{'override-tensor':'layer=CUDA2'}],['llamacpp',{},['-dev','CUDA2']],
    ['llamacpp',{},[],{extraArgs:['--main_gpu=2']}],['vllm',{'tensor-parallel-size':3}],['vllm',{},['-tp','3']],
    ['sglang',{'tp-size':2,'base-gpu-id':1}],['sglang',{'tp-size':2,'pipeline-parallel-size':2}],['basalt',{gpu:0}] ]) {
    assert.throws(() => check(...args),conflict)
  }
  check('llamacpp',{device:'CUDA0'},[],{status:'ready',capabilities:{acceleratorEvidence:{cuda:true}}})
  assert.throws(() => check('llamacpp',{},[],{status:'ready',capabilities:{cuda:false,acceleratorEvidence:{vulkan:'cli'}}}),{code:'CUDA_RUNTIME_UNSUPPORTED'})
})

test('raw masks are not silently overwritten and an inherited restriction cannot be broadened', () => {
  for (const key of ['CUDA_VISIBLE_DEVICES','cuda_visible_devices','GGML_CUDA_VISIBLE_DEVICES','NVIDIA_VISIBLE_DEVICES','HIP_VISIBLE_DEVICES','ROCR_VISIBLE_DEVICES','GGML_VK_VISIBLE_DEVICES']) {
    const env = {[key]:''}
    assert.throws(() => validateDeviceBinding({deviceBinding:bind(a),env}),conflict)
    assert.throws(() => validateDeviceBinding({deviceBinding:bind(a)},{env}),conflict)
  }
  assert.throws(() => applyDeviceBinding({CUDA_VISIBLE_DEVICES:'0,1'},bind(b)),conflict)
  assert.throws(() => applyDeviceBinding({NVIDIA_VISIBLE_DEVICES:a},bind(b)),conflict)
  const allowed = {cuda_visible_devices:[a,b].join(','),NVIDIA_VISIBLE_DEVICES:'all'}
  applyDeviceBinding(allowed,bind(b))
  assert.deepEqual(allowed,{CUDA_VISIBLE_DEVICES:b,NVIDIA_VISIBLE_DEVICES:'all'})
  const legacy = {CUDA_VISIBLE_DEVICES:'0,1'}
  applyDeviceBinding(legacy,null)
  assert.deepEqual(legacy,{CUDA_VISIBLE_DEVICES:'0,1'})
})

test('admission is by unique NVIDIA UUID only, never by ordinal, display name or stale identity', () => {
  assertBoundGpus(bind(b,a),{gpus:[gpu(a,6),gpu(b.toUpperCase(),1)]})
  for (const hardware of [null,{}, {identityCached:true,gpus:[gpu(a,0)]}, {gpus:[gpu(b,0)]},
    {sampledAt:new Date(0).toISOString(),gpus:[gpu(a,0)]},
    {gpus:[gpu(a,1),gpu(a.toUpperCase(),5)]},{gpus:[{...gpu(a,0),vendor:'amd'}]},
    {gpus:[{...gpu(a,0),measurementStale:true}]},{gpus:[gpu(undefined,0)]}]) {
    assert.throws(() => assertBoundGpus(bind(a),hardware),unavailable)
  }
})

// The tests never execute an engine, bind a socket, contact a host or query a
// real GPU. The fixture file is only used for runtime registry signature checks.
function fixture(t,{manual=false}={}) {
  const root = mkdtempSync(join(realpathSync(tmpdir()),'device-binding-'))
  const store = new ConfigStore({dataDir:root})
  const modelPath = join(root,'model.gguf'), path = join(root,'mock-server')
  writeFileSync(path,'fake',{mode:0o700})
  const stat = statSync(path)
  const record = {id:'fixture',name:'fixture',backendId:'llamacpp',path,status:'ready',compatible:true,cliValidated:true,
    env:{EXAMPLE:'runtime'},capabilities:{acceleratorEvidence:{cuda:'library'}},
    file:{realPath:path,device:stat.dev,inode:stat.ino,size:stat.size,mtimeMs:stat.mtimeMs,ctimeMs:stat.ctimeMs},
    flags:['model','host','port','api-key','alias','ctx-size','n-gpu-layers','parallel','device','main-gpu','rpc','list-devices']}
  if (!manual) store.update(v => v.runtimes.push(record))
  const state = {probes:0,inspections:0,children:[],deviceCalls:[],gpus:[gpu(b,0),gpu(a,7)]}
  // Keep inherited container/CI visibility policy out of this mock-process
  // fixture. That policy is covered separately using synthetic environments.
  const inherited = Object.entries(process.env).filter(([key]) => /_VISIBLE_DEVICES$|^(?:VLLM_TARGET_DEVICE|SGLANG_DEVICE|TENSORFOLD_BACKEND)$/i.test(key))
  for (const [key] of inherited) delete process.env[key]
  const llamaDeviceProbe = async (file,argv,{env,cwd}) => {
    state.deviceCalls.push({file,argv,env,cwd})
    const rows = env.CUDA_VISIBLE_DEVICES.split(',').map((_,i) => `  CUDA${i}: identical (32768 MiB, 28672 MiB free)`)
    return {stdout:'Available devices:\n'+rows.join('\n'),stderr:''}
  }
  const manager = new NinferManager({store,llamaDeviceProbe,hardwareProbe:async()=>{state.probes++;return {gpus:state.gpus}},fetchImpl:()=>assert.fail('network')})
  manager.artifact = () => ({available:true,components:['text'],format:'gguf',bytes:100})
  manager.runtimes.inspect = async () => {state.inspections++; return structuredClone(record)}
  manager.waitReady = async id => {manager.entry(id).status='running'}
  manager.stopChild = async child => {child.exitCode=0}
  t.mock.method(net,'createServer',() => Object.assign(new EventEmitter(),{
    listen({port},done){this.port=port;done()},address(){return {port:this.port}},close(done){done()},
  }))
  t.mock.method(childProcess,'spawn',(file,argv,options) => {
    const stdio = []
    if (process.platform !== 'win32') {
      assert.equal(file,'/bin/sh')
      assert.equal(options.detached,true)
      assert.equal(options.shell,false)
      assert.equal(argv[3],process.execPath)
      assert.match(argv[4],/engine-guard\.mjs$/)
      ;[file,...argv] = argv.slice(5)
      stdio[4] = new PassThrough(); stdio[5] = new PassThrough()
      queueMicrotask(() => stdio[4].write('R'))
    }
    assert.equal(file,path)
    state.children.push({file,argv,env:options.env})
    return Object.assign(new EventEmitter(),{pid:Number.MAX_SAFE_INTEGER,exitCode:null,signalCode:null,stdio,stdout:new PassThrough(),stderr:new PassThrough()})
  })
  syncBuiltinESMExports()
  t.after(async () => {
    t.mock.restoreAll(); syncBuiltinESMExports()
    Object.assign(process.env,Object.fromEntries(inherited))
    await manager.close()
    const actual = realpathSync(root)
    assert.equal(actual,root)
    assert(actual.startsWith(join(realpathSync(tmpdir()),'device-binding-')))
    rmSync(actual,{recursive:true,force:true})
  })
  const input = {id:'demo',engineType:'llamacpp',port:19525,modelPath,...(manual?{enginePath:path}:{engineRuntimeId:'fixture'})}
  return {state,manager,store,input,root}
}

test('import, configuration, launch editor and saved presets round-trip without altering a legacy preset', async t => {
  const {state,manager,store,input,root} = fixture(t)
  await assert.rejects(manager.importEndpoint({...input,deviceBinding:bind(a)}),{code:'NINFER_CONFIG'})
  assert.throws(() => manager.createModel({...input,deviceBinding:bind(b),launchProfile:'cpu'}),{code:'INVALID_DEVICE_BINDING'})
  const {model,id} = await manager.importLocalModel({...input,deviceBinding:bind(b,a)})
  assert.deepEqual(model.deviceBinding,bind(b,a)); assert.deepEqual(model.options,{})
  assert.throws(() => manager.configure(id,{env:{CUDA_VISIBLE_DEVICES:'1'}}),conflict)
  const preview = manager.launchPreview(id,{options:{device:'CUDA1'}})
  assert.deepEqual(preview.patch.deviceBinding,bind(b,a))
  assert.doesNotMatch(preview.script,/GPU-|CUDA_VISIBLE_DEVICES/)
  assert.throws(() => manager.parseLaunch(id,preview.script.replace('CUDA1','CUDA2')),conflict)
  const parsed = manager.parseLaunch(id,preview.script,preview.patch)
  assert.deepEqual(parsed.patch.deviceBinding,bind(b,a))
  const preset = manager.saveLaunchPreset(id,{name:'mask',...parsed}).presets[0]
  manager.configure(id,{deviceBinding:null,env:{CUDA_VISIBLE_DEVICES:'0'}})
  const legacy = manager.saveLaunchPreset(id,{name:'old'}).presets[1]
  store.update(v=>{delete v.models[0].launchPresets[1].patch.deviceBinding})
  manager.configure(id,{deviceBinding:bind(a),env:{}})
  assert.deepEqual(manager.loadLaunchPreset(id,'mask').patch.deviceBinding,bind(b,a))
  assert.equal(manager.loadLaunchPreset(id,'old').patch.deviceBinding,null)
  assert.deepEqual(new ConfigStore({dataDir:root}).value.models[0].deviceBinding,bind(a))
  assert.equal(state.probes,0)
  await manager.startLaunchPreset(id,legacy)
  assert.equal(state.probes,0); assert.equal(state.children.at(-1).env.CUDA_VISIBLE_DEVICES,'0')
  assert.deepEqual(state.deviceCalls,[])
  await manager.stop(id)
  await manager.startLaunchPreset(id,preset)
  const loaded = manager.entry(id).loadedModel
  assert.deepEqual(loaded.deviceBinding,bind(b,a)); assert(Object.isFrozen(loaded.deviceBinding.uuids))
  assert.equal(state.children.at(-1).env.CUDA_VISIBLE_DEVICES,[b,a].join(','))
  assert.equal(state.children.at(-1).env.EXAMPLE,'runtime')
  const {file,env,argv} = state.children.at(-1)
  assert.deepEqual(state.deviceCalls,[{file,argv:['--list-devices'],env,cwd:root}])
  assert.equal(argv[argv.indexOf('--device')+1],'CUDA1')
  assert.equal(loaded.env.CUDA_VISIBLE_DEVICES,undefined)
  assert.deepEqual(manager.model(id).deviceBinding,bind(a))
  manager.llamaDeviceProbe = async () => ({stdout:'Available devices:\n  CUDA0: identical (32768 MiB, 28672 MiB free)'})
  await assert.rejects(manager.startLaunchPreset(id,{...preset,restart:true}),unavailable)
  assert.equal(manager.entry(id).loadedModel,loaded); assert.equal(manager.entry(id).child.exitCode,null)
  state.gpus = [gpu(a,0)]
  await assert.rejects(manager.startLaunchPreset(id,{...preset,restart:true}),unavailable)
  assert.equal(manager.entry(id).loadedModel,loaded); assert.equal(manager.entry(id).status,'running')
})

test('manual bindings are freshly admitted before inspection or side effects on direct, named and automatic starts', async t => {
  const {state,manager,input} = fixture(t,{manual:true})
  const {id} = manager.createModel({...input,deviceBinding:bind(a,b)})
  const preset = manager.saveLaunchPreset(id,{name:'test'}).presets[0]
  manager.hardware = {gpus:state.gpus}; manager.hardwareAt = Date.now()
  state.gpus = [gpu(a,0)]
  await assert.rejects(manager.start(id),unavailable)
  await assert.rejects(manager.startLaunchPreset(id,preset),unavailable)
  await assert.rejects(manager.startAuto(id),unavailable)
  assert.equal(state.inspections,0); assert.equal(state.probes,3); assert.equal(state.children.length,0)
  assert.deepEqual(state.deviceCalls,[])
  state.gpus = [gpu(b,7),gpu(a,6)]
  await manager.start(id)
  assert.equal(state.inspections,1); assert.equal(state.probes,4)
  assert.equal(state.children[0].env.CUDA_VISIBLE_DEVICES,[a,b].join(','))
  assert.equal(state.deviceCalls[0].env.CUDA_VISIBLE_DEVICES,[a,b].join(','))
  assert(!state.children[0].argv.includes('--device'))
  assert(!state.children[0].argv.some(value => value.includes('GPU-')))
  const old = manager.entry(id).loadedModel
  manager.configure(id,{deviceBinding:bind(b)})
  assert.deepEqual(old.deviceBinding,bind(a,b))
  await assert.rejects(manager.start(id,{patch:{deviceBinding:bind(b)}}),{code:'MODEL_ALREADY_RUNNING'})
})

test('registered runtime conflicts are rechecked after editor preview and sharing a GPU does not evict a resident', async t => {
  const {manager,input,store,state} = fixture(t)
  const {id} = manager.createModel({...input,deviceBinding:bind(a)})
  const preview = manager.launchPreview(id)
  store.update(v=>{v.runtimes[0].env.CUDA_VISIBLE_DEVICES='1'})
  assert.throws(() => manager.launchPreview(id),conflict)
  await assert.rejects(manager.start(id,preview),conflict)
  store.update(v=>{delete v.runtimes[0].env.CUDA_VISIBLE_DEVICES; v.runtimes[0].extraArgs=['--device','CUDA2']})
  assert.throws(() => manager.configure(id,{deviceBinding:bind(b)}),conflict)
  await assert.rejects(manager.start(id),conflict)
  assert.equal(state.children.length,0)
  store.update(v=>{v.runtimes[0].extraArgs=[]})
  manager.createModel({...input,id:'other',port:19526,deviceBinding:bind(a)})
  await manager.start(id)
  const resident = manager.entry(id).child
  await manager.start('other')
  assert.equal(manager.entry(id).child,resident); assert.equal(resident.exitCode,null)
  assert.equal(state.children.length,2)
})

test('script-only binding is ephemeral and RPC cannot start with missing local identities', async t => {
  const {manager,input,state} = fixture(t)
  const {id} = manager.createModel({...input,options:{}})
  const launch = manager.launchPreview(id,{deviceBinding:bind(a),options:{'main-gpu':'0'}})
  await manager.start(id,launch)
  assert.equal(manager.model(id).deviceBinding,undefined)
  assert.equal(state.children[0].env.CUDA_VISIBLE_DEVICES,a)
  await manager.stop(id)
  manager.configure(id,{deviceBinding:bind(a),rpcNodeIds:['worker']})
  let rpc = 0
  manager.cluster = {isRemote:()=>false,inspectRPC:()=>{rpc++;throw new Error('unexpected RPC probe')}}
  state.gpus = []
  await assert.rejects(manager.start(id),unavailable)
  assert.equal(rpc,0)
  assert.equal(state.children.length,1)
})

test('a fresh probe cannot authorize a different revision, and probe errors never expose diagnostics', async t => {
  const {manager,input,state} = fixture(t)
  const {id} = manager.createModel({...input,deviceBinding:bind(a)})
  manager.hardwareProbe = async () => {manager.configure(id,{deviceBinding:bind(b)});return {gpus:state.gpus}}
  await assert.rejects(manager.start(id),{code:'MODEL_CONFIG_CHANGED'})
  manager.hardwareProbe = async () => {throw new Error('private diagnostic')}
  await assert.rejects(manager.start(id),error => error.code===unavailable.code && !error.message.includes('private'))
  assert.equal(state.children.length,0)
})

test('a failed or superseded device listing cannot evict a resident', async t => {
  const {manager,input,state,store} = fixture(t)
  const {id} = manager.createModel({...input,deviceBinding:bind(a)})
  manager.createModel({...input,id:'other',port:19526,deviceBinding:bind(a)})
  store.update(v=>{v.settings.multiModel=false})
  await manager.start(id)
  const resident = manager.entry(id).child
  const probe = manager.llamaDeviceProbe
  manager.llamaDeviceProbe = async () => { throw new Error('private output') }
  await assert.rejects(manager.start('other'),error => error.code===unavailable.code && !error.message.includes('private'))
  manager.llamaDeviceProbe = async (...args) => {manager.configure('other',{enabled:false});return probe(...args)}
  await assert.rejects(manager.start('other'),{code:'MODEL_CONFIG_CHANGED'})
  assert.equal(manager.entry(id).child,resident); assert.equal(resident.exitCode,null)
  assert.equal(state.children.length,1)
})

test('an Avalon automatic preview never authorizes the actual runtime device selection', async t => {
  const {manager,input,state,store} = fixture(t)
  const header = Buffer.alloc(32)
  header.write('GGUF'); header.writeUInt32LE(3,4); writeFileSync(input.modelPath,header)
  store.update(v=>{v.runtimes[0].backendId='avalon'})
  const {id} = manager.createModel({...input,engineType:'avalon',deviceBinding:bind(a)})
  manager.hardwareProbe = async () => ({gpus:state.gpus,memoryKind:'discrete',memoryTotalBytes:64*2**30,memoryAvailableBytes:45*2**30})
  const plan = await manager.autoLaunchPlan(id)
  assert.equal(plan.blocked,undefined); assert.deepEqual(state.deviceCalls,[])
  const probe = manager.llamaDeviceProbe
  manager.llamaDeviceProbe = async (...args) => ({stdout:(await probe(...args)).stdout+'\n  Vulkan0: other (16384 MiB, 1024 MiB free)'})
  await assert.rejects(manager.startAuto(id),conflict)
  assert.equal(state.deviceCalls.length,1); assert.equal(state.children.length,0)
  manager.llamaDeviceProbe = probe
  await manager.startAuto(id)
  assert.equal(state.deviceCalls.length,2); assert.equal(state.children[0].env.CUDA_VISIBLE_DEVICES,a)
})

test('revocation does not require a valid runtime, but enabling and other edits still do', t => {
  const {manager,input,store,state} = fixture(t)
  const {id} = manager.createModel({...input,deviceBinding:bind(a)})
  store.update(v=>{v.runtimes[0].env.CUDA_VISIBLE_DEVICES='0'})
  assert.throws(()=>manager.configure(id,{enabled:false,name:'also edited'}),conflict)
  manager.configure(id,{enabled:false})
  assert.equal(manager.model(id).enabled,false)
  assert.throws(()=>manager.configure(id,{enabled:true}),conflict)
  store.update(v=>{v.models[0].enabled=true;v.runtimes=[]})
  manager.configure(id,{enabled:false})
  assert.equal(manager.model(id).enabled,false)
  assert.throws(()=>manager.configure(id,{enabled:true}),{code:'UNKNOWN_RUNTIME'})
  assert.deepEqual(manager.model(id).deviceBinding,bind(a))
  assert.deepEqual(state.deviceCalls,[])
})
