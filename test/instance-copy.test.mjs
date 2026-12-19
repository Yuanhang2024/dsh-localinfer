import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, realpathSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ClusterManager } from '../lib/cluster.js'
import { ConfigStore } from '../lib/config.js'
import { NinferManager } from '../lib/manager.js'

const gpu = n => `GPU-12345678-1234-1234-1234-12345678901${n}`
const pinned = { type: 'cuda', uuids: [gpu(1), gpu(2)] }
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b }
const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b }
const flags = ['host', 'port', 'model', 'alias', 'api-key', 'ctx-size', 'device', 'parallel', 'gpu-layers', 'rpc',
  'tensor-split', 'split-mode', 'threads', 'cache-type-k', 'cache-type-v', 'flash-attn', 'n-predict', 'temp', 'top-k', 'top-p']

function fixture(t, options = { 'ctx-size': 4096, parallel: 2 }) {
  const root = mkdtempSync(join(tmpdir(), 'localinfer-copy-'))
  const store = new ConfigStore({ dataDir: root })
  const blocked = () => assert.fail('unexpected process, network or hardware probe')
  const manager = new NinferManager({ store, fetchImpl: blocked, hardwareProbe: blocked })
  const cluster = manager.cluster = new ClusterManager({ store, fetchImpl: blocked, sshRunner: blocked })
  cluster.inspectRPC = cluster.startRPC = cluster.probe = manager.prepareRuntime = manager.start = blocked
  // Exercise manager port selection and the occupied-port path without opening
  // a socket. No process is launched, not even for runtime CLI inspection.
  let nextPort = 29800
  t.mock.method(net, 'createServer', () => {
    const server = new EventEmitter()
    server.listen = ({ host, port }, ready) => {
      assert.equal(host, '127.0.0.1')
      server.address = () => ({ port: port || nextPort++ })
      queueMicrotask(() => port === 29999 ? server.emit('error', new Error('busy')) : ready())
    }
    server.close = done => done()
    return server
  })
  syncBuiltinESMExports()
  t.after(async () => {
    t.mock.restoreAll(); syncBuiltinESMExports()
    await manager.close(); await cluster.close()
    const target = realpathSync(root)
    assert(target.startsWith(join(realpathSync(tmpdir()), 'localinfer-copy-')))
    rmSync(target, { recursive: true, force: true })
  })
  const path = join(root, 'private-engine'), weights = join(root, 'private-weights.gguf')
  const tensor = Buffer.from('token_embd.weight')
  const header = Buffer.concat([Buffer.from('GGUF'), u32(3), u64(1), u64(0), u64(tensor.length), tensor,
    u32(2), u64(4), u64(4), u32(30), u64(0)])
  const data = Buffer.alloc(Math.ceil(header.length / 32) * 32 + 32)
  header.copy(data); writeFileSync(weights, data)
  writeFileSync(path, 'never executed', { mode: 0o700 })
  const { dev, ino, size, mtimeMs, ctimeMs } = statSync(path)
  const runtime = { id: 'ready', path, backendId: 'llamacpp', compatible: true, cliValidated: true, status: 'ready',
    file: { realPath: realpathSync(path), device: dev, inode: ino, size, mtimeMs, ctimeMs },
    flags, capabilities: { rpc: true, cuda: true, cudaEvidence: 'cli' } }
  store.update(value => {
    value.settings.routerPort = 29800
    value.runtimes.push(runtime, { ...runtime, id: 'wrong', backendId: 'ninfer' },
      { ...runtime, id: 'no-rpc', flags: flags.filter(key => key !== 'rpc'), capabilities: {} })
    value.nodes.push({ id: 'a', kind: 'ssh', host: 'a.invalid', rpcEndpoint: '[fd00::a]:5001', apiKey: 'worker-secret' },
      { id: 'b', kind: 'endpoint', baseURL: 'https://b.invalid', rpcEndpoint: 'b.invalid:5001' },
      { id: 'disabled', kind: 'ssh', host: 'off.invalid', enabled: false, rpcEndpoint: 'off.invalid:5001' },
      { id: 'empty', kind: 'ssh', host: 'empty.invalid' })
  })
  const { id } = manager.createModel({ id: 'source', name: 'Source', modelPath: weights, engineType: 'llamacpp',
    engineRuntimeId: 'ready', port: 29700, enabled: false, options, env: { OMP_NUM_THREADS: '2' } })
  const request = patch => manager.copyModel({ action: 'copy', id, name: 'Independent', expectedRevision: store.value.revision, ...patch })
  return { root, manager, cluster, store, id, path, weights, request }
}

