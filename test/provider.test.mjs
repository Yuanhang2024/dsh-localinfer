import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createNativeHarness, installedURL } from './support/host-runtime.mjs'
const { createUserMessage, createAssistantMessage, createToolResultMessage } = await import('@deepseek-ai/dsh-llm')
const { buildModelCatalog: legacyCatalog, modelAvailable } = await import(installedURL('@deepseek-ai/dsh-api-session-controller/lib/types/catalog.js'))

async function buildModelCatalog(ctx, selection) {
  if (typeof legacyCatalog === 'function') return legacyCatalog(ctx, selection)
  // The models Remote now owns the picker catalog. Session submission still uses modelAvailable.
  const { ModelController } = await import('@deepseek-ai/dsh-api-settings-controller')
  ctx.agentDefaultModel = { currentSelection: () => selection }
  return ModelController.prototype.catalog.call({ ctx })
}

function record(id, patch = {}) {
  return { id, name: id, engineType: 'llamacpp', backendName: 'llama.cpp', status: 'running', enabled: true, reasoningMode: 'toggle', reasoningEfforts: [{ id: 'none', name: '关闭' }, { id: 'medium', name: '开启' }], defaultReasoningEffort: 'medium', options: { 'ctx-size': 8192, parallel: 2, 'default-max-tokens': 256 }, artifact: { contextWindow: 8192 }, ...patch }
}
function managerFor(rows) {
  const manager = new EventEmitter()
  Object.assign(manager, { rows, store: { token: 'isolated-fixture-token' }, catalog() { return this.rows }, loadedCatalog() { return this.rows.filter(model => model.status === 'running') } })
  return manager
}
async function harnessFor(t, rows, baseURL = 'http://[::1]:1/v1') {
  const manager = managerFor(rows)
  const harness = await createNativeHarness(manager, { baseURL })
  t.after(() => harness.close())
  return { manager, ...harness }
}
async function collect(llm, provider, messages, patch = {}) {
  const call = await llm.prepareCall({ provider, model: 'bound', maxTokens: 128, reasoningEffort: 'none', ...patch })
  const chunks = []
  for await (const chunk of call.stream({ ...call.config, messages, tools: [{ name: 'read_counter', description: 'Read a counter', parameters: { type: 'object', properties: { value: { type: 'integer' } }, required: ['value'], additionalProperties: false } }] })) chunks.push(chunk)
  return chunks
}
async function sseFixture(t) {
  const requests = []
  const server = createServer(async (request, response) => {
    const chunks = []; for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    requests.push({ url: request.url, headers: request.headers, body })
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (delta, finish_reason = null, usage) => response.write(`data: ${JSON.stringify({ id: 'cpu-fixture', object: 'chat.completion.chunk', model: 'bound', choices: [{ index: 0, delta, finish_reason }], ...(usage ? { usage } : {}) })}\n\n`)
    if (!body.messages.some(message => message.role === 'tool')) {
      send({ role: 'assistant', reasoning_content: 'Inspecting the counter.' })
      send({ tool_calls: [{ index: 0, id: 'call_counter', type: 'function', function: { name: 'read_counter', arguments: '{"value":' } }] })
      send({ tool_calls: [{ index: 0, function: { arguments: '7}' } }] })
      send({}, 'tool_calls', { prompt_tokens: 15, completion_tokens: 7, total_tokens: 22 })
    } else {
      send({ role: 'assistant', content: 'counter=' })
      send({ content: '7' })
      send({}, 'stop', { prompt_tokens: 26, completion_tokens: 4, total_tokens: 30 })
    }
    response.end('data: [DONE]\n\n')
  })
  server.listen({ host: '::1', port: 0, ipv6Only: true }); await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
  return { requests, baseURL: `http://[::1]:${server.address().port}/v1` }
}

