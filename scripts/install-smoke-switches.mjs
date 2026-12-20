// Exercise the services behind the Plugins page, not a simulated page or a raw Loader change.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const [, , scratch, installedProfile] = process.argv
assert(process.versions.electron && process.env.ELECTRON_RUN_AS_NODE === '1')
assert.match(process.env.LOCALINFER_SMOKE_ARCHIVE_SHA256, /^[a-f0-9]{64}$/)
assert.equal(installedProfile, 'localinfer-install-smoke')
assert.equal(realpathSync(scratch), scratch)
assert.equal(realpathSync(tmpdir()), join(scratch, 'temp'))
assert(basename(scratch).startsWith('dsh-localinfer-install-smoke-'))
const home = join(scratch, 'dsh')
assert.equal(realpathSync(process.env.DSH_HOME), home)
const pkg = 'dsh-localinfer'
const profiles = join(home, 'profiles')
assert.equal(realpathSync(profiles), profiles)
const source = realpathSync(join(profiles, installedProfile, 'node_modules', pkg))
assert(source.startsWith(scratch + sep), 'Use only the archive installed in this temporary profile.')
assert(!existsSync(join(source, 'docs', 'screenshots')), 'Do not ship the repository gallery.')
for (const [file, anchor] of [['README.md', '#screenshots'], ['README.zh-CN.md', '#界面截图']]) {
  const text = readFileSync(join(source, file), 'utf8')
  assert(!text.includes('docs/screenshots/') && text.includes(`${anchor})`), `Missing GitHub gallery link in ${file}`)
}
const name = 'localinfer-switch-smoke'
const dir = join(profiles, name)
mkdirSync(dir, { mode: 0o700 })
const modules = join(dir, 'node_modules')
mkdirSync(modules)
symlinkSync(source, join(modules, pkg), 'junction')
const fixture = (file, value) => {
  const path = join(dir, file)
  writeFileSync(path, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 })
  return path
}
// Use only the package just installed by this test. Do not load a desktop preset, user
// overrides, other bundles, authentication data, or any remote deployment settings.
fixture('package.json', { private: true, dependencies: { [pkg]: `link:${source}` }, dsh: { profile: { bundles: [pkg] } } })
const root = fixture('cordis.yml', [])
const overlay = fixture('client.yml', [{ insert: ['client-modules', 'client-ui-renderer', 'client-ui-layout', 'client-ui-sidebar']
  .map(id => ({ id, name: `@deepseek-ai/dsh-${id}` })) }])
const hostModules = join(process.env.DSH_TEST_RUNTIME_ROOT, 'node_modules', '@deepseek-ai')
const installAnchor = join(hostModules, 'dsh', 'package.json')
const hostModule = name => import(pathToFileURL(join(hostModules, `dsh-${name}`, 'lib', 'index.js')).href)
const { boot, createRuntimeResolution, loadProfileDirectory, PluginPackages, readProfilePatches } = await hostModule('app-boot')
const { PluginManager } = await hostModule('plugin-manager')
const { detailImage } = await hostModule('plugin-detail')
const { default: Hmr } = await hostModule('hmr')
const { TimerService } = await import(pathToFileURL(join(hostModules, 'cordis-plugin-timer', 'lib', 'index.js')).href)
const { SkillRegistry } = await hostModule('skill')
const { ToolsService } = await hostModule('tools')
const nativeTools = await hostModule('tool-registry-native')
const profile = loadProfileDirectory(name, dir, installAnchor)
assert.deepEqual(profile.skippedBundles, [])
assert.deepEqual(profile.layers.map(layer => layer.packageName), [pkg])
const facts = { name, dir, home, installAnchor, patchPath: profile.patchPath, cwd: scratch,
  startedBundles: [pkg], overlayPaths: [overlay], telemetryDisabledEnv: '1' }
