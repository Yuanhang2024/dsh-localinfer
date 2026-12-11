import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createNativeHarness } from './support/host-runtime.mjs'
const { nativeModelDiscovery, registerModelDiscovery, syncLoadedSubagentModels } = await import('../lib/discovery.js')
const nativeSubagentTool = await import('@deepseek-ai/dsh-tool-subagent')
const { default: NativeHmr } = await import('@deepseek-ai/dsh-hmr')
const { SettingsForms } = await import('@deepseek-ai/dsh-settings')
const { default: NativeSelectionSettings } = await import('@deepseek-ai/dsh-tool-subagent/model-selection-settings')
const { Service } = await import('@deepseek-ai/cordis')

function fixtureManager() {
  const manager = new EventEmitter()
  const bound = { id: 'bound', name: 'Bound local model', engineType: 'vllm', backendName: 'vLLM', status: 'running', reasoningMode: 'none', artifact: {}, options: {}, env: { PRIVATE_API_KEY: 'must-not-leak' }, endpoint: { apiKey: 'secret-endpoint-token' } }
  Object.assign(manager, { rows: [bound], store: { token: 'private-store-token' }, catalog() { return this.rows }, loadedCatalog() { return this.rows.filter(model => model.status === 'running') }, start() { throw new Error('discovery must not start models') }, fetch() { throw new Error('discovery must not contact endpoints') } })
  return manager
}
function sessionFor(events = []) {
  return { header: { origin: 'user' }, firstLiveSeq: 0, events, eventAt: () => ({ type: 'session/header' }), append(type, data) { this.events.push({ type, data }) }, requestHeader: () => ({ config: { provider: 'paid-parent', model: 'not-called', reasoningEffort: 'max' } }) }
}
function projectionsFor() {
  const definitions = new Map()
  function stateOf(session, key) {
    const definition = definitions.get(key)
    return session.events.reduce((state, event) => definition.apply(state, event), definition.init())
  }
  return {
    register(definition) {
      definitions.set(definition.key, definition)
      return { stateOf: session => stateOf(session, definition.key) }
    },
    stateOf,
  }
}
async function delegationFixture(t, { enabled = true, routes = [{ provider: 'localinfer', model: 'bound' }], session = sessionFor() } = {}) {
  const manager = fixtureManager()
  const harness = await createNativeHarness(manager, { baseURL: 'http://[::1]:1/v1' })
  t.after(() => harness.close())
  await harness.adapter
  const { ctx, services } = harness
  const settings = { enabled, allowedModels: routes }
  const projections = projectionsFor(); services.set('sessionProjections', projections); ctx.sessionProjections = projections
  const definitions = new Map(), activations = []
  ctx.tools = { register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name) }, get: name => definitions.get(name) }
  services.set('tools', ctx.tools)
  const provider = { name: 'spawn', capabilities: { depthLimit: true, agentOptions: true }, inheritsParentContext: false }
  ctx.subagents = { getProvider: name => name === 'spawn' ? provider : undefined, resolveMaxDepth: depth => depth, async startActivation(request) { activations.push(request); return { childId: 'cpu-fixture-child' } } }
  const events = new EventEmitter()
  ctx.on = (name, handler) => { events.on(name, handler); return () => events.off(name, handler) }
  ctx.fiber = { assertActive() {} }
  ctx.systemPrompt = { section() {}, context() {}, getSectionOrder: () => 1, getContextOrder: () => 1 }
  const selection = Object.create(NativeSelectionSettings.prototype)
  Object.defineProperties(selection, {
    ctx: { value: ctx },
    config: { value: { enabled: { get: () => settings.enabled }, allowedModels: { get: () => settings.allowedModels } } },
  })
  services.set('subagentModelSelection', selection)
  await selection[Service.init]()
  await nativeSubagentTool.apply(ctx, { provider: 'spawn', modelSelection: enabled, modelDiscovery: enabled, maxDepth: 1 })
  const parent = { id: 'fixture-parent', options: { provider: 'paid-parent', model: 'not-called', reasoningEffort: 'max' }, session }
  for (const capture of events.listeners('agent/created')) await capture({ agent: parent })
  const exec = { agent: parent, signal: new AbortController().signal }
  return { manager, ...harness, session, settings, definitions, activations, exec }
}

