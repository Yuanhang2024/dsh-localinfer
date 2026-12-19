import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { capacityShortage, launchPhase } from '../lib/launch-progress.js'
import { OperationQueue } from '../lib/operation-queue.js'

const secret = 'Bearer sensitive-token --api-key=private-credential /private/model.sh https://user:pass@secret.invalid'
const clean = value => assert.doesNotMatch(JSON.stringify(value), /sensitive|private|\.sh|credential|pass@|secret|Bearer|--api-key/i)
const request = (id = 'first', operation = 'start', scope = 'model', extra = {}) => ({
  id, operation, scope, requestId: randomUUID(), payload: { action: operation, id, ...extra },
})
const probe = id => request(id, 'probe', 'node')
const deploy = (id = 'pair', operation = 'start') => request(id, operation, 'deployment')
const conflict = { code: 'OPERATION_BUSY', status: 409 }
const accepted = () => ({ ok: true })

function fixture(t, options = {}) {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const intervals = t.mock.method(globalThis, 'setInterval')
  const clear = t.mock.method(globalThis, 'clearInterval')
  const forbidden = t.mock.fn(() => { throw new Error('Unexpected I/O or implicit lifecycle action') })
  const nodes = [
    { id: 'local', kind: 'local' }, { id: 'a', kind: 'ssh', host: 'a.example' },
    { id: 'alias', kind: 'ssh', host: 'a-alt.example' }, { id: 'b', kind: 'ssh', host: '2001:db8::b' },
    { id: 'c', kind: 'ssh', host: 'c.example' }, { id: 'd', kind: 'ssh', host: 'd.example' },
    { id: 'deployment-pair', kind: 'endpoint', baseURL: 'https://farm.example:8080/v1' },
  ]
  const models = [
    { id: 'first', port: 19000 }, { id: 'second', port: 19001 },
    { id: 'remote', nodeId: 'a', port: 19000 }, { id: 'other', nodeId: 'c', port: 19000 },
    { id: 'sharded', nodeId: 'local', rpcNodeIds: ['a'] },
    { id: 'named', launchPresets: [{ name: 'selected', patch: { rpcNodeIds: ['alias'] } }] },
    { id: 'serving', connectMode: 'endpoint', deploymentId: 'pair', nodeId: 'deployment-pair', baseUrl: 'https://farm.example:8080' },
    { id: 'direct', connectMode: 'endpoint', baseUrl: 'http://farm.EXAMPLE:8080/v1' },
    { id: 'loopback', connectMode: 'endpoint', baseUrl: 'http://[::1]:19000' },
    { id: 'ipv6', connectMode: 'endpoint', baseUrl: 'http://[2001:0db8:0:0:0:0:0:b]:19000' },
  ]
  const cache = new Map(['a', 'alias'].map(id => [id, { hardware: { physicalNodeId: 'physical-a' } }]))
  const manager = {
    config: { models, nodes, revision: 1, settings: { multiModel: true, maxLoadedModels: 0 } },
    runtime: new Map(models.map(model => [model.id, { status: 'stopped' }])), conversions: new Map(),
    cluster: { cache, list: forbidden, probe: forbidden }, status: forbidden, start: forbidden, stop: forbidden,
  }
  const plan = {
    topology: { nodes: [{ id: 'a', aliases: ['rank0'] }, { id: 'b' }, { id: 'c' }, { id: 'd' }] },
    models: [
      { id: 'pair', revision: 'one', endpoint: 'https://farm.example:8080', nodeIds: ['rank0', 'b'] },
      { id: 'pair2', nodeIds: ['b', 'c'] }, { id: 'pair3', launchRecipe: { nodeIds: ['c', 'd'] } },
    ],
  }
  const jobs = new Map(), controllers = new Map()
  const deployments = {
    snapshotPlan: structuredClone(plan), plan: t.mock.fn(() => structuredClone(plan)), snapshot: forbidden,
    launchEditor: { jobs, status: t.mock.fn(id => jobs.has(id) ? { ...jobs.get(id) } : null) },
    children: new Map(), controllerStatus: id => controllers.get(id), catalog: { pending: new Map() },
  }
  const changes = [], queue = new OperationQueue({ manager, deployments, onChange: job => changes.push(job), ...options })
  const current = receipt => queue.list().find(job => job.jobId === receipt.jobId)
  const tick = () => t.mock.timers.tick(400)
  const timers = () => intervals.mock.callCount() - clear.mock.calls.filter(call => call.arguments[0]).length
  t.after(() => {
    queue.close()
    assert.equal(forbidden.mock.callCount(), 0)
    clean(changes)
  })
  return { queue, manager, deployments, plan, changes, tick, current, timers, jobs, controllers }
}

