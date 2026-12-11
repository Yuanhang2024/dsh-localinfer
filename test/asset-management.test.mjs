import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { LocalInferAssets, RUNTIME_PACKAGE_MARKER } from '../lib/asset-management.js'

const { closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } = fs

function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'localinfer-assets-'))
  assert.equal(dirname(root), realpathSync(tmpdir()))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dataDir = join(root, 'data')
  const modelRoot = join(root, 'weights')
  mkdirSync(modelRoot)
  mkdirSync(dataDir)
  const store = {
    dataDir,
    value: { revision: 1, settings: { modelRoots: [modelRoot] }, models: [], archivedModels: [], runtimes: [] },
    update(change) {
      const next = structuredClone(this.value)
      change(next)
      next.revision++
      this.value = next
      return next
    },
  }
  const logs = []
  const manager = {
    runtime: new Map(), conversions: new Map(), library: { entries: [] },
    artifactCache: new Map([['stale', true]]),
    serial: async fn => fn(), runtimes: { serial: async fn => fn() },
    log: (_, text) => logs.push(text), emit() {},
  }
  const runtimeImportsPath = join(root, 'staged-runtime', 'runtime-imports.json')
  const assets = new LocalInferAssets({ store, manager, runtimeImportsPath })
  const file = (path, text = 'placeholder weight bytes') => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
    return path
  }
  const model = (id, path, extra = {}) => {
    const profile = { id, name: id, artifactPath: path, sourcePath: path, modelPath: path, options: {}, extraArgs: [], ...extra }
    store.value.models.push(profile)
    return profile
  }
  const pkg = (id = 'candidate-runtime', { mark = true, executable = 'bin/llama-server', packagePath, archives = [{ name: 'runtime.tar.gz', sha256: 'a'.repeat(64) }] } = {}) => {
    const path = packagePath ?? join(dataDir, 'runtime-packages', id)
    const runtimePath = file(join(path, executable), '#!/bin/sh\nexit 0\n')
    const library = file(join(path, 'lib', 'libggml.so'))
    const signature = statSync(runtimePath)
    const runtime = {
      id, name: id, backendId: 'llamacpp', path: runtimePath, status: 'ready', cliValidated: true,
      file: { realPath: runtimePath, device: signature.dev, inode: signature.ino, size: signature.size, mtimeMs: signature.mtimeMs, ctimeMs: signature.ctimeMs },
    }
    store.value.runtimes.push(runtime)
    const markerPath = join(path, RUNTIME_PACKAGE_MARKER)
    const marker = { schemaVersion: 1, type: 'localinfer-runtime-package', id, backendId: runtime.backendId, executableRelativePath: executable, version: '1.0', archives }
    if (mark) file(markerPath, JSON.stringify(marker))
    return { path, runtime, runtimePath, library, markerPath, marker }
  }
  return { root, dataDir, modelRoot, store, manager, assets, logs, file, model, pkg }
}

function confirmed(assets, kind, id, select = rows => rows.filter(row => row.eligible)) {
  const initial = assets.inspect({ kind, id })
  assert.ok(!initial.confirmation)
  const selection = select(initial.assets)
  assert.ok(selection.length, JSON.stringify(initial))
  const assetIds = selection.map(row => row.id)
  const verified = assets.inspect({ kind, id, assetIds })
  assert.ok(verified.confirmation)
  assert.deepEqual(verified.confirmation.assetIds, assetIds.toSorted())
  assert.ok(Date.parse(verified.confirmation.expiresAt) > Date.now())
  return { kind, id, assetIds, confirmation: verified.confirmation.token }
}

const hasCode = code => error => error.code === code && Number.isInteger(error.status)

