import assert from 'node:assert/strict'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createMarketProvider } from '../lib/market-provider.js'
import { MAX_CATALOG_BYTES } from '../lib/recipe-schema.js'

const url = 'https://raw.githubusercontent.com/Owner/Recipes/main/dist/index.json'
const subscribe = { action: 'subscribe', url }
const recipe = (version = '1.0.0', title = 'GGUF', id = 'demo/gguf') => ({
  id, version, title, backendId: 'llamacpp', format: 'gguf',
  presets: [{ id: 'local', title: '本地', options: { 'ctx-size': 4096, parallel: 1 } }],
})
const catalog = (...recipes) => ({ formatVersion: 2, recipes })
const imported = (label, ...recipes) => ({ action: 'import', label, catalog: catalog(...recipes) })
const external = view => view.recipes.filter(item => item.sourceId !== 'builtin')

function fixture(t) {
  const prefix = join(realpathSync(tmpdir()), 'localinfer-market-'), root = mkdtempSync(prefix)
  const directory = join(root, 'data'), file = join(directory, 'market-sources.json'), calls = []
  t.after(() => {
    assert.equal(realpathSync(root), root)
    assert.ok(root.startsWith(prefix))
    rmSync(root, { recursive: true, force: true })
  })
  const open = handler => createMarketProvider({ directory, fetchImpl: async (target, options) => {
    calls.push({ target, options })
    if (!handler) throw new Error('Network disabled; private offline message')
    return handler(target, options)
  } })
  return { directory, file, root, open, calls }
}

test('built-ins and local catalogs are lazy, detached and durable without any network', async t => {
  const { directory, file, open, calls } = fixture(t), provider = open()
  const initial = provider.snapshot()
  assert.deepEqual(initial.sources.map(row => row.id), ['builtin'])
  assert.ok(initial.recipes.length && initial.recipes.every(row => row.sourceId === 'builtin'))
  assert.equal(existsSync(directory), false)
  const body = imported('本地 A', recipe()), view = await provider.change(body)
  const { id, updatedAt } = view.sources[1]
  assert.match(id, /^local-[a-f0-9]{32}$/)
  assert.equal(new Date(updatedAt).toISOString(), updatedAt)
  body.catalog.recipes[0].title = view.recipes[0].title = view.sources[1].label = 'modified'
  external(view)[0].presets[0].options.parallel = 4
  assert.deepEqual(external(provider.snapshot()), [{ ...recipe(), sourceId: id }])
  assert.equal(provider.snapshot().sources[1].label, '本地 A')
  assert.deepEqual(provider.snapshot(), open().snapshot())
  assert.deepEqual(readdirSync(directory), ['market-sources.json'])
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
  await assert.rejects(provider.change({ action: 'refresh', sourceId: id }), { code: 'MARKET_INVALID' })
  assert.deepEqual(await provider.change({ action: 'remove', sourceId: id }), initial)
  assert.doesNotMatch(readFileSync(file, 'utf8'), /本地|demo\/gguf|ctx-size|GGUF/)
  assert.deepEqual(calls, [])
})

test('version pins are numeric, canonical, origin-specific and survive delisting and removal', async t => {
  const { open, file } = fixture(t), { change } = open()
  const original = recipe('1.9.0'), first = await change(imported('Alpha', original))
  const sourceId = first.sources[1].id
  original.presets[0].options = { parallel: 1, 'ctx-size': 4096 }
  assert.equal((await change(imported('Alpha', original))).sources[1].id, sourceId)
  const newer = recipe('1.10.0', 'New')
  const upgrade = await change(imported('Alpha', newer))
  assert.equal(upgrade.sources[1].id, sourceId)
  const other = await change(imported('Beta', recipe()))
  assert.notEqual(other.sources[2].id, sourceId)
  assert.deepEqual(external(other).map(row => row.version), ['1.10.0', '1.0.0'])
  const previous = readFileSync(file)
  for (const bad of [original, recipe('1.10.0', 'Rewrite')]) {
    await assert.rejects(change(imported('Alpha', recipe('3.0.0', 'Other', 'other'), bad)), { status: 409, code: 'MARKET_VERSION' })
    assert.deepEqual(readFileSync(file), previous)
  }
  await change(imported('Alpha', recipe('1.0.0', 'Other', 'other')))
  await assert.rejects(open().change(imported('Alpha', original)), { code: 'MARKET_VERSION' })
  await change({ action: 'remove', sourceId })
  await assert.rejects(open().change(imported('Alpha', original)), { code: 'MARKET_VERSION' })
  assert.equal((await change(imported('Alpha', newer))).sources[2].id, sourceId)
})

