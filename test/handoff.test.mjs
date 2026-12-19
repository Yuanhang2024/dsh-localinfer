import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { createHandoff } from '../lib/handoff.js'

const deployment = { modelPath:resolve('weights','demo.gguf'), engineType:'llamacpp', options:{'ctx-size':8192} }
const tuning = { id:'demo', options:{temp:0.25} }
function desk(t) {
  const manager = {config:{models:[{id:'demo',engineType:'llamacpp',options:{parallel:2}}], revision:7}}
  let now = 100, changes=0
  const inbox = createHandoff(manager, () => ++changes, () => now)
  t.after(() => inbox.close())
  for (const kind of ['deploy','maintain']) inbox.service.attach(kind)
  return { ...inbox,manager,tick:ms=>{ now+=ms }, changes:()=>changes }
}
const decision = ({id,revision}, action='take') => ({id,revision,action})

test('skill calls create bounded, non-echoing proposals; only the operator can take an exact item once', t=>{
  const {manager,service,snapshot,decide,changes}=desk(t)
  const before=structuredClone(manager.config)
  assert(!service.decide && !service.snapshot)
  assert.equal(service.maintain({id:'demo'}).saved.options.parallel,2)
  assert.deepEqual(service.maintain({id:'demo',options:{parallel:2}}),{id:'demo',status:'unchanged'})
  assert.equal(snapshot().items.length,0)
  assert.equal(changes(),2)
  const receipt=service.deploy(deployment)
  assert.equal(receipt.status,'pending-user-review')
  assert(!JSON.stringify(receipt).includes('demo'))
  assert.deepEqual(service.deploy(deployment),receipt)
  assert.equal(changes(),3)
  const item=snapshot().items[0]
  item.draft.options['ctx-size']=128
  assert.equal(snapshot().items[0].draft.options['ctx-size'],8192)
  const body=decision(item)
  for (const extra of [{action:'start'},{revision:6},{options:{}},{id:receipt.reference}]) {
    assert.throws(()=>decide({...body,...extra}),{code:'HANDOFF_EXPIRED'})
  }
  assert.deepEqual(decide(body),{...body,ok:true})
  assert.throws(()=>decide(body),{code:'HANDOFF_EXPIRED'})
  assert.deepEqual(snapshot().items,[])
  assert.deepEqual(manager.config,before)
})

test('a moved runtime cannot remain ready in tool output or be accepted by an old review',t=>{
  const {service,manager,snapshot,decide}=desk(t)
  manager.config.runtimes=[{id:'engine',backendId:'llamacpp',status:'ready'}]
  const runtime={...manager.config.runtimes[0],path:'/private',validationError:{message:'sensitive'}}
  manager.runtimes={list:()=>[runtime]}
  const draft={...deployment,engineRuntimeId:'engine'}
  service.deploy(draft)
  const item=snapshot().items[0]
  runtime.status='unavailable'
  assert.deepEqual(service.deploy({}).runtimes,[{id:'engine',backendId:'llamacpp',status:'unavailable'}])
  assert.throws(()=>service.deploy(draft),/select a ready runtime/)
  assert.throws(()=>decide(decision(item)),/select a ready runtime/)
  manager.runtimes.list=()=>{throw new Error('do not disclose private path')}
  assert.throws(()=>service.deploy({}),{message:'LocalInfer: runtime metadata unavailable.'})
  assert.equal(decide(decision(item,'dismiss')).ok,true)
})

test('component withdrawal cancels only its own proposals; close invalidates old closures',t=>{
  const {manager,service,snapshot,decide,close}=desk(t)
  service.maintain(tuning); service.deploy(deployment)
  const [first,second]=snapshot().items
  service.withdraw('deploy')
  assert.deepEqual(snapshot(),{deploy:false,maintain:true,items:[first]})
  assert.throws(()=>decide(decision(second)),{code:'HANDOFF_EXPIRED'})
  assert.throws(()=>service.deploy({}),{code:'HANDOFF_EXPIRED'})
  assert.equal(decide(decision(first,'dismiss')).ok,true)
  assert.deepEqual(manager.config.models[0].options,{parallel:2})
  close()
  assert.throws(()=>service.maintain({}),{code:'HANDOFF_EXPIRED'})
  assert.throws(()=>service.attach('maintain'),{code:'HANDOFF_EXPIRED'})
})

test('no stale, cancelled or invalidated proposal survives; no eviction or timer extension at capacity',t=>{
  const {manager,service,snapshot,decide,tick}=desk(t)
  assert.throws(()=>service.maintain(tuning,AbortSignal.abort()),{name:'AbortError'})
  assert.deepEqual(snapshot().items,[])
  service.maintain(tuning)
  const [original]=snapshot().items
  manager.config.revision++
  assert.throws(()=>decide(decision(original)),{status:409})
  for(let i=0;i<8;i++)service.deploy({...deployment,name:`draft${i}`})
  const [oldest]=snapshot().items
  assert.throws(()=>service.deploy(deployment),/pending/)
  tick(899999)
  assert.equal(service.deploy({...deployment,name:'draft0'}).expiresAt,oldest.expiresAt)
  tick(1)
  assert.throws(()=>decide(decision(oldest)),{status:409})
  assert.deepEqual(snapshot().items,[])
  service.maintain(tuning)
  const [row]=snapshot().items
  manager.runtime=new Map([['demo',{status:'running',loadedModel:{id:'demo',nodeId:'peer',engineType:'llamacpp'}}]])
  assert.throws(()=>decide(decision(row)),{code:'INVALID_HANDOFF'})
})
