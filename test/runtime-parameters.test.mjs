import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backendFor } from '../lib/backends.js'
import { ConfigStore, validateModel } from '../lib/config.js'
import { NinferManager } from '../lib/manager.js'
import { remoteTuningKeys } from '../lib/remote-bindings.js'
import { runtimeParameterExtras } from '../lib/runtime-parameters.js'
import { compactCatalog } from '../lib/studio-live.js'

const flags = ['max-context', 'temperature', 'gpu', 'fit-max-tokens', 'relaxed-drafting', 'new-tuning', 'top-k', 'kv-pool', 'no-kv-pool']
const helpText = `usage: basalt serve [--fit-max-tokens] [--kv-pool | --no-kv-pool]
  --temperature N  default temperature; example: https://private.invalid/
  --gpu GPU       select devices
  --top-k INT     limit
  --kv-pool, --no-kv-pool  pool
  --relaxed-drafting [P]   optional
  --not-registered FLOAT
  --adapter FILE  /private/credentials
  --kv-pool on|off   conflicting engine declaration`

test('runtime editor derives types only from saved declarations; no raw help, management or credential fields', () => {
  const unsafe = ['host','port','api-key','alias','model','model-path','python','shard','ple','rpc','config','mock-engine',
    'engine-bin','hf-repo','admin-token','session-headers','allow-unauthenticated-tools','media-urls','extra-url','debug',
    'gpu-plan','force-zero-doorbell','image-dir','adapter','script','help','version','serve','open','constructor','no-','bad!']
  const record = { backendId:'basalt', cliValidated:true, status:'ready', flags:[...flags, ...unsafe, 'gpu'], helpText }
  const rows = runtimeParameterExtras(record)
  const byKey = Object.fromEntries(rows.map(row => [row.key, row]))
  assert.deepEqual(rows.map(row => row.key), flags.slice(1))
  assert.equal(byKey.temperature.type, 'number')
  assert.equal(byKey['top-k'].step, 1)
  assert.equal(byKey.gpu.type, 'string')
  for (const key of ['fit-max-tokens','kv-pool','no-kv-pool']) assert.equal(byKey[key].type, 'boolean')
  for (const key of ['new-tuning','relaxed-drafting']) assert.equal(byKey[key].flexible, true)
  assert.doesNotMatch(JSON.stringify(rows), /credentials|private|https|example|not-registered/)
  assert.equal(runtimeParameterExtras(record), rows)
  assert.deepEqual(runtimeParameterExtras(record, 'unavailable'), [])
  assert.deepEqual(runtimeParameterExtras({...record,cliValidated:false}), [])
  assert.deepEqual(runtimeParameterExtras({...record,backendId:'tensorfold'}), [])
})

function fixture(t, backendId, runtimeFlags) {
  const dir = mkdtempSync(join(tmpdir(), 'localinfer-parameters-'))
  const path = join(dir, 'not-an-engine')
  writeFileSync(path, 'metadata fixture; never executed')
  const {dev:device,ino:inode,size,mtimeMs,ctimeMs} = statSync(path)
  const store = new ConfigStore({dataDir:dir})
  const model = {id:'a',name:'a',engineType:backendId,port:19810,engineRuntimeId:'one',sourcePath:path,artifactPath:path,draftPath:'',options:{},extraArgs:[],env:{}}
  store.update(value => {
    value.runtimes = [{id:'one',name:'one',backendId,path,status:'ready',compatible:true,cliValidated:true,
      flags:runtimeFlags,helpText,file:{realPath:realpathSync(path),device,inode,size,mtimeMs,ctimeMs}}]
    value.models = [model, {...model,id:'b',port:19811}]
  })
  const manager = new NinferManager({store,fetchImpl:()=>assert.fail('network'),hardwareProbe:()=>assert.fail('probe')})
  manager.hardwareInfo = async () => ({gpus:[],cpu:{model:'fixture'}})
  manager.runtimes.inspect = () => assert.fail('no runtime probe')
  manager.validateLaunchAssets = () => ({}) // exercise argument parsing without model files
  t.after(async () => {
    await manager.close()
    const target = realpathSync(dir)
    assert(target.startsWith(join(realpathSync(tmpdir()), 'localinfer-parameters-')))
    rmSync(target, {recursive:true, force:true})
  })
  return {manager, store, model}
}

test('compact status shares one catalog per runtime and existing scalar types survive configure, command and script', async t => {
  const {manager,store} = fixture(t, 'basalt', flags)
  const snapshot = compactCatalog(await manager.status())
  assert.deepEqual(snapshot.runtimes, manager.runtimes.list())
  assert.equal(snapshot.runtimes[0].parameterExtras.length, flags.length-1)
  assert(!snapshot.models.some(row => 'parameterExtras' in row.resolvedRuntime))
  assert(!JSON.stringify(snapshot).includes('private.invalid'))
  assert(!('parameterExtras' in store.value.runtimes[0]))
  const options = {temperature:0.375, 'fit-max-tokens':true, 'top-k':'0020', 'relaxed-drafting':'0.5', 'new-tuning':true}
  manager.configure('a', {options})
  assert.deepEqual(manager.model('a').options, options)
  const script = manager.launchPreview('a').script
  assert.deepEqual(manager.parseLaunch('a',script).patch.options, options)
  assert.deepEqual(manager.command(manager.model('a')).args.slice(-8), ['--temperature','0.375','--fit-max-tokens','--top-k','0020','--relaxed-drafting','0.5','--new-tuning'])
  store.update(value => {value.runtimes[0].flags = ['gpu']})
  assert.deepEqual((await manager.status()).runtimes[0].parameterExtras.map(row=>row.key), ['gpu'])
  assert.throws(()=>manager.command(manager.model('a')), {code:'RUNTIME_OPTIONS_UNSUPPORTED'})
})

test('TensorFold local serve additions stay typed, offline, runtime-checked and outside SSH', t => {
  const options = {'thinking-reserve':512, 'loop-guard':true, 'compact-at':'auto', 'max-inflight':12, 'drafter-bits':'4'}
  const {manager,model} = fixture(t, 'tensorfold', Object.keys(options))
  const ssh = remoteTuningKeys('tensorfold')
  assert.equal(ssh.length, 15)
  assert(backendFor('tensorfold').parameters.filter(row=>row.localOnly).every(row=>!ssh.includes(row.key)))
  manager.configure('a', {options})
  const {script} = manager.launchPreview('a')
  assert.deepEqual(manager.parseLaunch('a',script).patch.options, options)
  const {args,env} = manager.command(manager.model('a'))
  assert.equal(args[0], 'serve'); assert(args.includes('--no-update-check')); assert.equal(env.TENSORFOLD_NO_LIVE, '1')
  for (const invalid of [{slide:true},{cortheon:true},{'unix-socket':'x'},{config:'x'},{'compact-at':'--host'},
    {'max-inflight':129},{'max-inflight':0.5},{'drafter-bits':'8'},{'loop-guard':'true'}]) {
    assert.throws(()=>validateModel({...model, options:invalid}))
  }
  assert.throws(()=>validateModel({...model,extraArgs:['--loop-guard']}))
  assert.throws(()=>manager.command({...model,extraArgs:['--loop-guard']}))
  assert.throws(()=>manager.command({...model,options:{'idle-unload':60}}), {code:'RUNTIME_OPTIONS_UNSUPPORTED'})
})