test('catalog deletes one selected main weight and archives its configuration by default', async t => {
  const { assets, file, model, modelRoot, store, manager, logs } = fixture(t)
  const weights = file(join(modelRoot, 'bonsai.basalt'), 'five!')
  const spare = file(join(modelRoot, 'bonsai-source.gguf'))
  const other = file(join(modelRoot, 'unrelated.basalt'))
  model('bonsai', weights, { sourcePath: spare })
  const opened = assets.inspect({ kind: 'model', id: 'bonsai', action: 'inspect' })
  assert.equal(opened.assets.length, 2)
  const { id, ...weightInfo } = opened.assets.find(row => row.path === weights)
  assert.match(id, /^asset-[a-f0-9]{32}$/)
  assert.deepEqual(weightInfo, { path: weights, kind: 'weight', bytes: 5, exists: true, eligible: true, reason: null })
  const request = confirmed(assets, 'model', 'bonsai', rows => rows.filter(row => row.path === weights))
  const response = await assets.delete({ ...request, action: 'delete' })
  assert.equal(response.receipt.status, 'deleted')
  assert.equal(response.receipt.items.length, 1)
  assert.equal(response.receipt.items[0].path, weights)
  assert.equal(response.assets.find(row => row.path === weights).exists, false)
  assert.equal(existsSync(spare) && existsSync(other), true)
  assert.deepEqual(store.value.models, [])
  assert.equal(store.value.archivedModels[0].artifactPath, weights)
  assert.deepEqual(store.value.archivedModels[0].archiveEvidence.deletedPaths, [weights])
  assert.deepEqual(response.receipt.profiles, [{ id: 'bonsai', name: 'bonsai', action: 'archived' }])
  assert.equal(store.value.revision, 2)
  assert.equal(manager.artifactCache.size, 0)
  assert.ok(logs.some(line => line.includes(response.receipt.id) && line.includes(weights)))
  await assert.rejects(assets.delete(request), hasCode('ASSET_CONFIRMATION_STALE'))
})

test('a remote model lists its registered paths without treating a matching local path as its file', t => {
  const { assets, file, model, modelRoot } = fixture(t)
  const local = file(join(modelRoot, 'same-name.gguf'))
  const enginePath = '/srv/engines/llama-server'
  model('remote-model', local, { nodeId: 'peer', enginePath, remoteBinding: { bytes: 123456 } })
  const { assets: rows } = assets.inspect({ kind: 'model', id: 'remote-model' })
  assert.deepEqual(rows.map(({ path, exists, bytes, eligible }) => ({ path, exists, bytes, eligible })), [
    { path: local, exists: null, bytes: 123456, eligible: false },
    { path: enginePath, exists: null, bytes: null, eligible: false },
  ])
  assert.throws(() => assets.inspect({ kind: 'model', id: 'remote-model', assetIds: [rows[0].id] }), hasCode('ASSET_NOT_ELIGIBLE'))
  assert(existsSync(local))
})

test('confirmation rejects wrong IDs, extra fields, overlong selections and changed files', async t => {
  const { assets, file, model, modelRoot } = fixture(t)
  const weight = file(join(modelRoot, 'bonsai.gguf'))
  const other = file(join(modelRoot, 'other.gguf'))
  model('bonsai', weight, { sourcePath: other })
  const first = confirmed(assets, 'model', 'bonsai', rows => rows.filter(row => row.path === weight))
  const secondId = assets.inspect({ kind: 'model', id: 'bonsai' }).assets.find(row => row.path === other).id
  await assert.rejects(assets.delete({ ...first, assetIds: [secondId] }), hasCode('ASSET_CONFIRMATION_STALE'))
  await assert.rejects(assets.delete(first), hasCode('ASSET_CONFIRMATION_STALE'))
  const next = confirmed(assets, 'model', 'bonsai')
  assert.throws(() => assets.inspect({ kind: 'model', id: 'bonsai', path: weight }), hasCode('INVALID_ASSET_REQUEST'))
  assert.throws(() => assets.inspect({ kind: 'model', id: 'bonsai', assetIds: Array(257).fill(secondId) }), hasCode('INVALID_ASSET_SELECTION'))
  assert.throws(() => assets.inspect({ kind: 'model', id: 'bonsai', assetIds: [secondId, secondId] }), hasCode('INVALID_ASSET_SELECTION'))
  assert.throws(() => assets.inspect({ kind: 'model', id: 'bonsai', assetIds: ['asset-' + 'c'.repeat(32)] }), hasCode('ASSET_NOT_ELIGIBLE'))
  await assert.rejects(assets.delete({ ...next, confirmation: undefined }), hasCode('ASSET_CONFIRMATION_REQUIRED'))
  const renamed = join(modelRoot, 'old.gguf')
  assert.equal(dirname(weight), modelRoot)
  renameSync(weight, renamed)
  file(weight, 'replacement version')
  await assert.rejects(assets.delete(next), hasCode('ASSET_CONFIRMATION_STALE'))
  assert.equal(readFileSync(weight, 'utf8'), 'replacement version')
  assert.ok(existsSync(other) && existsSync(renamed))
})

