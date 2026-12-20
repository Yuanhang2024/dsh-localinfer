import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { matchesRecipe } from './deployment-planner.js'
import { installedRecipes } from './recipe-lock.js'
import { freezeProjection } from './weight-registry.js'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const disabled = freezeProjection({ recipes: [], sources: [] })
const reference = row => row.artifactPath || row.modelPath || row.sourcePath

// lockFor() also depends on the target and whether a connection is managed.
// A receipt can change without changing any weight, especially during migration.
function receiptKey(models) {
  const receipts = []
  for (const row of models) if (row.recipeLock) {
    receipts.push([row.id, row.recipeLock, row.engineType, row.nodeId ?? 'local', row.connectMode ?? 'managed',
      reference(row), row.engineRuntimeId || row.enginePath, !!row.remoteBinding, !!row.deploymentId,
      !!row.rpcNodeIds?.length, !!row.options?.rpc])
  }
  return receipts.length ? digest(receipts) : ''
}

// Group identical predicates, not just identical formats. There are at most
// 2^5 field combinations in v2, including one group for all generic recipes.
// The lookup is a candidate filter only; keep the planner's exact discovery
// rules, including the distinction between a Hub hint and a download receipt.
function compile(recipes) {
  const formats = new Map()
  recipes.forEach((recipe, index) => {
    if (!formats.has(recipe.format)) formats.set(recipe.format, new Map())
    const groups = formats.get(recipe.format)
    const fields = Object.keys(recipe.match ?? {}).sort(), mask = fields.join(',')
    if (!groups.has(mask)) groups.set(mask, { fields, byValue: new Map() })
    const { byValue } = groups.get(mask)
    const value = JSON.stringify(fields.map(key => recipe.match[key]))
    if (!byValue.has(value)) byValue.set(value, [])
    byValue.get(value).push(index)
  })
  return (weight, known) => {
    const buckets = []
    if (!weight.deploymentIds?.length) {
      for (const { fields, byValue } of formats.get(weight.format)?.values() ?? []) {
        const value = JSON.stringify(fields.map(key => weight[key] ?? weight.hubCache?.[key]))
        const bucket = byValue.get(value)
        if (bucket && matchesRecipe(weight, recipes[bucket[0]])) buckets.push(bucket)
      }
    }
    // The first index uniquely identifies a whole bucket. Materialize even a
    // very dense ordered match list only once for all weights sharing it.
    const id = buckets.map(bucket => bucket[0]).join(',')
    if (known.has(id)) return known.get(id)
    const indexes = buckets.flat().sort((a, b) => a - b)
    const match = { id, indexes, keys: indexes.map(i => recipes[i].key) }
    known.set(id, match)
    return match
  }
}

function sameEvidence(a, b) {
  return a.format === b.format && !!a.deploymentIds?.length === !!b.deploymentIds?.length &&
    a.repo === b.repo && a.revision === b.revision && a.filename === b.filename &&
    a.sha256 === b.sha256 && a.architecture === b.architecture && isDeepStrictEqual(a.hubCache, b.hubCache)
}

function projectWeights(weights, match, previous) {
  const known = new Map(previous?.sets), sets = new Map(), rows = new Map()
  const full = [], detail = [], matchSets = [], shortcuts = [], seen = new Set(), positions = new Map()
  for (const row of weights) {
    const old = previous?.rows.get(row.id)
    const selection = old && sameEvidence(old.row, row) ? old.selection : match(row, known)
    if (!positions.has(selection.id)) {
      positions.set(selection.id, matchSets.length)
      sets.set(selection.id, selection)
      matchSets.push(selection.indexes)
    }
    const matchSet = positions.get(selection.id)
    const unchanged = old && isDeepStrictEqual(old.row, row)
    const deploymentIds = row.deploymentIds ?? []
    const snapshot = unchanged ? old.snapshot : { ...row, deploymentIds, recipeKeys: selection.keys }
    const compact = unchanged && old.compact.matchSet === matchSet ? old.compact : { ...row, deploymentIds, matchSet }
    rows.set(row.id, { row, selection, snapshot, compact })
    full.push(snapshot)
    detail.push(compact)
    for (const id of row.modelIds) if (!seen.has(id)) {
      seen.add(id)
      shortcuts.push([id, row.id, selection.keys.length > 0])
    }
  }
  return { full, detail, matchSets, shortcuts, rows, sets }
}

// Built-in readers own their immutable DTOs. Keep support for injected legacy
// readers without freezing any objects that might still belong to the caller.
function view(source, input, previous) {
  if (source.view) return source.view(input)
  const value = source.snapshot(input)
  if (previous && JSON.stringify(previous) === JSON.stringify(value)) return previous
  return freezeProjection(structuredClone(value))
}

// Display only. Never memoize file probes, plan handles or launch admission.
// Each read rechecks both stores, and the cache retains only the last inventory.
export function createRecipeIndex({ registry, provider }) {
  let last
  return function read({ input, enabled, generation, revision, downloadWarning }) {
    const assets = view(registry, input, last?.assets)
    const market = enabled ? view(provider, undefined, last?.market) : disabled
    const receipts = receiptKey(input.models)
    const sameMarket = last?.market === market && last.value.snapshot.enabled === enabled
    const sameIndex = sameMarket && last.assets === assets
    const sameToken = sameIndex && generation === last.generation && revision === last.revision
    if (sameToken && receipts === last.receipts && downloadWarning === last.downloadWarning) return last.value

    const recipes = sameMarket ? last.recipes : market.recipes.map(row => ({ ...row, key: digest(row) }))
    const match = sameMarket ? last.match : compile(recipes)
    const projected = sameIndex ? last.projected : projectWeights(assets.weights, match, sameMarket ? last.projected : null)
    const installed = sameIndex && receipts === last.receipts ? last.value.snapshot.installed :
      structuredClone(installedRecipes(input.models, projected.full, recipes))
    // RC1 hashes the unannotated registry in its original order; match-set
    // indexes and warning-only changes are deliberately not part of the token.
    const token = sameToken ? last.value.snapshot.token :
      digest([generation, revision, assets.models, assets.weights, market.sources, recipes.map(row => row.key)])
    const warning = [assets.warning, market.warning, downloadWarning && '下载任务记录异常，请在下载管理中核对。 / Review download history.'].filter(Boolean).join(' · ')
    const snapshot = { enabled, revision, token, models: assets.models, weights: projected.full, sources: market.sources,
      recipes, installed, ...(warning ? { warning } : {}) }
    const detail = { ...snapshot, weights: projected.detail, matchSets: projected.matchSets }
    const counts = { models: assets.models.length, weights: projected.full.length, recipes: recipes.length,
      installed: installed.length, updates: installed.filter(row => row.updateKey).length }
    const summary = { lazy: true, enabled, revision, token, counts, shortcuts: projected.shortcuts, ...(warning ? { warning } : {}) }
    const value = freezeProjection({ snapshot, summary, detail })
    last = { assets, market, receipts, recipes, match, projected, generation, revision, downloadWarning, value }
    return value
  }
}
