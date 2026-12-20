import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'
import builtin from '../lib/builtin-recipes.json' with { type: 'json' }
import { ConfigStore } from '../lib/config.js'
import { createDeploymentPlanner, matchesRecipe } from '../lib/deployment-planner.js'
import { scanLibrary } from '../lib/library.js'
import { NinferManager } from '../lib/manager.js'
import { buildRegistry } from '../lib/weight-registry.js'

const gguf = builtin.recipes.find(row => row.id === 'localinfer/gguf')
const basalt = builtin.recipes.find(row => row.id === 'localinfer/basalt')
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b }
const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b }
const string = s => Buffer.concat([u64(s.length), Buffer.from(s)])
const digest = data => createHash('sha256').update(data).digest('hex')

function makeGguf() {
  const header = Buffer.concat([Buffer.from('GGUF'), u32(3), u64(1), u64(1),
    string('general.architecture'), u32(8), string('llama'),
    string('token_embd.weight'), u32(2), u64(4), u64(4), u32(30), u64(0)])
  return Buffer.concat([header, Buffer.alloc((32 - header.length % 32) % 32 + 32)])
}

function makeBasalt() {
  const pack = Buffer.alloc(65538)
  pack.write('BASALTMF'); pack.writeUInt32LE(2, 8); pack.writeUInt32LE(2, 12); pack.writeBigUInt64LE(BigInt(pack.length), 16)
  for (const [index, section] of ['gguf', 'meta'].entries()) {
    const at = 64 + 128 * index
    pack.write(section, at); pack.writeBigUInt64LE(BigInt(65536 + index), at + 64); pack.writeBigUInt64LE(1n, at + 72)
  }
  return pack
}

async function fixture(t, { recipe = gguf, registered = false, scanned = true, options } = {}) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'localinfer-planner-'))
  const store = new ConfigStore({ dataDir: root })
  const blocked = t.mock.fn(() => assert.fail('Unexpected process, hardware probe, network, start or stop'))
  const manager = new NinferManager({ store, fetchImpl: blocked, hardwareProbe: blocked })
  manager.prepareRuntime = manager.start = manager.stop = blocked
  for (const method of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) t.mock.method(childProcess, method, blocked)
  // Test both calls to the port probe without creating a real listener.
  const probe = { port: 29800 }
  t.mock.method(net, 'createServer', () => {
    const server = new EventEmitter()
    server.listen = ({ host, port }, done) => {
      assert.equal(host, '127.0.0.1')
      server.address = () => ({ port: port || probe.port++ })
      queueMicrotask(() => {
        probe.beforeReady?.()
        if (port && probe.busy) server.emit('error', new Error('busy'))
        else done()
      })
    }
    server.close = done => done()
    return server
  })
  syncBuiltinESMExports()
  t.after(async () => {
    t.mock.restoreAll(); syncBuiltinESMExports()
    await manager.close()
    const target = realpathSync(root)
    assert.equal(target, join(realpathSync(tmpdir()), basename(root)))
    assert(basename(root).startsWith('localinfer-planner-'))
    rmSync(target, { recursive: true, force: true })
    assert.equal(blocked.mock.callCount(), 0)
  })
  const engine = join(root, 'private-engine'), path = join(root, `weights.${recipe.format}`)
  const data = recipe === basalt ? makeBasalt() : makeGguf()
  writeFileSync(path, data)
  writeFileSync(engine, 'not an engine', { mode: 0o700 })
  const { dev, ino, size, mtimeMs, ctimeMs } = statSync(engine)
  const runtime = { id: 'ready', backendId: recipe.backendId, path: engine, compatible: true, cliValidated: true, status: 'ready',
    file: { realPath: realpathSync(engine), device: dev, inode: ino, size, mtimeMs, ctimeMs },
    flags: ['host', 'port', 'model', 'alias', 'api-key', 'ctx-size', 'device', 'gpu-layers', 'parallel', 'temp',
      'offline', 'no-webui', 'max-context', 'max-running', 'ple-io', 'no-update-check'] }
  store.update(config => {
    config.settings.routerPort = 29800
    config.runtimes.push(runtime, { ...runtime, id: 'wrong', backendId: 'ninfer' })
  })
  if (registered) manager.createModel({ id: 'source', name: 'Source', modelPath: path, engineType: recipe.backendId,
    engineRuntimeId: 'ready', port: 29801, enabled: false, options, env: { OMP_NUM_THREADS: '2' } })
  if (scanned) manager.library = await scanLibrary({ roots: [path] })
  const [weight] = buildRegistry({ models: store.value.models, library: manager.library }).weights
  const [entry] = manager.library.entries
  const request = { recipe: { ...recipe, sourceId: 'builtin' }, presetId: 'single', weight,
    ...(registered ? { modelId: 'source' } : { entry, runtimeId: 'ready' }) }
  const planner = createDeploymentPlanner({ manager })
  return { root, manager, store, planner, preview: patch => planner.preview({ ...request, ...patch }), request, probe, engine, path, data }
}

