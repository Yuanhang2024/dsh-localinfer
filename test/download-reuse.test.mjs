import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { ModelDownloadManager } from '../lib/model-downloads.js'

const origin = 'https://huggingface.co/Org/model'
const first = 'a'.repeat(40), second = 'b'.repeat(40)
const digest = text => createHash('sha256').update(text).digest('hex')
const response = (payload, statusCode = 200, headers = {}) => Object.assign(Readable.from([Buffer.from(payload)]), { statusCode, headers })

function entry(path, payload, type = 'sha256') {
  const size = Buffer.byteLength(payload)
  const file = { path, size, url: `${origin}/resolve/${second}/${path}` }
  if (type === 'sha256') file.sha256 = digest(payload)
  if (type === 'git') file.gitBlobId = createHash('sha1').update(`blob ${size}\0${payload}`).digest('hex')
  return { ...file, payload }
}

async function fixture(t) {
  const parent = await realpath(tmpdir())
  const root = await mkdtemp(join(parent, 'localinfer-reuse-'))
  const calls = [], manifest = new Map(), managers = []
  let current, files
  t.after(async () => {
    await Promise.all(managers.map(manager => manager.close()))
    assert.equal(dirname(await realpath(root)), parent)
    await rm(root, { recursive: true, force: true })
  })
  function manager(overrides = {}) {
    const downloads = new ModelDownloadManager({
      root, resolveSource: async () => ({ revision: current, files }), scan: async () => ({ entries: [] }),
      openSource: async (url, options) => {
        calls.push([url, options.network, options.headers.range])
        return response(manifest.get(url))
      },
      ...overrides,
    })
    managers.push(downloads)
    return downloads
  }
  async function preview(downloads, list, revision = second, overrides = {}) {
    current = revision
    files = list
    for (const file of files) manifest.set(file.url, file.payload)
    return downloads.preview({ url: origin, network: 'ipv6', ...overrides })
  }
  async function seed(downloads, list) {
    const plan = await preview(downloads, list, first)
    const job = await run(downloads, plan)
    assert.equal(job.status, 'completed', job.error?.message)
    calls.length = 0
    return job
  }
  return { root, calls, manager, preview, seed }
}

async function run(downloads, plan, resumeId) {
  const { id } = resumeId ? downloads.resume(resumeId) : downloads.start(plan.id)
  await downloads.active?.promise
  return downloads.list().jobs.find(job => job.id === id)
}

test('mixed snapshots reuse renamed SHA-256 and Git files without sharing mutable inodes or exposing references', async t => {
  const { manager, preview, seed, calls } = await fixture(t)
  const old = manager()
  const job = await seed(old, [entry('old/main.gguf', 'base'), entry('meta', 'git', 'git'), entry('weak', 'same', 'none')])
  await old.close()
  const next = manager()
  const remote = entry('new', 'part'), weak = entry('weak', 'same', 'none')
  const files = [remote, entry('other/renamed.gguf', 'base'), entry('config', 'git', 'git'), weak, entry('copy', 'base')]
  const plan = await preview(next, files, second, { url: 'https://huggingface.co/Other/snapshot' })
  assert.equal(plan.filesReusable, 3)
  assert.equal(plan.bytesReusable, 11)
  assert.equal(plan.bytesToDownload, 8)
  assert.equal(plan.bytesTotal, 19)
  assert.ok(plan.expiresAt > Date.now())
  assert.deepEqual(plan.files, files.map(({ path, size }) => ({ path, size })))
  assert.equal(JSON.stringify(plan).includes(job.id), false)
  assert.deepEqual(calls, [])
  const result = await run(next, plan)
  assert.equal(result.status, 'completed', result.error?.message)
  assert.deepEqual(calls, [[remote.url, 'ipv6', undefined], [weak.url, 'ipv6', undefined]])
  assert.equal(result.filesReused, 3)
  assert.equal(result.bytesReused, 11)
  assert.equal(result.bytesDone, 19)
  assert.equal(result.filesDone, files.length)
  assert.equal(next.start(plan.id).id, result.id)
  assert.equal(JSON.stringify(result).includes(job.id), false)
  const a = join(job.path, 'old/main.gguf'), b = join(result.path, 'other/renamed.gguf')
  assert.equal((await stat(a)).nlink, 1)
  assert.equal((await stat(b)).nlink, 1)
  assert.equal(await readFile(b, 'utf8'), 'base')
  await writeFile(b, 'edit')
  assert.equal(await readFile(a, 'utf8'), 'base')
  assert.equal(await readFile(join(result.path, 'copy'), 'utf8'), 'base')
})

