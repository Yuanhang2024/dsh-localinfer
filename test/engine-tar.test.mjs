import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { statSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { gzipSync } from 'node:zlib'
import { extractEngineTar } from '../lib/engine-tar.js'

const BLOCK_BYTES = 512

function member(entry, gnu) {
  const block = Buffer.alloc(BLOCK_BYTES)
  const data = Buffer.from(entry.data ?? '')
  const octal = (value, start, length) => block.write(value.toString(8).padStart(length - 1, '0') + '\0', start, length)
  block.write(entry.name, 0, 100)
  octal(entry.mode ?? 0o644, 100, 8)
  octal(0, 108, 8)
  octal(0, 116, 8)
  octal(entry.bytes ?? data.length, 124, 12)
  octal(0, 136, 12)
  block.fill(32, 148, 156)
  block.write(entry.type ?? '0', 156, 1)
  block.write(entry.link ?? '', 157, 100)
  block.write(gnu ? 'ustar  \0' : 'ustar\0' + '00', 257, 8)
  block.write(entry.prefix ?? '', 345, 155)
  const checksum = block.reduce((sum, byte) => sum + byte, 0)
  block.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8)
  if (entry.badChecksum) block[299] = 1
  const padding = (BLOCK_BYTES - data.length % BLOCK_BYTES) % BLOCK_BYTES
  return [block, data, Buffer.alloc(padding)]
}

function archive(entries, { gnu = false, trailer = Buffer.alloc(2 * BLOCK_BYTES) } = {}) {
  return gzipSync(Buffer.concat([...entries.flatMap(entry => member(entry, gnu)), trailer]))
}

async function fixture(t) {
  const parent = await realpath(tmpdir())
  const directory = await mkdtemp(join(parent, 'localinfer-tar-test-'))
  t.after(async () => {
    const target = await realpath(directory)
    assert.equal(dirname(target), parent)
    assert(basename(target).startsWith('localinfer-tar-test-'))
    await rm(target, { recursive: true })
  })
  const packageRoot = join(directory, 'package')
  await mkdir(packageRoot)
  const tarball = join(directory, 'engine.tar.gz')
  return {
    packageRoot,
    async extract(data, { root = 'runtime', signal } = {}) {
      await writeFile(tarball, data)
      return extractEngineTar(tarball, packageRoot, { root, signal })
    },
  }
}

test('extracts ustar files and implicit directories with safe executable modes', async t => {
  const f = await fixture(t)
  const data = randomBytes(200_000)
  const root = await f.extract(archive([
    { name: 'runtime/', type: '5' },
    { name: 'engine', prefix: 'runtime/bin', mode: 0o6755, data },
    { name: 'runtime/share/NOTICE', mode: 0o2664, data: 'fixture notice' },
    { name: 'runtime/empty' },
  ], { trailer: Buffer.alloc(8 * BLOCK_BYTES) }))
  assert.equal(root, join(f.packageRoot, 'runtime'))
  assert.deepEqual(await readFile(join(root, 'bin', 'engine')), data)
  assert.equal(await readFile(join(root, 'share', 'NOTICE'), 'utf8'), 'fixture notice')
  assert.equal((await stat(join(root, 'empty'))).size, 0)
  if (process.platform !== 'win32') {
    assert.equal((await stat(join(root, 'bin', 'engine'))).mode & 0o7777, 0o755)
    assert.equal((await stat(join(root, 'share', 'NOTICE'))).mode & 0o7777, 0o644)
  }
})

test('extracts GNU tar with deferred symlink chains and internal relative targets', async t => {
  const f = await fixture(t)
  const data = archive([
    { name: 'runtime/lib/libexample.so', type: '2', link: 'libexample.so.1' },
    { name: 'runtime/bin/loader.so', type: '2', link: '../lib/libexample.so' },
    { name: 'runtime/lib/libexample.so.1', type: '2', link: 'libexample.so.1.0' },
    { name: 'runtime/lib/libexample.so.1.0', data: 'shared library fixture' },
  ], { gnu: true })
  let root
  try {
    root = await f.extract(data)
  } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error
    assert.deepEqual(await readdir(f.packageRoot), [])
    t.skip('This Windows account cannot create symbolic links.')
    return
  }
  assert.equal(await readlink(join(root, 'lib', 'libexample.so')), 'libexample.so.1')
  assert.equal(await readlink(join(root, 'bin', 'loader.so')), '../lib/libexample.so')
  assert.equal(await readFile(join(root, 'bin', 'loader.so'), 'utf8'), 'shared library fixture')
})

