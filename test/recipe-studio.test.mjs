import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { ConfigStore } from '../lib/config.js'
import { scanLibrary } from '../lib/library.js'
import { NinferManager } from '../lib/manager.js'
import { ModelDownloadManager } from '../lib/model-downloads.js'
import { createRecipeStudio } from '../lib/recipe-studio.js'
import { validateCatalog } from '../lib/recipe-schema.js'
import { submitStudioOperation } from '../lib/studio-operations.js'

const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b }
const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b }
const str = s => Buffer.concat([u64(s.length), Buffer.from(s)])
const header = Buffer.concat([Buffer.from('GGUF'),u32(3),u64(1),u64(1),str('general.architecture'),u32(8),str('llama'),
  str('token_embd.weight'),u32(2),u64(4),u64(4),u32(30),u64(0)])
const data = Buffer.concat([header, Buffer.alloc((32-header.length%32)%32+32)])
const match = {repo:'example/sample', revision:'e'.repeat(40), filename:'tiny.gguf', sha256:createHash('sha256').update(data).digest('hex')}
const catalog = (version = '1.0.0', ctx = 4096, parallel = 1, extra = {}) => ({formatVersion:2,recipes:[{
  id:'community/example', title:'GGUF example', backendId:'llamacpp', format:'gguf', version,
  presets:[{id:'simple',title:'Default',options:{'ctx-size':ctx,parallel}}], ...extra,
}]})

async function fixture(t, mode='model') {
  const parent = realpathSync(tmpdir()), root = mkdtempSync(join(parent,'localinfer-studio-'))
  const store = new ConfigStore({dataDir:root}), runtimePath = join(root,'private-engine'), weights = join(root,'private.gguf')
  const blocked = t.mock.fn(() => assert.fail('no process, service, hardware, remote, network or GPU access'))
  let now = Date.now(), port = 28801
  const manager = new NinferManager({store, fetchImpl:blocked,hardwareProbe:blocked})
  manager.start = manager.stop = manager.prepareRuntime = blocked
  const hardware = {memoryKind:'unified',unifiedMemory:true,memoryTotalBytes:40*2**30,memoryAvailableBytes:30*2**30,gpus:[]}
  manager.hardwareInfo = async () => structuredClone(hardware)
  const served = [], submissions = []
  const downloads = new ModelDownloadManager({root:join(root,'downloads'),
    resolveSource:async source => {
      assert.equal(source.repo, match.repo); assert.equal(source.path, match.filename)
      return {revision:match.revision,files:[{path:match.filename,sha256:match.sha256,size:data.length,
        url:`https://huggingface.co/${match.repo}/resolve/${match.revision}/${match.filename}`}]}
    },
    openSource:async url => {
      served.push(url)
      return Object.assign(Readable.from([data]), {statusCode:200,headers:{}})
    },
  })
  const queue = {submit(request, run) {submissions.push({request,run}); return {id:'queued'}}}
  const studio = createRecipeStudio({manager, directory:root, downloads:()=>downloads, now:()=>now,
    enqueue:body => submitStudioOperation({queue,manager}, body)})
  studio.enable(true)
  t.mock.method(net,'createServer', () => {
    const server = new EventEmitter()
    server.listen = (options, done) => {
      assert.equal(options.host,'127.0.0.1')
      server.address = () => ({port:options.port || port++})
      queueMicrotask(done)
    }
    server.close = done => done()
    return server
  })
  syncBuiltinESMExports()
  t.after(async () => {
    await studio.close(); t.mock.restoreAll(); syncBuiltinESMExports()
    await downloads.close(); await manager.close()
    assert.equal(blocked.mock.callCount(),0)
    assert.equal(realpathSync(root),join(parent,basename(root)))
    assert(basename(root).startsWith('localinfer-studio-'))
    rmSync(root,{recursive:true,force:true})
  })
  writeFileSync(runtimePath,'fixture only',{mode:0o700})
  const {dev,ino,size,mtimeMs,ctimeMs} = statSync(runtimePath)
  store.update(value => value.runtimes.push({id:'ready',path:runtimePath,backendId:'llamacpp',compatible:true,cliValidated:true,status:'ready',
    file:{realPath:runtimePath,device:dev,inode:ino,size,mtimeMs,ctimeMs},flags:['port','model','host','alias','api-key','device',
      'offline','no-webui','gpu-layers','ctx-size','threads','temp','parallel']}))
  if (mode !== 'empty') {
    writeFileSync(weights,data)
    if (mode === 'model') {
      manager.createModel({id:'old',name:'Old',modelPath:weights,engineType:'llamacpp',engineRuntimeId:'ready',port:28700,
        options:{'ctx-size':2048,parallel:1,threads:2,device:'none','n-gpu-layers':0}})
      store.update(value => { value.settings.pinnedModelIds = ['old'] })
    } else manager.library = await scanLibrary({roots:[weights]})
  }
  const call = body => studio.action({token:studio.snapshot().token,...body})
  const publish = (catalog, label = 'Test') => call({action:'import',catalog,label})
  function preview(modelId = 'old', values = {}) {
    const {recipes,weights} = studio.snapshot()
    const selected = recipes.find(row => row.id === 'community/example')
    return call({action:'preview',weightId:weights[0].id,recipeKey:selected?.key,presetId:'simple',modelId,...values})
  }
  const commit = (plan,start=false) => call({action:'apply',planId:plan.planId,start})
  return {manager,store,studio,downloads,preview,publish,commit,call,submissions,root,hardware,served,expire:()=>now+=310000}
}

