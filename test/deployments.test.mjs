import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,realpathSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {DeploymentManager,deploymentFingerprint} from '../lib/deployments.js'
const IMAGE='sha256:'+'1'.repeat(64)
function setup(t,patch={}){
  const root=mkdtempSync(join(tmpdir(),'localinfer-deployments-'))
  t.after(()=>{assert.equal(realpathSync(root),resolve(root));assert.ok(root.startsWith(join(tmpdir(),'localinfer-deployments-')));rmSync(root,{recursive:true,force:true})})
  const cluster=join(root,'cluster'),state=join(cluster,'deployment-state'),weights=join(root,'weights')
  mkdirSync(state,{recursive:true});mkdirSync(weights);mkdirSync(join(cluster,'images'))
  writeFileSync(join(weights,'weight'),Buffer.alloc(20))
  const row={id:'exact-model',name:'Exact model',repo:'org/exact',revision:'a'.repeat(40),engine:'TensorFold TP2',contextWindow:8192,port:18322,files:[{path:'weight',size:20,sha256:'b'.repeat(64)}],downloadRoot:weights,remoteRoot:'/remote/root',bytesTotal:20,filesTotal:1,...patch}
  const plan={version:1,updatedAt:'2026-11-11T00:00:00Z',policy:{family:'IPv6',fallback:false,smallFileIPv4Exception:{maxExclusiveOriginalFileBytes:1e9}},topology:{nodes:[{id:'local',memoryAvailableBytes:1},{id:'remote',memoryAvailableBytes:3}],links:[{measuredGbps:99.3,status:'verified'}]},models:[row]}
  const savePlan=()=>writeFileSync(join(cluster,'deployment-plan.json'),JSON.stringify(plan));savePlan()
  writeFileSync(join(cluster,'ipv6_weights.py'),'# fixed downloader fixture')
  const calls=[],control={blockers:[],downloadComplete:true},nodes=[]
  const execImpl=async(file,args)=>{calls.push({file,args});assert.equal(file,'/usr/bin/python3');assert.ok(args.includes('--dry-run'));assert.equal(args[2],'start');const current=JSON.parse(readFileSync(join(cluster,'deployment-plan.json'))).models.find(m=>m.id===args[3]);return{stdout:JSON.stringify({dryRun:true,modelId:current.id,repo:current.repo,revision:current.revision,ranks:[{argv:['docker','run',IMAGE]}],...control})}}
  const manager=new DeploymentManager({root,execImpl,manager:{hardwareInfo:async()=>({memoryTotalBytes:100,memoryAvailableBytes:70}),cluster:{list:()=>nodes,probe:async()=>{}}}})
  const verify=()=>writeFileSync(join(state,row.id+'.json'),JSON.stringify({id:row.id,status:'downloaded',stage:'verified',sha256Verified:true,filesDone:row.files.length,filesTotal:row.files.length,bytesDone:row.bytesTotal,bytesTotal:row.bytesTotal,completedAt:'2026-11-10T00:00:00Z'}))
  const controller=()=>writeFileSync(join(cluster,'deployment_control.py'),'# fixed controller fixture')
  const runtime=value=>writeFileSync(join(state,row.id+'-runtime.json'),JSON.stringify(value))
  return{root,cluster,state,weights,row,plan,savePlan,manager,calls,control,verify,controller,runtime,nodes}
}

test('effective snapshot preserves transfer policy, capacities, source dates and historical link evidence',async t=>{
  const f=setup(t),s=await f.manager.snapshot(),m=s.models[0]
  assert.equal(s.schemaVersion,2);assert.equal(s.effectivePlan.source,f.manager.planPath)
  assert.equal(s.policy.smallFileIPv4Exception.maxExclusiveOriginalFileBytes,1e9)
  assert.equal(s.topology.nodes[0].memoryAvailableBytes,70);assert.equal(s.topology.nodes[1].memoryAvailableBytes,3)
  assert.equal(s.topology.links[0].measuredGbps,undefined);assert.equal(s.topology.links[0].historicalMeasurement.measuredGbps,99.3)
  assert.equal(m.backendId,'tensorfold');assert.deepEqual(m.actions,['download','resume']);assert.equal(m.acceptance,null);assert.equal(m.live.status,'unknown');assert.ok(!('files'in m))
})