test('missing candidates stay visible and an expired or stale config cannot authorize deletion', async t => {
  const { assets, file, model, modelRoot, store } = fixture(t)
  const weight = file(join(modelRoot, 'bonsai.gguf'))
  const missing = join(modelRoot, 'missing.gguf')
  model('bonsai', weight, { sourcePath: missing })
  const view = assets.inspect({ kind: 'model', id: 'bonsai' })
  assert.equal(view.assets.find(row => row.path === missing).exists, false)
  assert.equal(view.assets.find(row => row.path === missing).eligible, false)
  const first = confirmed(assets, 'model', 'bonsai')
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + 91_000)
  await assert.rejects(assets.delete(first), hasCode('ASSET_CONFIRMATION_STALE'))
  t.mock.restoreAll()
  const second = confirmed(assets, 'model', 'bonsai')
  store.update(value => value.settings.modelRoots = [])
  await assert.rejects(assets.delete(second), hasCode('ASSET_CONFIRMATION_STALE'))
  assert.ok(existsSync(weight))
})

test('model candidates never escape roots through links, loose prefixes or hard links', t => {
  const { assets, file, model, modelRoot, root } = fixture(t)
  const outside = file(join(root, 'weights-other', 'escaped.gguf'))
  const linked = join(modelRoot, 'link.gguf'), hard = join(modelRoot, 'hard.gguf')
  symlinkSync(outside, linked)
  linkSync(outside, hard)
  symlinkSync(dirname(outside), join(modelRoot, 'nested-link'))
  model('outside', outside)
  model('links', linked, { sourcePath: join(modelRoot, 'nested-link', 'escaped.gguf'), draftPath: hard })
  const normalized = file(join(modelRoot, 'another.gguf'))
  model('ambiguous', `${modelRoot}/nested-link/../another.gguf`)
  assert.equal(assets.inspect({ kind: 'model', id: 'ambiguous' }).assets.length, 0)
  assert.ok(existsSync(normalized))
  for (const id of ['outside', 'links']) {
    const view = assets.inspect({ kind: 'model', id })
    assert.ok(view.assets.length)
    assert.ok(view.assets.every(row => row.exists && !row.eligible && row.reason))
    assert.throws(() => assets.inspect({ kind: 'model', id, assetIds: [view.assets[0].id] }), hasCode('ASSET_NOT_ELIGIBLE'))
  }
  assert.ok(existsSync(outside))
})

test('inventories bounded GGUF shards and preserves unselected or unrelated files', async t => {
  const { assets, file, model, modelRoot } = fixture(t)
  const first = file(join(modelRoot, 'solo-00001-of-00003.gguf'))
  const second = file(join(modelRoot, 'solo-00002-of-00003.gguf'))
  const missing = join(modelRoot, 'solo-00003-of-00003.gguf')
  const unrelated = file(join(modelRoot, 'other-00002-of-00003.gguf'))
  model('solo', first)
  const view = assets.inspect({ kind: 'model', id: 'solo' })
  assert.deepEqual(view.assets.map(row => row.path), [first, second, missing])
  assert.ok(view.assets.every(row => row.kind === 'shard'))
  const request = confirmed(assets, 'model', 'solo', rows => rows.filter(row => row.path === second))
  const { receipt } = await assets.delete(request)
  assert.equal(receipt.status, 'deleted')
  assert.ok(!existsSync(second) && existsSync(first) && existsSync(unrelated))
  const huge = file(join(modelRoot, 'absurd-00001-of-10000.gguf'))
  model('oversized', huge)
  assert.ok(assets.inspect({ kind: 'model', id: 'oversized' }).assets.every(row => !row.eligible))
})

