import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, watch } from 'node:fs'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ClusterManager } from '../lib/cluster.js'
import { sshNodeIdentity } from '../lib/remote-bindings.js'

const node = { id: 'peer', kind: 'ssh', host: 'fixture.invalid', agentPath: '/agent.mjs', remoteRoot: '/state',
  enginePath: '/engine', baseURL: 'http://[::1]:19000', apiKey: 'node-canary' }
const direct = { id: 'alias', nodeId: node.id, remoteModelId: 'remote' }
const grant = request => ({ id: request.model.id, status: 'starting', pid: 2334, instanceToken: request.instanceToken })

function scenario(reply) {
  const calls = []
  let closed = 0
  const cluster = new ClusterManager({
    store: { value: { nodes: [node] }, token: 'store-canary', update() {} },
    tunnelFactory: async () => {
      const tunnel = Promise.withResolvers()
      return { baseURL: 'http://[::1]:19001', closed: tunnel.promise, async close() { closed++; tunnel.resolve() } }
    },
    sshRunner: async ({ input, args }) => {
      const request = JSON.parse(input)
      if (request.instanceToken) assert.ok(!args.join(' ').includes(request.instanceToken))
      calls.push(request)
      return { stdout: JSON.stringify({ ok: true, ...await reply(request) }) }
    },
  })
  const model = { id: 'tunneled', nodeId: node.id, port: 19000, options: {},
    remoteBinding: { connection: sshNodeIdentity(cluster.node(node.id)), modelRoots: ['/models'], runtimeRoots: ['/bin'] } }
  return { cluster, model, calls, get closed() { return closed } }
}

test('close uses only the acknowledged direct and tunnel grants, including after reconnect', async () => {
  let reconnect = false
  const f = scenario(request => {
    if (request.action === 'stop-owned') return { status: 'stopped' }
    if (request.action === 'start' && reconnect) return { id: 'remote', status: 'running', pid: 2334 }
    reconnect = true
    return grant(request)
  })
  const launched = await f.cluster.start(direct)
  assert.equal((await f.cluster.start(direct)).processStatus, 'running')
  const tunneled = await f.cluster.start(f.model)
  await Promise.all([f.cluster.close(), f.cluster.close()])
  assert.deepEqual(f.calls.map(r => r.action), ['start', 'start', 'start-tunnel', 'stop-owned', 'stop-owned'])
  assert.equal(new Set(f.calls.slice(0, 3).map(r => r.instanceToken)).size, 3)
  for (const [start, stop] of [[f.calls[0], f.calls[3]], [f.calls[2], f.calls[4]]]) {
    assert.match(start.instanceToken, /^[a-f0-9]{64}$/)
    assert.equal(stop.instanceToken, start.instanceToken)
    assert.equal(stop.pid, 2334)
    assert.equal(stop.modelId, start.model.id)
    assert.ok(!JSON.stringify([launched, tunneled, f.cluster.list()]).includes(start.instanceToken))
    assert.ok(!JSON.stringify(stop).includes('canary'))
    assert.equal(stop.apiKey, undefined)
  }
  assert.equal(f.closed, 1)
  await assert.rejects(f.cluster.start(direct), { code: 'CLUSTER_CLOSED' })
})

test('legacy, reused or mismatched starts only release the local tunnel', async () => {
  for (const override of [{ instanceToken: undefined }, { status: 'running' }, { id: 'different' }, { instanceToken: 'x' }, { pid: 1 }]) {
    const f = scenario(request => ({ ...grant(request), ...override }))
    await f.cluster.start(direct)
    await f.cluster.start(f.model)
    await f.cluster.stopOwned(f.model)
    await f.cluster.start(f.model)
    await f.cluster.close()
    assert.deepEqual(f.calls.map(r => r.action), ['start', 'start-tunnel', 'start-tunnel'])
    assert.equal(f.closed, 2)
  }
})

