import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { statSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { crc32, deflateRawSync } from 'node:zlib'
import { extractEngineZip } from '../lib/engine-zip.js'
import { EngineSetupManager } from '../lib/engine-setup.js'

function zip(members, { comment = '', disk = 0 } = {}) {
  const locals = []
  const entries = []
  let offset = 0
  for (const member of members) {
    const name = Buffer.from(member.name)
    const localName = Buffer.from(member.localName ?? member.name)
    const data = Buffer.from(member.data ?? 'engine fixture')
    const method = member.method ?? 0
    const compressed = member.compressed ?? (method === 8 ? deflateRawSync(data) : data)
    const checksum = member.crc ?? crc32(data)
    const extra = member.extra ?? Buffer.alloc(0)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(member.flags ?? 0, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(checksum, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(member.expandedBytes ?? data.length, 22)
    local.writeUInt16LE(localName.length, 26)
    locals.push(local, localName, compressed)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(member.flags ?? 0, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(checksum, 16)
    central.writeUInt32LE(compressed.length, 20)
    central.writeUInt32LE(member.expandedBytes ?? data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(extra.length, 30)
    central.writeUInt32LE(member.attributes ?? 0x20, 38)
    central.writeUInt32LE(member.localOffset ?? offset, 42)
    entries.push(central, name, extra)
    offset += local.length + localName.length + compressed.length
  }
  const end = Buffer.alloc(22)
  const archiveComment = Buffer.from(comment)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(disk, 4)
  end.writeUInt16LE(members.length, 8)
  end.writeUInt16LE(members.length, 10)
  end.writeUInt32LE(entries.reduce((sum, part) => sum + part.length, 0), 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(archiveComment.length, 20)
  return Buffer.concat([...locals, ...entries, end, archiveComment])
}

async function fixture(t) {
  const parent = await realpath(tmpdir())
  const directory = await mkdtemp(join(parent, 'localinfer-zip-test-'))
  t.after(async () => {
    const target = await realpath(directory)
    assert.equal(dirname(target), parent)
    assert(basename(target).startsWith('localinfer-zip-test-'))
    await rm(target, { recursive: true })
  })
  const packageRoot = join(directory, 'package')
  await mkdir(packageRoot)
  const archive = join(directory, 'engine.zip')
  return {
    archive,
    packageRoot,
    async extract(data, { root = 'runtime', signal } = {}) {
      await writeFile(archive, data)
      return extractEngineZip(archive, packageRoot, { root, signal })
    },
  }
}

test('extracts flat stored and Deflate members with 7-Zip timestamps', async t => {
  const f = await fixture(t)
  const ntfs = Buffer.alloc(36)
  ntfs.writeUInt16LE(0x000a, 0)
  ntfs.writeUInt16LE(32, 2)
  ntfs.writeUInt16LE(1, 8)
  ntfs.writeUInt16LE(24, 10)
  const dll = randomBytes(200_000)
  const output = await f.extract(zip([
    { name: 'llama-server.exe', data: 'fixture executable' },
    { name: 'ggml-cpu.dll', data: dll, method: 8, extra: ntfs },
    { name: 'NOTICE', data: '' },
  ], { comment: 'release fixture' }))
  assert.equal(output, join(f.packageRoot, 'runtime'))
  assert.deepEqual((await readdir(output)).sort(), ['NOTICE', 'ggml-cpu.dll', 'llama-server.exe'])
  assert.deepEqual(await readFile(join(output, 'ggml-cpu.dll')), dll)
  assert.equal(await readFile(join(output, 'llama-server.exe'), 'utf8'), 'fixture executable')
  assert.equal((await readFile(join(output, 'NOTICE'))).length, 0)
})

test('ZIP extraction works when the Node host has no native crc32 helper', async t => {
  const f = await fixture(t)
  const data = Buffer.alloc(200_000, 'portable checksum fixture')
  await writeFile(f.archive, zip([{ name: 'llama-server.exe', data, method: 8 }]))
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import zlib from 'node:zlib'
    import { syncBuiltinESMExports } from 'node:module'
    zlib.crc32 = undefined
    syncBuiltinESMExports()
    const { extractEngineZip } = await import(process.argv[1])
    await extractEngineZip(process.argv[2], process.argv[3], { root: 'runtime' })
  `, new URL('../lib/engine-zip.js', import.meta.url).href, f.archive, f.packageRoot], {
    timeout: 5000,
    windowsHide: true,
  })
  assert.deepEqual(await readFile(join(f.packageRoot, 'runtime', 'llama-server.exe')), data)
})

test('preserves an existing output directory or file', async t => {
  const f = await fixture(t)
  const bytes = zip([{ name: 'llama-server.exe' }])
  for (const root of ['nested/name', 'Dot.', 'NUL.txt', '..']) {
    await assert.rejects(f.extract(bytes, { root }), { code: 'ENGINE_ZIP_DESTINATION' })
  }
  const existing = join(f.packageRoot, 'runtime')
  await mkdir(existing)
  await writeFile(join(existing, 'existing'), 'retain')
  await assert.rejects(f.extract(bytes), { code: 'ENGINE_ZIP_DESTINATION' })
  assert.deepEqual(await readdir(existing), ['existing'])
  assert.equal(await readFile(join(existing, 'existing'), 'utf8'), 'retain')

  const existingFile = join(f.packageRoot, 'occupied')
  await writeFile(existingFile, 'keep file')
  await assert.rejects(f.extract(bytes, { root: 'occupied' }), { code: 'ENGINE_ZIP_DESTINATION' })
  assert.equal(await readFile(existingFile, 'utf8'), 'keep file')
})

test('validates all member names and file types before creating the output directory', async t => {
  const f = await fixture(t)
  const rejected = [
    [{ name: '../outside' }], [{ name: 'nested/entry' }], [{ name: 'nested\\entry' }], [{ name: '/absolute' }],
    [{ name: 'C:entry' }], [{ name: 'setup.exe:stream' }], [{ name: 'AUX.txt' }], [{ name: 'bad?.txt' }],
    [{ name: 'invisible. ' }], [{ name: 'GGML.dll' }, { name: 'ggml.dll' }],
    [{ name: 'link', attributes: 0xa0000000 }], [{ name: 'directory', attributes: 0x10 }],
    [{ name: 'reparse', attributes: 0x400 }],
  ]
  for (const members of rejected) {
    await assert.rejects(f.extract(zip([{ name: 'llama-server.exe' }, ...members])), { code: 'ENGINE_ZIP_INVALID' })
    assert.deepEqual(await readdir(f.packageRoot), [])
  }
})

test('rejects inconsistent local headers, unsupported ZIP records, and oversized declarations', async t => {
  const f = await fixture(t)
  const member = { name: 'engine' }
  const archives = [
    zip([member], { disk: 1 }), zip([member]).subarray(0, -1), zip([{ ...member, localName: 'enginx' }]),
    zip([{ ...member, localOffset: 10_000 }]), zip([{ ...member, method: 12 }]), zip([{ ...member, flags: 8 }]),
    zip([{ ...member, extra: Buffer.from([1, 0, 0, 0]) }]), zip([{ ...member, method: 8, expandedBytes: 257 * 1024 * 1024 }]),
    zip(Array.from({ length: 513 }, (_, index) => ({ name: `file${index}` }))),
  ]
  for (const archive of archives) {
    await assert.rejects(f.extract(archive), { code: 'ENGINE_ZIP_INVALID' })
    assert.deepEqual(await readdir(f.packageRoot), [])
  }
})

test('checks expanded length and CRC and cleans up all created files on failure', async t => {
  const f = await fixture(t)
  const badMembers = [
    { name: 'crc', crc: 1 },
    { name: 'too-large', method: 8, data: 'longer than declared', expandedBytes: 2 },
    { name: 'too-small', method: 8, data: 'less', expandedBytes: 20 },
    { name: 'trailing-data', method: 8, data: 'data', compressed: Buffer.concat([deflateRawSync('data'), Buffer.from([42])]) },
    { name: 'bad-deflate', method: 8, compressed: Buffer.from([0xff, 0xff]) },
  ]
  for (const member of badMembers) {
    await assert.rejects(f.extract(zip([{ name: 'first' }, member])), { code: 'ENGINE_ZIP_INVALID' })
    assert.deepEqual(await readdir(f.packageRoot), [])
  }
})

test('honors cancellation before extraction and after writing has begun', async t => {
  const f = await fixture(t)
  const reason = new Error('stop fixture extraction')
  const early = new AbortController()
  early.abort(reason)
  const bytes = zip([{ name: 'payload', data: Buffer.alloc(2 * 1024 * 1024) }])
  await assert.rejects(f.extract(bytes, { signal: early.signal }), error => error === reason)
  assert.deepEqual(await readdir(f.packageRoot), [])

  const streaming = new AbortController()
  const output = join(f.packageRoot, 'runtime', 'payload')
  const check = streaming.signal.throwIfAborted.bind(streaming.signal)
  streaming.signal.throwIfAborted = () => {
    if (statSync(output, { throwIfNoEntry: false })?.size > 0) streaming.abort(reason)
    check()
  }
  await assert.rejects(f.extract(bytes, { signal: streaming.signal }), error => error === reason)
  assert.deepEqual(await readdir(f.packageRoot), [])
})

test('the Windows installer requires IPv6 and prepares a checksum-verified ZIP without Python', async t => {
  const f = await fixture(t)
  const data = zip([{ name: 'llama-server.exe' }, { name: 'llama.dll', method: 8 }])
  await writeFile(f.archive, data)
  const sha256 = createHash('sha256').update(data).digest('hex')
  const url = 'https://github.com/ggml-org/llama.cpp/releases/download/fixture/engine.zip'
  const downloads = []
  const probes = []
  let answers = [{ address: '8.8.8.8', family: 4 }]
  const setup = new EngineSetupManager({
    root: f.packageRoot,
    env: {},
    hardware: { os: { platform: 'win32' }, cpu: { architecture: 'arm64' }, tools: { curl: process.execPath } },
    lookupHost: async () => answers,
    packageCatalog: [{
      id: 'fixture-win-arm64', backendId: 'llamacpp', name: 'llama.cpp fixture', version: 'fixture',
      platform: 'win32', architecture: 'arm64', accelerator: 'cpu', executable: 'runtime/llama-server.exe', libDirs: ['runtime'],
      assets: [{ filename: 'engine.zip', sha256, root: 'runtime', limit: data.length, ipv6: true, url }],
    }],
    runtimeManager: { async inspect(input) {
      probes.push(input)
      assert.equal(await readFile(input.path, 'utf8'), 'engine fixture')
      assert.equal(await readFile(join(dirname(input.path), 'llama.dll'), 'utf8'), 'engine fixture')
      return { status: 'ready', version: 'fixture CLI' }
    } },
  })
  t.after(() => setup.close())
  setup._run = async (_job, command, args) => {
    assert.equal(command, process.execPath)
    assert(args.includes('--ipv6'))
    assert.equal(args[args.indexOf('--resolve') + 1], 'artifacts.example.com:443:[2606:4700::1111]')
    assert(!args.includes('--location'))
    downloads.push(args.at(-1))
    await copyFile(f.archive, args[args.indexOf('--output') + 1])
  }
  const input = { backendId: 'llamacpp', source: 'mirror', mirrorPrefix: 'https://artifacts.example.com/' }
  const blockedMirrorPlan = await setup.plan(input)
  const rejected = await setup.wait(setup.start(blockedMirrorPlan.id).id)
  assert.equal(rejected.error.code, 'MIRROR_IPV6_UNAVAILABLE')
  assert.deepEqual(downloads, [])
  assert.deepEqual(probes, [])
  answers = [...answers, { address: '2606:4700::1111', family: 6 }]
  const plan = await setup.plan(input)
  assert.equal(plan.canStart, true, JSON.stringify(plan.blockers))
  const job = await setup.wait(setup.start(plan.id).id)
  assert.equal(job.status, 'succeeded', JSON.stringify(job.error))
  assert.deepEqual(job.runtimeImport, probes[0])
  assert.deepEqual(downloads, ['https://artifacts.example.com/' + url])
  const receipt = JSON.parse(await readFile(join(plan.packageRoot, 'archive-receipt.json'), 'utf8'))
  assert.equal(receipt[0].transport, 'mirror-ipv6')
  assert.equal(receipt[0].sha256, sha256)

  const archivePlan = await setup.plan({ backendId: 'llamacpp', source: 'archive', archiveDir: dirname(f.archive) })
  assert(archivePlan.canStart)
  const archiveJob = await setup.wait(setup.start(archivePlan.id).id)
  assert.equal(archiveJob.status, 'succeeded', JSON.stringify(archiveJob.error))
  assert.deepEqual(archiveJob.runtimeImport, probes[1])
  assert.equal(downloads.length, 1)
  const localReceipt = JSON.parse(await readFile(join(archivePlan.packageRoot, 'archive-receipt.json'), 'utf8'))
  assert.equal(localReceipt[0].transport, 'local-archive')
  assert.equal(localReceipt[0].sha256, sha256)
})
