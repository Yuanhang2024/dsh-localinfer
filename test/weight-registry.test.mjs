import assert from 'node:assert/strict'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { buildRegistry, createWeightRegistry } from '../lib/weight-registry.js'

const file = (...parts) => join(tmpdir(), 'synthetic-index', ...parts)
const secret = 'private-credential-not-for-catalog'
const revision = 'c'.repeat(40), sha256 = 'a'.repeat(64), repo = 'Owner/Document-Model'
const instance = (id, artifactPath, extra) => ({ id, name: 'Same name', engineType: 'llamacpp', artifactPath,
  options: { 'api-key': secret }, env: { TOKEN: secret }, extraArgs: [secret], launchPresets: [{ script: secret }], ...extra })
const scan = (id, path, extra) => ({ id, path, kind: 'main', name: 'Same name', format: 'gguf', available: true,
  compatibleBackends: ['llamacpp', 'avalon'], architecture: 'llama', bytes: 100, totalBytes: 100, ...extra })
function job(id, filename, extra) {
  const path = file('snapshots', id)
  return { id, status: 'completed', path, provider: 'huggingface', repo, revision, importPaths: [join(path, filename)],
    sourceUrl: `https://invalid.example/${secret}`, files: [{ path: filename, size: 100, sha256, url: `https://invalid.example/${secret}` }], ...extra }
}
const rowFor = (value, id) => value.weights.find(item => item.modelIds.includes(id))
const pathFor = (value, path) => value.weights.find(item => item.locations.some(location => location.path === path))
function verifyReferences(input, value) {
  const { weights, models } = value
  assert.deepEqual(weights.flatMap(row => row.modelIds).sort(), input.models.map(row => row.id).sort())
  assert.deepEqual(models.flatMap(row => row.weightIds).sort(), weights.map(row => row.id).sort())
  for (const weight of weights) {
    assert.deepEqual(weight.modelIds, weight.locations.flatMap(row => row.modelIds).sort())
    assert.ok(models.find(model => model.id === weight.modelId).weightIds.includes(weight.id))
    for (const location of weight.locations) if ('path' in location) assert.equal(location.nodeId, 'local')
  }
  assert.doesNotMatch(JSON.stringify(value), /private-credential|https?:|api-key|launchPresets|extraArgs|sourceUrl/)
}

test('retains all configured instances, never merges by basename, architecture, tuning, title or source of a converted artifact', () => {
  const a = file('a', 'Weights.Q4_K_M.gguf'), b = file('b', 'Weights.Q4_K_M.gguf')
  const models = [instance('default', a), instance('copy', '', { modelPath: a, enabled: false }),
    instance('other', '', { sourcePath: b }), instance('converted', file('pack.ninfer'), { engineType: 'ninfer', sourcePath: a }),
    instance('template', ''), instance('unknown', ''), instance('relative', 'maybe.gguf')]
  const input = { models }, saved = structuredClone(input), view = buildRegistry(input)
  verifyReferences(input, view)
  assert.equal(view.weights.length, 6)
  assert.equal(view.models.length, 6)
  assert.deepEqual(rowFor(view, 'copy').modelIds, ['copy', 'default'])
  assert.equal(rowFor(view, 'default').quantization, 'Q4_K_M')
  assert.equal(rowFor(view, 'default').complete, null)
  assert.equal(rowFor(view, 'converted').format, 'ninfer')
  assert.equal(rowFor(view, 'relative').format, 'unknown')
  assert.deepEqual(input, saved)
  assert.deepEqual(view, buildRegistry({ models: [...models].reverse() }))
  assert.deepEqual(buildRegistry({}), { models: [], weights: [] })
})

