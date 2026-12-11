import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isAsarRuntime, resolveTestHost } from '../../scripts/test-host-paths.mjs'

const electronNodeMode = Boolean(process.versions.electron) && process.env.ELECTRON_RUN_AS_NODE === '1'
const configuredRoot = process.env.DSH_TEST_RUNTIME_ROOT || (electronNodeMode ? resolveTestHost().runtimeRoot : undefined)
if (!configuredRoot) {
  throw new Error('Set DSH_TEST_RUNTIME_ROOT to a prepared DSH runtime, or run the Host tests with the installed Electron in Node mode.')
}
export const runtimeRoot = resolve(configuredRoot)
if (isAsarRuntime(runtimeRoot) && !electronNodeMode) {
  throw new Error('An ASAR runtime needs Electron in Node mode. Use the Host test runner with DSH_TEST_ELECTRON, or set DSH_TEST_RUNTIME_ROOT to an unpacked runtime.')
}
const runtimeManifest = resolve(runtimeRoot, 'package.json')
if (!existsSync(runtimeManifest) || !existsSync(resolve(runtimeRoot, 'node_modules/@deepseek-ai/dsh-llm/package.json'))) {
  throw new Error(`DSH_TEST_RUNTIME_ROOT must point to a complete DSH runtime: ${runtimeRoot}`)
}

// Prefer the same Host packages for the plugin and its integration tests.
const projectURL = new URL('../../', import.meta.url).href
const runtimeURL = pathToFileURL(runtimeRoot + '/').href
const runtimeParent = pathToFileURL(runtimeManifest).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL
    const fromProject = parent?.startsWith(projectURL) && !parent.startsWith(runtimeURL)
    if (fromProject && (specifier.startsWith('@deepseek-ai/') || specifier.startsWith('@earendil-works/'))) {
      return nextResolve(specifier, { ...context, parentURL: runtimeParent })
    }
    return nextResolve(specifier, context)
  },
})

export const installedURL = path => pathToFileURL(resolve(runtimeRoot, 'node_modules', path)).href

export async function createNativeHarness(manager, gateway, options) {
  const { LlmRuntime } = await import('@deepseek-ai/dsh-llm')
  const { registerProvider } = await import('../../lib/provider.js')
  const cleanups = []
  const notifications = []
  const services = new Map()
  const ctx = {
    get: name => services.get(name),
    logger: { warn() {}, error() {} },
    events: { dispatch: (_mode, [name]) => [() => notifications.push(name)] },
    waterfall: (_target, _name, _options, fallback) => fallback(),
    effect(factory) {
      const value = factory()
      let cleanup = typeof value?.next === 'function' ? value.next().value : value
      const dispose = () => {
        if (typeof cleanup !== 'function') return
        const run = cleanup
        cleanup = null
        return run()
      }
      cleanups.push(dispose)
      return dispose
    },
  }
  const llm = Object.create(LlmRuntime.prototype)
  Object.assign(llm, { ctx, adapters: new Map(), directory: new Map(), discoveries: new Map() })
  services.set('llm', llm)
  ctx.llm = llm
  const adapter = await registerProvider(ctx, manager, gateway, options)
  const close = () => {
    while (cleanups.length) cleanups.pop()()
  }
  return { ctx, services, llm, adapter, notifications, close }
}
