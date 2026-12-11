import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, symlink, link, chmod, readdir, unlink, rmdir, stat, realpath, rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { discoverLibraryRoots, pruneDeletedLibraryFiles, scanLibrary } from '../lib/library.js'
import { ConfigStore } from '../lib/config.js'
import { NinferManager } from '../lib/manager.js'

const u16 = n => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b }
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b }
const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b }
const string = value => { const bytes = Buffer.from(value); return Buffer.concat([u64(bytes.length), bytes]) }
const tensor = (name, offset = 0) => ({ name, shape: [2, 2], type: 0, bytes: 16, offset })
async function gguf(path, { architecture = 'qwen35', name = 'Fixture model', values = {}, tensors = [tensor('token_embd.weight'), tensor('blk.0.attn_q.weight', 32), tensor('output.weight', 64)] } = {}) {
  await mkdir(resolve(path, '..'), { recursive: true })
  const entries = { 'general.architecture': architecture, 'general.name': name, [`${architecture}.context_length`]: 8192, [`${architecture}.block_count`]: 8, ...values }
  const fields = Object.entries(entries).filter(([, value]) => value !== undefined).map(([key, value]) => {
    let type, data
    if (typeof value === 'string') { type = 8; data = string(value) }
    else if (typeof value === 'object') { type = value.type; data = type === 2 ? u16(value.value) : type === 10 ? u64(value.value) : u32(value.value) }
    else if (typeof value === 'boolean') { type = 7; data = Buffer.from([Number(value)]) }
    else { type = 4; data = u32(value) }
    return Buffer.concat([string(key), u32(type), data])
  })
  const descriptors = tensors.map(t => Buffer.concat([string(t.name), u32(t.shape.length), ...t.shape.map(u64), u32(t.type), u64(t.offset)]))
  const head = Buffer.concat([Buffer.from('GGUF'), u32(3), u64(tensors.length), u64(fields.length), ...fields, ...descriptors])
  const offset = Math.ceil(head.length / 32) * 32, payload = Math.max(0, ...tensors.map(t => t.offset + t.bytes))
  const buffer = Buffer.alloc(offset + payload); head.copy(buffer); await writeFile(path, buffer)
  return buffer.length
}
async function native(path, { missing = false } = {}) {
  const part = path + '.part001'
  const directory = { metadata: { name: 'Native fixture' }, components: { text: { config: { model_type: 'qwen35', max_position_embeddings: 16384 } }, dflash2: { config: {} } }, files: [{ payload_bytes: 16 }, { path: part.slice(part.lastIndexOf('/') + 1), payload_bytes: 8 }], objects: [{ id: 'target', kind: 'tensor', offset: 0, bytes: 16, shape: [4], format: 'f32' }, { id: 'draft', kind: 'tensor', offset: 16, bytes: 8, shape: [2], format: 'f32' }], bindings: { 'text/token_embedding': { object: 'target' }, 'dflash2/layer': { object: 'draft' } } }
  const json = Buffer.from(JSON.stringify(directory)), offset = Math.ceil((32 + json.length) / 4096) * 4096, buffer = Buffer.alloc(offset + 16)
  Buffer.from([78, 73, 78, 70, 69, 82, 0, 3]).copy(buffer); buffer.writeBigUInt64LE(BigInt(json.length), 8); json.copy(buffer, 32)
  await writeFile(path, buffer)
  if (!missing) await writeFile(part, Buffer.alloc(4096 + 8))
  return { part, bytes: buffer.length + (missing ? 0 : 4104) }
}
async function temporary(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ninfer-library-test-'))
  t.after(async () => {
    const base = resolve(directory)
    assert.equal(base, directory); assert.ok(base.startsWith(join(tmpdir(), 'ninfer-library-test-')))
    async function remove(path) {
      await chmod(path, 0o700)
      for (const entry of await readdir(path, { withFileTypes: true })) {
        const target = resolve(path, entry.name); assert.ok(target.startsWith(base + '/'))
        if (entry.isDirectory() && !entry.isSymbolicLink()) { await remove(target); await rmdir(target) } else await unlink(target)
      }
    }
    await remove(base); await rmdir(base)
  })
  return directory
}
const stable = report => ({ ...report, scannedAt: undefined })

test('complete traversal includes hidden models, depth beyond five and more than ten thousand files', async t => {
  const root = await temporary(t), deep = join(root, ...Array.from({ length: 12 }, (_, i) => 'level-' + i), '.hidden')
  await gguf(join(deep, 'Deep-Q8_0.gguf'))
  const files = join(root, 'many'); await mkdir(files)
  for (let start = 0; start < 10025; start += 64) await Promise.all(Array.from({ length: Math.min(64, 10025 - start) }, (_, index) => writeFile(join(files, String(start + index).padStart(5, '0') + '.txt'), '')))
  const report = await scanLibrary({ roots: [root] })
  assert.equal(report.complete, true)
  assert.equal(report.files.length, 10026)
  assert.equal(report.entries.length, 10026)
  assert.equal(report.entries.filter(entry => entry.kind === 'main' && entry.available).length, 1)
  assert.ok(report.entries.some(entry => entry.path === join(deep, 'Deep-Q8_0.gguf')))
  assert.equal(report.errors.length, 0)
})