test('read-only discovery exposes loaded exact routes without secrets or changing model state', async t => {
  const { ctx, manager, services } = await delegationFixture(t)
  const snapshot = nativeModelDiscovery(ctx, manager)
  assert.equal(snapshot.provider.id, 'localinfer'); assert.equal(snapshot.provider.registered, true)
  assert.equal(snapshot.modelCount, 1)
  assert.equal(snapshot.models[0].backendId, 'vllm')
  assert.equal(snapshot.models[0].mainPicker, true); assert.equal(snapshot.models[0].subagentPicker, true)
  assert.equal(snapshot.models[0].allowedForNewSubagents, true)
  assert.equal(snapshot.models[0].allowedForCurrentSubagents, null)
  assert.equal(snapshot.models[0].routes.find(route => route.provider === 'ninfer').advertised, true)
  assert.equal(snapshot.subagentSelection.requiresFreshSession, true)
  assert.doesNotMatch(JSON.stringify(snapshot), /must-not-leak|secret-endpoint|private-store/)
  snapshot.models[0].name = 'changed'; snapshot.subagentSelection.allowedModels[0].model = 'changed'
  assert.equal(nativeModelDiscovery(ctx, manager).models[0].name, 'Bound local model')
  assert.equal(services.get('subagentModelSelection').current().allowedModels[0].model, 'bound')
  manager.rows[0].status = 'stopped'
  assert.deepEqual(nativeModelDiscovery(ctx, manager).models, [])
})

test('calling Session policy is distinct from new-Session settings and reports allowed legacy routes', async t => {
  const session = sessionFor([{ type: 'subagent/model-selection-policy', data: { allowedModels: [{ provider: 'ninfer', model: 'bound' }] } }])
  const { ctx, manager } = await delegationFixture(t, { session })
  const snapshot = nativeModelDiscovery(ctx, manager, { session })
  assert.equal(snapshot.models[0].allowedForNewSubagents, true)
  assert.equal(snapshot.models[0].allowedForCurrentSubagents, false)
  assert.equal(snapshot.models[0].routes.find(route => route.provider === 'ninfer').allowedForCurrentSubagents, true)
  assert.equal(snapshot.subagentSelection.currentSessionPolicy, 'allowlist')
})

test('registered localinfer_models tool renders the actual calling policy and handles unloaded ids', async t => {
  const { ctx, manager, definitions, exec } = await delegationFixture(t)
  await registerModelDiscovery(ctx, manager)
  const tool = definitions.get('localinfer_models')
  const snapshot = JSON.parse(await tool.execute({}, exec))
  assert.equal(snapshot.models[0].allowedForCurrentSubagents, true)
  const missing = JSON.parse(await tool.execute({ model: 'unloaded' }, exec))
  assert.equal(missing.modelCount, 0); assert.match(missing.message, /not currently loaded/)
  await assert.rejects(tool.execute({ model: 7 }, exec), { name: 'ToolArgsError' })
})

test('actual installed native discovery and delegation schema forwards exact local provider/model override', async t => {
  const { definitions, exec, activations } = await delegationFixture(t)
  const list = definitions.get('list_subagent_models')
  assert.match(await list.execute({ provider: 'localinfer' }, exec), /localinfer\/bound/)
  const delegate = definitions.get('subagent')
  assert.ok(delegate.parameters.properties.provider)
  assert.ok(delegate.parameters.properties.model)
  assert.deepEqual(await delegate.execute({ description: 'Read isolated fixture', prompt: 'fixture only', provider: 'localinfer', model: 'bound' }, exec), { kind: 'activation', subagentId: 'cpu-fixture-child' })
  assert.equal(activations.length, 1)
  assert.deepEqual(activations[0].request.agentOptions, { provider: 'localinfer', model: 'bound' })
  assert.equal(activations[0].request.parent, exec.agent)
  // The real native tool and LLM preflight ran; activation is intercepted here,
  // so this evidence creates no child, paid request, GPU work, or model load.
  await assert.rejects(delegate.execute({ description: 'Refused fixture route', prompt: 'fixture only', provider: 'localinfer', model: 'unallowed' }, exec), /not allowed for this Session/)
  assert.equal(activations.length, 1)
})