test('read-only preview and one independent save share weights, not preset, process, tuning or identity', async t => {
  const { root, manager, store, id, weights, request } = fixture(t)
  manager.saveLaunchPreset(id, { name: 'private-preset', patch: { port: 29801 } })
  store.update(value => {
    value.settings.pinnedModelIds = [id]
    value.models[0].laneContexts = [256, 256]
    value.models[0].launchScript = 'private script'
    value.archivedModels.push({ ...value.models[0], id: 'archived', port: 29802,
      archiveReason: 'fixture', archivedAt: new Date().toISOString() })
  })
  const state = manager.entry(id)
  Object.assign(state, { status: 'running', loadedModel: { ...manager.model(id), port: 29803 }, logs: ['private logs'] })
  const snapshot = structuredClone(store.value), version = snapshot.revision
  let events = 0
  manager.on('catalog', () => events++)
  const options = { 'ctx-size': 8192, 'top-p': 0.9, 'top-k': 20, temp: 0.5, 'flash-attn': 'on', 'cache-type-k': 'q8_0' }
  const preview = await request({ action: 'preview-copy', options, enabled: true })
  assert.equal(preview.preview, true); assert.equal(preview.revision, version); assert.equal(preview.port, 29804)
  assert.deepEqual(preview.options, { ...options, parallel: 2 }); assert.equal(preview.enabled, true)
  assert.deepEqual(store.value, snapshot); assert.equal(events, 0); assert.equal(manager.runtime.has(preview.id), false)
  assert(!JSON.stringify(preview).includes(root)); assert.doesNotMatch(JSON.stringify(preview), /private|worker-secret|api-key|--/)
  const result = await request({ port: preview.port, options, enabled: true })
  assert.deepEqual(result, { ...preview, preview: false, revision: version + 1 }); assert.equal(events, 1)
  assert.notEqual(result.id, id); assert.equal(manager.runtime.has(result.id), false)
  const copy = manager.model(result.id)
  assert.equal(copy.artifactPath, weights); assert.equal(copy.port, preview.port)
  assert.equal(copy.launchPresets, undefined); assert.equal(copy.launchScript, undefined)
  assert.equal(copy.options.alias, undefined); assert.equal(copy.apiKey, undefined)
  assert.equal(manager.entry(id), state); assert.deepEqual(manager.model(id), snapshot.models[0])
  assert.notEqual(copy.env, manager.model(id).env); assert.notEqual(copy.laneContexts, manager.model(id).laneContexts)
  assert.deepEqual(store.value.settings.pinnedModelIds, [id]); assert.equal(new ConfigStore({ dataDir: root }).value.models.length, 2)
  result.options.parallel = 5; assert.equal(copy.options.parallel, 2)
})