test('overlapping roots, symlink directories/files, cycles and hardlinks count physical files once with stable IDs', async t => {
  const root = await temporary(t), models = join(root, 'models'), nested = join(models, 'nested')
  await mkdir(nested, { recursive: true }); const model = join(nested, 'Model.gguf'); const bytes = await gguf(model)
  await symlink(models, join(root, 'alias'), 'dir')
  await symlink(models, join(nested, 'cycle'), 'dir')
  await symlink(model, join(root, 'linked.gguf'))
  await link(model, join(nested, 'z-hardlink.gguf'))
  const first = await scanLibrary({ roots: [root, nested, join(root, 'alias')] })
  const second = await scanLibrary({ roots: [join(root, 'alias'), root, nested] })
  assert.deepEqual(stable(first), stable(second))
  assert.equal(first.complete, true); assert.equal(first.files.length, 1); assert.equal(first.entries.length, 1)
  assert.equal(first.totals.bytes, bytes); assert.equal(first.entries[0].totalBytes, bytes)
  assert.ok(first.files[0].aliases.includes(join(root, 'linked.gguf')))
  assert.ok(first.files[0].aliases.includes(join(nested, 'z-hardlink.gguf')))
  assert.ok(first.roots.some(item => item.status === 'overlap'))
  assert.ok(first.roots.flatMap(item => item.skippedDirectories).some(item => item.reason === 'cycle'))
})

test('standard GGUF shards form one complete entry at the first shard with physical byte totals', async t => {
  const root = await temporary(t), paths = [1, 2, 3].map(index => join(root, `Model-Q8_0-${String(index).padStart(5, '0')}-of-00003.gguf`))
  let bytes = 0
  for (let i = 0; i < paths.length; i++) bytes += await gguf(paths[i], { values: { 'split.count': { type: 2, value: 3 }, 'split.no': { type: 2, value: i } } })
  await symlink(paths[0], join(root, 'alias-first.gguf'))
  await link(paths[0], join(root, '0-hardlink-without-shard-name.gguf'))
  const report = await scanLibrary({ roots: [root] }), entry = report.entries[0]
  assert.equal(report.entries.length, 1); assert.equal(report.files.length, 3)
  assert.equal(entry.path, paths[0]); assert.equal(entry.available, true); assert.equal(entry.kind, 'main')
  assert.deepEqual(entry.shards, { expected: 3, present: 3, missing: [], duplicates: [], complete: true })
  assert.deepEqual(entry.files.map(file => file.shardIndex), [1, 2, 3]); assert.equal(entry.totalBytes, bytes)
  assert.equal(entry.nativeContext, 8192); assert.equal(entry.compatibility, 'unverified')
})

test('metadata-only first shards retain model identity while later tensor directories classify the complete main model', async t => {
  const root = await temporary(t), first = join(root, 'DeepSeek-00001-of-00002.gguf'), second = join(root, 'DeepSeek-00002-of-00002.gguf')
  await gguf(first, { architecture: 'deepseek4', tensors: [], values: { 'split.count': 2, 'split.no': 0, 'split.tensors.count': 3 } })
  await gguf(second, { architecture: 'deepseek4', values: { 'general.architecture': undefined, 'general.name': undefined, 'deepseek4.context_length': undefined, 'deepseek4.block_count': undefined, 'split.count': 2, 'split.no': 1, 'split.tensors.count': 3 } })
  const report = await scanLibrary({ roots: [root] }), entry = report.entries[0]
  assert.equal(report.entries.length, 1); assert.equal(entry.path, first); assert.equal(entry.available, true)
  assert.equal(entry.kind, 'main'); assert.equal(entry.architecture, 'deepseek4'); assert.equal(entry.nativeContext, 8192)
  assert.deepEqual(entry.components, ['text'])
  assert.equal(entry.shards.complete, true)
  await gguf(second, { architecture: 'deepseek4', values: { 'split.count': 2, 'split.no': 1, 'split.tensors.count': 4 } })
  const mismatch = (await scanLibrary({ roots: [root] })).entries[0]
  assert.equal(mismatch.available, false)
  assert.ok(mismatch.errors.some(error => error.code === 'SHARD_TENSOR_COUNT_MISMATCH'))
})

