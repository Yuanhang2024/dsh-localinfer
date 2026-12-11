import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { LocalInferAssets, RUNTIME_PACKAGE_MARKER } from '../lib/asset-management.js'
import { ConfigStore } from '../lib/config.js'
import { LocalInferEngineRemoval } from '../lib/engine-removal.js'
import { NinferManager } from '../lib/manager.js'

const { existsSync, mkdirSync, mkdtempSync, openSync, closeSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } = fs

function fixture(t, options = {}) {
  const temporary = realpathSync(tmpdir())
  const root = mkdtempSync(join(temporary, 'localinfer-engine-removal-'))
  assert.equal(dirname(root), temporary)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dataDir = join(root, 'data'), modelRoot = join(root, 'weights'), packages = join(dataDir, 'runtime-packages')
  mkdirSync(modelRoot)
  mkdirSync(packages, { recursive: true })
  const store = {
    dataDir,
    value: { revision: 1, settings: { modelRoots: [modelRoot], llamaEnginePath: join(root, 'builtin'), hiddenBackends: [] }, models: [], archivedModels: [], runtimes: [] },
    update(change) {
      const next = structuredClone(this.value)
      change(next)
      next.revision++
      this.value = next
      return next
    },
  }
  const logs = []
  const manager = {
    runtime: new Map(), conversions: new Map(), library: { entries: [] }, artifactCache: new Map(),
    serial: operation => Promise.resolve().then(operation),
    runtimes: { serial: operation => Promise.resolve().then(operation), list: () => store.value.runtimes },
    log: (_, line) => logs.push(line), emit() {},
  }
  const assets = new LocalInferAssets({ store, manager })
  const service = new LocalInferEngineRemoval({ store, manager, assets, ...options })
  const file = (path, value = 'fixture bytes') => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, value)
    return path
  }
  const runtime = (id, { backendId = 'llamacpp', marked = true, outside = false } = {}) => {
    const packagePath = join(outside ? root : packages, id)
    const executable = backendId === 'tensorfold' ? 'bin/tensorfold-native' : 'bin/llama-server'
    const path = file(join(packagePath, executable))
    const library = file(join(packagePath, 'lib', 'libggml.so'))
    const s = statSync(path)
    const record = { id, name: id, backendId, status: 'ready', path, cliValidated: true, file: { realPath: path, device: s.dev, inode: s.ino, size: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs } }
    store.value.runtimes.push(record)
    if (marked) file(join(packagePath, RUNTIME_PACKAGE_MARKER), JSON.stringify({
      schemaVersion: 1, type: 'localinfer-runtime-package', id, backendId, executableRelativePath: executable, version: '1.0', archives: [],
    }))
    return { record, packagePath, path, library }
  }
  const model = (id, runtimeId, extra = {}) => {
    const weight = extra.artifactPath ?? file(join(modelRoot, id + '.gguf'))
    const row = { id, name: id, engineType: 'llamacpp', engineRuntimeId: runtimeId, enginePath: '', artifactPath: weight, sourcePath: weight, draftPath: '', options: {}, env: {}, extraArgs: [], enabled: true, ...extra }
    store.value.models.push(row)
    return row
  }
  return { service, assets, store, manager, logs, root, modelRoot, file, runtime, model }
}

const preview = (service, runtimeIds = [], includeModels = false, backendId = 'llamacpp') => service.inspect({ action: 'inspect', backendId, runtimeIds, includeModels })
function request(plan) {
  assert.ok(plan.confirmation, JSON.stringify(plan))
  const { token: confirmation, runtimeIds, includeModels } = plan.confirmation
  return { action: 'remove', backendId: plan.backendId, runtimeIds, includeModels, confirmation }
}
const withCode = code => error => error.code === code && Number.isInteger(error.status)