test('RPC plans use ordered registered workers, explicit CPU opt-in, validated GPU layers and editable ratios', async t => {
  const { manager, cluster, request, id, path } = fixture(t, { device: 'none', 'gpu-layers': 0, 'ctx-size': 2048 })
  const input = { rpcNodeIds: ['b', 'a'], tensorSplit: '1, 2,3,4', deviceBinding: pinned, enabled: true }
  await assert.rejects(request(input), { code: 'MODEL_COPY_OFFLOAD_REQUIRED' })
  await assert.rejects(request({ ...input, options: { 'n-gpu-layers': 10 } }), { code: 'MODEL_COPY_OFFLOAD_REQUIRED' })
  const preview = await request({ ...input, action: 'preview-copy', enableOffload: true })
  assert.equal(preview.gpuLayers, 999); assert.equal(preview.offloadEnabled, true)
  assert.equal(preview.tensorSplit, '1,2,3,4'); assert.equal(preview.warnings.filter(message => message.includes('工作进程')).length, 2)
  const saved = await request({ ...input, port: preview.port, enableOffload: true })
  const copy = manager.model(saved.id)
  assert.deepEqual(copy.deviceBinding, pinned); assert.deepEqual(copy.rpcNodeIds, ['b', 'a'])
  saved.rpcNodeIds.reverse(); saved.deviceBinding.uuids.pop()
  assert.deepEqual(copy.rpcNodeIds, ['b', 'a']); assert.deepEqual(copy.deviceBinding, pinned)
  assert.equal(copy.options.device, undefined); assert.equal(copy.options['gpu-layers'], undefined)
  assert.equal(manager.model(id).options.device, 'none'); assert.equal(manager.model(id).options['gpu-layers'], 0)
  cluster.rpc = { verified: true, clientSupported: true, serverPath: path }
  const { args } = manager.command(copy, { preview: true, scriptOnly: true })
  assert.equal(args[args.indexOf('--alias') + 1], saved.id)
  assert.equal(args[args.indexOf('--rpc') + 1], 'b.invalid:5001,[fd00::a]:5001')
  assert.equal(args[args.indexOf('--gpu-layers') + 1], '999')
  assert.equal(args[args.indexOf('--tensor-split') + 1], '1,2,3,4')
  const local = await request({ id: saved.id, rpcNodeIds: [], deviceBinding: null, tensorSplit: '' })
  assert.deepEqual(local.rpcNodeIds, []); assert.equal(local.deviceBinding, null); assert.equal(local.tensorSplit, '')
  assert(!manager.command(manager.model(local.id), { preview: true, scriptOnly: true }).args.includes('--rpc'))
})

test('strict request fields, revision, busy ports, credentials and safe typed tuning fail before save', async t => {
  const { manager, store, request } = fixture(t)
  const before = structuredClone(store.value)
  for (const invalid of [{ action: 'create' }, { name: ' ' }, { name: '/path' }, { name: 'worker-secret' }, { name: store.token },
    { expectedRevision: null }, { expectedRevision: 1 }, { enabled: 1 }, { port: '29801' }, { port: 29800 }, { port: 29700 },
    { port: 29999 }, { port: 23 }, { id: 'unknown' }, { engineRuntimeId: 'missing' }, { engineRuntimeId: 'wrong' },
    { enginePath: '/exe' }, { extraArgs: ['--help'] }, { env: {} }, { modelPath: 'other' }, { script: 'echo' }, { apiKey: 'x' },
    { deviceBinding: { ...pinned, value: 1 } }, { deviceBinding: { type: 'cuda', uuids: [gpu(1), gpu(1)] } },
    { deviceBinding: { type: 'cuda', uuids: ['GPU-short'] } }, { deviceBinding: [] }, { options: null }, { options: [] },
    ...[{ rpc: 'x:12' }, { port: 12345 }, { alias: 'other' }, { 'api-key': 'private' }, { 'ctx-size': '1024' },
      { parallel: 1.5 }, { parallel: 10 }, { 'cache-type-k': '/secret' }, { 'max-context': 4096 }, { 'batch-size': 512 },
      { temp: 3 }, { 'top-p': -1 }, { 'top-k': 1.5 }, { 'n-gpu-layers': -42 }].map(options => ({ options }))]) {
    await assert.rejects(request(invalid))
  }
  assert.deepEqual(store.value, before); assert.equal(manager.runtime.size, 0)
})