test('native disabled policy omits overrides and never silently enables child selection', async t => {
  const { definitions, exec, manager, ctx } = await delegationFixture(t, { enabled: false })
  assert.equal(definitions.has('list_subagent_models'), false)
  assert.equal(definitions.get('subagent').parameters.properties.provider, undefined)
  await assert.rejects(definitions.get('subagent').execute({ description: 'Refused fixture override', prompt: 'fixture only', provider: 'localinfer', model: 'bound' }, exec), /child model selection is disabled/)
  const snapshot = nativeModelDiscovery(ctx, manager, { session: exec.agent.session })
  assert.equal(snapshot.models[0].allowedForCurrentSubagents, false)
  assert.equal(snapshot.models[0].allowedForNewSubagents, false)
})

test('localinfer discovery refreshes endpoint liveness before exposing a loaded route', async t => {
  const { ctx, manager, definitions, exec } = await delegationFixture(t)
  let probes = 0
  manager.refreshEndpoints = async () => { probes++; manager.rows[0].status = 'stopped' }
  await registerModelDiscovery(ctx, manager)
  const result = JSON.parse(await definitions.get('localinfer_models').execute({}, exec))
  assert.equal(probes, 1); assert.equal(result.modelCount, 0)
})

async function syncFixture(t, { enabled = true, beforeMutate } = {}) {
  const manager = fixtureManager()
  const harness = await createNativeHarness(manager, { baseURL: 'http://[::1]:1/v1' })
  t.after(() => harness.close())
  await harness.adapter
  const { ctx, services } = harness
  const events = new EventEmitter(), writes = [], logs = []
  ctx.on = (name, handler) => { events.on(name, handler); return () => events.off(name, handler) }
  const descriptor = { ns: 'subagent-model-selection-settings', revision: 2, value: { enabled, allowedModels: [{ provider: 'paid-parent', model: 'keep-existing' }, { provider: 'ninfer', model: 'bound' }], userPreference: 'preserved' } }
  manager.log = (_id, message) => logs.push(message)
  services.set('settings', {
    describe: () => [structuredClone(descriptor)],
    async mutate(ns, ops, expectedRevision) {
      writes.push({ ns, ops: structuredClone(ops), expectedRevision })
      await beforeMutate?.({ descriptor, writes })
      if (expectedRevision !== descriptor.revision) throw Object.assign(new Error('Concurrent native settings edit'), { code: 'SETTINGS_CONFLICT' })
      assert.equal(ns, descriptor.ns)
      assert.deepEqual(ops.map(op => [op.op, op.path]), [['set', ['allowedModels']]])
      descriptor.value.allowedModels = structuredClone(ops[0].value); descriptor.revision++
    },
  })
  services.set('subagentModelSelection', { current: () => structuredClone(descriptor.value) })
  const sync = syncLoadedSubagentModels(ctx, manager)
  await sync.flush()
  return { manager, ...harness, sync, descriptor, writes, events, logs }
}

