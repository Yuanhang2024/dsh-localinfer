import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {createServer} from 'node:http'
import {ConfigStore,validateModel} from '../lib/config.js'
import {NinferManager} from '../lib/manager.js'
import {backendFor} from '../lib/backends.js'
const u32=n=>{const b=Buffer.alloc(4);b.writeUInt32LE(n);return b},u64=n=>{const b=Buffer.alloc(8);b.writeBigUInt64LE(BigInt(n));return b},str=s=>Buffer.concat([u64(Buffer.byteLength(s)),Buffer.from(s)])
function gguf(path){const head=Buffer.concat([Buffer.from('GGUF'),u32(3),u64(1),u64(1),str('general.architecture'),u32(8),str('llama'),str('token_embd.weight'),u32(2),u64(4),u64(4),u32(0),u64(0)]),out=Buffer.alloc(Math.ceil(head.length/32)*32+64);head.copy(out);writeFileSync(path,out)}
function fixture(t){const dir=mkdtempSync(join(tmpdir(),'localinfer-rewire-')),store=new ConfigStore({dataDir:join(dir,'state')});const template={id:'fixture-llama',name:'Fixture llama.cpp',engineType:'llamacpp',nodeId:'local',enabled:true,port:19000,sourcePath:'',artifactPath:'',draftPath:'',options:{},env:{},extraArgs:[]};store.update(value=>{value.models=[];value.settings.modelRoots=[dir]});const manager=new NinferManager({store});t.after(async()=>{await manager.close();const target=realpathSync(dir);assert(target.startsWith(resolve(tmpdir())+'/localinfer-rewire-'));rmSync(target,{recursive:true,force:true})});return {dir,store,manager,template}}

test('TensorFold has its own single-host launch and retains the external endpoint route', async t => {
 const { manager, template, dir } = fixture(t)
 const backend = backendFor('tensorfold')
 assert.equal(backend.management, 'local-and-deployment')
 assert.equal(backend.launchSubcommand, 'serve')
 const state = manager.backendStatus().find(item => item.id === 'tensorfold')
 assert.equal(state.installed, false)
 assert.equal(state.endpointSupported, true)
 assert.throws(() => manager.createModel({engineType:'tensorfold', modelPath:join(dir, 'nonexistent')}), {code:'MODEL_NOT_READY'})
 const model = {...template, engineType:'tensorfold', connectMode:'managed', artifactPath:join(dir, 'local-mlx'), options:{context:8192}, draftPath:''}
 const runtime = {path:process.execPath, status:'ready', env:{}, extraArgs:[], flags:['context']}
 const command = manager.command(model, {preview:true, runtime})
 assert.deepEqual(command.args.slice(0, 4), ['serve', model.artifactPath, '--name', model.id])
 assert.ok(command.args.includes('--no-update-check'))
 assert.equal(command.args[command.args.indexOf('--drafter') + 1], 'none')
 assert.equal(command.env.TENSORFOLD_NO_LIVE, '1')
 assert.equal(command.args.includes('--model-id'), false)
 assert.throws(() => validateModel({...model, nodeId:'remote'}), /单机 TensorFold/)
})

test('TensorFold verifies the real endpoint id and disconnect does not own the service',async t=>{
 const f=fixture(t),server=createServer((request,response)=>{response.setHeader('content-type','application/json');response.end(JSON.stringify({data:[{id:'current-native-model'}]}))})
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)))
 const baseUrl='http://127.0.0.1:'+server.address().port
 const result=await f.manager.importEndpoint({engineType:'tensorfold',name:'Current native',baseUrl,remoteModelId:'current-native-model',contextWindow:32768})
 await f.manager.start(result.id)
 const row=f.manager.loadedCatalog()[0];assert.equal(row.engineType,'tensorfold');assert.equal(row.external,true);assert.equal(row.processOwned,false)
 await f.manager.stop(result.id);assert(server.listening);assert.equal(f.manager.loadedCatalog().length,0)
})

test('missing local profiles archive reversibly and scans do not silently resurrect them',async t=>{
 const f=fixture(t),path=join(f.dir,'returned.gguf')
 const model={...f.template,id:'missing-fixture',sourcePath:path,artifactPath:path,modelPath:path,enginePath:'',engineRuntimeId:'',options:{},enabled:false}
 f.store.update(value=>value.models.push(model))
 f.manager.archiveModel(model.id,{reason:'missing-local-artifact',evidence:'checked local path'})
 assert.equal(f.store.value.models.length,0);assert.equal(f.store.value.archivedModels.length,1)
 assert.equal(f.store.value.archivedModels[0].id,model.id);assert.equal(f.store.value.archivedModels[0].artifactPath,path)
 assert.throws(()=>f.manager.restoreArchivedModel(model.id),{code:'MODEL_NOT_READY'})
 gguf(path);const scan=await f.manager.scan();assert.deepEqual(scan.added,[])
 f.manager.restoreArchivedModel(model.id);assert.equal(f.store.value.models[0].id,model.id);assert.equal(f.store.value.archivedModels.length,0)
 assert(f.manager.artifact(f.manager.model(model.id)).available)
})