test('RPC preflight rejects missing, duplicate, conflicting, misassigned or unverifiable workers and clients', async t => {
  const { store, cluster, request, path } = fixture(t)
  store.update(value => value.nodes.push({ id: 'duplicate', kind: 'ssh', host: 'duplicate.invalid', rpcEndpoint: '[fd00:0::a]:05001' }))
  const version = store.value.revision
  for (const rpcNodeIds of [['local'], ['a', 'a'], ['a', 'duplicate'], ['unknown'], ['disabled'], ['empty'], ['a:5001'], {}, null]) {
    await assert.rejects(request({ rpcNodeIds }))
  }
  for (const tensorSplit of ['0,0', '1,,2', '1,2,3', '1', '1,NaN', '1,-1', '1,2;echo', 1, null]) {
    await assert.rejects(request({ rpcNodeIds: ['a'], tensorSplit }))
  }
  await assert.rejects(request({ rpcNodeIds: ['a'], options: { 'split-mode': 'none' } }), { code: 'INVALID_MODEL_PLACEMENT' })
  cluster.cache.set('a', { hardware: { physicalNodeId: 'one' }, rpcWorker: { status: 'running', endpoint: 'other.invalid:5001' } })
  await assert.rejects(request({ rpcNodeIds: ['a'] }), { code: 'RPC_WORKER_MISMATCH' })
  cluster.cache.set('b', { hardware: { physicalNodeId: 'one' } })
  await assert.rejects(request({ rpcNodeIds: ['b'] }), { code: 'INVALID_RPC_NODES' })
  cluster.cache.clear()
  cluster.rpc = { verified: true, serverPath: path, clientSupported: false }
  await assert.rejects(request({ rpcNodeIds: ['a'] }), { code: 'RPC_CLIENT_UNAVAILABLE' })
  cluster.rpc = { verified: true, serverPath: 'another', clientSupported: true }
  await assert.rejects(request({ rpcNodeIds: ['a'], engineRuntimeId: 'no-rpc' }), { code: 'RPC_CLIENT_UNAVAILABLE' })
  assert.equal(store.value.revision, version)
})

test('unsafe source, missing weights, replaced runtime and nonmanaged registrations fail without private diagnostics', async t => {
  const { root, manager, store, request, path, weights } = fixture(t)
  const base = structuredClone(store.value.models[0])
  for (const patch of [{ nodeId: 'a' }, { deploymentId: 'service' }, { apiKey: 'private' }, { env: { HF_TOKEN: 'private' } },
    { connectMode: 'endpoint', baseUrl: 'https://private.invalid', remoteModelId: 'private' },
    { extraArgs: ['--private', 'private'] }, { options: { alias: 'private' } }, { options: { 'api-key': 'private' } },
    { options: { rpc: 'private.invalid:5001' } }, { options: { 'log-file': path } }, { options: { mystery: 'private' } }]) {
    store.update(value => { value.models[0] = { ...base, ...patch } })
    await assert.rejects(request({}), error => !error.details && !error.message.includes(root) && !error.message.includes('private'))
  }
  store.update(value => { value.models[0] = base })
  truncateSync(weights, 0)
  await assert.rejects(request({}), { code: 'MODEL_NOT_READY' })
  writeFileSync(path, 'runtime changed')
  await assert.rejects(request({}), { code: 'RUNTIME_NOT_READY' })
  assert.equal(manager.config.models.length, 1)
})

test('a preview never grants authority; concurrent saves, cancellation and revision races commit at most once', async t => {
  const { store, manager, request, id } = fixture(t)
  const work = await Promise.allSettled([request({}), request({})])
  assert.equal(work.filter(item => item.status === 'fulfilled').length, 1)
  assert.equal(work.find(item => item.status === 'rejected').reason.code, 'MODEL_CONFIG_CHANGED')
  const cancel = new AbortController()
  const pending = manager.copyModel({ action: 'copy', id, name: 'Cancelled', expectedRevision: store.value.revision }, { signal: cancel.signal })
  cancel.abort(); await assert.rejects(pending, { name: 'AbortError' })
  const changed = request({ port: 30101 })
  store.update(value => { value.models[0].enabled = true })
  await assert.rejects(changed, { code: 'MODEL_CONFIG_CHANGED' })
  assert.equal(store.value.models.length, 2)
})