test('lists exact selected package and affected profile dispositions before runtimes-only removal', async t => {
  const { service, assets, store, logs, runtime, model, file, root } = fixture(t)
  const first = runtime('first'), second = runtime('second')
  const bound = model('local', first.record.id)
  const direct = model('manual', '', { enginePath: first.path })
  const other = model('other', second.record.id)
  const outside = file(join(root, 'system-cuda', 'libcudart.so'))
  first.record.libDirs = [dirname(outside)]
  const initial = preview(service)
  assert.equal(initial.confirmation, undefined)
  assert.ok(initial.runtimes.every(row => !row.selected))
  assert.deepEqual(initial.runtimes[0].boundModelIds, [bound.id, direct.id])
  assert.deepEqual(initial.models.find(row => row.id === other.id).runtimeIds, [second.record.id])
  assert.equal(assets.inspect({ kind: 'runtime', id: first.record.id }).assets[0].eligible, false)
  const plan = preview(service, [first.record.id])
  assert.equal(plan.hideBackend, false)
  assert.deepEqual(plan.runtimes.flatMap(row => row.assets.filter(asset => asset.selected)).map(row => row.path), [first.packagePath])
  assert.equal(plan.runtimes[0].assets[0].path, first.packagePath)
  assert.equal(plan.runtimes[0].assets[0].selected, true)
  assert.equal(plan.models.find(row => row.id === bound.id).profileAction, 'detach')
  assert.ok(plan.models.every(row => row.assets.every(asset => !asset.selected)))
  const result = await service.remove(request(plan))
  assert.equal(result.receipt.status, 'removed')
  assert.deepEqual(result.receipt.profiles, [{ id: 'local', action: 'detached' }, { id: 'manual', action: 'detached' }])
  assert.ok(!existsSync(first.packagePath) && existsSync(second.packagePath) && existsSync(outside))
  assert.ok(existsSync(bound.artifactPath) && existsSync(direct.artifactPath))
  assert.deepEqual(store.value.runtimes.map(row => row.id), [second.record.id])
  assert.equal(store.value.models.find(row => row.id === bound.id).engineRuntimeId, '')
  assert.equal(store.value.models.find(row => row.id === direct.id).enginePath, '')
  assert.equal(store.value.models.find(row => row.id === direct.id).enabled, false)
  assert.equal(result.receipt.hiddenBackend, false)
  assert.ok(logs.some(line => line.includes(result.receipt.id)))
})

test('a dormant engine path cannot select weights bound to a different installed runtime', async t => {
  const { service, store, runtime, model } = fixture(t)
  const selected = runtime('dormant'), effective = runtime('effective')
  const profile = model('bound', effective.record.id, { enginePath: selected.path })
  const plan = preview(service, [selected.record.id], true)
  assert.equal(plan.models[0].profileAction, 'detach')
  assert.ok(plan.models[0].assets.every(row => !row.selected))
  const { receipt } = await service.remove(request(plan))
  assert.equal(receipt.status, 'removed')
  assert.ok(existsSync(profile.artifactPath) && existsSync(effective.path))
  assert.equal(store.value.models[0].engineRuntimeId, effective.record.id)
  assert.equal(store.value.models[0].enginePath, '')
  assert.equal(store.value.models[0].enabled, true)
})

test('weight mode archives removed primary groups and retains shared and protected weights, Engram and sources', async t => {
  const { service, store, manager, runtime, model, file, modelRoot, root } = fixture(t)
  const pkg = runtime('selected')
  const first = file(join(modelRoot, 'solo-00001-of-00002.gguf')), second = file(join(modelRoot, 'solo-00002-of-00002.gguf'))
  const engram = file(join(modelRoot, 'shared-engram.gguf')), draft = file(join(modelRoot, 'draft.gguf'))
  const source = file(join(modelRoot, 'source.gguf'))
  const solo = model('solo', pkg.record.id, { artifactPath: first, sourcePath: source, engramPath: engram, draftPath: draft })
  const shared = file(join(modelRoot, 'shared.gguf'))
  const one = model('shared-one', pkg.record.id, { artifactPath: shared, engramPath: engram })
  model('shared-two', '', { artifactPath: shared, engramPath: engram })
  const hiddenWeight = file(join(modelRoot, 'generic-cache-blob.safetensors'))
  const checkpoint = join(root, 'checkpoint')
  mkdirSync(checkpoint)
  symlinkSync(hiddenWeight, join(checkpoint, 'model.safetensors'))
  manager.deployments = { root, plan: () => ({ models: [], downloadAssets: [{ downloadRoot: checkpoint, files: [{ path: 'model.safetensors' }] }] }) }
  const linked = model('checkpoint-alias', pkg.record.id, { artifactPath: hiddenWeight })
  const protectedModels = ['GLM-5.3', 'DeepSeek V4.1 Flash 1017', 'Qwen3.8 Flash Next'].map((name, index) => model('protected-' + index, pkg.record.id, { name }))
  const plan = preview(service, [pkg.record.id], true)
  const selected = plan.models.flatMap(row => row.assets.filter(asset => asset.selected))
  assert.deepEqual(selected.map(row => row.path), [first, second])
  assert.ok(plan.models.find(row => row.id === one.id).assets.every(row => !row.selected && row.reason))
  assert.match(plan.models.find(row => row.id === linked.id).assets[0].reason, /部署/)
  assert.ok(protectedModels.every(m => /保护/.test(plan.models.find(row => row.id === m.id).assets[0].reason)))
  assert.equal(plan.models.find(row => row.id === solo.id).profileAction, 'archive-if-missing')
  assert.equal(plan.hideBackend, true)
  const result = await service.remove(request(plan))
  assert.equal(result.receipt.status, 'removed')
  assert.ok(!existsSync(first) && !existsSync(second) && !existsSync(pkg.packagePath))
  for (const path of [shared, engram, draft, source, hiddenWeight, ...protectedModels.map(m => m.artifactPath)]) assert.ok(existsSync(path), path)
  assert.equal(store.value.archivedModels[0].id, solo.id)
  assert.equal(store.value.archivedModels[0].archiveEvidence.receiptId, result.receipt.id)
  assert.deepEqual(store.value.settings.hiddenBackends, ['llamacpp'])
  assert.equal(result.receipt.hiddenBackend, true)
})

