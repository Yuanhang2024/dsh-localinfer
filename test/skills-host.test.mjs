import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import test from 'node:test'
import './support/host-runtime.mjs'

const { Context } = await import('@deepseek-ai/cordis')
const { Loader } = await import('@deepseek-ai/cordis-plugin-loader')
const { bundlePatchPaths, composeEntries, loadOverlayPatches, readPluginMeta, resolvePluginResource } = await import('@deepseek-ai/dsh-app-boot')
const { createScope } = await import('@deepseek-ai/dsh-scope')
const { SkillRegistry } = await import('@deepseek-ai/dsh-skill')
const { ToolsService } = await import('@deepseek-ai/dsh-tools')
const native = await import('@deepseek-ai/dsh-tool-registry-native')

const core = 'localinfer-studio'
const deploy = 'localinfer-deploy'
const maintain = 'localinfer-maintain'
const recipes = 'localinfer-recipes'
const plugins = { [core]: 'dsh-localinfer', [deploy]: 'dsh-localinfer/deploy', [maintain]: 'dsh-localinfer/maintain', [recipes]: 'dsh-localinfer/recipes' }
const tools = { [deploy]: 'localinfer_handoff', [maintain]: 'localinfer_review' }
const manifestPath = resolvePluginResource('dsh-localinfer/package.json', import.meta.url)
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
const layers = bundlePatchPaths(dirname(manifestPath), manifest.dsh.bundle).map(path => loadOverlayPatches(manifest.name, path))
const entries = composeEntries(layers, assert.fail)

test('the LocalInfer bundle exposes four distinct, default-on Host entries via its package exports', async () => {
  assert.deepEqual(entries.map(entry => entry.id).sort(), Object.keys(plugins).sort())
  for (const { id, name, disabled = false } of entries) {
    assert.equal(name, plugins[id])
    assert.equal(disabled, false, id)
    const meta = readPluginMeta(name, import.meta.url)
    assert.ok(meta, `Missing Plugin Manager metadata: ${name}`)
    assert.equal(meta.error, undefined)
    assert.match(meta.icon, /^data:image\/svg\+xml;base64,.+/)
    for (const locale of ['en', 'zh']) {
      assert.ok(meta.title?.[locale]?.trim(), `Missing ${locale} title: ${name}`)
      assert.ok(meta.description?.[locale]?.trim(), `Missing ${locale} description: ${name}`)
    }
    const plugin = await import(name)
    assert.equal(plugin.name, id)
    assert.equal(typeof plugin.apply, 'function', name)
  }
})

test('LocalInfer components remain independent through all sixteen switch combinations and reloads', { timeout: 10000 }, async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.provide('systemPrompt', { tools() {} })
  await ctx.plugin(Loader, { baseUrl: import.meta.url })
  await ctx.plugin(SkillRegistry)
  await ctx.plugin(ToolsService)
  await ctx.plugin(native)
  const agent = { id: 'localinfer-fixture' }
  createScope(ctx, agent)

  // Substitute only Studio's service; never start a manager, probe hardware or open a listener.
  let generation = 0
  const withdrawn = []
  ctx.loader.builtins.studio = {
    apply(ctx) {
      const current = ++generation
      const run = skill => async (args, signal) => {
        signal.throwIfAborted()
        return { skill, generation: current, args }
      }
      ctx.provide('localinferHandoff', {
        deploy: run(deploy), maintain: run(maintain), withdraw: kind => withdrawn.push(`localinfer-${kind}`),
      })
    },
  }
  for (const entry of entries) {
    assert.equal(entry.name, plugins[entry.id])
    await ctx.loader.create(entry.id === core ? { ...entry, name: 'cordis:studio' } : { ...entry })
  }

  const enabled = new Set([core, deploy, maintain, recipes]), seen = new Set()
  async function check() {
    await ctx.loader.await()
    // Loader waits for entry fibers, not their async ctx.inject() children.
    for (const runtime of ctx.registry.values()) await Promise.all([...runtime.fibers].map(fiber => fiber.await()))
    const skills = [deploy, maintain].filter(id => enabled.has(id))
    const names = enabled.has(core) ? skills.map(id => tools[id]) : []
    assert.equal(Boolean(ctx.get('localinferHandoff')), enabled.has(core))
    const book = ctx.get('localinferRecipes')
    assert.equal(Boolean(book), enabled.has(recipes))
    if (book) assert.equal(book.snapshot().builds.length, 7)
    seen.add([...enabled].sort().join(','))
    for (const scope of [undefined, agent]) {
      assert.deepEqual((await ctx.skills.list({ scope })).map(s => s.name), skills)
      assert.deepEqual(ctx.tools.getAll(scope).map(t => t.name).sort(), names)
    }
    for (const id of [deploy, maintain]) {
      const skill = await ctx.skills.get(id, { scope: agent })
      if (!enabled.has(id)) {
        assert.equal(skill, undefined)
        continue
      }
      assert.deepEqual(skill.invocation, { modelInvocable: true, userInvocable: true })
      assert.equal(skill.source, 'bundled')
      assert.ok(skill.description.trim())
      assert.ok(skill.content.length <= 300, `${id} should stay concise`)
      assert.ok(skill.content.includes(tools[id]), `${id} must name its own tool`)
      if (!enabled.has(core)) continue
      const target = id === deploy ? { engineType: 'llamacpp', modelPath: '/fixture/model.gguf' } : { id: 'fixture' }
      for (const args of [{}, { ...target, options: { 'ctx-size': 8192, parallel: 2 } }]) {
        const { results: [{ result }] } = await ctx.tools.execute({
          agent, signal: AbortSignal.timeout(2000),
          calls: [{ id: `call-${id}`, type: 'tool-call', name: tools[id], arguments: JSON.stringify(args) }],
        })
        assert.equal(result.isError, false, JSON.stringify(result.content))
        assert.deepEqual(JSON.parse(result.value), { skill: id, generation, args })
      }
    }
  }

  await check()
  async function change(id, remove = false) {
    const lost = [deploy, maintain].filter(skill => enabled.has(core) && enabled.has(skill) && (id === core || id === skill))
    const disabled = enabled.delete(id)
    if (!disabled) enabled.add(id)
    if (remove) await ctx.loader.remove(id)
    else await ctx.loader.update(id, { disabled })
    await check()
    assert.deepEqual(withdrawn.splice(0).sort(), lost)
  }
  // Flip one row at a time, including repeated Studio re-provisioning with both skills live.
  const cycle = [core, deploy, core, maintain, core, deploy, core]
  for (const id of [...cycle, recipes, ...cycle, recipes, core, core]) await change(id)
  assert.equal(seen.size, 16)
  for (const id of [recipes, deploy, maintain, core]) await change(id, true)
})
