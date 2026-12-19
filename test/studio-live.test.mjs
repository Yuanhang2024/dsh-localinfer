import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { setImmediate as next, setTimeout as delay } from 'node:timers/promises'
import { compactCatalog, logDelta, StudioEvents, installLiveChannels, studioActivities } from '../lib/studio-live.js'
import { OperationQueue } from '../lib/operation-queue.js'
import { submitStudioOperation } from '../lib/studio-operations.js'
import { ProbeWorker } from '../lib/probe-worker.js'

test('probe executor rejects lifecycle and unrelated commands without running them, and stops on dispose',async t=>{
  const probes = new ProbeWorker(); t.after(()=>probes.close())
  await assert.rejects(probes.query('invalid-test-executable',[]),{code:'PROBE_UNAVAILABLE'})
  await assert.rejects(probes.query('/fixture/python3',['-B','deployment_control.py','stop','fixture']),{code:'PROBE_UNAVAILABLE'})
  await assert.rejects(probes.query('/fixture/bash',['/fixture/launch_localinfer.sh','--start']),{code:'PROBE_UNAVAILABLE'})
  const cancellation = new AbortController();cancellation.abort()
  await assert.rejects(probes.query('invalid-test-executable',[],{signal:cancellation.signal}),{name:'AbortError'})
  await probes.close();await assert.rejects(probes.local(),{code:'PROBE_UNAVAILABLE'})
})

test('compaction shares equal schema payloads, but keeps filtered runtime variants and leaves the legacy view untouched', () => {
  const fields = [{key:'threads',min:1}, {key:'parallel',min:1}]
  const value = {models:[{id:'a',schema:fields},{id:'b',schema:structuredClone(fields)},{id:'c',schema:fields.slice(1)},{id:'d'}]}
  const compact=compactCatalog(value)
  assert.deepEqual(compact.models.map(row=>row.schemaIndex),[0,0,1,undefined])
  assert.deepEqual(compact.sharedModelSchemas,[fields,fields.slice(1)])
  assert.equal(value.models[1].schema.length,2)
  assert(!compact.models.some(model=>'schema' in model))
})

test('task bar deduplicates nested engine jobs and publishes only whitelisted facts', () => {
  const queue = (...rows) => ({jobs:new Map(rows.map(row=>[row.id,row]))})
  const engineSetup = queue({id:'install',status:'running',sourceBuildJobId:'child',entries:['private']},
    {id:'reg',status:'succeeded',registration:{status:'pending'},runtimeImport:{path:'private'}},{id:'ready',status:'succeeded'})
  const sourceBuilds = queue({id:'child',status:'running'},{id:'build',status:'failed',plan:{path:'private'},error:'private'})
  const modelDownloads = queue({id:'file',status:'verifying',repo:'owner/name',url:'private',bytesDone:6,bytesTotal:7},
    {id:'unsafe',status:'paused',repo:'https://private.invalid/key'},{id:'done',status:'completed'})
  const tasks = studioActivities({sourceBuilds,engineSetup,modelDownloads})
  assert.deepEqual(tasks.map(row=>row.id),['install','reg','build','file','unsafe'])
  assert.equal(tasks[1].status,'registering'); assert.equal(tasks[3].bytesTotal,7)
  assert(!JSON.stringify(tasks).includes('private'))
  assert.equal(studioActivities({sourceBuilds,engineSetup}).length,3)
})

test('ring cursors tolerate equal lines, truncation, reconnection, and an independently replacing remote tail', () => {
  const row={logs:['line','line'],logCursor:700}
  const first=logDelta(row,undefined,['remote'])
  assert.equal(first.reset,true); assert.equal(first.logs.length,2)
  const same=logDelta(row,first.cursor,['remote'],first.remoteCursor)
  assert.equal(same.reset,false);assert.deepEqual(same.logs,[]);assert.equal(same.remoteLogs,undefined)
  row.logCursor++
  const delta=logDelta(row,first.cursor,['new'],first.remoteCursor)
  assert.deepEqual(delta.logs,['line']);assert.deepEqual(delta.remoteLogs,['new'])
  row.logCursor+=3
  assert.equal(logDelta(row,delta.cursor).reset,true)
  assert.equal(logDelta({...row},logDelta(row).cursor).reset,true)
  assert.equal(logDelta(row,'invalid').reset,true)
})