test('same-size mutation before execution blocks even the first remote file across restart until explicit new preview', async t => {
  const { manager, preview, seed, calls } = await fixture(t)
  const old = manager(), shared = entry('model.gguf', 'base')
  const seeded = await seed(old, [shared])
  const files = [entry('new', 'next'), shared]
  const plan = await preview(old, files)
  assert.equal(plan.bytesToDownload, 4)
  await writeFile(join(seeded.path, shared.path), 'edit')
  const failed = await run(old, plan)
  assert.equal(failed.error.code, 'MODEL_DOWNLOAD_REUSE_CHANGED')
  assert.equal(failed.path, undefined)
  await old.close()
  const next = manager()
  const retry = await run(next, null, failed.id)
  assert.equal(retry.error.code, 'MODEL_DOWNLOAD_REUSE_CHANGED')
  assert.deepEqual(calls, [])
  const rechecked = await preview(next, files)
  assert.equal(rechecked.bytesToDownload, 8)
  const result = await run(next, rechecked)
  assert.equal(result.id, failed.id)
  assert.equal(result.status, 'completed')
  assert.equal(calls.length, 2)
  assert.equal(await readFile(join(seeded.path, shared.path), 'utf8'), 'edit')
})

test('a staged local file survives retry and counts exactly once alongside an exact ranged resume', async t => {
  const { manager, preview, seed, calls } = await fixture(t)
  const a = manager(), local = entry('local', 'local')
  const job = await seed(a, [local])
  const remote = entry('remote', 'network')
  a.openSource = async url => { calls.push(url); return response('net') }
  const plan = await preview(a, [remote, local])
  const failed = await run(a, plan)
  assert.equal(failed.error.code, 'MODEL_DOWNLOAD_INCOMPLETE')
  assert.equal(failed.bytesDone, 8)
  assert.equal(failed.bytesReused, 5)
  assert.equal(failed.filesDone, 1)
  await a.close()
  await writeFile(join(job.path, local.path), 'other')
  const b = manager({ openSource: async (url, options) => {
    calls.push([url, options.network, options.headers.range])
    return response('work', 206, { 'content-range': 'bytes 3-6/7' })
  } })
  const complete = await run(b, null, failed.id)
  assert.equal(complete.status, 'completed', complete.error?.message)
  assert.equal(complete.bytesReused, 5)
  assert.equal(complete.bytesDone, 12)
  assert.equal(await readFile(join(complete.path, remote.path), 'utf8'), 'network')
  assert.deepEqual(calls, [remote.url, [remote.url, 'ipv6', 'bytes=3-']])
})

test('only plain files inside the validated completed snapshot can be reused', { skip: process.platform === 'win32' }, async t => {
  const { root, manager, preview, seed, calls } = await fixture(t)
  const a = manager(), item = entry('nested/model.gguf', 'model')
  const job = await seed(a, [item])
  const plan = await preview(a, [item])
  assert.equal(plan.bytesToDownload, 0)
  const target = join(job.path, 'nested'), outside = join(root, 'external')
  await rename(target, outside)
  await symlink(outside, target, 'dir')
  assert.equal((await run(a, plan)).error.code, 'MODEL_DOWNLOAD_REUSE_CHANGED')
  assert.equal((await preview(a, [item])).bytesReusable, 0)
  assert.equal(await readFile(join(outside, 'model.gguf'), 'utf8'), 'model')
  assert.deepEqual(calls, [])
})

