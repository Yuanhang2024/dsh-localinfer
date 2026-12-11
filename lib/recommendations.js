import { createHash, randomUUID } from 'node:crypto'
import { BACKEND_IDS, backendFor } from './backends.js'
import { ConfigError, normalizeRecommendationSource, validateOptions } from './config.js'

const MANIFEST_LIMIT = 128 * 1024
const SNAPSHOT_TTL = 30 * 60 * 1000
const ID = /^[a-z0-9][a-z0-9_.-]{0,95}$/
const COMMIT = /^[a-f0-9]{40}$/
const matchKeys = new Set(['modelId', 'nameIncludes', 'architecture'])
const profileKeys = new Set(['id', 'name', 'description', 'backendId', 'match', 'options'])
const optionKeys = new Set([
  'ctx-size', 'max-context', 'max-model-len', 'parallel', 'max-running', 'max-concurrency', 'max-num-seqs',
  'batch-size', 'ubatch-size', 'prefill-chunk', 'threads', 'threads-batch', 'n-gpu-layers',
  'cache-type-k', 'cache-type-v', 'kv-dtype', 'kv', 'ple-io', 'load-mode', 'lazy-mode', 'flash-attn',
  'gpu-memory-utilization', 'dtype', 'tensor-parallel-size', 'vram-reserve-mib',
  'temp', 'top-p', 'top-k', 'min-p', 'repeat-penalty', 'repeat-last-n', 'seed', 'reasoning-effort',
  'spec', 'spec-type', 'drafter', 'draft-tokens', 'ngram-draft-tokens', 'spec-draft-n-min', 'spec-draft-n-max',
  'spec-draft-p-min', 'spec-ngram-simple-size-n', 'spec-ngram-simple-size-m', 'spec-ngram-simple-min-hits',
  'spec-ngram-mod-n-match', 'spec-ngram-mod-n-min', 'spec-ngram-mod-n-max', 'adaptive-mtp', 'no-cuda-graph',
])
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const cleanText = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value)
const failure = (message, status = 400) => new ConfigError(message, status)

export function parseRecommendationManifest(bytes) {
  if (bytes.byteLength > MANIFEST_LIMIT) throw failure('推荐配置文件超过 128 KiB')
  let manifest
  try { manifest = JSON.parse(bytes.toString('utf8')) }
  catch { throw failure('推荐配置文件必须是 JSON') }
  if (!object(manifest) || manifest.version !== 1 || Object.keys(manifest).some(key => !['version', 'profiles'].includes(key)) || !Array.isArray(manifest.profiles) || manifest.profiles.length > 128) {
    throw failure('推荐配置需要 version 1 和最多 128 个 profiles')
  }
  const ids = new Set()
  return manifest.profiles.map(row => {
    if (!object(row) || Object.keys(row).some(key => !profileKeys.has(key)) || typeof row.id !== 'string' || !ID.test(row.id) || ids.has(row.id) || !cleanText(row.name, 100)) {
      throw failure('推荐配置标识、名称或字段无效')
    }
    if (!BACKEND_IDS.includes(row.backendId) || backendFor(row.backendId).endpointOnly || row.description !== undefined && !cleanText(row.description, 600)) {
      throw failure(`推荐配置 ${row.id} 的后端或说明无效`)
    }
    const match = row.match ?? {}
    if (!object(match) || Object.entries(match).some(([key, value]) => !matchKeys.has(key) || !cleanText(value, 180))) {
      throw failure(`推荐配置 ${row.id} 的匹配条件无效`)
    }
    const schema = new Map(backendFor(row.backendId).parameters.map(field => [field.key, field]))
    if (!object(row.options) || !Object.keys(row.options).length || Object.keys(row.options).length > 64) {
      throw failure(`推荐配置 ${row.id} 需要模型参数`)
    }
    for (const [key, value] of Object.entries(row.options)) {
      if (!optionKeys.has(key) || !schema.has(key) || value === null || typeof value === 'string' && !/^[a-zA-Z0-9_.,+ -]{1,120}$/.test(value)) {
        throw failure(`推荐配置 ${row.id} 包含不可导入的参数 ${key}`)
      }
    }
    validateOptions(row.options, row.backendId)
    ids.add(row.id)
    return { id: row.id, name: row.name.trim(), backendId: row.backendId, description: row.description?.trim() ?? '', match, options: row.options }
  })
}

async function githubJSON(fetchImpl, url, signal) {
  const response = await fetchImpl(url, {
    method: 'GET', redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(12_000), ...(signal ? [signal] : [])]),
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'DSH-LocalInfer' },
  }).catch(error => { throw failure(`无法读取 GitHub 推荐配置，${error.message}`, 502) })
  if (!response.ok) {
    await response.body?.cancel()
    throw failure(`GitHub 推荐配置读取失败，HTTP ${response.status}`, 502)
  }
  const reader = response.body?.getReader()
  if (!reader) throw failure('GitHub 返回了空的推荐配置', 502)
  const chunks = []
  let length = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > 2 * 1024 * 1024) {
        await reader.cancel()
        throw failure('GitHub 推荐配置响应过大', 502)
      }
      chunks.push(Buffer.from(value))
    }
    return JSON.parse(Buffer.concat(chunks, length).toString('utf8'))
  } catch (error) {
    if (error instanceof ConfigError) throw error
    throw failure('GitHub 推荐配置响应读取失败', 502)
  } finally { reader.releaseLock() }
}