test('preview never saves; upgrade is a version-locked fork preserving local edits across generations and reloads',async t => {
  const {manager,store,studio,preview,commit,publish,submissions,root} = await fixture(t)
  const legacy = structuredClone(store.value)
  await publish(catalog())
  const {plan} = await preview()
  assert.equal(plan.resources.unified,true); assert.equal(plan.resources.deviceBytes,null)
  assert.equal(plan.resources.availableBytes,30*2**30)
  assert.equal(plan.canStart,true)
  assert(!JSON.stringify(plan).includes('private'))
  assert.deepEqual(store.value,legacy)
  const {id} = await commit(plan)
  assert.equal(submissions.length,0)
  assert.equal(manager.model(id).recipeLock.recipe.version,'1.0.0')
  assert.deepEqual(manager.model('old'),legacy.models[0])
  assert.deepEqual(store.value.settings.pinnedModelIds,['old'])
  assert.equal(studio.snapshot().weights.length,1)
  assert.equal(studio.snapshot().weights[0].modelIds.length,2)
  manager.configure(id,{options:{...manager.model(id).options,'ctx-size':6144}})
  const kept = structuredClone(manager.model(id))
  await publish(catalog('2.0.0',12800,2),'Different')
  assert.equal(studio.snapshot().installed[0].updateKey,undefined)
  await publish(catalog('1.2.0',8192,2))
  assert.ok(studio.snapshot().installed[0].updateKey)
  const next = await preview(id)
  assert.deepEqual(next.plan.migration,{previousVersion:'1.0.0',keptKeys:['ctx-size'],changedKeys:['parallel']})
  const upgraded = await commit(next.plan)
  const model = manager.model(upgraded.id)
  assert.equal(model.options['ctx-size'],6144); assert.equal(model.options.parallel,2)
  assert.equal(model.options.threads,2); assert.notEqual(model.port,kept.port)
  assert.deepEqual(manager.model(id),kept)
  await publish(catalog('1.10.0',16384,3))
  const installs = studio.snapshot().installed
  assert.equal(installs[0].updateKey,undefined); assert.ok(installs[1].updateKey)
  assert.equal(installs[1].previousModelId,id)
  const newer = await preview(upgraded.id)
  assert.equal(newer.plan.options['ctx-size'],6144)
  const third = await commit(newer.plan)
  const reloaded = new ConfigStore({dataDir:root})
  assert.deepEqual(reloaded.value.models.find(row=>row.id===third.id).recipeLock,manager.model(third.id).recipeLock)
  studio.enable(false)
  assert.equal(studio.snapshot().recipes.length,0)
  assert.equal(studio.snapshot().installed.length,3)
  assert.equal(manager.model(id).options['ctx-size'],6144)
})