test('stale download PID and boot cannot imply active downloading or enable pause',async t=>{
  const f=setup(t);writeFileSync(join(f.state,f.row.id+'.json'),JSON.stringify({status:'downloading',pid:process.pid,processStartTicks:'stale',bootId:'old-boot'}))
  const m=(await f.manager.snapshot()).models[0];assert.equal(m.status,'paused');assert.equal(m.stage,'interrupted');assert.equal(m.actions.includes('pause'),false)
  await assert.rejects(f.manager.action({action:'pause',id:f.row.id}),/暂不可/)
})

test('historical verified receipt cannot authorize missing or resized local weights',async t=>{
  const f=setup(t);f.verify();f.controller();writeFileSync(join(f.weights,'weight'),Buffer.alloc(19))
  let m=(await f.manager.snapshot()).models[0];assert.equal(m.sha256Verified,false);assert.equal(m.artifacts.receiptMatches,true);assert.equal(m.artifacts.sizeMismatchCount,1);assert.equal(m.actions.includes('start'),false)
  f.row.downloadRoot=join(f.root,'unmounted-volume');f.savePlan();m=(await f.manager.snapshot()).models[0]
  assert.equal(m.artifacts.localPresent,false);assert.equal(m.status,'unavailable');assert.deepEqual(m.actions,[])
})

test('same-count stale receipt with different bytes is not reused',async t=>{
  const f=setup(t);f.controller();writeFileSync(join(f.state,f.row.id+'.json'),JSON.stringify({sha256Verified:true,filesDone:1,bytesDone:999,bytesTotal:999}))
  const m=(await f.manager.snapshot()).models[0];assert.equal(m.artifacts.receiptMatches,false);assert.equal(m.bytesDone,0);assert.equal(m.actions.includes('start'),false)
})

test('start uses a fresh dry-run and only the pinned controller/plan/state arguments',async t=>{
  const f=setup(t);f.verify();f.controller();let invocation;f.manager.launch=async(...args)=>{invocation=args;return{ok:true}}
  assert.deepEqual((await f.manager.snapshot()).models[0].actions,['start'])
  await f.manager.action({action:'start',id:f.row.id})
  assert.equal(invocation[0],f.manager.controlScript)
  assert.deepEqual(invocation[1],['start',f.row.id,'--plan',f.manager.planPath,'--state-dir',f.state,'--provision-if-needed','--register'])
  assert.equal(f.calls.length,2)
})

test('old passed acceptance and dead controller identity are historical, not live health',async t=>{
  const f=setup(t);f.verify();f.controller();f.runtime({status:'running',controllerIdentity:{pid:process.pid,startTicks:'stale',bootId:'previous-boot'},planFingerprint:deploymentFingerprint(f.row),resources:{containers:{local:{imageId:IMAGE}}},acceptance:{status:'passed',checkedAt:'2026-10-01T00:00:00Z'}})
  const m=(await f.manager.snapshot()).models[0];assert.notEqual(m.status,'running');assert.equal(m.acceptance,null);assert.equal(m.history[0].acceptance.historical,true)
  assert.equal(m.actions.includes('stop'),false);assert.equal(m.actions.includes('test'),false)
})

test('fresh exact endpoint plus owned current image permits test; stale endpoint does not',async t=>{
  const f=setup(t);f.verify();f.controller();f.runtime({planFingerprint:deploymentFingerprint(f.row),resources:{containers:{local:{imageId:IMAGE}}}})
  f.nodes.push({id:'deployment-'+f.row.id,health:{status:'healthy',checkedAt:new Date().toISOString()},models:[{id:f.row.id}],baseURL:'http://[::1]:18322'})
  let m=(await f.manager.snapshot()).models[0];assert.equal(m.status,'running');assert.deepEqual(m.actions,['stop','test']);assert.equal(m.acceptance,null)
  f.nodes[0].health.checkedAt='2026-10-01T00:00:00Z';assert.equal((await f.manager.model(f.row)).live.endpointHealthy,false)
})

