import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, chmod, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { handleAgentRequest } from '../lib/cluster-agent.mjs'

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ninfer-agent-exec-test-'))
  const native = await realpath('/bin/sleep')
  const engine = join(directory, 'launcher.sh'), artifact = join(directory, 'fixture.bin')
  await writeFile(engine, '#!/bin/sh\nsleep 0.2\nexec ' + JSON.stringify(native) + ' 30\n')
  await chmod(engine, 0o700)
  await writeFile(artifact, 'CPU sleeper fixture; no model, listener or GPU\n')
  const id = 'exec-fixture'
  const request = { action: 'start', remoteRoot: directory, enginePath: engine,
    expectedExecutablePath: native,
    model: { id, engineType: 'llamacpp', artifactPath: artifact, port: 19387, options: { host: '::1' } } }
  let originalState = null, statePath = null
  t.after(async () => {
    if (originalState && statePath) await writeFile(statePath, JSON.stringify(originalState))
    await handleAgentRequest({ action: 'stop', remoteRoot: directory, modelId: id })
    // Delete only this exact resolved private directory created by mkdtemp above.
    const target = await realpath(directory)
    assert.equal(target, resolve(directory))
    assert.ok(target.startsWith(resolve(tmpdir()) + '/ninfer-agent-exec-test-'))
    await rm(target, { recursive: true })
  })
  return { directory, native, engine, id, request, async saved() {
    const stateDir = join(directory, '.dsh-cluster')
    statePath = join(stateDir, (await readdir(stateDir)).find(n => n.endsWith('.json')))
    originalState = JSON.parse(await readFile(statePath, 'utf8'))
    return { path: statePath, state: originalState }
  } }
}

test('agent records final ELF after a delayed exec launcher and stops that same child', async t => {
  const f = await fixture(t)
  const started = await handleAgentRequest(f.request)
  assert.equal(started.status, 'starting')
  const { state } = await f.saved()
  assert.equal(state.pid, started.pid)
  assert.equal(state.executable, f.native)
  assert.equal(await realpath(`/proc/${started.pid}/exe`), f.native)
  assert.equal((await handleAgentRequest({ action: 'status', remoteRoot: f.directory, modelId: f.id })).status, 'running')
  assert.equal((await handleAgentRequest(f.request)).pid, started.pid)
  assert.equal((await handleAgentRequest({ action: 'stop', remoteRoot: f.directory, modelId: f.id })).status, 'stopped')
})

test('agent rejects an invalid expected executable before it runs the launcher', async t => {
  const f = await fixture(t)
  const marker = join(f.directory, 'spawn-marker')
  await writeFile(f.engine, '#!/bin/sh\necho started > ' + JSON.stringify(marker) + '\nexec ' + JSON.stringify(f.native) + ' 30\n')
  await assert.rejects(handleAgentRequest({ ...f.request, expectedExecutablePath: 'relative/file' }), e => e.code === 'INVALID_EXPECTED_EXECUTABLE')
  assert.ok(!(await readdir(f.directory)).includes('spawn-marker'))
})

test('stop-owned requires the fresh launch grant and live native identity under the model lock', { skip: process.platform !== 'linux' }, async t => {
  const f = await fixture(t)
  const instanceToken = 'a'.repeat(64), other = 'b'.repeat(64)
  const started = await handleAgentRequest({ ...f.request, instanceToken })
  assert.equal(started.instanceToken, instanceToken)
  const { path, state } = await f.saved()
  assert.ok(!JSON.stringify(state).includes(instanceToken))
  const stop = { action: 'stop-owned', remoteRoot: f.directory, modelId: f.id, pid: started.pid, instanceToken }
  const reused = await handleAgentRequest({ ...f.request, instanceToken: other })
  assert.equal(reused.status, 'running')
  assert.equal(reused.instanceToken, undefined)
  const status = () => handleAgentRequest({ action: 'status', remoteRoot: f.directory, modelId: f.id })
  assert.equal((await status()).instanceToken, undefined)
  await assert.rejects(handleAgentRequest({ ...stop, instanceToken: '' }), { code: 'INVALID_AGENT_REQUEST' })
  for (const mismatch of [{ instanceToken: other }, { pid: started.pid + 1 }]) {
    await assert.rejects(handleAgentRequest({ ...stop, ...mismatch }), { code: 'REMOTE_INSTANCE_MISMATCH' })
  }
  const lock = path.replace(/\.json$/, '.lock')
  await writeFile(lock, 'fixture', { flag: 'wx' })
  await assert.rejects(handleAgentRequest(stop), { code: 'REMOTE_BUSY' })
  assert.equal(await realpath(lock), lock)
  await rm(lock)
  for (const mismatch of [{ id: 'stale' }, { instanceHash: undefined }, { executable: undefined }]) {
    await writeFile(path, JSON.stringify({ ...state, ...mismatch }))
    await assert.rejects(handleAgentRequest(stop), { code: 'REMOTE_INSTANCE_MISMATCH' })
  }
  for (const mismatch of [{ startTime: 'wrong' }, { commandHash: 'wrong' }, { executable: '/wrong' }]) {
    await writeFile(path, JSON.stringify({ ...state, ...mismatch }))
    await handleAgentRequest(stop)
    assert.equal(await realpath(`/proc/${started.pid}/exe`), f.native)
  }
  await writeFile(path, JSON.stringify(state))
  assert.equal((await status()).status, 'running')
  assert.equal((await handleAgentRequest(stop)).status, 'stopped')
  assert.equal((await status()).status, 'stopped')
  await assert.rejects(handleAgentRequest(stop), { code: 'REMOTE_INSTANCE_MISMATCH' })
})

test('agent never adopts a different saved executable despite the same PID and birth', async t => {
  const f = await fixture(t)
  const started = await handleAgentRequest(f.request)
  const { path, state } = await f.saved()
  await writeFile(path, JSON.stringify({ ...state, executable: await realpath(process.execPath) }))
  assert.equal((await handleAgentRequest({ action: 'status', remoteRoot: f.directory, modelId: f.id })).status, 'stopped')
  assert.equal((await handleAgentRequest({ action: 'stop', remoteRoot: f.directory, modelId: f.id })).status, 'stopped')
  process.kill(started.pid, 0)
  assert.equal(await realpath(`/proc/${started.pid}/exe`), f.native)
  await writeFile(path, JSON.stringify(state))
  assert.equal((await handleAgentRequest({ action: 'stop', remoteRoot: f.directory, modelId: f.id })).status, 'stopped')
})