test('a local value survives a release that omits the field and one that reintroduces it',async t => {
  const {manager,preview,commit,publish} = await fixture(t)
  await publish(catalog())
  const first = await commit((await preview()).plan)
  manager.configure(first.id,{options:{...manager.model(first.id).options,parallel:2}})
  const sparse = catalog('1.1.0',8192)
  delete sparse.recipes[0].presets[0].options.parallel
  await publish(sparse)
  const next = await commit((await preview(first.id)).plan)
  assert.equal(manager.model(next.id).options.parallel,2)
  await publish(catalog('1.2.0',8192,4))
  const {plan} = await preview(next.id)
  assert.deepEqual(plan.migration.keptKeys,['parallel'])
  assert.equal(plan.options.parallel,2)
})

test('single-use plans reject stale config, source changes, toggles, forged arguments and expiry', async t => {
  const {manager,studio,call,preview,commit,publish,expire,store} = await fixture(t)
  await publish(catalog())
  const stale = {code:'RECIPE_STALE'}
  const first = await preview()
  const before = studio.snapshot()
  await assert.rejects(preview('old',{options:{threads:5}}),{code:'RECIPE_REQUEST'})
  await assert.rejects(call({action:'apply',planId:first.plan.planId,start:false,script:'unsafe'}),{code:'RECIPE_REQUEST'})
  await assert.rejects(call({action:'export',modelId:'old',path:'unsafe'}),{code:'RECIPE_REQUEST'})
  manager.configure('old',{name:'Manually edited'})
  await assert.rejects(commit(first.plan),stale)
  await assert.rejects(call({action:'export',modelId:'old',token:before.token}),stale)
  const second = await preview()
  await publish(catalog('1.0.1'))
  await assert.rejects(commit(second.plan),stale)
  const third = await preview()
  studio.enable(false); await assert.rejects(commit(third.plan),{code:'RECIPES_UNAVAILABLE'})
  studio.enable(true); await assert.rejects(commit(third.plan),stale)
  const fourth = await preview(); expire(); await assert.rejects(commit(fourth.plan),stale)
  assert.equal(store.value.models.length,1)
  const last = await preview()
  await commit(last.plan)
  await assert.rejects(commit(last.plan),stale)
  assert.equal(store.value.models.length,2)
})

test('scanned local weight: explicit save-and-start enters the ordinary queue with no eviction permission',async t => {
  const {manager,studio,commit,call,submissions} = await fixture(t,'scan')
  const {weights:[weight],recipes} = studio.snapshot()
  const {plan} = await call({action:'preview',weightId:weight.id,recipeKey:recipes.find(r=>r.id==='localinfer/gguf').key,
    presetId:'single',entryId:weight.locations[0].entryId,runtimeId:'ready'})
  assert(plan.canStart)
  const result = await commit(plan,true)
  assert.deepEqual(result.job,{id:'queued'})
  assert.equal(submissions.length,1)
  assert.equal(submissions[0].request.payload.expectedRevision,result.revision)
  let started
  manager.start = (id,params,guard) => {started={id,params,guard}}
  await submissions[0].run(new AbortController().signal,()=>{})
  assert.equal(started.id,result.id); assert.deepEqual(started.params,{})
  assert.deepEqual(started.guard.allowStopIds,[]); assert.equal(started.guard.expectedConfig,manager.config)
})

test('residency cap or insufficient shared memory never causes an implicit replacement',async t => {
  const {manager,preview,commit,publish,submissions,hardware} = await fixture(t)
  manager.store.update(value => {value.settings.maxLoadedModels = 1})
  await publish(catalog())
  const good = await preview()
  const memory = hardware.memoryAvailableBytes
  hardware.memoryAvailableBytes=1
  assert.equal((await preview()).plan.canStart,false)
  hardware.memoryAvailableBytes=memory
  manager.runtime.set('busy',{child:true})
  try {
    const denied = await preview()
    assert.equal(denied.plan.canStart,false)
    await assert.rejects(commit(denied.plan,true),{code:'RECIPE_REQUEST'})
    const saved = await commit(good.plan,true)
    assert.equal(saved.ok,true); assert(saved.warning); assert.equal(submissions.length,0)
  } finally {manager.runtime.delete('busy')}
})

