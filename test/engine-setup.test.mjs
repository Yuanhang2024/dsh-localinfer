import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, existsSync, writeFileSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { basename, delimiter, dirname, join, relative, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { EngineSetupManager } from '../lib/engine-setup.js'
import { ManagedStorage } from '../lib/managed-storage.js'
import { RuntimeManager } from '../lib/runtimes.js'
import { engineFetchTransport, SourceBuildManager, OFFLINE_EXEC_PYTHON } from '../lib/source-builds.js'

const GiB = 1024 ** 3
const runtimeHelp = `llama.cpp server
 --model PATH
 --host HOST
 --port PORT
 --ctx-size N
 --n-predict N
 --batch-size N
 --n-gpu-layers N
 --jinja
`
const runtimeScript = `#!${process.execPath}
if (process.argv[2] === '--version') console.log('version: llama.cpp fixture')
else if (process.argv[2] === '--help') console.log(${JSON.stringify(runtimeHelp)})
else process.exit(89)
`
const fixtureGpu = { vendor: 'nvidia', computeCapability: '12.1', driverVersion: '580.178.04' }
function host({ gpus = [], architecture = process.arch, toolkitVersion = null, ...rest } = {}) {
  return {
    os: { platform: 'linux', glibc: '2.39', distribution: 'Fixture Linux' }, cpu: { architecture, logicalCores: 4, availableCores: 4, features: [] },
    disk: { availableBytes: 120 * GiB }, memory: { physicalTotalBytes: 128 * GiB, availableBytes: 64 * GiB },
    buildBudget: { recommendedJobs: 1, maxJobs: 4, reserveMemoryBytes: 2 * GiB }, rocm: { gpuTargets: [] }, cuda: { toolkitVersion }, gpus, ...rest,
  }
}
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'localinfer-engine-setup-test-'))
  const bin = join(dir, 'bin'), packages = join(dir, 'packages'), calls = join(dir, 'download-calls.jsonl')
  mkdirSync(bin)
  const registry = new RuntimeManager({ store: { value: { runtimes: [], models: [] }, update () { throw new Error('Unexpected registry write') } } })
  return { dir, packages, bin, calls, registry, close () {
    const path = realpathSync(dir)
    assert.equal(dirname(path), realpathSync(tmpdir()))
    assert(basename(path).startsWith('localinfer-engine-setup-test-'))
    rmSync(path, { recursive: true, force: true })
  } }
}
function archive(f, root, files) {
  const source = join(f.dir, root)
  mkdirSync(source)
  for (const [name, content] of Object.entries(files)) writeFileSync(join(source, name), content, { mode: name === 'llama-server' ? 0o755 : 0o644 })
  const output = join(f.dir, `${root}.tar.gz`)
  const tar = spawnSync('tar', ['-czf', output, '-C', f.dir, root])
  assert.equal(tar.status, 0, tar.stderr.toString())
  return output
}
function mockCurl(f, tar, { slow = false } = {}) {
  writeFileSync(join(f.bin, 'curl'), `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(f.calls)}, JSON.stringify({ args, pid: process.pid }) + '\\n')
if (${slow}) setInterval(() => {}, 1000)
else fs.copyFileSync(${JSON.stringify(tar)}, args[args.indexOf('--output') + 1])
`, { mode: 0o755 })
}
function makePackage(tar, { sha = digest(tar), root = 'llama-fixture' } = {}) {
  return { id: 'llamacpp-fixture-cpu', backendId: 'llamacpp', name: 'llama.cpp', version: 'vfixture', accelerator: 'cpu', architecture: process.arch, platform: 'linux',
    executable: `${root}/llama-server`, libDirs: [root], assets: [{ filename: 'fixture.tar.gz', url: 'https://github.com/ggml-org/llama.cpp/releases/download/fixture/fixture.tar.gz', sha256: sha, root, limit: 1024 * 1024 }],
  }
}
function digest(file) { return createHash('sha256').update(readFileSync(file)).digest('hex') }
const envFor = f => ({ ...process.env, PATH: f.bin + delimiter + process.env.PATH })
const install = { backendId: 'llamacpp', method: 'install', source: 'official', accelerator: 'cpu' }
function manager(f, options = {}) { return new EngineSetupManager({ root: f.packages, runtimeManager: f.registry, hardware: host(), env: envFor(f), ...options }) }

const tools = process.platform === 'linux' && ['tar', 'python3'].every(exe => spawnSync(exe, ['--version']).status === 0)
const setupTest = (name, fn) => test(name, { skip: tools ? false : 'Requires Linux tar and Python 3' }, fn)

