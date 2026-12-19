import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { ClusterManager } from '../lib/cluster.js'
import { ConfigStore } from '../lib/config.js'
import { planDeploymentAuto } from '../lib/deployment-auto.js'
import { DeploymentManager } from '../lib/deployments.js'
import { NinferManager } from '../lib/manager.js'

const id = 'fixture-tp2', modelId = 'registered', secret = 'not-public-fixture-key', GiB = 2 ** 30
const save = (path, value) => writeFileSync(path, JSON.stringify(value))
const hidden = value => assert.doesNotMatch(JSON.stringify(value), /not-public-fixture-key|private-command|--set|--launch-config|--temperature|--register/)
const capacity = { CONTEXT: 1048576, PARALLEL: 4, MAX_TOKENS: 131072, VISION: true }
const protections = { MIN_AVAIL_GIB: 110, FLOOR_GIB: 5, FLOOR_HARD_GIB: 4, SERVE_DIP_GIB: 2, MEMGUARD_GIB: 2.5, MEMGUARD_HARD_GIB: 1 }

// Exercise the real deployment editor, manager endpoint and ConfigStore against
// offline fixtures. No local GPU reads, SSH, network, helpers or real processes.
function fixture(t, kind = 'mia') {
  const mia = kind === 'mia', native = kind === 'native'
  const prefix = join(realpathSync(tmpdir()), 'localinfer-auto-'), root = mkdtempSync(prefix)
  const cluster = join(root, 'cluster'), state = join(cluster, 'deployment-state')
  mkdirSync(state, { recursive: true })
  const script = join(cluster, 'deployment_control.py'), install = join(cluster, 'install.json')
  const image = 'sha256:' + '7'.repeat(64)
  const receipt = { installedOnBoth: true, image: { id: image }, recipeRevision: 'revision-a',
    verification: { bothNodesImageVerified: true, wholeModelInferencePassed: true,
      verifiedProfile: { context: 32768, poolTokens: 32768, parallel: 4, defaultMaxTokens: 4096, vision: false, sessions: false } } }
  writeFileSync(script, '# isolated fixture')
  writeFileSync(join(root, 'weight'), 'x')
  save(install, receipt)
  save(join(state, `${id}.json`), { id, sha256Verified: true, bytesDone: 1, filesDone: 1 })
  const row = { id, backendId: 'tensorfold', engine: 'TensorFold TP2', repo: 'fixture/repo', revision: 'r1',
    endpoint: 'http://127.0.0.1:18320', remoteModelId: 'served', port: 18320, nodeIds: ['local', 'peer'],
    contextWindow: mia ? 32768 : 262144, downloadRoot: root, files: [{ path: 'weight', size: 1 }],
    modelCapabilities: { contextWindow: 1048576, parallel: native || mia ? 4 : 16,
      defaultMaxTokens: 131072, inputModalities: ['text', 'image', 'video'] },
    ...(mia && { lifecycleBackend: 'external-endpoint', launchRecipe: { kind: 'mia-tensorfold-tp2', root: 'pinned' } }) }
  const plan = { version: 1, models: [row], topology: { nodes: row.nodeIds.map((id, rank) => ({ id, hostname: 'host-' + rank,
    aliases: ['alias-' + rank], memoryAvailableBytes: 1000 * GiB, observedAt: '2020-01-01' })) },
    modelUpgradeTargets: { [id]: { runtimeInstallRecord: install, imageId: image } } }
  save(join(cluster, 'deployment-plan.json'), plan)
  const store = new ConfigStore({ dataDir: join(root, 'config') })
  store.update(config => {
    const nodeId = 'deployment-' + id
    config.nodes.push({ id: nodeId, kind: 'endpoint', enabled: true, apiKey: secret, baseURL: row.endpoint })
    config.models.push({ id: modelId, enabled: true, nodeId, deploymentId: id, connectMode: 'endpoint',
      engineType: 'tensorfold', baseUrl: row.endpoint, remoteModelId: row.remoteModelId, apiKey: secret,
      port: 19110, contextWindow: 8192, options: { context: 8192, parallel: 1, 'pool-tokens': 9876543 },
      laneContexts: [1024], inputModalities: mia ? ['text'] : ['text', 'image'], env: {}, extraArgs: [],
      sourcePath: '', artifactPath: '', draftPath: '' })
    config.deploymentLaunchProfiles = { [id]: { values: { CONTEXT: 55555555, PARALLEL: 99, POOL_TOKENS: 99999999,
      VISION: false, MAX_TOKENS: 55555555, FLOOR_GIB: 1 }, extraArgs: ['--temperature', '0.1'], laneContexts: [500],
      presets: [{ name: 'manual', updatedAt: '2026-12-10T00:00:00.000Z', values: { CONTEXT: 33333333 } }] } }
  })
  const f = { manager: null, store, receipt, install, script, row, plan, calls: [], launches: [], probes: [],
    state: 'stopped', available: [110.8, 118], report: {}, stopCalls: 0, clock: 5000, source: 'a',
    defaults: { ...capacity, API_KEY: secret, ...(mia ? { ...protections, SESSIONS: true, SESSION_RAM_MIB: 256,
      POOL_TOKENS: 2097152, KV_SPLIT: false, IMAGE_ID: image, RECIPE_REVISION: 'revision-a' }
      : { PARALLEL: native ? 4 : 16, TENSORFOLD_MEMORY_RESERVE_GIB: native ? 14.5 : 10 }) } }
  const manager = f.manager = new NinferManager({ store, hardwareProbe: async () => { throw new Error('no GPU access') },
    fetchImpl: async url => {
      assert.equal(url, row.endpoint + '/v1/models')
      return { ok: true, text: async () => JSON.stringify({ data: [{ id: row.remoteModelId, ...f.advertised }] }) }
    } })
  t.after(async () => {
    await manager.close()
    assert.equal(realpathSync(root), resolve(root))
    assert.ok(root.startsWith(prefix))
    rmSync(root, { recursive: true, force: true })
  })
  const stop = manager.stop.bind(manager)
  manager.stop = (...args) => { f.stopCalls++; return stop(...args) }
  manager.cluster = {
    node: id => ({ id, kind: id === 'local' ? 'local' : 'ssh', enabled: true, apiKey: secret, baseURL: row.endpoint }),
    probeNode: async node => {
      const rank = row.nodeIds.indexOf(node.id)
      if (rank) { assert.equal(node.baseURL, ''); assert.equal(node.apiKey, '') }
      f.probes.push(node.id)
      return { health: { status: rank && f.offline ? 'offline' : 'healthy' }, hardware: { hostname: 'host-' + rank,
        physicalNodeId: f.sameHost ? 'alias' : 'physical-' + rank, memoryKind: 'unified', memoryTotalBytes: 121 * GiB,
        memoryAvailableBytes: Math.floor(f.available[rank] * GiB), observedAt: new Date(Date.now() + (rank ? f.clock : 0)).toISOString() } }
    },
    probe: async () => {}, isRemote: () => false,
    list: () => [{ id: 'deployment-' + id, baseURL: row.endpoint, models: [{ id: row.remoteModelId }],
      health: { status: f.state === 'running' || f.healthy ? 'healthy' : 'offline', checkedAt: new Date().toISOString() } }],
  }
  const tuning = () => ({ defaults: { ...f.defaults }, fields: Object.entries(f.defaults).map(([key, value]) =>
    ({ key, type: typeof value === 'number' ? 'number' : typeof value, readOnly: typeof value === 'string' && key !== 'CONTEXT' })),
    contextMode: native ? 'auto' : 'fixed', context: 1048576, contextMax: 1048576 })
  const execImpl = async (_program, args) => {
    const ranks = row.nodeIds.map((nodeId, rank) => ({ rank, host: mia ? 'host-' + rank : 'alias-' + rank,
      status: f.state === 'partial' ? rank ? 'running' : 'stopped' : f.state, nodeId, imageId: image, argv: ['private-command', image] }))
    if (args.includes(mia ? '--status' : 'rank-status')) return { stdout: JSON.stringify({ status: f.state, ranks,
      ...(f.activeSidecar && { sidecar: { status: 'running', host: 'host-0' } }) }) }
    assert.ok(args.includes(mia ? '--preview' : '--dry-run'))
    const tuned = mia || args.includes('--launch-config')
    const values = tuned ? JSON.parse(args.at(-1)).values : {}, effective = { ...f.defaults, ...values }
    if (tuned) { f.calls.push(args); await f.previewHook?.() }
    const details = { context: native ? 1048576 : effective.CONTEXT, parallel: effective.PARALLEL,
      defaultMaxTokens: effective.MAX_TOKENS, vision: effective.VISION, poolTokens: effective.POOL_TOKENS }
    // The actual GLM/Qwen dry run is worker-first, without numeric rank IDs.
    const report = { dryRun: true, modelId: id, repo: row.repo, revision: row.revision,
      ranks: mia ? ranks : ranks.map(({ host, argv }) => ({ node: host, argv })).reverse(),
      ...(mia ? { ...details, ...(details.vision && { sidecar: { host: 'host-0', imageId: image, readiness: 'requires-preflight' },
        warnings: [`Vision sidecar on host-0 · private-command ${secret}`] }) }
        : { launchTuning: { ...tuning(), ...details }, requiredMemoryGiBPerNode: native ? 110 : 62 + Math.ceil(40 * details.context / 1048576),
          policy: { automaticContextRefit: native, existingServicesStopped: false }, warnings: [secret] }),
      ...(tuned ? f.report : f.base) }
    return { stdout: JSON.stringify(report) }
  }
  const deployments = f.deployments = manager.deployments = new DeploymentManager({ root, manager, execImpl })
  const editor = f.editor = deployments.launchEditor
  if (mia) editor.recipeLoader = async () => ({ ...tuning(), sourceFingerprint: f.source,
    lifecycle: { statusArgv: ['fixture', '--status'], stopArgv: ['fixture', '--stop'] },
    compile(values, extraArgs) {
      const args = JSON.stringify({ values, extraArgs })
      return { argv: ['fixture', '--start', args], previewArgv: ['fixture', '--preview', args], env: {}, cwd: root,
        context: values.CONTEXT, parallel: values.PARALLEL, poolTokens: values.POOL_TOKENS, vision: values.VISION,
        defaultMaxTokens: values.MAX_TOKENS }
    } })
  editor.spawn = (program, args) => {
    f.launches.push(args)
    const child = new EventEmitter()
    child.unref = () => {}
    queueMicrotask(() => child.emit('spawn'))
    f.finish = async (code = 0) => {
      if (!code) f.state = 'running'
      child.emit('exit', code, null)
      await new Promise(resolve => setImmediate(resolve))
    }
    return child
  }
  f.preview = () => editor.action({ id, action: 'preview-auto' })
  f.start = () => editor.action({ id, action: 'start-auto' })
  f.card = () => deployments.model(row, plan, { force: true })
  return f
}

