import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import test from 'node:test'
import { hostService, loadModelToolSupport, loadNativeProviderSupport, loadNativeTestSupport } from '../lib/host-compat.js'

// The integration harness binds bare DSH imports to the installed runtime.
import './support/host-runtime.mjs'
const { evaluatePluginCompatibility, prepareProfileEntries } = await import('@deepseek-ai/dsh-app-boot')
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

const providerFixture = () => {
  const api = { stream() {}, streamSimple() {} }
  class PiAiAdapter {}
  return { PiAiAdapter, api, adapter: async () => ({ PiAiAdapter }), completions: async () => ({ openAICompletionsApi: () => api }) }
}

test('the installed Host evaluator accepts LocalInfer without an exemption on stable and prerelease versions', () => {
  assert.equal(Object.hasOwn(manifest.engines ?? {}, 'dsh'), false)
  for (const [name, range] of Object.entries(manifest.peerDependencies)) {
    if (/^@deepseek-ai\/dsh(?:-|$)/.test(name)) assert.equal(range, '*')
  }
  assert.equal(evaluatePluginCompatibility(manifest), undefined)
  for (const version of ['0.0.0-rc.1', '0.2.0', '1.0.0-preview.1+fixture', '99.0.0']) {
    assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined)
  }
})

test('the Host preflight admits the actual plugin entry in an isolated profile with no compatibility grants', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-localinfer-host-compat-'))
  t.after(() => {
    const target = realpathSync(dir)
    assert(target.startsWith(realpathSync(tmpdir()) + sep + 'dsh-localinfer-host-compat-'))
    rmSync(target, { recursive: true, force: true })
  })
  const context = { get: name => name === 'profileContext' ? { dir } : undefined }
  const entry = { name: new URL('../lib/index.js', import.meta.url).href, id: 'localinfer-fixture' }
  const result = prepareProfileEntries(context, [entry], import.meta.url)
  assert.deepEqual(result, [entry])
  assert.notStrictEqual(result[0], entry)
})

test('the Host matches an exemption to the exact plugin and runtime versions without rewriting requirements', () => {
  const runtime = '1.0.0-rc.3+fixture'
  const plugin = { ...manifest, peerDependencies: { ...manifest.peerDependencies, '@deepseek-ai/dsh-llm': '<1.0.0-rc.1' } }
  const key = `${plugin.name}@${plugin.version}`
  const result = evaluatePluginCompatibility(plugin, {}, runtime)
  assert.equal(result.exempted, false)
  assert.deepEqual(result.requirements, { '@deepseek-ai/dsh-llm': '<1.0.0-rc.1' })
  assert.equal(evaluatePluginCompatibility(plugin, { [key]: ['1.0.0-rc.3'] }, runtime).exempted, false)
  assert.equal(evaluatePluginCompatibility(plugin, { [`${plugin.name}@99.0.0`]: [runtime] }, runtime).exempted, false)
  assert.equal(evaluatePluginCompatibility(plugin, { [key]: [runtime] }, runtime).exempted, true)
})

test('service capability checks preserve scoped lookup and tolerate missing services and methods', () => {
  const llm = { listProviders() { return [] } }
  const ctx = { get: name => name === 'llm' ? llm : undefined }
  assert.equal(hostService(ctx, 'llm', ['listProviders']), llm)
  assert.equal(hostService(ctx, 'llm', ['registerAdapter']), undefined)
  assert.equal(hostService(ctx, 'tools', ['register']), undefined)
  assert.equal(hostService({ llm }, 'llm', ['listProviders']), llm)
  assert.equal(hostService({ llm, get() {} }, 'llm'), undefined)
  assert.equal(hostService({ get() { throw new Error('inactive scope') } }, 'llm'), undefined)
})

test('native provider support requires streaming and keeps image attachments optional', async () => {
  const { PiAiAdapter, api, adapter, completions } = providerFixture()
  const missing = async () => { throw new Error('Optional module is unavailable') }
  const supported = await loadNativeProviderSupport({ adapter, completions, llm: missing })
  assert.equal(supported.PiAiAdapter, PiAiAdapter)
  assert.equal(supported.openAICompletionsApi(), api)
  assert.equal(supported.resolveImageAttachmentAccess, undefined)
  assert.equal(await loadNativeProviderSupport({ adapter: missing, completions }), undefined)
  assert.equal(await loadNativeProviderSupport({ adapter, completions: async () => ({ openAICompletionsApi: () => ({ stream() {} }) }) }), undefined)
  assert.equal(await loadNativeProviderSupport({ adapter, completions: async () => ({ openAICompletionsApi: () => { throw new Error('Factory unavailable') } }) }), undefined)
})

test('optional capability loaders resolve the real ASAR exports independently', async () => {
  const [provider, tools, nativeTest] = await Promise.all([loadNativeProviderSupport(), loadModelToolSupport(), loadNativeTestSupport()])
  assert.equal(typeof provider?.PiAiAdapter, 'function')
  assert.equal(typeof provider?.openAICompletionsApi().stream, 'function')
  assert.equal(typeof tools?.defineTool, 'function')
  assert.equal(typeof nativeTest?.createUserMessage, 'function')
  assert.equal(await loadModelToolSupport(async () => ({})), undefined)
  assert.equal(await loadNativeTestSupport(async () => ({})), undefined)
})
