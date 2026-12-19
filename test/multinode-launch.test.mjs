import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { deploymentFingerprint, DeploymentManager } from '../lib/deployments.js'
import { isDeploymentEndpoint } from '../lib/deployment-model-defaults.js'
import { formatLaunchScript } from '../lib/launch-script.js'
import { loadMiaRecipe } from '../lib/mia-deployment-recipe.js'

function scratch(t) {
  const prefix = join(realpathSync(tmpdir()), 'localinfer-ranks-')
  const root = mkdtempSync(prefix)
  t.after(() => {
    assert.equal(realpathSync(root), resolve(root))
    assert.ok(root.startsWith(prefix))
    rmSync(root, { recursive: true, force: true })
  })
  return root
}

const saveJSON = (path, value) => writeFileSync(path, JSON.stringify(value))
const finished = () => new Promise(resolve => setImmediate(resolve))

function fixture(t, count = 4) {
  const root = scratch(t), cluster = join(root, 'cluster'), state = join(cluster, 'deployment-state')
  mkdirSync(state, { recursive: true })
  const script = join(cluster, 'deployment_control.py')
  writeFileSync(script, '# controller fixture')
  writeFileSync(join(root, 'weight'), '1')
  const id = 'custom-server', baseUrl = 'https://[2001:db8::1]:8443/tenant', remoteModelId = 'org/actual-id'
  const row = { id, repo: 'example/model', revision: 'r1', lifecycleBackend: 'managed-ranks', rankCount: count,
    nodeIds: Array.from({ length: count }, (_, rank) => `node-${rank}`), endpoint: baseUrl + '/v1/', remoteModelId,
    backendId: 'vllm', contextWindow: 2048, downloadRoot: root, files: [{ path: 'weight', size: 1 }] }
  const plan = { version: 1, policy: { family: 'IPv4' }, models: [row] }
  const save = () => saveJSON(join(cluster, 'deployment-plan.json'), plan)
  save()
  saveJSON(join(state, id + '.json'), { id, status: 'downloaded', sha256Verified: true, bytesDone: 1, filesDone: 1 })
  const model = { id: 'profile', deploymentId: id, nodeId: 'deployment-' + id, baseUrl, remoteModelId,
    enabled: true, options: {}, connectMode: 'endpoint' }
  const calls = [], launches = [], events = [], nodes = []
  const store = { value: { models: [model] }, update(fn) { fn(this.value) } }
  const owner = { config: store.value, store, model: () => model, entry: () => ({ inflight: 0 }), log() {},
    cluster: { list: () => nodes, probe: async () => {} },
    discoverEndpoint: async () => ({ models: [{ id: remoteModelId }] }),
    stop: async () => events.push('disconnected'), start: async () => events.push('connected') }
  const status = (...states) => ({ status: new Set(states).size === 1 ? states[0] : 'partial',
    ranks: states.map((status, rank) => ({ rank, status, host: `host-${rank}` })).reverse() })
  const uniform = value => status(...Array(count).fill(value))
  const tuning = { fields: [{ key: 'CONTEXT', type: 'integer' }, { key: 'PORT', readOnly: true }],
    defaults: { CONTEXT: 2048, PORT: 8443 }, extraArgFlags: ['--temperature'] }
  const commands = row.nodeIds.map((nodeId, rank) => ({ rank, nodeId, argv: ['worker', '--rank', String(rank)] })).reverse()
  const control = { report: uniform('stopped'), dry: { dryRun: true, modelId: id, repo: row.repo, revision: row.revision,
    downloadComplete: true, ranks: commands, launchTuning: tuning } }
  const execImpl = async (program, args, options) => {
    calls.push({ program, args, options })
    if (args[2] === 'rank-status') return { stdout: JSON.stringify(control.report) }
    assert.ok(args.includes('--dry-run'))
    const result = structuredClone(control.dry)
    if (args.includes('--launch-config')) control.tuned?.(result)
    return { stdout: JSON.stringify(result) }
  }
  const manager = new DeploymentManager({ root, manager: owner, execImpl }), editor = manager.launchEditor
  editor.spawn = (program, args, options) => {
    launches.push({ program, args, options })
    const child = new EventEmitter()
    child.unref = () => {}
    queueMicrotask(() => child.emit('spawn'))
    setImmediate(() => {
      control.report = control.after ?? uniform(args[2] === 'stop' ? 'stopped' : 'running')
      child.emit('exit', 0, null)
    })
    return child
  }
  const inspect = async () => (await manager.model(row, plan, { force: true }))
  const action = action => manager.action({ id, action })
  const review = async () => {
    const { revision, values } = await editor.action({ id, action: 'options' })
    return editor.action({ id, action: 'preview', revision, values, extraArgs: [], laneContexts: [] })
  }
  return { root, cluster, script, state, row, id, plan, model, save, editor, manager, action, inspect, review,
    control, calls, launches, events, nodes, status, uniform }
}