for (const [target, arch, suffix, sha256] of [
  ['darwin', 'arm64', 'macos-arm64.tar.gz', '3eca6041c3a4e1a42c56136c34b88c55f5dc52028b8947f3e688548de1d7b1c9'],
  ['darwin', 'x64', 'macos-x64.tar.gz', '3c8fd1a9910907f13bb47481499222bad2ad47d23772347cb1c16663ace83a0f'],
  ['win32', 'arm64', 'win-cpu-arm64.zip', '623c2062368a14660c16d837c6b9c71e36981f21ed0bb80e226ac631552f0782'],
  ['win32', 'x64', 'win-cpu-x64.zip', '1c61e1b217253870cd32b1f8b066c8d9873776b30a3f26720f33468361dd78f8'],
]) {
  test(`desktop official installer selects the b12977 CPU release for ${target}/${arch}`, async () => {
    const f = fixture()
    const windows = target === 'win32'
    const tool = join(f.bin, windows ? 'curl.exe' : 'curl')
    writeFileSync(tool, 'executable-discovery fixture', { mode: 0o755 })
    const setup = manager(f, {
      hardware: host({ architecture: arch, os: { platform: target, productVersion: windows ? null : '13.3' },
        tools: { python: null, python312: null } }),
      env: windows ? { Path: f.bin } : { PATH: f.bin },
    })
    try {
      const catalog = await setup.catalog()
      assert.equal(catalog.hardware.tools.curl, realpathSync.native(tool))
      const candidates = catalog.backends.find(row => row.id === 'llamacpp').options.filter(row => row.method === 'install' && row.source === 'official')
      assert.equal(candidates.length, 1)
      assert.equal(candidates[0].available, true)
      assert.match(candidates[0].label, windows ? /Windows/ : /macOS/)
      const plan = await setup.plan(install)
      assert.equal(plan.canStart, true, JSON.stringify(plan.blockers))
      const filename = `llama-b12977-bin-${suffix}`
      assert.equal(plan.assets.length, 1)
      assert.equal(plan.assets[0].filename, filename)
      assert.equal(plan.assets[0].sha256, sha256)
      assert.equal(plan.assets[0].url, `https://github.com/ggml-org/llama.cpp/releases/download/b12977/${filename}`)
    } finally { await setup.close(); f.close() }
  })
}

test('desktop official installer retains the macOS version requirement', async () => {
  const f = fixture()
  const setup = manager(f, {
    hardware: host({ architecture: 'arm64', os: { platform: 'darwin', productVersion: '13.2.1' },
      tools: { curl: process.execPath, python: null } }),
    env: { PATH: f.bin },
  })
  try {
    const plan = await setup.plan(install)
    assert.equal(plan.canStart, false)
    assert.deepEqual(plan.blockers, ['Requires macOS 13.3 or newer. Detected 13.2.1.'])
  } finally { await setup.close(); f.close() }
})

setupTest('pinned install validates an isolated executable and publishes a separate registration payload', async () => {
  const f = fixture(), tar = archive(f, 'llama-fixture', { 'llama-server': runtimeScript })
  mockCurl(f, tar)
  const setup = manager(f, { packageCatalog: [makePackage(tar)] })
  try {
    const plan = await setup.plan(install)
    assert.equal(plan.canStart, true, JSON.stringify(plan.blockers))
    assert.equal(existsSync(plan.packageRoot), false)
    plan.assets[0].sha256 = '0'.repeat(64)
    const job = setup.start({ planId: plan.id, register: true })
    assert.equal(job.status, 'queued')
    assert.deepEqual(job.registration, { status: 'pending' })
    assert.throws(() => setup.start(plan.id), { code: 'UNKNOWN_ENGINE_SETUP_PLAN' })
    const result = await setup.wait(job.id)
    assert.equal(result.status, 'succeeded', JSON.stringify(result.error))
    assert.equal(result.runtimeImport.path, join(plan.packageRoot, 'llama-fixture/llama-server'))
    assert(result.entries.some(entry => entry.text.includes('SHA-256 verified')))
    const marker = JSON.parse(readFileSync(join(plan.packageRoot, '.localinfer-runtime.json')))
    assert.equal(marker.id, result.runtimeImport.id)
    assert.equal(marker.executableRelativePath, 'llama-fixture/llama-server')
    assert.deepEqual(marker.archives, [{ name: 'fixture.tar.gz', sha256: digest(tar) }])
    assert.deepEqual(f.registry.list(), [])
    await setup.close()
    const restored = manager(f, { packageCatalog: [] })
    assert.equal(restored.get(job.id).runtimeImport.path, result.runtimeImport.path)
    assert.deepEqual(restored.get(job.id).registration, { status: 'pending' })
    assert(restored.pendingActivities('llamacpp').some(activity => activity.id === job.id))
    restored.recordRegistration(job.id, { status: 'ready', runtimeId: result.runtimeImport.id })
    await restored.close()
    const completed = manager(f, { packageCatalog: [] })
    assert.deepEqual(completed.get(job.id).registration, { status: 'ready', runtimeId: result.runtimeImport.id })
    assert.equal(completed.get(job.id).registeredRuntimeId, result.runtimeImport.id)
    assert.deepEqual(completed.pendingActivities('llamacpp'), [])
    await completed.close()
  } finally { await setup.close(); f.close() }
})