test('inventories only safetensors declared by an HF snapshot and rejects path traversal', async t => {
  const { assets, file, model, modelRoot, root } = fixture(t)
  const snapshot = join(modelRoot, 'snapshot'), shard = file(join(snapshot, 'sub', 'one.safetensors'))
  const second = file(join(snapshot, 'two.safetensors'))
  const config = file(join(snapshot, 'config.json'), JSON.stringify({ model_type: 'qwen' }))
  const index = file(join(snapshot, 'model.safetensors.index.json'), JSON.stringify({ weight_map: { first: 'sub/one.safetensors', duplicate: 'sub/one.safetensors', second: 'two.safetensors' } }))
  const card = file(join(snapshot, 'README.md'))
  const untracked = file(join(snapshot, 'untracked.safetensors'))
  model('hf', snapshot)
  const request = confirmed(assets, 'model', 'hf')
  assert.equal(request.assetIds.length, 2)
  assert.equal((await assets.delete(request)).receipt.status, 'deleted')
  assert.ok(!existsSync(shard) && !existsSync(second))
  for (const path of [config, index, card, untracked]) assert.ok(existsSync(path))
  const outside = file(join(root, 'escape.safetensors'))
  file(index, JSON.stringify({ weight_map: { one: '../../escape.safetensors' } }))
  const view = assets.inspect({ kind: 'model', id: 'hf' })
  assert.equal(view.assets.length, 0)
  assert.ok(view.reason && existsSync(outside))
})

test('a safetensors file named through another snapshot remains shared', t => {
  const { assets, file, model, modelRoot, root } = fixture(t)
  const blob = file(join(modelRoot, 'blob.safetensors'))
  const snapshot = join(root, 'snapshot')
  file(join(snapshot, 'config.json'), JSON.stringify({ model_type: 'qwen' }))
  file(join(snapshot, 'model.safetensors.index.json'), JSON.stringify({ weight_map: { one: 'alias.safetensors' } }))
  symlinkSync(blob, join(snapshot, 'alias.safetensors'))
  model('blob', blob)
  model('snapshot', snapshot, { engineType: 'vllm', enabled: false })
  assert.match(assets.inspect({ kind: 'model', id: 'blob' }).assets[0].reason, /引用/)
  assert.ok(existsSync(blob))
})

test('Ninfer v3 directory lists declared shards without deleting arbitrary sibling files', async t => {
  const { assets, file, model, modelRoot } = fixture(t)
  const main = join(modelRoot, 'solo.ninfer')
  const part = file(join(modelRoot, 'solo.ninfer.part001'))
  const unused = file(join(modelRoot, 'solo.ninfer.part002'))
  const directory = Buffer.from(JSON.stringify({ files: [{ payload_bytes: 1 }, { path: 'solo.ninfer.part001', payload_bytes: 1 }], components: { text: {} } }))
  const header = Buffer.alloc(32)
  Buffer.from([78, 73, 78, 70, 69, 82, 0, 3]).copy(header)
  header.writeBigUInt64LE(BigInt(directory.length), 8)
  file(main, Buffer.concat([header, directory]))
  model('solo', main)
  const view = assets.inspect({ kind: 'model', id: 'solo' })
  assert.deepEqual(view.assets.map(row => row.path), [main, part])
  const request = confirmed(assets, 'model', 'solo', rows => rows.filter(row => row.path === part))
  assert.equal((await assets.delete(request)).receipt.status, 'deleted')
  assert.ok(existsSync(main) && !existsSync(part) && existsSync(unused))
})

test('protects the named HDD model families, protected paths, library aliases and deployment symlink targets', t => {
  const { assets, file, model, modelRoot, root, manager } = fixture(t)
  const families = ['GLM-5_3 Flash', 'DeepSeek V4.1 Flash-1017', 'Qwen3.8 Flash Next']
  for (const [index, name] of families.entries()) {
    const id = 'variant-' + index
    model(id, file(join(modelRoot, `${id}.gguf`)), { name })
    assert.match(assets.inspect({ kind: 'model', id }).assets[0].reason, /保护/)
  }
  const alias = file(join(modelRoot, 'generic.gguf'))
  manager.library.entries.push({ name: 'glm_5_3', path: join(root, 'other-root', 'layout'), files: [{ path: alias }] })
  model('generic', alias)
  assert.match(assets.inspect({ kind: 'model', id: 'generic' }).assets[0].reason, /保护/)
  const shard = file(join(modelRoot, 'generic-blob.safetensors'))
  const checkpoint = join(root, 'checkpoint'), linked = join(checkpoint, 'model.safetensors')
  mkdirSync(checkpoint)
  symlinkSync(shard, linked)
  manager.deployments = { plan: () => ({ models: [], downloadAssets: [{ downloadRoot: checkpoint, files: [{ path: 'model.safetensors' }] }] }) }
  model('blob', shard)
  assert.match(assets.inspect({ kind: 'model', id: 'blob' }).assets[0].reason, /部署/)
})

