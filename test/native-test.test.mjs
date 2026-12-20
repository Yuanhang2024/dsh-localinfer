import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import './support/host-runtime.mjs'
const { runNativeTest, runNativeSubagentTest } = await import('../lib/native-test.js')

function fixture({ chunks, model = { id: 'bound', reasoningMode: 'toggle' } } = {}) {
  const calls = [], logs = [], state = {}
  const manager = { model(id) { assert.equal(id, 'bound'); return model }, catalog: () => [model], entry: () => state, log: (id, message) => logs.push({ id, message }) }
  const llm = { async prepareCall(config, signal) {
    calls.push({ config, signal })
    return { config: { ...config }, async *stream(options) {
      calls[0].streamOptions = options
      for (const chunk of chunks ?? [{ type: 'text-delta', text: 'ok' }, { type: 'finish', reason: { kind: 'stop' } }]) yield chunk
    } }
  } }
  return { manager, llm, calls, logs, state }
}

test('native test dispatches canonical provider through prepared native stream and records observed usage', async () => {
  const tool = { type: 'tool-call', id: 'call_1', name: 'echo', arguments: '{"x":1}' }
  const f = fixture({ chunks: [{ type: 'reasoning-delta', text: 'reason' }, { type: 'text-delta', text: 'answer' }, { type: 'block-end', block: tool }, { type: 'usage', usage: { inputTokens: 12, outputTokens: 4 } }, { type: 'finish', reason: { kind: 'tool-calls' } }] })
  const signal = new AbortController().signal
  const result = await runNativeTest(f.llm, f.manager, { id: 'bound', prompt: 'test', maxTokens: 64 }, signal)
  assert.equal(f.calls[0].config.provider, 'localinfer'); assert.equal(f.calls[0].config.model, 'bound')
  assert.equal(f.calls[0].streamOptions.signal, signal)
  assert.equal(f.calls[0].streamOptions.messages[0].role, 'user')
  assert.equal(result.provider, 'localinfer'); assert.equal(result.text, 'answer'); assert.equal(result.reasoning, 'reason')
  assert.deepEqual(result.toolCalls, [tool])
  assert.equal(result.metrics.provider, 'localinfer'); assert.equal(result.metrics.model, 'bound')
  assert.equal(result.metrics.promptTokens, 12); assert.equal(result.metrics.completionTokens, 4)
  assert.equal(result.metrics.tokensPerSecond, null)
  assert.ok(result.metrics.firstTokenMs >= 0); assert.ok(result.metrics.wallTokensPerSecond > 0)
  assert.equal(f.state.metrics, result.metrics)
})

test('the response credits only a stable host-side run, never a request-supplied ID or a concurrent replacement', async () => {
  for (const native of [false,true]) for (const changed of ['no','config','run']) {
    const {manager,llm} = fixture()
    manager.config = {}
    let run='original'
    manager.trialRun = () => run
    const rotate = () => {
      if (changed === 'config') manager.config = {}
      if (changed === 'run') run='replacement'
    }
    manager.test = async () => {rotate();return {ok:true,text:'ok'}}
    const prepare = llm.prepareCall
    llm.prepareCall = async (...args) => {rotate();return prepare(...args)}
    const result=await runNativeTest(native ? llm : null,manager,{id:'bound',prompt:'test',trialRun:'forged'})
    assert.equal(result.text,'ok')
    assert.equal(result.trialRun,changed==='no'?'original':undefined)
  }
})

test('native test uses actual loaded reasoning capability instead of an edited draft', async () => {
  const f = fixture({ model: { id: 'bound', status: 'running', reasoningMode: 'toggle', loadedModel: { id: 'bound', reasoningMode: 'none' } } })
  await runNativeTest(f.llm, f.manager, { id: 'bound', prompt: 'test', reasoningEffort: 'medium' })
  assert.equal(f.calls[0].config.reasoningEffort, undefined)
})

test('native errors and aborted finishes do not report successful metrics', async () => {
  for (const kind of ['error', 'aborted']) {
    const f = fixture({ chunks: [{ type: 'text-delta', text: 'partial' }, { type: 'finish', reason: { kind, failure: { message: 'fixture stopped', code: 'FIXTURE_ERROR', status: 499 } } }] })
    await assert.rejects(runNativeTest(f.llm, f.manager, { id: 'bound', prompt: 'test' }), { code: 'FIXTURE_ERROR', status: 499 })
    assert.equal(f.state.metrics, undefined); assert.equal(f.logs.length, 0)
  }
  const f = fixture({ chunks: [{ type: 'text-delta', text: 'truncated' }] })
  await assert.rejects(runNativeTest(f.llm, f.manager, { id: 'bound', prompt: 'test' }), { code: 'STREAM_CLOSED' })
})

test('native test rejects invalid controls before provider dispatch and leaves absent usage unknown', async () => {
  const f = fixture()
  for (const patch of [{ prompt: ' ' }, { prompt: 'x'.repeat(1000001) }, { maxTokens: 0 }, { maxTokens: 32769 }, { maxTokens: 1.5 }]) {
    await assert.rejects(runNativeTest(f.llm, f.manager, { id: 'bound', prompt: 'test', ...patch }))
  }
  assert.equal(f.calls.length, 0)
  const result = await runNativeTest(f.llm, f.manager, { id: 'bound', prompt: 'test' })
  assert.equal(result.metrics.promptTokens, null); assert.equal(result.metrics.completionTokens, null)
  assert.equal(result.metrics.wallTokensPerSecond, null)
})