setupTest('managed installs and archive reuse stay pinned to the reviewed runtime directory', async () => {
  const f = fixture(), tar = archive(f, 'llama-fixture', { 'llama-server': runtimeScript })
  mockCurl(f, tar)
  const selected = join(realpathSync(f.dir), 'selected'), later = join(realpathSync(f.dir), 'later')
  const settings = { managedDirectory: '' }, storage = new ManagedStorage({ value: { settings } })
  const pkg = makePackage(tar)
  const setup = manager(f, { storage, stateDir: f.dir, packageCatalog: [pkg] })
  try {
    await setup.catalog()
    await assert.rejects(setup.plan(install), { code: 'MANAGED_STORAGE_REQUIRED', status: 409 })
    settings.managedDirectory = selected
    const plan = await setup.plan({ ...install, root: later })
    assert.equal(plan.canStart, true, JSON.stringify(plan.blockers))
    assert.equal(dirname(plan.packageRoot), join(selected, 'runtimes'))
    assert(!existsSync(selected))
    assert(!existsSync(f.packages))

    settings.managedDirectory = later
    const job = await setup.wait(setup.start(plan.id).id)
    assert.equal(job.status, 'succeeded', JSON.stringify(job.error))
    assert.equal(job.runtimeImport.path, join(plan.packageRoot, pkg.executable))
    assert(!existsSync(later))
    assert(!existsSync(f.packages))
    assert.equal(JSON.parse(readFileSync(join(f.dir, 'engine-setup.json'), 'utf8')).jobs[0].id, job.id)

    settings.managedDirectory = selected
    const retry = await setup.plan({ ...install, source: 'archive' })
    assert.equal(retry.canStart, true, JSON.stringify(retry.blockers))
    assert.equal(retry.assets[0].reuse, true)
  } finally { await setup.close(); f.close() }
})

setupTest('a truncated setup history is preserved and a new offline install can complete', async () => {
  const f = fixture()
  const engine = archive(f, 'llama-fixture', { 'llama-server': runtimeScript })
  const pkg = makePackage(engine)
  copyFileSync(engine, join(f.dir, pkg.assets[0].filename))
  mkdirSync(f.packages)
  const path = join(f.packages, 'engine-setup.json')
  const original = Buffer.from('{"version":1,"jobs":[{"id":')
  writeFileSync(path, original, { flag: 'wx' })
  const setup = manager(f, { packageCatalog: [pkg], hardware: host({ tools: { curl: null } }) })
  try {
    assert.deepEqual(setup.list(), [])
    const backups = readdirSync(f.packages).filter(name => name.startsWith('engine-setup.json.invalid-'))
    assert.equal(backups.length, 1)
    const backup = join(f.packages, backups[0])
    assert(setup.historyWarning.includes(backup))
    assert.deepEqual(readFileSync(backup), original)
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { version: 1, jobs: [] })
    const input = { ...install, source: 'archive', archiveDir: f.dir }
    const plan = await setup.plan(input)
    assert.equal(plan.canStart, true, JSON.stringify(plan.blockers))
    const blockedPath = join(f.packages, 'history directory fixture')
    mkdirSync(blockedPath)
    setup.statePath = blockedPath
    try { assert.throws(() => setup.start(plan.id), { code: 'ENGINE_SETUP_HISTORY_WRITE_FAILED', status: 503 }) }
    finally { setup.statePath = path }
    assert.deepEqual(readdirSync(blockedPath), [])
    assert(!readdirSync(f.packages).some(name => name.startsWith(basename(blockedPath) + '.')))
    assert.deepEqual(setup.list(), [])
    assert.deepEqual(setup.pendingActivities('llamacpp'), [])
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).jobs, [])
    const following = await setup.plan(input)
    const accepted = await setup.wait(setup.start(following.id).id)
    assert.equal(accepted.status, 'succeeded', JSON.stringify(accepted.error))
    assert(!existsSync(plan.packageRoot))
    const job = await setup.wait(setup.start(plan.id).id)
    assert.equal(job.status, 'succeeded', JSON.stringify(job.error))
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).jobs.map(row => row.id), [accepted.id, job.id])
    assert.deepEqual(readFileSync(backup), original)
  } finally { await setup.close(); f.close() }
})

setupTest('a failed completion save withholds registration and releases the installer queue', async () => {
  const f = fixture()
  const tar = archive(f, 'llama-fixture', { 'llama-server': runtimeScript })
  const pkg = makePackage(tar)
  copyFileSync(tar, join(f.dir, pkg.assets[0].filename))
  const setup = manager(f, { packageCatalog: [pkg], hardware: host({ tools: { curl: null } }) })
  const statePath = setup.statePath
  const blockedPath = join(setup.root, 'blocked completion history')
  mkdirSync(blockedPath)
  try {
    const input = { ...install, source: 'archive', archiveDir: f.dir }
    const [first, second] = await Promise.all([setup.plan(input), setup.plan(input)])
    const verify = setup._verifyRuntime.bind(setup)
    setup._verifyRuntime = async (job, spec, signal) => {
      await verify(job, spec, signal)
      if (job.id === first.id) setup.statePath = blockedPath
    }
    const terminalStatuses = []
    setup.on('change', job => {
      if (job.id === first.id && job.finishedAt) {
        terminalStatuses.push(job.status)
        setup.statePath = statePath
      }
    })
    setup.start({ planId: first.id, register: true })
    assert.equal(setup.start(second.id).status, 'queued')
    const [failed, completed] = await Promise.all([setup.wait(first.id), setup.wait(second.id)])
    assert.deepEqual(terminalStatuses, ['failed'])
    assert.equal(failed.error.code, 'ENGINE_SETUP_HISTORY_WRITE_FAILED')
    assert.equal(failed.runtimeImport, null)
    assert.equal(failed.registeredRuntimeId, null)
    assert.equal(failed.registration, undefined)
    assert(existsSync(join(first.packageRoot, '.localinfer-runtime.json')))
    assert.equal(completed.status, 'succeeded', JSON.stringify(completed.error))
    assert.deepEqual(setup.pendingActivities('llamacpp'), [])
    const { jobs } = JSON.parse(readFileSync(statePath, 'utf8'))
    assert.deepEqual(jobs.map(job => [job.id, job.status]), [[first.id, 'failed'], [second.id, 'succeeded']])
  } finally {
    setup.statePath = statePath
    await setup.close()
    f.close()
  }
})