test('rejects private metadata, invalid actions and non-public URLs before transport', async t => {
  const { open, calls, directory } = fixture(t), { change } = open()
  const secret = 'ghp_hidden'
  const targets = [url.replace('https:', 'http:'), url.replace('raw.', ''), url.replace('raw.', 'name:pass@raw.'),
    url.replace('.com/', '.com.evil/'), url.replace('.com/', '.com:443/'), url.replace('.com/', '.com@127.0.0.1/'),
    url.replace('main/', 'main/../'), url.replace('dist', '%2e%2e'), url.replace('dist', 'a\\b'), url.replace('dist', secret),
    url.replace('/main/dist', ''), url.replace('.json', '.js'), url + '?token=' + secret, url + '#fragment', url + '\n', null]
  const bad = [null, [], { ...subscribe, token: secret }, { ...subscribe, action: 'refresh' },
    { action: 'remove', sourceId: 'builtin' }, { action: 'refresh', sourceId: '../escape' },
    imported('unsafe', { ...recipe(), env: { secret } }), { ...imported('unsafe', recipe()), sourceId: 'builtin' },
    ...['', null, ' ', ' builtin ', 'LocalInfer', '内置配方', 'Bundled recipes', 'file/path', secret, 'Bearer abc', '--env', 'a'.repeat(65), '<b>'].map(label => imported(label, recipe())),
    ...targets.map(url => ({ action: 'subscribe', url }))]
  for (const body of bad) await assert.rejects(change(body), err => err.status === 400 && !err.message.includes(secret))
  assert.deepEqual(calls, [])
  assert.equal(existsSync(directory), false)
})

test('only explicit subscribe/refresh sends an anonymous GET; local and remote pins do not mix', async t => {
  const { open, calls, file } = fixture(t)
  let current = recipe()
  const provider = open(() => Response.json(catalog(current)))
  await provider.change(imported('Local', recipe('8.0.0')))
  const added = await provider.change(subscribe), source = added.sources[2]
  assert.match(source.id, /^github-[a-f0-9]{32}$/)
  assert.equal(source.url, url)
  assert.equal(source.label, 'Owner/Recipes')
  const refresh = { action: 'refresh', sourceId: source.id }
  await assert.rejects(provider.change({ ...subscribe, url: url.replace('Owner', 'owner') }), { code: 'MARKET_DUPLICATE' })
  await assert.rejects(provider.change({ ...refresh, url: url.replace('main', 'testing') }), { code: 'MARKET_INVALID' })
  assert.equal(calls.length, 1)
  const { target, options } = calls[0]
  assert.equal(target, url)
  assert.equal(options.method, 'GET')
  assert.equal(options.credentials, 'omit')
  assert.equal(options.redirect, 'error')
  assert.equal(options.referrerPolicy, 'no-referrer')
  assert.deepEqual(Object.keys(options.headers).sort(), ['accept', 'accept-encoding'])
  assert.equal(options.body, undefined)
  current = recipe('2.0.0')
  const updated = await provider.change(refresh)
  assert.deepEqual(external(updated).map(row => row.version), ['8.0.0', '2.0.0'])
  const saved = readFileSync(file)
  current = recipe('2.0.0', 'Changed')
  await assert.rejects(provider.change(refresh), { code: 'MARKET_VERSION' })
  const offline = open()
  assert.deepEqual(offline.snapshot(), updated)
  assert.equal(calls.length, 3)
  await assert.rejects(offline.change(refresh), err => err.code === 'MARKET_NETWORK' && !err.message.includes('private'))
  assert.deepEqual(offline.snapshot(), updated)
  assert.deepEqual(readFileSync(file), saved)
  await offline.change({ ...refresh, action: 'remove' })
  assert.equal(calls.length, 4)
  assert.equal(provider.snapshot().sources.length, 2)
})