test('a shared hard link, missing digest, or wrong size never earns a reusable byte', async t => {
  const { root, manager, preview, seed } = await fixture(t)
  const a = manager(), strong = entry('x', 'model'), weak = entry('y', 'same', 'none')
  const job = await seed(a, [strong, weak])
  const mismatch = await preview(a, [{ ...strong, size: 6 }, entry('y', 'same')])
  assert.equal(mismatch.bytesReusable, 0)
  await link(join(job.path, strong.path), join(root, 'shared'))
  const plan = await preview(a, [strong, weak])
  assert.equal(plan.bytesReusable, 0)
  assert.equal(plan.bytesToDownload, 9)
  assert.equal((await run(a, plan)).status, 'completed')
  assert.equal(await readFile(join(root, 'shared'), 'utf8'), 'model')
})

test('legacy snapshots without identity receipts are still checked by digest on copy', async t => {
  const { manager, preview, seed, calls } = await fixture(t)
  const old = manager(), file = entry('model.gguf', 'model')
  const job = await seed(old, [file])
  delete old.get(job.id).files[0].receipt
  old.save()
  await old.close()
  await writeFile(join(job.path, file.path), 'wrong')
  if (process.platform !== 'win32') await chmod(join(job.path, file.path), 0o400)
  const b = manager()
  const plan = await preview(b, [file])
  assert.equal(plan.bytesToDownload, 0)
  assert.equal((await run(b, plan)).error.code, 'MODEL_DOWNLOAD_REUSE_CHANGED')
  assert.deepEqual(calls, [])
  assert.equal((await preview(b, [file])).bytesToDownload, file.size)
})

test('a complete local match needs no transfer and still produces a writable independent snapshot', async t => {
  const { manager, preview, seed, calls } = await fixture(t)
  const a = manager(), file = entry('model.gguf', 'model')
  const job = await seed(a, [file])
  // Force the streaming path rather than relying on filesystem clone support.
  if (process.platform !== 'win32') await chmod(join(job.path, file.path), 0o400)
  delete a.get(job.id).files[0].receipt
  const plan = await preview(a, [file])
  assert.equal(plan.bytesToDownload, 0)
  const result = await run(a, plan)
  assert.equal(result.status, 'completed', result.error?.message)
  assert.equal(result.bytesReused, file.size)
  assert.equal(result.filesReused, 1)
  assert.deepEqual(calls, [])
  await writeFile(join(result.path, file.path), 'other')
  assert.equal(await readFile(join(job.path, file.path), 'utf8'), 'model')
})

test('an incomplete job is not a reuse source even after one file has been verified', async t => {
  const { manager, preview } = await fixture(t)
  const local = entry('local', 'base'), other = entry('other', 'next')
  const a = manager({ openSource: async url => response(url === local.url ? 'base' : 'no') })
  const pending = await run(a, await preview(a, [local, other], first))
  assert.equal(pending.status, 'error')
  assert.equal(pending.filesDone, 1)
  assert.equal((await preview(a, [local])).bytesReusable, 0)
})

test('a changed prepared directory cannot redirect publication while the network request runs', { skip: process.platform === 'win32' }, async t => {
  const { root, manager, preview, seed } = await fixture(t)
  const a = manager(), local = entry('local', 'base'), remote = entry('nested/remote', 'next')
  await seed(a, [local])
  const external = join(root, 'external')
  await mkdir(external)
  await writeFile(join(external, 'remote'), 'safe')
  a.openSource = async () => {
    const nested = join(root, 'in-progress', a.active.job.id, 'snapshot', 'nested')
    await rename(nested, join(root, 'replaced'))
    await symlink(external, nested, 'dir')
    return response('next')
  }
  const result = await run(a, await preview(a, [remote, local]))
  assert.equal(result.status, 'error')
  assert.equal(result.path, undefined)
  assert.equal(await readFile(join(external, 'remote'), 'utf8'), 'safe')
})

