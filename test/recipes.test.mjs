import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createRecipeBook } from '../lib/recipes.js'
import { getSourcePin, listBuildProfiles } from '../lib/build-profiles.js'
import { recipeBinding } from '../lib/studio-live.js'
import { managedRankSpec } from '../lib/deployment-launch.js'

const data = () => JSON.parse(readFileSync(new URL('../recipes/catalog.json', import.meta.url), 'utf8'))

test('bundled recipes derive official archive pins from engine setup and never retain draft mutations', () => {
  const book = createRecipeBook()
  const { builds, deployments } = book.snapshot()
  assert.deepEqual(builds.map(x => x.backendId).sort(), listBuildProfiles().map(x => x.backendId).sort())
  assert.deepEqual(builds.filter(x => x.pin).map(x => x.backendId), ['llamacpp', 'basalt'])
  for (const row of builds) {
    assert.deepEqual(row.pin, getSourcePin(row.backendId))
    if (!row.pin) continue
    assert.equal(row.repository, row.pin.repository)
    assert.match(row.pin.gitCommit, /^[a-f0-9]{40}$/)
    assert.match(row.pin.sha256, /^[a-f0-9]{64}$/)
    row.pin.sha256 = 'modified'
    assert.notEqual(getSourcePin(row.backendId).sha256, 'modified')
  }
  deployments[0].values.CONTEXT = 1
  assert.deepEqual(book.snapshot(), createRecipeBook().snapshot())
})

test('bundled Mia tuning matches exact revisions and rank topology, not a machine, path or deployment ID', () => {
  const book = createRecipeBook(), [item] = book.snapshot().deployments
  const { kind, repo, revision, recipe, version, engineCommit, recipeCommit } = item
  const target = { kind, repo, revision, recipe, version, engineCommit, recipeCommit, id:'peer-demo', tp:2, root:'/private', apiKey:'hidden' }
  const other = { ...target, id:'another' }
  const wrong = ['kind','repo','revision','recipe','version','engineCommit','recipeCommit','tp'].map(key => ({ ...target, id:key, [key]:null }))
  const result = book.snapshot([...wrong, target, other])
  assert.deepEqual(result.deployments[0].targets, ['peer-demo','another'])
  assert.doesNotMatch(JSON.stringify(result), /private|hidden|apiKey/)
  assert.deepEqual(book.snapshot().deployments[0].targets, [])
})

test('only current, unambiguous two-node pins are available without accessing external upgrade files', () => {
  const book = createRecipeBook(), [item] = book.snapshot().deployments
  const { kind, repo, revision, recipe, version, engineCommit, recipeCommit } = item
  const row = { id:'pair', backendId:'tensorfold', nodeIds:['head','peer'], repo, revision,
    launchRecipe:{kind,root:'/private'}, downloadRoot:'/private', apiKey:'hidden' }
  const pin = { recipe, recipeVersion:version, engineCommit, recipeCommit, TP:2 }
  const binding = (patch, model = row, retiredModels = []) => recipeBinding({ modelUpgradeTargets:{pair:{...pin,...patch}}, retiredModels },model,managedRankSpec(model))
  assert.deepEqual(book.snapshot([binding()]).deployments[0].targets, ['pair'])
  assert.doesNotMatch(JSON.stringify(binding()), /hidden|private|head|peer/)
  assert.equal(binding({file:'/unread'}),null)
  assert.equal(binding({file:'/unread',currentCheckpointRepo:repo}),null)
  assert.deepEqual(binding({file:'/unread',currentCheckpointRepo:repo,currentCheckpointRevision:revision}),binding())
  assert.equal(binding({currentCheckpointRevision:'different'}),null)
  assert.equal(binding({},row,[row]),null)
  assert.equal(binding({},{...row,nodeIds:['head','head']}),null)
  assert.equal(binding({},{...row,rankCount:3}),null)
})

test('recipes reject executable fields, untrusted sources, duplicates and incompatible schemas before registration', () => {
  const book = data()
  const build = builds => ({ ...book, builds: builds.map(fields => ({ ...book.builds[0], ...fields })) })
  const pair = fields => ({ ...book, deployments:[{ ...book.deployments[0], ...fields }] })
  for (const input of [null, { ...book, formatVersion:2 }, { ...book, onLoad:'anything' },
    build([{},{}]), build([{ builder:'shell' }]), build([{ source:'https://example.invalid' }]), build([{ jobs:0 }]),
    build([{ backendId:'ninfer' }]), build([{ backendId:'unknown' }]), build([{ accelerator:'other' }]),
    build([{ command:'run' }]), build([{ sourcePath:'/private' }]), pair({ version:'latest' }), pair({ engineCommit:'main' }),
    pair({ kind:'unknown' }), pair({ repo:'https://example.invalid' }), pair({ nodeIds:['x','y'] }),
    ...[{ API_KEY:'hidden' }, { CONTEXT:0 }, { VISION:'1' }, { MAX_TOKENS:65536 }, { POOL_TOKENS:512 }]
      .map(values => pair({ values:{ ...book.deployments[0].values, ...values } }))]) {
    assert.throws(() => createRecipeBook(input), /Invalid bundled LocalInfer recipe/)
  }
})