test('all ranks use one reviewed launch, normalized IPv6 binding and ordered node IDs', async t => {
  const f = fixture(t), { id, editor, control } = f
  const snapshot = (await f.manager.snapshot()).models[0]
  assert.equal(snapshot.rankCount, 4)
  assert.equal(snapshot.managedRanks, true)
  assert.equal(snapshot.backendId, 'vllm')
  assert.deepEqual(snapshot.pair.ranks.map(rank => rank.nodeId), f.row.nodeIds)
  assert.deepEqual(snapshot.actions, ['start'])
  assert.equal(isDeploymentEndpoint({ ...f.row, modelCapabilities: {} }, f.model), true)
  const initial = await editor.action({ action: 'options', id })
  const draft = { id, revision: initial.revision, values: { ...initial.values, CONTEXT: 1024 },
    extraArgs: ['--temperature', '0.5'], laneContexts: [] }
  const saved = await editor.action({ ...draft, action: 'save' })
  const preview = await editor.action({ ...draft, action: 'preview', revision: saved.revision })
  assert.deepEqual(preview.ranks.map(rank => rank.rank), [0, 1, 2, 3])
  assert.equal(preview.ranks[3].command, 'worker --rank 3')
  await editor.action({ id, action: 'start', fingerprint: preview.fingerprint })
  await finished()
  const launch = f.launches[0]
  assert.equal(launch.args[1], f.script)
  assert.equal(formatLaunchScript([launch.program, ...launch.args]), preview.command)
  assert.deepEqual(f.calls.find(call => call.args.includes('--launch-config')).args.filter(arg => arg !== '--dry-run'), launch.args)
  assert.equal(launch.options.env.NINFER_IPV6_ONLY, process.env.NINFER_IPV6_ONLY)
  assert.equal(f.model.contextWindow, 1024)
  assert.equal(editor.status(id).status, 'running')
  assert.deepEqual(f.events, ['disconnected', 'connected'])
  control.report = f.status('running', 'stopped', 'running', 'stopped')
  assert.deepEqual((await f.inspect()).actions, ['stop'])
  await f.action('stop')
  await finished()
  assert.equal(editor.status(id).status, 'stopped')
  assert.deepEqual(f.events, ['disconnected', 'connected', 'disconnected'])
})

test('a fixed controller can declare the count, and a successful exit still requires every rank', async t => {
  const f = fixture(t, 3)
  delete f.row.rankCount
  delete f.row.nodeIds
  delete f.row.lifecycleBackend
  delete f.control.dry.launchTuning
  f.control.dry.rankCount = 3
  f.save()
  assert.equal((await f.inspect()).rankCount, 3)
  const options = await f.editor.action({ id: f.id, action: 'options' })
  assert.equal(options.editable, false)
  assert.equal(options.ranks.length, 3)
  f.control.after = f.status('running', 'running', 'stopped')
  await f.action('start')
  await finished()
  assert.equal(f.launches[0].args.includes('--launch-config'), false)
  assert.equal(formatLaunchScript([f.launches[0].program, ...f.launches[0].args]), options.command)
  assert.equal(f.editor.status(f.id).status, 'error')
  assert.deepEqual(f.events, [])
  await f.action('stop')
  await finished()
  assert.equal(f.editor.status(f.id).status, 'error')
  assert.deepEqual(f.events, [])
})

