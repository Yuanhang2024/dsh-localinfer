import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { createCuratedProvider } from '../lib/curated-provider.js'
import { MAX_CURATED_BYTES } from '../lib/curated-schema.js'

const row = (version = '1.0.0', slug = 'demo') => ({
  id: `test/${slug}`, version, title: 'Sample project', source: 'indexed', maintainer: 'curator',
  level: 1, checkedAt: '2026-10-01', upstream: { repo: `owner/${slug}`, author: 'owner', commit: 'a'.repeat(40), license: 'NOASSERTION' },
  runtime: { engine: 'other' }, weights: [], hardware: { platform: 'cpu', nodes: 1 }, adapter: 'none', evidence: 'metadata',
})
const index = (...entries) => ({ formatVersion: 3, entries })
const response = (...entries) => new Response(JSON.stringify(index(...entries)))
const bundled = index(row())

function fixture(t) {
  const base = realpathSync(tmpdir()), root = mkdtempSync(join(base, 'curated-provider-'))
  t.after(() => {
    assert.equal(dirname(root), base)
    assert.equal(realpathSync(root), root)
    rmSync(root, { recursive: true })
  })
  const directory = join(root, 'state'), file = join(directory, 'curated-v3.cache')
  const open = (fetchImpl = () => assert.fail('offline'), catalog = bundled) =>
    createCuratedProvider({ directory, fetchImpl, loadBundled: () => JSON.stringify(catalog) })
  return { directory, file, open }
}

test('the packaged catalog validates offline without creating state', t => {
  const { directory } = fixture(t), fetchImpl = t.mock.fn()
  const { catalog, origin, warning } = createCuratedProvider({ directory, fetchImpl }).read()
  assert.equal(origin, 'bundled')
  assert.equal(warning, undefined)
  assert.equal(catalog.formatVersion, 3)
  assert(catalog.entries.length > 0)
  assert.equal(fetchImpl.mock.callCount(), 0)
  assert(!existsSync(directory))
})

test('bundled read is lazy, defensive and offline; only refresh issues one fixed anonymous GET', async t => {
  const { directory, file, open } = fixture(t)
  const loadBundled = t.mock.fn(() => JSON.stringify(bundled)), fetchImpl = t.mock.fn(() => response(row('1.0.1')))
  const provider = createCuratedProvider({ directory, loadBundled, fetchImpl })
  assert.equal(loadBundled.mock.callCount(), 0)
  provider.read().catalog.entries[0].upstream.repo = 'other/project'
  assert.deepEqual(provider.read(), { catalog: bundled, origin: 'bundled' })
  assert.equal(loadBundled.mock.callCount(), 1)
  assert.equal(fetchImpl.mock.callCount(), 0)
  assert(!existsSync(directory))
  const refreshed = await provider.refresh({ url: 'https://example.invalid', headers: { authorization: 'private' } })
  assert.equal(fetchImpl.mock.callCount(), 1)
  const [url, { signal, ...request }] = fetchImpl.mock.calls[0].arguments
  assert.equal(url, 'https://raw.githubusercontent.com/Yuanhang2024/dsh-localinfer-recipes/main/index-v3.json')
  assert(signal instanceof AbortSignal)
  assert.deepEqual(request, {
    method: 'GET', redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store',
    headers: { accept: 'application/json, text/plain', 'accept-encoding': 'identity' },
  })
  assert.deepEqual(refreshed, { origin: 'cached', catalog: index(row('1.0.1')) })
  assert.deepEqual(readdirSync(directory), ['curated-v3.cache'])
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o077, 0)
  assert.deepEqual(open().read(), refreshed)
  refreshed.catalog.entries.length = 0
  assert.deepEqual(provider.read().catalog, index(row('1.0.1')))
})

test('invalid bundled metadata never triggers a remote repair or leaks a path', async t => {
  const { directory } = fixture(t), fetchImpl = t.mock.fn()
  for (const loadBundled of [() => '{"formatVersion":2}', () => { throw new Error('private path') }]) {
    const provider = createCuratedProvider({ directory, loadBundled, fetchImpl })
    assert.throws(provider.read, { code: 'CURATED_BUNDLED' })
    await assert.rejects(provider.refresh(), error => error.code === 'CURATED_BUNDLED' && !error.message.includes('private'))
  }
  assert.equal(fetchImpl.mock.callCount(), 0)
  assert(!existsSync(directory))
})