function sameSource(a, b) { return JSON.stringify(a) === JSON.stringify(b) }
const fold = value => String(value ?? '').normalize('NFC').toLowerCase()

export class RecommendationSources {
  constructor({ store, manager, fetchImpl = fetch }) {
    this.store = store
    this.manager = manager
    this.fetch = fetchImpl
    this.snapshots = new Map()
  }

  list() { return { sources: structuredClone(this.store.value.settings.recommendationSources ?? []) } }

  source(id) {
    const source = this.list().sources.find(item => item.id === id)
    if (!source) throw failure('找不到此推荐配置源', 404)
    return source
  }

  upsert(input) {
    if (!object(input)) throw failure('推荐配置源资料无效')
    const source = normalizeRecommendationSource({ ...input, id: input.id ?? `rec-${randomUUID()}` })
    this.store.update(value => {
      const sources = value.settings.recommendationSources ??= []
      const index = sources.findIndex(item => item.id === source.id)
      if (index === -1) sources.push(source); else sources[index] = source
    })
    this.snapshots.delete(source.id)
    this.manager.emit('change')
    return { source, ...this.list() }
  }

  remove(id) {
    this.source(id)
    this.store.update(value => {
      value.settings.recommendationSources = value.settings.recommendationSources.filter(source => source.id !== id)
    })
    this.snapshots.delete(id)
    this.manager.emit('change')
    return this.list()
  }

  compatible(profile, model) {
    if (!model || (model.engineType ?? 'ninfer') !== profile.backendId || !this.manager.supportsLaunchScript(model)) return false
    const { match } = profile
    if (match.modelId && match.modelId !== model.id) return false
    if (match.nameIncludes && !fold(model.name).includes(fold(match.nameIncludes))) return false
    if (match.architecture) {
      const artifact = this.manager.artifact(model)
      const meta = artifact.modelConfig ?? artifact.config ?? {}
      const candidates = [model.architecture, artifact.architecture, meta.model_type, ...(Array.isArray(meta.architectures) ? meta.architectures : [])]
      if (!candidates.some(name => fold(name) === fold(match.architecture))) return false
    }
    return true
  }

  present(snapshot, model) {
    const current = model?.options ?? {}
    return {
      source: snapshot.source, revision: snapshot.revision, checkedAt: new Date(snapshot.checkedAt).toISOString(),
      profiles: snapshot.profiles.map(profile => ({
        ...profile, compatible: this.compatible(profile, model),
        differences: Object.entries(profile.options).filter(([key, value]) => current[key] !== value)
          .map(([key, value]) => ({ key, before: current[key] ?? null, after: value })),
      })),
    }
  }

  async check(id, modelId, signal) {
    const source = this.source(id)
    const [owner, repo] = new URL(source.url).pathname.slice(1).split('/')
    const base = `https://api.github.com/repos/${owner}/${repo}`
    const head = await githubJSON(this.fetch, source.ref ? `${base}/commits/${encodeURIComponent(source.ref)}` : `${base}/commits?per_page=1`, signal)
    const revision = (Array.isArray(head) ? head[0] : head)?.sha
    if (typeof revision !== 'string' || !COMMIT.test(revision)) throw failure('GitHub 未返回有效的提交标识', 502)
    const previous = this.snapshots.get(id)
    if (previous?.revision === revision && sameSource(previous.source, source)) {
      previous.checkedAt = Date.now()
      return this.present(previous, modelId ? this.manager.model(modelId) : null)
    }
    const path = source.manifestPath.split('/').map(encodeURIComponent).join('/')
    const asset = await githubJSON(this.fetch, `${base}/contents/${path}?ref=${revision}`, signal)
    if (asset?.type !== 'file' || asset.encoding !== 'base64' || !Number.isSafeInteger(asset.size) || asset.size < 1 || asset.size > MANIFEST_LIMIT || typeof asset.content !== 'string' || !COMMIT.test(asset.sha ?? '')) {
      throw failure('推荐配置源需要有效的 GitHub JSON 文件', 502)
    }
    const bytes = Buffer.from(asset.content, 'base64')
    const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
    if (bytes.length !== asset.size || blob !== asset.sha) throw failure('GitHub 推荐配置的内容校验失败', 502)
    const profiles = parseRecommendationManifest(bytes)
    if (!sameSource(source, this.source(id))) throw failure('推荐配置源已更改，请重新检查', 409)
    const snapshot = { source, revision, checkedAt: Date.now(), profiles }
    this.snapshots.set(id, snapshot)
    return this.present(snapshot, modelId ? this.manager.model(modelId) : null)
  }

  apply({ id, modelId, entryId, revision }) {
    const source = this.source(id)
    const snapshot = this.snapshots.get(id)
    if (!snapshot || snapshot.revision !== revision || !sameSource(snapshot.source, source) || Date.now() - snapshot.checkedAt > SNAPSHOT_TTL) {
      throw failure('请重新检查推荐配置源后保存预设', 409)
    }
    const profile = snapshot.profiles.find(item => item.id === entryId)
    const model = this.manager.model(modelId)
    if (!profile || !this.compatible(profile, model)) throw failure('此推荐配置与所选模型或后端不匹配', 409)
    const options = { ...model.options, ...profile.options }
    delete options['api-key']
    const presetName = `推荐 · ${source.name.slice(0, 28)} · ${profile.name.slice(0, 36)} · ${profile.id.slice(0, 7)}`
    const result = this.manager.saveLaunchPreset(modelId, { name: presetName, patch: { options } })
    return { ok: true, presetName, revision, ...result }
  }
}