setupTest('local archive installation requires every pinned file and stages them without curl', async () => {
  const f = fixture()
  const engine = archive(f, 'llama-fixture', { 'llama-server': runtimeScript })
  const extras = archive(f, 'library-fixture', { 'libfixture.txt': 'engine libraries' })
  const pkg = makePackage(engine)
  const second = { ...pkg.assets[0], filename: 'library-fixture.tar.gz', sha256: digest(extras), root: 'library-fixture' }
  pkg.assets.push(second)
  pkg.libDirs.push(second.root)
  const directory = join(f.dir, 'release archives')
  mkdirSync(directory)
  copyFileSync(engine, join(directory, pkg.assets[0].filename))
  const setup = manager(f, { packageCatalog: [pkg], hardware: host({ tools: { curl: null, python: null, python312: null } }) })
  setup._run = async () => assert.fail('Local prebuilt extraction must not launch an external command.')
  const input = { ...install, source: 'archive', archiveDir: directory }
  try {
    const options = (await setup.catalog()).backends.find(row => row.id === 'llamacpp').options
    assert.equal(options.find(row => row.source === 'official' && row.method === 'install').available, false)
    const local = options.find(row => row.source === 'archive')
    assert.deepEqual(local.archiveNames, pkg.assets.map(asset => asset.filename))
    assert(local.available)
    const missing = await setup.plan(input)
    assert.equal(missing.canStart, false)
    assert(missing.blockers.some(reason => reason.includes(second.filename)))
    assert.throws(() => setup.start(missing.id), { code: 'ENGINE_SETUP_BLOCKED' })
    copyFileSync(extras, join(directory, second.filename))
    const plan = await setup.plan(input)
    assert.equal(plan.canStart, true, JSON.stringify(plan.blockers))
    assert.equal(existsSync(plan.packageRoot), false)
    const job = await setup.wait(setup.start(plan.id).id)
    assert.equal(job.status, 'succeeded', JSON.stringify(job.error))
    assert.equal(job.runtimeImport.path, join(plan.packageRoot, pkg.executable))
    const receipt = JSON.parse(readFileSync(join(plan.packageRoot, 'archive-receipt.json'), 'utf8'))
    assert.deepEqual(receipt.map(asset => [asset.name, asset.sha256, asset.transport]),
      pkg.assets.map(asset => [asset.filename, asset.sha256, 'local-archive']))
    for (const asset of pkg.assets) assert.equal(digest(join(directory, asset.filename)), asset.sha256)
    assert(!job.entries.some(entry => entry.text.startsWith('Downloading ')))
  } finally { await setup.close(); f.close() }
})

setupTest('verified archives from a failed install can be reused offline after restart', async () => {
  const f = fixture()
  const engine = archive(f, 'llama-fixture', { 'llama-server': runtimeScript })
  const pkg = makePackage(engine)
  const hardware = host({ tools: { curl: null } })
  const original = join(f.dir, pkg.assets[0].filename)
  copyFileSync(engine, original)
  let setup = manager(f, { packageCatalog: [pkg], hardware })
  try {
    setup._verifyRuntime = async () => { throw new Error('Temporary runtime validation failure') }
    const first = await setup.plan({ ...install, source: 'archive', archiveDir: f.dir })
    const failed = await setup.wait(setup.start(first.id).id)
    assert.equal(failed.status, 'failed')
    assert.match(failed.error?.message ?? '', /Temporary runtime validation failure/)
    await setup.close()

    const settings = { managedDirectory: join(realpathSync(f.dir), 'managed') }
    const storage = new ManagedStorage({ value: { settings } })
    setup = manager(f, { storage, stateDir: f.dir, packageCatalog: [pkg], hardware })
    assert.equal(setup.get(failed.id).status, 'failed')
    setup._run = async () => assert.fail('An offline retry tried to launch a download or external extractor')
    const option = (await setup.catalog()).backends.find(row => row.id === 'llamacpp').options
      .find(row => row.source === 'official' && row.id === pkg.id)
    assert.equal(option.available, true)
    const retry = await setup.plan(install)
    assert.equal(retry.canStart, true, JSON.stringify(retry.blockers))
    assert.equal(retry.assets[0].reuse, true)
    const actual = await setup.wait(setup.start(retry.id).id)
    assert.equal(actual.status, 'succeeded', JSON.stringify(actual.error))
    const receipt = JSON.parse(readFileSync(join(retry.packageRoot, 'archive-receipt.json')))
    assert.deepEqual(receipt.map(({ transport, sha256 }) => [transport, sha256]), [['verified-archive-reuse', digest(engine)]])
    assert(actual.entries.some(entry => entry.text.startsWith('Reusing previously verified archive')))

    const reviewed = await setup.plan(install)
    assert.equal(reviewed.canStart, true)
    for (const path of [first.packageRoot, retry.packageRoot]) {
      writeFileSync(join(path, 'archives', pkg.assets[0].filename), 'modified archive')
    }
    const changed = await setup.wait(setup.start(reviewed.id).id)
    assert.equal(changed.error?.code, 'ENGINE_ARCHIVE_CHANGED')
    assert.equal(existsSync(join(reviewed.packageRoot, pkg.executable)), false)
    const fresh = await setup.plan(install)
    assert.equal(fresh.canStart, false)
    assert(fresh.blockers.some(reason => reason.includes('curl')))
  } finally { await setup.close(); f.close() }
})

