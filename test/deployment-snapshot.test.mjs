import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { DeploymentManager } from '../lib/deployments.js'
import { launchPreference } from '../lib/launch-preferences.js'

const secret = 'fixture-secret-never-publish'
const image = 'sha256:' + 'a'.repeat(64)
const json = (path, value) => writeFileSync(path, JSON.stringify(value))

function fixture(t, { paired = false } = {}) {
  const prefix = join(realpathSync(tmpdir()), 'localinfer-snapshot-'), root = mkdtempSync(prefix)
  const cluster = join(root, 'cluster'), state = join(cluster, 'deployment-state')
  mkdirSync(state, { recursive: true })
  const id = 'example', endpoint = 'http://127.0.0.1:18345', weight = join(root, 'weights')
  const row = { id, apiKey: secret, repo: 'fixture/model', revision: 'r1', endpoint, port: 18345,
    launchJob: { status: 'running', private: secret }, controllerJob: { private: secret },
    files: [{ path: 'weights', size: 4 }], downloadRoot: root, ...(paired && { rankCount: 2, nodeIds: ['a', 'b'] }) }
  const plan = { version: 1, models: [row], topology: { nodes: [{ id: 'a' }, { id: 'a' }] } }
  const save = () => json(join(cluster, 'deployment-plan.json'), plan)
  save()
  writeFileSync(weight, 'keep')
  writeFileSync(join(cluster, 'deployment_control.py'), '# never executed')
  json(join(state, id + '.json'), { id, sha256Verified: true, filesDone: 1, bytesDone: 4 })
  const calls = { hardware: 0, probes: 0, dry: 0, ranks: 0, events: 0 }
  const hooks = { states: ['stopped', 'stopped'] }
  const manager = new EventEmitter()
  manager.store = { token: secret, dataDir: root, value: { models: [], nodes: [] }, update: assert.fail }
  manager.config = manager.store.value
  manager.hardwareInfo = async () => { ++calls.hardware; return hooks.hardware?.() }
  manager.cluster = {
    list: () => [{ id: 'a' }],
    async probe(node) { assert.equal(node, 'a'); ++calls.probes; return hooks.probe?.() },
  }
  manager.on('deployment-snapshot', () => ++calls.events)
  const execImpl = async (_, args) => {
    if (args[2] === 'rank-status') {
      ++calls.ranks
      const ranks = hooks.states.map((status, rank) => ({ rank, host: `host-${rank}`, status }))
      hooks.ranks?.()
      return { stdout: JSON.stringify({ status: new Set(hooks.states).size === 1 ? hooks.states[0] : 'partial', ranks }) }
    }
    assert.equal(args[2], 'start')
    assert.ok(args.includes('--dry-run'))
    ++calls.dry
    const data = { dryRun: true, modelId: id, repo: row.repo, revision: row.revision, downloadComplete: true,
      ranks: (row.nodeIds ?? ['a']).map((nodeId, rank) => ({ rank, nodeId, argv: ['runner', image] })),
      ...(paired && { launchTuning: { fields: [], defaults: {} } }) }
    await hooks.dry?.(data)
    return { stdout: JSON.stringify(data) }
  }
  const deployments = new DeploymentManager({ root, manager, execImpl, spawnImpl: () => assert.fail('unexpected controller') })
  t.after(() => {
    deployments.closeSnapshots()
    assert.equal(realpathSync(root), resolve(root))
    assert.ok(root.startsWith(prefix))
    rmSync(root, { recursive: true, force: true })
  })
  return { root, cluster, row, id, weight, plan, save, calls, hooks, manager, deployments, editor: deployments.launchEditor }
}