test('legacy RPC path must be verified for the exact binary; no implicit activation or runtime fallback', async t => {
  const { store, manager, cluster, path, request } = fixture(t)
  store.update(value => {
    value.runtimes = []
    Object.assign(value.models[0], { engineRuntimeId: '', enginePath: path })
  })
  const input = { rpcNodeIds: ['a'] }
  for (const rpc of [{ clientSupported: true, verified: true, serverPath: 'not-selected' },
    { clientSupported: true, verified: false, serverPath: path }]) {
    cluster.rpc = rpc
    await assert.rejects(request(input), { code: 'RPC_CLIENT_UNAVAILABLE' })
  }
  cluster.rpc = { clientSupported: true, verified: true, serverPath: path }
  cluster.cache.set('a', { rpcWorker: { status: 'running', device: 'CUDA0', endpoint: '[fd00::a]:5001' } })
  await assert.rejects(request({ ...input, engineRuntimeId: 'unregistered' }), { code: 'RUNTIME_NOT_READY' })
  const result = await request(input)
  assert.equal(result.enabled, false); assert.deepEqual(result.warnings, [])
  assert.equal(manager.model(result.id).enginePath, path)
  assert.equal(manager.runtime.size, 0); assert.deepEqual(store.value.runtimes, [])
})

test('ordinary NInfer copies use their own backend schema and reject stale secondary weights even with cached metadata', async t => {
  const { store, manager, root, request } = fixture(t)
  const file = join(root, 'main.ninfer'), shard = join(root, 'secondary.ninfer')
  const directory = Buffer.from(JSON.stringify({ components: { text: { config: {} } },
    files: [{ payload_bytes: 64 }, { payload_bytes: 64, path: 'secondary.ninfer' }] }))
  const data = Buffer.alloc(4096 + 64)
  Buffer.from([78, 73, 78, 70, 69, 82, 0, 3]).copy(data); u64(directory.length).copy(data, 8); directory.copy(data, 32)
  writeFileSync(file, data); writeFileSync(shard, data)
  store.update(value => {
    value.runtimes.find(row => row.id === 'wrong').flags = ['max-context', 'max-concurrency']
    Object.assign(value.models[0], { engineType: 'ninfer', engineRuntimeId: 'wrong', modelPath: file, artifactPath: file,
      sourcePath: '', options: { 'max-context': 1024 } })
  })
  await assert.rejects(request({ rpcNodeIds: ['a'] }))
  await assert.rejects(request({ options: { 'ctx-size': 2048 } }), { code: 'INVALID_COPY_OPTIONS' })
  const result = await request({ options: { 'max-context': 2048, 'max-concurrency': 2 } })
  assert.equal(result.engineType, 'ninfer'); assert.equal(result.options['max-context'], 2048)
  assert.equal(manager.artifact(manager.model(result.id)).available, true)
  truncateSync(shard, 0)
  await assert.rejects(request({}), { code: 'MODEL_NOT_READY' })
})

test('failed atomic persistence rolls back and does not disclose private storage diagnostics', async t => {
  const { store, root, request } = fixture(t)
  const before = store.value
  store.persist = () => { throw new Error('private: ' + root) }
  await assert.rejects(request({}), error => error.code === 'MODEL_COPY_SAVE_FAILED' && !error.details && !error.message.includes(root))
  assert.equal(store.value, before)
})

function rpcFixture(t) {
  const f = fixture(t), { manager, cluster, path } = f
  cluster.upsert({ id:'a', agentPath:'/agent', remoteRoot:'/state', rpcServerPath:'/worker' })
  cluster.rpc = { verified:true, clientSupported:true, serverPath:path }
  delete manager.start
  // No CLI, hardware, process, socket, or real SSH; stop at a deliberate
  // pre-spawn/commit sentinel even on the success path.
  t.mock.method(childProcess, 'spawn', () => assert.fail('unexpected process'))
  syncBuiltinESMExports()
  manager.stopChild = () => assert.fail('unexpected child teardown')
  const prepared = t.mock.fn(model => manager.resolvedRuntimeFor(model, {launch:true}))
  manager.prepareRuntime = prepared
  cluster.inspectRPC = async () => cluster.rpc
  const stop = t.mock.method(manager, 'stopInternal', () => assert.fail('unexpected teardown'))
  const ssh = t.mock.method(cluster, 'ssh', () => assert.fail('unexpected SSH'))
  return { ...f, prepared, stop, ssh }
}