test('explicit submission is immediate, replay-safe, private, and never starts work from a list read', async t => {
  const { queue, changes, timers, manager } = fixture(t)
  assert.deepEqual(queue.list(), [])
  const input = request('first', 'start', 'model', { script: secret, patch: { options: { name: secret } } })
  const execute = t.mock.fn(async () => ({ status: 'running', script: secret, credentials: secret }))
  const queued = queue.submit(input, execute)
  assert.equal(queued.status, 'queued')
  assert.equal(queued.cancellable, true)
  assert.deepEqual(queue.list(), [queued])
  const retry = { ...input, payload: Object.fromEntries(Object.entries(input.payload).reverse()), requestId: input.requestId.toUpperCase() }
  assert.deepEqual(queue.submit(retry, execute), queued)
  assert.throws(() => queue.submit({ ...input, payload: { ...input.payload, script: 'changed' } }, accepted), { code: 'OPERATION_REQUEST_REUSED' })
  assert.throws(() => queue.submit({ ...request('second'), requestId: input.requestId }, accepted), { status: 409 })
  await Promise.resolve()
  assert.equal(execute.mock.callCount(), 0)
  queued.status = 'cancelled'
  queue.list()[0].status = 'cancelled'
  await turn()
  assert.equal(execute.mock.callCount(), 1)
  assert.deepEqual(changes.map(job => job.status), ['queued', 'running', 'succeeded'])
  const [done] = queue.list()
  assert.equal(done.cancellable, false)
  assert.equal(done.requestId, input.requestId)
  for (const date of [done.startedAt, done.updatedAt, done.completedAt]) assert.equal(new Date(date).toISOString(), date)
  manager.config.models.shift()
  assert.deepEqual(queue.submit(input, execute), done)
  assert.equal(timers(), 0)
  clean([queued, done, queue.list()])
})

test('rejects unrecognized operations, misbound payloads, malformed identifiers and cold deployments', t => {
  const { queue, deployments } = fixture(t)
  for (const input of [null, request('first', 'resume'), request('first', 'probe'), request('a', 'start', 'node'),
    request('first', 'start', '__proto__'), request('../private'), { ...request(), requestId: secret },
    request('first', 'start', 'model', { action: 'stop' }), request('first', 'start', 'model', { id: 'second' })]) {
    assert.throws(() => queue.submit(input, accepted), { status: 400, code: 'INVALID_OPERATION' })
  }
  for (const input of [request('missing'), probe('missing'), deploy('missing')]) {
    assert.throws(() => queue.submit(input, accepted), { status: 404 })
  }
  deployments.snapshotPlan = null
  assert.throws(() => queue.submit(deploy(), accepted), { status: 409 })
  assert.equal(deployments.plan.mock.callCount(), 0)
  assert.deepEqual(queue.list(), [])
  assert.throws(() => queue.cancel('missing'), { status: 404 })
})