test('GLM1104 selected image never inherits legacy0.6 inference acceptance',async t=>{
  const f=setup(t,{id:'glm53-flash'});f.verify();f.controller();const source=join(f.cluster,'images/glm1104-installed.json')
  writeFileSync(source,JSON.stringify({enabled:true,engineVersion:'1.1.9',image:{id:IMAGE,tag:'glm:1104'},installedAt:'2026-11-06T00:00:00Z',verification:{bothNodesImageVerified:true,wholeModelInferencePassed:false}}))
  f.plan.modelUpgradeTargets={[f.row.id]:{runtimeInstallRecord:source,imageId:IMAGE,file:join(f.cluster,'glm-upgrade.json')}};f.savePlan()
  f.runtime({acceptanceHistory:[{acceptance:{status:'passed',checkedAt:'2026-10-30T00:00:00Z'}}],resources:{containers:{local:{imageId:'legacy-0.6'}}}})
  const m=(await f.manager.snapshot()).models[0];assert.equal(m.runtime.version,'1.1.9');assert.equal(m.runtime.selected,true);assert.equal(m.runtime.wholeModelInferencePassed,false);assert.equal(m.acceptance,null);assert.ok(m.history.some(h=>h.acceptance?.status==='passed'))
})

test('superseded GGUF resolves current exact checkpoint without launching old plan',async t=>{
  const f=setup(t,{id:'deepseek41-flash-1017',repo:'old/GGUF',format:'gguf'});f.verify();f.controller()
  const current={...f.row,repo:'Mia-AiLab/DeepSeek-V4.1-Flash-1017-EXL3-EAQ-v1-2.9-bpw',revision:'c'.repeat(40),engine:'TensorFold native1.0.2',format:'EXL3'},downloadPlan=join(f.cluster,'current-plan.json')
  writeFileSync(downloadPlan,JSON.stringify({models:[current]}));f.plan.modelUpgradeTargets={[f.row.id]:{currentCheckpointRepo:current.repo,currentCheckpointRevision:current.revision,downloadPlan}};f.plan.retiredModels=[{id:f.row.id,repo:f.row.repo,revision:f.row.revision,weightsDeletedAt:'2026-11-10T00:00:00Z'}];f.savePlan()
  const m=(await f.manager.snapshot()).models[0];assert.equal(m.repo,current.repo);assert.equal(m.format,'EXL3');assert.equal(m.actions.includes('start'),false);assert.equal(m.actions.includes('download'),false);assert.ok(m.history.some(h=>h.kind==='retired-checkpoint'))
})

test('DeepSeek benchmark alone cannot enable legacy start; qualified bridge changes the executable',async t=>{
  const f=setup(t,{id:'deepseek41-flash-1017',repo:'Mia-AiLab/DeepSeek-V4.1-Flash-1017-EXL3-EAQ-v1-2.9-bpw',lifecycleBackend:'mia-dsv41-preparation-required'});f.verify();f.controller()
  const result=join(f.cluster,'accepted.json');writeFileSync(result,JSON.stringify({qualityGatePassed:true,checkedAt:'2026-11-11T00:00:00Z',context:32768,parallelLimit:4}));f.plan.modelUpgradeTargets={[f.row.id]:{benchmarkResult:result}};f.savePlan();f.control.blockers=['MIA_PREPARATION_REQUIRED']
  let m=(await f.manager.snapshot()).models[0];assert.equal(m.benchmark.status,'passed');assert.equal(m.authority.kind,'benchmark-candidate');assert.deepEqual(m.actions,[])
  const bridge=join(f.cluster,'mia_serving_control.py');writeFileSync(bridge,'# bridge fixture');f.control.blockers=[];f.control.productionBindingReady=true
  m=await f.manager.model(f.row,f.plan,{force:true});assert.equal(m.runtime.bindingStatus,'bound');assert.deepEqual(m.actions,['start'])
  f.row.downloadRoot=join(f.root,'unmounted-raw-source');f.savePlan();f.control.servingArtifacts={localPresent:true,complete:true,missingCount:0,sizeMismatchCount:0,checkedAt:new Date().toISOString(),root:'/prepared/nvme',rawSourceRequiredForServing:false}
  m=await f.manager.model(f.row,f.plan,{force:true});assert.equal(m.rawSourceArtifacts.complete,false);assert.equal(m.servingArtifacts.complete,true);assert.equal(m.artifacts.complete,true);assert.deepEqual(m.actions,['start'])
  let args;f.manager.launch=async(...v)=>{args=v;return{ok:true}};await f.manager.action({action:'start',id:f.row.id});assert.equal(args[0],bridge);assert.deepEqual(args[1],['start',f.row.id,'--plan',f.manager.planPath,'--state-dir',f.state,'--register']);assert.equal(args[1].includes('--provision-if-needed'),false)
})