test('native registry routes canonical and legacy provider ids without rewriting exact identity', async t => {
  const { llm } = await harnessFor(t, [record('bound')])
  assert.deepEqual(llm.listProviders(), [{ id: 'localinfer', name: 'LocalInfer · 本地模型' }, { id: 'ninfer', name: 'LocalInfer · 旧会话兼容' }])
  for (const provider of ['localinfer', 'ninfer']) {
    const info = await llm.resolveModelInfo(provider, 'bound')
    assert.equal(info.provider, provider); assert.equal(info.context.contextWindow, 4096)
    assert.equal(info.defaultMaxTokens, 256); assert.equal(info.reasoning.defaultEffort, 'medium')
    assert.equal(info.toolUpdate, 'addition-only')
  }
  await assert.rejects(llm.resolveModelInfo('other', 'bound'), { code: 'NO_ADAPTER' })
})

test('actual shared main/child catalog lists loaded canonical models and preserves legacy GUI submission', async t => {
  const { llm, ctx, manager, notifications } = await harnessFor(t, [record('bound'), record('old-stopped', { status: 'stopped' })])
  manager.rows.push(record('new-model', { engineType: 'vllm', backendName: 'vLLM', options: { 'max-model-len': 2048 } }))
  manager.emit('catalog')
  const catalog = await buildModelCatalog(ctx, { provider: 'localinfer', model: 'bound' })
  assert.deepEqual(catalog.default, { provider: 'localinfer', model: 'bound' })
  assert.deepEqual(catalog.failures, [])
  assert.deepEqual(catalog.groups.map(group => [group.id, group.models.map(model => model.id)]), [['localinfer', ['bound', 'new-model']], ['ninfer', ['bound', 'old-stopped']]])
  assert.match(catalog.groups[0].models[1].description, /vLLM.*已加载/)
  // DSH's requireModel() uses this exact function before accepting a GUI prompt.
  assert.equal(await modelAvailable(ctx, { provider: 'ninfer', model: 'old-stopped' }), true)
  assert.equal(await modelAvailable(ctx, { provider: 'localinfer', model: 'old-stopped' }), false)
  assert.equal(await modelAvailable(ctx, { provider: 'ninfer', model: 'new-model' }), false)
  assert.equal((await llm.resolveModelInfo('ninfer', 'new-model')).id, 'new-model')
  const updated = notifications.length
  manager.rows[0].status = 'stopped'; manager.emit('catalog')
  assert.equal(notifications.length, updated + 1)
  assert.deepEqual((await llm.listModels('localinfer')).map(model => model.id), ['new-model'])
})

test('native model resolution uses immutable loaded parameters while configuration is edited', async t => {
  const loaded = record('bound', { options: { 'ctx-size': 16384, parallel: 4, 'default-max-tokens': 91 } })
  const configured = record('bound', { options: { 'ctx-size': 1024, parallel: 1 }, loadedModel: loaded })
  const { llm } = await harnessFor(t, [configured])
  assert.equal((await llm.resolveModelInfo('localinfer', 'bound')).context.contextWindow, 4096)
  assert.equal((await llm.prepareCall({ provider: 'ninfer', model: 'bound' })).config.maxTokens, 91)
})

for (const provider of ['localinfer', 'ninfer']) test(`real native PiAi ${provider} SSE preserves tools, usage, reasoning, and continuation`, async t => {
  const fixture = await sseFixture(t)
  const { llm } = await harnessFor(t, [record('bound', { options: { 'ctx-size': 32768, parallel: 1, 'default-max-tokens': 256 } })], fixture.baseURL)
  const user = createUserMessage({ content: [{ type: 'text', text: 'Read counter seven with the tool, then report it.' }], source: { kind: 'user' } })
  const first = await collect(llm, provider, [user])
  const finish = first.findLast(chunk => chunk.type === 'finish')
  assert.equal(finish.reason.kind, 'tool-calls', JSON.stringify(first))
  assert.ok(finish.replayState)
  const blocks = first.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block)
  const tool = blocks.find(block => block.type === 'tool-call')
  assert.deepEqual({ id: tool.id, name: tool.name, arguments: tool.arguments }, { id: 'call_counter', name: 'read_counter', arguments: '{"value":7}' })
  assert.equal(first.find(chunk => chunk.type === 'usage').usage.outputTokens, 7)
  assert.match(blocks.find(block => block.type === 'reasoning').text, /Inspecting/)
  const assistant = createAssistantMessage({ content: blocks, source: { provider, model: 'bound', replayState: finish.replayState } })
  const toolResult = createToolResultMessage({ callId: tool.id, content: [{ type: 'text', text: '7' }], isError: false })
  const second = await collect(llm, provider, [user, assistant, toolResult])
  assert.equal(second.findLast(chunk => chunk.type === 'finish').reason.kind, 'stop', JSON.stringify(second))
  assert.equal(second.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), 'counter=7')
  const replay = fixture.requests[1].body.messages.find(message => message.role === 'assistant')
  assert.equal(replay.tool_calls[0].id, 'call_counter')
  assert.equal(replay.tool_calls[0].function.arguments, '{"value":7}')
  assert.equal(replay.reasoning_content, 'Inspecting the counter.')
  assert.equal(fixture.requests[1].body.messages.find(message => message.role === 'tool').tool_call_id, 'call_counter')
  assert.equal(fixture.requests[0].body.tools[0].function.name, 'read_counter')
  assert.equal(fixture.requests[0].headers['x-dsh-ninfer-effort'], 'none')
  assert.equal(fixture.requests[0].headers.authorization, 'Bearer isolated-fixture-token')
})