test('missing first/middle shards are explicit and an incomplete group cannot register', async t => {
  const root = await temporary(t)
  await gguf(join(root, 'Model-00002-of-00004.gguf'), { values: { 'split.count': 4, 'split.no': 1 } })
  await gguf(join(root, 'Model-00004-of-00004.gguf'), { values: { 'split.count': 4, 'split.no': 3 } })
  const report = await scanLibrary({ roots: [root] }), entry = report.entries[0]
  assert.equal(report.complete, true); assert.equal(report.entries.length, 1)
  assert.equal(entry.path, join(root, 'Model-00001-of-00004.gguf'))
  assert.equal(entry.realPath, null); assert.equal(entry.bytes, null); assert.equal(entry.available, false)
  assert.deepEqual(entry.shards.missing, [1, 3]); assert.equal(entry.shards.present, 2)
  assert.ok(report.errors.some(error => error.code === 'MISSING_SHARD'))
})

test('direct GGUF import checks all numbered shards and stores the first shard', async t => {
  const root = await temporary(t)
  const first = join(root, 'Direct-00001-of-00002.gguf')
  const second = join(root, 'Direct-00002-of-00002.gguf')
  const store = new ConfigStore({ dataDir: join(root, 'state') })
  const manager = new NinferManager({ store })
  t.after(() => manager.close())
  const input = { id: 'direct-gguf', modelPath: second, engineType: 'llamacpp' }
  await gguf(second, { values: { 'split.count': 2, 'split.no': 1, 'split.tensors.count': 3 } })
  const incomplete = await manager.inspectBinding({ path: second })
  assert.equal(incomplete.available, false)
  assert.match(incomplete.reason, /Missing GGUF shard 1 of 2/)
  assert.throws(() => manager.createModel(input), { code: 'MODEL_NOT_READY' })
  assert.deepEqual(store.value.models, [])

  await gguf(first, { tensors: [], values: { 'split.count': 2, 'split.no': 0, 'split.tensors.count': 3 } })
  const { model } = manager.createModel(input)
  assert.equal(model.artifactPath, first)
  assert.equal(model.sourcePath, first)
  assert.equal(model.modelPath, first)
  assert.deepEqual(manager.artifact(manager.model(model.id)).shards?.missing, [])
  assert.equal(manager.artifact(manager.model(model.id)).available, true)
  await unlink(second)
  await assert.rejects(manager.start(model.id), { code: 'MODEL_NOT_READY', message: /Missing GGUF shard 2 of 2/ })
})

test('duplicate shard slots and contradictory filename/metadata totals and indices are rejected', async t => {
  const root = await temporary(t)
  await gguf(join(root, 'Duplicate-1-of-2.gguf'), { values: { 'split.count': 2, 'split.no': 0 } })
  await gguf(join(root, 'Duplicate-00001-of-00002.gguf'), { values: { 'split.count': 2, 'split.no': 0 } })
  await gguf(join(root, 'Duplicate-00002-of-00002.gguf'), { values: { 'split.count': 2, 'split.no': 1 } })
  await gguf(join(root, 'Mismatch-00001-of-00002.gguf'), { values: { 'split.count': 3, 'split.no': 1 } })
  const report = await scanLibrary({ roots: [root] })
  const duplicate = report.entries.find(entry => entry.path.includes('Duplicate'))
  assert.equal(duplicate.available, false); assert.equal(duplicate.shards.duplicates[0].index, 1)
  assert.equal(duplicate.files.length, 3); assert.equal(duplicate.shards.duplicates[0].paths.length, 2)
  const mismatch = report.entries.find(entry => entry.path.includes('Mismatch'))
  assert.equal(mismatch.available, false)
  assert.ok(mismatch.errors.some(error => error.code === 'SHARD_COUNT_MISMATCH'))
  assert.ok(mismatch.errors.some(error => error.code === 'SHARD_INDEX_MISMATCH'))
})

test('metadata-only split count/no grouping preserves the declared first file and surfaces duplicate indices', async t => {
  const root = await temporary(t)
  await gguf(join(root, 'piece-a.gguf'), { name: 'Unconventional model', values: { 'split.count': 2, 'split.no': 0 } })
  await gguf(join(root, 'piece-b.gguf'), { name: 'Unconventional model', values: { 'split.count': 2, 'split.no': 1 } })
  const report = await scanLibrary({ roots: [root] })
  assert.equal(report.entries.length, 1); assert.equal(report.entries[0].available, true)
  assert.equal(report.entries[0].path, join(root, 'piece-a.gguf'))
  assert.ok(report.entries[0].warnings.some(warning => warning.includes('Nonstandard')))
})