test('uses scanned alias and shard evidence without treating a directory member or a draft as a main artifact', () => {
  const a = file('one-00001-of-00002.gguf'), b = file('one-00002-of-00002.gguf')
  const alias = file('alias.gguf'), real = file('canonical.gguf'), tokenizer = file('shared', 'tokenizer.json')
  const models = [instance('a', a), instance('b', b), instance('alias', alias), instance('real', real), instance('not-hf', tokenizer)]
  const entries = [scan('gguf-first', a, { realPath: real, aliases: [alias], files: [{ path: a }, { path: b }], totalBytes: 246,
    shards: { complete: true, expected: 2 }, sha256, compatibleBackends: ['avalon', secret] }),
  scan('gguf-missing', file('broken.gguf'), { shards: { complete: false, expected: 2 }, errors: [{ message: secret }] }),
  scan('basalt-one', file('pack.basalt'), { format: 'basalt', compatibleBackends: ['basalt'] }),
  scan('hf-one', file('dir'), { format: 'hf-directory', bindingFormat: 'mlx', files: [{ path: tokenizer }],
    config: { quantization_config: { quant_method: 'mlx' }, token: secret }, compatibleBackends: ['tensorfold'] }),
  ...['draft', 'projector', 'auxiliary'].map(kind => scan(kind, file(`${kind}.gguf`), { kind }))]
  const input = { models, library: { entries, complete: false, errors: [secret] } }
  const view = buildRegistry(input), indexed = rowFor(view, 'alias')
  verifyReferences(input, view)
  assert.equal(view.weights.length, 5)
  assert.deepEqual(indexed.modelIds, ['a', 'alias', 'b', 'real'])
  assert.equal(indexed.filename, 'one-00001-of-00002.gguf')
  assert.equal(indexed.sha256, undefined)
  assert.equal(indexed.bytes, 246)
  assert.equal(indexed.complete, true)
  assert.equal(indexed.architecture, 'llama')
  assert.deepEqual(indexed.compatibleBackends, ['avalon'])
  assert.equal(indexed.locations[0].entryId, 'gguf-first')
  assert.equal(pathFor(view, entries[1].path).complete, false)
  assert.equal(pathFor(view, entries[2].path).format, 'basalt')
  assert.equal(pathFor(view, entries[3].path).format, 'mlx')
  assert.deepEqual(pathFor(view, entries[3].path).modelIds, [])
  assert.deepEqual(view, buildRegistry({ models: [...models].reverse(), library: { entries: [...entries].reverse() } }))
})

test('projects only safe fields for SSH, endpoint, deployment and missing-node registrations', () => {
  const remotePath = '/remote/private-root/hidden-model.gguf', endpoint = { connectMode: 'endpoint', apiKey: secret,
    remoteModelId: 'hidden-model', baseUrl: 'https://private.example/v1', name: secret }
  const remote = { nodeId: 'peer', connectMode: 'managed', remoteBinding: { connection: sha256, runtimeName: secret,
    modelRoots: ['/remote/private-root'], format: 'gguf', bytes: 543 } }
  const models = [instance('api1', remotePath, endpoint), instance('api2', remotePath, endpoint),
    instance('legacy-api', remotePath, { remoteModelId: 'hidden-model' }), instance('missing-peer', remotePath, { nodeId: 'unknown-node' }),
    instance('ssh1', remotePath, remote), instance('ssh2', remotePath, remote), instance('ssh3', remotePath, { ...remote, nodeId: 'other' }),
    instance('ssh4', remotePath, { ...remote, remoteBinding: { ...remote.remoteBinding, connection: 'b'.repeat(64) } }),
    instance('proxy', remotePath, { ...endpoint, deploymentId: 'pair' }), instance('unmatched', remotePath, { ...endpoint, deploymentId: 'retired' })]
  const pin = { id: 'pair', kind: 'mia-tensorfold-tp2', tp: 2, repo, revision, version: 'v1.2.3', recipe: 'Owner/Tuning',
    recipeCommit: 'a'.repeat(40), engineCommit: 'b'.repeat(40), root: remotePath, apiKey: secret }
  const bindings = [pin, { ...pin, id: 'second' }, { ...pin, id: 'unregistered', revision: 'd'.repeat(40) },
    { ...pin, id: 'retired', tp: 3 }, { ...pin, id: 'invalid', recipeCommit: 'latest' }, null]
  const input = { models, bindings, library: { entries: [scan('remote', remotePath, { nodeId: 'peer' })] } }
  const view = buildRegistry(input)
  verifyReferences(input, view)
  assert.doesNotMatch(JSON.stringify(view), /private-root|hidden-model|private\.example|runtimeName|connection|Owner\/Tuning|apiKey|\/remote/)
  assert.ok(view.weights.every(row => row.locations.every(location => !('path' in location))))
  assert.notEqual(rowFor(view, 'api1').id, rowFor(view, 'api2').id)
  assert.deepEqual(rowFor(view, 'ssh1').locations, [{ nodeId: 'peer', complete: null, modelIds: ['ssh1', 'ssh2'] }])
  assert.equal(rowFor(view, 'ssh1').bytes, 543)
  assert.deepEqual(rowFor(view, 'proxy').deploymentIds, ['pair', 'second'])
  assert.deepEqual(view.weights.flatMap(row => row.deploymentIds ?? []).sort(), ['pair', 'second', 'unregistered'])
  assert.deepEqual(view.weights.find(row => row.deploymentIds?.includes('unregistered')).modelIds, [])
  assert.deepEqual(view, buildRegistry({ models: [...models].reverse(), bindings: [...bindings].reverse() }))
})

