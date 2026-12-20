import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

// All roles are private, time-bounded Node fixtures. No listener, GPU, real
// weights, DSH state, network or process-name/port-based cleanup is involved.
const self = fileURLToPath(import.meta.url)
const [role, dir, mode] = process.argv.slice(2)
const key = 'synthetic-engine-secret'
const argument = `literal $(false) ; $HOME ' " *`
const mark = name => join(dir, name)

async function until(fn) {
  for (let i = 0; i < 200; i++) {
    if (fn()) return
    await delay(25)
  }
  assert.fail('Timed out waiting for fixture process transition')
}
function alive(pid) {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8')
    return !['X', 'Z'].includes(text.slice(text.lastIndexOf(')') + 2).split(' ')[0])
  } catch { return false }
}

async function host() {
  // Stub only the manager's port preflight and readiness I/O in this process.
  net.createServer = () => Object.assign(new EventEmitter(), {
    listen({ port }, done) { this.port = port; done() }, address() { return { port: this.port } }, close(done) { done() },
  })
  syncBuiltinESMExports()
  const { NinferManager } = await import('../lib/manager.js')
  const id = 'fixture', file = mark('engine with spaces; $()')
  symlinkSync(process.execPath, file)
  const model = { id, engineType: 'llamacpp', options: {}, apiKey: key, port: 19281 }
  const settings = { startupTimeoutMs: mode === 'timeout' ? 150 : 6000 }
  const store = { value: { settings, models: [model] }, dataDir: dir, token: 'synthetic-gateway', update() { assert.fail('unexpected config write') } }
  const manager = new NinferManager({ store, fetchImpl: async () => {
    if (mode === 'timeout') await until(() => existsSync(mark('worker')))
    return { ok: mode !== 'timeout' && existsSync(mark('worker')), json: async () => ({ data: [{ id }] }) }
  } })
  manager.validateLaunchAssets = () => ({})
  manager.prepareRuntime = () => ({ flags: mode === 'stop' ? [] : ['api-key-file'] })
  manager.command = () => ({ file, args: [self, 'engine', dir, mode, argument, '--api-key', '[managed]'], keyIndex: 6,
    env: { FIXTURE_ONLY: 'synthetic-env-secret' } })
  assert.equal((await manager.start(id)).status, 'starting')
  const state = manager.entry(id), { child } = state
  if (mode === 'cancel') {
    await manager.close()
    assert.equal(state.child, null)
    assert(!existsSync(mark('engine')))
    return
  }
  if (mode !== 'timeout') await state.startup
  await until(() => existsSync(mark('worker')))
  const engine = JSON.parse(readFileSync(mark('engine')))
  const worker = Number(readFileSync(mark('worker')))
  assert.equal(engine.pid, child.pid)
  assert.equal(engine.pid, state.loadedModel.processIdentity.pid)
  assert.equal(state.processBirth, state.loadedModel.processIdentity.birth)
  assert(!manager.tail.join('').includes(key))
  assert(manager.tail.some(line => line.endsWith('fixture-out')))
  assert(manager.tail.some(line => line.endsWith('fixture-err')))
  for (const part of ['cmdline', 'environ']) {
    const contents = readFileSync(`/proc/${engine.guard}/${part}`, 'utf8')
    assert(!contents.includes(key) && !contents.includes('synthetic-env-secret') && !contents.includes(argument))
  }
  process.send({ ...engine, worker })
  if (mode === 'SIGKILL' || mode === 'SIGTERM') return // parent kills this host
  if (mode === 'leader') {
    const exited = once(child, 'exit')
    child.kill('SIGKILL')
    await exited
    assert.equal(state.child, null)
  } else if (mode === 'stop') {
    const owned = manager.ownedChildren.get(child)
    manager.ownedChildren.set(child, { ...owned, birth: 'stale' })
    await manager.stopChild(child)
    assert(alive(child.pid))
    manager.ownedChildren.set(child, owned)
    // Even a copied PID + birth does not confer the private launch handle.
    const foreign = { ...child }
    manager.ownedChildren.set(foreign, owned)
    await manager.stopChild(foreign)
    assert(alive(child.pid))
    await manager.stop(id); await manager.stop(id)
    assert.equal(state.status, 'stopped')
  } else if (mode === 'timeout') {
    await assert.rejects(state.startup, { code: 'TIMEOUT' })
    assert.equal(state.status, 'error')
  }
  await Promise.all([manager.close(), manager.close()])
  assert.equal(state.child, null)
  assert(!alive(child.pid))
  assert(child.stdio[4].closed, 'the guard control channel must close before shutdown returns')
  assert(existsSync(mark('worker-term')))
  // Linux can report an exiting task as running in /proc briefly after its
  // last fd closes. Require both descendants to disappear while this host
  // is still alive, so crash cleanup cannot make a broken close() pass.
  await until(() => !alive(engine.guard) && !alive(worker))
}