test('manual stop remains available; it and confirmed exits retire the grant', async () => {
  const f = scenario(r => r.action === 'stop' ? { status: 'stopped' } : grant(r))
  await f.cluster.start(direct)
  await f.cluster.stop(direct)
  await f.cluster.start(f.model)
  await f.cluster.releaseStoppedTunnel(f.model)
  await f.cluster.start(f.model)
  await f.cluster.stop(f.model)
  await f.cluster.close()
  assert.deepEqual(f.calls.map(r => r.action), ['start', 'stop', 'start-tunnel', 'start-tunnel', 'stop'])
  assert.equal(f.closed, 2)
})

test('a late launch acknowledgement is reclaimed without falling back to stop on downgrade', async () => {
  const sent = Promise.withResolvers(), reply = Promise.withResolvers()
  const f = scenario(async request => {
    if (request.action === 'start-tunnel') { sent.resolve(); await reply.promise; return grant(request) }
    return { ok: false, error: { code: 'INVALID_AGENT_REQUEST', message: 'unsupported action' } }
  })
  const pending = assert.rejects(f.cluster.start(f.model), { code: 'CLUSTER_CLOSED' })
  await sent.promise
  const shutdown = f.cluster.close()
  reply.resolve()
  await Promise.all([pending, shutdown])
  assert.deepEqual(f.calls.map(r => r.action), ['start-tunnel', 'stop-owned'])
  assert.equal(f.closed, 1)
})

test('SIGKILL of a synthetic host triggers a scoped stop-owned via a private fake transport', {
  skip: process.platform !== 'linux' || /\s/.test(process.execPath), timeout: 12_000,
}, async t => {
  // Isolate both the synthetic host and its helper. The only PATH entry contains a JS stub, not OpenSSH.
  const root = await realpath(tmpdir()), dir = await mkdtemp(join(root, 'ssh-exit-test-'))
  const changes = watch(dir)
  t.after(async () => {
    changes.close()
    assert.equal(await realpath(dir), dir)
    assert.ok(dir.startsWith(join(root, 'ssh-exit-test-')))
    await rm(dir, { recursive: true })
  })
  await writeFile(join(dir, 'ssh'), `#!${process.execPath}
    const fs = require('node:fs'), input = JSON.parse(fs.readFileSync(0, 'utf8'))
    const out = name => process.env.HOME + '/' + name
    if (input.action === 'start') {
      const reused = input.model.id === 'reused'
      if (!reused) fs.writeFileSync(out('grant'), input.instanceToken)
      console.log(JSON.stringify({ok:true, id: input.model.id, pid: 2345, status:reused?'running':'starting', instanceToken:input.instanceToken}))
    } else {
      fs.writeFileSync(out('cleanup'), JSON.stringify({input, argv:process.argv, inherited:process.env.FIXTURE_SECRET}))
      fs.writeFileSync(out('done'), 'ok')
      console.log(' {"ok":true,"status":"stopped"}')
    }
  `, { mode: 0o700 })
  const code = `
    import { ClusterManager } from ${JSON.stringify(new URL('../lib/cluster.js', import.meta.url).href)}
    const cluster = new ClusterManager({store:{value:{nodes:[${JSON.stringify(node)}]}, token:'store-canary', update(){}}})
    await cluster.start({nodeId:'peer', id:'reused'})
    await cluster.start(${JSON.stringify(direct)})
    process.kill(process.pid, 'SIGKILL')
  `
  const host = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    env: { PATH: dir, HOME: dir, TMPDIR: dir, FIXTURE_SECRET: 'env-canary' }, timeout: 5000, encoding: 'utf8',
  })
  assert.ifError(host.error)
  assert.equal(host.signal, 'SIGKILL', host.stderr)
  const signal = AbortSignal.timeout(5000)
  while (!existsSync(join(dir, 'done'))) await once(changes, 'change', { signal })
  const data = await readFile(join(dir, 'cleanup'), 'utf8'), { input, argv } = JSON.parse(data)
  assert.ok(!data.includes('canary'))
  assert.equal(input.action, 'stop-owned')
  assert.equal(input.modelId, 'remote')
  assert.equal(input.pid, 2345)
  assert.equal(input.instanceToken, await readFile(join(dir, 'grant'), 'utf8'))
  assert.ok(!argv.join(' ').includes(input.instanceToken))
})