setupTest('local archive retries fill missing files from verified copies', async () => {
  const f = fixture()
  const engine = archive(f, 'llama-fixture', { 'llama-server': runtimeScript })
  const libraries = archive(f, 'library-fixture', { 'libfixture.txt': 'engine libraries' })
  const pkg = makePackage(engine)
  const library = { ...pkg.assets[0], filename: 'library-fixture.tar.gz', sha256: digest(libraries), root: 'library-fixture' }
  pkg.assets.push(library)
  pkg.libDirs.push(library.root)
  copyFileSync(engine, join(f.dir, pkg.assets[0].filename))
  const hardware = host({ tools: { curl: null } })
  let setup = manager(f, { packageCatalog: [pkg], hardware })
  const local = archiveDir => ({ ...install, source: 'archive', archiveDir })
  try {
    setup._verifyRuntime = async () => { throw new Error('Temporary runtime validation failure') }
    const first = await setup.plan(local(f.dir))
    const failed = await setup.wait(setup.start(first.id).id)
    assert.equal(failed.status, 'failed')
    assert.equal(failed.verifiedArchives.length, 2)
    await setup.close()

    setup = manager(f, { packageCatalog: [pkg], hardware })
    setup._run = async () => assert.fail('An offline retry must stage local files without launching curl or tar.')
    const mixedDir = join(f.dir, 'remaining release archives')
    mkdirSync(mixedDir)
    copyFileSync(libraries, join(mixedDir, library.filename))
    const mixed = await setup.plan(local(mixedDir))
    assert.equal(mixed.canStart, true, JSON.stringify(mixed.blockers))
    assert.deepEqual(mixed.assets.map(asset => asset.reuse === true), [true, false])
    assert.equal((await setup.wait(setup.start(mixed.id).id)).status, 'succeeded')
    const receipt = JSON.parse(readFileSync(join(mixed.packageRoot, 'archive-receipt.json'), 'utf8'))
    assert.deepEqual(receipt.map(asset => asset.transport), ['verified-archive-reuse', 'local-archive'])

    const missingDirectory = await setup.plan(local(join(f.dir, 'moved original directory')))
    assert.equal(missingDirectory.canStart, true, JSON.stringify(missingDirectory.blockers))
    assert(missingDirectory.assets.every(asset => asset.reuse))

    const archiveOption = async () => (await setup.catalog()).backends.find(row => row.id === 'llamacpp').options
      .find(option => option.source === 'archive' && option.id === pkg.id)
    assert.deepEqual((await archiveOption()).cachedArchiveNames, pkg.assets.map(asset => asset.filename))
    const cacheOnly = await setup.plan(local(undefined))
    assert.equal(cacheOnly.canStart, true, JSON.stringify(cacheOnly.blockers))
    assert(cacheOnly.assets.every(asset => asset.reuse))
    assert.equal((await setup.wait(setup.start(cacheOnly.id).id)).status, 'succeeded')

    writeFileSync(join(mixedDir, library.filename), 'different local archive')
    const invalid = await setup.plan(local(mixedDir))
    assert.equal(invalid.assets[1].reuse, undefined)
    const rejected = await setup.wait(setup.start(invalid.id).id)
    assert.equal(rejected.error?.code, 'ENGINE_ARCHIVE_DIGEST_MISMATCH')
    assert.equal(rejected.runtimeImport, null)

    const reviewed = await setup.plan(local(''))
    assert.equal(reviewed.canStart, true)
    for (const { packageRoot } of [first, mixed, cacheOnly]) {
      writeFileSync(join(packageRoot, 'archives', library.filename), 'changed verified archive')
    }
    const stale = await setup.wait(setup.start(reviewed.id).id)
    assert.equal(stale.error?.code, 'ENGINE_ARCHIVE_CHANGED')
    assert.equal(stale.runtimeImport, null)
    assert.deepEqual((await archiveOption()).cachedArchiveNames, [pkg.assets[0].filename])
    const partial = await setup.plan(local(undefined))
    assert.equal(partial.canStart, false)
    assert(partial.blockers.some(reason => reason.includes(library.filename)))
  } finally { await setup.close(); f.close() }
})