test('format discovery is strict and every match field must be proven exactly', () => {
  const weight = { format: 'gguf', repo: 'owner/repo', revision: 'a'.repeat(40), architecture: 'llama', filename: 'a.gguf', sha256: 'b'.repeat(64) }
  const { format, ...match } = weight
  assert.equal(matchesRecipe(weight, gguf), true)
  assert.equal(matchesRecipe(weight, basalt), false)
  assert.equal(matchesRecipe(weight, { ...gguf, match }), true)
  for (const key of Object.keys(match)) {
    assert.equal(matchesRecipe({ ...weight, [key]: undefined }, { ...gguf, match }), false)
    assert.equal(matchesRecipe({ ...weight, [key]: 'x' }, { ...gguf, match }), false)
  }
  assert.equal(matchesRecipe({ format }, { ...gguf, match: { other: 'unknown' } }), false)
})

test('a running source, its port and settings are untouched; only the independent copy gets migration overrides and pin', async t => {
  const { manager, store, preview, planner, path, root } = await fixture(t, { registered: true })
  const live = manager.entry('source')
  Object.assign(live, { status: 'running', loadedModel: { ...manager.model('source'), port: 29802 }, logs: ['private'] })
  manager.saveLaunchPreset('source', { name: 'private', patch: { port: 29803 } })
  const snapshot = structuredClone(store.value)
  let candidate
  const plan = await preview({ overrides: { 'ctx-size': 8192, temp: 0.55 }, onCandidate: model => { candidate = model } })
  assert.equal(candidate.port, plan.port); assert.equal(candidate.artifactPath, path)
  candidate.options.temp = 1
  assert.deepEqual(store.value, snapshot)
  assert.equal(plan.port, 29804); assert.equal(plan.enabled, true)
  assert.equal(plan.options['ctx-size'], 8192); assert.equal(plan.options.temp, 0.55)
  assert(!JSON.stringify(plan).includes(root)); assert.doesNotMatch(JSON.stringify(plan), /private|OMP_|api-key/)
  plan.options.temp = 0
  const saved = await planner.apply(plan.draft, { onRegister: created => { created.recipeLockTest = '1.0.0' } })
  const created = manager.model(saved.id)
  assert.notEqual(saved.id, 'source'); assert.equal(saved.revision, snapshot.revision + 1)
  assert.equal(created.options.temp, 0.55); assert.equal(created.recipeLockTest, '1.0.0')
  assert.equal(created.artifactPath, path); assert.equal(created.port, plan.port)
  assert.equal(created.launchPresets, undefined); assert.equal(created.engineRuntimeId, 'ready')
  assert.deepEqual(manager.model('source'), snapshot.models[0]); assert.equal(manager.entry('source'), live)
  assert(!manager.runtime.has(saved.id))
  await assert.rejects(planner.apply(plan.draft), { code: 'RECIPE_PLAN_STALE' })
})

for (const recipe of [gguf, basalt]) test(`scan-only ${recipe.format} uses the library, reuses a verified runtime and registers exactly once`, async t => {
  const { manager, store, preview, planner, path, request } = await fixture(t, { recipe })
  const snapshot = structuredClone(store.value)
  let candidate
  const plan = await preview({ entry: { id: request.entry.id, path: 'not a path' }, presetId: 'pair', onCandidate: model => { candidate = model } })
  assert.equal(candidate.artifactPath, path); assert.equal(candidate.port, plan.port)
  candidate.port++
  assert.deepEqual(store.value, snapshot)
  assert.equal(plan.port, 29801); assert.equal(plan.runtimeId, 'ready')
  assert.equal(plan.backendId, recipe.backendId)
  if (recipe === basalt) {
    assert.match(plan.warnings.join(' '), /CUDA/)
    assert.deepEqual(plan.options, { 'max-context': 8192, 'max-running': 2 })
  } else assert.deepEqual(plan.options, { 'ctx-size': 8192, 'n-gpu-layers': 0, parallel: 2 })
  const saved = await planner.apply(plan.draft)
  assert.equal(saved.revision, snapshot.revision + 1)
  const created = manager.model(saved.id)
  assert.equal(created.artifactPath, path); assert.equal(created.libraryEntryId, request.entry.id)
  assert.equal(created.port, plan.port); assert.deepEqual(created.extraArgs, [])
  if (recipe === gguf) { assert.equal(created.options.device, 'none'); assert.equal(created.options.offline, true) }
  assert.equal(manager.runtime.size, 0)
})

