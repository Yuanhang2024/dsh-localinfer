import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { ConfigStore } from '../lib/config.js'
import { DeploymentManager } from '../lib/deployments.js'
import { MAX_PRESETS } from '../lib/launch-script.js'
import { NinferManager } from '../lib/manager.js'
import { loadMiaRecipe } from '../lib/mia-deployment-recipe.js'

const id = 'pair-a', name = '四路 · 2M KV + 128K', secret = 'private-credential-never-echo'
const capacity = { CONTEXT: 1048576, PARALLEL: 4, POOL_TOKENS: 2097152, MAX_TOKENS: 131072 }
const limits = [1048576, 524288, 262144, 262144]
const extras = ['--temperature', '0.25', '--clamp-max-tokens']
const write = (path, value) => writeFileSync(path, JSON.stringify(value))
const reference = ({ name, updatedAt }) => ({ name, updatedAt })

// Real ConfigStore, controller dispatch and manager endpoint snapshots. Every
// rank, external process, node and HTTP connection is simulated in this fixture.
function fixture(t, { mia = true } = {}) {
  const prefix = join(realpathSync(tmpdir()), 'localinfer-preset-'), root = mkdtempSync(prefix)
  const cluster = join(root, 'cluster'), state = join(cluster, 'deployment-state')
  mkdirSync(state, { recursive: true })
  writeFileSync(join(root, 'stub'), 'x')
  const control = join(cluster, 'deployment_control.py'), install = join(cluster, 'install.json')
  writeFileSync(control, '# pinned fixture controller')
  write(install, { installedOnBoth: true, image: { id: 'pinned-image' } })
  const rows = [id, 'pair-b'].map((id, index) => ({ id, repo: `fixture/${id}`, revision: 'r1', port: 18120 + index,
    endpoint: `http://127.0.0.1:${18120 + index}`, remoteModelId: 'served-' + id,
    downloadRoot: root, files: [{ path: 'stub', size: 1 }], modelCapabilities: { contextWindow: 8192, parallel: 1 },
    ...(mia ? { lifecycleBackend: 'external-endpoint', launchRecipe: { kind: 'mia-tensorfold-tp2', root: 'pinned' } }
      : { lifecycleBackend: 'managed-ranks', rankCount: 3 }) }))
  const plan = { version: 1, models: rows, ...(mia ? { modelUpgradeTargets: Object.fromEntries(rows.map(row =>
    [row.id, { runtimeInstallRecord: install, imageId: 'pinned-image' }])) } : {}) }
  const savePlan = () => write(join(cluster, 'deployment-plan.json'), plan)
  savePlan()
  const dataDir = join(root, 'config'), store = new ConfigStore({ dataDir })
  store.update(config => {
    for (const [index, row] of rows.entries()) {
      write(join(state, row.id + '.json'), { sha256Verified: true, bytesDone: 1, filesDone: 1 })
      const nodeId = 'deployment-' + row.id
      config.nodes.push({ id: nodeId, kind: 'endpoint', baseURL: row.endpoint, apiKey: secret })
      config.models.push({ id: `model-${index}`, nodeId, deploymentId: row.id, connectMode: 'endpoint', engineType: 'tensorfold',
        enabled: true, baseUrl: row.endpoint, remoteModelId: row.remoteModelId, apiKey: secret, port: 19120 + index,
        options: { context: 8192, parallel: 1 }, laneContexts: [], contextWindow: 8192, env: {}, extraArgs: [],
        sourcePath: '', artifactPath: '', draftPath: '' })
    }
  })
  const f = { store, dataDir, rows, plan, savePlan, control, state, status: 'stopped', previews: [], launches: [],
    report: {}, source: 'adapter-v1', defaults: { CONTEXT: 8192, PARALLEL: 1, POOL_TOKENS: 8192, MAX_TOKENS: 1024,
      THINKING: false, PORT: 18120, API_KEY: secret } }
  const manager = f.manager = new NinferManager({ store, hardwareProbe: async () => ({}),
    fetchImpl: async url => {
      const row = rows.find(item => item.endpoint + '/v1/models' === url)
      assert.ok(row)
      return { ok: true, text: async () => JSON.stringify({ data: [{ id: row.remoteModelId, ...f.advertised }] }) }
    } })
  t.after(async () => {
    await manager.close()
    assert.equal(realpathSync(root), resolve(root))
    assert.ok(root.startsWith(prefix))
    rmSync(root, { recursive: true, force: true })
  })
  manager.cluster = { probe: async () => {}, isRemote: () => false, list: () => rows.map(row => ({ id: 'deployment-' + row.id,
    enabled: true, baseURL: row.endpoint, models: [{ id: row.remoteModelId }],
    health: { status: f.status === 'running' ? 'healthy' : 'offline', checkedAt: new Date().toISOString() } })) }
  const tuning = () => ({ fields: [
    ...Object.keys(capacity).map(key => ({ key, type: 'integer', min: 1, max: key === 'CONTEXT' ? 1048576 : 33554432 })),
    { key: 'THINKING', type: 'boolean' }, { key: 'PORT', readOnly: true }, { key: 'API_KEY', readOnly: true, default: secret },
  ], defaults: { ...f.defaults }, extraArgFlags: ['--temperature', '--clamp-max-tokens'] })
  const execImpl = async (program, args) => {
    const row = mia && args[0] === f.helper ? rows[0] : rows.find(row => row.id === args[mia ? 0 : 3]), count = mia ? 2 : 3
    assert.ok(row)
    const ranks = Array.from({ length: count }, (_, rank) => ({ rank, host: `worker-${rank}`, argv: ['fixture', String(rank)] }))
    if (args.includes(mia ? '--status' : 'rank-status')) {
      await f.onStatus?.()
      return { stdout: JSON.stringify({ status: f.status, ranks: ranks.map(item => ({ ...item,
        status: f.status === 'partial' ? item.rank ? 'running' : 'stopped' : f.status })) }) }
    }
    assert.ok(args.includes(mia ? '--preview' : '--dry-run'))
    const tuned = mia || args.includes('--launch-config')
    if (tuned) {
      f.previews.push([program, ...args])
      await f.onPreview?.()
    }
    return { stdout: JSON.stringify({ dryRun: true, modelId: row.id, revision: row.revision, repo: row.repo, ranks,
      ...(!mia && { launchTuning: tuning() }), ...(tuned ? f.report : f.baseReport) }) }
  }
  const deployments = manager.deployments = f.deployments = new DeploymentManager({ root, manager, execImpl })
  const editor = f.editor = deployments.launchEditor
  const finish = editor.finish.bind(editor)
  editor.finish = (...args) => (f.finishing = finish(...args))
  editor.recipeLoader = async ({ row }) => ({ ...tuning(), sourceFingerprint: f.source,
    lifecycle: { statusArgv: ['fixture', row.id, '--status'], stopArgv: ['fixture', row.id, '--stop'] },
    compile(values, extra) {
      const effective = { ...this.defaults, ...values }
      const args = [...Object.entries(values).flatMap(([key, value]) => ['--set', `${key}=${value}`]), '--', ...extra]
      return { argv: ['fixture', row.id, '--start', ...args], previewArgv: ['fixture', row.id, '--preview', ...args],
        context: effective.CONTEXT, parallel: effective.PARALLEL, poolTokens: effective.POOL_TOKENS,
        defaultMaxTokens: effective.MAX_TOKENS, thinking: effective.THINKING, cwd: root, env: {} }
    } })
  editor.spawn = (program, args) => {
    const child = new EventEmitter()
    child.unref = () => {}
    f.launches.push([program, ...args])
    queueMicrotask(() => child.emit('spawn'))
    f.finish = async (code = 0) => {
      if (!code) f.status = args.includes(mia ? '--stop' : 'stop') ? 'stopped' : 'running'
      child.emit('exit', code, null)
      await f.finishing
      await new Promise(resolve => setImmediate(resolve))
    }
    return child
  }
  f.call = (action, payload = {}, signal) => editor.action({ action, id, ...payload }, signal)
  f.card = () => deployments.model(rows[0], plan, { force: true })
  f.save = async (patch = {}) => {
    const options = await f.call('options')
    return f.call('save-preset', { name, revision: options.revision, values: { ...options.defaults, ...capacity, THINKING: true },
      extraArgs: extras, laneContexts: limits, ...patch })
  }
  return f
}

