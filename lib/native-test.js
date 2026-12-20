import { hostService, loadNativeTestSupport } from './host-compat.js'
import { randomUUID } from 'node:crypto'
import { ConfigError } from './config.js'
import { RuntimeError } from './manager.js'
import { LOCALINFER_PROVIDER, effectiveModel, nativeModelDiscovery } from './discovery.js'

/** Exercise the same registered DSH provider and streaming protocol used by conversations. */
export async function runNativeTest(llm,manager,body,signal){
  const configured=manager.model(body.id), config=manager.config
  const trialRun=manager.trialRun?.(configured)
  const result=await runChatTest(llm,manager,body,signal,configured)
  // A second window can replace the loaded preset between either catalog
  // update and this request. Still show the reply, but don't attribute it.
  return trialRun && config===manager.config && manager.trialRun(configured)===trialRun ? {...result,trialRun} : result
}

async function runChatTest(llm,manager,{id,prompt,maxTokens=256,reasoningEffort},signal,configured){
  const model=effectiveModel(manager.catalog?.().find(model=>model.id===id)??configured)
  if(typeof prompt!=='string'||!prompt.trim()||prompt.length>1000000)throw new ConfigError('请输入有效测试提示词')
  if(!Number.isInteger(maxTokens)||maxTokens<1||maxTokens>32768)throw new ConfigError('测试输出上限应为 1–32768')
  const support = await loadNativeTestSupport()
  const effort = reasoningEffort ?? (model.deploymentId ? model.defaultReasoningEffort || undefined : 'none')
  if (!support || typeof llm?.prepareCall !== 'function') return manager.test(id, prompt, maxTokens, signal, effort)
  const controls = { provider: LOCALINFER_PROVIDER, model: id, maxTokens, temperature: 0,
    ...(model.reasoningMode !== 'none' && effort ? { reasoningEffort: effort } : {}) }
  const prepared=await llm.prepareCall(controls,signal)
  const messages=[support.createUserMessage({content:[{type:'text',text:prompt}],source:{kind:'user'}})]
  const start=performance.now();let text='',reasoning='',usage=null,finish=null,firstTokenMs=null
  const toolCalls=[]
  for await(const chunk of prepared.stream({...prepared.config,messages,signal})){
    if(firstTokenMs===null&&['text-delta','reasoning-delta','tool-call-delta'].includes(chunk.type))firstTokenMs=performance.now()-start
    if(chunk.type==='text-delta')text+=chunk.text
    else if(chunk.type==='reasoning-delta')reasoning+=chunk.text
    else if(chunk.type==='usage')usage=chunk.usage
    else if(chunk.type==='block-end'&&chunk.block?.type==='tool-call')toolCalls.push(chunk.block)
    else if(chunk.type==='finish')finish=chunk.reason
  }
  if(finish?.kind==='error'||finish?.kind==='aborted')throw new RuntimeError(finish.failure?.message??'DSH 本地供应商请求失败',finish.failure?.code??'INFERENCE_ERROR',finish.failure?.status??503)
  if(!finish)throw new RuntimeError('模型流未正常结束','STREAM_CLOSED')
  const elapsedMs=performance.now()-start
  const metrics={elapsedMs,firstTokenMs,promptTokens:usage?.inputTokens??null,completionTokens:usage?.outputTokens??null,tokensPerSecond:null,wallTokensPerSecond:usage?.outputTokens?usage.outputTokens/(elapsedMs/1000):null,finishReason:finish.kind,route:'dsh-native-provider',provider:LOCALINFER_PROVIDER,model:id}
  manager.entry(id).metrics=metrics
  manager.log(id,`DSH 供应商试运行完成：${metrics.completionTokens??'?'} 输出 token，${Math.round(elapsedMs)} ms。`)
  return {ok:true,text,reasoning,toolCalls,usage,metrics,provider:LOCALINFER_PROVIDER}
}