test('shared Engram, saved presets and active loaded snapshots survive deletion confirmations', async t => {
  const { assets, file, model, modelRoot, manager, store } = fixture(t)
  const primary = file(join(modelRoot, 'solo.gguf'))
  const engram = file(join(modelRoot, 'table.gguf'))
  const alias = join(modelRoot, 'table-link.gguf')
  symlinkSync(engram, alias)
  const selected = model('solo', primary, { engramPath: engram })
  const other = model('other', file(join(modelRoot, 'other.gguf')), { extraArgs: [`--ple=${alias}`] })
  let view = assets.inspect({ kind: 'model', id: 'solo' })
  assert.match(view.assets.find(row => row.kind === 'engram').reason, /引用/)
  const pending = confirmed(assets, 'model', 'solo')
  selected.launchPresets = [{ name: 'keep', patch: { artifactPath: primary } }]
  await assert.rejects(assets.delete(pending), hasCode('ASSET_NOT_ELIGIBLE'))
  selected.launchPresets = []
  manager.runtime.set(other.id, { status: 'running', loadedModel: { ...other, artifactPath: primary }, inflight: 1 })
  view = assets.inspect({ kind: 'model', id: 'solo' })
  assert.match(view.assets.find(row => row.path === primary).reason, /使用/)
  manager.runtime.clear()
  store.value.archivedModels.push({ id: 'cold-profile', draftPath: primary })
  view = assets.inspect({ kind: 'model', id: 'solo' })
  assert.match(view.assets.find(row => row.path === primary).reason, /引用/)
  assert.ok(existsSync(primary) && existsSync(engram))
})

test('shared model files require a reviewed reference list and recheck active users before deletion', async t => {
  const { assets, file, model, modelRoot, manager, store } = fixture(t)
  const weight = file(join(modelRoot, 'shared.gguf'))
  const spare = file(join(modelRoot, 'spare.gguf'))
  const llama = model('llama', weight, { engineType: 'llamacpp' })
  const ninfer = model('native', weight, { engineType: 'ninfer', name: 'Native profile' })
  const request = { kind: 'model', id: llama.id }
  const initial = assets.inspect(request).assets[0]
  assert.equal(initial.eligible, false)
  assert.equal(initial.canConfirmShared, true)
  assert.deepEqual(initial.sharedReferences, [{ type: 'model', name: 'Native profile', id: ninfer.id, engineType: 'ninfer' }])
  const selection = { ...request, assetIds: [initial.id] }
  assert.throws(() => assets.inspect(selection), hasCode('ASSET_NOT_ELIGIBLE'))
  const review = () => {
    const { confirmation } = assets.inspect({ ...selection, includeShared: true })
    assert.equal(confirmation.configAction, 'archive')
    assert.deepEqual(confirmation.affectedModels.map(model => model.id), ['llama', 'native'])
    return { ...selection, confirmation: confirmation.token }
  }
  const activeReview = review()
  manager.runtime.set(ninfer.id, { status: 'running', loadedModel: ninfer })
  const blocked = assets.inspect(request).assets[0]
  assert.match(blocked.reason, /正在使用/)
  assert.equal(blocked.canConfirmShared, undefined)
  await assert.rejects(assets.delete(activeReview), hasCode('ASSET_NOT_ELIGIBLE'))
  manager.runtime.clear()
  const oldReview = review()
  store.value.archivedModels.push({ id: 'old-native', name: 'Archived configuration', artifactPath: weight })
  await assert.rejects(assets.delete(oldReview), hasCode('ASSET_CONFIRMATION_STALE'))
  assert.ok(existsSync(weight))
  assert.equal((await assets.delete(review())).receipt.status, 'deleted')
  assert.ok(!existsSync(weight) && existsSync(spare))
  assert.deepEqual(store.value.models, [])
  assert.deepEqual(store.value.archivedModels.map(row => row.id), ['old-native', 'llama', 'native'])
  assert.ok(store.value.archivedModels.every(row => row.artifactPath === weight))
})