test('preset CRUD is revisioned, private, isolated per deployment and independent of ordinary saves', async t => {
  const f = fixture(t), options = await f.call('options')
  assert.deepEqual(options.presets, [])
  const saved = await f.save({ name: `  ${name} ` }), selected = reference(saved.presets[0])
  assert.deepEqual(saved, { id, ok: true, presets: [{ ...selected, contextWindow: 1048576, parallel: 4, poolTokens: 2097152, defaultMaxTokens: 131072 }] })
  assert.equal(selected.name, name)
  assert.deepEqual((await f.card()).launchPresets, saved.presets)
  assert.equal((await f.card()).activeLaunchPreset, null)
  const current = await f.call('options')
  assert.equal(current.revision, options.revision)
  assert.deepEqual(current.values, options.values)
  assert.deepEqual(current.presets, saved.presets)
  const regular = await f.call('save', { revision: current.revision, values: { ...current.values, MAX_TOKENS: 2048 }, extraArgs: [], laneContexts: [] })
  assert.deepEqual(regular.presets, saved.presets)
  await assert.rejects(f.save({ name: 'stale', revision: options.revision }), { code: 'DEPLOYMENT_LAUNCH_CHANGED' })
  f.defaults.PORT = 18121
  const loaded = await f.call('load-preset', selected)
  assert.deepEqual(loaded.values, { ...capacity, THINKING: true, PORT: 18121 })
  assert.deepEqual(loaded.extraArgs, extras)
  assert.deepEqual(loaded.laneContexts, limits)
  assert.equal(loaded.revision, (await f.call('options')).revision)
  assert.equal((await f.call('options')).values.MAX_TOKENS, 2048)
  assert.ok(!JSON.stringify([options, saved, loaded, await f.card(), f.store.value.deploymentLaunchProfiles]).includes(secret))
  assert.deepEqual((await f.call('options', { id: 'pair-b' })).presets, [])
  for (const action of ['load-preset', 'start-preset', 'delete-preset']) {
    await assert.rejects(f.call(action, { ...selected, id: 'pair-b' }), { code: 'UNKNOWN_LAUNCH_PRESET' })
  }
  await assert.rejects(f.save(), { code: 'LAUNCH_PRESET_STALE' })
  const replaced = reference((await f.save({ ...selected, extraArgs: [] })).presets[0])
  assert.notEqual(replaced.updatedAt, selected.updatedAt)
  for (const action of ['load-preset', 'start-preset', 'delete-preset']) await assert.rejects(f.call(action, selected), { code: 'LAUNCH_PRESET_STALE' })
  assert.deepEqual(await f.call('delete-preset', replaced), { id, presets: [], ok: true })
  assert.deepEqual(f.launches, [])
})