test('event channel coalesces invalidations, never transmits the payload, removes all hooks at shutdown',async t=>{
  const events=new StudioEvents(),manager=new EventEmitter(),cluster=new EventEmitter()
  const close=installLiveChannels({manager,cluster,events,sourceBuilds:new EventEmitter(),engineSetup:new EventEmitter()})
  t.after(close)
  const written=[]
  const response=Object.assign(new EventEmitter(),{writeHead(status,headers){assert.equal(status,200);assert.match(headers['content-type'],/event-stream/);assert.match(headers['cache-control'],/no-transform/)},write(chunk){written.push(chunk);return true},end(){this.writableEnded=true}})
  events.subscribe(response)
  for(let n=0;n<30;n++){manager.emit('model-log','secret');manager.emit('change','private')}
  cluster.emit('change','private');manager.emit('deployment-snapshot')
  await delay(145)
  assert.equal(written.length,2); assert.doesNotMatch(written.join(''),/private|secret/)
  assert.match(written[1],/logs.*runtime.*nodes.*deployments/)
  close();assert.equal(response.writableEnded,true);assert.equal(events.clients.size,0);assert.equal(manager.listenerCount('model-log'),0)
})

test('operator dispatch validates exact arguments and hands guarded starts to the manager only after acknowledgement',async t=>{
  const calls=[]
  const manager={config:{models:[{id:'first'}], nodes:[],revision:1},runtime:new Map(),start(...args){calls.push(args);return {ok:true,status:'running'}}}
  const queue=new OperationQueue({manager});t.after(()=>queue.close())
  const svc={manager,queue,ready:Promise.resolve()}
  const input={requestId:randomUUID(),scope:'model',id:'first',operation:'start',params:{}}
  const job=submitStudioOperation(svc,input)
  assert.equal(job.status,'queued');assert.equal(calls.length,0)
  assert.equal(submitStudioOperation(svc,input).jobId,job.jobId)
  for (const params of [{env:{KEY:'a'}},{allowStopIds:['other']},{name:'stale'},{action:'stop'}]) {
    assert.throws(()=>submitStudioOperation(svc,{...input,params}))
  }
  await next();assert.equal(calls.length,1);assert.deepEqual(calls[0][2],{expectedConfig:manager.config,allowStopIds:[]})
  assert.equal(queue.list()[0].status,'succeeded')
  const again=submitStudioOperation(svc,{...input,requestId:randomUUID()});queue.cancel(again.jobId);await next()
  assert.equal(calls.length,1);assert.equal(queue.list()[0].status,'cancelled')
  const stale=submitStudioOperation(svc,{...input,expectedRevision:0,requestId:randomUUID()});await next()
  assert.equal(calls.length,1);assert.equal(queue.list().find(j=>j.jobId===stale.jobId).error.code,'MODEL_CONFIG_CHANGED')
  const current=submitStudioOperation(svc,{...input,expectedRevision:1,requestId:randomUUID()});await next()
  assert.equal(calls.length,2);assert.equal(queue.list().find(j=>j.jobId===current.jobId).status,'succeeded')
})

test('an unavailable gateway does not prevent an explicit stop and cancellation waits for the preflight boundary',async t=>{
  const stopped=[]
  const manager={config:{models:[{id:'model'}],revision:1},runtime:new Map(),stop:id=>{stopped.push(id);return {status:'stopped'}},
    startAuto:async(id,{signal},{onCommit})=>{await next();signal.throwIfAborted();onCommit();throw new Error('unexpected dispatch')}}
  const queue=new OperationQueue({manager});t.after(()=>queue.close())
  const ready=Promise.reject(new Error('gateway unavailable'));ready.catch(()=>{})
  submitStudioOperation({manager,queue,ready},{scope:'model',id:'model',operation:'stop',requestId:randomUUID()})
  await next();assert.deepEqual(stopped,['model']);assert.equal(queue.list()[0].status,'succeeded')
  const job=submitStudioOperation({manager,queue,ready:Promise.resolve()},{scope:'model',id:'model',operation:'start-auto',requestId:randomUUID()})
  await next();assert.equal(queue.list()[0].cancellable,true);queue.cancel(job.jobId);await next()
  assert.equal(queue.list()[0].status,'cancelled')
})

test('probe failure never produces a healthy completion, nor exposes SSH errors', async t=>{
  const manager={config:{models:[],nodes:[{id:'remote'}],revision:1}}
  const queue=new OperationQueue({manager});t.after(()=>queue.close())
  const cluster={probe:async()=>({ok:false,error:'passwords and private host details'})}
  submitStudioOperation({manager,cluster,queue},{requestId:randomUUID(),scope:'node',id:'remote',operation:'probe'})
  await next();const [job]=queue.list();assert.equal(job.status,'failed');assert.equal(job.error.code,'NODE_PROBE_FAILED')
  assert.doesNotMatch(JSON.stringify(job),/private host/)
})