test('a controller can declare managed ranks using its complete dry-run list', async t => {
  const f = fixture(t, 3)
  delete f.row.rankCount
  delete f.row.nodeIds
  delete f.row.lifecycleBackend
  f.control.dry.managedRanks = true
  f.save()
  assert.equal((await f.inspect()).rankCount, 3)
  f.control.report = f.status('stopped', 'stopped')
  assert.equal((await f.inspect()).pair.status, 'unknown')
  await assert.rejects(f.action('start'))
  assert.deepEqual(f.launches, [])
})

test('controller blockers allow inspection but prevent both saved and reviewed starts', async t => {
  const f = fixture(t, 3)
  f.control.tuned = data => { data.blockers = ['UNAVAILABLE'] }
  const preview = await f.review()
  assert.ok(preview.warnings.length)
  await assert.rejects(f.editor.action({ id: f.id, action: 'start', fingerprint: preview.fingerprint }), { code: 'DEPLOYMENT_LAUNCH_BLOCKED' })
  await assert.rejects(f.action('start'), { code: 'DEPLOYMENT_LAUNCH_BLOCKED' })
  f.control.dry.launchTuning = null
  f.row.modelCapabilities = { inputModalities: ['text'] }
  f.control.dry.productionBindingReady = false
  f.save()
  const item = await f.inspect()
  assert.equal(item.runtime.bindingStatus, 'pending')
  assert.equal(item.actions.includes('start'), false)
  assert.deepEqual(f.launches, [])
})

test('only a verified target with automatic provisioning can resolve NOT_PROVISIONED', async t => {
  const f = fixture(t, 3)
  f.control.dry.blockers = ['NOT_PROVISIONED']
  f.control.dry.revision = 'stale'
  await assert.rejects(f.action('start'))
  f.control.dry.revision = f.row.revision
  f.control.dry.blockers.push('CHECKPOINT_MISMATCH')
  await assert.rejects(f.action('start'))
  f.control.dry.blockers.pop()
  await f.action('start')
  await finished()
  assert.equal(f.launches.length, 1)
  assert.ok(f.launches[0].args.includes('--provision-if-needed'))
})

test('the legacy prepare-before-stop adapter cannot bypass retired checkpoints or missing weights', async t => {
  const f = fixture(t, 2)
  f.row.lifecycleBackend = 'external-endpoint'
  f.row.launchRecipe = { kind: 'mia-tensorfold-tp2', root: 'operator-stage' }
  const install = join(f.cluster, 'runtime.json')
  saveJSON(install, { installedOnBoth: true, image: { id: 'verified-image' } })
  f.plan.modelUpgradeTargets = { [f.id]: { runtimeInstallRecord: install, imageId: 'verified-image' } }
  f.save()
  f.editor.recipeLoader = async () => ({ fields: [], defaults: {}, lifecycle: { statusArgv: ['fixture', 'adapter', 'rank-status'] },
    compile: () => ({ argv: ['fixture', 'adapter', 'start'], previewArgv: ['fixture', 'adapter', 'preview'] }) })
  f.manager.exec = async (program, args) => ({ stdout: JSON.stringify(args.includes('rank-status') ? f.uniform('running') : f.control.dry) })
  const { fingerprint } = await f.review()
  const start = () => f.editor.action({ id: f.id, action: 'start', fingerprint })
  f.plan.retiredModels = [f.row]
  f.save()
  await assert.rejects(start(), { code: 'DEPLOYMENT_LAUNCH_BLOCKED' })
  f.plan.retiredModels = []
  f.save()
  writeFileSync(join(f.root, 'weight'), 'invalid')
  await assert.rejects(start(), { code: 'DEPLOYMENT_LAUNCH_BLOCKED' })
  assert.deepEqual(f.launches, [])
  writeFileSync(join(f.root, 'weight'), '1')
  await start()
  await finished()
  assert.equal(f.editor.status(f.id).status, 'running')
})