test('unscanned completed download needs a bound location, exact current metadata and an actual SHA-256 match', async t => {
  const { planner, preview, path, data, store } = await fixture(t, { scanned: false })
  const match = { repo: 'owner/repo', revision: 'a'.repeat(40), filename: basename(path), sha256: digest(data), architecture: 'llama' }
  const weight = { format: 'gguf', ...match, locations: [{ nodeId: 'local', path, downloadId: 'job', complete: true }] }
  const request = { downloadEntry: { path }, weight, recipe: { ...gguf, match } }
  await assert.rejects(preview({ ...request, downloadEntry: { path: 'other' } }), { code: 'RECIPE_WEIGHT_MISMATCH' })
  await assert.rejects(preview({ ...request, weight: { ...weight, revision: 'b'.repeat(40) } }), { code: 'RECIPE_WEIGHT_MISMATCH' })
  const changed = Buffer.from(data); changed[data.length - 1] = 1
  writeFileSync(path, changed)
  await assert.rejects(preview(request), { code: 'RECIPE_WEIGHT_MISMATCH' })
  writeFileSync(path, data)
  const { draft } = await preview(request)
  await planner.apply(draft)
  assert.equal(store.value.models[0].artifactPath, path)
})

test('deny unsafe controls, unbound selection, engine changes, stale runtime and implicit GPU offload', async t => {
  const { store, preview, request, engine } = await fixture(t)
  const snapshot = structuredClone(store.value)
  for (const patch of [{ overrides: { rpc: 'host' } }, { overrides: { threads: 999 } }, { overrides: { port: 20000 } },
    { recipe: { ...gguf, enginePath: engine } }, { runtimeId: 'wrong' }, { presetId: 'nope' },
    { weight: { ...request.weight, locations: [] } }, { modelId: 'other' }]) {
    await assert.rejects(preview(patch), error => [400, 409].includes(error.status) && !error.message.includes(engine))
  }
  await assert.rejects(preview({ overrides: { 'n-gpu-layers': 8 } }), { code: 'MODEL_COPY_OFFLOAD_REQUIRED' })
  await assert.rejects(preview({ overrides: { threads: 4 } }), { code: 'RUNTIME_OPTIONS_UNSUPPORTED' })
  writeFileSync(engine, 'replacement')
  await assert.rejects(preview(), { code: 'RUNTIME_NOT_READY' })
  assert.deepEqual(store.value, snapshot)
})

test('quick copies reject public listeners, private argv, implicit CPU to GPU and RPC changes', async t => {
  const { preview, store, request } = await fixture(t, { registered: true })
  await assert.rejects(preview({ overrides: { 'n-gpu-layers': 1 } }), { code: 'MODEL_COPY_OFFLOAD_REQUIRED' })
  await assert.rejects(preview({ weight: { ...request.weight, locations: [{ ...request.weight.locations[0], path: 'other' }] } }),
    { code: 'RECIPE_WEIGHT_MISMATCH' })
  for (const host of ['0.0.0.0', '::']) {
    store.update(config => { config.models[0].options.host = host })
    await assert.rejects(preview(), { code: 'RECIPE_NONLOCAL_HOST' })
  }
  store.update(config => { config.models[0].options.host = '127.0.0.1'; config.models[0].extraArgs = ['--private'] })
  await assert.rejects(preview(), { code: 'MODEL_COPY_UNSAFE' })
  store.update(config => { config.models[0].extraArgs = []; config.models[0].rpcNodeIds = ['external'] })
  await assert.rejects(preview(), { code: 'INVALID_RECIPE_SELECTION' })
  assert.equal(store.value.models.length, 1)
})

