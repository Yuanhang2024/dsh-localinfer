import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { InferenceGateway, makePublishedInferenceHandler } from '../lib/gateway.js'
import { ContextLaneReservations, measureLanePrompt, reserveRequestContext, validateModelLaneContexts } from '../lib/context-lanes.js'
import { createServer } from 'node:http'

const model = { id: 'lanes', engineType: 'tensorfold', connectMode: 'endpoint', contextWindow: 2048, laneContexts: [128, 1024] }
const target = { model, baseURL: 'http://engine.example', apiKey: 'engine-key', remoteModelId: 'actual-upstream' }
const chatPath = '/v1/chat/completions'
const tokenResponse = count => Response.json({ count })
const chat = () => ({ model: 'actual-upstream', messages: [{ role: 'user', content: 'Hello' }], max_tokens: 32768 })

test('a named deployment caps each reply without dividing a shared 2M KV pool or capping the prompt', async () => {
  const pool = new ContextLaneReservations()
  const fetch = () => assert.fail('dynamic sharing must not reserve artificial 128K context lanes')
  const big = { ...model, deploymentId:'lanes', presetMaxOutputTokens:131072, contextWindow:1048576,
    options:{parallel:3,'pool-tokens':2097152,context:1048576,'default-max-tokens':131072}, laneContexts:[] }
  const lease={...target,model:big}
  for (const [path, input, expected] of [
    [chatPath, {}, {max_tokens:131072}],
    [chatPath, {max_tokens:500000}, {max_tokens:131072}],
    [chatPath, {max_completion_tokens:900000,max_tokens:null}, {max_completion_tokens:131072}],
    [chatPath, {max_completion_tokens:null,max_tokens:512}, {max_tokens:512}],
    ['/v1/responses', {max_output_tokens:600000}, {max_output_tokens:131072}],
    ['/v1/responses', {}, {max_output_tokens:131072}],
    ['/v1/messages', {max_tokens:17}, {max_tokens:17}],
    ['/v1/completions', {max_completion_tokens:300000}, {max_tokens:131072}],
    ['/v1/completions', {echo:true,max_tokens:0}, {echo:true,max_tokens:0}],
    ['/v1/embeddings', {}, {}],
  ]) {
    assert.equal(await reserveRequestContext(pool, fetch, lease, input, path),null)
    assert.deepEqual(input,expected)
  }
  for (const args of [{max_tokens:4,max_completion_tokens:500000},{max_tokens:-1},{max_tokens:0},{max_tokens:'8'}, {max_output_tokens:700000},{n_predict:800000}]) {
    await assert.rejects(reserveRequestContext(pool,fetch,lease,args,chatPath),{code:'INVALID_REQUEST',status:400})
  }
  const short={max_tokens:500000}
  const reservation=await reserveRequestContext(pool, async()=>tokenResponse(64),lease,short,chatPath,undefined,[4096])
  assert.equal(reservation.outputTokens,4032);reservation.release()
  const ordinary={max_tokens:500000}
  assert.equal(await reserveRequestContext(pool,fetch,{...lease,model:{...big,presetMaxOutputTokens:undefined}},ordinary,chatPath),null)
  assert.equal(ordinary.max_tokens,500000)
})

test('native, streamed and published preset calls cannot raise the output cap with a client override', async t => {
  const live={ ...model, deploymentId:'lanes',presetMaxOutputTokens:131072, laneContexts:[], reasoningEfforts:[{id:'high'}] }
  const upstream=[]
  const manager={
    store:{token:'local'},config:{models:[live],settings:{routerPort:0}},catalog:()=>[live],loadedCatalog:()=>[live],
    publicationBinding:()=> 'bound',log(){},lease:async()=>({...target,model:live,engineDefaultMaxTokens:131072,release(){}}),
    reserveLaneContext(lease,body,path,signal){return reserveRequestContext(null,this.fetch,lease,body,path,signal)},
    async fetch(_,options){upstream.push(JSON.parse(options.body));return Response.json({ok:true})},
  }
  const gateway=new InferenceGateway(manager);await gateway.listen();t.after(()=>gateway.close())
  const server=createServer(makePublishedInferenceHandler(manager,{apiKey:'pub',modelIds:['lanes'],bindings:new Map([['lanes','bound']])}))
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>{server.closeAllConnections();server.close()})
  for (const [url,key] of [[gateway.baseURL+'/chat/completions','local'],[`http://127.0.0.1:${server.address().port}${chatPath}`,'pub']]) {
    const r=await fetch(url,{method:'POST',headers:{authorization:'Bearer '+key,'content-type':'application/json'},body:JSON.stringify({...chat(),max_tokens:999999,model:'lanes',reasoning_effort:'high',stream:true})})
    assert.equal(r.status,200);assert.equal(r.headers.get('x-localinfer-output-limit'),'131072');await r.text()
  }
  assert.deepEqual(upstream.map(row=>row.max_tokens),[131072,131072])
})