test('main MTP models, draft heads, projectors, imatrix and unknown files stay distinct', async t => {
  const root = await temporary(t)
  await gguf(join(root, 'Main-MTP.gguf'), { values: { 'qwen35.nextn_predict_layers': 1 } })
  await gguf(join(root, 'Main-Q4-imatrix.gguf'))
  await writeFile(join(root, 'Main-DFlash2.ninfer.inspect.json'), '{}')
  await gguf(join(root, 'Head.gguf'), { tensors: [tensor('nextn.0.attn_q.weight')] })
  await gguf(join(root, 'DFlash2-Q8_0.gguf'))
  await gguf(join(root, 'DSpark-GGUF', 'weights.gguf'))
  await gguf(join(root, 'drafts', 'weights.gguf'))
  await gguf(join(root, 'mmproj-model.gguf'), { architecture: 'clip', tensors: [tensor('v.patch_embd.weight')] })
  await writeFile(join(root, 'importance.imatrix'), 'importance data')
  await writeFile(join(root, 'README.txt'), 'model documentation')
  await gguf(join(root, 'Vocabulary.gguf'), { tensors: [] })
  const report = await scanLibrary({ roots: [root] }), named = name => report.entries.find(entry => entry.path.endsWith(name))
  assert.equal(named('Main-MTP.gguf').kind, 'main'); assert.ok(named('Main-MTP.gguf').components.includes('mtp'))
  for (const entry of report.entries.filter(item => item.format === 'gguf' && /(?:Head|DFlash2|DSpark|drafts)/.test(item.path))) assert.equal(entry.kind, 'draft', entry.path)
  assert.equal(named('Main-Q4-imatrix.gguf').kind, 'main')
  assert.equal(named('Main-DFlash2.ninfer.inspect.json').kind, 'unknown')
  assert.equal(named('mmproj-model.gguf').kind, 'projector')
  assert.equal(named('importance.imatrix').kind, 'auxiliary')
  assert.equal(named('README.txt').kind, 'unknown'); assert.equal(named('README.txt').available, false)
  assert.equal(named('Vocabulary.gguf').kind, 'unknown')
  assert.equal(report.entries.filter(entry => entry.kind === 'main' && entry.available).length, 2)
})

test('corrupt containers and broken symlinks remain visible while other roots finish', async t => {
  const root = await temporary(t), healthy = join(root, 'healthy'), broken = join(root, 'broken')
  await mkdir(healthy); await mkdir(broken)
  await gguf(join(healthy, 'Good.gguf'))
  await writeFile(join(broken, 'Bad.gguf'), 'GGUF')
  await symlink(join(root, 'absent.gguf'), join(broken, 'dangling.gguf'))
  const report = await scanLibrary({ roots: [join(root, 'missing-root'), healthy, broken] })
  assert.equal(report.complete, false); assert.equal(report.files.length, 4)
  const bad = report.entries.find(entry => entry.path.endsWith('Bad.gguf'))
  assert.equal(bad.available, false); assert.ok(bad.errors.some(error => error.code === 'INVALID_GGUF'))
  assert.ok(report.files.some(file => file.path.endsWith('dangling.gguf') && file.errors.some(error => error.code === 'ENOENT')))
  assert.equal(report.entries.filter(entry => entry.kind === 'main' && entry.available).length, 1)
  assert.ok(report.roots.some(row => row.path.endsWith('missing-root') && row.status === 'error'))
})

test('native artifact parts attach to their parent and orphan parts never become independent entries', async t => {
  const root = await temporary(t), main = join(root, 'Main.ninfer'), missing = join(root, 'Incomplete.ninfer')
  const created = await native(main); await native(missing, { missing: true })
  await writeFile(join(root, 'Orphan.ninfer.part999'), 'orphan bytes')
  const report = await scanLibrary({ roots: [root] })
  assert.equal(report.entries.length, 2); assert.equal(report.files.length, 4)
  const entry = report.entries.find(item => item.path === main)
  assert.equal(entry.available, true); assert.equal(entry.engineType, 'ninfer'); assert.equal(entry.kind, 'main')
  assert.equal(entry.totalBytes, created.bytes); assert.deepEqual(entry.components, ['text', 'dflash2'])
  assert.deepEqual(entry.shards, { expected: 2, present: 2, missing: [], duplicates: [], complete: true })
  assert.equal(entry.files[1].path, created.part)
  const incomplete = report.entries.find(item => item.path === missing)
  assert.equal(incomplete.available, false); assert.deepEqual(incomplete.shards.missing, [2])
  assert.ok(report.files.find(file => file.path.endsWith('Orphan.ninfer.part999')).warnings.length)
})

test('unreadable directories are reported rather than silently omitted', async t => {
  if (process.getuid?.() === 0) { t.skip('root can read chmod-000 directories'); return }
  const root = await temporary(t), denied = join(root, 'denied')
  await mkdir(denied); await gguf(join(denied, 'Hidden.gguf')); await chmod(denied, 0o000)
  const report = await scanLibrary({ roots: [root] })
  assert.equal(report.complete, false)
  assert.ok(report.errors.some(error => error.code === 'EACCES' && error.operation === 'readdir'))
  assert.ok(report.roots[0].errors.length)
})