test('permanently deleting one archive checks its timestamp and releases its configuration only', async t => {
  const { dir, manager, store, template } = fixture(t)
  const weight = join(dir, 'archived-weight.gguf')
  gguf(weight)
  const archivedAt = '2026-12-11T00:00:00Z'
  const active = { ...template, id: 'active-profile', artifactPath: weight }
  const archive = { ...template, id: 'old-profile', port: 19001, artifactPath: weight, archivedAt, archiveReason: 'retired' }
  const other = { ...archive, id: 'other-archive', port: 19002 }
  store.update(value => {
    value.models = [active]
    value.archivedModels = [archive, other]
    value.settings.pinnedModelIds = [active.id, archive.id, other.id]
  })

  await assert.rejects(manager.deleteArchivedModel(active.id, archivedAt), { code: 'UNKNOWN_ARCHIVED_MODEL' })
  await assert.rejects(manager.deleteArchivedModel(archive.id, '2026-12-10T00:00:00Z'), { code: 'ARCHIVED_MODEL_CHANGED' })
  const result = await manager.deleteArchivedModel(archive.id, archivedAt)
  assert.equal(result.deleted, true)
  await assert.rejects(manager.deleteArchivedModel(archive.id, archivedAt), { code: 'UNKNOWN_ARCHIVED_MODEL' })

  const reopened = new ConfigStore({ dataDir: store.dataDir })
  assert.deepEqual(reopened.value.models.map(model => model.id), [active.id])
  assert.deepEqual(reopened.value.archivedModels.map(model => model.id), [other.id])
  assert.deepEqual(reopened.value.settings.pinnedModelIds, [active.id, other.id])
  assert.equal(realpathSync(weight), weight)
})

test('batch archive deletion validates every record before saving the complete selection', async t => {
  const { dir, manager, store, template } = fixture(t)
  const weight = join(dir, 'shared-weight.gguf')
  gguf(weight)
  const archivedAt = '2026-12-11T00:00:00Z'
  const archives = ['archive-a', 'archive-b', 'archive-c'].map((id, index) => ({
    ...template, id, port: 19001 + index, artifactPath: weight, archivedAt, archiveReason: 'retired',
  }))
  store.update(value => {
    value.archivedModels = archives
    value.settings.pinnedModelIds = archives.map(model => model.id)
  })
  const revision = store.value.revision
  const [a, b] = archives.map(({ id, archivedAt }) => ({ id, archivedAt }))
  assert.throws(() => manager.deleteArchivedModels([a, a]), /不重复/)
  await assert.rejects(manager.deleteArchivedModels([a, { ...b, archivedAt: '2026-12-10T00:00:00Z' }]), { code: 'ARCHIVED_MODEL_CHANGED' })
  await assert.rejects(manager.deleteArchivedModels([a, { ...b, id: 'missing' }]), { code: 'UNKNOWN_ARCHIVED_MODEL' })
  assert.equal(store.value.revision, revision)
  assert.deepEqual(store.value.archivedModels.map(model => model.id), ['archive-a', 'archive-b', 'archive-c'])

  const result = await manager.deleteArchivedModels([a, b])
  assert.deepEqual(result.deletedIds, ['archive-a', 'archive-b'])
  assert.equal(result.revision, revision + 1)
  const reopened = new ConfigStore({ dataDir: store.dataDir })
  assert.deepEqual(reopened.value.archivedModels.map(model => model.id), ['archive-c'])
  assert.deepEqual(reopened.value.settings.pinnedModelIds, ['archive-c'])
  assert.equal(realpathSync(weight), weight)
})

test('active models and complete files cannot be retired merely as stale labels',async t=>{
 const f=fixture(t),path=join(f.dir,'complete.gguf');gguf(path)
 const model={...f.template,id:'live-fixture',sourcePath:path,artifactPath:path,options:{},enginePath:'',engineRuntimeId:''}
 f.store.update(value=>value.models.push(model));assert.throws(()=>f.manager.archiveModel(model.id),/仍可用/)
 f.manager.entry(model.id).status='running';assert.throws(()=>f.manager.archiveModel(model.id),{code:'MODEL_BUSY'})
 f.manager.entry(model.id).status='stopped'
 assert.throws(()=>validateModel({...model,engineType:'tensorfold',connectMode:'managed',deploymentId:'fixed-deployment'}),/部署/)
})