test('status never shrinks or renumbers the declared group, and an incomplete state blocks both APIs', async t => {
  const f = fixture(t, 3), { fingerprint } = await f.review()
  const valid = f.uniform('stopped'), [a, b, c] = valid.ranks
  for (const report of [
    { ...valid, ranks: [a, b] }, { ...valid, ranks: [a, a, c] }, { ...valid, ranks: [a, b, { ...c, rank: -1 }] },
    { ...valid, rankCount: 2 }, { ...valid, modelId: 'wrong' }, { ...valid, status: 'running' }, { ...valid, status: 'partial' },
    { ...valid, ranks: [a, b, { ...c, host: '' }] }, { ...valid, ranks: [a, b, { ...c, nodeId: 'different' }] },
    { ...valid, ranks: [a, b, { ...c, status: 'unknown' }] }, { ...valid, sidecar: { host: 'proxy', status: 'running' } },
  ]) {
    f.control.report = report
    const item = await f.inspect()
    assert.equal(item.pair.status, 'unknown')
    assert.deepEqual(item.actions, [])
    assert.equal(item.canDelete, false)
    await assert.rejects(f.action('start'))
    await assert.rejects(f.action('stop'))
    await assert.rejects(f.editor.action({ id: f.id, action: 'start', fingerprint }), { code: 'DEPLOYMENT_RECIPE_STOP_REQUIRED' })
  }
  assert.deepEqual(f.launches, [])
})

test('a partially running group cannot inherit a healthy API, test permission or prior acceptance', async t => {
  const f = fixture(t, 3), preview = await f.review()
  f.nodes.push({ id: f.model.nodeId, baseURL: f.model.baseUrl, health: { status: 'healthy', checkedAt: new Date().toISOString() },
    models: [{ id: f.model.remoteModelId }] })
  saveJSON(join(f.state, f.id + '-runtime.json'), { status: 'running', planFingerprint: deploymentFingerprint(f.row),
    startedAt: '2025-01-01', acceptance: { status: 'passed', checkedAt: '2025-02-01' } })
  f.control.report = f.status('running', 'running', 'stopped')
  const item = await f.inspect()
  assert.equal(item.status, 'partial')
  assert.equal(item.live.endpointHealthy, false)
  assert.equal(item.runtime.currentAcceptance, undefined)
  assert.deepEqual(item.actions, ['stop'])
  await assert.rejects(f.editor.action({ id: f.id, action: 'start', fingerprint: preview.fingerprint }))
  await assert.rejects(f.action('start'))
  await assert.rejects(f.action('test'))
  assert.deepEqual(f.launches, [])
})

test('preview and start reject missing, ambiguous, changed or incorrectly bound rank commands', async t => {
  const f = fixture(t, 3)
  assert.throws(() => f.editor.compile({ compile: () => ({
    argv: ['adapter', '--start', 'different'], previewArgv: ['adapter', '--preview', 'reviewed'],
  }) }), { code: 'DEPLOYMENT_PREVIEW_FAILED' })
  for (const edit of [
    data => { data.ranks.pop() }, data => { data.ranks[0].rank = 0 }, data => { delete data.ranks[1].rank },
    data => { data.ranks[0].argv = [] }, data => { data.ranks[1].argv = ['server', null] },
    data => { data.modelId = 'another' }, data => { data.revision = 'old' }, data => { data.rankCount = 4 },
  ]) {
    f.control.tuned = edit
    await assert.rejects(f.review(), { code: 'DEPLOYMENT_PREVIEW_FAILED' })
  }
  delete f.control.tuned
  const { fingerprint } = await f.review()
  f.control.tuned = data => data.ranks[2].argv.push('--changed')
  await assert.rejects(f.editor.action({ id: f.id, action: 'start', fingerprint }), { code: 'DEPLOYMENT_PREVIEW_REQUIRED' })
  for (const count of [0, '3', 2, 3.5, null]) {
    f.control.dry.rankCount = count
    assert.deepEqual((await f.inspect()).actions, [])
  }
  assert.deepEqual(f.launches, [])
})

test('the legacy worker-first pair accepts arbitrary model and node names and keeps the explicit transfer policy', async t => {
  const f = fixture(t, 2)
  delete f.row.lifecycleBackend
  delete f.row.rankCount
  delete f.row.nodeIds
  f.plan.policy = { family: 'IPv6', fallback: false }
  f.save()
  f.control.dry.ranks = [{ node: 'satellite', argv: ['worker'] }, { node: 'origin', argv: ['leader'] }]
  const preview = await f.review()
  assert.deepEqual(preview.ranks.map(({ rank, command }) => [rank, command]), [[0, 'leader'], [1, 'worker']])
  await f.action('start')
  await finished()
  assert.equal(f.launches[0].options.env.NINFER_IPV6_ONLY, '1')
  assert.equal(f.editor.status(f.id).status, 'running')
})