test('a concrete client output default is capped by each occupied lane and the engine tokenizer uses its own key and alias', async () => {
  const lanes = new ContextLaneReservations()
  const fetch = async (url, request) => {
    assert.equal(url, target.baseURL + '/tokenize')
    assert.equal(request.headers.authorization, 'Bearer engine-key')
    assert.equal(request.redirect, 'error')
    assert.equal(JSON.parse(request.body).model, 'actual-upstream')
    return tokenResponse(24)
  }
  const firstBody = chat(), secondBody = chat()
  const first = await reserveRequestContext(lanes, fetch, target, firstBody, chatPath, undefined)
  const second = await reserveRequestContext(lanes, fetch, target, secondBody, chatPath, undefined)
  assert.equal(first.lanes[0].context, 1024)
  assert.equal(firstBody.max_tokens, 1000)
  assert.equal(second.lanes[0].context, 128)
  assert.equal(secondBody.max_tokens, 104)
  await assert.rejects(reserveRequestContext(lanes, fetch, target, chat(), chatPath, undefined), { code: 'CONTEXT_LANES_BUSY', status: 429 })
  first.release()
  first.release()
  const third = await reserveRequestContext(lanes, fetch, target, chat(), chatPath, undefined)
  assert.equal(third.lanes[0].context, 1024)
  third.release()
  second.release()
})

test('an omitted deployed output limit uses the recipe budget within the reserved lane', async () => {
  const lease = { ...target, model: { ...model, deploymentId: 'lanes', options: { 'default-max-tokens': 131072 } } }
  const pool = new ContextLaneReservations()
  const tokenize = async () => tokenResponse(24)
  for (const [lane, requested, expected] of [[262144, undefined, 131072], [65536, undefined, 65512], [262144, 64, 64]]) {
    const body = { ...chat(), max_tokens: requested }
    const reservation = await reserveRequestContext(pool, tokenize, lease, body, chatPath, undefined, [lane])
    assert.equal(body.max_tokens, expected)
    reservation.release()
  }
})

test('context sizing rejects shared-pool overcommit and routes known protocol counters appropriately', async () => {
  const split = { ...model, deploymentId: 'lanes', options: { context: 2048, parallel: 2, 'pool-tokens': 1024 } }
  assert.match(validateModelLaneContexts(split), /共享 KV 池/)
  assert.equal(validateModelLaneContexts({ ...split, laneContexts: [128, 896] }), null)
  const ninfer = { ...target, model: { ...model, engineType: 'ninfer' } }
  const count = await measureLanePrompt(async (url, request) => {
    assert.ok(url.endsWith('/tokenize'))
    assert.equal(JSON.parse(request.body).content, 'I am not empty')
    return Response.json({ tokens: [100, 101, 102] })
  }, ninfer, '/v1/completions', { model: 'actual-upstream', prompt: 'I am not empty' })
  assert.deepEqual(count, { tokens: 3, method: 'engine-tokenizer' })
  const lanes = new ContextLaneReservations()
  await assert.rejects(reserveRequestContext(lanes, async () => tokenResponse(2048), target, chat(), chatPath), { code: 'LANE_CONTEXT_LIMIT' })
  await assert.rejects(reserveRequestContext(lanes, async () => assert.fail(), target, { ...chat(), n_predict: 9000 }, chatPath), { code: 'INVALID_REQUEST' })
  await assert.rejects(reserveRequestContext(lanes, async () => assert.fail(), target, { model: 'actual-upstream', input: 'Test', background: true }, '/v1/responses'), { code: 'INVALID_REQUEST' })
})

test('native and published streams hold the same per-model lanes until their requests finish', async t => {
  const gates = []
  const pool = new ContextLaneReservations()
  const contextModel = { ...model, laneContexts: [128, 256] }
  const manager = {
    store: { token: 'private-key' }, config: { models: [contextModel], settings: { routerPort: 0 } },
    loadedCatalog: () => [contextModel], catalog: () => [contextModel], publicationBinding: () => 'binding',
    log() {},
    lease: async () => ({ ...target, model: contextModel, release() {} }),
    reserveLaneContext(lease, body, path, signal) { return reserveRequestContext(pool, this.fetch, lease, body, path, signal) },
    fetch: async (url, request) => {
      if (url.endsWith('/tokenize')) return tokenResponse(24)
      const max = JSON.parse(request.body).max_tokens
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from(`data: ${max}\n\n`))
          gates.push(() => controller.close())
        },
      }), { headers: { 'content-type': 'text/event-stream' } })
    },
  }
  const privateGateway = new InferenceGateway(manager)
  await privateGateway.listen()
  t.after(() => privateGateway.close())
  const publicGateway = createServer(makePublishedInferenceHandler(manager, { apiKey: 'public-key', modelIds: ['lanes'], bindings: new Map([['lanes', 'binding']]) }))
  await new Promise(resolve => publicGateway.listen(0, '127.0.0.1', resolve))
  t.after(() => { publicGateway.closeAllConnections(); publicGateway.close() })
  const publicURL = `http://127.0.0.1:${publicGateway.address().port}/v1/chat/completions`
  const request = (url, key) => fetch(url, {
    method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ ...chat(), model: 'lanes', stream: true }),
  })
  const privateResponse = await request(privateGateway.baseURL + '/chat/completions', 'private-key')
  const publicResponse = await request(publicURL, 'public-key')
  assert.equal(privateResponse.headers.get('x-localinfer-context-lanes'), '2')
  assert.equal(publicResponse.headers.get('x-localinfer-context-lanes'), '1')
  const busy = await request(publicURL, 'public-key')
  assert.equal(busy.status, 429)
  assert.equal((await busy.json()).error.code, 'CONTEXT_LANES_BUSY')
  gates.shift()()
  assert.match(await privateResponse.text(), /232/)
  const third = await request(publicURL, 'public-key')
  assert.equal(third.headers.get('x-localinfer-context-lanes'), '2')
  for (const release of gates) release()
  assert.match(await publicResponse.text(), /104/)
  assert.match(await third.text(), /232/)
})
