import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,chmodSync,realpathSync,rmSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createServer} from 'node:net'
import {ConfigStore, DEFAULT_OPTIONS, defaults} from '../lib/config.js'
import {NinferManager} from '../lib/manager.js'
import {InferenceGateway} from '../lib/gateway.js'

const engine=fileURLToPath(new URL('./fixtures/engine.mjs',import.meta.url));chmodSync(engine,0o755)
async function port(){return await new Promise((done,fail)=>{const s=createServer();s.on('error',fail);s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>done(p))})})}
function artifact(path){const directory={components:{text:{config:{hidden_size:256,num_hidden_layers:1,num_attention_heads:1,num_key_value_heads:1,head_dim:256,max_position_embeddings:262144,layer_types:['full_attention']}},dflash2:{config:{num_hidden_layers:1,hidden_size:256}}},objects:[{id:'weight',offset:0,bytes:1,kind:'tensor',format:'bf16',shape:[1]}],bindings:{},uses:[],files:[{path:null,payload_bytes:1}],metadata:{name:'fixture'}};const text=Buffer.from(JSON.stringify(directory)),offset=Math.ceil((32+text.length)/4096)*4096,out=Buffer.alloc(offset+1);Buffer.from([78,73,78,70,69,82,0,3]).copy(out);out.writeBigUInt64LE(BigInt(text.length),8);text.copy(out,32);writeFileSync(path,out)}
async function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'dsh-ninfer-test-')),store=new ConfigStore({dataDir:dir})
 const modelPath=join(dir,'fixture.ninfer');artifact(modelPath)
 const [a,b,g]=await Promise.all([port(),port(),port()])
 const template = {engineType:'ninfer', draftPath:'', options:{...DEFAULT_OPTIONS}, env:{}, extraArgs:[]}
 store.update(value=>{value.settings.enginePath=engine;value.settings.startupTimeoutMs=5000;value.settings.routerPort=g;value.settings.multiModel=true;value.models=[{...template,id:'fixture-a',name:'Fixture A',artifactPath:modelPath,sourcePath:modelPath,port:a},{...template,id:'fixture-b',name:'Fixture B',artifactPath:modelPath,sourcePath:modelPath,port:b}]})
 const manager=new NinferManager({store}),gateway=new InferenceGateway(manager)
 return {dir,store,manager,gateway,async close(){await gateway.close();await manager.close();const target=realpathSync(dir);assert(target.startsWith(resolve(tmpdir())+'/dsh-ninfer-test-'));rmSync(target,{recursive:true,force:true})}}
}

test('first run enrolls no local artifacts and an explicit profile can disable speculation',async()=>{
 const config=defaults()
 assert.deepEqual(config.models,[])
 assert.deepEqual(config.runtimes,[])
 assert.deepEqual(config.settings.modelRoots,[])
 for (const key of ['enginePath','llamaEnginePath','rpcEnginePath','pythonPath','conversionScript']) assert.equal(config.settings[key],'')
 const f=await fixture();try{
  const options={...f.manager.model('fixture-a').options};delete options.spec;delete options['draft-tokens'];delete options['ngram-draft-tokens']
  f.manager.configure('fixture-a',{options})
  assert.equal(new ConfigStore({dataDir:f.dir}).value.models[0].options.spec,undefined)
 }finally{await f.close()}
})

test('configuration replacement removes omitted CLI options and persists custom reasoning labels',async()=>{
 const f=await fixture();try{
  f.manager.configure('fixture-a',{options:{spec:'dflash2','draft-tokens':1},reasoningEfforts:[{id:'none',name:'关闭'},{id:'medium',name:'标准'}],defaultReasoningEffort:'medium'})
  const m=f.manager.model('fixture-a');assert.equal(m.options['draft-tokens'],1);assert.equal(m.options['max-context'],undefined);assert.equal(m.options['default-reasoning-effort'],'medium');assert.equal(m.reasoningEfforts[1].name,'标准')
  const reloaded=new ConfigStore({dataDir:f.dir});assert.deepEqual(reloaded.value.models[0].options,m.options)
  f.manager.configure('fixture-a',{defaultReasoningEffort:''})
  assert.equal(Object.hasOwn(f.manager.model('fixture-a').options,'default-reasoning-effort'),false)
  assert.throws(()=>f.manager.configure('fixture-a',{options:{'draft-tokens':99}}),/范围/)
  assert.throws(()=>f.manager.configure('fixture-a',{options:{'bad;command':true}}),/参数名/)
 }finally{await f.close()}
})