test('a fresh resource deficit at confirmation keeps the copy without submitting a start',async t => {
  const {manager,preview,commit,publish,submissions,hardware} = await fixture(t)
  const observations = []
  manager.hardwareInfo = async options => { observations.push(options.fresh); return structuredClone(hardware) }
  await publish(catalog())
  const {plan} = await preview()
  assert(plan.canStart)
  hardware.memoryAvailableBytes = 1
  const saved = await commit(plan,true)
  assert(saved.warning && manager.model(saved.id).recipeLock)
  assert.deepEqual(observations,[false,true])
  assert.equal(submissions.length,0)
})

test('a read-only inventory never repairs broken history or creates directories', async t => {
  const {root} = await fixture(t,'empty')
  const path = join(root,'model-downloads.json')
  writeFileSync(path,'{bad')
  const before = readdirSync(root)
  const view = new ModelDownloadManager({root:join(root,'unused'),stateDir:root,readOnly:true})
  assert(view.warning); assert.equal(view.jobs.size,0)
  await assert.rejects(view.preview({url:'not-a-url'}),{code:'MODEL_DOWNLOAD_HISTORY'})
  await view.close()
  assert.deepEqual(readdirSync(root),before)
  assert.equal(readFileSync(path,'utf8'),'{bad')
})

test('export and read-only tool: no private names, paths, handles, raw options or side effects',async t => {
  const {manager,studio,call,store} = await fixture(t)
  manager.saveLaunchPreset('old',{name:'private preset',patch:{options:{...manager.model('old').options,'ctx-size':8192}}})
  const before = structuredClone(store.value)
  const request = {action:'export',modelId:'old',presetName:'private preset'}
  const {catalog:output} = await call(request)
  assert.deepEqual(validateCatalog(output),output)
  assert.equal(output.recipes[0].presets[0].options['ctx-size'],8192)
  assert.deepEqual(studio.review(request),{catalog:output})
  const view = studio.review({modelId:'old'})
  assert.equal(view.total,1)
  assert(!/private|enginePath|deviceBinding|old|token|planId|script|env|https?:/i.test(JSON.stringify([view,output])))
  assert.throws(()=>studio.review({action:'apply'}))
  assert.throws(()=>studio.review({action:'export',modelId:'old',extraArgs:[]}))
  assert.deepEqual(store.value,before)
  studio.enable(false); assert.throws(()=>studio.review({}),{code:'RECIPES_UNAVAILABLE'})
})

test('pinned catalog → preview → mock download → eligibility → confirmed deployment, without new scan or extra file request',async t => {
  const {manager,studio,downloads,call,commit,publish,served} = await fixture(t,'empty')
  await publish(catalog('1.0.0',4096,1,{match:{...match,architecture:'llama'}}))
  const before = studio.snapshot(), recipeKey = before.recipes.find(r=>r.id==='community/example').key
  const {plan} = await call({action:'download',recipeKey})
  assert.equal(served.length,0); assert.equal(downloads.jobs.size,0)
  assert.throws(()=>downloads.start(plan.id), {code:'MODEL_DOWNLOAD_PLAN_EXPIRED'})
  assert.equal(plan.bytesToDownload,data.length)
  const {job} = await call({action:'download-start',planId:plan.id})
  await downloads.active?.promise
  const complete = downloads.jobs.get(job.id)
  assert.equal(complete.status,'completed',complete.error?.message)
  assert.equal(served.length,1); assert.equal(manager.config.models.length,0)
  const after = studio.snapshot()
  assert.notEqual(before.token,after.token)
  const [weight] = after.weights
  assert.equal(weight.sha256,match.sha256); assert(weight.recipeKeys.includes(recipeKey))
  assert.equal(weight.architecture,'llama')
  const reader = new ModelDownloadManager({root:downloads.root,readOnly:true})
  assert.equal(reader.jobs.get(job.id).files[0].architecture,'llama')
  await reader.close()
  const {plan:deploy} = await call({action:'preview',recipeKey,presetId:'simple',weightId:weight.id,downloadId:job.id,runtimeId:'ready'})
  const created = await commit(deploy)
  assert.equal(manager.model(created.id).modelPath,complete.importPaths[0])
  assert.equal(studio.snapshot().installed[0].weightId,weight.id)
  assert.equal(served.length,1)
  downloads.pruneImports([complete.importPaths[0]])
  assert.equal(studio.snapshot().weights.some(row=>row.recipeKeys.includes(recipeKey)),false)
  assert.equal(studio.snapshot().installed[0].modelId,created.id)
})

