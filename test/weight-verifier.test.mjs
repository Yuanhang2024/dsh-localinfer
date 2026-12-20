import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { getEventListeners } from 'node:events'
import { appendFileSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'
import builtin from '../lib/builtin-recipes.json' with {type: 'json'}
import { createDeploymentPlanner } from '../lib/deployment-planner.js'
import { createWeightVerifier } from '../lib/weight-verifier.js'

const MiB = 1024 * 1024
const stamp = path => {
  const real = realpathSync(path), stat = statSync(real, {bigint: true})
  return {path, real, identity: `${stat.dev}:${stat.ino}`, size: stat.size, mtime: stat.mtimeNs, ctime: stat.ctimeNs}
}

function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'localinfer-verifier-'))
  const path = join(root, 'private.basalt'), bytes = Buffer.alloc(3 * MiB + 7, 0x5a)
  bytes[MiB] = 9; bytes[bytes.length - 1] = 17
  writeFileSync(path, bytes)
  const expected = crypto.createHash('sha256').update(bytes).digest('hex')
  const verifiers = []
  t.after(async () => {
    await Promise.all(verifiers.map(item => item.close()))
    const target = realpathSync(root)
    assert.equal(target, join(realpathSync(tmpdir()), basename(root)))
    assert(basename(root).startsWith('localinfer-verifier-'))
    rmSync(target, {recursive: true, force: true})
  })
  return {root, path, bytes, file: stamp(path), expected, create(onProgress) {
    const verifier = createWeightVerifier({onProgress})
    verifiers.push(verifier)
    return verifier
  }}
}

async function paused({create, file, expected}, signal) {
  const updates = [], checkpoint = Promise.withResolvers()
  const verifier = create(row => {
    updates.push(row)
    if (updates.length === 2) verifier.pause()
    if (row.status === 'paused') checkpoint.resolve()
  })
  const result = verifier.verify(file, expected, signal)
  assert.deepEqual(updates, [{status: 'running', bytesDone: 0, bytesTotal: Number(file.size)}])
  await Promise.race([checkpoint.promise, result.then(() => assert.fail('missed pause'))])
  assert.deepEqual(updates.at(-1), {status: 'paused', bytesDone: MiB, bytesTotal: Number(file.size)})
  return {verifier, result, updates}
}

test('SHA-256 runs off the Host, resumes at the acknowledged offset and covers the final short block', async t => {
  const data = fixture(t), controller = new AbortController()
  const hostHash = t.mock.method(crypto, 'createHash', () => assert.fail('never hash on Host'))
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  const {verifier, result, updates} = await paused(data, controller.signal)
  assert.equal(verifier.pause(), false)
  await assert.rejects(verifier.verify(data.file, data.expected), {code: 'unavailable'})
  assert.equal(verifier.resume(), true)
  assert.equal(verifier.resume(), false)
  assert.equal(await result, undefined)
  assert.deepEqual(updates[3], {status: 'running', bytesDone: MiB, bytesTotal: data.bytes.length})
  assert.deepEqual(updates.at(-1), {status: 'running', bytesDone: data.bytes.length, bytesTotal: data.bytes.length})
  assert.equal(hostHash.mock.callCount(), 0)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  assert.equal(verifier.pause(), false)
  await verifier.close()
  await assert.rejects(verifier.verify(data.file, data.expected), {code: 'unavailable'})
})

test('never verify a different digest, a different stamp or an inaccessible path; errors omit private data', async t => {
  const {create, file, expected, bytes} = fixture(t)
  bytes[bytes.length - 1] ^= 1
  const wrong = crypto.createHash('sha256').update(bytes).digest('hex')
  for (const [patch, digest, code] of [
    [{}, wrong, 'mismatch'], [{identity: '0:0'}, expected, 'stale'],
    [{mtime: file.mtime + 1n}, expected, 'stale'], [{ctime: file.ctime + 1n}, expected, 'stale'],
    [{size: 100n * 1024n ** 3n + 1n}, expected, 'stale'], [{real: file.real + '.missing'}, expected, 'unavailable'],
  ]) {
    const updates = [], verifier = create(row => updates.push(row))
    await assert.rejects(verifier.verify({...file, ...patch}, digest), error =>
      error.code === code && !error.message.includes(file.real) && !error.message.includes(digest))
    assert.equal(updates[0].bytesTotal, Number(patch.size ?? file.size))
    await verifier.close()
  }
})

test('resume checks the same descriptor and rejects a write even if the bytes and size still match', async t => {
  const data = fixture(t)
  const {verifier, result, updates} = await paused(data)
  utimesSync(data.path, 1, 1)
  assert.equal(verifier.resume(), true)
  await assert.rejects(result, {code: 'stale'})
  assert.equal(updates.at(-1).status, 'paused')
})

