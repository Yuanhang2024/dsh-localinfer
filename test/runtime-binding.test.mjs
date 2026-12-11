import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,chmodSync,rmSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {createServer} from 'node:net'
import {ConfigStore} from '../lib/config.js'
import {NinferManager} from '../lib/manager.js'

const u32=n=>{const b=Buffer.alloc(4);b.writeUInt32LE(n);return b}
const u64=n=>{const b=Buffer.alloc(8);b.writeBigUInt64LE(BigInt(n));return b}
const str=s=>Buffer.concat([u64(Buffer.byteLength(s)),Buffer.from(s)])
function gguf(path){
 const head=Buffer.concat([Buffer.from('GGUF'),u32(3),u64(1),u64(2),str('general.architecture'),u32(8),str('llama'),str('llama.context_length'),u32(4),u32(8192),str('token_embd.weight'),u32(2),u64(4),u64(4),u32(0),u64(0)])
 const offset=Math.ceil(head.length/32)*32,out=Buffer.alloc(offset+64);head.copy(out);writeFileSync(path,out)
}
async function port(){return await new Promise(resolve=>{const s=createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p))})})}
const fixture=`#!/usr/bin/env node
import{createServer}from'node:http';
if(process.argv.includes('--version')){console.log('llama.cpp version: 1 test');process.exit(0)}
if(process.argv.includes('--help')){console.log('llama.cpp server usage\\n--model FNAME  model path\\n--alias STRING\\n--host HOST\\n--port N\\n--api-key KEY\\n--threads N\\n--ctx-size N\\n--batch-size N\\n--flash-attn on|off|auto\\n--spec-type none,ngram-simple,draft-mtp\\n--no-webui');process.exit(0)}
const options={};for(let i=2;i<process.argv.length;i++){const a=process.argv[i];if(a.startsWith('--'))options[a.slice(2)]=process.argv[i+1]&&!process.argv[i+1].startsWith('--')?process.argv[++i]:true}
const server=createServer(async(req,res)=>{if(options['api-key']&&req.headers.authorization!=='Bearer '+options['api-key']){res.writeHead(401);res.end('{}');return}res.setHeader('content-type','application/json');if(req.url==='/v1/models'){res.end(JSON.stringify({data:[{id:options.alias}]}));return}let body='';for await(const c of req)body+=c;res.end(JSON.stringify({choices:[{message:{content:process.env.RUNTIME_MARKER},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:1}}))});server.listen(Number(options.port),options.host);process.on('SIGTERM',()=>server.close(()=>process.exit(0)));
`

test('custom runtime binding drives actual process and changes only after reload',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'dsh-runtime-binding-'))
 const store=new ConfigStore({dataDir:join(dir,'state')})
 const modelPath=join(dir,'model.gguf');gguf(modelPath)
 const binaries=[join(dir,'one.mjs'),join(dir,'two.mjs')]
 for(const path of binaries){writeFileSync(path,fixture);chmodSync(path,0o755)}
 const m={id:'test-runtime-binding',name:'Runtime binding',engineType:'llamacpp',port:await port(),sourcePath:modelPath,artifactPath:modelPath,draftPath:'',enginePath:'',engineRuntimeId:'',options:{threads:2},env:{},extraArgs:[]}
 store.update(value=>{value.models=[m];value.settings.startupTimeoutMs=5000})
 const manager=new NinferManager({store})
 try{
  const one=(await manager.runtimes.import({id:'one',name:'One',path:binaries[0],env:{RUNTIME_MARKER:'one'}})).runtime
  const two=(await manager.runtimes.import({id:'two',name:'Two',path:binaries[1],env:{RUNTIME_MARKER:'two'}})).runtime
  manager.configure(m.id,{engineRuntimeId:one.id,enginePath:''})
  await manager.ensureRunning(m.id)
  const oldPid=manager.entry(m.id).child.pid
  assert.equal((await manager.test(m.id,'which runtime',16)).text,'one')
  const result=manager.configure(m.id,{engineRuntimeId:two.id,enginePath:''})
  assert.equal(result.restartRequired,true);assert.equal(manager.entry(m.id).child.pid,oldPid)
  assert.equal(manager.entry(m.id).loadedModel.resolvedEnginePath,binaries[0])
  assert.equal((await manager.test(m.id,'which runtime',16)).text,'one')
  assert.throws(()=>manager.runtimes.remove(two.id),/引用/)
  await manager.stop(m.id);await manager.ensureRunning(m.id)
  assert.equal((await manager.test(m.id,'which runtime',16)).text,'two')
  assert.equal(manager.entry(m.id).loadedModel.resolvedEnginePath,binaries[1])
  assert.notEqual(manager.entry(m.id).child.pid,oldPid)
 }finally{await manager.close();const target=realpathSync(dir);assert(target.startsWith(resolve(tmpdir())+'/dsh-runtime-binding-'));rmSync(target,{recursive:true,force:true})}
})