test('explicit configuration deletion removes shared main profiles and preserves a usable source-only reference', async t => {
  const { assets, file, model, modelRoot, store } = fixture(t)
  const weight = file(join(modelRoot, 'shared-main.gguf'))
  const alternate = file(join(modelRoot, 'different-main.gguf'))
  model('llama', weight, { engineType: 'llamacpp' })
  model('native', weight, { engineType: 'ninfer' })
  model('standalone', alternate, { engineType: 'llamacpp', sourcePath: weight })
  store.value.settings.pinnedModelIds = ['llama', 'standalone', 'native']
  const request = { kind: 'model', id: 'llama' }
  const { assets: rows } = assets.inspect(request)
  const selection = { ...request, assetIds: rows.map(row => row.id) }
  const { confirmation } = assets.inspect({ ...selection, includeShared: true, configAction: 'delete' })
  assert.equal(confirmation.configAction, 'delete')
  assert.deepEqual(confirmation.affectedModels.map(row => row.id), ['llama', 'native'])
  await assert.rejects(assets.delete({ ...selection, configAction: 'archive', confirmation: confirmation.token }), hasCode('INVALID_ASSET_REQUEST'))
  const { receipt } = await assets.delete({ ...selection, confirmation: confirmation.token })
  assert.equal(receipt.status, 'deleted')
  assert.deepEqual(receipt.profiles, ['llama', 'native'].map(id => ({ id, name: id, action: 'deleted' })))
  assert.deepEqual(store.value.models.map(row => row.id), ['standalone'])
  assert.deepEqual(store.value.archivedModels, [])
  assert.deepEqual(store.value.settings.pinnedModelIds, ['standalone'])
  assert.ok(!existsSync(weight) && existsSync(alternate))
})

test('owned jobs and open external-style file descriptors block the exact path', t => {
  const { assets, file, model, modelRoot, manager } = fixture(t)
  const primary = file(join(modelRoot, 'solo.gguf'))
  model('solo', primary)
  const current = () => assets.inspect({ kind: 'model', id: 'solo' }).assets[0]
  manager.conversions.set('solo', { child: {} })
  assert.match(current().reason, /使用/)
  manager.conversions.clear()
  const fd = openSync(primary, 'r')
  try { assert.match(current().reason, /使用/) } finally { closeSync(fd) }
  assert.equal(current().eligible, true)
})

test('valid marked package delete removes only documented package and makes its registry record unavailable', async t => {
  const { assets, pkg, file, store, logs } = fixture(t)
  const runtime = pkg()
  symlinkSync('lib', join(runtime.path, 'lib64'))
  file(join(runtime.path, 'docs', 'qwen38-flash-next.md'), 'Runtime documentation')
  const other = file(join(dirname(runtime.path), 'another-version', 'keep'))
  const inspected = assets.inspect({ kind: 'runtime', id: runtime.runtime.id })
  assert.deepEqual(inspected.assets.map(({ kind, path, eligible }) => ({ kind, path, eligible })), [{ kind: 'runtime-package', path: runtime.path, eligible: true }])
  assert.ok(inspected.assets[0].bytes >= statSync(runtime.runtimePath).size)
  const request = confirmed(assets, 'runtime', runtime.runtime.id)
  const response = await assets.delete(request)
  assert.equal(response.receipt.status, 'deleted')
  assert.equal(response.receipt.items[0].path, runtime.path)
  assert.ok(!existsSync(runtime.path) && existsSync(other))
  assert.equal(store.value.runtimes[0].status, 'unavailable')
  assert.ok(logs.some(line => line.includes(response.receipt.id)))
})

test('resolves a staged package from its registry ID and executable path', t => {
  const { assets, pkg, root, manager } = fixture(t)
  manager.deployments = { root, plan: () => ({ models: [] }) }
  const staged = pkg('staged-lmstudio', {
    packagePath: join(root, 'staged-runtime', 'version-pinned-lmstudio'),
    archives: [],
  })
  const { assets: inspected } = assets.inspect({ kind: 'runtime', id: staged.runtime.id })
  assert.equal(inspected[0].kind, 'runtime-package')
  assert.equal(inspected[0].path, staged.path)
  assert.equal(inspected[0].eligible, true)
})