test('only validated literal settings and exact selections are accepted; enforce the per-deployment limit', async t => {
  const f = fixture(t)
  for (const patch of [{ name: '' }, { name: 'x'.repeat(81) }, { name: 'a\nb' }, { script: 'anything' }, { apiKey: secret },
    { values: { PORT: 1 } }, { values: { API_KEY: secret } }, { values: { OTHER: true } }, { values: { CONTEXT: 1048577 } },
    { values: { PARALLEL: 1.5 } }, { values: { THINKING: 'no' } }, { extraArgs: ['--api-key', secret] },
    { extraArgs: ['--temperature', 'Bearer ' + secret] }, { laneContexts: [1] }, { laneContexts: [1048576, 1048576, 1, 1] }]) {
    await assert.rejects(f.save(patch), { status: 400 })
  }
  assert.equal(f.store.value.deploymentLaunchProfiles, undefined)
  for (let i = 0; i < MAX_PRESETS; i++) await f.save({ name: `preset-${i}` })
  await assert.rejects(f.save(), { code: 'INVALID_LAUNCH_PRESET' })
  const selected = reference((await f.call('options')).presets[0])
  for (const patch of [{ restart: false }, { restart: 'true' }, { revision: 'old' }, { values: {} }, { extraArgs: [] },
    { updatedAt: undefined }, { updatedAt: 1 }, { id: '../other' }, { argv: [] }]) {
    await assert.rejects(f.call('start-preset', { ...selected, ...patch }), { status: 400 })
  }
  assert.deepEqual(f.launches, [])
})

