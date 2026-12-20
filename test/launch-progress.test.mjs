import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { appendFileSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { DeploymentLaunchEditor } from '../lib/deployment-launch.js'
import { launchPhase, safeLaunchMessage, setLaunchPhase, watchLaunch } from '../lib/launch-progress.js'

const GiB = 2 ** 30, id = 'pair', image = 'pinned-image', secret = 'never-echo-fixture'
const hosts = ['primary', 'peer']
const limits = { MIN_AVAIL_GIB: 110, FLOOR_GIB: 5, FLOOR_HARD_GIB: 4, SERVE_DIP_GIB: 2, MEMGUARD_GIB: 2.5, MEMGUARD_HARD_GIB: 1 }
const large = { CONTEXT: 1048576, PARALLEL: 2, POOL_TOKENS: 1835008, MAX_TOKENS: 65536, VISION: false }
const settings = { ...large, SESSIONS: false, PF_4K: true }
const poolFailure = 'error: kv: rank 0: a 3.06 GiB pool leaves 3.50 GiB at the worst measured serving point ' +
  '(MemAvailable 8.81 now - boot growth 0.25 - serving dip 2.00), under the 4.0 GiB hard floor (TF_DSV41_FLOOR_HARD_GIB); ' +
  'the largest pool that fits: 1,536,016 tokens (1,536,000 in whole pages; TF_DSV41_POOL_TOKENS)'
const privateData = value => assert.doesNotMatch(JSON.stringify(value), /never-echo-fixture|TF_DSV|--set|private-command|Bearer |launch_localinfer|\.log|bytes|argv|\.sh\b/i)

function directory(t) {
  const prefix = join(realpathSync(tmpdir()), 'localinfer-launch-progress-'), root = mkdtempSync(prefix)
  t.after(() => {
    assert.ok(root.startsWith(prefix))
    assert.equal(realpathSync(root), root)
    rmSync(root, { recursive: true, force: true })
  })
  return root
}

// Exercise the editor, including its compiled-profile and dry-run checks, with
// all control, hardware, credential, process and network boundaries stubbed.
async function fixture(t, values = settings) {
  const root = directory(t), stage = join(root, 'fixture'), helper = join(stage, 'launch_localinfer.sh')
  const row = { id, nodeIds: ['local', 'remote'], files: [{ size: 198 * GiB + 1 }], repo: 'fixture/repo', revision: 'a',
    endpoint: 'http://127.0.0.1:17890', remoteModelId: id, launchRecipe: { kind: 'mia-tensorfold-tp2', root: 'fixture' } }
  const plan = { models: [row], topology: { nodes: row.nodeIds.map((id, rank) => ({ id, hostname: hosts[rank], memoryAvailableBytes: 999 * GiB })) },
    modelUpgradeTargets: { [id]: { TP: 2, imageId: image, recipeCommit: 'pinned-recipe', rankPhysicalHosts: hosts, runtimeInstallRecord: 'record' } } }
  const receipt = { image: { id: image }, recipeRevision: 'pinned-recipe', verification: { wholeModelInferencePassed: true,
    bothNodesImageVerified: true, verifiedProfile: { context: 32768, poolTokens: 32768, parallel: 4, defaultMaxTokens: 4096, vision: false, sessions: false } } }
  const profile = { id: 'registered', deploymentId: id, baseUrl: row.endpoint, remoteModelId: id, enabled: true,
    connectMode: 'endpoint', inputModalities: ['text'], options: {}, apiKey: secret }
  const store = { value: { nodes: [], models: [profile] }, update(fn) { fn(this.value) } }
  const defaults = { ...limits, ...large, POOL_TOKENS: 2097152, PARALLEL: 4, VISION: true, KV_SPLIT: false, SESSION_RAM_MIB: 256,
    PF_4K: false, PF_WS_SHARE: true, SESSIONS: true, HEAD_NODE: hosts[0], PEER_NODE: hosts[1], IMAGE_ID: image,
    RECIPE_REVISION: receipt.recipeRevision, API_KEY: secret }
  const f = { root, stage, plan, profile, store, row, receipt, available: [119, 119], calls: [], dry: 0, probes: 0,
    status: 'stopped', runtime: new Map(), events: new EventEmitter(), patches: {} }
  const manager = { store, config: store.value, runtime: f.runtime, entry: () => ({ status: 'stopped' }), log: (_, m) => f.events.emit('log', m),
    cluster: { node: id => ({ id, enabled: true, kind: id === 'local' ? 'local' : 'ssh', apiKey: secret }), probeNode: async node => {
      const rank = row.nodeIds.indexOf(node.id)
      if (rank) assert.equal(node.apiKey, '')
      f.probes++
      return { health: { status: 'healthy' }, hardware: { memoryTotalBytes: 121 * GiB, memoryKind: 'unified', hostname: hosts[rank],
        memoryAvailableBytes: Math.floor(GiB * f.available[rank]), observedAt: new Date(Date.now() - (f.stale ? 60000 : 0)).toISOString() } }
    } } }
  const recipeLoader = async () => ({ protectedExecutable: helper, sourceFingerprint: 'fixture', defaults,
    lifecycle: { statusArgv: ['fixture', '--status'] }, fields: Object.entries(defaults).map(([key, value]) =>
      ({ key, type: typeof value, readOnly: typeof value === 'string' })), compile(overrides) {
      const effective = { ...defaults, ...overrides }
      if (effective.CONTEXT === 32768 && !Object.hasOwn(overrides, 'SESSIONS')) effective.SESSIONS = false
      const args = mode => ['fixture', helper, mode, '--set', `SESSIONS=${Number(effective.SESSIONS)}`, '--', JSON.stringify(overrides)]
      return { argv: args('--start'), previewArgv: args('--preview'), cwd: stage, env: { API_KEY: secret },
        context: effective.CONTEXT, parallel: effective.PARALLEL, poolTokens: effective.POOL_TOKENS,
        defaultMaxTokens: effective.MAX_TOKENS, vision: effective.VISION }
    } })
  const deployments = { manager, clusterRoot: root, stateRoot: join(root, 'state'), planPath: join(root, 'plan'), plan: () => plan,
    activityKey: () => 'unchanged', record: path => path === 'record' ? receipt : null,
    catalog: { assertActive() {}, run: (_id, _action, fn) => fn(), binding: () => ({ profile, catalogRevision: JSON.stringify(profile) }) },
    model: async () => ({ actions: ['start'], rankCount: 2, pair: await f.editor.pairStatus(row, { force: true }), live: {}, runtime: { imageId: image } }),
    exec: async (_, argv) => {
      const ranks = hosts.map((host, rank) => ({ rank, host, status: f.status, imageId: image, argv: ['private-command', secret] }))
      if (argv.includes('--status')) return { stdout: JSON.stringify({ status: f.status, ranks }) }
      assert.ok(argv.includes('--preview'))
      ++f.dry
      f.onDry?.()
      const v = { ...defaults, ...JSON.parse(argv.at(-1)) }
      return { stdout: JSON.stringify({ modelId: id, dryRun: true, ranks, context: v.CONTEXT, parallel: v.PARALLEL,
        poolTokens: v.POOL_TOKENS, defaultMaxTokens: v.MAX_TOKENS, vision: v.VISION, assets: { mode: 'prepare-before-stop', head: secret },
        ...(v.VISION && { sidecar: { host: hosts[0], imageId: image }, warnings: [`Vision sidecar on ${secret}`] }), ...f.patches }) }
    } }
  f.editor = new DeploymentLaunchEditor(deployments, { recipeLoader, spawnImpl: () => {
    f.calls.push('spawn')
    f.child = new EventEmitter()
    f.child.unref = () => {}
    queueMicrotask(() => f.child.emit('spawn'))
    return f.child
  } })
  f.call = (action, body = {}, signal) => f.editor.action({ id, action, ...body }, signal, { onCommit: () => f.calls.push('commit') })
  const { revision } = await f.call('options')
  const draft = { revision, values, extraArgs: [], laneContexts: [] }
  const { presets: [{ name, updatedAt }] } = await f.call('save-preset', { name: 'test', ...draft })
  f.ref = { name, updatedAt }
  f.manual = async () => {
    const { revision } = await f.call('save', draft)
    const { fingerprint } = await f.call('preview', { ...draft, revision })
    return { fingerprint }
  }
  f.log = join(deployments.stateRoot, `${id}-recipe-launch.log`)
  f.end = async () => {
    const done = once(f.events, 'log')
    f.child.emit('exit', 70)
    await done
    return f.editor.status(id)
  }
  return f
}

test('a two-rank deficit blocks named, automatic and both forms of manual start before the expensive launcher', async t => {
  const f = await fixture(t), before = structuredClone(f.store.value)
  f.available = [112, 111]
  const preview = await f.call('preview-preset', f.ref)
  assert.deepEqual(preview.values, large)
  assert.match(preview.reasons.join(''), /4K/)
  assert.match(preview.blocked, /Rank 0.*112.00 GiB.*缺口.*Rank 1.*111.00 GiB.*缺口/)
  assert.equal(preview.memory.kind, 'unified')
  assert.deepEqual(preview.memory.ranks.map(r => [r.rank, r.availableGiB, r.weightsGiB, r.reserveGiB, r.visionGiB]),
    [[0, 112, 99.5, 6, 0], [1, 111, 99.5, 6, 0]])
  for (const rank of preview.memory.ranks) {
    assert.equal(rank.requiredGiB - rank.availableGiB, rank.shortfallGiB)
    assert.equal(rank.kvGiB, large.POOL_TOKENS * 1790 / GiB)
    assert.equal(rank.prefillGiB, 2364 / 1024)
    assert.ok(Number.isFinite(Date.parse(rank.observedAt)))
  }
  assert.doesNotMatch(JSON.stringify(preview.memory), /primary|peer|host|secret|image/i)
  assert.equal(safeLaunchMessage(preview.blocked), preview.blocked)
  privateData(preview)
  await assert.rejects(f.call('start-preset', f.ref), { code: 'DEPLOYMENT_LAUNCH_BLOCKED', message: preview.blocked })
  assert.deepEqual(f.store.value, before)
  f.available = [108, 104]
  await assert.rejects(f.call('start-auto'), /Rank 0.*缺口.*Rank 1.*缺口/)
  assert.equal(f.dry, 0)
  const review = await f.manual()
  await assert.rejects(f.call('start', review), /Rank 0.*Rank 1/)
  await assert.rejects(f.editor.startSaved(f.row), /Rank 0.*Rank 1/)
  assert.equal(f.dry, 1)
  assert.deepEqual(f.calls, [])
  assert.equal(f.editor.status(id), null)
})

test('preview uses the exact selection, stays read-only and discloses only the typed summary', async t => {
  const f = await fixture(t), before = structuredClone(f.store.value)
  f.editor.previews.set(id, { fingerprint: 'manual' })
  const result = await f.call('preview-preset', f.ref)
  assert.equal(result.mode, 'preset')
  assert.deepEqual(result.values, large)
  assert.equal(result.blocked, undefined)
  assert.match(result.warnings.join(''), /准备/)
  f.patches = { warnings: [secret] }
  const blocked = await f.call('preview-preset', f.ref)
  assert.ok(blocked.blocked)
  privateData([result, blocked])
  for (const patch of [{ values: {} }, { restart: true }, { argv: [] }, { actionOverride: true }]) {
    await assert.rejects(f.call('preview-preset', { ...f.ref, ...patch }), { status: 400 })
  }
  await assert.rejects(f.call('preview-preset', { ...f.ref, updatedAt: '2000-01-01' }), { code: 'LAUNCH_PRESET_STALE' })
  assert.deepEqual(f.store.value, before)
  assert.deepEqual(f.calls, [])
  assert.equal(f.runtime.size, 0)
  assert.equal(f.editor.previews.get(id).fingerprint, 'manual')
})

test('short profile sessions come from the actual compiler; vision only charges the head; a clean restart does not double count resident weights', async t => {
  const short = { CONTEXT: 32768, POOL_TOKENS: 32768, MAX_TOKENS: 4096, VISION: false }
  const f = await fixture(t, short)
  f.available = [110.1, 110.1]
  assert.equal((await f.call('preview-preset', f.ref)).blocked, undefined)
  const g = await fixture(t, { ...short, VISION: true })
  g.available = [115, 111]
  const plan = await g.call('preview-preset', g.ref)
  assert.match(plan.blocked, /Rank 0.*116.00 GiB/)
  assert.doesNotMatch(plan.blocked, /Rank 1/)
  g.available = [117, 111]
  const ok = await g.call('preview-preset', g.ref)
  assert.equal(ok.blocked, undefined)
  privateData(ok)
  g.status = 'running'; g.available = [7, 8]
  assert.equal((await g.call('preview-preset', g.ref)).memory, undefined, 'resident ranks do not get a fabricated cold budget')
  await assert.rejects(g.call('start-preset', g.ref), { code: 'DEPLOYMENT_RECIPE_STOP_REQUIRED' })
  await g.call('start-preset', { ...g.ref, restart: true })
  assert.deepEqual(g.calls, ['commit', 'spawn'])
  assert.deepEqual(g.editor.status(id).capacity, { ...short, PARALLEL: 4, VISION: true })
  await g.end()
})

test('recheck rejects stale counters, receipt changes, rank mismatch and post-dry-run drops; cancellation ends at dispatch', async t => {
  const f = await fixture(t)
  f.stale = true
  await assert.rejects(f.call('start-preset', f.ref), /实时可用内存/)
  f.stale = false
  f.patches = { poolTokens: 32768 }
  await assert.rejects(f.call('start-preset', f.ref), { code: 'DEPLOYMENT_LAUNCH_BLOCKED' })
  f.patches = {}
  f.onDry = () => { f.receipt.checkedAt = 'new' }
  await assert.rejects(f.call('start-preset', f.ref), { code: 'DEPLOYMENT_LAUNCH_CHANGED' })
  f.onDry = () => { f.available = [100, 109] }
  await assert.rejects(f.call('start-preset', f.ref), /Rank 0.*Rank 1/)
  f.available = [118, 118]
  const cancel = new AbortController()
  f.onDry = () => cancel.abort()
  await assert.rejects(f.call('start-preset', f.ref, cancel.signal), { name: 'AbortError' })
  assert.deepEqual(f.calls, [])
  const dispatch = new AbortController()
  f.onDry = undefined
  await f.call('start-preset', f.ref, dispatch.signal)
  dispatch.abort()
  assert.deepEqual(f.calls, ['commit', 'spawn'])
  assert.equal(f.editor.status(id).status, 'starting')
  await f.end()
})

test('manual and automatic starts commit once after recheck, never after a cancelled dry run', async t => {
  for (const action of ['start', 'start-auto']) {
    const f = await fixture(t)
    const args = action === 'start' ? await f.manual() : {}
    const controller = new AbortController()
    f.onDry = () => controller.abort()
    await assert.rejects(f.call(action, args, controller.signal), { name: 'AbortError' })
    assert.deepEqual(f.calls, [])
    f.onDry = undefined
    await f.call(action, args)
    assert.deepEqual(f.calls, ['commit', 'spawn'])
    assert.ok(f.probes >= 4)
    await f.end()
  }
})

test('a matching image can qualify its first manual run without inventing a measured profile for Auto', async t => {
  const f = await fixture(t)
  f.receipt.verification = { bothNodesImageVerified: true }
  assert.match((await f.call('preview-auto')).blocked, /实测记录/)
  const candidate = await f.call('preview-preset', f.ref)
  assert.match(candidate.reasons.join(''), /尚无推理基线/)
  assert.equal(candidate.blocked, undefined)
  f.receipt.image.id = 'different'
  await assert.rejects(f.call('start-preset', f.ref), { code: 'DEPLOYMENT_LAUNCH_BLOCKED' })
  assert.deepEqual(f.calls, [])
})

test('only allowlisted live phases survive in memory, then a failed exit surfaces the actual KV floor and whole-page limit', async t => {
  const f = await fixture(t)
  t.mock.timers.enable({ apis: ['setInterval'] })
  await f.call('start-preset', f.ref)
  const status = () => f.editor.status(id)
  const stage = async expected => {
    for (let i = 0; i < 100 && status().progress.stage !== expected; ++i) {
      t.mock.timers.tick(1000)
      await delay(5)
    }
    const job = status()
    assert.equal(job.progress.stage, expected)
    assert.equal(job.progress.label, launchPhase(expected))
    assert.equal(job.phase, job.progress.label)
    assert.equal(job.lastActivityAt, job.progress.updatedAt)
    assert.ok(job.elapsedMs >= 0)
    assert.equal(job.progress.percent, undefined)
    privateData(job)
  }
  const run = join(f.stage, 'runtime', 'localinfer-launches', 'start.AbCdEf09')
  await delay(10) // distinct filesystem timestamp from the start marker
  mkdirSync(run, { recursive: true })
  appendFileSync(f.log, `Mia 1214 launch records: ${run}\n`)
  writeFileSync(join(run, 'aot-build.log'), `aot-needs: ${secret}\n`)
  await stage('aot')
  const last = status().lastActivityAt
  appendFileSync(f.log, `Bearer ${secret}\n[4/5] Loading: ${secret}\n`)
  await stage('weights')
  assert.ok(Date.parse(status().lastActivityAt) >= Date.parse(last))
  appendFileSync(f.log, `  │ info: kv: before the pool: rank 1 pool ${secret}\n`)
  await stage('kv')
  appendFileSync(f.log, `[5/5] Smoke test: ${secret}\n`)
  await stage('health')
  appendFileSync(f.log, `${secret.repeat(8192)}\nMia 1214: Monitored launch failed. See /${secret}\n`)
  writeFileSync(join(run, 'rank0-failure.log'), `2026-01-01T00:00:00.123456789Z ${poolFailure}\nBearer ${secret}\n`)
  const failed = await f.end()
  assert.equal(failed.status, 'error')
  assert.equal(failed.progress.stage, 'failed')
  assert.match(failed.error, /Rank 0.*1835008.*3\.50 GiB.*4\.00 GiB.*1536000.*缩小/)
  assert.equal(safeLaunchMessage(failed.error), failed.error)
  assert.equal(safeLaunchMessage(`${failed.error} ${secret}`), undefined)
  privateData(failed)
})

test('out-of-root, stale, linked and replaced files cannot supply failure diagnostics', { skip: process.platform === 'win32' }, async t => {
  const root = directory(t), log = join(root, 'runner.log'), base = join(root, 'logs')
  const run = join(base, 'start.12345678'), other = join(root, 'start.87654321')
  mkdirSync(run, { recursive: true }); mkdirSync(other)
  const source = join(other, 'startup.log')
  writeFileSync(source, poolFailure)
  const sample = async (path, replace) => {
    writeFileSync(log, `Mia 1214 launch records: ${path}\n`)
    const job = { startedAt: new Date(Date.now() - 1000).toISOString() }
    setLaunchPhase(job, 'preflight')
    const pinned = statSync(log)
    if (replace) replace()
    return watchLaunch(job, { log, pinned, root: base, poolTokens: large.POOL_TOKENS })(true)
  }
  assert.equal(await sample(other), undefined)
  symlinkSync(source, join(run, 'startup.log'))
  linkSync(source, join(run, 'rank0-failure.log'))
  writeFileSync(join(run, 'rank1-failure.log'), poolFailure)
  utimesSync(join(run, 'rank1-failure.log'), new Date(0), new Date(0))
  assert.equal(await sample(run), undefined)
  const link = join(base, 'start.ABCDEFGH')
  symlinkSync(other, link, 'dir')
  assert.equal(await sample(link), undefined)
  assert.equal(await sample(run, () => linkSync(log, join(root, 'linked'))), undefined)
  assert.equal(safeLaunchMessage(`apiKey=${secret}`), undefined)
})
