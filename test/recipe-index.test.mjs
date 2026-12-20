import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { linkSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { matchesRecipe } from '../lib/deployment-planner.js'
import { createMarketProvider } from '../lib/market-provider.js'
import { createRecipeIndex } from '../lib/recipe-index.js'
import { attachRecipeLock, installedRecipes } from '../lib/recipe-lock.js'
import { createWeightRegistry } from '../lib/weight-registry.js'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const recipe = (id, match, version = '1.0.0') => ({ id, title: 'GGUF', version, format: 'gguf', backendId: 'llamacpp',
  ...(match && { match }), presets: [{ id: 'fast', title: 'Fast', options: { parallel: 1 } }] })
const model = (id, modelPath) => ({ id, modelPath, engineType: 'llamacpp', options: { 'api-key': 'private-value' } })
const entry = (id, path) => ({ id, path, kind: 'main', format: 'gguf', architecture: 'llama', available: true, bytes: 123 })
const owner = (state, id) => state.snapshot.weights.find(row => row.modelIds.includes(id))

// Independent RC1 projection using fresh readers, never the index under test.
function check(directory, { input, enabled, generation, revision, downloadWarning }, { snapshot, summary, detail }) {
  const { models, weights, warning: assetWarning } = createWeightRegistry({ directory }).snapshot(input)
  const market = enabled ? createMarketProvider({ directory }).snapshot() : { recipes: [], sources: [] }
  const recipes = market.recipes.map(row => ({ ...row, key: digest(row) }))
  const mapped = weights.map(row => ({ ...row, deploymentIds: row.deploymentIds ?? [],
    recipeKeys: row.deploymentIds?.length ? [] : recipes.filter(recipe => matchesRecipe(row, recipe)).map(recipe => recipe.key) }))
  const installed = installedRecipes(input.models, mapped, recipes)
  const token = digest([generation, revision, models, weights, market.sources, recipes.map(row => row.key)])
  const warning = [assetWarning, market.warning, downloadWarning && '下载任务记录异常，请在下载管理中核对。 / Review download history.'].filter(Boolean).join(' · ')
  assert.deepEqual(snapshot, { enabled, revision, token, models, weights: mapped, sources: market.sources,
    recipes, installed, ...(warning ? { warning } : {}) })
  assert.deepEqual(summary, { lazy: true, enabled, revision, token, counts: { models: models.length, weights: mapped.length,
    recipes: recipes.length, installed: installed.length, updates: installed.filter(row => row.updateKey).length },
    shortcuts: mapped.flatMap(row => row.modelIds.map(id => [id, row.id, !!row.recipeKeys.length])), ...(warning ? { warning } : {}) })
  const { matchSets, weights: compact, ...rest } = detail
  assert.equal(new Set(matchSets.map(set => set.join(','))).size, matchSets.length)
  const restored = compact.map(({ matchSet, ...row }) => {
    assert.ok(!('recipeKeys' in row) && Number.isInteger(matchSet) && matchSets[matchSet])
    return { ...row, recipeKeys: matchSets[matchSet].map(i => { assert.ok(Number.isInteger(i)); return detail.recipes[i].key }) }
  })
  assert.deepEqual({ ...rest, weights: restored }, snapshot)
  assert.doesNotMatch(JSON.stringify(snapshot), /private-value/)
}

function fixture(t) {
  const prefix = join(realpathSync(tmpdir()), 'localinfer-index-'), directory = mkdtempSync(prefix)
  t.after(() => {
    assert.equal(realpathSync(directory), directory)
    assert.ok(directory.startsWith(prefix))
    rmSync(directory, { recursive: true, force: true })
  })
  const registry = createWeightRegistry({ directory }), provider = createMarketProvider({ directory })
  const index = createRecipeIndex({ registry, provider })
  const input = { models: [], library: { entries: [] }, bindings: [], downloads: [] }
  const request = { input, enabled: true, generation: 'initial', revision: 1, downloadWarning: false }
  const read = () => {
    const state = index(request)
    check(directory, request, state)
    assert.equal(index(structuredClone(request)), state, 'equivalent new rows reuse the last generation')
    return state
  }
  const publish = recipes => createMarketProvider({ directory }).change({ action: 'import', label: 'Fixture',
    catalog: { formatVersion: 2, recipes } })
  return { directory, registry, provider, input, request, publish, read }
}

test('dense generic matches share one immutable key list and one wire set without scanning or retaining caller rows', async t => {
  const { directory, input, request, read, registry, provider, publish } = fixture(t)
  assert.deepEqual(read().detail.matchSets, [])
  await publish(Array.from({ length: 97 }, (_, i) => recipe(`sample-${i}`, i % 2 ? {} : undefined)))
  for (let i = 0; i < 64; i++) {
    const path = join(directory, `not-on-disk-${i}.gguf`)
    input.models.push(model(`m${i}`, path))
    input.library.entries.push(entry(`scan${i}`, path))
  }
  const before = structuredClone(input), first = read()
  assert.equal(first.detail.matchSets.length, 1)
  assert.equal(first.detail.matchSets[0].length, 98)
  assert.ok(first.snapshot.weights.every(row => row.recipeKeys === first.snapshot.weights[0].recipeKeys))
  assert.deepEqual(readdirSync(directory), ['market-sources.json'])
  for (const change of [() => { first.summary.token = 'forged' }, () => first.summary.shortcuts[0].pop(),
    () => { first.snapshot.recipes[0].presets[0].options.parallel = 12 }, () => first.snapshot.weights[0].recipeKeys.pop(),
    () => first.detail.matchSets[0].pop(), () => { first.detail.weights[0].locations[0].path = 'forged' },
    () => { provider.view().sources[0].label = 'forged' }, () => registry.view(input).models[0].weightIds.pop()]) {
    assert.throws(change, TypeError)
  }
  provider.snapshot().recipes.pop()
  registry.snapshot(input).weights[0].locations.pop()
  assert.deepEqual(input, before)
  assert.equal(read(), first)
  input.models[0].options.parallel = 2
  assert.equal(read(), first)
  request.revision++
  const next = read()
  assert.notEqual(next.summary.token, first.summary.token)
  assert.equal(next.snapshot.weights, first.snapshot.weights)
  request.generation = 'renewed'
  assert.notEqual(read().summary.token, next.summary.token)
  request.enabled = false
  const disabled = read()
  assert.ok(disabled.summary.shortcuts.every(([, , has]) => has === false))
  assert.deepEqual(disabled.detail.matchSets, [[]])
})

test('in-place evidence edits update matching rows, source identity, deployment shortcuts and scan aliases', async t => {
  const { directory, input, read, publish } = fixture(t)
  const repo = 'Example/Weights', revision = 'a'.repeat(40), sha256 = 'e'.repeat(64), filename = 'one.gguf'
  const path = join(directory, filename), alias = join(directory, 'alias.gguf'), other = join(directory, 'other.gguf')
  await publish([recipe('llama', { architecture: 'llama' }), recipe('generic'), recipe('exact', { filename, repo, revision, sha256 }),
    recipe('repo', { repo }), recipe('both', { filename, architecture: 'llama' }), recipe('digest', { sha256 })])
  input.library.entries = [entry('one', path), entry('two', other)]
  input.models = [model('one', path), model('two', other), model('alias', alias), { id: 'pair', deploymentId: 'multi' }]
  const initial = read()
  input.library.entries[0].architecture = 'changed'
  const changed = read()
  assert.notEqual(initial.summary.token, changed.summary.token)
  assert.equal(owner(changed, 'one').recipeKeys.length, owner(initial, 'one').recipeKeys.length - 2)
  assert.equal(owner(changed, 'two'), owner(initial, 'two'))
  input.library.entries[0].aliases = [alias]
  assert.deepEqual(owner(read(), 'one').modelIds, ['alias', 'one'])
  input.library.entries[0].available = false
  assert.equal(owner(read(), 'one').complete, false)
  input.library.entries[0].available = true
  input.downloads.push({ id: 'history', provider: 'huggingface', repo, revision, status: 'completed', path: directory,
    importPaths: [path], files: [{ path: filename, size: 123, sha256 }] })
  const origin = owner(read(), 'one')
  assert.equal(origin.repo, repo)
  input.downloads[0].files[0].sha256 = 'b'.repeat(64)
  assert.equal(owner(read(), 'one').recipeKeys.length, origin.recipeKeys.length - 2)
  input.downloads[0].importPaths.length = 0
  assert.equal(owner(read(), 'one').repo, undefined)
  input.bindings.push({ id: 'multi', kind: 'mia-tensorfold-tp2', tp: 2, repo, revision, recipe: 'Example/Plan',
    recipeCommit: revision, engineCommit: revision, version: 'v1.0.1' })
  const pinned = read()
  assert.deepEqual(owner(pinned, 'pair').deploymentIds, ['multi'])
  assert.equal(pinned.summary.shortcuts.find(([id]) => id === 'pair')[2], false)
  input.bindings[0].revision = 'f'.repeat(40)
  assert.notEqual(owner(read(), 'pair').id, owner(pinned, 'pair').id)
  input.models[0].modelPath = join(directory, 'changed.basalt')
  assert.equal(owner(read(), 'one').format, 'basalt')
})

test('Hub layout only suggests digest-pinned matches; a blob edit invalidates cached hints', async t => {
  const { directory, input, read, publish } = fixture(t)
  const repo = 'Example/Weights', revision = 'a'.repeat(40), sha256 = 'b'.repeat(64), filename = 'weight.gguf'
  const root = join(directory, 'models--Example--Weights'), path = join(root, 'snapshots', revision, filename)
  const realPath = join(root, 'blobs', sha256)
  input.library.entries = [{ ...entry('hub', path), realPath, files: [{ path, realPath, bytes: 123 }] }]
  await publish([recipe('exact', { repo, revision, filename, sha256 }), recipe('repo-only', { repo }), recipe('digest', { sha256 })])
  const first = read()
  assert.equal(first.snapshot.weights[0].recipeKeys.length, 3)
  input.library.entries[0].files[0].realPath = join(root, 'blobs', 'd'.repeat(64))
  assert.equal(read().snapshot.weights[0].recipeKeys.length, 1)
})

test('a second writer, same-size overlay edits, damaged cache, recovery and warnings cannot reuse stale views', async t => {
  const { directory, input, request, read, publish } = fixture(t)
  input.models = [model('a', join(directory, 'a.gguf')), model('b', join(directory, 'b.gguf'))]
  const initial = read()
  const registry = createWeightRegistry({ directory }), weightId = owner(initial, 'a').id
  registry.relate({ action: 'associate', weightId, targetModelId: owner(initial, 'b').modelId }, input)
  const linked = read()
  assert.equal(linked.summary.counts.models, 1)
  assert.notEqual(linked.summary.token, initial.summary.token)
  const overlay = join(directory, 'weight-registry.json'), market = join(directory, 'market-sources.json')
  const content = JSON.parse(readFileSync(overlay, 'utf8'))
  content.links[weightId] = owner(initial, 'a').modelId
  writeFileSync(overlay, JSON.stringify(content))
  assert.equal(read().summary.token, initial.summary.token)
  const imported = await publish([recipe('external')])
  const loaded = read()
  assert.notEqual(loaded.summary.token, initial.summary.token)
  assert.equal(loaded.summary.counts.recipes, imported.recipes.length)
  renameSync(market, market + '.saved')
  writeFileSync(market, 'corrupt')
  writeFileSync(overlay, 'corrupt')
  request.downloadWarning = true
  const damaged = read()
  assert.equal(damaged.summary.warning.split(' · ').length, 3)
  assert.equal(damaged.summary.token, initial.summary.token)
  renameSync(market + '.saved', market)
  writeFileSync(overlay, JSON.stringify(content))
  const recovered = read()
  assert.equal(recovered.summary.token, loaded.summary.token)
  assert.match(recovered.summary.warning, /Review download history/)
  request.downloadWarning = false
  assert.deepEqual(read(), loaded)
  linkSync(market, market + '.unsafe')
  linkSync(overlay, overlay + '.unsafe')
  const unsafe = read()
  assert.equal(unsafe.summary.warning.split(' · ').length, 2)
  assert.equal(unsafe.summary.token, initial.summary.token)
  unlinkSync(market + '.unsafe')
  unlinkSync(overlay + '.unsafe')
  assert.deepEqual(read(), loaded)
})

test('legacy snapshot-only readers keep editable ownership of their own nested rows', t => {
  const { input, request, registry, provider, directory } = fixture(t)
  input.models.push(model('one', join(directory, 'one.gguf')))
  const assets = registry.snapshot(input), market = provider.snapshot()
  const index = createRecipeIndex({ registry: { snapshot: () => assets }, provider: { snapshot: () => market } })
  const first = index(request)
  assert.equal(index(request), first)
  assets.weights[0].locations[0].path = join(directory, 'two.gguf')
  market.recipes[0].presets[0].options.parallel = 2
  const second = index(request)
  assert.notEqual(second.summary.token, first.summary.token)
  assert.notEqual(second.snapshot.weights[0].locations[0].path, first.snapshot.weights[0].locations[0].path)
  assert.equal(first.snapshot.recipes[0].presets[0].options.parallel, undefined)
})

test('receipt-only mutations refresh installed and update counts even without a revision change', async t => {
  const { directory, input, read, publish, request } = fixture(t)
  const installed = recipe('tuned'), row = model('a', join(directory, 'a.gguf'))
  input.models.push(row)
  const sourceId = (await publish([installed])).sources[1].id
  assert.equal(read().summary.counts.installed, 0)
  attachRecipeLock(row, { sourceId, recipe: installed, presetId: 'fast' })
  const first = read()
  assert.equal(first.summary.counts.installed, 1)
  await publish([recipe('tuned', undefined, '1.1.0')])
  const newer = read()
  assert.equal(newer.summary.counts.updates, 1)
  row.options.rpc = 'worker'
  assert.equal(read().summary.counts.installed, 0)
  delete row.options.rpc
  row.recipeLock.recipe.title = 'Changed'
  assert.equal(read().summary.counts.installed, 0)
  row.recipeLock.recipe.title = installed.title
  request.enabled = false
  const off = read()
  assert.equal(off.summary.counts.installed, 1)
  assert.equal(off.summary.counts.updates, 0)
})