setupTest('local archives are checked for changes and pinned digests before extraction', async () => {
  const f = fixture()
  const engine = archive(f, 'llama-fixture', { 'llama-server': runtimeScript })
  const pkg = makePackage(engine)
  const path = join(f.dir, pkg.assets[0].filename)
  copyFileSync(engine, path)
  const setup = manager(f, { packageCatalog: [pkg], hardware: host({ tools: { curl: null } }) })
  try {
    await assert.rejects(setup.plan({ ...install, method: 'compile', source: 'archive', archiveDir: f.dir }), { code: 'INVALID_ENGINE_SETUP_METHOD' })
    const input = { ...install, source: 'archive', archiveDir: f.dir }
    const first = await setup.plan(input)
    assert(first.canStart)
    writeFileSync(path, 'archive changed after review')
    const changed = await setup.wait(setup.start(first.id).id)
    assert.equal(changed.error?.code, 'ENGINE_ARCHIVE_CHANGED')
    assert.equal(changed.runtimeImport, null)
    const second = await setup.plan(input)
    assert(second.canStart)
    const invalid = await setup.wait(setup.start(second.id).id)
    assert.equal(invalid.error?.code, 'ENGINE_ARCHIVE_DIGEST_MISMATCH')
    assert.equal(invalid.runtimeImport, null)
    assert(!existsSync(join(second.packageRoot, pkg.executable)))
  } finally { await setup.close(); f.close() }
})

setupTest('artifact digest and archive containment failures prevent runtime registration payloads', async () => {
  const f = fixture(), tar = archive(f, 'llama-fixture', { 'llama-server': runtimeScript })
  mockCurl(f, tar)
  const badPath = join(f.dir, 'bad.tar.gz')
  const generated = spawnSync('python3', ['-c', 'import io,sys,tarfile\nwith tarfile.open(sys.argv[1],"w:gz") as t:\n p=tarfile.TarInfo("llama-fixture/../../outside");p.size=1;t.addfile(p,io.BytesIO(b"x"))', badPath])
  assert.equal(generated.status, 0)
  const setup = manager(f, { packageCatalog: [makePackage(tar, { sha: '0'.repeat(64) })] })
  try {
    const plan = await setup.plan(install)
    const bad = await setup.wait(setup.start(plan.id).id)
    assert.equal(bad.error.code, 'ENGINE_ARCHIVE_DIGEST_MISMATCH')
    assert.equal(bad.runtimeImport, null)
    assert.equal(existsSync(join(plan.packageRoot, 'llama-fixture')), false)
    await setup.close()
    mockCurl(f, badPath)
    const another = manager(f, { packageCatalog: [makePackage(badPath)] })
    const checked = await another.plan(install)
    const escaped = await another.wait(another.start(checked.id).id)
    assert.equal(escaped.status, 'failed')
    assert.equal(escaped.error.code, 'ENGINE_TAR_INVALID')
    assert.equal(existsSync(join(checked.packageRoot, '.localinfer-runtime.json')), false)
    assert.equal(existsSync(join(f.packages, 'outside')), false)
    await another.close()
  } finally { await setup.close(); f.close() }
})

setupTest('mirror pinning keeps the same artifact digest and rejects private DNS answers', async () => {
  const f = fixture(), tar = archive(f, 'llama-fixture', { 'llama-server': runtimeScript })
  mockCurl(f, tar)
  const lookupHost = async () => [{ address: '8.8.4.4', family: 4 }]
  const setup = manager(f, { packageCatalog: [makePackage(tar)], lookupHost })
  try {
    for (const mirrorPrefix of ['http://download.example.com', 'https://127.0.0.1', 'https://download.example.com:443', 'https://user@download.example.com', 'https://download.example.com/?auth=x']) {
      await assert.rejects(setup.plan({ ...install, source: 'mirror', mirrorPrefix }), { code: 'INVALID_MIRROR_PREFIX' })
    }
    const choice = await setup.plan({ ...install, source: 'mirror', mirrorPrefix: 'https://mirror.example.com/proxy' })
    const result = await setup.wait(setup.start(choice.id).id)
    assert.equal(result.status, 'succeeded', JSON.stringify(result.error))
    const { args } = JSON.parse(readFileSync(f.calls, 'utf8').trim())
    assert.equal(args[args.indexOf('--resolve') + 1], 'mirror.example.com:443:8.8.4.4')
    assert(!args.includes('--location'))
    assert.match(args.at(-1), /^https:\/\/mirror\.example\.com\/proxy\/https:\/\/github\.com/)
    await assert.rejects(engineFetchTransport(choice.assets[0].url, { mirrorPrefix: 'https://mirror.example.com/', lookupHost: async () => [{ address: '8.8.4.4', family: 4 }, { address: '10.1.2.3', family: 4 }] }), { code: 'MIRROR_ADDRESS_BLOCKED' })
  } finally { await setup.close(); f.close() }
})