test('redirects, partial or oversized responses, corrupt UTF-8 and unsafe JSON cannot replace the cache', async t => {
  const { open, file } = fixture(t)
  const good = catalog(recipe()), raw = JSON.stringify(good)
  const sourceId = (await open(() => Response.json(good)).change(subscribe)).sources[1].id
  const saved = readFileSync(file)
  let cancelled = 0
  const streaming = headers => new Response(new ReadableStream({
    start(controller) { controller.enqueue(Buffer.alloc(MAX_CATALOG_BYTES)); controller.enqueue(Buffer.of(0)) },
    cancel() { cancelled++ },
  }), { headers })
  const redirect = Response.json(good), wrong = Response.json(good)
  Object.defineProperty(redirect, 'redirected', { value: true })
  Object.defineProperty(wrong, 'url', { value: 'https://localhost/' })
  for (const response of [redirect, wrong, Response.redirect(url), new Response(raw, { status: 206 }),
    new Response(raw, { headers: { 'content-length': '1' } }), new Response(raw, { headers: { 'content-encoding': 'gzip' } }),
    new Response(null), new Response('not JSON'), new Response(Buffer.of(255)), Response.json(catalog({ ...recipe('2.0.0'), script: 'private' })),
    streaming({ 'content-length': String(MAX_CATALOG_BYTES + 1) }), streaming({})]) {
    await assert.rejects(open(() => response).change({ action: 'refresh', sourceId }), err => !err.message.includes('private'))
    assert.deepEqual(readFileSync(file), saved)
  }
  assert.equal(cancelled, 2)
  const padded = raw + ' '.repeat(MAX_CATALOG_BYTES - Buffer.byteLength(raw))
  const view = await open(() => new Response(padded)).change({ action: 'refresh', sourceId })
  assert.equal(external(view)[0].sourceId, sourceId)
})

test('timeout, abort and racing edits never commit a late response', { timeout: 3000 }, async t => {
  const { open, calls, directory } = fixture(t)
  const stop = new AbortController(), deadline = new AbortController(), pending = Promise.withResolvers()
  const timer = t.mock.method(AbortSignal, 'timeout', ms => { assert.equal(ms, 12_000); return deadline.signal })
  const provider = open(() => pending.promise)
  const stopped = provider.change(subscribe, { signal: stop.signal })
  await assert.rejects(provider.change(subscribe), { code: 'MARKET_BUSY' })
  stop.abort(new Error('private'))
  await assert.rejects(stopped, { code: 'MARKET_CANCELLED' })
  await assert.rejects(provider.change(subscribe, { signal: stop.signal }), { code: 'MARKET_CANCELLED' })
  const timed = provider.change(subscribe)
  deadline.abort()
  await assert.rejects(timed, { code: 'MARKET_TIMEOUT' })
  timer.mock.restore()
  pending.resolve(Response.json(catalog(recipe())))
  assert.equal(calls.length, 2)
  assert.equal(existsSync(directory), false)
  const initial = await open(() => Response.json(catalog(recipe()))).change(subscribe)
  const sourceId = initial.sources[1].id, later = Promise.withResolvers()
  const inFlight = open(() => later.promise).change({ action: 'refresh', sourceId })
  await open().change({ action: 'remove', sourceId })
  const newer = await open(() => Response.json(catalog(recipe('2.0.0')))).change(subscribe)
  later.resolve(Response.json(catalog(recipe('3.0.0'))))
  await assert.rejects(inFlight, { code: 'MARKET_STALE' })
  assert.deepEqual(provider.snapshot(), newer)
})