test('loaded-route synchronization appends exact canonical ids through the native settings CAS', async t => {
  const { sync, descriptor, writes, manager, ctx } = await syncFixture(t)
  assert.equal(writes.length, 1)
  assert.equal(writes[0].expectedRevision, 2)
  assert.deepEqual(descriptor.value.allowedModels, [{ provider: 'paid-parent', model: 'keep-existing' }, { provider: 'ninfer', model: 'bound' }, { provider: 'localinfer', model: 'bound' }])
  assert.equal(descriptor.value.enabled, true); assert.equal(descriptor.value.userPreference, 'preserved')
  manager.emit('catalog'); manager.emit('catalog'); await sync.flush()
  assert.equal(writes.length, 1)
  manager.rows.push({ ...manager.rows[0], id: 'later-loaded', name: 'Later model' })
  manager.emit('catalog'); await sync.flush()
  assert.equal(writes.length, 2)
  assert.deepEqual(descriptor.value.allowedModels.at(-1), { provider: 'localinfer', model: 'later-loaded' })
  assert.equal(nativeModelDiscovery(ctx, manager).subagentSelection.sync.state, 'synchronized')
  sync.dispose(); manager.emit('catalog'); await sync.flush(); assert.equal(writes.length, 2)
})

test('native settings conflicts re-read and preserve concurrent user routes', async t => {
  const { descriptor, writes, sync } = await syncFixture(t, { beforeMutate({ descriptor, writes }) {
    if (writes.length === 1) { descriptor.value.allowedModels.push({ provider: 'user-choice', model: 'concurrent' }); descriptor.revision++ }
  } })
  assert.equal(writes.length, 2)
  assert.deepEqual(writes.map(write => write.expectedRevision), [2, 3])
  assert.ok(descriptor.value.allowedModels.some(route => route.provider === 'user-choice'))
  assert.ok(descriptor.value.allowedModels.some(route => route.provider === 'localinfer'))
  assert.equal(sync.status().state, 'synchronized')
})

test('automatic loaded-route registration respects disabled settings including a concurrent disable', async t => {
  const disabled = await syncFixture(t, { enabled: false })
  assert.equal(disabled.writes.length, 0); assert.equal(disabled.sync.status().state, 'disabled')
  disabled.manager.emit('catalog'); await disabled.sync.flush(); assert.equal(disabled.writes.length, 0)
  const racing = await syncFixture(t, { beforeMutate({ descriptor, writes }) { if (writes.length === 1) { descriptor.value.enabled = false; descriptor.revision++ } } })
  assert.equal(racing.writes.length, 1)
  assert.equal(racing.descriptor.value.enabled, false)
  assert.equal(racing.sync.status().state, 'disabled')
  assert.equal(racing.descriptor.value.allowedModels.some(route => route.provider === 'localinfer'), false)
})

test('failed native settings synchronization is visible and does not throw into model execution', async t => {
  const { sync, logs, manager, ctx, writes } = await syncFixture(t, { beforeMutate() { throw new Error('Fixture settings are read-only') } })
  assert.equal(sync.status().state, 'error'); assert.equal(writes.length, 1)
  assert.match(logs[0], /Fixture settings are read-only/)
  const snapshot = nativeModelDiscovery(ctx, manager)
  assert.equal(snapshot.models[0].mainPicker, true)
  assert.match(snapshot.subagentSelection.sync.lastError, /read-only/)
})

