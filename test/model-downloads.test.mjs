import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { ModelDownloadManager } from '../lib/model-downloads.js'
import { ManagedStorage, resolveManagedDirectory } from '../lib/managed-storage.js'

const revision = 'a'.repeat(40)
const origin = 'https://huggingface.co/Org/model'
const fileUrl = `${origin}/resolve/${revision}/model.gguf`
const model = Buffer.from('synthetic-model-data')
const checksum = createHash('sha256').update(model).digest('hex')
const file = { path: 'model.gguf', url: fileUrl, size: model.length, sha256: checksum }
const response = (body, statusCode, headers) => Object.assign(Readable.from([body]), { statusCode, headers })

async function until(condition) {
  const end = Date.now() + 4000
  while (Date.now() < end) {
    const value = await condition()
    if (value) return value
    await delay(10)
  }
  assert.fail('The download did not reach the expected state')
}

async function setup(t, options = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'localinfer-download-test-')))
  const managers = []
  t.after(async () => {
    await Promise.allSettled(managers.map(manager => manager.close()))
    await rm(root, { recursive: true, force: true })
  })
  return {
    root,
    manager(config = {}) {
      const manager = new ModelDownloadManager({
        root,
        resolveSource: async () => ({ revision, files: [file] }),
        openSource: async () => response(model, 200, { 'content-length': String(model.length) }),
        scan: async ({ roots }) => ({ entries: [{ path: join(roots[0], file.path), available: true, kind: 'main', compatibleBackends: ['llamacpp'] }] }),
        ...options, ...config,
      })
      managers.push(manager)
      return manager
    },
  }
}

test('a pinned preview transfers only after start and exposes only a completed snapshot to import', async t => {
  const calls = []
  const { manager } = await setup(t, {
    resolveSource: async (source, options) => {
      calls.push(['preview', source.repo, options.network])
      return { revision, files: [file, { path: 'LICENSE', size: 0, url: `${origin}/resolve/${revision}/LICENSE`, gitBlobId: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391' }] }
    },
    openSource: async (url, options) => {
      calls.push(['transfer', url, options.network])
      return response(model, 200, { 'content-length': String(model.length) })
    },
  })
  const downloads = manager()
  const plan = await downloads.preview({ url: origin, network: 'ipv6' })
  assert.equal(plan.revision, revision)
  assert.deepEqual(plan.files, [{ path: 'model.gguf', size: model.length }, { path: 'LICENSE', size: 0 }])
  assert.deepEqual(calls, [['preview', 'Org/model', 'ipv6']])
  const start = downloads.start(plan.id)
  assert.equal(start.path, undefined)
  const job = await until(() => downloads.list().jobs.find(row => row.status === 'completed'))
  assert.deepEqual(calls[1], ['transfer', fileUrl, 'ipv6'])
  assert.deepEqual(await readFile(job.importPaths[0]), model)
  assert.equal((await stat(join(job.path, 'LICENSE'))).size, 0)
  assert.equal(job.filesDone, 2)
  assert.equal(job.bytesDone, model.length)
  assert.equal(downloads.start(plan.id).id, job.id, 'starting the same pinned files twice is idempotent')
})

test('pause and restart retain a partial file and resume the exact pinned range and network', async t => {
  const prefix = model.subarray(0, 7)
  const { root, manager } = await setup(t)
  const first = manager({ openSource: async () => {
    const stream = new PassThrough()
    stream.statusCode = 200
    stream.headers = { 'content-length': String(model.length) }
    stream.write(prefix)
    return stream
  } })
  const plan = await first.preview({ url: origin, network: 'ipv6' })
  const { id } = first.start(plan.id)
  await until(() => stat(join(root, 'in-progress', id, 'files', '0')).then(info => info.size === prefix.length, () => false))
  const paused = await first.pause(id)
  assert.equal(paused.status, 'paused')
  assert.equal(paused.bytesDone, prefix.length)
  await first.close()
  const restored = manager({ openSource: async (url, options) => {
    assert.equal(url, fileUrl)
    assert.equal(options.network, 'ipv6')
    assert.equal(options.headers.range, `bytes=${prefix.length}-`)
    const bytes = model.subarray(prefix.length)
    return response(bytes, 200, {
      'content-range': `bytes ${prefix.length}-${model.length - 1}/${model.length}`,
      'content-length': String(bytes.length),
    })
  } })
  assert.equal(restored.list().jobs[0].status, 'paused')
  restored.resume(id)
  const job = await until(() => restored.list().jobs.find(row => row.status === 'completed'))
  assert.equal(job.id, id)
  assert.deepEqual(await readFile(job.importPaths[0]), model)
})

test('managed downloads create the reviewed directory on start and retain it after settings change', async t => {
  const { root, manager } = await setup(t)
  const store = { value: { settings: {} } }
  const storage = new ManagedStorage(store)
  const legacy = join(root, 'legacy-downloads')
  const destination = join(root, 'my model storage')
  const later = join(root, 'next storage')
  const options = { root: legacy, stateDir: root, storage }
  const downloads = manager(options)
  assert.equal(downloads.list().root, null)
  await assert.rejects(downloads.preview({ url: origin }), { code: 'MANAGED_STORAGE_REQUIRED' })
  await assert.rejects(stat(legacy), { code: 'ENOENT' })

  store.value.settings.managedDirectory = resolveManagedDirectory(destination)
  const plan = await downloads.preview({ url: origin, network: 'ipv6' })
  assert.equal(plan.destination, join(destination, 'weights', 'snapshots'))
  await assert.rejects(stat(destination), { code: 'ENOENT' })
  store.value.settings.managedDirectory = later
  const started = downloads.start(plan.id)
  const complete = await until(() => downloads.list().jobs.find(row => row.status === 'completed'))
  assert.equal(complete.id, started.id)
  assert.equal(complete.storageRoot, join(destination, 'weights'))
  assert.deepEqual(await readFile(complete.importPaths[0]), model)
  await assert.rejects(stat(later), { code: 'ENOENT' })
  await assert.rejects(stat(legacy), { code: 'ENOENT' })
  await downloads.close()
  assert.equal(manager(options).list().jobs[0].path, complete.path)
})

test('unsafe manifest paths or corrupt payloads stay out of the published model list', async t => {
  const { manager } = await setup(t)
  const unsafe = manager({ resolveSource: async () => ({ revision, files: [{ ...file, path: 'nested/../model.gguf' }] }) })
  await assert.rejects(unsafe.preview({ url: origin }), { code: 'MODEL_DOWNLOAD_PATH' })
  const downloads = manager({ openSource: async () => response(Buffer.alloc(model.length), 200, {}) })
  const { id } = await downloads.preview({ url: origin, network: 'dual' })
  downloads.start(id)
  const job = await until(() => downloads.list().jobs.find(row => row.status === 'error'))
  assert.equal(job.error.code, 'MODEL_DOWNLOAD_CHECKSUM')
  assert.equal(job.path, undefined)
  assert.equal(job.bytesDone, 0)
})