test('a queued cancellation is final; an aborting preflight retains its lock until cleanup', async t => {
  const { queue, current } = fixture(t)
  const input = request(), execute = t.mock.fn(accepted)
  const queued = queue.submit(input, execute)
  assert.equal(queue.cancel(queued.jobId).status, 'cancelled')
  assert.deepEqual(queue.submit(input, execute), current(queued))
  const release = Promise.withResolvers()
  let signal
  const waiting = queue.submit(request(), async (pending, report) => {
    signal = pending
    report({ stage: 'waiting', cancellable: true })
    await release.promise
    pending.throwIfAborted()
  })
  await turn()
  assert.equal(execute.mock.callCount(), 0)
  assert.equal(current(waiting).cancellable, true)
  assert.equal(queue.cancel(waiting.jobId).stage, 'cancelling')
  assert.equal(signal.aborted, true)
  assert.throws(() => queue.submit(request(), accepted), conflict)
  release.resolve()
  await turn()
  assert.equal(current(waiting).status, 'cancelled')
  assert.equal(queue.submit(request(), accepted).status, 'queued')
})

test('an active launch is never cancelled, even if a late report tries to reopen preflight', async t => {
  const { queue, current, changes } = fixture(t)
  const release = Promise.withResolvers()
  let signal
  const receipt = queue.submit(request(), async (pending, report) => {
    signal = pending
    report({ stage: 'preflight', cancellable: true })
    report({ stage: 'starting', label: secret })
    report({ stage: 'waiting', cancellable: true })
    await release.promise
  })
  await turn()
  assert.equal(current(receipt).cancellable, false)
  assert.throws(() => queue.cancel(receipt.jobId), { status: 409, code: 'OPERATION_NOT_CANCELLABLE' })
  const count = changes.length
  queue.close()
  queue.close()
  assert.equal(signal.aborted, false)
  release.resolve()
  await turn()
  assert.equal(changes.length, count)
  assert.throws(() => queue.submit(request(), accepted), { status: 503 })
})

test('a cooperative deployment must revalidate before commit, including a late cancellation', async t => {
  const { queue, current, manager } = fixture(t)
  const spawn = t.mock.fn(accepted)
  const pending = () => {
    const ready = Promise.withResolvers()
    const receipt = queue.submit(deploy(), async (_signal, report) => {
      report({ stage: 'preflight', cancellable: true })
      await ready.promise
      report({ stage: 'starting', cancellable: false })
      spawn()
    })
    return { receipt, ready }
  }
  const first = pending()
  await turn()
  assert.equal(current(first.receipt).cancellable, true)
  manager.config = structuredClone(manager.config)
  first.ready.resolve()
  await turn()
  assert.equal(current(first.receipt).error.code, 'OPERATION_STALE')
  const second = pending()
  await turn()
  queue.cancel(second.receipt.jobId)
  second.ready.resolve()
  await turn()
  assert.equal(current(second.receipt).status, 'cancelled')
  assert.equal(spawn.mock.callCount(), 0)
})

test('model, SSH aliases, endpoint aliases, rank placements and probes share locks but unrelated nodes do not', async t => {
  const { queue, deployments, current } = fixture(t)
  const callback = t.mock.fn(accepted)
  const first = queue.submit(deploy(), accepted)
  assert.equal(deployments.plan.mock.callCount(), 0)
  for (const pending of [deploy('pair', 'stop'), deploy('pair2'), probe('a'), probe('alias'), probe('b'), probe('deployment-pair'),
    request('remote'), request('serving'), request('direct'), request('ipv6'), request('sharded'),
    request('named', 'start-preset', 'model', { name: 'selected' }),
    request('first', 'start', 'model', { patch: { rpcNodeIds: ['alias'] } }),
    request('first', 'start', 'model', { patch: { options: { rpc: '[2001:db8::b]:51234' } } })]) {
    assert.throws(() => queue.submit({ ...pending, force: true }, callback), conflict)
  }
  const other = queue.submit(deploy('pair3', 'start-auto'), accepted)
  const local = queue.submit(request(), accepted)
  assert.throws(() => queue.submit(request('loopback'), callback), conflict)
  await turn()
  for (const item of [first, other, local]) assert.equal(current(item).status, 'succeeded')
  assert.equal(callback.mock.callCount(), 0)
  queue.submit(request('remote'), accepted)
  queue.submit(request('other'), accepted) // same port, different machine
  assert.throws(() => queue.submit(deploy(), accepted), conflict)
})

