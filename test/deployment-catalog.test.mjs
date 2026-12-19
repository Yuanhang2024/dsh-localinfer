import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ConfigStore } from '../lib/config.js'
import { NinferManager } from '../lib/manager.js'
import { DeploymentManager } from '../lib/deployments.js'

function fixture(t, { linked = true } = {}) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'localinfer-catalog-'))
  const cluster = join(root, 'cluster'), state = join(cluster, 'deployment-state'), dataDir = join(root, 'config')
  const weight = join(root, 'weights.gguf'), source = join(cluster, 'deployment-plan.json')
  mkdirSync(state, { recursive: true })
  writeFileSync(weight, 'keep')
  const id = 'managed-pair', nodeId = 'deployment-' + id, served = 'Actual-Model-ID'
  const url = 'http://127.0.0.1:18346', secret = 'fixture-secret-never-return'
  const row = { id, name: 'Two machines', repo: 'fixture/paired', revision: 'r1', port: 18346, engine: 'TensorFold',
    modelCapabilities: {}, lifecycleBackend: 'external-endpoint', launchRecipe: { kind: 'mia-tensorfold-tp2' },
    remoteModelId: served, endpoint: url, downloadRoot: root, files: [{ path: 'weights.gguf', size: 4 }] }
  const plan = { version: 1, models: [row] }, save = () => writeFileSync(source, JSON.stringify(plan))
  save()
  const profile = { id: 'profile-a', name: 'Paired model', deploymentId: id, nodeId, connectMode: 'endpoint',
    engineType: 'tensorfold', baseUrl: url, apiKey: secret, remoteModelId: served, enabled: true, port: 19002,
    sourcePath: '', artifactPath: '', draftPath: '', options: {}, extraArgs: [], env: {} }
  const launch = { values: { CONTEXT: 4096 }, extraArgs: ['--temperature', '0.3'], laneContexts: [] }
  const store = new ConfigStore({ dataDir })
  store.update(value => {
    if (linked) {
      value.nodes.push({ id: nodeId, kind: 'endpoint', baseURL: url, apiKey: secret })
      value.models.push(profile)
    }
    value.settings.pinnedModelIds = linked ? ['unrelated', profile.id] : ['unrelated']
    value.deploymentLaunchProfiles = { [id]: launch, other: { values: {} } }
  })
  const manager = new NinferManager({ store, hardwareProbe: async () => ({}),
    fetchImpl: async () => Response.json({ data: [{ id: served }] }) })
  t.after(async () => {
    await manager.close()
    assert.equal(realpathSync(root), resolve(root))
    assert.ok(root.startsWith(join(realpathSync(tmpdir()), 'localinfer-catalog-')))
    rmSync(root, { recursive: true, force: true })
  })
  const controls = { ranks: ['stopped', 'stopped'], health: 'offline', probes: 0, checks: 0 }
  manager.cluster = {
    list: () => linked ? [{ id: nodeId, enabled: true, baseURL: url, models: [{ id: served }],
      health: { status: controls.health, checkedAt: new Date().toISOString() } }] : [],
    async probe(node) { assert.equal(node, nodeId); controls.probes++ },
    isRemote: model => model.nodeId === nodeId,
  }
  const create = owner => {
    const deployments = new DeploymentManager({ root, manager: owner, execImpl: async (program, args) => {
      assert.equal(program, 'fixture-status')
      assert.deepEqual(args, [id])
      controls.checks++
      await controls.onCheck?.()
      const [a, b] = controls.ranks
      const ranks = controls.ranks.map((status, rank) => ({ rank, host: rank ? 'worker' : 'primary', status }))
      return { stdout: JSON.stringify({ status: controls.report ?? (a === b ? a : 'partial'), ranks, sidecar: controls.sidecar }) }
    } })
    deployments.launchEditor.recipeLoader = async () => ({ lifecycle: { statusArgv: ['fixture-status', id] } })
    deployments.launch = () => assert.fail('A catalog operation must never spawn a lifecycle task')
    return deployments
  }
  const deployments = manager.deployments = create(manager)
  const active = async () => (await deployments.snapshot()).models[0]
  const deleted = async () => (await deployments.snapshot()).removedModels[0]
  const change = (action, revision) => deployments.action({ action, id, revision })
  return { root, source, row, weight, state, save, profile, launch, id, secret, dataDir, store, manager,
    controls, deployments, create, active, deleted, change }
}