test('cold live reads defer all work, coalesce with fresh and legacy readers, and never write or self-poll', async t => {
  const { root, deployments: d, manager, id, calls, hooks } = fixture(t)
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  hooks.probe = () => { entered.resolve(); return release.promise }
  const contents = readdirSync(root, { recursive: true })
  const plan = t.mock.method(d, 'plan')
  const cold = await d.readSnapshot()
  assert.deepEqual([cold.models, cold.removedModels, cold.topology], [[], [], {}])
  assert.deepEqual([cold.refreshing, cold.lastUpdatedAt, cold.refreshError, d.snapshotPlan], [true, null, null, null])
  assert.equal(plan.mock.callCount(), 0)
  await entered.promise
  const reads = await Promise.all(Array.from({ length: 30 }, () => d.readSnapshot()))
  assert.ok(reads.every(item => item.refreshing && !item.models.length))
  const abort = new AbortController()
  const canceled = d.readSnapshot({ fresh: true, signal: abort.signal })
  const legacy = d.snapshot(), fresh = d.readSnapshot({ fresh: true })
  abort.abort()
  await assert.rejects(canceled, { name: 'AbortError' })
  const eventRead = once(manager, 'deployment-snapshot').then(() => d.readSnapshot())
  release.resolve()
  const [old, ready, event] = await Promise.all([legacy, fresh, eventRead])
  assert.equal(ready.lastUpdatedAt, old.updatedAt)
  assert.deepEqual([ready.stale, ready.refreshing, ready.refreshError], [false, false, null])
  assert.deepEqual(event, ready)
  assert.deepEqual(ready.models[0].actions, ['start'])
  assert.equal(d.snapshotPlan.models[0].id, id)
  assert.ok(!JSON.stringify(ready).includes(secret))
  assert.equal(plan.mock.callCount(), 1)
  old.models[0].actions.length = 0
  event.models[0].live.status = 'running'
  assert.deepEqual(await d.readSnapshot(), ready)
  assert.equal(plan.mock.callCount(), 1)
  assert.deepEqual(ready.models[0].launchPreference, launchPreference(manager, d, 'deployment', id))
  assert.deepEqual(calls, { hardware: 1, probes: 1, dry: 1, ranks: 0, events: 1 })
  assert.deepEqual(readdirSync(root, { recursive: true }), contents)
})

test('invalidation masks stale actions at once, discards obsolete scans and reschedules only once', async t => {
  const { deployments: d, hooks, calls, row, save } = fixture(t)
  await d.snapshot()
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  hooks.hardware = () => { entered.resolve(); return release.promise }
  const refresh = d.readSnapshot({ fresh: true })
  await entered.promise
  row.revision = 'replaced'; save()
  for (let i = 0; i < 5; ++i) d.invalidateSnapshot()
  const frozen = await d.readSnapshot()
  assert.equal(d.snapshotPlan, null)
  assert.deepEqual([frozen.refreshing, frozen.stale, frozen.models[0].actionsDisabled, frozen.models[0].actions], [true, true, true, []])
  release.resolve()
  const next = await refresh
  assert.equal(next.models[0].revision, row.revision)
  assert.deepEqual(next.models[0].actions, ['start'])
  assert.notEqual(next.models[0].launchPreference.identity, frozen.models[0].launchPreference.identity)
  assert.equal(calls.hardware, 3)
  assert.equal(calls.events, 1)
})

test('polling is reader-driven with a hard age limit; a slow scan rechecks changed process receipts', async t => {
  const { deployments: d, manager, id, hooks, calls } = fixture(t)
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  await d.snapshot()
  t.mock.timers.tick(4999)
  assert.equal((await d.readSnapshot()).refreshing, false)
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  hooks.hardware = () => { entered.resolve(); return release.promise }
  t.mock.timers.tick(1)
  const started = await d.readSnapshot()
  assert.deepEqual([started.refreshing, started.stale], [true, false])
  await entered.promise
  json(join(d.stateRoot, `${id}.json`), { id, status: 'downloading' })
  t.mock.timers.tick(25000)
  const stale = await d.readSnapshot()
  assert.deepEqual([stale.stale, stale.models[0].actions], [true, []])
  const ready = once(manager, 'deployment-snapshot')
  release.resolve()
  await ready
  const current = await d.readSnapshot()
  assert.equal(current.models[0].status, 'paused')
  assert.deepEqual(current.models[0].actions, [])
  assert.equal(calls.hardware, 2)
})