test('Mia text uses the receipt near the gate, ignores arbitrary manual overrides and stays transient after connection', async t => {
  const f = fixture(t), original = structuredClone(f.store.value)
  assert.equal((await f.card()).launchAuto, true)
  f.editor.previews.set(id, { fingerprint: 'manual' })
  const preview = await f.preview()
  assert.deepEqual(preview.values, { ...protections, CONTEXT: 32768, POOL_TOKENS: 32768, PARALLEL: 4, MAX_TOKENS: 4096, VISION: false, SESSIONS: false })
  assert.match(preview.reasons.join(''), /纯文本/)
  assert.match(preview.reasons.join(''), /Rank 1 118/)
  assert.equal(preview.memory.source, 'mia')
  assert.deepEqual(preview.memory.ranks.map(r => [r.rank, r.availableGiB, r.requiredGiB, r.shortfallGiB]),
    [[0, Math.floor(110.8 * GiB) / GiB, 110, 0], [1, 118, 110, 0]])
  assert.ok(preview.memory.ranks.every(r => Number.isFinite(Date.parse(r.observedAt))))
  assert.equal(f.editor.previews.get(id).fingerprint, 'manual')
  assert.equal(f.editor.jobs.size, 0)
  assert.equal(f.launches.length, 0)
  assert.equal(f.manager.runtime.size, 0)
  const started = await f.start()
  const observedAt = started.plan.memory.ranks.map(r => r.observedAt)
  assert.ok(observedAt.every((at, i) => Date.parse(at) >= Date.parse(preview.memory.ranks[i].observedAt)))
  assert.deepEqual(started, { id, ok: true, status: 'starting', plan: { ...preview, memory: { ...preview.memory,
    ranks: preview.memory.ranks.map((r, i) => ({ ...r, observedAt: observedAt[i] })) } } })
  assert.deepEqual(f.editor.status(id).capacity, { CONTEXT: 32768, PARALLEL: 4, POOL_TOKENS: 32768, MAX_TOKENS: 4096, VISION: false })
  assert.equal((await f.card()).activeLaunchMode, 'auto')
  assert.equal((await f.card()).activeLaunchPreset, null)
  assert.deepEqual(f.launches[0], f.calls.at(-1).map(arg => arg === '--preview' ? '--start' : arg))
  assert.deepEqual(JSON.parse(f.launches[0].at(-1)), { values: preview.values, extraArgs: [] })
  await f.finish()
  const card = await f.card()
  assert.equal(card.activeLaunchMode, 'auto')
  assert.equal(card.launchJob.status, 'running')
  assert.equal(card.live.contextWindow, 32768)
  assert.equal(f.stopCalls, 0)
  const lease = await f.manager.lease(modelId)
  assert.deepEqual(lease.model.laneContexts, [])
  assert.equal(lease.model.options['pool-tokens'], 32768)
  assert.equal(lease.model.presetMaxOutputTokens, 4096)
  lease.release()
  assert.deepEqual(f.store.value, original)
  hidden([started, card.launchJob, f.launches])
  f.state = 'stopped'
  assert.equal((await f.card()).activeLaunchMode, null)
})