/** A real native child run; the fresh idle parent never receives a prompt or a result. */
export async function runNativeSubagentTest(ctx,manager,{id,prompt,maxTokens=32},signal){
  if(typeof prompt!=='string'||!prompt.trim()||prompt.length>4000)throw new ConfigError('子代理试运行提示词应为 1–4000 字符')
  if(!Number.isInteger(maxTokens)||maxTokens<32||maxTokens>128)throw new ConfigError('子代理试运行输出上限应为 32–128')
  signal?.throwIfAborted()
  await manager.refreshEndpoints?.()
  const discovery=nativeModelDiscovery(ctx,manager),model=discovery.models.find(model=>model.id===id)
  if(!model)throw new RuntimeError('请先加载该模型再试运行子代理','MODEL_NOT_LOADED',409)
  if(!discovery.provider.registered||model.allowedForNewSubagents!==true)throw new RuntimeError('该精确模型尚未获准用于新的原生子代理','SUBAGENT_MODEL_NOT_ALLOWED',409)
  const agents=hostService(ctx,'agents',['create']),subagents=hostService(ctx,'subagents',['startActivation']),llm=hostService(ctx,'llm',['resolveCallConfig'])
  if(!agents||!subagents||!llm)throw new RuntimeError('DSH 原生 Agent / Subagent 服务不可用','NATIVE_SUBAGENTS_UNAVAILABLE',503)
  // This small transport probe has a 32–128 token budget. Use a direct reply
  // when supported, without changing the user's ordinary reasoning setting.
  const controls=await llm.resolveCallConfig({provider:LOCALINFER_PROVIDER,model:id,maxTokens,temperature:0,
    ...(model.reasoningEfforts.some(effort=>effort.id==='none')?{reasoningEffort:'none'}:{})},signal)
  const deadline=AbortSignal.timeout(60000),runSignal=signal?AbortSignal.any([signal,deadline]):deadline
  const parentId='session-localinfer-test-'+randomUUID(),cwd=manager.store?.root||process.cwd()
  const started=performance.now();let parentHandle,activation,child,offCreated,abortListener,completed=false
  const cleanupErrors=[]
  try{
    // This listener affects only the newly minted test lineage. No test child
    // can use tools, spawn descendants, or modify files while proving transport.
    offCreated=ctx.on('agent/created',({agent})=>{
      if(agent.session.header.parentSession!==parentId)return
      child=agent
      agent.ctx.tools.restrict({allow:[]})
      agent.ctx.tools.guard(()=> 'Tools are disabled for the bounded LocalInfer native subagent test')
    })
    parentHandle=await agents.create({sessionId:parentId,agentOptions:controls,meta:{cwd},signal:runSignal,setup(parentCtx){parentCtx.tools.restrict({allow:[]});parentCtx.tools.guard(()=> 'The LocalInfer test parent remains idle')}})
    const parent=parentHandle.agent
    ctx.get('sessionTitle')?.rename(parent.session,'LocalInfer · 本地子代理试运行')
    // SubagentActivationSpec takes the task fields directly. A nested request
    // leaves the registry without the live parent it must verify before spawn.
    activation=await subagents.startActivation({
      provider:'spawn',label:'LocalInfer bounded native test',parent,cwd,
      prompt:[{type:'text',text:prompt}],agentOptions:controls,maxDepth:1,
      signal:runSignal,delivery:'caller',
    })
    runSignal.throwIfAborted()
    const aborted=new Promise((_,reject)=>{abortListener=()=>reject(runSignal.reason??new Error('Native subagent test aborted'));runSignal.addEventListener('abort',abortListener,{once:true});if(runSignal.aborted)abortListener()})
    const result=await Promise.race([activation.result,aborted])
    child??=agents.get(activation.childId)
    const request=child?.session.requestHeader?.()?.config
    const descriptor=child?.session.snapshotEvents?.().find(event=>event.type==='subagent/descriptor')?.data
    if(parent.session.requestHeader?.())throw new RuntimeError('测试父会话意外发出了模型请求','NATIVE_PARENT_NOT_IDLE',503)
    if(!request||request.provider!==LOCALINFER_PROVIDER||request.model!==id)throw new RuntimeError('无法确认子代理实际使用了指定模型','NATIVE_CHILD_ROUTE_UNVERIFIED',503)
    if(result.stopReason!=='completed'||!Array.isArray(result.output)||!result.output.length)throw new RuntimeError('原生子代理未完整返回输出：'+result.stopReason,'NATIVE_CHILD_INCOMPLETE',503)
    const text=result.output.filter(block=>block.type==='text').map(block=>block.text).join('')
    const elapsedMs=performance.now()-started
    const metrics={route:'dsh-native-subagent',provider:LOCALINFER_PROVIDER,model:id,elapsedMs,maxTokens,parentSessionId:parentId,childSessionId:activation.childId,parentGenerated:false,stopReason:result.stopReason}
    if(manager.entry)manager.entry(id).metrics=metrics
    manager.log?.(id,`DSH 原生子代理试运行完成：${activation.childId}，${Math.round(elapsedMs)} ms。`)
    completed=true
    return {ok:true,provider:LOCALINFER_PROVIDER,model:id,parentSessionId:parentId,childSessionId:activation.childId,parentGenerated:false,request,descriptor,output:result.output,text,stopReason:result.stopReason,metrics}
  }finally{
    if(abortListener)runSignal.removeEventListener('abort',abortListener)
    offCreated?.()
    for(const resource of [activation,parentHandle]){try{await resource?.dispose()}catch(error){cleanupErrors.push(error.message??String(error))}}
    if(cleanupErrors.length){manager.log?.(id,'原生子代理测试清理失败：'+cleanupErrors.join('; '));if(completed)throw new RuntimeError('原生子代理测试清理失败：'+cleanupErrors.join('; '),'NATIVE_CHILD_CLEANUP_FAILED',503)}
  }
}