test('uses only completed import paths and groups exact repository origins without transferring revisions or provider authority', () => {
  const filename = 'weights.Q8_0.gguf'
  const first = job('first', filename), copy = job('copy', filename), other = job('other', filename, { revision: 'b'.repeat(40) })
  const mirror = job('mirror', filename, { provider: 'modelscope' }), nested = job('nested', `sub/${filename}`)
  const downloads = [first, copy, other, mirror, nested, job('pending', filename, { status: 'downloading' }),
    job('outside', filename, { importPaths: [file('escape.gguf')] }), job('not-listed', filename, { importPaths: [] }),
    job('not-file', filename, { importPaths: [file('snapshots', 'not-file', 'typo.gguf')] })]
  const entries = [scan('scan-copy', copy.importPaths[0])]
  const input = { models: [instance('ready', first.importPaths[0]), instance('copied', copy.importPaths[0])], library: { entries }, downloads }
  const view = buildRegistry(input), ready = rowFor(view, 'ready')
  verifyReferences(input, view)
  assert.equal(view.models.length, 2)
  assert.equal(view.weights.length, 4)
  assert.equal(ready.repo, repo)
  assert.equal(ready.revision, revision)
  assert.equal(ready.bytes, 100)
  assert.equal(ready.sha256, sha256)
  assert.deepEqual(ready.modelIds, ['copied', 'ready'])
  assert.deepEqual(ready.locations.map(location => location.entryId ?? location.downloadId), ['scan-copy', 'first'])
  assert.notEqual(ready.id, pathFor(view, other.importPaths[0]).id)
  assert.equal(pathFor(view, other.importPaths[0]).revision, other.revision)
  assert.equal(ready.modelId, pathFor(view, nested.importPaths[0]).modelId)
  assert.notEqual(ready.modelId, pathFor(view, mirror.importPaths[0]).modelId)
  assert.equal(pathFor(view, mirror.importPaths[0]).repo, undefined)
  assert.deepEqual(view, buildRegistry({ ...input, downloads: [...downloads].reverse() }))
})

test('Hub layout is a bounded single-file hint, not an origin, identity, or license to merge unrelated paths', () => {
  const root = file('hub', 'models--Owner--Document-Model'), real = join(root, 'blobs', sha256)
  const path = join(root, 'snapshots', revision, 'weight.gguf')
  const row = (p=path, r=real, other={}) => scan('entry', p, {realPath:r, files:[{path:p,realPath:r,bytes:100}], ...other})
  const hint = entry => buildRegistry({library:{entries:[entry]}}).weights[0].hubCache
  const [weight] = buildRegistry({library:{entries:[row()]}}).weights
  assert.deepEqual(weight.hubCache, {repo,revision,sha256})
  assert.equal(weight.repo, undefined); assert.equal(weight.sha256, undefined)
  assert.equal(weight.id, buildRegistry({models:[instance('existing', path)]}).weights[0].id)
  for (const invalid of [row(path, file('elsewhere','blobs',sha256)), row(path,join(root,'blobs',revision)),
    row(join(root,'snapshots','main','weight.gguf')), row(join(root,'not-snapshots',revision,'weight.gguf')),
    row(path, real, {available:false}), row(path,real,{bytes:200}),row(path,real,{shards:{expected:2}}),
    row(join(root,'snapshots',revision,'weight-00001-of-00003.gguf')), row(path,real,{files:[]})]) {
    assert.equal(hint(invalid),undefined)
  }
})