test('pre-existing operations and old loaded bindings cannot be bypassed; no unrelated eviction', t => {
  const { queue, manager, deployments, jobs } = fixture(t)
  const state = manager.runtime.get('remote')
  Object.assign(state, { status: 'starting', loadedModel: { id: 'remote', nodeId: 'c' } })
  for (const input of [probe('c'), probe('alias'), deploy()]) assert.throws(() => queue.submit(input, accepted), conflict)
  state.status = 'running'
  deployments.children.set('pair', 1)
  assert.throws(() => queue.submit(probe('a'), accepted), conflict)
  deployments.children.clear()
  jobs.set('pair', { status: 'stopping' })
  assert.throws(() => queue.submit(request('sharded'), accepted), conflict)
  jobs.clear()
  manager.config.settings.multiModel = false
  Object.assign(manager.runtime.get('second'), { status: 'running', child: {} })
  assert.throws(() => queue.submit(request(), accepted), { status: 409, code: 'MODEL_BUSY' })
  manager.config.settings = { multiModel: true, maxLoadedModels: 1 }
  assert.throws(() => queue.submit(request('first', 'start-auto'), accepted), { code: 'MODEL_BUSY' })
  queue.submit(request('other'), accepted)
})

test('legacy guard checks active reservations only, without warming snapshots or acquiring jobs', async t => {
  const { queue, deployments, manager } = fixture(t, { maxActive: 1 })
  const release = Promise.withResolvers()
  queue.submit(request('remote'), () => release.promise)
  assert.throws(() => queue.assertAvailable(deploy()), conflict)
  assert.throws(() => queue.assertAvailable(probe('alias')), conflict)
  assert.throws(() => queue.assertAvailable(request('first', 'start', 'model', { patch: { rpcNodeIds: ['a'] } })), conflict)
  assert.equal(queue.assertAvailable(deploy('pair3')), undefined)
  assert.equal(queue.assertAvailable(request('other')), undefined)
  await turn()
  assert.throws(() => queue.assertAvailable(request('remote', 'stop')), conflict)
  release.resolve()
  await turn()
  deployments.snapshotPlan = null
  manager.runtime.get('remote').status = 'starting'
  for (const input of [deploy(), deploy('missing'), request('remote'), request('missing')]) {
    assert.equal(queue.assertAvailable(input), undefined)
  }
  assert.equal(deployments.plan.mock.callCount(), 0)
  assert.equal(queue.list().length, 1)
})

test('replacement, revision drift, changed intent or new runtime ownership abort before invoking the callback', async t => {
  const { queue, manager, current, plan } = fixture(t)
  const execute = t.mock.fn(accepted)
  for (const [input, replace] of [
    [request(), () => { manager.config = structuredClone(manager.config) }],
    [request(), () => { manager.config.models[0] = { ...manager.config.models[0] } }],
    [probe('a'), () => { manager.config.revision++ }],
    [probe('a'), () => { manager.config.nodes[1] = { ...manager.config.nodes[1] } }],
    [request('first', 'start-preset'), input => { input.payload.name = 'replacement' }],
    [request('first', 'stop'), () => { manager.runtime.set('first', { status: 'stopped' }) }],
    [deploy(), () => { plan.models[0].revision = 'changed' }],
  ]) {
    const receipt = queue.submit(input, execute)
    replace(input)
    await turn()
    assert.equal(current(receipt).error?.code, 'OPERATION_STALE')
  }
  assert.equal(execute.mock.callCount(), 0)
})