test('bad status, framing, stream, bytes or metadata leave the prior cache intact', async t => {
  const { open, file } = fixture(t)
  const saved = await open(() => response(row('1.1.0'))).refresh(), bytes = readFileSync(file)
  const data = JSON.stringify(index(row('1.2.0'))), cancel = t.mock.fn()
  const badNetwork = [
    () => { throw new Error('private address') }, () => new Response(data, { status: 206 }),
    () => Object.defineProperty(new Response(data), 'redirected', { value: true }),
    () => Object.defineProperty(new Response(data), 'url', { value: 'https://example.invalid' }),
    ...[{ 'content-range': 'bytes 0-9/20' }, { 'content-encoding': 'gzip' }, { 'content-length': 'no' },
      { 'content-length': '1' }, { 'content-length': String(MAX_CURATED_BYTES + 1) }].map(headers => () => new Response(data, { headers })),
    () => new Response(new ReadableStream({ start(c) { c.error(new Error('private reply')) } })),
    () => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(MAX_CURATED_BYTES)); c.enqueue(Uint8Array.of(1)) }, cancel })),
  ]
  for (const fetchImpl of badNetwork) {
    await assert.rejects(open(fetchImpl).refresh(), error => error.code === 'CURATED_NETWORK' && !error.message.includes('private'))
  }
  assert.equal(cancel.mock.callCount(), 1)
  for (const bad of [Uint8Array.of(0xff), 'not json', data.replace('{', '{"formatVersion":3,'),
    JSON.stringify(index({ ...row('2.0.0'), command: 'private' })), JSON.stringify({ formatVersion: 2 })]) {
    await assert.rejects(open(() => new Response(bad)).refresh(), { code: 'CURATED_INVALID' })
  }
  assert.deepEqual(readFileSync(file), bytes)
  assert.deepEqual(open().read(), saved)
})

test('the complete last-known catalog, including retirements, remains a version floor after restart', async t => {
  const { open } = fixture(t)
  const next = row('1.10.0'), extra = row('1.0.0', 'other')
  const saved = await open(() => response(next, extra)).refresh()
  for (const entries of [[next], [row('1.9.9'), extra], [{ ...next, title: 'Changed' }, extra],
    [{ ...row('2.0.0'), upstream: row('1.0.0', 'different').upstream }, extra]]) {
    await assert.rejects(open(() => response(...entries)).refresh(), { code: 'CURATED_VERSION' })
    assert.deepEqual(open().read(), saved)
  }
  const retired = { ...row('1.11.0'), retired: true }
  await open(() => response(retired, extra)).refresh()
  assert.deepEqual(open().read().catalog, index(retired, extra))
  await assert.rejects(open(() => response(row('3.0.0'), extra)).refresh(), { code: 'CURATED_VERSION' })
  const upgraded = index(row('1.10.0'), row('2.0.0', 'other'))
  const provider = open(() => response(retired, extra), upgraded)
  assert.deepEqual(provider.read(), { origin: 'cached', catalog: index(retired, row('2.0.0', 'other')) })
  await assert.rejects(provider.refresh(), { code: 'CURATED_VERSION' })
  const conflict = open(undefined, index(row('3.0.0'), extra)).read()
  assert.equal(conflict.warning, 'CURATED_CACHE')
  assert.deepEqual(conflict.catalog.entries.filter(r => !r.retired), [extra])
})

test('refresh retains claim evidence from both inputs even when hidden by a newer merged row', async t => {
  const author = { source: 'author', maintainer: 'owner', claim: 42 }
  const original = { ...row(), ...author }, cleared = row('2.0.0')
  const other = { ...row('1.0.0', 'other'), ...author }
  for (const [installed, cached] of [[original, cleared], [cleared, original]]) {
    const { open, file } = fixture(t)
    await open(() => response(cached), index(cached)).refresh()
    const bytes = readFileSync(file), beforeCommit = t.mock.fn()
    const provider = open(() => response(cleared, other), index(installed))
    const view = provider.read()
    assert.deepEqual(view.catalog, index(cleared))
    assert.equal(view.warning, undefined)
    await assert.rejects(provider.refresh({ beforeCommit }), { code: 'CURATED_VERSION' })
    assert.equal(beforeCommit.mock.callCount(), 0)
    assert.deepEqual(readFileSync(file), bytes)
    assert.deepEqual(open(undefined, index(installed)).read(), view)
    const fixed = open(() => response(cleared, { ...other, claim: 43 }), index(installed))
    assert.deepEqual(await fixed.refresh(), open(undefined, index(installed)).read())
  }
})