test('pin follows the exact registered profile and plan-only pins persist without fake model IDs', async t => {
  for (const linked of [true, false]) {
    const f = fixture(t, { linked }), { id } = f
    const original = await f.active()
    assert.equal(original.profileId, linked ? f.profile.id : undefined)
    assert.equal(original.pinned, linked)
    for (const action of ['unpin', 'pin', 'pin']) {
      const pinned = action === 'pin'
      assert.deepEqual(await f.deployments.action({ action, id }), { ok: true, id, pinned })
      assert.equal((await f.active()).pinned, pinned)
      assert.deepEqual(f.store.value.settings.pinnedModelIds, linked && pinned ? ['unrelated', f.profile.id] : ['unrelated'])
    }
    const reopened = f.create({ store: new ConfigStore({ dataDir: f.dataDir }), cluster: f.manager.cluster })
    assert.equal((await reopened.snapshot()).models[0].pinned, true)
  }
})

test('deletion and recovery are atomic, persistent, credential-safe and preserve plan and assets', async t => {
  const f = fixture(t), { id, manager, deployments, store, controls } = f
  const original = await f.active(), plan = readFileSync(f.source), nodes = structuredClone(store.value.nodes)
  assert.equal(original.canDelete, true)
  assert.equal(typeof original.catalogRevision, 'string')
  assert.ok(!JSON.stringify(original).includes(f.secret))
  deployments.launchEditor.previews.set(id, { fingerprint: 'prior-preview' })
  manager.endpointChecks.set(f.profile.id, { model: f.profile })
  manager.entry(f.profile.id)
  const deleted = await f.change('delete', original.catalogRevision)
  assert.deepEqual(deleted, { ok: true, id, deleted: true })
  assert.deepEqual([controls.probes, controls.checks], [2, 2], 'both endpoint and ranks freshly verified')
  assert.equal(store.value.models.length, 0)
  assert.deepEqual(store.value.settings.pinnedModelIds, ['unrelated'])
  assert.deepEqual(store.value.nodes, nodes)
  assert.deepEqual(store.value.deploymentLaunchProfiles, { other: { values: {} } })
  assert.equal(deployments.launchEditor.previews.has(id), false)
  assert.equal(manager.endpointChecks.has(f.profile.id), false)
  assert.equal(manager.runtime.has(f.profile.id), false)
  assert.equal(deployments.plan().models[0].id, id, 'source is still available to asset protection')
  assert.deepEqual(readFileSync(f.source), plan)
  assert.equal(readFileSync(f.weight, 'utf8'), 'keep')
  if (process.platform !== 'win32') assert.equal(statSync(store.path).mode & 0o777, 0o600)
  const persisted = new ConfigStore({ dataDir: f.dataDir })
  const reopened = f.create({ store: persisted, cluster: manager.cluster })
  const list = await reopened.snapshot(), removed = list.removedModels[0]
  assert.equal(list.models.length, 0)
  assert.deepEqual(Object.keys(removed).sort(), ['canRestore', 'catalogRevision', 'id', 'name', 'removedAt'])
  assert.ok(!JSON.stringify([list, deleted]).includes(f.secret))
  assert.ok(!JSON.stringify(list).includes('--temperature'))
  assert.notEqual(removed.catalogRevision, original.catalogRevision)
  assert.equal(removed.catalogRevision, (await f.deleted()).catalogRevision)
  await assert.rejects(f.change('restore', original.catalogRevision), { code: 'DEPLOYMENT_CATALOG_CHANGED' })
  assert.deepEqual(await f.change('restore', removed.catalogRevision), { ok: true, id, restored: true })
  assert.deepEqual(store.value.models, [f.profile])
  assert.deepEqual(store.value.deploymentLaunchProfiles[id], f.launch)
  const restored = await f.active()
  assert.equal(restored.pinned, false)
  assert.notEqual(restored.catalogRevision, original.catalogRevision)
  await assert.rejects(f.change('delete', original.catalogRevision), { code: 'DEPLOYMENT_CATALOG_CHANGED' })
})