test('only a targeted Stop may interrupt the same active conversion; both reservations survive until exit', async t => {
  const {queue,manager,current,tick} = fixture(t)
  const record = {progress:'start'}
  const convert = queue.submit(request('first','convert'),()=>{
    manager.conversions.set('first',record)
    return {status:'converting'}
  })
  await turn()
  assert.doesNotThrow(()=>queue.assertAvailable(request('first','stop')))
  assert.throws(()=>queue.submit(request('first','start'),accepted),conflict)
  const stop=queue.submit(request('first','stop'),()=>{
    record.stopRequested=true
    return {status:'stopping'}
  })
  await turn();tick()
  assert.equal(current(convert).stage,'cancelling')
  assert.throws(()=>queue.submit(request('first','start'),accepted),conflict)
  manager.conversions.delete('first');tick()
  assert.equal(current(convert).status,'cancelled');assert.equal(current(stop).status,'succeeded')
})

test('follow the original model entry through loading, stop and conversion with one idle-free timer', async t => {
  const { queue, manager, current, tick, timers } = fixture(t)
  const state = manager.runtime.get('first')
  const modelAction = (operation, status) => queue.submit(request('first', operation), () => {
    state.status = status
    return { status, id: 'first', argv: secret }
  })
  const start = modelAction('start-auto', 'starting')
  await turn()
  assert.equal(current(start).status, 'running')
  assert.equal(timers(), 1)
  assert.throws(() => queue.cancel(start.jobId), { status: 409 })
  assert.throws(() => queue.submit(request('first', 'stop'), accepted), conflict)
  state.progress = { stage: 'weights', percent: 28, label: secret, unsafe: secret, updatedAt: secret }
  tick()
  const progress = current(start).progress
  assert.equal(progress.percent, 28)
  assert.equal(progress.label, launchPhase('weights'))
  progress.percent = 0
  assert.equal(current(start).progress.percent, 28)
  state.status = 'running'
  delete state.progress
  tick()
  assert.equal(current(start).status, 'succeeded')
  assert.equal(timers(), 0)
  const stop = modelAction('stop', 'stopping')
  await turn()
  assert.equal(current(stop).status, 'running')
  state.status = 'stopped'
  tick()
  assert.equal(current(stop).status, 'succeeded')
  const conversion = queue.submit(request('first', 'convert'), () => {
    manager.conversions.set('first', { progress: secret })
    return { status: 'converting' }
  })
  await turn()
  tick()
  assert.equal(current(conversion).stage, 'converting')
  manager.conversions.clear()
  state.status = 'error'
  state.lastError = secret
  tick()
  assert.equal(current(conversion).status, 'failed')
  assert.equal(timers(), 0)
  const original = modelAction('start', 'starting')
  await turn()
  manager.runtime.set('first', { status: 'running' })
  tick()
  assert.equal(current(original).error.code, 'OPERATION_STATUS_CHANGED')
})

test('deployment start/stop follow live editor progress and reject a replacement job', async t => {
  const { queue, jobs, current, tick, timers } = fixture(t)
  const when = '2026-01-01T12:01:02.000Z'
  const launch = (operation, status) => queue.submit(deploy('pair', operation), () => {
    jobs.set('pair', { id: 'pair', status, startedAt: when, log: secret, lastActivityAt: when,
      progress: { stage: status === 'starting' ? 'aot' : 'stopping', label: secret, updatedAt: when, percent: 0 } })
    return { id: 'pair', status, plan: { token: secret } }
  })
  const receipt = launch('start-preset', 'starting')
  const other = queue.submit(request(), () => {
    jobs.set('ignored', { status: 'stopped' })
    return { status: 'running' }
  })
  await turn()
  const active = current(receipt)
  assert.equal(active.status, 'running')
  assert.equal(active.lastActivityAt, when)
  assert.deepEqual(active.progress, { stage: 'aot', label: launchPhase('aot'), updatedAt: when, percent: 0 })
  assert.equal(timers(), 1)
  assert.equal(current(other).status, 'succeeded')
  assert.throws(() => queue.cancel(receipt.jobId), { status: 409 })
  const job = jobs.get('pair')
  job.progress = { stage: secret, label: secret, percent: 140 }
  tick()
  assert.equal(current(receipt).stage, 'starting')
  assert.equal(current(receipt).progress.percent, undefined)
  job.progress = { stage: 'health', label: secret, percent: 95 }
  tick()
  assert.equal(current(receipt).progress.percent, 95)
  job.status = 'running'
  tick()
  assert.equal(current(receipt).status, 'succeeded')
  const stopping = launch('stop', 'stopping')
  await turn()
  jobs.get('pair').status = 'stopped'
  tick()
  assert.equal(current(stopping).status, 'succeeded')
  const restarting = launch('start', 'starting')
  await turn()
  jobs.set('pair', { ...jobs.get('pair'), status: 'running' })
  tick()
  assert.equal(current(restarting).error.code, 'OPERATION_STATUS_CHANGED')
  assert.equal(timers(), 0)
})

