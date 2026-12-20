import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { backendFor } from '../lib/backends.js'
import { parseModelDownloadUrl } from '../lib/model-download-source.js'
import {
  MAX_CATALOG_RECIPES, compareRecipeVersions, recipeOptionKeys, validateCatalog, validateRecipe, validateRecipeOptions,
} from '../lib/recipe-schema.js'

const builtins = JSON.parse(readFileSync(new URL('../lib/builtin-recipes.json', import.meta.url)))
const [gguf, basalt] = builtins.recipes
const preset = gguf.presets[0]
const invalid = fn => assert.throws(fn, { status: 400, code: 'INVALID_RECIPE' })

test('v2 seeds cover local inheritance, tuning and an immutable Hugging Face weight reference', () => {
  const catalog = validateCatalog(builtins)
  assert.deepEqual(catalog, builtins)
  for (const { id, presets } of [gguf, basalt]) {
    assert.equal(id.startsWith('localinfer/'), true)
    assert.deepEqual(presets[0].options, {})
    assert.ok(presets.length > 1)
  }
  const { match } = catalog.recipes.find(row => row.id === 'localinfer/qwen25-05b-q4-k-m')
  const url = `https://huggingface.co/${match.repo}/resolve/${match.revision}/${match.filename}`
  const { provider, repo, revision, path } = parseModelDownloadUrl(url)
  assert.deepEqual({ provider, repo, revision, path }, {
    provider: 'huggingface', repo: 'Qwen/Qwen2.5-0.5B-Instruct-GGUF',
    revision: '9217f5db79a29953eb74d5343926648285ec7e67', path: 'qwen2.5-0.5b-instruct-q4_k_m.gguf',
  })
  assert.equal(match.sha256, '74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db')
  catalog.recipes[0].presets[0].options.parallel = 6
  match.repo = 'changed/repo'
  assert.deepEqual(validateCatalog(builtins), builtins)
  assert.notDeepEqual(catalog, builtins)
})

test('normalize object field order without sorting presets; compare only plain numeric versions', () => {
  const reverse = row => Object.fromEntries(Object.entries(row).reverse())
  const recipe = builtins.recipes.at(-1)
  const input = { ...reverse(recipe), match: reverse(recipe.match),
    presets: recipe.presets.map(row => ({ ...reverse(row), options: reverse(row.options) })) }
  assert.equal(JSON.stringify(validateRecipe(input)), JSON.stringify(validateRecipe(recipe)))
  input.presets.reverse()
  assert.notDeepEqual(validateRecipe(input), validateRecipe(recipe))
  assert.equal(compareRecipeVersions('1.10.0', '1.9.999999'), 1)
  assert.equal(compareRecipeVersions('0.0.0', '0.0.0'), 0)
  assert.equal(compareRecipeVersions('9.0.1', '10.0.0'), -1)
  for (const version of ['v1.0.0', 'latest', '1.0.0-rc', '1.02.3', ' 1.0.0', '1.0.0\n', '1.0', '1000000.0.0', 1]) {
    invalid(() => compareRecipeVersions(version, '1.0.0'))
    invalid(() => validateRecipe({ ...gguf, version }))
  }
})

test('public controls are numeric, finite, bounded and recognized by the corresponding static backend', () => {
  const upper = {
    llamacpp: { 'ctx-size': 1048576, parallel: 8, 'n-gpu-layers': 999, threads: 20, 'batch-size': 32768,
      'ubatch-size': 16384, 'n-predict': 1048576, 'top-k': 65536, temp: 2, 'top-p': 1 },
    basalt: { 'max-context': 1048576, 'max-running': 8 },
  }
  for (const [backendId, options] of Object.entries(upper)) {
    assert.deepEqual(recipeOptionKeys(backendId).sort(), Object.keys(options).sort())
    assert.deepEqual(validateRecipeOptions(backendId, options), options)
    for (const [key, max] of Object.entries(options)) {
      const row = backendFor(backendId).parameters.find(row => row.key === key)
      assert.equal(row.type, 'number')
      assert.ok(row.max === undefined || row.max >= max)
      for (const value of [max + 1, -1, Infinity, NaN, null, true, '2', [], {}]) {
        invalid(() => validateRecipeOptions(backendId, { [key]: value }))
      }
    }
  }
  const options = { 'n-gpu-layers': 0, temp: 0.65, 'top-p': 0.95 }
  assert.deepEqual(validateRecipeOptions('llamacpp', options), options)
  for (const options of [{ threads: 1.5 }, { parallel: 0 }, { 'ctx-size': 127 }, { 'max-running': 1 }, { rpc: 1 },
    { 'api-key': 1 }, { device: 0 }, { env: {} }, { 'no-warmup': true }, { model: 'm.gguf' }]) {
    invalid(() => validateRecipeOptions('llamacpp', options))
  }
  invalid(() => validateRecipeOptions('basalt', { parallel: 1 }))
  invalid(() => validateRecipeOptions('constructor', {}))
})