test('removed entries cannot launch, edit or return via manual imports, including endpoint aliases', async t => {
  const f = fixture(t), { id, deployments, manager } = f
  await f.change('delete', (await f.active()).catalogRevision)
  for (const action of ['pin', 'unpin', 'download', 'start', 'stop', 'test']) {
    await assert.rejects(deployments.action({ id, action }), { code: 'DEPLOYMENT_REMOVED' })
  }
  for (const action of ['options', 'save', 'preview', 'start']) {
    await assert.rejects(deployments.launchEditor.action({ id, action }), { code: 'DEPLOYMENT_REMOVED' })
  }
  await assert.rejects(deployments.launchEditor.startSaved(f.row), { code: 'DEPLOYMENT_REMOVED' })
  await assert.rejects(manager.start(f.profile.id), { code: 'UNKNOWN_MODEL' })
  await assert.rejects(manager.importEndpoint({ id: 'new-id', baseUrl: f.profile.baseUrl + '/v1',
    remoteModelId: f.profile.remoteModelId }), { code: 'DEPLOYMENT_REMOVED' })
  assert.equal(f.store.value.models.length, 0)
})

test('delete rechecks ranks, sidecar, endpoint, active requests and publication at mutation time', async t => {
  const f = fixture(t), { deployments, manager, controls } = f
  const revision = (await f.active()).catalogRevision
  const blocked = async () => {
    await assert.rejects(f.change('delete', revision), { status: 409 })
    const fresh = await f.active()
    assert.equal(fresh.canDelete, false)
    assert.ok(fresh.deleteBlocker)
  }
  for (const status of ['running', 'partial', 'unknown', 'stopped']) {
    controls.report = status
    controls.ranks = status === 'running' ? ['running', 'running'] : ['stopped', 'running']
    await blocked()
  }
  controls.ranks = ['stopped', 'stopped']
  for (const sidecar of [{ host: 'worker', status: 'running' }, { status: 'bad' }]) {
    controls.sidecar = sidecar
    await blocked()
  }
  delete controls.sidecar
  for (const status of ['healthy', 'unknown']) { controls.health = status; await blocked() }
  controls.health = 'offline'
  const state = manager.entry(f.profile.id)
  for (const status of ['running', 'starting', 'stopping', 'unknown']) { state.status = status; await blocked() }
  state.status = 'stopped'; state.inflight = 1; await blocked(); state.inflight = 0
  deployments.launchEditor.jobs.set(f.id, { status: 'starting' }); await blocked(); deployments.launchEditor.jobs.clear()
  deployments.catalog.isPublished = () => true; await blocked(); deployments.catalog.isPublished = () => false
  writeFileSync(join(f.state, f.id + '.json'), JSON.stringify({ status: 'syncing' }))
  await blocked()
  assert.deepEqual(f.store.value.models, [f.profile])
})

test('identity, launch settings and request shape are checked, without invalidating unrelated changes', async t => {
  const f = fixture(t), { deployments, store, id } = f
  const revision = (await f.active()).catalogRevision
  for (const body of [{ action: 'delete', id }, { action: 'restore', id, revision: 1 }, { action: 'pin', id, revision },
    { action: 'unpin', id, path: '/tmp/out' }, { action: 'delete', id, revision, argv: [] }, { action: 'delete', id: '../', revision }]) {
    await assert.rejects(deployments.action(body), { status: 400 })
  }
  store.update(state => { state.settings.pinnedModelIds.push('another') })
  assert.equal((await f.active()).catalogRevision, revision)
  store.update(state => { state.deploymentLaunchProfiles[id].values.CONTEXT = 8192 })
  await assert.rejects(f.change('delete', revision), { code: 'DEPLOYMENT_CATALOG_CHANGED' })
  const after = (await f.active()).catalogRevision
  f.row.revision = 'r2'; f.save()
  await assert.rejects(f.change('delete', after), { code: 'DEPLOYMENT_CATALOG_CHANGED' })
  store.update(state => { state.models[0].remoteModelId = 'mixed-up' })
  const mismatch = await f.active()
  assert.equal(mismatch.canDelete, false)
  assert.equal(mismatch.profileId, undefined)
  await assert.rejects(f.change('delete', mismatch.catalogRevision), { status: 409 })
  await assert.rejects(deployments.action({ action: 'unpin', id }), { status: 409 })
  assert.ok(store.value.settings.pinnedModelIds.includes(f.profile.id))
})