test('probe, scan and plan failures never expose sensitive errors or usable old actions; retry is bounded', async t => {
  const { deployments: d, hooks, calls, save } = fixture(t)
  const original = await d.snapshot()
  const fail = () => { throw new Error(secret) }
  d.probeAt = 0; hooks.probe = fail
  const failedProbe = await d.readSnapshot({ fresh: true })
  assert.equal(failedProbe.refreshError.code, 'DEPLOYMENT_PROBE_FAILED')
  assert.deepEqual(failedProbe.models[0].actions, [])
  delete hooks.probe; hooks.hardware = fail
  const failed = await d.readSnapshot({ fresh: true })
  assert.deepEqual([failed.lastUpdatedAt, failed.stale, failed.refreshing], [original.updatedAt, true, false])
  assert.ok(failed.refreshError.message)
  assert.ok(!JSON.stringify(failed).includes(secret))
  assert.deepEqual([failed.models[0].canStart, failed.models[0].canDelete, failed.models[0].actions], [false, false, []])
  for (let i = 0; i < 10; i++) assert.deepEqual(await d.readSnapshot(), failed)
  assert.equal(calls.hardware, 3)
  delete hooks.hardware
  json(d.planPath, { version: 1, models: [{ id: '../invalid' }] })
  await assert.rejects(d.snapshot(), { code: 'CLUSTER_DEPLOYMENT' })
  assert.equal((await d.readSnapshot()).models[0].actionsDisabled, true)
  save()
  const recovered = await d.readSnapshot({ fresh: true })
  assert.equal(recovered.refreshError, null)
  assert.deepEqual(recovered.models[0].actions, ['start'])
})

test('rank and job transitions are visible during a slow node probe, without borrowing a different rank identity', async t => {
  const { deployments: d, editor, hooks, id, calls } = fixture(t, { paired: true })
  const first = await d.readSnapshot({ fresh: true })
  assert.equal(first.models[0].launchNamedPreview, true)
  assert.deepEqual(first.models[0].actions, ['start'])
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  d.probeAt = 0; editor.rankChecks.get(id).at = 1
  hooks.probe = () => release.promise
  hooks.states = ['running', 'stopped']
  hooks.ranks = entered.resolve
  const refresh = d.readSnapshot({ fresh: true })
  await entered.promise
  const current = editor.rankChecks.get(id)
  await current.promise
  const partial = (await d.readSnapshot()).models[0]
  assert.deepEqual([partial.status, partial.pair.status, partial.actions, partial.actionsDisabled], ['partial', 'partial', [], true])
  editor.rankChecks.set(id, { key: 'different', value: { status: 'running', ranks: [{ host: secret }] } })
  const other = (await d.readSnapshot()).models[0]
  assert.equal(other.pair.status, 'unknown')
  assert.ok(!JSON.stringify(other).includes(secret))
  editor.rankChecks.set(id, current)
  const job = { id, status: 'starting', operation: 'start', startedAt: new Date(Date.now() - 2500).toISOString(),
    selection: { private: secret }, endpoint: secret, progress: { stage: 'weights', percent: 10 } }
  editor.jobs.set(id, job)
  const busy = (await d.readSnapshot()).models[0]
  assert.deepEqual([busy.stage, busy.status, busy.launchJob.progress.percent, busy.actions], ['weights', 'starting', 10, []])
  assert.ok(busy.launchJob.elapsedMs >= 2500)
  assert.ok(!JSON.stringify(busy).includes(secret))
  job.progress.percent = 60
  assert.equal((await d.readSnapshot()).models[0].launchJob.progress.percent, 60)
  assert.equal(busy.launchJob.progress.percent, 10)
  assert.deepEqual([calls.hardware, calls.ranks], [2, 2])
  release.resolve()
  assert.equal((await refresh).models[0].actionsDisabled, true)
  job.status = 'error'; job.completedAt = new Date().toISOString()
  const failed = await d.readSnapshot()
  assert.deepEqual([failed.models[0].launchJob.status, failed.models[0].actions, failed.refreshing], ['error', [], true])
  const after = await d.readSnapshot({ fresh: true })
  assert.deepEqual(after.models[0].actions, ['stop'])
})