test('Auto never lowers a saved guard, cannot disable requested vision and prices its sidecar only on the head', async t => {
  const f = fixture(t)
  f.store.update(config => {
    config.models[0].inputModalities = ['text', 'image', 'video']
    config.deploymentLaunchProfiles[id].values.FLOOR_GIB = 7
  })
  f.available = [115, 121]
  const blocked = await f.preview()
  assert.match(blocked.blocked, /Rank 0.*GiB/)
  assert.equal(blocked.memory.ranks[0].visionGiB, 6)
  assert.equal(blocked.memory.ranks[1].visionGiB, 0)
  assert.equal(blocked.memory.ranks[0].reserveGiB, 7)
  assert.ok(blocked.memory.ranks[0].shortfallGiB > 0)
  assert.equal(blocked.memory.ranks[1].shortfallGiB, 0)
  await assert.rejects(f.start(), { code: 'DEPLOYMENT_LAUNCH_BLOCKED' })
  assert.equal(f.launches.length, 0)
  f.available = [121, 115]
  const fit = await f.preview()
  assert.equal(fit.values.VISION, true)
  assert.equal(fit.values.FLOOR_GIB, 7)
  assert.match(fit.reasons.join(''), /6 GiB/)
  hidden(fit)
  for (const report of [{ sidecar: null }, { sidecar: { readiness: 'blocked' } }, { warnings: [secret] }, { assets: { ok: false } },
    { ranks: [] }, { modelId: 'different' }, { vision: false }, { preflight: { ok: false } }]) {
    f.report = report
    const preview = await f.preview()
    assert.ok(preview.blocked)
    hidden(preview)
    await assert.rejects(f.start(), error => !error.message.includes(secret))
  }
  assert.equal(f.launches.length, 0)
})