test('Mia launches the exact dry-run argv and serves a transient 2M shared pool, four lanes and 128K cap', async t => {
  const f = fixture(t), selected = reference((await f.save()).presets[0])
  const defaults = structuredClone(f.store.value), options = await f.call('options')
  assert.deepEqual(await f.call('start-preset', selected), { id, ok: true, status: 'starting' })
  assert.equal((await f.card()).activeLaunchPreset, name)
  assert.deepEqual(f.launches[0], f.previews[0].map(arg => arg === '--preview' ? '--start' : arg))
  for (const [key, value] of Object.entries({ ...capacity, THINKING: true })) assert.ok(f.launches[0].includes(`${key}=${value}`))
  assert.deepEqual(f.launches[0].slice(-extras.length), extras)
  assert.ok(!JSON.stringify(f.launches).includes(secret))
  await assert.rejects(f.call('delete-preset', selected), { code: 'DEPLOYMENT_LAUNCH_BUSY' })
  await assert.rejects(f.manager.lease('model-0'), { code: 'DEPLOYMENT_LAUNCH_BUSY' })
  await f.finish()
  assert.equal(f.editor.status(id).status, 'running')
  const card = await f.card()
  assert.equal(card.activeLaunchPreset, name)
  assert.equal(card.live.poolTokens, 2097152)
  assert.equal(card.live.contextWindow, 1048576)
  assert.ok(!JSON.stringify(card).includes(secret))
  assert.ok(!JSON.stringify(card).includes('--temperature'))
  const lease = await f.manager.lease('model-0')
  assert.equal(lease.model.presetMaxOutputTokens, 131072)
  assert.equal(lease.model.options['pool-tokens'], 2097152)
  assert.equal(lease.model.options.parallel, 4)
  assert.deepEqual(lease.model.laneContexts, limits)
  await assert.rejects(f.call('start-preset', { ...selected, restart: true }), { code: 'MODEL_BUSY' })
  lease.release()
  await f.manager.stop('model-0')
  await f.manager.start('model-0')
  assert.equal(f.manager.entry('model-0').loadedModel.presetMaxOutputTokens, 131072)
  assert.deepEqual(f.store.value, defaults)
  assert.deepEqual((await f.call('options')).values, options.values)
  await f.deployments.action({ id, action: 'stop' })
  await f.finish()
  assert.equal((await f.card()).activeLaunchPreset, null)
  await f.deployments.action({ id, action: 'start' })
  await f.finish()
  assert.deepEqual(f.launches.at(-1), ['fixture', id, '--start', '--'])
  const normal = f.manager.entry('model-0').loadedModel
  assert.equal(normal.presetMaxOutputTokens, undefined)
  assert.equal(normal.contextWindow, 8192)
  assert.deepEqual(normal.laneContexts, [])
  assert.equal((await f.card()).activeLaunchPreset, null)
})

test('the installed Mia compiler renders the selected settings from a pinned fixture, including output clamping',
  { skip: process.platform === 'win32' }, async t => {
    const f = fixture(t), row = f.rows[0], stage = join(f.deployments.clusterRoot, row.launchRecipe.root)
    row.remoteRoot = '/fixture/peer'
    f.savePlan()
    mkdirSync(stage)
    const binding = { id, repo: row.repo, revision: row.revision, imageId: 'pinned-image', recipeRevision: 'recipe', head: 'a', peer: 'b' }
    const types = { count: { type: 'integer', min: 1, max: 33554432 }, toggle: { type: 'boolean' }, pinned: { type: 'string', readOnly: true } }
    const fields = [...Object.keys(capacity).map(key => [key, 'count']), ['THINKING', 'toggle'], ['PORT', 'pinned'], ['API_KEY', 'pinned']]
    write(join(stage, 'localinfer-recipe.json'), { kind: row.launchRecipe.kind, binding, types, groups: [{ fields }],
      extraArgs: { '--temperature': { type: 'number', min: 0, max: 2 }, '--clamp-max-tokens': { type: 'flag' } } })
    const defaults = { HOST: '127.0.0.1', PORT: String(row.port), MODEL_DIR: row.downloadRoot, WORKER_MODEL_DIR: row.remoteRoot,
      SERVED_NAME: row.remoteModelId, CHECKPOINT_REPO: row.repo, CHECKPOINT_REVISION: row.revision, IMAGE_ID: binding.imageId,
      RECIPE_REVISION: binding.recipeRevision, HEAD_NODE: 'a', PEER_NODE: 'b', API_KEY: secret, CONTEXT: '8192', PARALLEL: '1',
      POOL_TOKENS: '8192', MAX_TOKENS: '1024', THINKING: '0' }
    f.helper = join(stage, 'launch_localinfer.sh')
    writeFileSync(f.helper, `case "$1" in --defaults|--defaults-32k) printf '%s' '${JSON.stringify(defaults)}';; *) exit 9;; esac`)
    f.editor.recipeLoader = loadMiaRecipe
    await assert.rejects(f.save({ values: { ...capacity, MAX_TOKENS: capacity.CONTEXT + 1 } }), { code: 'DEPLOYMENT_RECIPE_INVALID_PARAMETER' })
    const selected = reference((await f.save()).presets[0])
    await f.call('start-preset', selected)
    const args = [...Object.entries({ ...capacity, THINKING: 1 }).flatMap(([key, value]) => ['--set', `${key}=${value}`]), '--', ...extras]
    assert.deepEqual(f.previews[0].slice(1), [f.helper, '--preview', ...args])
    assert.deepEqual(f.launches[0].slice(1), [f.helper, '--start', ...args])
    await f.finish()
    assert.equal(f.editor.status(id).status, 'running')
    assert.equal(f.manager.entry('model-0').loadedModel.presetMaxOutputTokens, 131072)
  })