test('requests cannot choose executable, launch metadata, protected arguments or a controller path', async t => {
  const f = fixture(t), { id, editor } = f
  const { revision } = await editor.action({ id, action: 'options' })
  const draft = { id, action: 'preview', revision, values: {}, extraArgs: [], laneContexts: [] }
  for (const input of [{ launchRecipe: { root: '/tmp' } }, { rankCount: 1 }, { argv: ['other'] }, { values: { PORT: 1 } },
    { values: { CONTEXT: { argv: ['other'] } } }, { extraArgs: ['--python', '/tmp/a'] }, { extraArgs: ['--unknown'] }]) {
    await assert.rejects(editor.action({ ...draft, ...input }), { status: 400 })
  }
  await assert.rejects(f.manager.action({ id, action: 'start', controller: '/tmp/other.py' }), { status: 400 })
  f.row.controller = '/tmp/other.py'
  f.row.executable = '/tmp/other.py'
  f.row.argv = ['unexpected']
  f.save()
  await f.action('start')
  await finished()
  assert.equal(f.launches[0].args[1], f.script)
  assert.ok(!JSON.stringify(f.launches[0].args).includes('unexpected'))
})

test('an external endpoint stays external even when its topology describes multiple ranks', async t => {
  const f = fixture(t)
  f.row.lifecycleBackend = 'external-endpoint'
  f.row.modelCapabilities = { inputModalities: ['text'] }
  f.save()
  const item = await f.inspect()
  assert.equal(item.launchEditor, false)
  assert.equal(item.pair, undefined)
  await assert.rejects(f.action('start'))
  await assert.rejects(f.action('stop'))
  assert.deepEqual(f.calls, [])
})

test('the neutral downloader is available on IPv4 plans and symlinks cannot substitute a controller', { skip: process.platform === 'win32' }, async t => {
  const f = fixture(t)
  saveJSON(join(f.state, f.id + '.json'), { id: f.id })
  writeFileSync(join(f.cluster, 'ipv6_weights.py'), '# legacy')
  assert.equal((await f.inspect()).actions.includes('download'), false)
  const download = join(f.cluster, 'deployment_weights.py')
  writeFileSync(download, '# neutral')
  let invoked
  f.manager.launch = async script => { invoked = script }
  await f.action('download')
  assert.equal(invoked, download)
  const path = join(f.root, 'outside.py')
  writeFileSync(path, '# wrong directory')
  symlinkSync(path, f.manager.bridgeScript)
  f.row.lifecycleBackend = 'mia-serving'
  f.save()
  f.calls.length = 0
  const item = await f.inspect()
  assert.equal(item.runtime.selected, false)
  assert.equal(item.pair.status, 'unknown')
  assert.deepEqual(f.calls, [])
})