test('large receipt projections are isolated and reused, but forced actions recheck receipts, controller, plan and files', async t => {
  const { deployments: d, cluster, plan, id, weight, save, hooks, calls } = fixture(t)
  const install = join(cluster, 'install.json')
  plan.modelUpgradeTargets = { [id]: { runtimeInstallRecord: install, imageId: image } }; save()
  const record = { installed: true, image: { id: image }, engineVersion: 'ok', transcript: secret.repeat(32_000) }
  json(install, record)
  const worker = t.mock.method(d.receipts, 'large')
  const card = (await d.snapshot()).models[0]
  assert.equal(card.runtime.version, 'ok')
  assert.ok(!JSON.stringify(card).includes(secret))
  assert.deepEqual((await d.snapshot()).models[0].actions, ['start'])
  assert.equal(worker.mock.callCount(), 1)
  writeFileSync(weight, 'resized')
  const attempt = () => d.action({ id, action: 'start' }, undefined, { onCommit: () => assert.fail('stale approval') })
  await assert.rejects(attempt(), { code: 'CLUSTER_DEPLOYMENT' })
  assert.equal(calls.dry, 2)
  assert.equal(worker.mock.callCount(), 2)
  assert.equal((await d.snapshot()).models[0].artifacts.complete, false)
  writeFileSync(weight, 'keep')
  json(install, { ...record, engineVersion: 'updated', selectionEnabled: false })
  const replaced = (await d.snapshot()).models[0]
  assert.equal(replaced.runtime.version, 'updated')
  assert.deepEqual(replaced.actions, [])
  json(install, { installed: true, image: { id: image } })
  hooks.dry = () => { plan.generation = 'changed'; save() }
  await assert.rejects(attempt(), /部署清单已更新/)
})

test('a slow display dry-run cannot overwrite a forced check or expose controller output', async t => {
  const { deployments: d, row, hooks, calls } = fixture(t)
  const release = Promise.withResolvers()
  hooks.dry = () => release.promise
  const old = d.controllerPlan(row), duplicate = d.controllerPlan(row)
  assert.equal(calls.dry, 1)
  hooks.dry = () => { throw new Error(secret) }
  const forced = await d.controllerPlan(row, { force: true })
  assert.equal(forced.ok, false)
  assert.ok(!JSON.stringify(forced).includes(secret))
  release.resolve()
  assert.deepEqual(await old, await duplicate)
  assert.equal(await d.controllerPlan(row), forced)
  assert.equal(calls.dry, 2)
})

test('receipt replacement while a worker is reading prevents the mutation from reaching commit', async t => {
  const { deployments: d, id, cluster, plan, save } = fixture(t)
  const install = join(cluster, 'replaced.json')
  plan.modelUpgradeTargets = { [id]: { runtimeInstallRecord: install, imageId: image } }; save()
  json(install, { installed: true, image: { id: image }, transcript: 'x'.repeat(140_000) })
  const read = d.receipts.large.bind(d.receipts)
  t.mock.method(d.receipts, 'large', async request => {
    const value = await read(request)
    json(install, { selectionEnabled: false })
    return value
  })
  await assert.rejects(d.action({ id, action: 'start' }, undefined, { onCommit: assert.fail }), /部署记录已变化/)
})

test('detached controller receipts bind pid and exit without claiming healthy service', async t => {
  const { deployments: d, id } = fixture(t)
  await d.snapshot()
  const child = Object.assign(new EventEmitter(), { pid: 8753, unref() {} })
  let committed = false
  d.spawn = () => { assert.equal(committed, true); queueMicrotask(() => child.emit('spawn')); return child }
  const result = await d.action({ id, action: 'start' }, undefined, { onCommit: () => { committed = true } })
  assert.deepEqual([result.status, d.controllerStatus(id).pid, d.controllerStatus(id).status], ['accepted', result.pid, 'starting'])
  assert.equal((await d.readSnapshot()).models[0].actionsDisabled, true)
  child.emit('close', 0)
  assert.equal(d.controllerStatus(id).status, 'completed')
  assert.ok(d.controllerStatus(id).elapsedMs >= 0)
  assert.equal((await d.readSnapshot({ fresh: true })).models[0].live.endpointHealthy, false)
})

test('shutdown cancels pending readers, never publishes late data, and cannot restart', async t => {
  const { deployments: d, hooks, calls } = fixture(t)
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  hooks.hardware = () => { entered.resolve(); return release.promise }
  const pending = d.readSnapshot({ fresh: true })
  await entered.promise
  d.closeSnapshots()
  await assert.rejects(pending, { name: 'AbortError' })
  release.resolve(); await setImmediate()
  await assert.rejects(d.readSnapshot(), { name: 'AbortError' })
  assert.equal(d.snapshotPlan, null)
  assert.equal(calls.events, 0)
})