test('new RPC copies pin ordered registrations; endpoint, alias and selection drift block manual/auto starts before eviction', async t => {
  const { manager, store, cluster, root, request, prepared, ssh, stop } = rpcFixture(t)
  const result = await request({ rpcNodeIds:['a','b'], enabled:true }), {id} = result
  const plan = manager.model(id).rpcPlan
  assert.deepEqual(plan.map(row => row.id), ['a','b'])
  assert.doesNotMatch(JSON.stringify(plan), /worker-secret|invalid|fd00|agent|worker|state/)
  assert.equal(result.rpcPlan, undefined)
  assert.deepEqual(new ConfigStore({dataDir:root}).value.models.at(-1).rpcPlan, plan)
  assert.throws(() => manager.configure(id, {rpcPlan:[]}))
  await assert.rejects(manager.start(id, {patch:{rpcNodeIds:['b','a']}}), {code:'RPC_PLAN_STALE'})
  await assert.rejects(manager.start(id, {patch:{rpcNodeIds:[], options:{rpc:'other.invalid:99'}}}), {code:'RPC_PLAN_STALE'})
  cluster.cache.set('a', {hardware:{physicalNodeId:'one'}})
  cluster.cache.set('b', {hardware:{physicalNodeId:'one'}})
  await assert.rejects(manager.start(id), {code:'INVALID_RPC_NODES'})
  cluster.cache.clear()
  cluster.upsert({id:'b', rpcEndpoint:'[fd00:0::a]:05001'})
  await assert.rejects(manager.start(id), {code:'INVALID_RPC_NODES'})
  cluster.upsert({id:'b', enabled:false})
  await assert.rejects(manager.start(id), {code:'RPC_NODE_UNAVAILABLE'})
  cluster.upsert({id:'b', enabled:true, rpcEndpoint:'new.invalid:5001'})
  manager.configure(id, {name:'same selection', rpcNodeIds:['a','b']})
  assert.deepEqual(manager.model(id).rpcPlan, plan)
  assert.throws(() => manager.configure(id, {rpcNodeIds:['b']}), {code:'RPC_PLAN_STALE'})
  await assert.rejects(manager.startAuto(id), {code:'RPC_PLAN_STALE'})
  await assert.rejects(manager.start(id), {code:'RPC_PLAN_STALE'})
  assert.equal(prepared.mock.callCount(), 0); assert.equal(ssh.mock.callCount(), 0); assert.equal(stop.mock.callCount(), 0)
  manager.configure(id, {rpcNodeIds:[]})
  assert.deepEqual(manager.model(id).rpcPlan, [])
  await assert.rejects(manager.start(id, {patch:{rpcNodeIds:['b']}}), {code:'RPC_PLAN_STALE'})
  manager.configure(id, {rpcNodeIds:['b']})
  assert.notEqual(manager.model(id).rpcPlan[0].connection, plan[1].connection)
  // An API key rotation does not establish a new worker identity.
  cluster.upsert({id:'b', apiKey:'rotated-secret'})
  manager.prepareRuntime = () => { throw new Error('admitted') }
  await assert.rejects(manager.start(id), /admitted/)
  manager.configure('source', {rpcNodeIds:['a']})
  assert.equal(store.value.models[0].rpcPlan, undefined)
  cluster.upsert({id:'a', host:'changed.invalid', apiKey:null})
  await assert.rejects(manager.start('source'), /admitted/)
  assert.equal(ssh.mock.callCount(), 0)
})