function recipeFixture(t, symlink) {
  const root = scratch(t), clusterRoot = join(root, 'cluster'), directory = 'operators/custom version'
  const stage = join(clusterRoot, directory)
  mkdirSync(stage, { recursive: true })
  const recipe = { kind: 'mia-tensorfold-tp2', root: directory }
  const row = { id: 'another-model', repo: 'org/other-checkpoint', revision: 'custom-revision', launchRecipe: recipe,
    downloadRoot: '/storage/A', remoteRoot: '/storage/B', endpoint: 'http://[::1]:8080/v1', port: 8080, remoteModelId: 'serving-name' }
  const upgrade = { imageId: 'sha256:' + '4'.repeat(64), recipeCommit: 'recipe-v2' }
  const binding = { id: row.id, repo: row.repo, revision: row.revision, head: 'coordinator', peer: 'compute',
    imageId: upgrade.imageId, recipeRevision: upgrade.recipeCommit }
  const manifest = { kind: recipe.kind, binding, types: { number: { type: 'integer', min: 1, max: 65536 } },
    groups: [{ name: 'launch', fields: ['CONTEXT', 'POOL_TOKENS', 'PARALLEL', 'MAX_TOKENS'].map(key => [key, 'number']) }], extraArgs: {} }
  const defaults = { CHECKPOINT_REPO: row.repo, CHECKPOINT_REVISION: row.revision, IMAGE_ID: upgrade.imageId,
    RECIPE_REVISION: upgrade.recipeCommit, HEAD_NODE: binding.head, PEER_NODE: binding.peer, MODEL_DIR: row.downloadRoot,
    WORKER_MODEL_DIR: row.remoteRoot, HOST: '::1', PORT: String(row.port), SERVED_NAME: row.remoteModelId,
    CONTEXT: '8192', POOL_TOKENS: '16384', PARALLEL: '2', MAX_TOKENS: '4096' }
  const short = { ...defaults, CONTEXT: '4096' }
  const marker = join(stage, 'called')
  const install = (name, text) => {
    const path = join(stage, name)
    if (symlink !== name) return writeFileSync(path, text)
    writeFileSync(join(root, name), text)
    symlinkSync(join(root, name), path)
  }
  const save = () => {
    install('localinfer-recipe.json', JSON.stringify(manifest))
    install('launch_localinfer.sh', `#!/bin/bash
      printf called > called
      case "$1" in
        --defaults) printf '%s' '${JSON.stringify(defaults)}' ;;
        --defaults-32k) printf '%s' '${JSON.stringify(short)}' ;;
        *) exit 15 ;;
      esac`)
  }
  save()
  const load = () => loadMiaRecipe({ clusterRoot, row, upgrade })
  return { root, clusterRoot, stage, marker, row, upgrade, binding, defaults, short, save, load }
}

test('a plan-selected recipe uses both pinned profiles and a fixed helper on a new model and directory', { skip: process.platform === 'win32' }, async t => {
  const f = recipeFixture(t)
  const recipe = await f.load()
  assert.equal(recipe.protectedExecutable, join(f.stage, 'launch_localinfer.sh'))
  const launch = recipe.compile({ CONTEXT: 4096 })
  assert.equal(launch.context, 4096)
  assert.deepEqual(launch.previewArgv.map(item => item === '--preview' ? '--start' : item), launch.argv)
  assert.throws(() => recipe.compile({ MODEL_DIR: '/override' }))
  assert.throws(() => recipe.compile({}, ['--executable', 'untrusted']))
  f.short.IMAGE_ID = 'unapproved'
  f.save()
  await assert.rejects(f.load(), { code: 'DEPLOYMENT_RECIPE_UNAVAILABLE' })
  f.short.IMAGE_ID = f.defaults.IMAGE_ID
  f.defaults.HOST = '127.0.0.1'
  f.save()
  await assert.rejects(f.load(), { code: 'DEPLOYMENT_RECIPE_UNAVAILABLE' })
})

test('a recipe cannot escape its pinned root or execute a helper for a mismatched manifest', { skip: process.platform === 'win32' }, async t => {
  for (const name of ['launch_localinfer.sh', 'localinfer-recipe.json']) {
    const f = recipeFixture(t, name)
    await assert.rejects(f.load(), { code: 'DEPLOYMENT_RECIPE_UNAVAILABLE' })
    assert.equal(existsSync(f.marker), false)
  }
  const f = recipeFixture(t)
  const relative = f.row.launchRecipe.root
  symlinkSync(f.stage, join(f.clusterRoot, 'alias'), 'dir')
  for (const name of ['alias', '../cluster/' + relative, f.root, '', undefined]) {
    f.row.launchRecipe.root = name
    await assert.rejects(f.load(), { code: 'DEPLOYMENT_RECIPE_UNAVAILABLE' })
  }
  f.row.launchRecipe.root = relative
  for (const key of ['id', 'repo', 'revision', 'imageId', 'recipeRevision']) {
    const original = f.binding[key]
    f.binding[key] += '-other'
    f.save()
    await assert.rejects(f.load(), { code: 'DEPLOYMENT_RECIPE_UNAVAILABLE' })
    f.binding[key] = original
  }
  assert.equal(existsSync(f.marker), false)
})
