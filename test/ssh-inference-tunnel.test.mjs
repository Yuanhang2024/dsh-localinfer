import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once, EventEmitter } from 'node:events'
import { existsSync, statSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { dirname, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { openInferenceTunnel } from '../lib/ssh-inference-tunnel.js'

const node = { kind: 'ssh', host: '2001:db8::42', user: 'runner', port: 2222, identityFile: '/fixture/key with space', apiKey: 'do-not-print-this-key' }
const remotePort = 18205

function promiseHandle() {
  let resolve
  const done = new Promise(settle => { resolve = settle })
  return { done, resolve }
}

class FakeChild extends EventEmitter {
  stdout = new PassThrough()
  stderr = new PassThrough()
  exitCode = null
  signalCode = null
  kills = []
  finished = false

  constructor(pid, stop, ignoreTerm = false) {
    super()
    this.pid = pid
    this.stop = stop
    this.ignoreTerm = ignoreTerm
  }

  finish(code = 0, signal = null, stderr = '') {
    if (this.finished) return
    this.finished = true
    this.exitCode = code
    this.signalCode = signal
    this.stderr.end(stderr)
    this.stdout.end()
    this.emit('exit', code, signal)
    setImmediate(() => this.emit('close', code, signal))
  }

  kill(signal) {
    this.kills.push(signal)
    if (signal !== 'SIGTERM' || !this.ignoreTerm) this.stop(signal)
    return true
  }
}

function fakeSSH(t, { peer = node, onMaster, onCheck, onForward, ignoreTerm = false } = {}) {
  let pid = 44000, master, controlServer
  const calls = []
  const servers = []
  const startListener = async options => {
    const server = createServer(socket => socket.destroy())
    servers.push(server)
    server.listen(options)
    await once(server, 'listening')
    return server
  }
  const closeListener = server => server?.listening ? new Promise(resolve => server.close(resolve)) : Promise.resolve()
  t.after(() => Promise.all(servers.map(closeListener)))
  const option = (args, flag) => args[args.indexOf(flag) + 1]
  const spawnImpl = (file, args, options) => {
    const operation = args.includes('-M') ? 'master' : option(args, '-O')
    const transfer = args.includes('-L') ? option(args, '-L') : null
    const path = option(args, '-S')
    const child = new FakeChild(++pid, async signal => {
      if (operation === 'master') await closeListener(controlServer)
      child.finish(null, signal)
    }, operation === 'master' && ignoreTerm)
    const call = { file, args, options, operation, transfer, path, child }
    calls.push(call)
    if (operation === 'master') {
      master = child
      if (onMaster) queueMicrotask(() => onMaster(call))
      else startListener(path).then(server => { controlServer = server }, error => child.finish(1, null, error.message))
    } else if (operation === 'check') {
      queueMicrotask(() => onCheck ? onCheck(call, master) : child.finish(0, null, `Master running (pid=${master.pid})\n`))
    } else if (operation === 'forward') {
      queueMicrotask(() => onForward ? onForward(call, startListener) : child.finish())
    } else {
      assert.fail(`Unknown SSH operation ${operation}`)
    }
    return child
  }
  return { calls, open: options => openInferenceTunnel(peer, remotePort, { spawnImpl, timeoutMs: 1500, killGraceMs: 20, ...options }) }
}

test('uses strict IPv6 SSH options and verifies the owned forwarding before exposing its URL', async t => {
  const pending = promiseHandle()
  const ssh = fakeSSH(t, { onForward: pending.resolve })
  let completed = false
  const opening = ssh.open().then(tunnel => { completed = true; return tunnel })
  const { transfer, child } = await pending.done
  assert.equal(completed, false)
  assert.match(transfer, /^\[::1\]:[1-9]\d*:\[::1\]:18205$/)
  const path = ssh.calls[0].path
  assert.equal(statSync(dirname(path)).mode & 0o777, 0o700)
  assert.deepEqual(ssh.calls.map(row => row.operation), ['master', 'check', 'forward'])
  for (const call of ssh.calls) {
    assert.equal(call.file, 'ssh')
    assert.equal(call.options.shell, false)
    assert.equal(call.options.stdio[0], 'ignore')
    if (call.operation === 'master') {
      assert.deepEqual(call.args.slice(0, 3), ['-6', '-N', '-T'])
      assert.ok(!call.args.includes('-F') && call.args.includes('ClearAllForwardings=yes'))
    } else {
      assert.deepEqual(call.args.slice(0, 5), ['-F', 'none', '-6', '-N', '-T'])
    }
    assert.deepEqual(call.args.slice(-2), ['--', node.host])
    for (const option of ['StrictHostKeyChecking=yes', 'ExitOnForwardFailure=yes', 'UpdateHostKeys=no', 'ControlPersist=no', 'GatewayPorts=no', 'BatchMode=yes', 'PermitLocalCommand=no', 'ForkAfterAuthentication=no', 'ForwardAgent=no', 'ForwardX11=no']) assert.ok(call.args.includes(option), option)
    assert.ok(call.args.includes(node.identityFile) && call.args.includes(node.user) && call.args.includes(String(node.port)))
    assert.equal(call.options.env.SSH_AUTH_SOCK, process.env.SSH_AUTH_SOCK)
    assert.equal(call.options.env.SSH_ASKPASS_REQUIRE, 'never')
    assert.ok(!call.args.includes(node.apiKey))
  }
  child.finish()
  const tunnel = await opening
  assert.equal(transfer, `[::1]:${tunnel.localPort}:[::1]:${remotePort}`)
  assert.equal(tunnel.baseURL, `http://[::1]:${tunnel.localPort}`)
  const close = tunnel.close()
  assert.strictEqual(tunnel.close(), close)
  const ended = await tunnel.closed
  assert.deepEqual(ended, { code: null, signal: 'SIGTERM', reason: 'closed' })
  assert.strictEqual(await close, ended)
  assert.deepEqual(ssh.calls[0].child.kills, ['SIGTERM'])
  assert.equal(existsSync(dirname(path)), false)
})

test('IPv4 and automatic routes keep the master, control clients and loopback forwarding consistent', async t => {
  const parser = spawnSync('ssh', ['-V']).error?.code !== 'ENOENT'
  for (const [host, addressFamily, family, address] of [
    ['192.0.2.20', undefined, 'inet', '127.0.0.1'], ['worker.example', 'ipv4', 'inet', '127.0.0.1'],
    ['worker.example', 'auto', 'any', '127.0.0.1'], ['worker.example', 'ipv6', 'inet6', '[::1]'],
    ['2001:db8::5', 'auto', 'any', '[::1]'],
  ]) {
    const ssh = fakeSSH(t, { peer: { ...node, host, addressFamily } })
    const tunnel = await ssh.open()
    try {
      assert.equal(tunnel.baseURL, `http://${address}:${tunnel.localPort}`)
      assert.equal(ssh.calls.at(-1).transfer, `${address}:${tunnel.localPort}:${address}:${remotePort}`)
      for (const { args } of ssh.calls) {
        assert.equal(args.includes('-4'), family === 'inet')
        assert.equal(args.includes('-6'), family === 'inet6')
        assert.ok(args.includes('StrictHostKeyChecking=yes') && args.includes('GatewayPorts=no'))
        assert.equal(args.at(-1), host)
        if (parser) {
          const parsed = spawnSync('ssh', ['-G', ...(!args.includes('-F') ? ['-F', 'none'] : []), ...args], { encoding: 'utf8', timeout: 2000 })
          assert.equal(parsed.status, 0, parsed.stderr)
          assert.match(parsed.stdout, new RegExp(`^addressfamily ${family}$`, 'm'))
        }
      }
    } finally { await tunnel.close() }
  }
})

test('Windows stdio mode forwards only the selected IPv4 loopback', async () => {
  const peer = { ...node, host: 'worker.example', addressFamily: 'ipv4', identityFile: resolve('fixture key') }
  let args
  const tunnel = await openInferenceTunnel(peer, remotePort, {
    platform: 'win32', spawnImpl(_file, argv) {
      args = argv
      const child = new FakeChild(45000, signal => child.finish(null, signal))
      child.stdin = new PassThrough()
      child.stdin.pipe(child.stdout)
      return child
    },
  })
  const client = createConnection({ host: '127.0.0.1', port: tunnel.localPort })
  try {
    const signal = AbortSignal.timeout(3000)
    await once(client, 'connect', { signal })
    assert.equal(tunnel.baseURL, `http://127.0.0.1:${tunnel.localPort}`)
    const reply = once(client, 'data', { signal })
    client.write('ipv4')
    assert.equal((await reply)[0].toString(), 'ipv4')
    assert.deepEqual(args.slice(-4), ['-W', `127.0.0.1:${remotePort}`, '--', peer.host])
    assert.ok(args.includes('-4') && !args.includes('-6') && args.includes('StrictHostKeyChecking=yes'))
  } finally { client.destroy(); await tunnel.close() }
})

test('Windows SSH forwards IPv6 bytes over stdio and closes its owned children', async () => {
  const identityFile = resolve('fixture key with space')
  const controller = new AbortController()
  const calls = []
  const tunnel = await openInferenceTunnel({ ...node, identityFile }, remotePort, {
    platform: 'win32', signal: controller.signal, timeoutMs: 2000, killGraceMs: 20,
    spawnImpl(file, args, options) {
      const child = new FakeChild(45000 + calls.length, signal => child.finish(null, signal))
      child.stdin = new PassThrough()
      child.stdin.pipe(child.stdout)
      calls.push({ file, args, options, child })
      return child
    },
  })
  assert.equal(tunnel.connectionSetupMs, 8000)
  const makeClient = () => createConnection({ host: '::1', port: tunnel.localPort })
  const bound = AbortSignal.timeout(4000)
  const first = makeClient()
  let second
  try {
    await once(first, 'connect', { signal: bound })
    const received = once(first, 'data', { signal: bound })
    const bytes = Buffer.from([0, 255, 1, 13, 10, 2, 128])
    first.write(bytes)
    assert.deepEqual((await received)[0], bytes)
    const { file, args, options, child } = calls[0]
    assert.equal(file, 'ssh')
    assert.deepEqual(args.slice(0, 5), ['-6', '-T', '-S', 'none', '-p'])
    assert.deepEqual(args.slice(-4), ['-W', `[::1]:${remotePort}`, '--', node.host])
    assert(args.includes(identityFile) && args.includes(node.user))
    for (const option of ['ControlMaster=no', 'ClearAllForwardings=yes', 'StrictHostKeyChecking=yes', 'ForwardAgent=no', 'ForwardX11=no', 'BatchMode=yes',
      'IgnoreUnknown=ForkAfterAuthentication,StdinNull', 'StdinNull=no', 'RemoteCommand=none']) {
      assert(args.includes(option), option)
    }
    assert(!args.includes('-M') && !args.includes('-O') && !args.includes(node.apiKey))
    assert.deepEqual(options.stdio, ['pipe', 'pipe', 'pipe'])
    assert.equal(options.shell, false)
    assert.equal(options.windowsHide, true)
    const parsed = spawnSync('ssh', ['-G', ...args], { encoding: 'utf8', timeout: 2000, windowsHide: true })
    if (parsed.error?.code !== 'ENOENT') {
      assert.equal(parsed.status, 0, parsed.stderr)
      assert.match(parsed.stdout, /^addressfamily inet6$/m)
      assert.match(parsed.stdout, /^clearallforwardings yes$/m)
      assert.doesNotMatch(parsed.stdout, /^(localforward|remoteforward|dynamicforward) /m)
    }
    const stopping = once(child, 'close', { signal: bound })
    first.destroy()
    await stopping
    assert.deepEqual(child.kills, ['SIGTERM'])

    second = makeClient()
    await once(second, 'connect', { signal: bound })
    const next = once(second, 'data', { signal: bound })
    second.write(bytes)
    assert.deepEqual((await next)[0], bytes)
    const clientClosed = once(second, 'close', { signal: bound })
    controller.abort()
    assert.deepEqual(await tunnel.closed, { code: null, signal: null, reason: 'aborted' })
    await clientClosed
    assert.deepEqual(calls[1].child.kills, ['SIGTERM'])
    const refused = makeClient()
    try { await assert.rejects(once(refused, 'connect', { signal: bound }), { code: 'ECONNREFUSED' }) }
    finally { refused.destroy() }
  } finally {
    first.destroy()
    second?.destroy()
    await tunnel.close()
  }
})

test('Windows SSH reports terminal readiness failures with fixed diagnostics', async () => {
  const cases = [
    ['Warning: no such identity\nchannel 0: open failed: connect failed: Connection refused', null],
    ['Host key verification failed.', 'SSH_TUNNEL_HOST_KEY_FAILED'],
    ['Permission denied (publickey).', 'SSH_TUNNEL_AUTH_FAILED'],
    ['channel 0: open failed: administratively prohibited: open failed', 'SSH_TUNNEL_FORWARD_DENIED'],
  ]
  for (const [message, code] of cases) {
    const exited = Promise.withResolvers()
    const tunnel = await openInferenceTunnel({ ...node, identityFile: resolve('fixture key') }, remotePort, {
      platform: 'win32', timeoutMs: 2000,
      spawnImpl() {
        const child = new FakeChild(45000, signal => child.finish(null, signal))
        child.stdin = new PassThrough()
        child.once('close', exited.resolve)
        queueMicrotask(() => child.finish(255, null, `${message}\n${node.apiKey}`))
        return child
      },
    })
    const client = createConnection({ host: '::1', port: tunnel.localPort })
    try {
      client.resume()
      await Promise.all([exited.promise, once(client, 'close', { signal: AbortSignal.timeout(3000) })])
      const failure = tunnel.readinessFailure
      if (code) {
        assert.equal(failure?.code, code)
        assert(!failure.message.includes(node.apiKey))
      } else {
        assert.equal(failure, null)
      }
    } finally {
      client.destroy()
      await tunnel.close()
    }
  }
})

test('the control master reports a complete forwarding denial while the process stays open', async t => {
  const ssh = fakeSSH(t)
  const tunnel = await ssh.open()
  const master = ssh.calls[0].child
  try {
    assert(ssh.calls[0].args.includes('LogLevel=INFO'))
    master.stderr.write('x'.repeat(5000))
    master.stderr.write('channel 9: open failed: administratively prohibited\n')
    master.stderr.write('channel 0: open failed: connect failed: Connection refused\r\n')
    master.stderr.write('Warning: channel 8: open failed: administratively prohibited\n')
    assert.equal(tunnel.readinessFailure, null)
    const fault = once(tunnel.failureSignal, 'abort', { signal: AbortSignal.timeout(2000) })
    fault.catch(() => {})
    master.stderr.write('channel 2: open failed: admin')
    assert.equal(tunnel.readinessFailure, null)
    master.stderr.write(`istratively prohibited: ${node.apiKey}\r\n`)
    await fault
    assert.equal(tunnel.readinessFailure.code, 'SSH_TUNNEL_FORWARD_DENIED')
    assert(!tunnel.readinessFailure.message.includes(node.apiKey))
    assert.deepEqual(master.kills, [])
  } finally { await tunnel.close() }
  assert.deepEqual(master.kills, ['SIGTERM'])
})

test('offline OpenSSH option parsing accepts the master and control commands', async t => {
  if (spawnSync('ssh', ['-V']).error?.code === 'ENOENT') return t.skip('OpenSSH is unavailable')
  const ssh = fakeSSH(t)
  const tunnel = await ssh.open()
  await tunnel.close()
  for (const { args, operation } of ssh.calls) {
    const checked = spawnSync('ssh', ['-G', ...args], { encoding: 'utf8', timeout: 2000 })
    assert.equal(checked.status, 0, checked.stderr)
    assert.match(checked.stdout, /^addressfamily inet6$/m)
    assert.match(checked.stdout, /^stricthostkeychecking true$/m)
    assert.match(checked.stdout, /^exitonforwardfailure yes$/m)
    if (operation === 'forward') assert.match(checked.stdout, new RegExp(`^localforward \\[::1\\]:${tunnel.localPort} \\[::1\\]:${remotePort}$`, 'm'))
  }
})

test('retries a port claimed after reservation and returns only the confirmed port', async t => {
  const claims = []
  const ssh = fakeSSH(t, {
    async onForward({ transfer, child }, startListener) {
      const port = Number(transfer.split(']:')[1].split(':')[0])
      claims.push(port)
      await startListener({ host: '::1', port, ipv6Only: true, exclusive: true })
      if (claims.length === 1) child.finish(255, null, 'mux_client_forward: forwarding request failed: Port forwarding failed')
      else child.finish()
    },
  })
  const tunnel = await ssh.open()
  try {
    assert.equal(claims.length, 2)
    assert.notEqual(tunnel.localPort, claims[0])
    assert.equal(tunnel.localPort, claims[1])
    assert.equal(ssh.calls.filter(row => row.operation === 'master').length, 1)
  } finally { await tunnel.close() }
})

test('bounds repeated forwarding rejection and cleans the master', async t => {
  const ssh = fakeSSH(t, { onForward: ({ child }) => child.finish(255, null, node.apiKey.repeat(3000)) })
  await assert.rejects(ssh.open(), error => error.code === 'SSH_TUNNEL_FORWARD_FAILED' && !error.message.includes(node.apiKey))
  assert.equal(ssh.calls.filter(row => row.operation === 'forward').length, 3)
  assert.deepEqual(ssh.calls[0].child.kills, ['SIGTERM'])
  assert.equal(existsSync(dirname(ssh.calls[0].path)), false)
})

test('rejects a control socket using the wrong process identity', async t => {
  const ssh = fakeSSH(t, { onCheck: ({ child }, master) => child.finish(0, null, `Master running (pid=${master.pid + 1})\n`) })
  await assert.rejects(ssh.open(), { code: 'SSH_TUNNEL_CONTROL_FAILED' })
  assert.deepEqual(ssh.calls.map(row => row.operation), ['master', 'check'])
  assert.equal(existsSync(dirname(ssh.calls[0].path)), false)
})

test('startup abort terminates the in-flight control child and the master', async t => {
  const pending = promiseHandle()
  const ssh = fakeSSH(t, { onForward: pending.resolve })
  const controller = new AbortController()
  const opening = ssh.open({ signal: controller.signal })
  const { child } = await pending.done
  controller.abort(new Error(node.apiKey))
  await assert.rejects(opening, error => error.name === 'AbortError' && error.code === 'ABORTED' && !error.message.includes(node.apiKey))
  assert.deepEqual(child.kills, ['SIGTERM'])
  assert.deepEqual(ssh.calls[0].child.kills, ['SIGTERM'])
  assert.equal(existsSync(dirname(ssh.calls[0].path)), false)
})

test('startup timeout escalates from TERM to KILL for an unresponsive master', async t => {
  const ssh = fakeSSH(t, { onMaster() {}, ignoreTerm: true })
  await assert.rejects(ssh.open({ timeoutMs: 60, killGraceMs: 10 }), { code: 'SSH_TUNNEL_TIMEOUT', status: 504 })
  assert.deepEqual(ssh.calls[0].child.kills, ['SIGTERM', 'SIGKILL'])
  assert.equal(existsSync(dirname(ssh.calls[0].path)), false)
})

test('signals lifetime abort and unexpected process exit to existing callers', async t => {
  const first = fakeSSH(t)
  const controller = new AbortController()
  const a = await first.open({ signal: controller.signal })
  controller.abort()
  assert.deepEqual(await a.closed, { code: null, signal: 'SIGTERM', reason: 'aborted' })
  assert.deepEqual(await a.close(), await a.closed)

  const second = fakeSSH(t)
  const b = await second.open()
  second.calls[0].child.finish(255, null, node.apiKey)
  assert.deepEqual(await b.closed, { code: 255, signal: null, reason: 'exited' })
  assert.equal(existsSync(dirname(second.calls[0].path)), false)
})

test('reports connection and spawn failures with bounded, credential-free diagnostics', async t => {
  const refused = fakeSSH(t, { onMaster: ({ child }) => child.finish(255, null, `Host key verification failed.\n${node.apiKey.repeat(3000)}`) })
  await assert.rejects(refused.open(), error => error.code === 'SSH_TUNNEL_HOST_KEY_FAILED' && !error.message.includes(node.apiKey))
  assert.equal(existsSync(dirname(refused.calls[0].path)), false)

  const missing = fakeSSH(t, { onMaster: ({ child }) => {
    child.pid = undefined
    child.emit('error', Object.assign(new Error(`Missing SSH ${node.apiKey}`), { code: 'ENOENT' }))
    child.finish(-2)
  } })
  await assert.rejects(missing.open(), error => error.code === 'SSH_TUNNEL_SPAWN_FAILED' && error.status === 503 && !error.message.includes(node.apiKey))
  assert.equal(existsSync(dirname(missing.calls[0].path)), false)
})

test('validates SSH identity, destination and port before creating a child', async () => {
  const spawnImpl = () => assert.fail('invalid or pre-aborted input attempted to spawn SSH')
  for (const host of ['-oProxyCommand=x', '127.1', '192.0.2.999', '[::ffff:192.0.2.20]', '0:0:0:0:0:ffff:c000:0214', 'user@node.example', '::1%invalid zone']) {
    await assert.rejects(openInferenceTunnel({ ...node, host }, remotePort, { spawnImpl }), { code: 'INVALID_SSH_HOST' })
  }
  for (const [host, addressFamily] of [['192.0.2.20', 'ipv6'], ['::1', 'ipv4'], ['host', 'dual'], ['host', null]]) {
    await assert.rejects(openInferenceTunnel({ ...node, host, addressFamily }, remotePort, { spawnImpl }), { code: 'INVALID_SSH_ADDRESS_FAMILY' })
  }
  await assert.rejects(openInferenceTunnel({ ...node, identityFile: '../key' }, remotePort, { spawnImpl }), { code: 'INVALID_SSH_IDENTITY' })
  await assert.rejects(openInferenceTunnel({ ...node, user: '-oBad' }, remotePort, { spawnImpl }), { code: 'INVALID_SSH_USER' })
  await assert.rejects(openInferenceTunnel(node, 0, { spawnImpl }), { code: 'INVALID_SSH_PORT' })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(openInferenceTunnel(node, remotePort, { spawnImpl, signal: controller.signal }), { name: 'AbortError' })
})