test('cancellation before and during traversal rejects instead of returning a partial import catalog', async t => {
  const root = await temporary(t); await gguf(join(root, 'Model.gguf'))
  const before = new AbortController(); before.abort(new Error('cancel-before'))
  await assert.rejects(scanLibrary({ roots: [root], signal: before.signal }), /cancel-before/)
  const during = new AbortController()
  const pending = scanLibrary({ roots: [root], signal: during.signal })
  setImmediate(() => during.abort(new Error('cancel-during')))
  await assert.rejects(pending, /cancel-during/)
  await assert.rejects(scanLibrary({ roots: ['\0bad'] }), error => error.code === 'INVALID_LIBRARY_ROOTS')
  assert.equal((await stat(join(root, 'Model.gguf'))).isFile(), true)
})

function safeTensor(name = 'token_embd.weight') {
  const header = Buffer.from(JSON.stringify({ [name]: { dtype:'F32', shape:[1], data_offsets:[0,4] } }))
  return Buffer.concat([u64(header.length), header, Buffer.alloc(4)])
}

async function hfWeights(directory) {
  await mkdir(directory, {recursive:true})
  await writeFile(join(directory,'config.json'), JSON.stringify({model_type:'llama',architectures:['LlamaForCausalLM']}))
  await writeFile(join(directory,'model.safetensors'), safeTensor())
  await writeFile(join(directory,'tokenizer.json'), '{}')
}

test('pruning an exact GGUF shard alias keeps its surviving shard and disconnected files', async t => {
  const root = await realpath(await temporary(t)), models = join(root, 'models'), alternate = join(root, 'alternate')
  const first = join(models, 'Model-00001-of-00002.gguf'), second = join(models, 'Model-00002-of-00002.gguf')
  const secondAlias = join(alternate, 'Model-00002-of-00002.gguf'), backup = second + '.backup'
  const volume = join(root, 'volume'), offline = join(volume, 'Offline.gguf')
  const removedBytes = await gguf(second, { values: { 'split.count': 2, 'split.no': 1 } })
  await gguf(first, { values: { 'split.count': 2, 'split.no': 0 } })
  await gguf(offline)
  await writeFile(join(volume, 'Corrupt.gguf'), 'GGUF')
  await writeFile(backup, 'unrelated')
  await symlink(models, alternate, 'dir')

  const library = await scanLibrary({ roots: [alternate, volume] })
  const secondFile = library.files.find(file => file.path === second)
  assert.ok(secondFile.aliases.includes(secondAlias))
  assert.equal(secondFile.realPath, second)
  assert.equal(library.entries.find(entry => entry.path === first).available, true)
  await unlink(secondAlias)
  await rename(volume, join(root, 'detached'))
  await assert.rejects(stat(offline), { code: 'ENOENT' })

  assert.equal(pruneDeletedLibraryFiles(library, []), library)
  assert.equal(pruneDeletedLibraryFiles(library, [alternate, secondAlias + '.unknown']), library)
  const pruned = pruneDeletedLibraryFiles(library, new Set([secondAlias]))
  assert.deepEqual(pruned.entries, library.entries.filter(entry => entry.path !== first))
  assert.deepEqual(pruned.files.filter(file => file.path !== first), library.files.filter(file => file.path !== first && file.path !== second))
  assert.equal(pruned.files.find(file => file.path === first).entryId, null)
  assert.equal(pruned.entries.find(entry => entry.path === offline), library.entries.find(entry => entry.path === offline))
  assert.equal(pruned.entries.find(entry => entry.path === backup), library.entries.find(entry => entry.path === backup))
  assert.deepEqual(pruned.errors, library.errors)
  assert.deepEqual(pruned.totals, { ...library.totals, files: library.totals.files - 1, entries: library.totals.entries - 1,
    bytes: library.totals.bytes - removedBytes, main: library.totals.main - 1, availableMain: library.totals.availableMain - 1 })
  assert.equal(pruned.scannedAt, library.scannedAt)
  assert.equal(pruned.roots, library.roots)
  assert.equal(pruneDeletedLibraryFiles(pruned, [secondAlias]), pruned)
})

test('pruning a declared Ninfer part drops the card while the container stays in the file list', async t => {
  const root = await realpath(await temporary(t)), model = join(root, 'Model.ninfer')
  const { part } = await native(model)
  const library = await scanLibrary({ roots: [root] })
  assert.equal(library.entries[0].available, true)
  await unlink(part)

  const pruned = pruneDeletedLibraryFiles(library, [part])
  assert.deepEqual(pruned.entries, [])
  assert.deepEqual(pruned.files.map(file => [file.path, file.entryId]), [[model, null]])
  assert.equal(pruned.totals.bytes, (await stat(model)).size)
  assert.equal(library.files.length, 2)
})