test('detached controller acceptance alone does not imply readiness; verify completion against its PID', async t => {
  const { queue, current, controllers, tick } = fixture(t)
  const start = () => queue.submit(deploy(), () => {
    controllers.set('pair', { id: 'pair', pid: 42, status: 'starting' })
    return { status: 'accepted', pid: 42 }
  })
  const first = start()
  await turn()
  assert.equal(current(first).status, 'running')
  controllers.get('pair').status = 'completed'
  tick()
  assert.equal(current(first).label, '控制器执行完成')
  const second = start()
  await turn()
  controllers.set('pair', { id: 'pair', pid: 43, status: 'completed' })
  tick()
  assert.equal(current(second).error.code, 'OPERATION_STATUS_CHANGED')
  const third = start()
  await turn()
  controllers.set('pair', { id: 'pair', pid: 42, operation: 'stop', status: 'completed' })
  tick()
  assert.equal(current(third).error.code, 'OPERATION_STATUS_CHANGED')
})

test('a contradictory result or missing follow-up target never produces a success receipt', async t => {
  const { queue, current, timers } = fixture(t)
  const results = [queue.submit(request(), () => ({ id: 'second', status: 'running' })),
    queue.submit(request('other', 'stop'), () => ({ status: 'running' })),
    queue.submit(deploy(), () => ({ status: 'starting' }))]
  await turn()
  for (const item of results) assert.equal(current(item).error.code, 'OPERATION_STATUS_CHANGED')
  assert.equal(timers(), 0)
})

test('only authored diagnostics reach receipts, including measured shortfalls on both ranks', async t => {
  const { queue, jobs, current, tick } = fixture(t)
  const gib = 2 ** 30
  const shortage = capacityShortage([100 * gib, 105 * gib], [112 * gib, 112 * gib])
  const blocked = queue.submit(deploy(), () => { throw Object.assign(new Error(shortage), { code: 'DEPLOYMENT_LAUNCH_BLOCKED' }) })
  await turn()
  assert.deepEqual(current(blocked).error, { code: 'DEPLOYMENT_LAUNCH_BLOCKED', message: shortage })
  const failed = queue.submit(deploy(), () => {
    jobs.set('pair', { status: 'starting' })
    return { status: 'starting' }
  })
  await turn()
  Object.assign(jobs.get('pair'), { status: 'error', error: shortage })
  tick()
  assert.equal(current(failed).error.message, shortage)
  const injected = queue.submit(deploy(), async () => { throw { message: shortage + secret, code: secret } })
  const offline = queue.submit(probe('c'), () => ({ ok: false, error: { code: secret, message: secret } }))
  await turn()
  assert.equal(current(injected).error.code, 'OPERATION_FAILED')
  assert.equal(current(offline).error.code, 'NODE_PROBE_FAILED')
  clean(queue.list())
})