test('real managed subprocesses coexist and cannot unload during an active request',async()=>{
 const f=await fixture();try{
  await f.manager.ensureRunning('fixture-a');await f.manager.ensureRunning('fixture-b')
  assert.equal(f.manager.entry('fixture-a').status,'running');assert.equal(f.manager.entry('fixture-b').status,'running')
  const lease=await f.manager.lease('fixture-a')
  await assert.rejects(f.manager.stop('fixture-a'),/正在生成/)
  lease.release();await f.manager.stop('fixture-a');assert.equal(f.manager.entry('fixture-b').status,'running')
  const response=await f.manager.test('fixture-b','17 + 25');assert.equal(response.text,'42');assert.equal(response.metrics.tokensPerSecond,40)
 }finally{await f.close()}
})

test('single-model mode swaps idle instances and rejects busy replacement',async()=>{
 const f=await fixture();try{
  await f.manager.updateSettings({multiModel:false})
  await f.manager.ensureRunning('fixture-a');const lease=await f.manager.lease('fixture-a')
  await assert.rejects(f.manager.start('fixture-b'),/正在生成|加载/)
  lease.release();await f.manager.ensureRunning('fixture-b')
  assert.equal(f.manager.entry('fixture-a').status,'stopped');assert.equal(f.manager.entry('fixture-b').status,'running')
 }finally{await f.close()}
})

test('private IPv6 gateway requires bearer auth and streams from the selected engine',async()=>{
 const f=await fixture();try{
  await f.gateway.listen()
  const bad=await fetch(f.gateway.baseURL+'/models');assert.equal(bad.status,401)
  const list=await fetch(f.gateway.baseURL+'/models',{headers:{authorization:'Bearer '+f.store.token}});assert.equal((await list.json()).data.length,2)
  const response=await fetch(f.gateway.baseURL+'/chat/completions',{method:'POST',headers:{authorization:'Bearer '+f.store.token,'content-type':'application/json','x-dsh-ninfer-effort':'none'},body:JSON.stringify({model:'fixture-a',messages:[{role:'user',content:'17 + 25'}],stream:true})})
  assert.equal(response.status,200);const text=await response.text();assert.match(text,/42/);assert.match(text,/\[DONE\]/)
  assert.equal(f.manager.entry('fixture-a').inflight,0)
  const a = await f.manager.lease('fixture-a'), b = await f.manager.lease('fixture-b')
  try {
    assert.equal(new Set([a.apiKey, b.apiKey, f.store.token]).size, 3)
    const probe = async (url, key) => {
      const response = await fetch(url, {headers:{authorization:'Bearer '+key}})
      await response.text()
      return response.status
    }
    assert.equal(await probe(a.baseURL+'/v1/models', a.apiKey), 200)
    assert.equal(await probe(a.baseURL+'/v1/models', f.store.token), 401)
    assert.equal(await probe(b.baseURL+'/v1/models', a.apiKey), 401)
    assert.equal(await probe(f.gateway.baseURL+'/models', a.apiKey), 401)
    assert.equal(await probe(f.gateway.baseURL+'/models', 'é'.repeat(f.store.token.length)), 401)
    f.manager.log(a.model.id, `fixture diagnostics ${a.apiKey} ${f.store.token}`)
    assert(!f.manager.tail.some(line => line.includes(a.apiKey) || line.includes(f.store.token)))
  } finally { a.release(); b.release() }
 }finally{await f.close()}
})

test('occupied ports fail before spawning and incomplete artifacts stay out of catalog',async()=>{
 const f=await fixture();let listener;try{
  listener=createServer();await new Promise(done=>listener.listen(f.manager.model('fixture-a').port,'127.0.0.1',done))
  await assert.rejects(f.manager.start('fixture-a'),/已被其他服务/);assert.equal(f.manager.entry('fixture-a').child,null)
  const path=join(f.dir,'partial.ninfer');writeFileSync(path,Buffer.from('NINFER'))
  f.manager.configure('fixture-b',{artifactPath:path});assert(!f.manager.catalog().some(m=>m.id==='fixture-b'))
 }finally{if(listener)await new Promise(done=>listener.close(done));await f.close()}
})