test('reject non-portable IDs, sensitive text, executable fields and cross-format matchers', () => {
  for (const patch of [
    ...['/foo', 'bad ID', 'a/b/c', 'team/..', 'a\nb', '__proto__', 'constructor', 'x'.repeat(65)].map(id => ({ id })),
    ...['', ' ', 'a\u202eb', 'a\n', 'abc --expose', 'A <b>', 'https://example.invalid', 'root/path',
      'a sk-example', 'ghp_test', 'a'.repeat(101)].map(title => ({ title })),
    { sourceId: 'builtin' }, { tested: true }, { command: 'anything' }, { backendId: 'basalt' }, { format: 'basalt' },
    { presets: [{ ...preset, id: 'a/b' }] }, { presets: [{ ...preset, extraArgs: [] }] }, { presets: [{}] },
    ...[null, [], { revision: '1'.repeat(40) }, { repo: 'org/repo', revision: 'main' }, { repo: 'api/a' },
      { repo: 'https://example.invalid' }, { repo: 'a//b' }, { repo: 'a/x.git' }, { sha256: 'A'.repeat(64) },
      { architecture: '*' }, { localPath: '/foo' }, { url: 'anything' }, { filename: '../a.gguf' },
      { filename: 'NUL.gguf' }, { filename: 'x%2fy.gguf' }, { filename: 'x.basalt' }].map(match => ({ match })),
  ]) invalid(() => validateRecipe({ ...gguf, ...patch }))
  const match = { filename: 'Q4_K_M.GGUF', architecture: 'qwen2' }
  assert.deepEqual(validateRecipe({ ...gguf, match }).match, match)
  const first = {filename:'quant-00001-of-00002.gguf'}
  assert.deepEqual(validateRecipe({...gguf,match:first}).match,first)
  for (const match of [{...first,sha256:'0'.repeat(64)}, {filename:'quant-2-of-2.gguf'}, {filename:'quant-1-of-0.gguf'},
    {filename:'quant-1-of-1025.gguf'}]) invalid(() => validateRecipe({...gguf,match}))
  invalid(() => validateRecipe({...basalt,match:{architecture:'qwen2'}}))
})

test('only own JSON data is consumed; errors never echo unknown keys or values', () => {
  let called = false
  const getter = { enumerable: true, get() { called = true } }
  const presets = Object.defineProperty([preset], '0', getter)
  for (const raw of [null, 1, [], Object.create(gguf), { ...gguf, [Symbol()]: 1 },
    { ...gguf, match: undefined }, { ...gguf, presets }, { ...gguf, presets: new Array(1) },
    { ...gguf, presets: Object.assign([preset], { more: true }) }, Object.defineProperty({ ...gguf }, 'title', getter),
    { ...gguf, ...JSON.parse('{"__proto__":{}}') }, Object.defineProperty({ ...gguf }, 'more', { value: null })]) {
    invalid(() => validateRecipe(raw))
  }
  assert.equal(called, false)
  assert.throws(() => validateRecipeOptions('llamacpp', { PRIVATE_KEY: 'secret string' }), error => {
    assert.doesNotMatch(error.message, /PRIVATE_KEY|secret string/)
    return true
  })
})

test('reject empty, duplicated, excessive or mixed-version catalogs and oversized UTF-8 content', () => {
  for (const raw of [null, { ...builtins, formatVersion: 1 }, { ...builtins, sources: [] },
    { ...builtins, recipes: [] }, { ...builtins, recipes: [gguf, { ...gguf, version: '2.0.0' }] },
    { ...builtins, recipes: new Array(MAX_CATALOG_RECIPES + 1).fill(gguf) }]) invalid(() => validateCatalog(raw))
  for (const presets of [[], [preset, preset], new Array(17).fill(preset)]) invalid(() => validateRecipe({ ...gguf, presets }))
  const presets = Array.from({ length: 16 }, (_, i) => ({ id: `p${i}`, title: '字'.repeat(100), options: {} }))
  const recipes = Array.from({ length: MAX_CATALOG_RECIPES }, (_, i) => ({ ...gguf, id: `r${i}`, presets }))
  invalid(() => validateCatalog({ formatVersion: 2, recipes }))
})