test('lazy status and authenticated detail agree; no stale placement or selection survives a scan or profile edit', async t => {
  const {manager,studio,store,call} = await fixture(t,'scan')
  const legacy = await manager.status(), first = await manager.status({lazy:true})
  assert.equal(first.library.lazy,true)
  assert.equal(first.library.count,legacy.library.entries.length)
  assert.equal(first.library.entries,undefined)
  const before = await manager.libraryDetail()
  assert.equal(before.token,first.library.token)
  assert.deepEqual(before.library,legacy.library)
  manager.statusFiles = null
  assert.equal((await manager.libraryDetail()).token,before.token)
  manager.library = structuredClone(manager.library)
  assert.notEqual((await manager.libraryDetail()).token,before.token)
  const {summary,snapshot,detail} = studio.views()
  assert.equal((await call({action:'detail'})).studio,detail)
  assert.equal(summary.token,snapshot.token)
  assert.deepEqual(detail.matchSets[detail.weights[0].matchSet].map(i => detail.recipes[i].key),snapshot.weights[0].recipeKeys)
  const payload = {action:'preview-start',weightId:snapshot.weights[0].id,recipeKey:snapshot.weights[0].recipeKeys[0],presetId:'single',
    entryId:snapshot.weights[0].locations[0].entryId,runtimeId:'ready'}
  const {task} = await call(payload)
  manager.library = structuredClone(manager.library)
  await assert.rejects(call({action:'preview-task',command:'status',taskId:task.id}),{code:'RECIPE_STALE'})
  const {task:again} = await call(payload)
  store.update(value => { value.settings.maxLoadedModels = 2 })
  await assert.rejects(studio.action({action:'preview-task',command:'status',taskId:again.id,token:summary.token}),{code:'RECIPE_STALE'})
  await assert.rejects(studio.action({action:'detail',token:summary.token}),{code:'RECIPE_STALE'})
  await studio.enable(false)
  assert.deepEqual((await call({action:'detail'})).studio.recipes,[])
  assert.equal(manager.config.models.length,0)
})

test('pinned download → worker → one-use review, no implicit save or start; disabling Recipes revokes the worker',async t => {
  const {studio,downloads,call,commit,publish,manager,submissions,served} = await fixture(t,'empty')
  await publish(catalog('1.0.0',4096,1,{match}))
  const recipeKey = studio.snapshot().recipes.find(r=>r.id==='community/example').key
  const {plan} = await call({action:'download',recipeKey})
  const {job} = await call({action:'download-start',planId:plan.id})
  await downloads.active?.promise
  const input = {action:'preview-start',recipeKey,presetId:'simple',weightId:studio.snapshot().weights[0].id,downloadId:job.id,runtimeId:'ready'}
  const control = (task,command='status',extra={}) => call({action:'preview-task',taskId:task.id,command,...extra})
  await assert.rejects(call({...input,path:'arbitrary'}),{code:'RECIPE_REQUEST'})
  const {task} = await call(input)
  assert.equal(task.status,'preparing')
  await assert.rejects(control(task,'status',{token:'another'}),{code:'RECIPE_STALE'})
  await assert.rejects(control(task,'save'),{code:'RECIPE_REQUEST'})
  let result
  const deadline = performance.now() + 10000
  do {
    result = await control(task)
    assert.equal(result.task.id,task.id)
    assert(!JSON.stringify(result).includes('private'))
    assert(performance.now()<deadline,'worker did not finish')
    if (!result.plan) await delay(5)
  } while (!result.plan)
  assert.equal(result.task.status,'completed')
  assert.equal(result.task.bytesDone,data.length)
  assert.equal(result.task.bytesTotal,data.length)
  await assert.rejects(control(task),{code:'RECIPE_STALE'})
  assert.equal(manager.config.models.length,0)
  const {id} = await commit(result.plan)
  assert.equal(manager.model(id).recipeLock.recipe.id,'community/example')
  const {task:next} = await call(input)
  await studio.enable(false)
  await assert.rejects(control(next),{code:'RECIPE_STALE'})
  assert.equal(manager.config.models.length,1)
  assert.equal(submissions.length,0)
  assert.equal(served.length,1)
})
