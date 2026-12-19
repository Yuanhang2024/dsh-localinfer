import test from 'node:test'
import assert from 'node:assert/strict'
import { verifyLlamaDevices } from '../lib/device-binding.js'

const uuids = ['GPU-22222222-aaaa-bbbb-cccc-000000000002', 'GPU-11111111-aaaa-bbbb-cccc-000000000001']
const model = {engineType:'llamacpp',deviceBinding:{type:'cuda',uuids},options:{}}
const runtime = {flags:['list-devices','device'],capabilities:{acceleratorEvidence:{cuda:'library'}}}
const command = {file:'/fixture/server',cwd:'/fixture',args:['--model','private','--api-key','secret','--rpc','private'],
  env:{CUDA_VISIBLE_DEVICES:uuids.join(','),HF_HUB_OFFLINE:'1',LD_LIBRARY_PATH:'/fixture/lib'}}
const row = device => `  ${device}: identical (32768 MiB, 30000 MiB free)`
const list = (...devices) => ['Available devices:', ...devices.map(row), ''].join('\r\n')
const valid = list('CUDA0','CUDA1')
const mixed = list('Vulkan0','CUDA0','CUDA1')
const unavailable = {code:'DEVICE_BINDING_UNAVAILABLE',status:409}
const conflict = {code:'DEVICE_BINDING_CONFLICT'}

test('local CUDA inspection runs only --list-devices with a bounded, cancellable, masked command', async () => {
  const signal = new AbortController().signal
  for (const target of [model,{...model,engineType:'avalon'},{...model,rpcNodeIds:['peer']}]) {
    const before = structuredClone({target,command,runtime}), calls = []
    await verifyLlamaDevices(target,runtime,command,async (...args) => {
      calls.push(args)
      return {stderr:'ggml_cuda_init: found 2 CUDA devices\n'+valid}
    },signal)
    assert.equal(calls.length,1)
    const [file,argv,options] = calls[0]
    assert.equal(file,command.file); assert.deepEqual(argv,['--list-devices'])
    assert.equal(options.cwd,command.cwd); assert.deepEqual(options.env,command.env)
    assert.equal(options.signal,signal); assert.equal(options.shell,false)
    assert.equal(options.killSignal,'SIGKILL'); assert(options.timeout > 0 && options.timeout <= 10000)
    assert(options.maxBuffer > 0 && options.maxBuffer <= 256 * 1024)
    assert.deepEqual({target,command,runtime},before)
  }
})

test('library and CLI evidence cannot replace a fresh, complete, unambiguous device list', async () => {
  for (const stdout of ['',list(),list('Vulkan0'),list('CUDA0'),list('CUDA0','CUDA2'),list('CUDA1','CUDA0'),
    list('CUDA0','CUDA0'),list('CUDA0','CUDA1','CUDA2'),list('CUDA00','CUDA1'),list('CUDA0','CUDA1','CUDAx'),
    'ggml_cuda_init: found 2 CUDA devices\n'+row('CUDA0')+'\n'+row('CUDA1'),valid+valid,
    valid+'unknown row',valid.replace('32768 MiB','0 MiB'),valid.replace('30000 MiB','90000 MiB'),
    'Available devices:\n  CUDA0: initialization failed\n'+row('CUDA1')]) {
    await assert.rejects(verifyLlamaDevices(model,runtime,command,async()=>({stdout})),unavailable)
  }
  await assert.rejects(verifyLlamaDevices(model,runtime,command,async()=>({stdout:valid,stderr:row('Vulkan0')})),unavailable)
  let ran = false
  const unexpected = async () => {ran=true;return {stdout:valid}}
  await assert.rejects(verifyLlamaDevices(model,{...runtime,flags:['device']},command,unexpected),{code:'CUDA_RUNTIME_UNSUPPORTED'})
  await assert.rejects(verifyLlamaDevices(model,runtime,{...command,env:{CUDA_VISIBLE_DEVICES:'0,1'}},unexpected),conflict)
  await assert.rejects(verifyLlamaDevices(model,runtime,command,unexpected,AbortSignal.abort()),{name:'AbortError'})
  assert.equal(ran,false)
  const controller = new AbortController()
  await assert.rejects(verifyLlamaDevices(model,runtime,command,async()=>{
    controller.abort(); return {stdout:valid}
  },controller.signal),{name:'AbortError'})
})

test('mixed local adapters require an explicit supported CUDA selector, not draft or RPC placement', async () => {
  const check = (patch={},rt=runtime) => verifyLlamaDevices({...model,...patch},rt,command,async()=>({stdout:mixed}))
  for (const patch of [{},{rpcNodeIds:['peer']},{options:{'main-gpu':0}},{options:{'device-draft':'CUDA0'}},
    {options:{devices:'CUDA0'}},{options:{device:'Vulkan0'}},{extraArgs:['-dev','CUDA2']}]) {
    await assert.rejects(check(patch),conflict)
  }
  await assert.rejects(check({options:{device:'CUDA0'}},{flags:['list-devices']}),conflict)
  await check({options:{device:'CUDA1,CUDA0'}})
  await check({extraArgs:['-dev','CUDA0']})
  await check({},{...runtime,extraArgs:['--device','CUDA1']})
})