test('preserves active, builtin, external and archived or preset references', t => {
  const { service, runtime, model, manager, store, root, file } = fixture(t)
  const loaded = runtime('loaded'), defaults = runtime('defaults'), external = runtime('external', { outside: true }), preset = runtime('preset'), archived = runtime('archived')
  const linkedDefault = join(root, 'default-alias')
  symlinkSync(defaults.path, linkedDefault)
  store.value.settings.llamaEnginePath = linkedDefault
  const current = model('active', '')
  const prior = model('preset-profile', '')
  prior.launchPresets = [{ name: 'existing', patch: {}, script: `'${preset.path}' --model '${prior.artifactPath}'` }]
  const cold = model('cold', archived.record.id)
  store.value.models = store.value.models.filter(row => row !== cold)
  store.value.archivedModels.push(cold)
  manager.runtime.set(current.id, { status: 'running', child: {}, loadedModel: { ...current, resolvedRuntime: { id: loaded.record.id, path: loaded.path } } })
  const fd = openSync(loaded.library, 'r')
  try {
    for (const item of [loaded, defaults, external, preset, archived]) {
      const plan = preview(service, [item.record.id])
      assert.equal(plan.confirmation, undefined, item.record.id)
      assert.ok(plan.blockers.some(block => block.runtimeId === item.record.id))
      assert.equal(plan.runtimes.find(row => row.id === item.record.id).eligible, false)
      assert.ok(existsSync(item.path))
    }
  } finally { closeSync(fd) }
  const endpoint = model('tensorfold', '', { engineType: 'tensorfold', connectMode: 'endpoint', nodeId: 'deployment-demo', artifactPath: file(join(root, 'keep.gguf')) })
  const deployed = preview(service, [], true, endpoint.engineType)
  assert.ok(deployed.blockers.some(row => row.code === 'DEPLOYMENT_MANAGED_BACKEND'))
  assert.equal(deployed.confirmation, undefined)
  assert.equal(deployed.hideBackend, false)
  assert.equal(deployed.models[0].assets[0].eligible, false)
})