test('in-progress checks exclude competing launch and revalidate changes before commit', async t => {
  const f = fixture(t), { deployments, id, store, controls } = f
  const revision = (await f.active()).catalogRevision
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  controls.onCheck = () => { entered.resolve(); return release.promise }
  const pending = f.change('delete', revision)
  await entered.promise
  await assert.rejects(deployments.action({ id, action: 'start' }), { code: 'DEPLOYMENT_BUSY' })
  await assert.rejects(deployments.launchEditor.action({ id, action: 'start' }), { code: 'DEPLOYMENT_BUSY' })
  store.update(state => { state.models[0].apiKey = 'replaced' })
  release.resolve()
  await assert.rejects(pending, { code: 'DEPLOYMENT_CATALOG_CHANGED' })
  assert.equal(store.value.models[0].apiKey, 'replaced')
  const abort = new AbortController()
  controls.onCheck = () => abort.abort()
  await assert.rejects(deployments.action({ id, action: 'delete', revision: (await f.active()).catalogRevision }, abort.signal), { name: 'AbortError' })
  assert.equal(store.value.models.length, 1)
})

test('restore does not overwrite a reused profile, occupied port, saved launch or changed source', async t => {
  const f = fixture(t), { store, id } = f
  await f.change('delete', (await f.active()).catalogRevision)
  const unchanged = (await f.deleted()).catalogRevision
  for (const patch of [{ id: f.profile.id, port: 19003 }, { id: 'other', port: f.profile.port }]) {
    store.update(state => { state.models = [{ ...f.profile, ...patch, deploymentId: undefined, nodeId: 'local', remoteModelId: 'elsewhere' }] })
    const item = await f.deleted()
    assert.equal(item.canRestore, false)
    await assert.rejects(f.change('restore', item.catalogRevision), { status: 409 })
  }
  store.update(state => { state.models = []; state.deploymentLaunchProfiles[id] = { values: {} } })
  await assert.rejects(f.change('restore', (await f.deleted()).catalogRevision), { status: 409 })
  store.update(state => { delete state.deploymentLaunchProfiles[id] })
  f.row.revision = 'another'; f.save()
  await assert.rejects(f.change('restore', unchanged), { code: 'DEPLOYMENT_CATALOG_CHANGED' })
  const stale = await f.deleted()
  assert.equal(stale.canRestore, false)
  await assert.rejects(f.change('restore', stale.catalogRevision), { status: 409 })
  assert.equal(store.value.models.length, 0)
})

test('a failed configuration commit leaves the existing profile, pin and preview intact', async t => {
  const f = fixture(t), before = readFileSync(f.store.path), { deployments, store, id } = f
  const revision = (await f.active()).catalogRevision
  deployments.launchEditor.previews.set(id, { fingerprint: 'kept' })
  store.persist = () => { throw new Error('fixture write failure') }
  await assert.rejects(f.change('delete', revision), /fixture write failure/)
  assert.deepEqual(readFileSync(store.path), before)
  assert.deepEqual(store.value.models, [f.profile])
  assert.deepEqual(store.value.deploymentLaunchProfiles[id], f.launch)
  assert.equal(deployments.launchEditor.previews.get(id).fingerprint, 'kept')
  assert.equal((await f.active()).pinned, true)
})

test('new controller activity during rank checks invalidates the deletion even if local config was unchanged', async t => {
  const f = fixture(t), revision = (await f.active()).catalogRevision
  f.controls.onCheck = () => writeFileSync(join(f.state, f.id + '-runtime.json'), JSON.stringify({ status: 'starting' }))
  await assert.rejects(f.change('delete', revision), { code: 'DEPLOYMENT_CATALOG_CHANGED' })
  assert.equal((await f.active()).canDelete, false)
  assert.equal(f.store.value.models.length, 1)
})

test('a plan-only endpoint cannot become a duplicate standalone model, and recovery keeps the original launch', async t => {
  const f = fixture(t, { linked: false })
  await assert.rejects(f.manager.importEndpoint({ baseUrl: f.profile.baseUrl, remoteModelId: f.profile.remoteModelId }), { status: 409 })
  await f.deployments.action({ id: f.id, action: 'pin' })
  await f.change('delete', (await f.active()).catalogRevision)
  assert.equal(f.store.value.deploymentLaunchProfiles[f.id], undefined)
  await f.change('restore', (await f.deleted()).catalogRevision)
  assert.deepEqual(f.store.value.deploymentLaunchProfiles[f.id], f.launch)
  assert.equal((await f.active()).pinned, false)
  assert.deepEqual(f.store.value.models, [])
})
