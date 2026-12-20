import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createRecipeBook } from '../lib/recipes.js'
import { createRecipeStudio } from '../lib/recipe-studio.js'
import { curatedSummary, curatedView } from '../lib/curated-view.js'
import { parseCurated } from '../lib/curated-schema.js'
import { recipeBinding } from '../lib/studio-live.js'

const bundled = parseCurated(readFileSync(new URL('../lib/curated-builtin.json',import.meta.url),'utf8'))
const book = createRecipeBook()
const [template] = book.snapshot().deployments
const curated = bundled.entries.find(entry => entry.id === `localinfer/${template.id}`)
const directory = {origin:'bundled',catalog:bundled}
const templates = active => book.snapshot(active).deployments
const binding = recipeBinding({modelUpgradeTargets:{'private-pair':{recipe:template.recipe,
  recipeVersion:template.version,recipeCommit:template.recipeCommit,engineCommit:template.engineCommit,TP:2}}},
  {id:'private-pair',backendId:'tensorfold',repo:template.repo,revision:template.revision,launchRecipe:{kind:template.kind}},
  {rankCount:2,nodeIds:['private-head','private-peer']})

test('bundled upstream metadata links only an exact existing two-rank deployment and never delegates tuning', () => {
  assert.ok(binding && curated)
  assert.equal(curated.source,'curated')
  assert.equal(curated.evidence,'metadata')
  assert.equal(curated.upstream.license,'Apache-2.0')
  assert(bundled.entries.every(row=>row.source !== 'author' && !row.claim))
  const records = curatedView(directory,templates([binding,binding,{...binding,id:'other',tp:1}]))
  const mia = records.entries.find(entry=>entry.templateId)
  assert.equal(mia.templateId,template.id)
  assert.deepEqual(mia.targets,['private-pair'])
  const jrb = records.entries.find(entry=>entry.upstream.repo === 'jrb-ai/ripple-65b-single-spark')
  assert.equal(jrb.source,'indexed')
  assert.equal(jrb.templateId,undefined)
  assert.deepEqual(jrb.targets,[])
  assert.equal(records.entries.filter(entry=>entry.templateId).length,1)
  assert.doesNotMatch(JSON.stringify(records), /private-head|private-peer|"values"|CONTEXT|"options"/)
  assert.equal(curated.targets,undefined)
  assert.deepEqual(curatedView(directory,templates([])).entries.find(row=>row.templateId).targets,[])
  assert.deepEqual(curatedView(directory,[]).entries.filter(row=>row.templateId),[])
})

test('a different source, pin, topology, identity or retired record cannot resolve to this binding', () => {
  const one = entry => curatedView({origin:'cached',catalog:{formatVersion:3,entries:[entry]}},templates([binding])).entries
  for (const patch of [{id:'other/entry'}, {source:'indexed'}, {level:3}, {adapter:'none'},
    {upstream:{...curated.upstream,repo:'Example/Other'}}, {upstream:{...curated.upstream,tag:'v9.0.0'}},
    {upstream:{...curated.upstream,commit:'a'.repeat(40)}}, {runtime:{...curated.runtime,commit:'a'.repeat(40)}},
    {runtime:{...curated.runtime,engine:'other'}}, {weights:[]}, {weights:[{...curated.weights[0],repo:'Other/Model'}]},
    {weights:[{...curated.weights[0],revision:'b'.repeat(40)}]}, {weights:[{...curated.weights[0],format:'other'}]},
    {hardware:{...curated.hardware,tp:1}}, {hardware:{...curated.hardware,nodes:1}},
    {hardware:{...curated.hardware,platform:'cpu'}}]) {
    const [result] = one({...curated,...patch})
    assert.equal(result.templateId,undefined)
    assert.deepEqual(result.targets,[])
  }
  assert.deepEqual(one({...curated,retired:true,adapter:'none'}),[])
  const fallback = curatedView({...directory,warning:'CURATED_CACHE'},templates([binding]))
  assert(fallback.entries.length && fallback.entries.every(row=>!row.templateId && !row.targets.length))
  assert.equal(curatedSummary(fallback).warning,'CURATED_CACHE')
})