setupTest('cancel terminates the owned downloader and leaves other queued selections individually cancellable', async () => {
  const f = fixture(), tar = archive(f, 'llama-fixture', { 'llama-server': runtimeScript })
  mockCurl(f, tar, { slow: true })
  const setup = manager(f, { packageCatalog: [makePackage(tar)] })
  try {
    const [first, second] = await Promise.all([setup.plan(install), setup.plan(install)])
    setup.start(first.id)
    setup.start(second.id)
    assert.equal(setup.cancel(second.id).status, 'cancelled')
    for (let i = 0; i < 100 && !existsSync(f.calls); i++) await delay(20)
    const { pid } = JSON.parse(readFileSync(f.calls, 'utf8').trim())
    assert.deepEqual(setup.pendingActivities('llamacpp'), [{ id: first.id, type: 'engine-setup', status: 'running' }])
    assert.equal(setup.cancel(first.id).status, 'running')
    const finished = await setup.wait(first.id)
    assert.equal(finished.status, 'cancelled')
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    assert.deepEqual(setup.pendingActivities('llamacpp'), [])
    assert.equal(finished.runtimeImport, null)
  } finally { await setup.close(); f.close() }
})

setupTest('the local catalog accepts only matching managed roots and can reuse a validated package', async () => {
  const f = fixture(), stage = join(f.dir, 'verified'), selected = join(stage, 'llama-tested'), manifest = join(stage, 'runtime-imports.json')
  mkdirSync(selected, { recursive: true })
  writeFileSync(join(selected, 'llama-server'), runtimeScript, { mode: 0o755 })
  const id = 'llamacpp-local-candidate', path = join(selected, 'llama-server')
  writeFileSync(join(selected, '.localinfer-runtime.json'), JSON.stringify({ schemaVersion: 1, type: 'localinfer-runtime-package', backendId: 'llamacpp', id, version: 'fixture', executableRelativePath: 'llama-server' }))
  const row = { packageRoot: selected, request: { action: 'import', id, name: 'Staged runtime', backendId: 'llamacpp', path, env: {}, libDirs: [selected] }, result: { binary: { platform: 'linux', architecture: process.arch }, capabilities: { cuda: false } } }
  writeFileSync(manifest, JSON.stringify([row, { ...row, request: { ...row.request, id: 'outside', path: process.execPath } }]))
  const storage = new ManagedStorage({ value: { settings: {} } })
  const setup = manager(f, { storage, stateDir: f.dir, packageCatalog: [], localManifestPath: manifest })
  try {
    const row = (await setup.catalog()).backends.find(item => item.id === 'llamacpp')
    assert.deepEqual(row.options.filter(option => option.source === 'local' && option.method === 'install').map(option => option.id), [id])
    const plan = await setup.plan({ ...install, source: 'local', candidateId: id })
    const result = await setup.wait(setup.start(plan.id).id)
    assert.equal(result.status, 'succeeded', JSON.stringify(result.error))
    assert.equal(result.runtimeImport.path, path)
    assert.equal(existsSync(f.calls), false)
  } finally { await setup.close(); f.close() }
})

setupTest('catalog reports version, architecture and unsupported backend prerequisites separately', async () => {
  const f = fixture()
  const setup = manager(f, { hardware: host({ architecture: 'arm64', gpus: [fixtureGpu], toolkitVersion: '13.0', os: { platform: 'linux', glibc: '2.35', distribution: 'Ubuntu 22.04' } }) })
  try {
    const catalog = await setup.catalog()
    const upstream = catalog.backends.find(item => item.id === 'llamacpp').options
    assert(upstream.some(option => option.method === 'install' && option.blockers.some(reason => /glibc 2.38/.test(reason))))
    assert(upstream.some(option => option.source === 'official' && option.method === 'compile' && option.pin?.version === 'v1.1.1'))
    const noGpuArtifact = await setup.plan({ backendId: 'ninfer', method: 'compile', source: 'official', accelerator: 'cuda' })
    assert(noGpuArtifact.blockers.some(reason => /GB10 121a/.test(reason)))
    const tensorfold = await setup.plan({ backendId: 'tensorfold', method: 'install', source: 'official' })
    assert.equal(tensorfold.canStart, false)
    assert(tensorfold.blockers.some(reason => /No verified package matches this backend and host/.test(reason)))
    const unsafePin = await setup.plan({ backendId: 'llamacpp', method: 'install', source: 'official', candidateId: 'arbitrary-location' })
    assert.equal(unsafePin.canStart, false)
  } finally { await setup.close(); f.close() }
})

const compiler = tools && ['cmake', 'ninja', 'c++'].every(exe => spawnSync(exe, ['--version']).status === 0) && spawnSync('python3', ['-c', OFFLINE_EXEC_PYTHON, 'python3', '-c', 'pass']).status === 0

