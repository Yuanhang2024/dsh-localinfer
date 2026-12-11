import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { detectLaunchHistoryBackend, parseLaunchHistory } from '../lib/launch-history.js'
import { formatLaunchScript } from '../lib/launch-script.js'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'localinfer-history-'))
  t.after(() => {
    const target = realpathSync(root)
    assert(target.startsWith(resolve(tmpdir()) + '/localinfer-history-'))
    rmSync(target, {recursive:true, force:true})
  })
  const path = (name, header) => { const file = join(root, name); writeFileSync(file, header); return file }
  const checkpoint = (name, config) => {
    const dir = join(root, name)
    mkdirSync(dir)
    writeFileSync(join(dir, 'config.json'), JSON.stringify(config))
    return dir
  }
  return {
    root,
    target:checkpoint('Qwen3.8 27B MLX', {model_type:'qwen3_5',quantization:{bits:4,group_size:64}}),
    draft:checkpoint('Qwen3.8 27B DFlash2', {architectures:['DFlash2DraftModel']}),
    gguf:path('Qwen Main.gguf', 'GGUF\x03\0\0\0'),
    draftGguf:path('Qwen Draft.gguf', 'GGUF\x03\0\0\0'),
    ninfer:path('Qwen Main.ninfer', Buffer.from([78,73,78,70,69,82,0,3])),
    pack:path('Qwen Main.basalt', 'BASALTMF'),
    wrong:path('Unknown.gguf', 'not a GGUF'),
  }
}

test('TensorFold benchmark argv preserves local snapshots and converts serving settings', t => {
  const f = fixture(t)
  const argv = ['/previous/tensorfold-native','benchmark',f.target,'--backend','cuda','--context','8192','--kv-cache','fp8',
    '--drafter',f.draft,'--tokens','128','--reps','3','--temperatures','0','--output','/previous/result.json']
  const plan = parseLaunchHistory(JSON.stringify({command:argv}))
  assert.equal(plan.backendId, 'tensorfold')
  assert.equal(plan.sourceKind, 'benchmark-command')
  assert.equal(plan.executablePath, '/previous/tensorfold-native')
  assert.equal(plan.runtimeId, null)
  assert.equal(plan.modelPath, f.target)
  assert.equal(plan.draftPath, f.draft)
  assert.deepEqual(plan.options,{backend:'cuda',context:8192,'kv-cache':'fp8',parallel:1,'prompt-cache-gib':0})
  assert.deepEqual(plan.missing,[])
  assert(!JSON.stringify(plan).includes('/previous/result.json'))
  const serial = parseLaunchHistory([...argv,'--serial'])
  assert.equal(serial.options['no-drafts'],true)
  assert.equal(serial.draftPath,null)
  assert.deepEqual(serial.missing,[])
})

test('historical endpoint, authentication, and environment are dropped', t => {
  const f = fixture(t)
  const historical = ['env','TENSORFOLD_API_KEY=historic-env-secret','CUDA_VISIBLE_DEVICES=1','tensorfold', 'serve',f.target,
    '--port','5555','--host','0.0.0.0','--name','archived-alias','--api-key=historic-key','--api-key-file','/tmp/historic-key-file','--backend','cuda',
    '--thinking-budget','1234','--temperature','0.7','--top-p','0.95','--top-k','20','--no-thinking','--no-update-check']
  const plan = parseLaunchHistory(formatLaunchScript(historical))
  assert.deepEqual(plan.options, {backend:'cuda','thinking-budget':1234,temperature:0.7,'top-p':0.95,'top-k':20,'no-thinking':true})
  assert.equal(plan.modelPath,f.target)
  assert.doesNotMatch(JSON.stringify(plan),/historic-|5555|0\.0\.0\.0|archived-alias|CUDA_VISIBLE_DEVICES/)
  assert(plan.warnings.length >= 2)
})

test('llama.cpp aliases normalize and a matching verified registry identifies Avalon', t => {
  const f = fixture(t)
  const path = '/older/fork/llama-server'
  const argv = [path,'-m',f.gguf,'-c=8192','--gpu-layers','all','--spec-draft-ngl','all','--spec-type','draft-dflash2',
    '--model-draft',f.draftGguf,'--spec-draft-p-min','0.15','-fa','on','--api_key','historic-key','--alias','old-id']
  const runtime = {id:'avalon-verified',path,backendId:'avalon',status:'ready'}
  const plan = parseLaunchHistory({argv},{runtimes:[runtime]})
  assert.equal(plan.backendId,'avalon')
  assert.equal(plan.runtimeId,runtime.id)
  assert.equal(plan.draftPath,f.draftGguf)
  assert.deepEqual(plan.options,{'ctx-size':8192,'n-gpu-layers':999,'spec-draft-ngl':999,'spec-type':'draft-dflash2','spec-draft-p-min':0.15,'flash-attn':'on'})
  assert.equal(parseLaunchHistory(argv).runtimeId,null)
  assert.equal(parseLaunchHistory(argv,{runtimes:[{...runtime,status:'invalid'}]}).runtimeId,null)
  assert.doesNotMatch(JSON.stringify(plan),/historic-key|old-id/)
})