test('real node-probe contract with an offline SSH runner and a 198 GiB body uses no runtime, API or Engram capacity as headroom', async t => {
  const f = fixture(t)
  f.store.update(config => { config.nodes.push({ id: 'peer', kind: 'ssh', host: 'peer.example', baseURL: 'http://127.0.0.1:19112', apiKey: secret }) })
  const hardware = rank => ({ hostname: 'host-' + rank, physicalNodeId: 'machine-' + rank, memoryKind: 'unified',
    memoryTotalBytes: 121 * GiB, memoryAvailableBytes: Math.floor(f.available[rank] * GiB), observedAt: new Date().toISOString() })
  const requests = []
  const cluster = new ClusterManager({ store: f.store, hardwareInfo: async () => hardware(0),
    sshRunner: async invocation => {
      requests.push(JSON.parse(invocation.input))
      return { stdout: JSON.stringify({ ok: true, hardware: hardware(1) }) }
    }, fetchImpl: async () => { throw new Error('unexpected endpoint request') } })
  const pair = { ranks: [{ host: 'host-0' }, { host: 'host-1' }] }
  const recipe = await f.editor.recipeLoader()
  const input = { manager: { cluster }, mode: 'mia', spec: { nodeIds: f.row.nodeIds }, pair, profile: f.store.value.models[0],
    row: { ...f.row, files: [{ size: 212950925959 }] }, recipe, saved: {}, installation: f.receipt,
    plan: { ...f.plan, downloadAssets: [{ bytesTotal: 203080551181 }] } }
  const result = { reasons: [], warnings: [] }
  const preview = async values => ({ report: { dryRun: true, context: values.CONTEXT, poolTokens: values.POOL_TOKENS,
    defaultMaxTokens: values.MAX_TOKENS, vision: values.VISION, parallel: values.PARALLEL,
    ranks: pair.ranks.map(({ host }, rank) => ({ host, rank, imageId: recipe.defaults.IMAGE_ID })) } })
  await planDeploymentAuto(input, result, preview)
  assert.equal(result.values.CONTEXT, 32768)
  assert.match(result.reasons.join(''), /99\.50 GiB/)
  assert.deepEqual(requests.map(request => request.action), ['probe'])
  assert.equal(cluster.cache.size, 0)
  input.saved.values = { FLOOR_GIB: 9 }
  await assert.rejects(planDeploymentAuto(input, { reasons: [], warnings: [] }, preview), /Rank 0.*GiB.*112/)
})