function childFixture({loaded=true,allowed=true,stopReason='completed',route='localinfer',abort,cleanupError=false}={}){
  const events=new EventEmitter(),created=[],activations=[],disposed=[],masks=[],state={}
  const tools={restrict:mask=>masks.push(mask),guard(){}}
  const parent={id:null,ctx:{tools},session:{header:{},requestHeader:()=>undefined}}
  const child={ctx:{tools},session:{header:{},requestHeader:()=>({config:{provider:route,model:'bound',maxTokens:32}}),snapshotEvents:()=>[{type:'subagent/descriptor',data:{agentProvider:'localinfer',agentModel:'bound'}}]}}
  const services={
    llm:{listProviders:()=>[{id:'localinfer',name:'LocalInfer'}],resolveCallConfig:async config=>config},
    subagentModelSelection:{current:()=>({enabled:true,allowedModels:allowed?[{provider:'localinfer',model:'bound'}]:[]})},
    agents:{async create(options){created.push(options);parent.id=options.sessionId;parent.session.header.id=options.sessionId;options.setup(parent.ctx,parent);return{agent:parent,async dispose(){disposed.push('parent');if(cleanupError)throw new Error('cleanup fixture')}}},get:()=>child},
    subagents:{async startActivation(spec){
      assert.equal(spec.parent,parent);assert.equal(Object.hasOwn(spec,'request'),false)
      activations.push(spec);child.session.header.parentSession=spec.parent.id
      events.emit('agent/created',{agent:child});abort?.()
      return{childId:'actual-fixture-child',result:Promise.resolve({output:[{type:'text',text:'LOCAL_OK'}],stopReason}),async dispose(){disposed.push('child')}}
    }},
  }
  const ctx={get:name=>services[name],on(name,handler){events.on(name,handler);return()=>events.off(name,handler)}}
  const manager={store:{root:'/isolated/test'},loadedCatalog:()=>loaded?[{id:'bound',name:'Bound',engineType:'llamacpp',status:'running',reasoningMode:'none'}]:[],entry:()=>state,log(){}}
  return{ctx,manager,created,activations,disposed,masks,events}
}

test('bounded native child helper uses an idle local parent and real activation contract then disposes both',async()=>{
  const f=childFixture(),result=await runNativeSubagentTest(f.ctx,f.manager,{id:'bound',prompt:'Reply LOCAL_OK'})
  assert.equal(result.parentGenerated,false);assert.equal(result.text,'LOCAL_OK')
  assert.match(result.parentSessionId,/^session-localinfer-test-/)
  assert.equal(result.request.provider,'localinfer');assert.equal(result.childSessionId,'actual-fixture-child')
  assert.equal(f.created[0].agentOptions.provider,'localinfer')
  assert.equal(f.activations[0].provider,'spawn');assert.equal(f.activations[0].delivery,'caller')
  assert.equal(f.activations[0].maxDepth,1);assert.equal(f.activations[0].agentOptions.maxTokens,32)
  assert.equal(f.activations[0].cwd,'/isolated/test');assert.deepEqual(f.activations[0].prompt,[{type:'text',text:'Reply LOCAL_OK'}])
  assert.equal(f.activations[0].agentOptions.reasoningEffort,undefined)
  assert.deepEqual(f.disposed,['child','parent']);assert.equal(f.events.listenerCount('agent/created'),0)
  assert.deepEqual(f.masks,[{allow:[]},{allow:[]}])
})

test('bounded child uses the loaded direct reply setting only for the probe',async()=>{
  const f=childFixture()
  const model={id:'bound',engineType:'tensorfold',status:'running',reasoningMode:'engine',reasoningEfforts:[{id:'none'},{id:'high'}],defaultReasoningEffort:'high'}
  f.manager.loadedCatalog=()=>[model]
  await runNativeSubagentTest(f.ctx,f.manager,{id:'bound',prompt:'Reply LOCAL_OK',maxTokens:128})
  assert.equal(f.activations[0].agentOptions.reasoningEffort,'none')
  assert.equal(f.activations[0].agentOptions.model,'bound')
  assert.equal(model.defaultReasoningEffort,'high')
})

test('bounded child helper rejects unloaded or unallowed models and invalid budgets before creating a parent',async()=>{
  for(const options of [{loaded:false},{allowed:false}]){
    const f=childFixture(options)
    await assert.rejects(runNativeSubagentTest(f.ctx,f.manager,{id:'bound',prompt:'test'}))
    assert.equal(f.created.length,0)
  }
  const f=childFixture()
  for(const maxTokens of [31,129,32.5])await assert.rejects(runNativeSubagentTest(f.ctx,f.manager,{id:'bound',prompt:'test',maxTokens}))
  assert.equal(f.created.length,0)
})

test('bounded child helper preserves route and completion checks while cleaning failed runs',async()=>{
  for(const options of [{route:'paid-parent'},{stopReason:'error'}]){
    const f=childFixture(options)
    await assert.rejects(runNativeSubagentTest(f.ctx,f.manager,{id:'bound',prompt:'test'}))
    assert.deepEqual(f.disposed,['child','parent'])
  }
  const controller=new AbortController(),f=childFixture({abort:()=>controller.abort(new Error('fixture aborted'))})
  await assert.rejects(runNativeSubagentTest(f.ctx,f.manager,{id:'bound',prompt:'test'},controller.signal),/fixture aborted/)
  assert.deepEqual(f.disposed,['child','parent'])
  const cleanup=childFixture({cleanupError:true})
  await assert.rejects(runNativeSubagentTest(cleanup.ctx,cleanup.manager,{id:'bound',prompt:'test'}),{code:'NATIVE_CHILD_CLEANUP_FAILED'})
})