test('TensorFold removes the selected local package and weights alongside a deployment endpoint', async t => {
  const { service, store, runtime, model, file, modelRoot } = fixture(t)
  const pkg = runtime('local-tf', { backendId: 'tensorfold' })
  const weight = file(join(modelRoot, 'local-tf', 'model.safetensors'))
  const config = file(join(dirname(weight), 'config.json'), JSON.stringify({ model_type: 'qwen' }))
  const local = model('local-checkpoint', pkg.record.id, { engineType: 'tensorfold', connectMode: 'managed', artifactPath: dirname(weight), sourcePath: dirname(weight) })
  const endpoint = model('production', '', { engineType: 'tensorfold', connectMode: 'endpoint', deploymentId: 'production', nodeId: 'deployment-production', artifactPath: file(join(modelRoot, 'deployment.safetensors')) })
  const originalEndpoint = structuredClone(endpoint)

  const inventory = preview(service, [], false, 'tensorfold')
  assert.equal(inventory.runtimes[0].eligible, true)
  assert.equal(inventory.confirmation, undefined)
  const plan = preview(service, [pkg.record.id], true, 'tensorfold')
  assert.deepEqual(plan.blockers, [])
  assert.equal(plan.hideBackend, false)
  assert.deepEqual(plan.models.flatMap(row => row.assets.filter(asset => asset.selected).map(asset => asset.path)), [weight])
  assert.equal(plan.models.find(row => row.id === endpoint.id).profileAction, 'none')

  const result = await service.remove(request(plan))
  assert.equal(result.receipt.status, 'removed')
  assert.equal(result.receipt.hiddenBackend, false)
  assert.deepEqual(store.value.settings.hiddenBackends, [])
  assert.deepEqual(result.receipt.items.map(row => row.path), [pkg.packagePath, weight])
  assert.deepEqual(store.value.models, [originalEndpoint])
  assert.equal(store.value.archivedModels[0].id, local.id)
  assert.ok(existsSync(endpoint.artifactPath) && existsSync(config))
  assert.ok(!existsSync(pkg.packagePath) && !existsSync(weight))
  assert.ok(result.blockers.some(row => row.code === 'DEPLOYMENT_MANAGED_BACKEND'))
})

test('TensorFold keeps a deployment manifest visible and guards its runtime path', async t => {
  const { service, manager, runtime, store } = fixture(t)
  const dependent = runtime('deployment-tf', { backendId: 'tensorfold' })
  dependent.record.status = 'unavailable'
  manager.deployments = { plan: () => ({ models: [{ id: 'production', backendId: 'tensorfold', enginePath: dependent.path }] }) }

  const deployed = preview(service, [dependent.record.id], true, 'tensorfold')
  assert.ok(deployed.blockers.some(row => row.code === 'DEPLOYMENT_MANAGED_BACKEND'))
  assert.ok(deployed.blockers.some(row => row.code === 'RUNTIME_NOT_ELIGIBLE' && row.runtimeId === dependent.record.id))
  assert.equal(deployed.confirmation, undefined)
  assert.match(deployed.runtimes[0].reason, /部署/)

  const independent = runtime('independent-tf', { backendId: 'tensorfold' })
  const plan = preview(service, [independent.record.id], false, 'tensorfold')
  assert.deepEqual(plan.blockers, [])
  assert.equal(plan.hideBackend, false)
  const result = await service.remove(request(plan))
  assert.equal(result.receipt.status, 'removed')
  assert.equal(result.receipt.hiddenBackend, false)
  assert.ok(!existsSync(independent.packagePath) && existsSync(dependent.path))
  assert.deepEqual(store.value.runtimes.map(row => row.id), [dependent.record.id])
})

test('confirmation is scoped to backend, runtime IDs, file snapshots, mode and pending activity', async t => {
  let activities = []
  const { service, runtime, model, manager, file } = fixture(t, { pendingActivities: () => activities })
  const first = runtime('first'), second = runtime('second')
  const m = model('owned', first.record.id)
  assert.throws(() => preview(service, ['unknown']), withCode('UNKNOWN_ENGINE_RUNTIME'))
  assert.throws(() => preview(service, [first.record.id, first.record.id]), withCode('INVALID_ENGINE_SELECTION'))
  assert.throws(() => service.inspect({ backendId: 'llamacpp', path: first.path }), withCode('INVALID_ENGINE_REMOVAL'))
  const original = request(preview(service, [first.record.id]))
  await assert.rejects(service.remove({ ...original, includeModels: true }), withCode('ENGINE_CONFIRMATION_STALE'))
  await assert.rejects(service.remove(original), withCode('ENGINE_CONFIRMATION_STALE'))
  const different = request(preview(service, [first.record.id]))
  await assert.rejects(service.remove({ ...different, runtimeIds: [second.record.id] }), withCode('ENGINE_CONFIRMATION_STALE'))
  const changed = request(preview(service, [first.record.id], true))
  file(m.artifactPath, 'replacement content')
  await assert.rejects(service.remove(changed), withCode('ENGINE_CONFIRMATION_STALE'))
  const pending = request(preview(service, [first.record.id]))
  activities = [{ status: 'queued' }]
  assert.equal(preview(service, [first.record.id]).confirmation, undefined)
  await assert.rejects(service.remove(pending), withCode('ENGINE_CONFIRMATION_STALE'))
  activities = [{ status: 'succeeded', registration: { status: 'pending' } }]
  assert.ok(preview(service, [first.record.id]).blockers.some(row => row.code === 'ENGINE_ACTIVITY_PENDING'))
  activities = []
  const converting = request(preview(service, [first.record.id]))
  manager.conversions.set(m.id, {})
  await assert.rejects(service.remove(converting), withCode('ENGINE_CONFIRMATION_STALE'))
  assert.ok(existsSync(first.path) && existsSync(second.path) && existsSync(m.artifactPath))
})