test('pruning a canonical HF blob drops every card that requires it and preserves optional siblings', async t => {
  const root = await realpath(await temporary(t)), keep = join(root, 'keep'), snapshots = ['snapshot-a', 'snapshot-b'].map(name => join(root, name))
  const blobs = [1, 2].map(index => join(root, `blob-${index}`))
  const shards = [1, 2].map(index => `model-0000${index}-of-00002.safetensors`)
  const optional = join(snapshots[0], 'unlisted.safetensors')
  await writeFile(blobs[0], safeTensor('first'))
  await writeFile(blobs[1], safeTensor('second'))
  for (const snapshot of snapshots) {
    await mkdir(snapshot)
    await writeFile(join(snapshot, 'config.json'), '{"model_type":"llama"}')
    await writeFile(join(snapshot, 'model.safetensors.index.json'), JSON.stringify({ weight_map: { first: shards[0], second: shards[1] } }))
    for (const [index, shard] of shards.entries()) await symlink(blobs[index], join(snapshot, shard))
  }
  await writeFile(optional, safeTensor('unlisted'))
  await hfWeights(keep)
  await symlink(blobs[0], join(keep, 'adapter_model.safetensors'))
  await symlink(blobs[1], join(keep, 'projector.safetensors'))

  const library = await scanLibrary({ roots: [root] })
  const entryAt = (report, path) => report.entries.find(entry => entry.path === path)
  const first = entryAt(library, snapshots[0]), retained = entryAt(library, keep)
  const findBlob = report => report.files.find(file => file.realPath === blobs[0])
  assert.equal(library.entries.length, 3)
  assert.ok(library.entries.every(entry => entry.available))
  assert.equal(findBlob(library).entryId, first.id)

  const optionalBytes = (await stat(optional)).size
  await unlink(optional)
  const withoutSidecar = pruneDeletedLibraryFiles(library, [optional])
  assert.equal(withoutSidecar.entries.length, 3)
  assert.equal(entryAt(withoutSidecar, snapshots[0]).available, true)
  assert.equal(entryAt(withoutSidecar, snapshots[0]).totalBytes, first.totalBytes - optionalBytes)
  assert.equal(entryAt(withoutSidecar, snapshots[0]).bytes, first.bytes)
  assert.equal(entryAt(withoutSidecar, snapshots[0]).shards, first.shards)
  assert.ok(!withoutSidecar.files.some(file => file.path === optional))
  assert.ok(first.files.some(file => file.path === optional))

  const blobBytes = (await stat(blobs[1])).size
  await unlink(blobs[1])
  const pruned = pruneDeletedLibraryFiles(withoutSidecar, [blobs[1], blobs[1]])
  assert.deepEqual(pruned.entries.map(entry => entry.path), [keep])
  assert.equal(pruned.entries[0].available, true)
  assert.equal(pruned.entries[0].totalBytes, retained.totalBytes - blobBytes)
  assert.ok(!pruned.entries[0].files.some(file => file.realPath === blobs[1]))
  assert.equal(findBlob(pruned).entryId, retained.id)
  assert.deepEqual(pruned.files.map(file => file.path), withoutSidecar.files.filter(file => file.realPath !== blobs[1]).map(file => file.path))
  assert.ok(pruned.files.every(file => file.entryId === null || file.entryId === retained.id))
  assert.equal(pruned.totals.bytes, library.totals.bytes - optionalBytes - blobBytes)
  assert.equal(pruned.totals.availableMain, 1)
})

test('local cache discovery locates readable model roots and honors the Hub cache override', async t => {
  const home = await temporary(t)
  assert.deepEqual(await discoverLibraryRoots({ home, env: {} }), [])
  const lm = join(home, '.lmstudio', 'models')
  await gguf(join(lm, 'owner', 'model', 'local.gguf'))
  const hfHome = join(home, 'custom hf')
  const hub = join(hfHome, 'hub')
  const snapshot = join(hub, 'models--owner--example', 'snapshots', 'example')
  await hfWeights(snapshot)
  const dataHome = join(home, 'custom data')
  const gpt4all = join(dataHome, 'nomic.ai', 'GPT4All')
  const gpt4allModel = join(gpt4all, 'cached-model.gguf')
  await gguf(gpt4allModel)
  const candidates = await discoverLibraryRoots({ home, platform: 'linux', env: { HF_HOME: hfHome, XDG_DATA_HOME: dataHome } })
  assert.deepEqual(candidates, [
    { source: 'lm-studio', path: await realpath(lm) },
    { source: 'huggingface', path: await realpath(hub) },
    { source: 'gpt4all', path: await realpath(gpt4all) },
  ])
  const scan = await scanLibrary({ roots: candidates.map(row => row.path) })
  assert(scan.entries.some(row => row.kind === 'main' && row.available && row.format === 'gguf' && row.path === gpt4allModel))
  assert(scan.entries.some(row => row.kind === 'main' && row.available && row.format === 'hf-directory'))
  assert.deepEqual(await discoverLibraryRoots({ home, env: { HF_HOME: hfHome, HF_HUB_CACHE: lm } }), [candidates[0]])
  assert.deepEqual(await discoverLibraryRoots({ home, env: { HF_HOME: hfHome, HF_HUB_CACHE: join(home, 'missing') } }), [candidates[0]])
})