test('a newer bundled catalog outranks stale pins; restoring old valid cache bytes cannot reset a running provider', async t => {
  const { open, file } = fixture(t)
  await open(() => response(row('1.1.0'))).refresh()
  const old = readFileSync(file), upgrade = index(row('1.2.0'))
  const fetchImpl = t.mock.fn(() => response(row('2.0.0'))), provider = open(fetchImpl, upgrade)
  assert.deepEqual(provider.read(), { catalog: upgrade, origin: 'bundled' })
  const saved = await provider.refresh()
  writeFileSync(file, old)
  assert.deepEqual(provider.read(), { ...saved, warning: 'CURATED_CACHE' })
  await assert.rejects(provider.refresh(), { code: 'CURATED_STORAGE' })
  assert.equal(fetchImpl.mock.callCount(), 1)
})

test('damaged or unsafe persisted history warns and blocks overwrites, including after restart', async t => {
  const { open, file } = fixture(t), fetchImpl = t.mock.fn(() => response(row('3.0.0')))
  const provider = open(() => response(row('2.0.0'))), saved = await provider.refresh()
  const damaged = readFileSync(file, 'utf8').replace('2.0.0', '1.0.0')
  for (const text of [damaged, 'x'.repeat(MAX_CURATED_BYTES + 66)]) {
    writeFileSync(file, text)
    assert.deepEqual(provider.read(), { ...saved, warning: 'CURATED_CACHE' })
    const restarted = open(fetchImpl)
    assert.deepEqual(restarted.read(), { origin: 'bundled', catalog: bundled, warning: 'CURATED_CACHE' })
    await assert.rejects(restarted.refresh(), { code: 'CURATED_STORAGE' })
    assert.equal(readFileSync(file, 'utf8'), text)
  }
  const blocked = fixture(t)
  mkdirSync(blocked.file, { recursive: true })
  assert.equal(blocked.open().read().warning, 'CURATED_CACHE')
  await assert.rejects(blocked.open(fetchImpl).refresh(), { code: 'CURATED_STORAGE' })
  assert.equal(fetchImpl.mock.callCount(), 0)
})

test('pending and late transports cannot commit after disable, timeout or a stale studio guard', async t => {
  const { directory, open } = fixture(t)
  const gate = Promise.withResolvers(), stop = new AbortController(), fetchImpl = t.mock.fn(() => gate.promise)
  const provider = open(fetchImpl)
  await assert.rejects(provider.refresh({ signal: AbortSignal.abort() }), { code: 'CURATED_CANCELLED' })
  assert.equal(fetchImpl.mock.callCount(), 0)
  const pending = provider.refresh({ signal: stop.signal })
  await assert.rejects(provider.refresh(), { code: 'CURATED_BUSY' })
  stop.abort(new Error('private reason'))
  await assert.rejects(pending, { code: 'CURATED_CANCELLED' })
  gate.resolve(response(row('2.0.0')))
  const refreshed = open(() => response(row('3.0.0')))
  await assert.rejects(refreshed.refresh({ beforeCommit() { throw new Error('stale token') } }), /stale token/)
  const abort = new AbortController()
  await assert.rejects(refreshed.refresh({ signal: abort.signal, beforeCommit: () => abort.abort() }), { code: 'CURATED_CANCELLED' })

  const deadline = new AbortController(), cancel = t.mock.fn(), started = Promise.withResolvers()
  const timeout = t.mock.method(AbortSignal, 'timeout', () => deadline.signal)
  const stream = open(() => new Response(new ReadableStream({ pull: started.resolve, cancel }))).refresh()
  await started.promise
  deadline.abort()
  await assert.rejects(stream, { code: 'CURATED_TIMEOUT' })
  assert.equal(timeout.mock.calls[0].arguments[0], 12_000)
  assert.equal(cancel.mock.callCount(), 1)
  assert(!existsSync(directory))
})

test('concurrent Host writers cannot roll back a newer snapshot or clobber an existing staging file', async t => {
  const { open, file } = fixture(t)
  await open(() => response(row('1.0.1'))).refresh()
  const gate = Promise.withResolvers(), slow = open(() => gate.promise)
  const pending = slow.refresh()
  const fresh = await open(() => response(row('3.0.0'))).refresh()
  gate.resolve(response(row('2.0.0')))
  await assert.rejects(pending, { code: 'CURATED_STALE' })
  assert.deepEqual(slow.read(), fresh)
  writeFileSync(file + '.tmp', 'other writer')
  await assert.rejects(open(() => response(row('4.0.0'))).refresh(), { code: 'CURATED_STORAGE' })
  assert.equal(readFileSync(file + '.tmp', 'utf8'), 'other writer')
  assert.deepEqual(open().read(), fresh)
})