test('requires an unoccupied package directory and preserves existing outputs', async t => {
  const f = await fixture(t)
  const data = archive([{ name: 'runtime/engine' }])
  for (const root of ['../runtime', 'nested/runtime', 'NUL.txt', '.']) {
    await assert.rejects(f.extract(data, { root }), { code: 'ENGINE_TAR_DESTINATION' })
  }
  const target = join(f.packageRoot, 'runtime')
  await mkdir(target)
  await writeFile(join(target, 'existing'), 'fixture from previous install')
  await assert.rejects(f.extract(data), { code: 'ENGINE_TAR_DESTINATION' })
  assert.deepEqual(await readdir(target), ['existing'])
  assert.equal(await readFile(join(target, 'existing'), 'utf8'), 'fixture from previous install')
})

test('rejects conflicting or unsafe paths and unsupported member types before creating output', async t => {
  const f = await fixture(t)
  for (const entries of [
    [{ name: 'other/engine' }], [{ name: 'runtime/../other' }], [{ name: 'runtime/mixed\\name' }],
    [{ name: 'runtime/CON.txt' }], [{ name: 'runtime/mixed:name' }], [{ name: '/runtime/engine' }],
    [{ name: 'runtime/item' }, { name: 'runtime/ITEM' }], [{ name: 'runtime/item' }, { name: 'runtime/item/nested' }],
    [{ name: 'runtime/hardlink', type: '1', link: 'runtime/engine' }], [{ name: 'runtime/pax', type: 'x' }],
    [{ name: 'runtime/directory', type: '5', data: 'nonzero size' }],
  ]) {
    await assert.rejects(f.extract(archive([{ name: 'runtime/engine' }, ...entries])), { code: 'ENGINE_TAR_INVALID' })
    assert.deepEqual(await readdir(f.packageRoot), [])
  }
})

test('rejects invalid symlink targets, cycles, and symlink parents before extraction', async t => {
  const f = await fixture(t)
  for (const entries of [
    [{ name: 'runtime/link', type: '2', link: '../outside' }],
    [{ name: 'runtime/link', type: '2', link: '/outside' }],
    [{ name: 'runtime/link', type: '2', link: 'missing' }],
    [{ name: 'runtime/link', type: '2', link: 'alias' }, { name: 'runtime/alias', type: '2', link: 'link' }],
    [{ name: 'runtime/link', type: '2', link: 'folder' }, { name: 'runtime/link/payload' }, { name: 'runtime/folder', type: '5' }],
  ]) {
    await assert.rejects(f.extract(archive(entries)), { code: 'ENGINE_TAR_INVALID' })
    assert.deepEqual(await readdir(f.packageRoot), [])
  }
})

test('validates header checksums, gzip completion, trailer, and declared member size', async t => {
  const f = await fixture(t)
  const entries = [{ name: 'runtime/member', data: 'archive fixture' }]
  const good = archive(entries)
  const corrupt = Buffer.from(good)
  corrupt[corrupt.length - 8] ^= 1
  const trailer = Buffer.alloc(3 * BLOCK_BYTES)
  trailer[2 * BLOCK_BYTES] = 1
  for (const data of [
    archive([{ name: 'runtime/member', badChecksum: true }]), archive([]), archive(entries, { trailer: Buffer.alloc(BLOCK_BYTES) }),
    archive(entries, { trailer }), good.subarray(0, good.length - 2), corrupt, archive([{ name: 'runtime/large', bytes: 2 ** 31 + 1 }]),
  ]) {
    await assert.rejects(f.extract(data), { code: 'ENGINE_TAR_INVALID' })
    assert.deepEqual(await readdir(f.packageRoot), [])
  }
})

test('preserves the abort reason and removes partial files once streaming has begun', async t => {
  const f = await fixture(t)
  const data = archive([{ name: 'runtime/member', data: Buffer.alloc(2 * 1024 * 1024) }])
  const reason = new Error('stop fixture extraction')
  const early = new AbortController()
  early.abort(reason)
  await assert.rejects(f.extract(data, { signal: early.signal }), error => error === reason)
  assert.deepEqual(await readdir(f.packageRoot), [])

  const streaming = new AbortController()
  const path = join(f.packageRoot, 'runtime', 'member')
  const check = streaming.signal.throwIfAborted.bind(streaming.signal)
  streaming.signal.throwIfAborted = () => {
    if (statSync(path, { throwIfNoEntry: false })?.size > 0) streaming.abort(reason)
    check()
  }
  await assert.rejects(f.extract(data, { signal: streaming.signal }), error => error === reason)
  assert.deepEqual(await readdir(f.packageRoot), [])
})