test('runtime failure yields a partial receipt and preserves the weight selection', async t => {
  const { service, store, runtime, model } = fixture(t)
  const first = runtime('first'), broken = runtime('broken')
  const removed = model('other', first.record.id), held = model('held', broken.record.id)
  const removeInput = request(preview(service, [first.record.id, broken.record.id], true))
  const actualUnlink = fs.unlinkSync
  t.mock.method(fs, 'unlinkSync', path => {
    if (path.endsWith('/libggml.so')) {
      const actualParent = realpathSync(dirname(path))
      if (actualParent === dirname(broken.library)) throw Object.assign(new Error('fixture unlink failed'), { code: 'EACCES' })
    }
    return actualUnlink(path)
  })
  syncBuiltinESMExports()
  try {
    const { receipt } = await service.remove(removeInput)
    assert.equal(receipt.status, 'partial')
    assert.equal(receipt.items.find(row => row.recordId === first.record.id).status, 'deleted')
    assert.equal(receipt.items.find(row => row.recordId === broken.record.id).status, 'failed')
    assert.equal(receipt.items.filter(row => row.status === 'skipped').length, 2)
    assert.deepEqual(receipt.profiles, [{ id: held.id, action: 'retained' }, { id: removed.id, action: 'detached' }])
    assert.ok(existsSync(removed.artifactPath) && existsSync(held.artifactPath))
    assert.equal(store.value.runtimes.length, 1)
    assert.equal(store.value.runtimes[0].status, 'unavailable')
    assert.deepEqual(store.value.settings.hiddenBackends, [])
  } finally { t.mock.restoreAll(); syncBuiltinESMExports() }
})

test('a config write failure leaves a truthful receipt and keeps the runtime unavailable after physical removal', async t => {
  const { service, store, runtime, model } = fixture(t)
  const pkg = runtime('last'), profile = model('local', pkg.record.id)
  const original = store.update.bind(store)
  const input = request(preview(service, [pkg.record.id], true))
  let saves = 0
  t.mock.method(store, 'update', change => {
    if (++saves === 2) throw new Error('fixture config write failed')
    return original(change)
  })
  const { receipt } = await service.remove(input)
  assert.equal(receipt.status, 'partial')
  assert.ok(receipt.configError)
  assert.equal(receipt.hiddenBackend, false)
  assert.ok(!existsSync(pkg.packagePath) && !existsSync(profile.artifactPath))
  assert.equal(store.value.runtimes[0].status, 'unavailable')
  assert.equal(store.value.models[0].engineRuntimeId, pkg.record.id)
})

test('persists archived profiles and backend visibility through the actual ConfigStore', async t => {
  const { root, modelRoot, store: fixtureStore, runtime, model } = fixture(t)
  const pkg = runtime('marked')
  const profile = model('profile', pkg.record.id, { port: 19001, draftPath: '' })
  const store = new ConfigStore({ dataDir: fixtureStore.dataDir, root })
  store.update(value => {
    value.settings.modelRoots = [modelRoot]
    value.settings.llamaEnginePath = join(root, 'no-default-engine')
    value.models = [profile]
    value.runtimes = [{ ...pkg.record, compatible: true }]
  })
  const manager = new NinferManager({ store })
  try {
    const assets = new LocalInferAssets({ store, manager })
    const service = new LocalInferEngineRemoval({ store, manager, assets })
    const { receipt } = await service.remove(request(preview(service, [pkg.record.id], true)))
    assert.equal(receipt.status, 'removed')
    const disk = new ConfigStore({ dataDir: store.dataDir, root }).value
    assert.deepEqual(disk.runtimes, [])
    assert.deepEqual(disk.models, [])
    assert.equal(disk.archivedModels[0].id, profile.id)
    assert.equal(disk.archivedModels[0].engineRuntimeId, '')
    assert.deepEqual(disk.settings.hiddenBackends, ['llamacpp'])
  } finally { await manager.close() }
})