test('automatic starts return only bounded, typed choices from their own plan', async t => {
  const { queue, current, changes, manager, tick } = fixture(t)
  const unsafe = { [secret]: 1, TOKEN: 32, PASSWORD: true, URL: secret, path: secret, threads: { nested: secret },
    'load-mode': secret, label: secret, deviceName: secret, 'threads-batch': NaN }
  const model = queue.submit(request('first', 'start-auto'), async (_, report) => {
    report({ stage: 'starting', cancellable: false })
    manager.runtime.get('first').status = 'starting'
    return { status: 'starting', plan: { id: 'first', mode: 'auto', reasons: [secret], warnings: [secret], values: {
      ...unsafe, 'ctx-size': 8192, device: 'none', 'kv-capacity': '2048', 'kv-unified': true, 'kv-dtype': 'bf16',
    } } }
  })
  const multi = queue.submit(deploy('pair', 'start-auto'), () => ({ status: 'running', plan: {
    mode: 'auto', blocked: secret, values: { ...unsafe, CONTEXT: 'auto', VISION: false, MAX_TOKENS: 1024, SESSIONS: secret },
  } }))
  await turn()
  assert.deepEqual(current(model).plan, { id: 'first', mode: 'auto', values: {
    'ctx-size': 8192, device: 'none', 'kv-capacity': 2048, 'kv-unified': true, 'kv-dtype': 'bf16',
  } })
  assert.deepEqual(current(multi).plan, { id: 'pair', mode: 'auto', values: { CONTEXT: 'auto', VISION: false, MAX_TOKENS: 1024 } })
  assert.ok(changes.some(item => item.jobId === model.jobId && item.status === 'running' && item.plan))
  manager.runtime.get('first').status = 'running'
  tick()
  current(model).plan.values.device = secret
  const manual = queue.submit(request(), () => ({ plan: { values: { parallel: 4 } } }))
  await turn()
  assert.equal(current(manual).plan, undefined)
  clean(queue.list())
})

test('bounded receipts retain active jobs, retire old request IDs and never retry rejected work', async t => {
  const { queue, current } = fixture(t, { maxJobs: 2 })
  const release = Promise.withResolvers(), deferred = t.mock.fn(accepted)
  const first = queue.submit(request(), () => release.promise)
  const old = request('remote'), second = queue.submit(old, accepted)
  assert.throws(() => queue.submit(probe('c'), deferred), conflict)
  await turn()
  const third = queue.submit(request('other'), accepted)
  assert.equal(current(second), undefined)
  assert.deepEqual(queue.list().map(item => item.jobId), [third.jobId, first.jobId])
  assert.throws(() => queue.submit(old, deferred), { code: 'OPERATION_REQUEST_REUSED' })
  await turn()
  assert.deepEqual(queue.list({ limit: 1 }).map(job => job.jobId), [third.jobId, first.jobId])
  assert.deepEqual(queue.list({ limit: 0 }).map(job => job.jobId), [first.jobId])
  release.resolve()
  await turn()
  assert.equal(deferred.mock.callCount(), 0)
  assert.equal(current(first).status, 'succeeded')
  assert.deepEqual(queue.list({ limit: 1 }), [current(third)])
})

test('shutdown clears queued work and active observers, aborts probes only and schedules no more ticks', async t => {
  const { queue, jobs, deployments, tick, timers, changes } = fixture(t)
  const execute = t.mock.fn(accepted), probeDone = Promise.withResolvers()
  let monitor, pending
  queue.submit(deploy(), signal => {
    monitor = signal
    jobs.set('pair', { status: 'starting' })
    return { status: 'starting' }
  })
  queue.submit(probe('c'), signal => { pending = signal; return probeDone.promise })
  await turn()
  queue.submit(request(), execute)
  const count = changes.length, reads = deployments.launchEditor.status.mock.callCount()
  assert.equal(timers(), 1)
  queue.close()
  assert.equal(timers(), 0)
  assert.equal(pending.aborted, true)
  assert.equal(monitor.aborted, false)
  probeDone.reject(new Error(secret))
  tick()
  await turn()
  assert.equal(execute.mock.callCount(), 0)
  assert.equal(changes.length, count)
  assert.deepEqual(queue.list(), [])
  assert.equal(deployments.launchEditor.status.mock.callCount(), reads)
})