test('actual native HMR and SettingsForms queue model registration outside inherited HMR context', async t => {
  const manager = fixtureManager()
  const harness = await createNativeHarness(manager, { baseURL: 'http://[::1]:1/v1' })
  t.after(() => harness.close())
  await harness.adapter
  const { ctx, services } = harness
  const events = new EventEmitter(), order = [], entryContexts = []
  ctx.on = (name, handler) => { events.on(name, handler); return () => events.off(name, handler) }
  const hmr = Object.create(NativeHmr.prototype)
  Object.assign(hmr, { executing: new AsyncLocalStorage(), operations: Promise.resolve(), closing: false })
  const entry = { options: { id: 'subagent-model-selection-settings', config: { enabled: true, allowedModels: [{ provider: 'paid-parent', model: 'preserve' }] } }, fiber: { runtime: NativeSelectionSettings } }
  let revision = 0
  const settings = Object.create(SettingsForms.prototype)
  settings.ownerContext = { configEditor: {
    entries: () => [entry],
    async edit(target, change) {
      entryContexts.push(hmr.executing.getStore())
      return hmr.runExclusive(async () => {
        assert.equal(hmr.executing.getStore(), true)
        order.push('settings')
        target.options.config = change(structuredClone(target.options.config), { enabled: false, allowedModels: [] })
        revision++
      })
    },
  } }
  settings.describe = () => [{ ns: entry.options.id, revision, value: structuredClone(entry.options.config) }]
  services.set('hmr', hmr); services.set('settings', settings)
  services.set('subagentModelSelection', { current: () => structuredClone(entry.options.config) })
  // This is the exact live failure, using the installed methods rather than a
  // mock error: configuration editing starts its own HMR exclusive operation.
  await assert.rejects(hmr.executing.run(true, () => settings.mutate(entry.options.id, [{ op: 'set', path: ['allowedModels'], value: [] }], revision)), /HMR transactions cannot be nested/)
  assert.equal(revision, 0)
  let sync
  await hmr.runExclusive(async () => {
    order.push('outer-start')
    sync = syncLoadedSubagentModels(ctx, manager)
    await Promise.resolve()
    order.push('outer-end')
  })
  await sync.flush()
  assert.equal(sync.status().state, 'synchronized', JSON.stringify(sync.status()))
  assert.deepEqual(order, ['outer-start', 'outer-end', 'settings'])
  assert.deepEqual(entryContexts, [true, undefined])
  assert.deepEqual(entry.options.config.allowedModels, [{ provider: 'paid-parent', model: 'preserve' }, { provider: 'localinfer', model: 'bound' }])
  manager.rows.push({ ...manager.rows[0], id: 'later-bound' })
  // A model process callback may keep the original HMR AsyncLocalStorage value
  // long after that transaction completed; the later catalog event must work too.
  hmr.executing.run(true, () => manager.emit('catalog'))
  await sync.flush()
  assert.equal(entryContexts.at(-1), undefined)
  assert.deepEqual(entry.options.config.allowedModels.at(-1), { provider: 'localinfer', model: 'later-bound' })
})

test('an empty loaded catalog preserves synchronization failure until a loaded route is verified', async t => {
  let fail = true
  const { sync, manager, descriptor } = await syncFixture(t, { beforeMutate() { if (fail) throw new Error('Persistent registration failure') } })
  const failure = sync.status()
  assert.equal(failure.state, 'error')
  assert.equal(failure.lastFailure.message, 'Persistent registration failure')
  manager.rows[0].status = 'stopped'; manager.emit('catalog'); await sync.flush()
  assert.equal(sync.status().state, 'error')
  assert.equal(sync.status().lastError, 'Persistent registration failure')
  assert.deepEqual(sync.status().lastFailure, failure.lastFailure)
  assert.equal(sync.status().lastSyncAt, null)
  fail = false; manager.rows[0].status = 'running'; manager.emit('catalog'); await sync.flush()
  assert.equal(sync.status().state, 'synchronized')
  assert.equal(sync.status().lastError, null)
  assert.deepEqual(sync.status().lastFailure, failure.lastFailure)
  assert.ok(descriptor.value.allowedModels.some(route => route.provider === 'localinfer' && route.model === 'bound'))
})

test('actual native policy preserves the first captured route list after settings change', async t => {
  const { settings, session, ctx, manager } = await delegationFixture(t)
  settings.allowedModels = [{ provider: 'localinfer', model: 'different' }]
  const snapshot = nativeModelDiscovery(ctx, manager, { session })
  assert.equal(snapshot.models[0].allowedForNewSubagents, false)
  assert.equal(snapshot.models[0].allowedForCurrentSubagents, true)
  assert.deepEqual(session.events[0].data.allowedModels, [{ provider: 'localinfer', model: 'bound' }])
})