test('recipe pins bind the exact requested shard, not a sibling or missing upstream digest', async t => {
  const { manager, preview, calls } = await fixture(t)
  const a = manager(), one = entry('part-1-of-2.gguf', 'one'), two = entry('part-2-of-2.gguf', 'two')
  const pin = { url: two.url, expectedRevision: second, expectedSha256: two.sha256 }
  assert.equal((await preview(a, [one, two], second, pin)).filesTotal, 2)
  await assert.rejects(preview(a, [one, two], first, pin), { code: 'MODEL_DOWNLOAD_REVISION' })
  await assert.rejects(preview(a, [one, two], second, { ...pin, expectedSha256: one.sha256 }), { code: 'MODEL_DOWNLOAD_CHECKSUM' })
  await assert.rejects(preview(a, [one, { ...two, sha256: undefined }], second, pin), { code: 'MODEL_DOWNLOAD_CHECKSUM' })
  await assert.rejects(preview(a, [one], second, pin), { code: 'MODEL_DOWNLOAD_CHECKSUM' })
  assert.deepEqual(calls, [])
})

test('a hard link planted while awaiting a transfer is never truncated or written', async t => {
  const { root, manager, preview } = await fixture(t)
  const outside = join(root, 'external')
  await writeFile(outside, 'safe')
  const a = manager({ openSource: async () => {
    await link(outside, join(root, 'in-progress', a.active.job.id, 'files', '0'))
    return response('next')
  } })
  const result = await run(a, await preview(a, [entry('model.gguf', 'next')]))
  assert.equal(result.status, 'error')
  assert.equal(await readFile(outside, 'utf8'), 'safe')
})

test('an ignored Range cannot restart a transfer beyond the reviewed file budget', async t => {
  const { manager, preview, seed, calls, root } = await fixture(t)
  const a = manager(), local = entry('local', 'base')
  await seed(a, [local])
  a.openSource = async (_, options) => {
    calls.push(options.headers.range)
    return options.headers.range ? response('network') : response('net', 206, { 'content-range': 'bytes 0-2/7' })
  }
  const result = await run(a, await preview(a, [entry('remote', 'network'), local]))
  assert.equal(result.error.code, 'MODEL_DOWNLOAD_RANGE')
  assert.equal(result.bytesToDownload, 7)
  assert.equal(result.bytesReused, 4)
  assert.deepEqual(calls, [undefined, 'bytes=3-'])
  assert.equal(await readFile(join(root, 'in-progress', result.id, 'files', '0'), 'utf8'), 'net')
})

test('successful persistence emits one payload-free completion after import and ignores notification errors', async t => {
  const { manager, preview, root } = await fixture(t)
  const notifications = []
  const a = manager({
    scan: async ({ roots }) => ({ entries: [{ path: join(roots[0], 'm.gguf'), available: true, kind: 'main', compatibleBackends: ['llamacpp'] }] }),
    onCompleted: (...args) => {
      const [saved] = JSON.parse(readFileSync(join(root, 'jobs.json'), 'utf8')).jobs
      notifications.push([args, saved.status, saved.importPaths.length])
      throw new Error('unavailable UI')
    },
  })
  const plan = await preview(a, [entry('m.gguf', 'model')])
  const result = await run(a, plan)
  assert.equal(result.status, 'completed')
  assert.equal(a.warning, undefined)
  assert.equal(a.start(plan.id).id, result.id)
  assert.deepEqual(notifications, [[[], 'completed', 1]])
})

test('failed final persistence never notifies the catalog', async t => {
  const { manager, preview, root } = await fixture(t)
  let notifications = 0
  const a = manager({
    scan: async () => {
      a.history = join(root, 'missing-directory', 'jobs.json')
      return { entries: [] }
    },
    onCompleted: () => { notifications++ },
  })
  const result = await run(a, await preview(a, [entry('m.gguf', 'model')]))
  assert.equal(result.status, 'completed')
  assert.ok(a.warning)
  assert.equal(notifications, 0)
})