test('does not assume an unknown provider is Hugging Face or project untrusted paths and metadata', () => {
  const legacy = job('legacy', 'model.gguf', { provider: undefined })
  const input = { models: [instance('hidden', file('hf_123456789012345678', 'model.gguf'))],
    library: { entries: [scan('bad', file('hidden.gguf'), { architecture: 'https://invalid.example', quantization: '/private/directory' })] },
    downloads: [legacy, job('remote', 'model.gguf', { nodeId: 'peer' })] }
  const view = buildRegistry(input)
  verifyReferences(input, view)
  assert.equal(view.weights.length, 3)
  assert.doesNotMatch(JSON.stringify(view), /hf_123|private\/directory|Owner\/Document-Model/)
  assert.equal(pathFor(view, legacy.importPaths[0]).repo, undefined)
  assert.equal(pathFor(view, legacy.importPaths[0]).revision, undefined)
  assert.equal(pathFor(view, legacy.importPaths[0]).sha256, sha256)
})

test('does not promote an incomplete or conflicting scan, ambiguous origin or first-shard hash', () => {
  const broken = job('bad', 'bad.gguf'), changed = job('changed', 'new.gguf'), ambiguous = job('unclear', 'unclear.gguf')
  const another = { ...ambiguous, id: 'another', repo: 'Other/Model' }, split = job('split', 'split-00001-of-00002.gguf')
  const entries = [scan('failed', broken.importPaths[0], { available: false }), scan('other', changed.importPaths[0], { bytes: 101 })]
  const downloads = [broken, changed, ambiguous, another, split]
  const view = buildRegistry({ library: { entries }, downloads })
  assert.equal(view.weights.length, 4)
  for (const item of [broken, changed, ambiguous]) {
    const weight = pathFor(view, item.importPaths[0])
    assert.equal(weight.repo, undefined)
    assert.equal(weight.sha256, undefined)
    assert.equal(weight.locations[0].downloadId, undefined)
  }
  assert.equal(pathFor(view, broken.importPaths[0]).complete, false)
  const shard = pathFor(view, split.importPaths[0])
  assert.equal(shard.repo, repo)
  assert.equal(shard.sha256, undefined)
  assert.equal(shard.bytes, undefined)
})

function fixture(t) {
  const prefix = join(realpathSync(tmpdir()), 'localinfer-weights-'), root = mkdtempSync(prefix)
  const directory = join(root, 'data'), path = join(directory, 'weight-registry.json')
  t.after(() => {
    assert.equal(realpathSync(root), resolve(root))
    assert.ok(root.startsWith(prefix))
    rmSync(root, { recursive: true, force: true })
  })
  const source = job('from-history', 'primary.gguf')
  const input = { models: [instance('one', source.importPaths[0]), instance('two', file('second.gguf')), instance('three', file('third.gguf'))] }
  const open = () => createWeightRegistry({ directory })
  return { root, directory, path, source, input, open }
}

test('explicit associations and splits persist opaque display references only; discovery refresh does not alter configuration', t => {
  const { directory, path, source, input, open } = fixture(t), saved = structuredClone(input)
  const registry = open(), view = registry.snapshot(input), one = rowFor(view, 'one'), two = rowFor(view, 'two')
  assert.equal(existsSync(directory), false)
  const body = { action: 'associate', weightId: one.id, targetModelId: two.modelId, token: secret }
  const linked = registry.relate(body, input)
  assert.deepEqual(linked, open().snapshot(input))
  assert.deepEqual(rowFor(linked, 'one'), { ...one, modelId: two.modelId })
  assert.deepEqual(rowFor(linked, 'two'), two)
  verifyReferences(input, linked)
  assert.deepEqual(readdirSync(directory), ['weight-registry.json'])
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.doesNotMatch(readFileSync(path, 'utf8'), /one|two|gguf|private|api-key|token|https?:|snapshots/)
  const enriched = { ...input, downloads: [source] }
  const updated = open().snapshot(enriched)
  assert.equal(rowFor(updated, 'one').modelId, two.modelId)
  assert.equal(rowFor(updated, 'one').repo, repo)
  assert.equal(rowFor(updated, 'two').repo, undefined)
  const split = open().relate({ action: 'separate', weightId: rowFor(updated, 'one').id }, enriched)
  assert.notEqual(rowFor(split, 'one').modelId, two.modelId)
  assert.deepEqual(open().snapshot(enriched), split)
  assert.equal(open().snapshot(input).models.length, 3)
  assert.deepEqual(input, saved)
  assert.deepEqual(buildRegistry(input), view)
})