test('scan names local containers and Hub snapshots while keeping partial and loose files out of main candidates', async t => {
  const root = await temporary(t)
  const ggufRepo = join(root,'Avalon-only','Example-GGUF')
  const blobs = join(root,'blobs')
  await mkdir(ggufRepo,{recursive:true})
  await mkdir(blobs)
  const first = join(ggufRepo,'example-00001-of-00002.gguf')
  for (const index of [0,1]) {
    const blob = join(blobs,`hash-${index}`)
    await gguf(blob,{name:'',values:{'split.count':2,'split.no':index}})
    await symlink(blob,join(ggufRepo,`example-0000${index + 1}-of-00002.gguf`))
  }
  const hfRepo = join(root,'models--owner--Example-vLLM')
  const snapshot = join(hfRepo,'snapshots','ab01')
  const hfBlobs = join(hfRepo,'blobs')
  await hfWeights(hfBlobs)
  await mkdir(snapshot,{recursive:true})
  for (const [index,name] of ['config.json','model.safetensors','tokenizer.json'].entries()) {
    const blob = join(blobs,`hf-blob-${index}`)
    const source = join(hfBlobs,name)
    await link(source,blob)
    await unlink(source)
    await symlink(blob,join(snapshot,name))
  }
  const incomplete = join(root,'incomplete')
  await hfWeights(incomplete)
  await link(join(incomplete,'model.safetensors'),join(incomplete,'model-00001-of-00002.safetensors'))
  await unlink(join(incomplete,'model.safetensors'))
  await gguf(join(root,'Downloading.gguf.partial'))
  await writeFile(join(root,'loose.safetensors'),safeTensor())
  await gguf(join(root,'Portable-GGUF','model.gguf'),{name:''})
  const pack = Buffer.alloc(65538)
  pack.write('BASALTMF')
  pack.writeUInt32LE(2,8)
  pack.writeUInt32LE(2,12)
  pack.writeBigUInt64LE(BigInt(pack.length),16)
  for (const [index,name] of ['meta','gguf'].entries()) {
    const offset = 64 + 128 * index
    pack.write(name,offset)
    pack.writeBigUInt64LE(65536n + BigInt(index),offset + 64)
    pack.writeBigUInt64LE(1n,offset + 72)
  }
  const basaltPath = join(root,'native-pack.bin')
  await writeFile(basaltPath,pack)
  const missing = join(root,'unmounted')
  const report = await scanLibrary({roots:[root,missing]})
  const entry = path => report.entries.find(item => item.path === path)
  assert.equal(report.complete,false)
  assert.equal(entry(first).realPath,join(blobs,'hash-0'))
  assert.equal(entry(first).available,true)
  assert.equal(entry(first).name,'example')
  assert.deepEqual(entry(first).compatibleBackends,['avalon'])
  assert.equal(entry(snapshot).name,'owner/Example-vLLM')
  assert.equal(entry(snapshot).available,true)
  assert.equal(entry(snapshot).engineType,'vllm')
  assert(entry(snapshot).compatibleBackends.includes('sglang'))
  assert.equal(entry(incomplete).available,false)
  assert.match(entry(incomplete).error,/Incomplete safetensors shards/)
  assert.equal(entry(join(root,'Downloading.gguf.partial')).kind,'auxiliary')
  assert.deepEqual(entry(join(root,'loose.safetensors')).compatibleBackends,[])
  assert.equal(entry(join(root,'Portable-GGUF','model.gguf')).name,'Portable-GGUF')
  assert.deepEqual(entry(basaltPath).compatibleBackends,['basalt'])
  assert.equal(report.totals.availableMain,4)
})