if (role === 'worker') {
  process.on('SIGTERM', () => writeFileSync(mark('worker-term'), 'yes'))
  writeFileSync(mark('worker'), String(process.pid))
  setTimeout(() => process.exit(1), 15000)
} else if (role === 'engine') {
  setTimeout(() => process.exit(1), 15000)
  const [literal, flag, value] = process.argv.slice(5)
  assert.equal(literal, argument)
  assert.equal(process.env.FIXTURE_ONLY, 'synthetic-env-secret')
  if (mode === 'stop') assert.equal(value, key)
  else {
    assert.equal(flag, '--api-key-file')
    assert.equal(value, '/proc/self/fd/3')
    assert.equal(readFileSync(value, 'utf8'), key + '\n')
  }
  const guard = Number(readFileSync(`/proc/self/task/${process.pid}/children`, 'utf8').trim())
  assert(guard > 1 && alive(guard))
  console.log('fixture-out'); console.error('fixture-err')
  if (mode.startsWith('SIG')) process.on('SIGTERM', () => {})
  writeFileSync(mark('engine'), JSON.stringify({ pid: process.pid, guard }))
  spawn(process.execPath, [self, 'worker', dir, mode], { stdio: 'ignore', timeout: 15000, killSignal: 'SIGKILL' })
} else if (role === 'host') {
  const timer = setTimeout(() => process.exit(1), 14000)
  await host()
  clearTimeout(timer)
} else {
  for (const action of ['SIGKILL', 'SIGTERM', 'stop', 'close', 'leader', 'timeout', 'cancel']) {
    test(`owned engine group is released on ${action}`, { skip: process.platform !== 'linux', timeout: 20000 }, async t => {
      const root = realpathSync(tmpdir()), scratch = mkdtempSync(join(root, 'localinfer-guard-'))
      const host = spawn(process.execPath, [self, 'host', scratch, action], { detached: true,
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'], env: { TMPDIR: scratch }, timeout: 16000, killSignal: 'SIGKILL' })
      let report, errors = ''
      host.stderr.on('data', chunk => { errors += chunk })
      host.on('message', message => {
        report = message
        if (action.startsWith('SIG')) host.kill(action)
      })
      t.after(async () => {
        if (host.exitCode === null && host.signalCode === null) host.kill('SIGKILL')
        if (report) await until(() => !alive(report.pid) && !alive(report.worker) && !alive(report.guard))
        assert.equal(realpathSync(scratch), scratch)
        assert.equal(dirname(scratch), root)
        assert(basename(scratch).startsWith('localinfer-guard-'))
        rmSync(scratch, { recursive: true })
      })
      const [code, signal] = await once(host, 'close')
      if (action.startsWith('SIG')) assert.equal(signal, action, errors)
      else assert.equal(code, 0, errors)
      if (action === 'cancel') return
      assert(report)
      await until(() => !alive(report.pid) && !alive(report.worker) && !alive(report.guard))
      assert(existsSync(join(scratch, 'worker-term')))
    })
  }
}