test('aborting during a stalled body cancels the reader without waiting on transport cleanup', { timeout: 3000 }, async t => {
  const { open, directory } = fixture(t)
  const controller = new AbortController(), ready = Promise.withResolvers()
  let cancelled = false
  const provider = open(() => new Response(new ReadableStream({
    pull() { ready.resolve(); return new Promise(() => {}) },
    cancel() { cancelled = true; return new Promise(() => {}) },
  }, { highWaterMark: 0 })))
  const pending = provider.change(subscribe, { signal: controller.signal })
  await ready.promise
  controller.abort()
  await assert.rejects(pending, { code: 'MARKET_CANCELLED' })
  assert.equal(cancelled, true)
  assert.equal(existsSync(directory), false)
})

test('bounds source count, total recipe count and aggregate bytes before atomic replacement', async t => {
  const { open, file, calls } = fixture(t), { change, snapshot } = open()
  const many = Array.from({ length: 128 }, (_, i) => recipe('1.0.0', 'GGUF', `item-${i}`))
  await change(imported('A', ...many))
  await change(imported('B', ...many))
  await assert.rejects(change(imported('C', recipe())), { code: 'MARKET_LIMIT' })
  assert.equal(external(snapshot()).length, 256)
  const heavy = many.slice(0, 80).map(row => ({ ...row, presets: Array.from({ length: 16 }, (_, i) => ({
    id: `preset-${i}`, title: '配'.repeat(80), options: {},
  })), version: '2.0.0' }))
  await change(imported('A', ...heavy))
  await change(imported('B', ...heavy))
  const bytes = readFileSync(file)
  await assert.rejects(change(imported('C', ...heavy)), { code: 'MARKET_LIMIT' })
  assert.deepEqual(readFileSync(file), bytes)
  for (let i = 0; i < 14; i++) await change(imported(`Source ${i}`, recipe()))
  await assert.rejects(change(subscribe), { code: 'MARKET_LIMIT' })
  assert.equal(calls.length, 0)
})

test('a malformed cache hides untrusted data and is backed up only on an explicit successful import', async t => {
  const { directory, file, open, calls } = fixture(t), provider = open()
  const clean = provider.snapshot()
  await provider.change(imported('Example', recipe()))
  const tampered = JSON.parse(readFileSync(file, 'utf8'))
  tampered.sources[0].catalog.recipes[0].title = 'Hidden'
  const bytes = JSON.stringify(tampered)
  writeFileSync(file, bytes)
  const { warning, ...fallback } = provider.snapshot()
  assert.ok(warning && !warning.includes('Hidden'))
  assert.deepEqual(fallback, clean)
  await assert.rejects(provider.change(subscribe), { code: 'MARKET_NETWORK' })
  assert.deepEqual(readdirSync(directory), ['market-sources.json'])
  const restored = await provider.change(imported('Restored', recipe()))
  assert.equal(restored.warning, undefined)
  assert.deepEqual(open().snapshot(), restored)
  const backups = readdirSync(directory).filter(name => name.endsWith('.bak'))
  assert.equal(backups.length, 1)
  assert.equal(readFileSync(join(directory, backups[0]), 'utf8'), bytes)
  assert.equal(calls.length, 1)
})

test('refuses unsafe cache files and never clobbers an existing staging file', async t => {
  const cases = ['hardlink', 'oversize', 'busy']
  if (process.platform !== 'win32') cases.push('symlink')
  for (const kind of cases) {
    const { directory, root, file, open } = fixture(t), provider = open()
    mkdirSync(directory)
    const target = join(root, 'private')
    writeFileSync(target, 'unrelated private data')
    if (kind === 'symlink') symlinkSync(target, file)
    if (kind === 'hardlink') linkSync(target, file)
    if (kind === 'oversize') writeFileSync(file, Buffer.alloc(2 * 1024 * 1024 + 1))
    if (kind === 'busy') writeFileSync(file + '.tmp', 'another writer')
    const fallback = provider.snapshot()
    if (kind !== 'busy') assert.ok(fallback.warning)
    assert.doesNotMatch(JSON.stringify(fallback), /private/)
    assert.deepEqual(external(fallback), [])
    await assert.rejects(provider.change(imported('Test', recipe())), { code: 'MARKET_STORAGE' })
    assert.equal(readFileSync(target, 'utf8'), 'unrelated private data')
    if (kind === 'busy') assert.equal(readFileSync(file + '.tmp', 'utf8'), 'another writer')
  }
})