test('retargeting the selected symlink to an identical copy while paused fails before continuing', async t => {
  const data = fixture(t), selected = join(data.root, 'model.basalt'), other = join(data.root, 'other.basalt')
  writeFileSync(other, data.bytes)
  symlinkSync(data.path, selected)
  const {verifier, result} = await paused({...data, file: stamp(selected)})
  assert.equal(realpathSync(selected), data.path)
  unlinkSync(selected)
  symlinkSync(other, selected)
  verifier.resume()
  await assert.rejects(result, {code: 'stale'})
})

test('after the last chunk, verify the descriptor and current path again before success', async t => {
  const {create, path, file, expected} = fixture(t)
  const verifier = create(({bytesDone, bytesTotal}) => {
    if (bytesDone === bytesTotal) appendFileSync(path, 'changed')
  })
  await assert.rejects(verifier.verify(file, expected), {code: 'stale'})
})

test('a pause racing the final chunk still withholds success until explicitly resumed', async t => {
  const {create, file, expected} = fixture(t), statuses = []
  const verifier = create(({status, bytesDone, bytesTotal}) => {
    if (bytesDone !== bytesTotal) return
    statuses.push(status)
    if (statuses.length === 1) verifier.pause()
    if (status === 'paused') verifier.resume()
  })
  await verifier.verify(file, expected, AbortSignal.timeout(5000))
  assert.deepEqual(statuses, ['running', 'paused', 'running'])
})

test('abort before starting, while hashing, or while parked; cancel and close are idempotent', async t => {
  const data = fixture(t), reason = new Error('request ended')
  await assert.rejects(data.create().verify(data.file, data.expected, AbortSignal.abort(reason)), e => e === reason)
  for (const action of ['abort', 'cancel', 'close']) {
    const controller = new AbortController()
    const {verifier, result} = await paused(data, controller.signal)
    if (action === 'abort') controller.abort(reason)
    else verifier[action]()
    await assert.rejects(result, error => action === 'abort' ? error === reason : error.name === 'AbortError')
    assert.equal(verifier.resume(), false)
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
    verifier.cancel()
    await verifier.close()
  }
  const controller = new AbortController()
  const running = data.create(row => { if (row.bytesDone) controller.abort(reason) })
  await assert.rejects(running.verify(data.file, data.expected, controller.signal), error => error === reason)
  assert.equal(running.pause(), false)
})

test('active and paused verification are bounded even if the owner disappears', async t => {
  const data = fixture(t)
  t.mock.timers.enable({apis: ['setTimeout']})
  const first = await paused(data), second = await paused(data)
  await assert.rejects(data.create().verify(data.file, data.expected), {code: 'unavailable'})
  t.mock.timers.tick(30 * 60_000 - 1)
  assert.equal(first.verifier.resume(), true)
  t.mock.timers.tick(1)
  await assert.rejects(second.result, {code: 'unavailable'})
  t.mock.timers.tick((6 * 60 - 30) * 60_000)
  await assert.rejects(first.result, {code: 'unavailable'})
})

test('the planner passes the authoritative file and translates verifier failures without skipping stale checks', async t => {
  const {path, file, expected} = fixture(t), signal = new AbortController().signal
  const runtime = {id: 'engine', backendId: 'basalt', status: 'ready'}
  const manager = {config: {revision: 1, runtimes: [runtime]}, library: {entries: []}, resolvedRuntimeFor: () => runtime}
  const planner = createDeploymentPlanner({manager})
  const recipe = {...builtin.recipes.find(item => item.format === 'basalt'), match: {sha256: expected}}
  const weight = {format: recipe.format, sha256: expected, locations: [{nodeId: 'local', path, downloadId: 'job', complete: true}]}
  const preview = verify => planner.preview({recipe, weight, signal, downloadEntry: {path}, runtimeId: runtime.id,
    presetId: 'single', verifier: verify && {verify}})
  for (const [code, exposed] of [['mismatch', 'RECIPE_WEIGHT_MISMATCH'], ['stale', 'RECIPE_PLAN_STALE'],
    ['unavailable', 'RECIPE_CHECKSUM_UNAVAILABLE'], ['EACCES', 'RECIPE_CHECKSUM_UNAVAILABLE']]) {
    const verify = t.mock.fn(async () => { throw Object.assign(new Error(path), {code}) })
    await assert.rejects(preview(verify), error => error.code === exposed && !error.message.includes(path))
    assert.deepEqual(verify.mock.calls[0].arguments, [file, expected, signal])
  }
  await assert.rejects(preview(async () => { manager.config.revision++ }), {code: 'RECIPE_PLAN_STALE'})
  // Legacy previews keep the shorter deadline even without a Host task.
  t.mock.timers.enable({apis: ['setTimeout']})
  const legacy = preview()
  t.mock.timers.tick(44_999)
  assert.equal(getEventListeners(signal, 'abort').length, 1)
  t.mock.timers.tick(1)
  await assert.rejects(legacy, {code: 'RECIPE_CHECKSUM_UNAVAILABLE'})
  assert.equal(getEventListeners(signal, 'abort').length, 0)
})