test('a named restart verifies its own managed SSH worker, never stale cache, before committing or stopping', async t => {
  const { manager, cluster, request, ssh, stop } = rpcFixture(t)
  const {id} = await request({rpcNodeIds:['b'], enabled:true})
  const selection = manager.saveLaunchPreset(id, {name:'alternate', patch:{rpcNodeIds:['a']}}).presets[0]
  assert.equal(manager.loadLaunchPreset(id, selection.name).patch.rpcPlan, undefined)
  manager.configure(id, {rpcNodeIds:[]})
  const state = manager.entry(id), child = {pid:42, exitCode:null, signalCode:null}
  manager.ownedChildren.set(child, {pid:42})
  Object.assign(state, {status:'running', child, loadedModel:{...manager.model(id), processIdentity:{pid:42}}})
  const restart = () => manager.startLaunchPreset(id, {...selection,restart:true}, {}, {onCommit(){throw new Error('admitted')}})
  assert.equal(ssh.mock.callCount(), 0)
  const endpoint = '[fd00::a]:5001', good = {ok:true, id:'rpc:'+endpoint, pid:44, status:'running', device:gpu(1)}
  cluster.cache.set('a', {rpcWorker:{...good, endpoint}})
  for (const [patch,code] of [[{status:'stopped'},'RPC_WORKER_UNAVAILABLE'], [{id:'rpc:other'},'RPC_WORKER_MISMATCH'],
    [{pid:1},'RPC_WORKER_MISMATCH'], [{device:'GPU-short'},'RPC_WORKER_MISMATCH'], [{device:'CUDA0'},undefined]]) {
    ssh.mock.mockImplementation(async () => ({...good, ...patch}))
    await assert.rejects(restart(), code ? {code} : /admitted/)
  }
  assert.equal(ssh.mock.callCount(), 5)
  for (const {arguments:[node, message, options]} of ssh.mock.calls) {
    assert.equal(node.id, 'a'); assert.deepEqual(message, {action:'status-rpc', rpcEndpoint:endpoint, includeLogs:false})
    assert(options.signal instanceof AbortSignal)
  }
  cluster.upsert({id:'a', host:'swapped.invalid', apiKey:null})
  await assert.rejects(restart(), {code:'RPC_PLAN_STALE'})
  assert.equal(ssh.mock.callCount(), 5); assert.equal(stop.mock.callCount(), 0); assert.equal(state.child, child)
  state.child = null; state.status = 'stopped'
})

test('auto preview uses only its existing budget probe; launch checks the worker again before commit', async t => {
  const { manager, request, ssh } = rpcFixture(t)
  const {id} = await request({rpcNodeIds:['a'], enabled:true})
  const hardware = {cpu:{availableCores:12}, gpus:[], memoryTotalBytes:32*1024**3, memoryAvailableBytes:24*1024**3}
  manager.hardwareProbe = async () => hardware
  const actions = []
  ssh.mock.mockImplementation(async (node, {action}) => {
    actions.push(action)
    return action === 'probe' ? {hardware:{...hardware, observedAt:new Date().toISOString()}, rpcWorker:{status:'running'}}
      : {ok:true, id:'rpc:'+node.rpcEndpoint, status:'stopped', pid:null}
  })
  const plan = await manager.autoLaunchPlan(id)
  assert.equal(plan.blocked, undefined)
  assert.deepEqual(actions, ['probe'])
  await assert.rejects(manager.startAuto(id), {code:'RPC_WORKER_UNAVAILABLE'})
  assert.deepEqual(actions, ['probe','probe','status-rpc'])
})

test('SSH plan checks exclude implicit loads and fail closed on cancellation, late aliases and configuration races', async t => {
  const { manager, cluster, request, store, ssh, stop } = rpcFixture(t)
  const {id} = await request({rpcNodeIds:['a'], enabled:true})
  await assert.rejects(manager.ensureRunning(id), {code:'MODEL_NOT_LOADED'})
  assert.equal(ssh.mock.callCount(), 0)
  const cancel = new AbortController()
  const good = {ok:true, id:'rpc:[fd00::a]:5001', status:'running', pid:44, device:gpu(1)}
  ssh.mock.mockImplementation(async (node, action, {signal}) => {
    cancel.abort(); assert(signal.aborted); return new Promise(() => {})
  })
  await assert.rejects(manager.start(id, {signal:cancel.signal}), {name:'AbortError'})
  ssh.mock.mockImplementation(async () => { throw new Error('worker-secret') })
  await assert.rejects(manager.start(id), error => error.code === 'RPC_WORKER_UNAVAILABLE' && !error.message.includes('worker-secret'))
  ssh.mock.mockImplementation(async () => {
    for (const key of ['local','a']) cluster.cache.set(key, {hardware:{physicalNodeId:'one'}})
    return good
  })
  await assert.rejects(manager.start(id), {code:'INVALID_RPC_NODES'})
  cluster.cache.clear()
  ssh.mock.mockImplementation(async () => { store.update(value => {value.models[0].enabled = true}); return good })
  await assert.rejects(manager.start(id), {code:'RPC_PLAN_STALE'})
  assert.equal(stop.mock.callCount(), 0)
})