test('only an explicit clean Mia restart is allowed; failed admission never disconnects the existing service', async t => {
  const f = fixture(t), selected = reference((await f.save()).presets[0])
  const restart = () => f.call('start-preset', { ...selected, restart: true })
  for (const status of ['partial', 'unknown', 'stopped']) {
    f.status = status
    await assert.rejects(restart(), { code: 'DEPLOYMENT_RECIPE_STOP_REQUIRED' })
  }
  f.status = 'running'
  await f.manager.start('model-0')
  const loaded = f.manager.entry('model-0').loadedModel
  await assert.rejects(f.call('start-preset', selected), { code: 'DEPLOYMENT_RECIPE_STOP_REQUIRED' })
  for (const report of [{ blockers: ['MODEL_MISMATCH'] }, { cleanupRequired: true }, { downloadComplete: false },
    { error: { message: secret } }, { preflight: { ok: false } }, { warnings: ['Memory admission failed'] },
    { sidecar: { readiness: 'blocked' } }, { modelId: 'pair-b' }, { repo: 'wrong' }, { ranks: [] }]) {
    f.report = report
    await assert.rejects(restart(), error => !error.message.includes(secret))
  }
  f.report = {}
  f.plan.retiredModels = [f.rows[0]]; f.savePlan()
  await assert.rejects(restart(), { code: 'DEPLOYMENT_LAUNCH_BLOCKED' })
  f.plan.retiredModels = []; f.savePlan()
  f.deployments.children.set(id, 1)
  await assert.rejects(restart())
  f.deployments.children.clear()
  assert.deepEqual(f.launches, [])
  assert.equal(f.manager.entry('model-0').loadedModel, loaded)
  f.report = { sidecar: { readiness: 'requires-preflight' }, warnings: [
    'Vision sidecar on worker-0 · simulated --vision',
    'This image routes video_url through the sidecar in chat completions. Video discovery in /v1/models requires TensorFold to report its native sidecar decoder.',
  ] }
  await restart()
  assert.equal(f.launches.length, 1)
  assert.ok(f.launches[0].includes('--start'))
  assert.equal(f.manager.entry('model-0').loadedModel, loaded)
  await f.finish()
  assert.equal((await f.card()).activeLaunchPreset, name)
})

test('managed-rank controllers use the bound --launch-config verbatim and reject stop-first restarts', async t => {
  const f = fixture(t, { mia: false }), selected = reference((await f.save()).presets[0])
  f.status = 'running'
  for (const restart of [{}, { restart: true }]) await assert.rejects(f.call('start-preset', { ...selected, ...restart }), { code: 'DEPLOYMENT_RECIPE_STOP_REQUIRED' })
  f.status = 'stopped'
  f.report = { blockers: ['MISSING'] }
  await assert.rejects(f.call('start-preset', selected), { code: 'DEPLOYMENT_LAUNCH_BLOCKED' })
  f.report = {}
  assert.equal(f.launches.length, 0)
  await f.call('start-preset', selected)
  assert.deepEqual(f.launches[0], f.previews.at(-1).filter(arg => arg !== '--dry-run'))
  assert.deepEqual(JSON.parse(f.launches[0].at(-1)), { values: { ...capacity, THINKING: true }, extraArgs: extras })
  await f.finish()
  assert.equal((await f.card()).activeLaunchPreset, name)
  assert.equal(f.manager.entry('model-0').loadedModel.presetMaxOutputTokens, 131072)
  assert.equal(f.manager.model('model-0').contextWindow, 8192)
})