test('a reviewed source installation fetches, builds offline and validates the resulting executable', { skip: !compiler }, async () => {
  const f = fixture()
  const source = archive(f, 'llama-source-fixture', {
    'CMakeLists.txt': 'cmake_minimum_required(VERSION 3.16)\nproject(llama_fixture LANGUAGES CXX)\nset(CMAKE_RUNTIME_OUTPUT_DIRECTORY ${CMAKE_BINARY_DIR}/bin)\nadd_executable(llama-server main.cpp)\n',
    'main.cpp': `#include <iostream>\n#include <string>\nint main(int argc, char** argv) { if(argc!=2)return 1; if(std::string(argv[1])=="--version")std::cout<<"llama.cpp fixture-build\\n"; else std::cout<<R"(${runtimeHelp})"; }`,
  })
  mockCurl(f, source)
  const selected = join(realpathSync(f.dir), 'selected'), runtimeRoot = join(selected, 'runtimes')
  const settings = { managedDirectory: selected }, storage = new ManagedStorage({ value: { settings } })
  const options = { storage, stateDir: f.dir, hardware: host({ disk: { availableBytes: 0 } }) }
  const builds = new SourceBuildManager({ ...options, root: join(f.dir, 'builds'), env: envFor(f) })
  const setup = manager(f, { ...options, sourceBuilds: builds, packageCatalog: [] })
  try {
    const input = { backendId: 'llamacpp', method: 'compile', source: 'official', accelerator: 'cpu', gitCommit: 'a'.repeat(40), sha256: digest(source), jobs: 1 }
    const statePath = setup.statePath
    const blockedPath = join(f.dir, 'blocked fetch receipt')
    mkdirSync(blockedPath)
    const failLinkSave = job => {
      if (job.type === 'fetch' && job.status === 'running') setup.statePath = blockedPath
    }
    builds.on('job', failLinkSave)
    try {
      const plan = await setup.plan(input)
      assert.equal(plan.canStart, true, JSON.stringify(plan.blockers))
      assert(!existsSync(selected))
      const failed = await setup.wait(setup.start(plan.id).id)
      assert.equal(failed.status, 'failed')
      assert.equal(failed.error.code, 'ENGINE_SETUP_HISTORY_WRITE_FAILED')
      assert.equal(builds.get(failed.sourceFetchJobId).status, 'cancelled')
    } finally {
      builds.off('job', failLinkSave)
      setup.statePath = statePath
    }
    const plan = await setup.plan(input)
    settings.managedDirectory = join(realpathSync(f.dir), 'later')
    const result = await setup.wait(setup.start(plan.id).id)
    assert.equal(result.status, 'succeeded', JSON.stringify(result.error))
    const fetched = builds.get(result.sourceFetchJobId), built = builds.get(result.sourceBuildJobId)
    assert.equal(fetched.sourceManifest.sha256, digest(source))
    assert.equal(fetched.isolationPrefix, join(runtimeRoot, 'sources', fetched.id))
    assert.equal(built.isolationPrefix, join(runtimeRoot, 'builds', built.id))
    assert.equal(built.plan.network.mode, 'offline')
    assert(!existsSync(settings.managedDirectory))
    assert(!existsSync(setup.root))
    assert(!existsSync(builds.root))
    assert(result.entries.some(entry => entry.step === 'configure'))
    assert(!relative(result.packageRoot, result.runtimeImport.path).startsWith('..'))
  } finally { await setup.close(); await builds.close(); f.close() }
})

test('Basalt source layout preserves the supplied checkout when upstream writes into source/bin', { skip: !compiler }, async () => {
  const f = fixture(), source = join(f.dir, 'basalt-source')
  mkdirSync(join(source, 'bin'), { recursive: true })
  mkdirSync(join(source, 'cmake'))
  mkdirSync(join(source, 'serve'))
  const original = join(source, 'bin', 'basalt')
  writeFileSync(original, 'existing executable stays in the selected checkout')
  writeFileSync(join(source, 'cmake', 'target_arch.cmake'), '')
  writeFileSync(join(source, 'serve', 'server.py'), '')
  writeFileSync(join(source, 'requirements.txt'), '')
  writeFileSync(join(source, 'CMakeLists.txt'), 'cmake_minimum_required(VERSION 3.16)\nproject(basalt LANGUAGES CXX)\nset(CMAKE_RUNTIME_OUTPUT_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}/bin")\nadd_executable(basalt main.cpp)\n')
  writeFileSync(join(source, 'main.cpp'), 'int main(){return 0;}\n')
  writeFileSync(join(f.bin, 'nvcc'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const builds = new SourceBuildManager({ root: join(f.dir, 'builds'), hardware: host({ gpus: [fixtureGpu], toolkitVersion: '13.0' }), env: envFor(f) })
  try {
    const plan = await builds.plan({ backendId: 'basalt', sourcePath: source, accelerator: 'cuda', jobs: 1 })
    assert.equal(plan.canStart, true, JSON.stringify(plan.blockers))
    assert(plan.steps[0].args.includes('-DCMAKE_CUDA_ARCHITECTURES=121'))
    assert.equal(plan.steps[0].cwd, join(plan.isolationPrefix, 'source'))
    const job = await builds.wait((await builds.start({ planId: plan.id })).id)
    assert.equal(job.status, 'succeeded', JSON.stringify(job.error))
    assert.equal(job.runtimeImport.path, join(plan.isolationPrefix, 'source/bin/basalt'))
    assert.equal(readFileSync(original, 'utf8'), 'existing executable stays in the selected checkout')
  } finally { await builds.close(); f.close() }
})