test('GLM uses native fitting and reports only verified runtime capacity without importing or updating the endpoint', async t => {
  const f = fixture(t, 'native'), original = structuredClone(f.store.value)
  const preview = await f.preview()
  assert.equal(preview.values.CONTEXT, 'auto')
  assert.equal(preview.values.PARALLEL, 1)
  assert.equal(preview.memory.source, 'controller')
  assert.deepEqual(preview.memory.ranks.map(r => r.requiredGiB), [110, 110])
  assert.deepEqual(Object.keys(preview.memory.ranks[0]).sort(), ['availableGiB', 'observedAt', 'rank', 'requiredGiB', 'shortfallGiB'])
  f.defaults.CONTEXT = 'auto'
  f.available = [118, 119]
  const started = await f.start()
  assert.equal(started.plan.values.CONTEXT, 'auto')
  assert.equal(started.plan.values.PARALLEL, 4)
  assert.deepEqual(f.launches[0], f.calls.at(-1).filter(arg => arg !== '--dry-run'))
  assert.ok(!f.launches[0].includes('--register'))
  assert.equal(JSON.parse(f.launches[0].at(-1)).values.CONTEXT, 'auto')
  f.deployments.controllerLaunchSettings = () => ({ context: 65536, parallel: 4 })
  await f.finish()
  assert.equal(f.editor.status(id).status, 'running')
  const loaded = f.manager.entry(modelId).loadedModel
  assert.equal(loaded.contextWindow, 65536)
  assert.equal(loaded.presetMaxOutputTokens, 65536)
  assert.equal(loaded.options['pool-tokens'], undefined)
  assert.equal(f.stopCalls, 0)
  assert.deepEqual(f.store.value, original)
  hidden([preview, started])
  assert.doesNotMatch(JSON.stringify(f.launches), /not-public-fixture-key|--temperature|--register/)
})

test('Qwen caps at native context and tries only controller-priced capacities fitting the weakest rank', async t => {
  const f = fixture(t, 'sized')
  const preview = await f.preview()
  assert.equal(preview.values.CONTEXT, 262144)
  assert.equal(preview.values.PARALLEL, 4)
  f.available[1] = 70
  const started = await f.start()
  assert.equal(started.plan.values.CONTEXT, 131072)
  assert.deepEqual(started.plan.memory.ranks.map(r => r.requiredGiB), [67, 67], 'presents the final controller-priced candidate, not the rejected wider one')
  assert.equal(started.plan.values.PARALLEL, 2)
  assert.equal(started.plan.values.MAX_TOKENS, 65536)
  assert.equal(started.plan.values.VISION, true)
  assert.deepEqual(f.launches[0], f.calls.at(-1).filter(arg => arg !== '--dry-run'))
  assert.deepEqual(JSON.parse(f.launches[0].at(-1)), { values: started.plan.values, extraArgs: [] })
  assert.equal(f.launches.length, 1)
  assert.equal(f.probes.filter(id => id === 'peer').length, 3)
  hidden([preview, started])
  assert.doesNotMatch(JSON.stringify(f.launches), /not-public-fixture-key|--temperature|--register/)
  await f.finish(1)
  assert.equal((await f.card()).activeLaunchMode, null)
  assert.equal(f.stopCalls, 0)
})