function fixture(t, provider) {
  const manager = {config:{revision:5,models:[]},runtime:new Map()}
  const forbidden = () => assert.fail('no launch, model, catalog write, hardware, or deployment action')
  const studio = createRecipeStudio({manager,bindings:()=>[binding], templates, curated:provider,
    registry:{snapshot:()=>({models:[],weights:[]}),relate:forbidden},
    provider:{snapshot:()=>({sources:[],recipes:[]}),change:forbidden},planner:{preview:forbidden,apply:forbidden},
    enqueue:forbidden,downloads:()=>({jobs:new Map()}),notify:forbidden})
  t.after(()=>studio.close())
  studio.enable(true)
  return {studio,manager,request:action=>({action,token:studio.summary().token})}
}

test('v3 reads are on demand; the read-only tool cannot refresh or disclose targets or untrusted titles', async t => {
  const reader = t.mock.fn(()=>directory)
  const refresh = t.mock.fn(async ({signal,beforeCommit})=>{
    signal.throwIfAborted(); beforeCommit()
    return {...directory,origin:'cached'}
  })
  const {studio,request} = fixture(t,{read:reader,refresh})
  const before = studio.views()
  assert.equal(studio.review().total,0)
  assert.equal(reader.mock.callCount(),0)
  assert.equal(refresh.mock.callCount(),0)
  assert.doesNotMatch(JSON.stringify(before),/MiaAI|jrb-ai/)
  const view = await studio.action(request('curated'))
  assert.equal(view.curated.origin,'bundled')
  assert.equal(reader.mock.callCount(),1)
  const summary = studio.review({action:'curated'})
  assert.deepEqual(summary,curatedSummary(view.curated))
  assert(summary.entries.some(row=>row.template && row.matched))
  assert.doesNotMatch(JSON.stringify(summary),/private-|title|templateId|targets|token|planId|https:/)
  assert.equal(curatedSummary({origin:'cached',entries:Array(40).fill(view.curated.entries[0])}).entries.length,32)
  assert.throws(()=>studio.review({action:'curated',modelId:'x'}))
  assert.throws(()=>studio.review({action:'curated-refresh'}))
  assert.equal(refresh.mock.callCount(),0)
  const result = await studio.action(request('curated-refresh'))
  assert.equal(result.curated.origin,'cached')
  assert.equal(refresh.mock.callCount(),1)
  assert.deepEqual(studio.views(),before)
})

test('reject extra input, cross-catalog submission, stale revision and disabled access before provider I/O', async t => {
  const forbidden = t.mock.fn(()=>assert.fail('not permitted'))
  const {studio,manager,request} = fixture(t,{read:forbidden,refresh:forbidden})
  for (const action of ['curated','curated-refresh']) {
    for (const patch of [{url:'https://example.invalid'},{catalog:bundled},{start:true},{targets:['private-pair']}]) {
      await assert.rejects(studio.action({...request(action),...patch}),{code:'RECIPE_REQUEST'})
    }
    const query = request(action)
    manager.config.revision++
    await assert.rejects(studio.action(query),{code:'RECIPE_STALE'})
  }
  await assert.rejects(studio.action({...request('preview'),weightId:curated.id,recipeKey:curated.id}),{code:'RECIPE_STALE'})
  await studio.enable(false)
  assert.throws(()=>studio.review({action:'curated'}),{code:'RECIPES_UNAVAILABLE'})
  for (const name of ['curated','curated-refresh']) await assert.rejects(studio.action(request(name)),{code:'RECIPES_UNAVAILABLE'})
  assert.equal(forbidden.mock.callCount(),0)
})

test('a refresh rechecks the operator token at commit; abort on disconnect, disable, or close', async t => {
  for (const event of ['revision','disconnect','disable','close']) {
    const gate = Promise.withResolvers(), entered = Promise.withResolvers(), abort = new AbortController()
    let writes = 0
    const {studio,manager,request} = fixture(t,{refresh:async ({signal,beforeCommit})=>{
      entered.resolve(); await gate.promise
      assert.equal(signal.aborted,event !== 'revision')
      beforeCommit(); writes++
      return directory
    }})
    const pending = studio.action(request('curated-refresh'),abort.signal)
    await entered.promise
    if (event === 'revision') manager.config.revision++
    if (event === 'disconnect') abort.abort()
    if (event === 'disable') { await studio.enable(false); await studio.enable(true) }
    if (event === 'close') await studio.close()
    gate.resolve()
    await assert.rejects(pending,event === 'revision' ? {code:'RECIPE_STALE'} : {name:'AbortError'})
    assert.equal(writes,0)
  }
})