test('inspect and explicit register use the current catalog without starting or modifying saved profiles', async t => {
  const root = await temporary(t)
  const weights = join(root,'weights')
  const other = join(root,'outside')
  await mkdir(weights)
  await mkdir(other)
  const activePath = join(weights,'Existing.gguf')
  const archivedPath = join(weights,'Archived.gguf')
  const activeAlias = join(other,'alternate.gguf')
  await gguf(activePath)
  await link(activePath,activeAlias)
  await gguf(archivedPath)
  const hfPath = join(weights,'Export-SGLang')
  await hfWeights(hfPath)
  const freshPath = join(weights, 'New.gguf')
  await gguf(freshPath)
  const store = new ConfigStore({dataDir:join(root,'state')})
  const runtimePath = await realpath(process.execPath)
  const signature = await stat(runtimePath)
  let active, archived
  store.update(value => {
    const base = { engineType:'llamacpp', name:'Fixture GGUF', port:18204, draftPath:'', options:{}, env:{}, extraArgs:[] }
    active = {...base,id:'pinned',name:'Keep this exact profile',engineType:'avalon',artifactPath:activeAlias,sourcePath:activeAlias,options:{threads:7}}
    archived = {...base,id:'archived-gguf',artifactPath:archivedPath,sourcePath:archivedPath,port:19000,archivedAt:new Date().toISOString(),archiveReason:'fixture'}
    value.models = [active]
    value.archivedModels = [archived]
    value.settings.modelRoots = [weights]
    value.settings.pinnedModelIds = [active.id]
    value.settings.hiddenBackends = ['avalon']
    value.runtimes = [{
      id:'vllm-test',name:'Verified test vLLM',backendId:'vllm',path:runtimePath,status:'ready',compatible:true,cliValidated:true,
      flags:['model','host','port','api-key','served-model-name','tensor-parallel-size'],
      file:{realPath:runtimePath,device:signature.dev,inode:signature.ino,size:signature.size,mtimeMs:signature.mtimeMs,ctimeMs:signature.ctimeMs},
    }]
  })
  const manager = new NinferManager({store,fetchImpl:() => assert.fail('scan requested network I/O'),hardwareProbe:() => assert.fail('scan probed GPU')})
  t.after(() => manager.close())
  manager.prepareRuntime = () => assert.fail('scan tried starting a model')
  manager.runtimes.inspect = () => assert.fail('scan executed a runtime probe')
  const revision = store.value.revision
  const inspect = await manager.scan({register:false})
  assert.deepEqual(inspect.counts,{detected:4,registerable:2,registered:0,existing:1,archived:1,unavailable:0})
  assert.equal(inspect.revision,revision)
  assert.deepEqual(inspect.added,[])
  const report = path => inspect.found.find(entry => entry.path === path)
  assert.deepEqual(report(activePath).profileIds,['pinned'])
  assert.deepEqual(report(archivedPath).archivedProfileIds,['archived-gguf'])
  assert.equal(report(hfPath).backendHint,'sglang')
  assert.equal(report(hfPath).recommendedBackend,'vllm')
  assert.equal(report(hfPath).recommendedRuntimeId,'vllm-test')
  const allocate = manager.allocateLocalModelPort.bind(manager)
  let allocations = 0
  const changeDuringAllocation = t.mock.method(manager, 'allocateLocalModelPort', async (...args) => {
    const port = await allocate(...args)
    if (++allocations === 2) store.update(value => { value.settings.startupTimeoutMs = 15000 })
    return port
  })
  try {
    await assert.rejects(manager.scan({ register: true }), { code: 'LIBRARY_REGISTRATION_CONFLICT', status: 409 })
  } finally {
    changeDuringAllocation.mock.restore()
  }
  assert.equal(allocations, 2)
  assert.equal(store.value.revision, revision + 1)
  assert.deepEqual(store.value.models, [active])
  assert.equal(manager.library.scannedAt, null)
  assert.equal(store.value.settings.startupTimeoutMs, 15000)

  const added = await manager.scan({register:true})
  assert.equal(added.counts.registered,2)
  assert.equal(added.revision,revision + 2)
  assert.deepEqual(store.value.models[0],active)
  assert.deepEqual(store.value.archivedModels[0],archived)
  assert.deepEqual(store.value.settings.pinnedModelIds,['pinned'])
  assert.deepEqual(store.value.settings.hiddenBackends,['avalon'])
  const createdModels = added.added.map(id => manager.model(id))
  const created = createdModels.find(model => model.artifactPath === hfPath)
  assert.equal(created.engineType,'vllm')
  assert.equal(created.engineRuntimeId,'vllm-test')
  assert.deepEqual(created.options,{'tensor-parallel-size':1})
  assert(createdModels.some(model => model.artifactPath === freshPath))
  assert(createdModels.every(model => model.enabled === false))
  assert.equal(new Set([...createdModels, active, archived].map(model => model.port)).size, 4)
  assert.deepEqual((await manager.scan()).added,[])
  assert.equal(store.value.revision,revision + 2)

  const previousLibrary = manager.library
  const previousScanAt = manager.scanAt
  const libraryPath = join(store.dataDir,'library.json')
  const savedSnapshot = await readFile(libraryPath,'utf8')
  const alternate = await manager.scan({roots:[other],register:false})
  assert.deepEqual(alternate.found.map(entry => entry.path),[activeAlias])
  assert.equal(alternate.revision,revision + 2)
  assert.equal(manager.library,previousLibrary)
  assert.equal(manager.scanAt,previousScanAt)
  assert.equal(await readFile(libraryPath,'utf8'),savedSnapshot)
})
