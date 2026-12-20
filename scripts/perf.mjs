import assert from 'node:assert/strict'
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { ConfigStore } from '../lib/config.js'
import { createMarketProvider } from '../lib/market-provider.js'

const usage = 'Usage: node scripts/perf.mjs [--check] [--baseline /absolute/path/to/trusted-RC1-source]'
const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)))
const manifest = dir => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
const coldRuns = 3, warmupRuns = 25
const cases = [[24, 0], [24, 3], [24, 100], [500, 3], [500, 100]]

async function options(args) {
  let check = false, baseline
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--check' && !check) check = true
    else if (args[i] === '--baseline' && !baseline && isAbsolute(args[i + 1] ?? '')) baseline = args[++i]
    else throw new Error(usage)
  }
  if (!baseline) return { check }
  const dir = realpathSync(baseline), { name, version } = manifest(dir)
  assert(dir !== root && name === 'dsh-localinfer' && version === '0.9.0-rc.1',
    '--baseline imports executable code; supply a separate, trusted LocalInfer 0.9.0-rc.1 source directory.')
  const previous = await import(pathToFileURL(join(dir, 'lib/recipe-studio.js')))
  assert.equal(typeof previous.createRecipeStudio, 'function', 'Invalid RC1 recipe studio')
  return { check, baseline: previous.createRecipeStudio, baselineVersion: version }
}

// Seed once per case. Both versions read the same store, scan evidence and
// local market cache (including updatedAt); no scan, weight, Host or service.
async function fixture(directory, weights, recipes) {
  const store = new ConfigStore({ dataDir: directory })
  store.update(config => {
    config.models = Array.from({ length: weights }, (_, i) => {
      const id = `m-${String(i).padStart(3, '0')}`
      const path = join(process.platform === 'win32' ? 'C:\\' : '/', 'localinfer-perf', `模型-${id}.gguf`)
      return { id, name: id, nodeId: 'local', engineType: 'llamacpp', connectMode: 'managed', port: 20000 + i,
        modelPath: path, sourcePath: path, artifactPath: path, draftPath: '', options: {}, env: {}, extraArgs: [] }
    })
  })
  const entries = store.value.models.map(({ id, modelPath: path }) => ({ id, path, kind: 'main', available: true,
    format: 'gguf', architecture: 'llama', bytes: 2 ** 30 }))
  // Of the three bundled recipes, only the generic GGUF one matches these
  // files. The dense case adds 97 more matches to *each* weight.
  if (recipes === 100) {
    const catalog = { formatVersion: 2, recipes: Array.from({ length: 97 }, (_, i) => ({
      id: `perf/gguf-${i}`, version: '1.0.0', title: `GGUF ${i}`, backendId: 'llamacpp', format: 'gguf',
      presets: [{ id: 'single', title: '单路', options: { 'ctx-size': 4096, parallel: 1 } }],
    })) }
    await createMarketProvider({ directory }).change({ action: 'import', label: 'Benchmark', catalog })
  }
  const manager = { config: store.value, library: { nodeId: 'local', entries } }, inventory = { jobs: new Map() }
  return async create => {
    const studio = create({ directory, manager, downloads: () => inventory })
    await studio.enable(recipes !== 0)
    return studio
  }
}

// Time only the public read + JSON wire size, not fixture construction, result
// validation, the rest of /status, transport or rendering. Cold = empty studio
// caches (not a cold OS disk cache); warm = the same unchanged studio.
function sample(studio, method) {
  const start = performance.now()
  const json = JSON.stringify(studio[method]())
  const bytes = Buffer.byteLength(json, 'utf8')
  return { json, bytes, ms: performance.now() - start }
}
function percentile(samples, p) {
  return Number(samples.toSorted((a, b) => a - b)[Math.ceil(p * samples.length) - 1].toFixed(3))
}
async function measure(open, create, methods, warmRuns) {
  const results = {}, views = {}, studio = await open(create)
  try {
    for (const method of methods) {
      const cold = [], warm = []
      const reference = sample(studio, method)
      views[method] = JSON.parse(reference.json)
      assert.match(views[method].token, /^[0-9a-f]{64}$/)
      for (let i = 0; i < coldRuns; i++) {
        const fresh = await open(create)
        try {
          const result = sample(fresh, method)
          cold.push(result.ms)
          // Generation tokens are intentionally different across studios.
          const view = JSON.parse(result.json)
          assert.match(view.token, /^[0-9a-f]{64}$/)
          assert(isDeepStrictEqual({ ...view, token: views[method].token }, views[method]), `${method}: inconsistent cold read`)
        } finally { await fresh.close() }
      }
      for (let i = 1; i < warmupRuns; i++) sample(studio, method)
      for (let i = 0; i < warmRuns; i++) {
        const result = sample(studio, method)
        warm.push(result.ms)
        assert(result.json === reference.json, `${method}: unchanged input changed the wire response`)
      }
      results[method] = { bytes: reference.bytes, coldP50Ms: percentile(cold, 0.5),
        warmP50Ms: percentile(warm, 0.5), warmP95Ms: percentile(warm, 0.95) }
    }
  } finally { await studio.close() }
  return { views, results }
}