test('crashed bridge resources require explicit cleanup instead of stalePID start or success',async t=>{
  const f=setup(t,{id:'deepseek41-flash-1017',repo:'Mia-AiLab/DeepSeek-V4.1-Flash-1017-EXL3-EAQ-v1-2.9-bpw'});f.verify();f.controller()
  const bridge=join(f.cluster,'mia_serving_control.py');writeFileSync(bridge,'# bridge fixture');f.control.productionBindingReady=true
  f.runtime({status:'running',runRoot:'/private/old',controllerScript:bridge,controllerIdentity:{pid:process.pid,startTicks:'stale',bootId:'old'},resources:{containers:{}}})
  const m=(await f.manager.snapshot()).models[0];assert.equal(m.status,'orphaned');assert.equal(m.stage,'cleanup_required');assert.deepEqual(m.actions,['stop'])
})

test('paired card starts the saved config and offers stop when only one rank is up', async t => {
  const f = setup(t, { id: 'qwen38-flash-next', modelCapabilities: {} }); f.verify(); f.controller()
  let state = 'stopped'
  const editor = f.manager.launchEditor, calls = []
  editor.pairStatus = async () => ({ status: state, ranks: [{ rank: 0, status: 'stopped' }, { rank: 1, status: state === 'partial' ? 'running' : 'stopped' }] })
  editor.startSaved = async row => { calls.push(['saved', row.id]); return { status: 'starting' } }
  editor.stop = async row => { calls.push(['stop', row.id]); return { status: 'stopping' } }
  assert.deepEqual((await f.manager.model(f.row)).actions, ['start'])
  assert.equal((await f.manager.action({ id: f.row.id, action: 'start' })).status, 'starting')
  state = 'partial'
  assert.deepEqual((await f.manager.model(f.row)).actions, ['stop'])
  await assert.rejects(f.manager.action({ id: f.row.id, action: 'start' }), /请先停止/)
  assert.equal((await f.manager.action({ id: f.row.id, action: 'stop' })).status, 'stopping')
  state = 'unknown'
  await assert.rejects(f.manager.action({ id: f.row.id, action: 'stop' }), /尚未核验/)
  assert.deepEqual(calls, [['saved', f.row.id], ['stop', f.row.id]])
})

test('HTTP actions cannot choose executable, source URL, or path traversal',async t=>{
  const f=setup(t)
  for(const body of [{action:'shell',id:f.row.id},{action:'download',id:'../bad'},{action:'download',id:f.row.id,url:'https://bad/'},{action:'start',id:f.row.id,executable:'/bin/sh'}])await assert.rejects(f.manager.action(body))
  let args;f.manager.launch=async(...v)=>{args=v;return{ok:true}};await f.manager.action({action:'resume',id:f.row.id});assert.equal(args[0],f.manager.downloadScript);assert.deepEqual(args[1],[f.row.id,'--workers','8'])
})