test('the recipe, controller source and selected snapshot are checked again after asynchronous rank checks', async t => {
  const f = fixture(t, { mia: false }), selected = reference((await f.save()).presets[0])
  const start = () => f.call('start-preset', selected)
  f.store.update(state => { state.deploymentLaunchProfiles['pair-b'] = structuredClone(state.deploymentLaunchProfiles[id]) })
  await assert.rejects(f.call('start-preset', { ...selected, id: 'pair-b' }), { code: 'DEPLOYMENT_LAUNCH_CHANGED' })
  f.onStatus = () => writeFileSync(f.control, '# changed externally')
  await assert.rejects(start(), { code: 'DEPLOYMENT_LAUNCH_CHANGED' })
  assert.equal((await f.call('options')).presets[0].stale, true)
  assert.equal((await f.card()).launchPresets[0].stale, true)
  await assert.rejects(f.call('load-preset', selected), { code: 'DEPLOYMENT_LAUNCH_CHANGED' })
  writeFileSync(f.control, '# pinned fixture controller')
  const entered = Promise.withResolvers(), resume = Promise.withResolvers()
  f.onStatus = () => { entered.resolve(); return resume.promise }
  const pending = start()
  await entered.promise
  await assert.rejects(f.call('delete-preset', selected), { code: 'DEPLOYMENT_BUSY' })
  f.store.update(state => { state.deploymentLaunchProfiles[id].presets[0].updatedAt = '2030-10-01T00:00:00.000Z' })
  resume.resolve()
  await assert.rejects(pending, { code: 'LAUNCH_PRESET_STALE' })
  assert.deepEqual(f.launches, [])
})

test('Mia cards detect stale presets using the existing rank check, with no extra helper calls', async t => {
  const f = fixture(t), saved = await f.save(), load = f.editor.recipeLoader
  let reads = 0
  f.editor.recipeLoader = async input => { reads++; return load(input) }
  assert.deepEqual((await f.card()).launchPresets, saved.presets)
  assert.equal(reads, 1)
  await f.deployments.model(f.rows[0], f.plan)
  assert.equal(reads, 1)
  f.source = 'adapter-v2'
  assert.equal((await f.card()).launchPresets[0].stale, true)
  assert.equal(reads, 2)
  await assert.rejects(f.call('start-preset', reference(saved.presets[0])), { code: 'DEPLOYMENT_LAUNCH_CHANGED' })
  assert.deepEqual(f.previews, [])
  assert.deepEqual(f.launches, [])
})

test('named presets follow the matching deployment through atomic removal, reopen and restore', async t => {
  const f = fixture(t), card = await f.card(), selected = reference((await f.save()).presets[0])
  const change = (action, revision) => f.deployments.action({ id, action, revision })
  await assert.rejects(change('delete', card.catalogRevision), { code: 'DEPLOYMENT_CATALOG_CHANGED' })
  await change('delete', (await f.card()).catalogRevision)
  assert.equal(f.store.value.deploymentLaunchProfiles[id], undefined)
  for (const action of ['load-preset', 'start-preset', 'delete-preset']) await assert.rejects(f.call(action, selected), { code: 'DEPLOYMENT_REMOVED' })
  const reopened = new ConfigStore({ dataDir: f.dataDir })
  assert.deepEqual(reopened.value.deploymentCatalog, f.store.value.deploymentCatalog)
  const { removedModels } = await f.deployments.snapshot()
  assert.ok(!JSON.stringify(removedModels).includes(name))
  assert.ok(!JSON.stringify(removedModels).includes(secret))
  await change('restore', removedModels[0].catalogRevision)
  const restored = await f.call('load-preset', selected)
  assert.deepEqual(restored.extraArgs, extras)
  assert.deepEqual(restored.laneContexts, limits)
  assert.equal(restored.values.POOL_TOKENS, 2097152)
  assert.deepEqual(f.launches, [])
})