const resolution = await createRuntimeResolution({ installAnchor, profile, home })
const routes = new Set()
const ready = new Set()
const ctx = await boot(name, root, readProfilePatches(name, facts), async host => {
  host.provide('profileContext', facts)
  if (!host.get('appReady')) host.provide('appReady', { onReady(fn) {
    ready.add(fn)
    return () => { ready.delete(fn) }
  } })
  await host.plugin(PluginPackages, { resolution })
  host.provide('systemPrompt', { tools() {} })
  await host.plugin(SkillRegistry)
  await host.plugin(ToolsService)
  await host.plugin(nativeTools)
  host.provide('webServer', { host: '127.0.0.1', protocol: 'http:', register({ path }) {
    assert(!routes.has(path), `Duplicate route ${path}`)
    routes.add(path)
    return () => { routes.delete(path) }
  } })
  await host.plugin(TimerService)
  await host.plugin(Hmr, { root: [] })
  await host.plugin(PluginManager)
})
try {
  for (const fn of ready) fn()
  const manager = ctx.get('pluginManager')
  assert(manager, 'Plugin Manager must be mounted')
  assert(ctx.get('hmr'), 'Profile HMR must be mounted')
  const components = ['studio', 'recipes', 'deploy', 'maintain']
  const enabled = new Set(components)
  const id = part => `include:localinfer-${part}`
  async function checkDetails() {
    for (const [language, path] of [['zh-CN', 'docs/DETAIL.zh.md'], ['en-US', 'docs/DETAIL.md']]) {
      const detail = await manager.readBundleDetail(pkg, language)
      assert.equal(detail.origin, 'locale')
      assert.equal(detail.path, path)
      assert.equal(detail.markdown, readFileSync(join(source, path), 'utf8'))
      const image = /^!\[([^\]\r\n]+)\]\((preview\.svg)\)$/.exec(detail.markdown.trim())
      assert(image && image[1].includes('LocalInfer'))
      const asset = detailImage(detail.path, image[2])
      assert.deepEqual(asset, { path: 'docs/preview.svg', mediaType: 'image/svg+xml' })
      assert.match(readFileSync(join(source, asset.path), 'utf8'), /^<svg [^>]*viewBox="0 0 640 300"/)
    }
  }
  async function check(selected) {
    await ctx.loader.await()
    for (const row of ctx.registry.values()) await Promise.all([...row.fibers].map(fiber => fiber.await()))
    const [bundle] = await manager.listBundles({ names: [pkg] })
    assert.equal(bundle.installed, true)
    assert.equal(bundle.availability, 'profile')
    assert.equal(bundle.enabled, selected)
    assert.equal(bundle.error, undefined)
    assert.equal(bundle.readOnlyReason, undefined)
    assert.equal(bundle.rows.length, components.length)
    for (const { meta } of [bundle, ...bundle.rows]) {
      assert.equal(meta?.error, undefined)
      assert.match(meta.icon, /^data:image\/svg\+xml;base64,/)
      for (const language of ['zh', 'en']) {
        assert.match(meta.title[language], /^LocalInfer/)
        assert(meta.description[language].trim())
      }
    }
    const plugins = await manager.listPlugins()
    const on = part => selected && enabled.has(part)
    for (const part of components) {
      const row = bundle.rows.find(entry => entry.rowId === `localinfer-${part}`)
      const plugin = plugins.find(entry => entry.entryId === id(part))
      assert.equal(row.entryId, selected ? id(part) : undefined)
      if (selected) {
        assert.equal(plugin.patchId, row.rowId)
        assert.equal(plugin.moduleName, row.moduleName)
        assert.equal(plugin.readOnlyReason, undefined)
        assert.equal(plugin.enabled, on(part))
        assert.equal(plugin.fiberPhase, on(part) ? 'active' : null)
      } else assert.equal(plugin, undefined)
    }
    assert.equal(ctx.get('clientModules').graph().entries.filter(entry => entry.id === pkg).length, Number(on('studio')))
    assert.equal(routes.has('/plugins/dsh-localinfer/status'), on('studio'))
    if (!on('studio')) assert.deepEqual([...routes].filter(path => /^\/plugins\/dsh-(localinfer|ninfer)\//.test(path)), [])
    assert.equal(!!ctx.get('localinferHandoff'), on('studio'))
    assert.equal(!!ctx.get('localinferRecipes'), on('recipes'))
    assert.deepEqual((await ctx.skills.list()).map(skill => skill.name).sort(),
      ['deploy', 'maintain'].filter(on).map(part => `localinfer-${part}`))
    for (const [part, key] of [['deploy', 'handoff'], ['maintain', 'review'], ['recipes', 'recipes']]) {
      assert.equal(!!ctx.tools.get(`localinfer_${key}`), on('studio') && on(part), `tool: ${key}`)
    }
  }
  const initial = ctx.get('localinferHandoff')
  await check(true)
  await checkDetails()
  for (const part of ['deploy', 'maintain', 'recipes', 'studio', 'bundle']) {
    for (const on of [false, true]) {
      const change = part === 'bundle' ? await manager.setBundleEnabled(pkg, on) : await manager.setPluginEnabled(id(part), on)
      assert.equal(change.application, 'applied', JSON.stringify(change))
      assert.equal(change.changed, true)
      if (part !== 'bundle') on ? enabled.add(part) : enabled.delete(part)
      await check(part !== 'bundle' || on)
      if (part === 'bundle') await checkDetails()
      if (!['studio', 'bundle'].includes(part)) assert.equal(ctx.get('localinferHandoff'), initial)
    }
  }
  console.log(JSON.stringify({ pluginManager: 'applied', components, bundle: 'off/on', link: true, details: ['zh-CN', 'en-US'] }))
} finally {
  await ctx.fiber.dispose()
}
