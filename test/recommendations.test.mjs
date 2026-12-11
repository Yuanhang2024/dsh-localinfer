import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ConfigStore, normalizeRecommendationSource } from '../lib/config.js'
import { parseRecommendationManifest, RecommendationSources } from '../lib/recommendations.js'

const revision = '9'.repeat(40)
const currentModel = { id: 'qwen4', name: 'Qwen4 SC117', engineType: 'llamacpp', options: { 'ctx-size': 8192, temp: 0.5, 'api-key': 'local-only' } }
const sample = { id: 'qwen4-long', name: 'Long context', backendId: 'llamacpp', match: { nameIncludes: 'Qwen4', architecture: 'qwen4exp' }, options: { 'ctx-size': 32768, 'cache-type-k': 'f16' } }
const manifest = profile => Buffer.from(JSON.stringify({ version: 1, profiles: [profile] }))

function makeBlob(bytes) {
  return { type: 'file', encoding: 'base64', size: bytes.length, content: bytes.toString('base64'),
    sha: createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') }
}

function fixture(t, blob = makeBlob(manifest(sample))) {
  const dir = mkdtempSync(join(tmpdir(), 'localinfer-rec-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new ConfigStore({ dataDir: dir })
  const events = [], saves = [], requests = []
  const manager = {
    emit: event => events.push(event),
    model: id => { assert.equal(id, currentModel.id); return currentModel },
    supportsLaunchScript: () => true,
    artifact: () => ({ architecture: 'qwen4exp' }),
    saveLaunchPreset: (id, value) => { saves.push({ id, ...value }); return { script: '/fixture/llama-server', presets: [{ name: value.name }], patch: value.patch } },
  }
  const recommendations = new RecommendationSources({ store, manager, fetchImpl: async (url, opts) => {
    requests.push(url)
    assert.equal(new URL(url).hostname, 'api.github.com')
    assert.equal(opts.redirect, 'error')
    return Response.json(url.includes('/commits') ? { sha: revision } : blob)
  } })
  const { source } = recommendations.upsert({ name: 'Fixture', url: 'https://github.com/sample-owner/sample-repo.git', ref: 'test/release', manifestPath: 'configs/localinfer.json' })
  return { dir, source, recommendations, events, saves, requests }
}

test('GitHub checks pin the manifest to a commit and imports a preset without changing active options', async t => {
  const { dir, source, recommendations, saves, requests } = fixture(t)
  const result = await recommendations.check(source.id, 'qwen4')
  assert.equal(result.revision, revision)
  assert.equal(result.profiles[0].compatible, true)
  assert.deepEqual(result.profiles[0].differences, [{ key: 'ctx-size', before: 8192, after: 32768 }, { key: 'cache-type-k', before: null, after: 'f16' }])
  assert.equal(requests[0], 'https://api.github.com/repos/sample-owner/sample-repo/commits/test%2Frelease')
  assert.equal(requests[1], `https://api.github.com/repos/sample-owner/sample-repo/contents/configs/localinfer.json?ref=${revision}`)
  const apply = recommendations.apply({ id: source.id, modelId: 'qwen4', entryId: 'qwen4-long', revision })
  assert.equal(apply.ok, true)
  assert.deepEqual(saves[0].patch, { options: { 'ctx-size': 32768, temp: 0.5, 'cache-type-k': 'f16' } })
  assert.equal(currentModel.options['ctx-size'], 8192)
  assert.deepEqual(new ConfigStore({ dataDir: dir }).value.settings.recommendationSources, [source])
  recommendations.upsert({ ...source, ref: 'new-branch' })
  assert.throws(() => recommendations.apply({ id: source.id, modelId: 'qwen4', entryId: 'qwen4-long', revision }), /重新检查/)
})

test('GitHub configuration rejects redirects, repository escapes, executable options and mismatched blob data', async t => {
  for (const input of ['http://github.com/one/two', 'https://github.com@127.0.0.1/one/two', 'https://github.com/one/two/../repo', 'https://github.com/one/two?token=1']) {
    assert.throws(() => normalizeRecommendationSource({ id: 'fixture', name: 'Fixture', url: input }), /GitHub/)
  }
  assert.throws(() => parseRecommendationManifest(manifest({ ...sample, options: { 'chat-template-file': '/private/script' } })), /不可导入/)
  assert.throws(() => parseRecommendationManifest(manifest({ ...sample, script: 'run this' })), /字段无效/)
  assert.throws(() => parseRecommendationManifest(manifest({ ...sample, options: { 'ctx-size': '32768' } })), /number/)
  const blob = makeBlob(manifest(sample))
  blob.sha = '8'.repeat(40)
  const { source, recommendations } = fixture(t, blob)
  await assert.rejects(recommendations.check(source.id, 'qwen4'), /内容校验失败/)
})