test('rejects unmarked, mismatched, changed or externally linked runtime packages', async t => {
  const { assets, pkg, file, root } = fixture(t)
  const unmarked = pkg('unmarked', { mark: false })
  const badMarker = pkg('bad-marker')
  file(badMarker.markerPath, JSON.stringify({ ...badMarker.marker, executableRelativePath: '../elsewhere' }))
  const linked = pkg('linked')
  const outside = file(join(root, 'outside', 'keep'))
  symlinkSync(outside, join(linked.path, 'external-link'))
  for (const { runtime } of [unmarked, badMarker, linked]) {
    const view = assets.inspect({ kind: 'runtime', id: runtime.id })
    assert.equal(view.assets[0].eligible, false, JSON.stringify(view))
  }
  const changed = pkg('changed')
  const request = confirmed(assets, 'runtime', 'changed')
  const newFile = file(join(changed.path, 'new-library.so'))
  await assert.rejects(assets.delete(request), hasCode('ASSET_CONFIRMATION_STALE'))
  assert.ok(existsSync(changed.runtimePath) && existsSync(newFile) && existsSync(outside))
})

test('runtime package is protected by default engines, preset bindings and active runtime snapshots', t => {
  const { assets, pkg, file, model, modelRoot, store, manager } = fixture(t)
  const { runtime, runtimePath } = pkg()
  const primary = file(join(modelRoot, 'solo.gguf'))
  const profile = model('solo', primary)
  const inspect = () => assets.inspect({ kind: 'runtime', id: runtime.id }).assets[0]
  store.value.settings.llamaEnginePath = runtimePath
  assert.match(inspect().reason, /引用/)
  delete store.value.settings.llamaEnginePath
  profile.launchPresets = [{ name: 'bound', patch: { engineRuntimeId: runtime.id } }]
  assert.match(inspect().reason, /引用/)
  delete profile.launchPresets
  manager.runtime.set(profile.id, { status: 'running', loadedModel: { ...profile, resolvedRuntime: { id: runtime.id, path: runtimePath } } })
  assert.match(inspect().reason, /使用/)
  assert.ok(existsSync(runtimePath))
})

test('reports per-file partial failure without claiming a failed unlink deleted anything', async t => {
  const { assets, file, model, modelRoot } = fixture(t)
  const works = file(join(modelRoot, 'works.gguf'))
  const broken = file(join(modelRoot, 'broken.gguf'))
  model('solo', works, { sourcePath: broken })
  const request = confirmed(assets, 'model', 'solo')
  const unlinkSync = fs.unlinkSync
  t.mock.method(fs, 'unlinkSync', path => {
    if (path.endsWith('/broken.gguf')) throw Object.assign(new Error('Fixture unlink denied'), { code: 'EACCES' })
    return unlinkSync(path)
  })
  syncBuiltinESMExports()
  try {
    const { receipt } = await assets.delete(request)
    assert.equal(receipt.status, 'partial')
    assert.equal(receipt.items.find(row => row.path === works).status, 'deleted')
    assert.equal(receipt.items.find(row => row.path === broken).status, 'failed')
    assert.match(receipt.items.find(row => row.path === broken).reason, /EACCES/)
    assert.ok(existsSync(broken) && !existsSync(works))
  } finally { t.mock.restoreAll(); syncBuiltinESMExports() }
})

test('a partial runtime package stays unavailable and allows a new explicit confirmation for the remaining files', async t => {
  const { assets, pkg, store } = fixture(t)
  const runtime = pkg()
  const request = confirmed(assets, 'runtime', runtime.runtime.id)
  const unlinkSync = fs.unlinkSync
  t.mock.method(fs, 'unlinkSync', path => {
    if (path.endsWith('/libggml.so')) throw Object.assign(new Error('Fixture unlink denied'), { code: 'EACCES' })
    return unlinkSync(path)
  })
  syncBuiltinESMExports()
  try {
    const { receipt } = await assets.delete(request)
    assert.equal(receipt.status, 'partial')
    assert.equal(receipt.items[0].status, 'failed')
    assert.ok(!existsSync(runtime.runtimePath) && existsSync(runtime.library) && existsSync(runtime.markerPath))
    assert.equal(store.value.runtimes[0].status, 'unavailable')
  } finally { t.mock.restoreAll(); syncBuiltinESMExports() }
  const followup = confirmed(assets, 'runtime', runtime.runtime.id)
  assert.equal((await assets.delete(followup)).receipt.status, 'deleted')
  assert.ok(!existsSync(runtime.path))
})