test('a Hub snapshot symlink only suggests pinned recipes and the actual blob is verified before registration', async t => {
  const { manager, planner, store, root, data, preview } = await fixture(t, { scanned:false })
  const match = {repo:'Owner/Repo', revision:'c'.repeat(40), filename:'model.gguf', sha256:digest(data), architecture:'llama'}
  const hub = join(root, 'models--Owner--Repo'), snapshot = join(hub,'snapshots',match.revision)
  const blob = join(hub, 'blobs', match.sha256), path = join(snapshot, match.filename)
  mkdirSync(snapshot, {recursive:true}); mkdirSync(join(hub,'blobs'))
  writeFileSync(blob, data); symlinkSync(blob, path)
  manager.library = await scanLibrary({roots:[hub]})
  const [entry] = manager.library.entries, [weight] = buildRegistry({library:manager.library}).weights
  const recipe = {...gguf,match}, request = {weight,entry,recipe}
  assert.equal(weight.locations[0].path, path)
  assert.equal(matchesRecipe(weight, recipe), true)
  assert.equal(matchesRecipe(weight, {...gguf,match:{repo:match.repo}}), false)
  for (const key of Object.keys(match)) assert.equal(matchesRecipe(weight, {...gguf,match:{...match,[key]:'different'}}), false)
  const broken = Buffer.from(data); broken[broken.length - 1] ^= 1
  writeFileSync(blob, broken)
  await assert.rejects(preview(request), {code:'RECIPE_WEIGHT_MISMATCH'})
  assert.equal(store.value.models.length, 0)
  writeFileSync(blob, data)
  const first = await preview(request)
  writeFileSync(blob, Buffer.concat([data,Buffer.alloc(8)]))
  await assert.rejects(planner.apply(first.draft), {code:'RECIPE_PLAN_STALE'})
  writeFileSync(blob, data)
  const verified = await preview(request)
  await planner.apply(verified.draft)
  assert.equal(store.value.models[0].artifactPath, path)
  assert.equal(manager.runtime.size,0)
})

test('a saved model cannot use a scan-to-path alias that now points to another file', async t => {
  const { preview, root, path, manager, store, data } = await fixture(t, { registered: true })
  const alias = join(root, 'link.gguf'), other = join(root, 'other.gguf')
  writeFileSync(other, data)
  symlinkSync(other, alias)
  manager.library.entries[0].aliases.push(alias)
  store.update(config => {
    const model = config.models[0]
    assert.equal(model.artifactPath, path)
    model.artifactPath = model.modelPath = model.sourcePath = alias
  })
  await assert.rejects(preview(), { code: 'RECIPE_PLAN_STALE' })
  assert.equal(store.value.models.length, 1)
})

test('every numbered shard must stay complete and unchanged through registration', async t => {
  const { planner, preview, root, manager, store, data } = await fixture(t, { scanned: false })
  const paths = [1, 2].map(i => join(root, `Model-0000${i}-of-00002.gguf`))
  for (const path of paths) writeFileSync(path, data)
  manager.library = await scanLibrary({ roots: paths })
  const [entry] = manager.library.entries
  const [weight] = buildRegistry({ models: [], library: manager.library }).weights
  const { draft } = await preview({ entry, weight })
  writeFileSync(paths[1], Buffer.alloc(data.length, 1))
  await assert.rejects(planner.apply(draft), { code: 'RECIPE_PLAN_STALE' })
  await assert.rejects(preview({ entry, weight }), { code: 'MODEL_NOT_READY' })
  assert.equal(store.value.models.length, 0)
})

for (const registered of [true, false]) test(`fail closed on stale, canceled, forged, occupied or replaced ${registered ? 'copy' : 'scan'} plans`, async t => {
  const { planner, preview, store, probe, path } = await fixture(t, { registered })
  const stale = await preview()
  await assert.rejects(planner.apply({ ...stale.draft }), { code: 'RECIPE_PLAN_STALE' })
  store.update(config => { config.settings.routerPort = 29999 })
  await assert.rejects(planner.apply(stale.draft), { code: 'RECIPE_PLAN_STALE' })
  const snapshot = structuredClone(store.value)
  await assert.rejects(planner.apply((await preview()).draft, { signal: AbortSignal.abort() }), { name: 'AbortError' })
  probe.busy = true
  await assert.rejects(planner.apply((await preview()).draft), { code: 'MODEL_PORT_UNAVAILABLE' })
  probe.busy = false
  const changed = await preview()
  probe.beforeReady = () => writeFileSync(path, Buffer.concat([makeGguf(), Buffer.alloc(32)]))
  await assert.rejects(planner.apply(changed.draft), { code: 'RECIPE_PLAN_STALE' })
  assert.deepEqual(store.value, snapshot)
})
