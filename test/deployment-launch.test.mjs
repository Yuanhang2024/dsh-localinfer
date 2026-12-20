import { strict as assert } from 'node:assert'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DeploymentLaunchEditor } from '../lib/deployment-launch.js'

const row = { id: 'tp2', repo: 'test/tp2', revision: 'abcd', endpoint: 'http://127.0.0.1:49002', remoteModelId: 'tp2-fixture', launchRecipe: { kind: 'mia-tensorfold-tp2' } }

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'localinfer-launch-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const model = { id: 'registered', deploymentId: 'tp2', nodeId: 'cluster', connectMode: 'endpoint', enabled: true, baseUrl: row.endpoint, remoteModelId: row.remoteModelId, options: {} }
  const calls = []
  let rankStates = ['running', 'running'], stopStates = ['stopped', 'stopped'], inflight = 0
  const store = { value: { models: [model] }, update(fn) { fn(this.value) } }
  const manager = { store, config: store.value, entry: () => ({ inflight }), model: () => model,
    discoverEndpoint: async () => calls.push('verify'), stop: async () => calls.push('disconnect'), start: async () => calls.push('connect'), log() {} }
  const recipeLoader = async () => ({
    fields: [{ key: 'CONTEXT', label: 'Context', type: 'integer' }, { key: 'PARALLEL', label: 'Parallel', type: 'integer' }, { key: 'POOL_TOKENS', label: 'Pool', type: 'integer' }],
    defaults: { CONTEXT: 1024, PARALLEL: 2, POOL_TOKENS: 2048 },
    lifecycle: { cwd: root, env: {}, statusArgv: ['/bin/bash', 'launch.sh', '--status'], stopArgv: ['/bin/bash', 'launch.sh', '--stop'] },
    compile(values, extra) {
      const config = { ...this.defaults, ...values }
      const flags = [`--context=${config.CONTEXT}`, `--parallel=${config.PARALLEL}`, `--pool=${config.POOL_TOKENS}`, ...extra]
      return { cwd: root, env: {}, argv: ['/bin/bash', 'launch.sh', 'start', ...flags], previewArgv: ['/bin/bash', 'launch.sh', 'preview', ...flags],
        context: config.CONTEXT, parallel: config.PARALLEL, poolTokens: config.POOL_TOKENS }
    },
  })
  const engine = new DeploymentLaunchEditor({ manager, stateRoot: root, plan: () => ({models:[row]}),
    exec: async (file, args) => {
      calls.push([file, ...args])
      if (args.includes('--status')) {
        return { stdout: JSON.stringify({ status: rankStates[0] === rankStates[1] ? rankStates[0] : 'partial',
          ranks: rankStates.map((status, rank) => ({ rank, status, host: rank === 0 ? 'primary' : 'worker' })) }) }
      }
      return { stdout: JSON.stringify({ ranks: [{ rank: 0, host: 'primary', command: 'docker run head' }, { rank: 1, host: 'worker', command: 'ssh -6 worker docker run peer' }] }) }
    } }, {
    recipeLoader,
    spawnImpl: (file, args) => {
      calls.push([file, ...args]); const child = new EventEmitter(); child.unref = () => {}
      queueMicrotask(() => child.emit('spawn'))
      setImmediate(() => {
        if (args.includes('--stop')) rankStates = stopStates
        child.emit('exit', 0, null)
      })
      return child
    },
  })
  return { engine, store, calls, model, setStopStates: value => { stopStates = value }, setInflight: value => { inflight = value } }
}

test('saved, reviewed deployment parameters produce the exact launched command and connect after verification', async t => {
  const { engine, store, calls, model } = await fixture(t)
  const opts = await engine.action({ action: 'options', id: row.id })
  const draft = { id: row.id, revision: opts.revision, values: { ...opts.values, CONTEXT: 512 }, extraArgs: ['--temperature', '0.6'], laneContexts: [256, 512] }
  const draftPreview = await engine.action({ action: 'preview', ...draft })
  assert.match(draftPreview.command, /start --context=512 .*--temperature 0\.6/)
  assert.equal(draftPreview.ranks.length, 2)
  assert.equal(Object.hasOwn(store.value, 'deploymentLaunchProfiles'), false)
  await assert.rejects(engine.action({ action: 'start', id: row.id, fingerprint: draftPreview.fingerprint }), { code: 'DEPLOYMENT_PREVIEW_REQUIRED' })
  const saved = await engine.action({ action: 'save', ...draft })
  assert.notEqual(saved.revision, draft.revision)
  await assert.rejects(engine.action({ action: 'save', ...draft }), { code: 'DEPLOYMENT_LAUNCH_CHANGED' })
  const preview = await engine.action({ action: 'preview', ...draft, revision: saved.revision })
  await engine.action({ action: 'start', id: row.id, fingerprint: preview.fingerprint })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls.at(-5), ['/bin/bash', 'launch.sh', 'start', '--context=512', '--parallel=2', '--pool=2048', '--temperature', '0.6'])
  assert.deepEqual(calls.slice(-4), ['verify', ['/bin/bash', 'launch.sh', '--status'], 'disconnect', 'connect'])
  assert.deepEqual(model.laneContexts, [256, 512])
  assert.equal(engine.status(row.id).status, 'running')
})

test('paired stop excludes inference until both ranks are verified stopped', async t => {
  const { engine, calls, model, setInflight } = await fixture(t)
  setInflight(1)
  await assert.rejects(engine.stop(row), { code: 'MODEL_BUSY' })
  setInflight(0)
  assert.equal((await engine.stop(row)).status, 'stopping')
  assert.equal(engine.blocksInference({ ...model, deploymentId: undefined }), true)
  await assert.rejects(engine.stop(row), { code: 'DEPLOYMENT_LAUNCH_BUSY' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, [['/bin/bash', 'launch.sh', '--stop'], ['/bin/bash', 'launch.sh', '--status'], 'disconnect'])
  assert.equal(engine.status(row.id).status, 'stopped')
  assert.equal(engine.blocksInference(model), false)
})

test('a successful stop process cannot confirm success when one rank is still running', async t => {
  const { engine, calls, setStopStates } = await fixture(t)
  setStopStates(['stopped', 'running'])
  await engine.stop(row)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(engine.status(row.id).status, 'error')
  assert.equal((await engine.pairStatus(row)).status, 'partial')
  assert.ok(!calls.includes('disconnect'))
})

test('a deployment cannot reserve more declared per-lane tokens than its shared pool', async t => {
  const { engine, calls } = await fixture(t)
  const opts = await engine.action({ action: 'options', id: row.id })
  await assert.rejects(engine.action({ action: 'preview', id: row.id, revision: opts.revision,
    values: { ...opts.values, POOL_TOKENS: 768 }, laneContexts: [512, 1024], extraArgs: [] }), { code: 'DEPLOYMENT_LANE_CONTEXT' })
  assert.equal(calls.length, 0)
})