test('Ninfer, Basalt, SGLang, and vLLM recognize fixed serving forms', t => {
  const f = fixture(t)
  for (const [name,argv,path,options] of [
    ['ninfer',['/old/ninfer-serve',f.ninfer,'--max-context','16384','--spec','mtp','--draft-tokens','3'],f.ninfer,{'max-context':16384,spec:'mtp','draft-tokens':3}],
    ['basalt',['/old/basalt','serve',f.pack,'--python','/old/python3','--ple-io','ram','--spec','0'],f.pack,{'ple-io':'ram',spec:0}],
    ['sglang',['/old/bin/python3','-m','sglang.launch_server','--model-path',f.draft,'--context-length','16384','--mem-fraction-static','0.8'],f.draft,{'context-length':16384,'mem-fraction-static':0.8}],
    ['vllm',['vllm','serve',f.draft,'--tensor-parallel-size','1','--max-model-len','4096'],f.draft,{'tensor-parallel-size':1,'max-model-len':4096}],
    ['vllm',['/old/bin/python3.12','-m','vllm.entrypoints.openai.api_server','--model',f.draft,'--gpu-memory-utilization','0.75'],f.draft,{'gpu-memory-utilization':0.75}],
  ]) {
    const plan = parseLaunchHistory(argv)
    assert.equal(plan.backendId,name)
    assert.equal(plan.modelPath,path)
    assert.deepEqual(plan.options,options)
    assert.deepEqual(plan.missing,[])
  }
})

test('local detection uses model metadata and compatible registry evidence', t => {
  const f = fixture(t)
  assert.deepEqual(detectLaunchHistoryBackend({modelPath:f.target}),{backendId:'tensorfold',candidates:['tensorfold'],runtimeId:null,format:'mlx'})
  assert.equal(detectLaunchHistoryBackend({modelPath:f.pack}).backendId,'basalt')
  assert.equal(detectLaunchHistoryBackend({modelPath:f.ninfer}).backendId,'ninfer')
  assert.equal(detectLaunchHistoryBackend({modelPath:f.wrong}).backendId,null)
  const runtimes = [{id:'v',backendId:'vllm',path:'/old/python3',status:'ready'},{id:'a',backendId:'avalon',path:'/old/llama-server',status:'ready'}]
  assert.equal(detectLaunchHistoryBackend({modelPath:f.gguf,runtimeId:'v',runtimes}).backendId,'llamacpp')
  assert.equal(detectLaunchHistoryBackend({modelPath:f.gguf,runtimeId:'a',runtimes}).backendId,'avalon')
  assert.equal(detectLaunchHistoryBackend({modelPath:f.draft,runtimeId:'v',runtimes}).runtimeId,'v')
})

test('portable native receipts require local assets and retain measured tuning only', t => {
  const f = fixture(t)
  const receipt = {
    schema_version:1,
    runtime:{tensorfold_version:'1.3.1',backend:'cuda'},
    model:{repo_id:'TensorFold/Qwen3.8-27B-MLX-4bit',drafter_repo_id:'z-lab/Qwen3.8-27B-DFlash2'},
    settings:{context_tokens:8192,kv_cache:'fp8',rank_count:1,managed:true,api_key:'historic-key'},
    samples:[],
  }
  const plan = parseLaunchHistory(JSON.stringify(receipt))
  assert.equal(plan.sourceKind,'benchmark-receipt')
  assert.equal(plan.modelPath,null)
  assert.equal(plan.draftPath,null)
  assert.deepEqual(plan.options,{backend:'cuda',context:8192,'kv-cache':'fp8'})
  assert.deepEqual(new Set(plan.missing),new Set(['modelPath','draftPath']))
  assert(plan.warnings.length > 0)
  assert.doesNotMatch(JSON.stringify(plan),/historic-key/)
  const preflight = parseLaunchHistory({nativeRuntime:'/old/tensorfold-native',runtimeVersion:'1.3.1',checkpoints:{target:{ready:true,root:f.target},dflash2:{ready:true,root:f.draft}}})
  assert.equal(preflight.modelPath,f.target)
  assert.equal(preflight.draftPath,f.draft)
  assert.deepEqual(preflight.missing,[])
})

test('history rejects shell control, unknown wrappers, ambiguous commands, and unsafe tuning', t => {
  const f = fixture(t)
  for (const input of [
    'llama-server -m /tmp/model.gguf | other', 'llama-server -m /tmp/model.gguf > /tmp/log',
    'llama-server -m $(echo /tmp/model.gguf)', 'llama-server -m /tmp/model.gguf\nother',
    'nohup llama-server -m /tmp/model.gguf', 'env BASH_ENV=/tmp/other llama-server -m /tmp/model.gguf',
    ['llama-server','-m',f.gguf,'&&','other'], ['bash','-c','llama-server -m /tmp/model.gguf'],
    ['python3','-c','statement'], ['python3','-m','some.module'],
    ['tensorfold','serve',f.target,'--ranks','2'], ['tensorfold','serve',f.target,'--kv-cache','unsafe'],
    ['basalt','serve',f.pack,'--vision=--api-key'], ['llama-server','-m',f.gguf,'--model',f.draftGguf],
    {argv:['llama-server'],command:['llama-server']}, {command:'llama-server -m /tmp/model.gguf'},
  ]) assert.throws(() => parseLaunchHistory(input), error => error.status === 400)
  const remote = parseLaunchHistory(['tensorfold','benchmark','owner/model','--drafter','owner/drafter'])
  assert.equal(remote.modelPath,null)
  assert.equal(remote.draftPath,null)
  assert.deepEqual(new Set(remote.missing),new Set(['modelPath','draftPath']))
  const relative = parseLaunchHistory(['llama-server','-m','./Qwen Main.gguf'],{cwd:f.root})
  assert.equal(relative.modelPath,f.gguf)
  assert.deepEqual(relative.missing,[])
})