test('native prepared call keeps effort metadata frozen before later profile edits', async t => {
  const fixture = await sseFixture(t)
  const { llm, manager } = await harnessFor(t, [record('bound', { options: { 'ctx-size': 32768, parallel: 1, 'default-max-tokens': 256 } })], fixture.baseURL)
  const call = await llm.prepareCall({ provider: 'localinfer', model: 'bound', reasoningEffort: 'none' })
  manager.rows[0].reasoningEfforts = [{ id: 'medium', name: '开启' }]
  manager.rows[0].options['default-max-tokens'] = 3
  const chunks = []
  for await (const chunk of call.stream({ ...call.config, messages: [createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })] })) chunks.push(chunk)
  assert.equal(chunks.findLast(chunk => chunk.type === 'finish').reason.kind, 'tool-calls', JSON.stringify(chunks))
  assert.equal(fixture.requests[0].body.max_tokens, 256)
  await assert.rejects(llm.prepareCall({ provider: 'localinfer', model: 'bound', reasoningEffort: 'none' }), { code: 'UNSUPPORTED_REASONING_EFFORT' })
})

test('all six backend descriptors retain canonical exact ids and actual context metadata', async t => {
  const specifications = [
    ['ninfer', { 'max-context': 12345 }, 12345, 'Ninfer'],
    ['llamacpp', { 'ctx-size': 16384, parallel: 4 }, 4096, 'llama.cpp'],
    ['radiance', {}, 8192, 'Radiance'],
    ['avalon', {}, 8192, 'Avalon'],
    ['sglang', { 'context-length': 10000 }, 10000, 'SGLang'],
    ['vllm', { 'max-model-len': 12000 }, 12000, 'vLLM'],
  ]
  const rows = specifications.map(([engineType, options, _context, backendName]) => record(engineType, { engineType, backendName, options, reasoningMode: 'none' }))
  const { llm } = await harnessFor(t, rows)
  const advertised = await llm.listModels('localinfer')
  assert.deepEqual(advertised.map(model => model.id), specifications.map(row => row[0]))
  for (const [id, _options, context, name] of specifications) {
    const model = await llm.resolveModelInfo('localinfer', id)
    assert.equal(model.provider, 'localinfer'); assert.equal(model.context.contextWindow, context)
    assert.match(model.description, new RegExp(name.replace('.', '\\.')))
    assert.equal(model.reasoning, undefined)
  }
})

test('native picker discovery checks external endpoint liveness before advertising a model', async t => {
  const { llm, manager } = await harnessFor(t, [record('bound', { external: true })])
  let probes = 0
  manager.refreshEndpoints = async () => { probes++; manager.rows[0].status = 'stopped'; manager.emit('catalog') }
  assert.deepEqual(await llm.listModels('localinfer'), [])
  assert.equal(probes, 1)
})

test('catalog synchronization is detached during native provider disposal', async t => {
  const { manager, llm, close } = await harnessFor(t, [record('bound')])
  close(); assert.equal(manager.listenerCount('catalog'), 0)
  assert.deepEqual(llm.listProviders(), [])
  assert.doesNotThrow(() => manager.emit('catalog'))
})