test('missing, offline, aliased or stale measurements fail closed; cached topology totals are never used', async t => {
  const f = fixture(t)
  for (const patch of [{ clock: -35000 }, { clock: 35000 }, { sameHost: true }, { offline: true },
    { available: [120, NaN] }, { available: [121, 109.8] }]) {
    Object.assign(f, { clock: 0, available: [120, 120], offline: false, sameHost: false }, patch)
    const preview = await f.preview()
    assert.ok(preview.blocked)
    if (!patch.available || !Number.isFinite(patch.available[1])) assert.equal(preview.memory, undefined)
    hidden(preview)
    await assert.rejects(f.start(), { code: 'DEPLOYMENT_LAUNCH_BLOCKED' })
  }
  assert.match((await f.preview()).blocked, /Rank 1.*109.80 GiB.*110.00 GiB/)
  assert.deepEqual(f.launches, [])
  assert.deepEqual(f.calls, [])
})

test('auto requests cannot carry edits, stale selections, an implicit restart, or bypass existing ownership', async t => {
  const f = fixture(t)
  for (const action of ['preview-auto', 'start-auto']) {
    for (const patch of [{ restart: true }, { name: 'manual' }, { values: {} }, { extraArgs: [] }, { argv: [] }, { fingerprint: 'old' }]) {
      await assert.rejects(f.editor.action({ id, action, ...patch }), { status: 400 })
    }
  }
  for (const status of ['running', 'partial', 'unknown']) {
    f.state = status
    await assert.rejects(f.start(), { code: 'DEPLOYMENT_RECIPE_STOP_REQUIRED' })
  }
  f.state = 'stopped'; f.healthy = true
  await assert.rejects(f.start())
  f.healthy = false; f.activeSidecar = true
  await assert.rejects(f.start())
  f.activeSidecar = false
  f.manager.entry(modelId).inflight = 1
  await assert.rejects(f.start())
  f.manager.entry(modelId).inflight = 0
  f.store.update(config => { config.models[0].enabled = false })
  await assert.rejects(f.start())
  assert.deepEqual(f.launches, [])
  assert.equal(f.stopCalls, 0)
})

test('recheck after preview rejects capacity drops, a new running rank, stale receipt, binding or recipe', async t => {
  const f = fixture(t)
  f.previewHook = () => { f.available[1] = 90 }
  await assert.rejects(f.start(), /Rank 1.*GiB/)
  f.available[1] = 117
  f.previewHook = () => { f.state = 'partial' }
  await assert.rejects(f.start(), { code: 'DEPLOYMENT_RECIPE_STOP_REQUIRED' })
  f.state = 'stopped'
  f.previewHook = () => { f.source = 'b' }
  await assert.rejects(f.start(), { code: 'DEPLOYMENT_LAUNCH_CHANGED' })
  f.previewHook = () => { save(f.install, { ...f.receipt, image: { id: 'different' } }) }
  await assert.rejects(f.start(), { code: 'DEPLOYMENT_LAUNCH_CHANGED' })
  assert.ok((await f.preview()).blocked)
  save(f.install, f.receipt)
  f.previewHook = () => { f.store.update(config => { config.models[0].enabled = false }) }
  await assert.rejects(f.start(), { code: 'DEPLOYMENT_LAUNCH_CHANGED' })
  assert.deepEqual(f.launches, [])
  assert.equal(f.stopCalls, 0)
})

test('generic fixed or unpriced controllers explain manual fallback; a tuned preview cannot drop the gate', async t => {
  const f = fixture(t, 'sized')
  for (const base of [{ launchTuning: null }, { requiredMemoryGiBPerNode: null }]) {
    f.base = base
    assert.equal((await f.card()).launchAuto, false)
    const preview = await f.preview()
    assert.equal(preview.supported, false)
    assert.match(preview.blocked, /手动/)
    await assert.rejects(f.start())
  }
  f.base = {}
  for (const report of [{ requiredMemoryGiBPerNode: null }, { policy: { existingServicesStopped: true } },
    { cleanupRequired: true }, { downloadComplete: false }, { blockers: ['MISSING'] }, { memoryPreflight: { ok: false } },
    { ranks: ['alias-1', 'alias-0'].map(node => ({ node, argv: ['private-command', 'different-image'] })) }]) {
    f.report = report
    await assert.rejects(f.start())
  }
  assert.deepEqual(f.launches, [])
})