test('a repeated split does not accidentally rejoin a former display group', t => {
  const { input, open } = fixture(t), registry = open(), view = registry.snapshot(input)
  const one = rowFor(view, 'one'), two = rowFor(view, 'two'), three = rowFor(view, 'three')
  const link = (weight, target) => registry.relate({ action: 'associate', weightId: weight.id, targetModelId: target }, input)
  const split = () => registry.relate({ action: 'separate', weightId: one.id }, input)
  link(one, two.modelId)
  const first = rowFor(split(), 'one').modelId
  link(three, first)
  link(one, two.modelId)
  const final = split()
  assert.equal(final.models.length, 3)
  assert.equal(rowFor(final, 'three').modelId, first)
  assert.notEqual(rowFor(final, 'one').modelId, first)
})

test('an explicit split made without download history survives its return', t => {
  const { input, source, open } = fixture(t), enriched = { ...input, downloads: [source] }
  const initial = open().snapshot(enriched), targetModelId = rowFor(initial, 'two').modelId
  open().relate({ action: 'associate', weightId: rowFor(initial, 'one').id, targetModelId }, enriched)
  const reduced = open().snapshot(input)
  assert.equal(rowFor(reduced, 'one').modelId, targetModelId)
  const split = open().relate({ action: 'separate', weightId: rowFor(reduced, 'one').id }, input)
  const restored = open().snapshot(enriched)
  assert.equal(rowFor(restored, 'one').modelId, rowFor(split, 'one').modelId)
  assert.equal(restored.models.length, 3)
})

test('rejects stale IDs, extra fields and arbitrary actions without creating a data directory', t => {
  const { directory, input, open } = fixture(t), registry = open()
  const view = registry.snapshot(input), weightId = rowFor(view, 'one').id, targetModelId = rowFor(view, 'two').modelId
  for (const payload of [null, {}, { action: 'delete', weightId }, { action: 'associate', weightId },
    { action: 'associate', weightId, targetModelId, path: secret }, { action: 'separate', weightId, targetModelId }]) {
    assert.throws(() => registry.relate(payload, input), { status: 400 })
  }
  assert.throws(() => registry.relate({ action: 'associate', weightId, targetModelId: secret }, input), { status: 409 })
  assert.throws(() => registry.relate({ action: 'separate', weightId: secret }, input), { status: 409 })
  assert.equal(existsSync(directory), false)
})

for (const mode of ['broken', 'unknown-version', 'oversized', 'hardlink', 'symlink']) {
  test(`fails closed on ${mode} association data while retaining the full read-only inventory`, { skip: mode === 'symlink' && process.platform === 'win32' }, t => {
    const { directory, root, path, input, open } = fixture(t), other = join(root, 'unrelated.json')
    mkdirSync(directory)
    writeFileSync(other, JSON.stringify({ version: 1, links: {} }))
    if (mode === 'hardlink') linkSync(other, path)
    else if (mode === 'symlink') symlinkSync(other, path)
    else if (mode === 'broken') writeFileSync(path, secret)
    else if (mode === 'unknown-version') writeFileSync(path, JSON.stringify({ version: 2, links: {} }))
    else writeFileSync(path, ' '.repeat(2 * 1024 * 1024) + JSON.stringify({ version: 1, links: {} }))
    const before = readFileSync(path), registry = open(), { warning, ...view } = registry.snapshot(input)
    assert.ok(warning && !warning.includes(root) && !warning.includes(secret))
    assert.deepEqual(view, buildRegistry(input))
    assert.throws(() => registry.relate({ action: 'separate', weightId: view.weights[0].id }, input), { code: 'WEIGHT_REGISTRY_STORAGE', status: 409 })
    assert.deepEqual(readFileSync(path), before)
    assert.equal(readFileSync(other, 'utf8'), JSON.stringify({ version: 1, links: {} }))
  })
}