function verify({ summary, detail, snapshot }, previous, weights, recipes) {
  const { enabled, revision, token } = snapshot
  assert.equal(enabled, recipes !== 0)
  assert(!snapshot.warning, 'Unexpected fixture storage warning')
  if (previous) assert(isDeepStrictEqual({ ...previous, token }, snapshot), 'Snapshot differs from RC1 beyond the generation token')
  assert.deepEqual([snapshot.models.length, snapshot.weights.length, snapshot.recipes.length, snapshot.installed.length],
    [weights, weights, recipes, 0])
  const keys = snapshot.recipes.filter(row => row.format === 'gguf' && !row.match).map(row => row.key)
  assert.equal(keys.length, recipes === 100 ? 98 : Number(enabled))
  const shortcuts = snapshot.weights.map(weight => {
    assert.deepEqual(weight.recipeKeys, keys)
    assert.equal(weight.modelIds.length, 1)
    return [weight.modelIds[0], weight.id, keys.length > 0]
  })
  assert(isDeepStrictEqual({ ...summary, shortcuts: summary.shortcuts.toSorted() }, {
    lazy: true, enabled, revision, token, counts: { models: weights, weights, recipes, installed: 0, updates: 0 },
    shortcuts: shortcuts.toSorted(),
  }), 'Summary lost shortcuts, counts or token, or contains unexpected data')
  const { matchSets, ...expanded } = detail
  assert.equal(matchSets.length, 1, 'Identical recipe matches should share one set')
  const recipeKeys = matchSets[0].map(index => {
    assert(Number.isInteger(index) && expanded.recipes[index], 'Invalid recipe index')
    return expanded.recipes[index].key
  })
  expanded.weights = expanded.weights.map(({ matchSet, ...row }) => {
    assert(matchSet === 0 && !Object.hasOwn(row, 'recipeKeys'), 'Invalid or redundant weight matches')
    return { ...row, recipeKeys }
  })
  assert(isDeepStrictEqual(expanded, snapshot), 'Detail did not round-trip to the full snapshot')
  return keys.length
}

function gate({ weights, recipes, summary, detail, snapshot }) {
  const label = `${weights}/${recipes || 'disabled'}`
  assert(summary.bytes <= (weights === 24 ? 2048 : 32768) && summary.bytes * 8 <= snapshot.bytes,
    `${label}: summary exceeded its byte budget`)
  assert(detail.bytes <= (weights === 24 ? 64 : 384) * 1024 && detail.bytes <= snapshot.bytes &&
    (recipes !== 100 || detail.bytes * 3 <= snapshot.bytes),
    `${label}: detail exceeded its byte budget`)
  // Catch gross regressions on shared CI. Do not gate a single cold request,
  // tail latency, or timing ratios between two very short operations.
  assert(summary.warmP50Ms <= 10 && detail.warmP50Ms <= 50 && summary.coldP50Ms <= 500,
    `${label}: recipe view timing budget exceeded`)
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') return console.log(usage)
  const { check, baseline, baselineVersion } = await options(args)
  const { createRecipeStudio } = await import('../lib/recipe-studio.js')
  const parent = realpathSync(tmpdir()), prefix = 'localinfer-perf-'
  const scratch = mkdtempSync(join(parent, prefix)), identity = lstatSync(scratch)
  try {
    const rows = []
    for (const [weights, recipes] of cases) {
      const warmRuns = weights === 24 ? 300 : 75
      const open = await fixture(join(scratch, `${weights}-${recipes}`), weights, recipes)
      const previous = baseline && await measure(open, baseline, ['snapshot'], warmRuns)
      const { views, results } = await measure(open, createRecipeStudio, ['summary', 'detail', 'snapshot'], warmRuns)
      const matchesPerWeight = verify(views, previous?.views.snapshot, weights, recipes)
      rows.push({ weights, recipes, matchesPerWeight, warmRuns, baseline: previous?.results.snapshot, ...results })
    }
    console.log(JSON.stringify({ node: process.version, version: manifest(root).version, baselineVersion,
      coldRuns, warmupRuns, check, rows }, null, 2))
    if (check) rows.forEach(gate)
  } finally {
    const current = lstatSync(scratch)
    assert(current.isDirectory() && current.dev === identity.dev && current.ino === identity.ino)
    assert(realpathSync(scratch) === scratch && dirname(scratch) === parent && basename(scratch).startsWith(prefix))
    rmSync(scratch, { recursive: true, maxRetries: 3 })
  }
}

try { await main(process.argv.slice(2)) }
catch (error) { console.error(error.message); process.exitCode = 1 }
