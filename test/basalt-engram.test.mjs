import { createHash } from 'node:crypto'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import test from 'node:test'
import { createBasaltEngramPreparer } from '../lib/basalt-engram.js'
import { LocalInferAssets } from '../lib/asset-management.js'

const PLE_NAME = 'per_layer_token_embd.weight'
const ALIGNMENT = 2 * 1024 * 1024
const digest = data => createHash('sha256').update(data).digest()
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b }
const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b }
const hashAt = (file, index) => file.subarray(64 + index * 128 + 80, 64 + index * 128 + 112)

function makePack() {
  const tensor = { shape: [32, 2], type: 'BF16', type_id: 30, bytes: 128, offset: 4096 }
  const meta = Buffer.from(JSON.stringify({
    gguf_kv: { 'general.architecture': 'qwen4exp' },
    tensors: { 'test.weight': { shape: [8], bytes: 8, offset: 0 }, [PLE_NAME]: tensor },
    conversions: { tensors: [{ name: PLE_NAME, src_type: 'BF16', dst_type: 'BF16' }] },
  }))
  const gguf = Buffer.alloc(4096 + 128, 0)
  gguf.fill(33, 0, 8)
  const sections = [['experts', Buffer.from([3, 4, 5])], ['gguf', gguf], ['meta', meta]]
  const end = ALIGNMENT * 3 + meta.length
  const data = Buffer.alloc(end)
  data.write('BASALTMF', 0, 'ascii')
  data.writeUInt32LE(2, 8)
  data.writeUInt32LE(sections.length, 12)
  data.writeBigUInt64LE(BigInt(end), 16)
  for (const [i, [name, section]] of sections.entries()) {
    const at = 64 + 128 * i, offset = ALIGNMENT * (i + 1)
    data.write(name, at, 'ascii')
    data.writeBigUInt64LE(BigInt(offset), at + 64)
    data.writeBigUInt64LE(BigInt(section.length), at + 72)
    digest(section).copy(data, at + 80)
    section.copy(data, offset)
  }
  return data
}

function makeSidecar(rows = 2) {
  const name = Buffer.from(PLE_NAME)
  const info = Buffer.concat([Buffer.from('GGUF'), u32(3), u64(1), u64(0), u64(name.length), name, u32(2), u64(32), u64(rows), u32(8), u64(0)])
  const tensor = Buffer.alloc(rows * 34, 87)
  return { tensor, data: Buffer.concat([info, Buffer.alloc((32 - info.length % 32) % 32), tensor]) }
}

test('Basalt preparation atomically changes the Engram bytes and caches concurrent requests', async t => {
  const root = await mkdtemp(join(tmpdir(), 'localinfer-basalt-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const artifactPath = join(root, 'base.basalt'), engramPath = join(root, 'engram.gguf')
  const original = makePack(), replacement = makeSidecar()
  await writeFile(artifactPath, original)
  await writeFile(engramPath, replacement.data)
  const prepare = createBasaltEngramPreparer(root)
  const model = { id: 'qwen4', engineType: 'basalt', artifactPath, engramPath }
  const [a, b] = await Promise.all([prepare({ model }), prepare({ model })])
  assert.equal(a.artifactPath, b.artifactPath)
  assert.ok(a.artifactPath.startsWith(join(root, 'engram-packs', model.id) + '/'))
  const file = await readFile(a.artifactPath)
  assert.deepEqual(hashAt(file, 0), hashAt(original, 0))
  assert.deepEqual(file.subarray(2 * ALIGNMENT, 2 * ALIGNMENT + 8), Buffer.alloc(8, 33))
  assert.deepEqual(file.subarray(2 * ALIGNMENT + 4096, 2 * ALIGNMENT + 4096 + 68), replacement.tensor)
  const meta = JSON.parse(file.subarray(3 * ALIGNMENT).toString('utf8'))
  assert.equal(meta.tensors[PLE_NAME].type, 'Q8_0')
  assert.equal(meta.tensors[PLE_NAME].bytes, 68)
  assert.deepEqual(await readFile(artifactPath), original)
  const invalid = join(root, 'invalid.gguf')
  await writeFile(invalid, makeSidecar(3).data)
  await assert.rejects(prepare({ model: { ...model, engramPath: invalid } }), /形状不匹配/)
  const store = { dataDir: root, value: { revision: 1, models: [model], settings: { modelRoots: [root] } } }
  const manager = { runtime: new Map() }
  const assets = new LocalInferAssets({ store, manager })
  const request = { kind: 'model', id: model.id }
  const locate = () => assets.inspect(request).assets.find(asset => asset.path === a.artifactPath)
  manager.runtime.set(model.id, { status: 'running', loadedModel: { ...model, preparedArtifactPath: a.artifactPath } })
  assert.equal(locate()?.eligible, false)
  manager.runtime.clear()
  const cached = locate()
  assert.equal(cached?.kind, 'engram-cache')
  assert.equal(cached.eligible, true)
  const assetIds = [cached.id]
  const { confirmation } = assets.inspect({ ...request, assetIds })
  const result = await assets.delete({ ...request, assetIds, confirmation: confirmation.token })
  assert.equal(result.receipt.status, 'deleted')
  assert.equal(locate(), undefined)
  assert.deepEqual(await readFile(artifactPath), original)
  assert.deepEqual(await readFile(engramPath), replacement.data)
})
