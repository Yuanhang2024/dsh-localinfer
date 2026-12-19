import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, rmdir, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { discoverLocalAppPaths, huggingFaceHubPath } from '../lib/local-app-paths.js'

async function fixture(t) {
  const parent = await realpath(tmpdir())
  const home = await mkdtemp(join(parent, 'localinfer-apps-'))
  t.after(async () => {
    assert.equal(dirname(await realpath(home)), parent)
    await rm(home, { recursive: true })
  })
  return home
}

async function folder(...parts) {
  const path = join(...parts)
  await mkdir(path, { recursive: true })
  return path
}

async function file(path, contents = 'fixture') {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, contents)
  return path
}

function discover(home, env = {}, hostPlatform = 'linux') {
  return discoverLocalAppPaths({ home, env, hostPlatform })
}

test('Hugging Face Hub paths follow official precedence without checking existence', async t => {
  const home = await fixture(t)
  const override = join(home, 'custom hub')
  const legacy = join(home, 'legacy hub')
  const hfHome = join(home, 'hf home')
  const xdgHome = join(home, 'cache home')
  const hub = env => huggingFaceHubPath({ home, env })
  assert.equal(hub({ HF_HUB_CACHE: override, HUGGINGFACE_HUB_CACHE: legacy, HF_HOME: hfHome, XDG_CACHE_HOME: xdgHome }), override)
  assert.equal(hub({ HF_HUB_CACHE: 'relative', HUGGINGFACE_HUB_CACHE: legacy, HF_HOME: hfHome, XDG_CACHE_HOME: xdgHome }), legacy)
  assert.equal(hub({ HF_HUB_CACHE: '', HUGGINGFACE_HUB_CACHE: '\0', HF_HOME: '~/hf home', XDG_CACHE_HOME: xdgHome }), join(hfHome, 'hub'))
  assert.equal(hub({ HF_HOME: '~another-user/hf', XDG_CACHE_HOME: '~/cache home' }), join(xdgHome, 'huggingface', 'hub'))
  assert.equal(hub({}), join(home, '.cache', 'huggingface', 'hub'))
  assert.equal(hub({ HF_HUB_CACHE: '~/custom hub' }), override)
})

test('a shared Hugging Face cache alone leaves both application rows empty', async t => {
  const home = await fixture(t)
  await folder(home, '.cache', 'huggingface', 'hub')
  await folder(home, 'unrelated', '.unsloth', 'studio', 'models')
  await folder(home, 'unrelated', '.lmstudio', 'models')
  assert.deepEqual(await discover(home), [
    { id: 'lm-studio', modelRoots: [], runtimeDirectories: [] },
    { id: 'unsloth', modelRoots: [], runtimeDirectories: [] },
  ])
})

test('LM Studio finds redirected model roots from BOM settings, the default and the legacy cache', async t => {
  const home = await fixture(t)
  const studio = await folder(home, 'relocated studio')
  const downloads = await folder(home, 'actual downloads')
  const alias = join(home, 'downloads alias')
  await symlink(downloads, alias, process.platform === 'win32' ? 'junction' : 'dir')
  await file(join(studio, 'settings.json'), '\uFEFF' + JSON.stringify({ downloadsFolder: '~/downloads alias' }))
  await symlink(downloads, join(studio, 'models'), process.platform === 'win32' ? 'junction' : 'dir')
  const defaultModels = await folder(home, '.lmstudio', 'models')
  const legacyModels = await folder(home, '.cache', 'lm-studio', 'models')
  const [lm] = await discover(home, { LMSTUDIO_HOME: '~/relocated studio' })
  assert.deepEqual(lm, {
    id: 'lm-studio', modelRoots: [await realpath(downloads), await realpath(defaultModels), await realpath(legacyModels)], runtimeDirectories: [],
  })
})

test('LM Studio ignores malformed, oversized, non-regular and unusable settings', async t => {
  const home = await fixture(t)
  const defaultModels = await folder(home, '.lmstudio', 'models')
  const downloads = await folder(home, 'other downloads')
  const ordinaryFile = await file(join(home, 'a file'))
  const settings = join(home, '.lmstudio', 'settings.json')
  const expected = [await realpath(defaultModels)]
  await mkdir(settings)
  assert.deepEqual((await discover(home))[0].modelRoots, expected)
  await rmdir(settings)
  for (const contents of [
    '{invalid', 'null', '{"downloadsFolder":42}', '{"downloadsFolder":["~/other downloads"]}',
    '{"downloadsFolder":"other downloads"}', JSON.stringify({ downloadsFolder: ordinaryFile }),
    JSON.stringify({ downloadsFolder: downloads }) + ' '.repeat(64 * 1024),
  ]) {
    await file(settings, contents)
    assert.deepEqual((await discover(home))[0].modelRoots, expected)
  }
})

test('LM Studio ignores settings symlink targets', async t => {
  const home = await fixture(t)
  const downloads = await folder(home, 'other downloads')
  const target = await file(join(home, 'unrelated-config.json'), JSON.stringify({ downloadsFolder: downloads }))
  await folder(home, '.lmstudio')
  try {
    await symlink(target, join(home, '.lmstudio', 'settings.json'), 'file')
  } catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code)) return t.skip('File symlinks require Windows developer mode or elevation')
    throw error
  }
  assert.deepEqual((await discover(home))[0].modelRoots, [])
})

test('LM Studio sorts installed backends numerically and checks bundled llmster backends afterward', async t => {
  const home = await fixture(t)
  const studio = join(home, 'relocated')
  const backends = join(studio, 'extensions', 'backends')
  const old = join(backends, 'llama.cpp-linux-arm64-2.9.0')
  const recent = join(backends, 'llama.cpp-linux-arm64-2.10.0')
  const bundle = version => join(studio, 'llmster', version, '.bundle', 'bin', 'extensions', 'backends', 'llama.cpp-linux-arm64-3.0.0')
  await file(join(old, 'llama-server'))
  await file(join(recent, 'llama-server'))
  await file(join(bundle('0.9.0'), 'llama-server'))
  await file(join(bundle('0.10.0'), 'llama-server'))
  await file(join(bundle('not-a-version'), 'llama-server'))
  await file(join(backends, 'unrelated-3.1.0', 'llama-server'))
  await file(join(backends, 'llama.cpp-linux-arm64-3.3.0', 'unknown', 'llama-server'))
  await mkdir(join(backends, 'llama.cpp-linux-arm64-3.7.0', 'llama-server'), { recursive: true })
  await file(join(backends, 'llama.cpp-win-arm64-3.6.0', 'llama-server.exe'))
  const [lm] = await discover(home, { LMSTUDIO_HOME: studio })
  assert.deepEqual(lm.runtimeDirectories, [recent, old, bundle('0.10.0'), bundle('0.9.0')])
})

test('LM Studio limits extension probes while retaining the newest numeric versions', async t => {
  const home = await fixture(t)
  const directory = index => join(home, '.lmstudio', 'extensions', 'backends', `llama.cpp-linux-2.${index}.0`)
  for (let i = 1; i <= 40; i++) await file(join(directory(i), 'llama-server'))
  const [lm] = await discover(home)
  assert.deepEqual(lm.runtimeDirectories, Array.from({ length: 32 }, (_, i) => directory(40 - i)))
})

test('Unsloth discovers Studio models, its isolated cache, its shared cache and both managed runtimes', async t => {
  const home = await fixture(t)
  const studio = join(home, '.unsloth', 'studio')
  const models = await folder(studio, 'models')
  const isolated = await folder(studio, 'cache', 'huggingface', 'hub')
  const shared = await folder(home, 'hf home', 'hub')
  await folder(studio, 'cache', 'hf', 'hub')
  const built = dirname(await file(join(home, '.unsloth', 'llama.cpp', 'build', 'bin', 'llama-server')))
  const bonsai = dirname(await file(join(home, '.unsloth', 'llama.cpp-bonsai', 'bin', 'llama-server')))
  const [, unsloth] = await discover(home, { HF_HOME: '~/hf home' })
  assert.deepEqual(unsloth, {
    id: 'unsloth', modelRoots: [await realpath(models), await realpath(isolated), await realpath(shared)], runtimeDirectories: [built, bonsai],
  })
})

test('Unsloth selects the Studio home by environment precedence and checks master runtime siblings', async t => {
  const home = await fixture(t)
  const primary = await folder(home, 'studio data', 'models')
  const alias = await folder(home, 'studio alias', 'models')
  const master = await folder(home, 'master')
  const portable = await folder(master, 'studio', 'models')
  const fallback = await folder(home, '.unsloth', 'studio', 'models')
  const compiled = dirname(await file(join(master, 'llama.cpp', 'bin', 'llama-server')))
  const env = { UNSLOTH_STUDIO_HOME: '~/studio data', STUDIO_HOME: '~/studio alias', UNSLOTH_HOME: master }
  for (const [options, selected] of [[env, primary], [{ ...env, UNSLOTH_STUDIO_HOME: 'relative' }, alias], [{ UNSLOTH_HOME: master }, portable]]) {
    const [, unsloth] = await discover(home, options)
    assert.deepEqual(unsloth.modelRoots, [await realpath(selected), await realpath(fallback)])
    assert.deepEqual(unsloth.runtimeDirectories, [compiled])
  }
})

test('a known Studio installer marker associates the shared cache without reading its contents', async t => {
  const home = await fixture(t)
  const shared = await folder(home, '.cache', 'huggingface', 'hub')
  await file(join(home, '.unsloth', 'studio', 'share', 'studio.conf'), 'unparsed installer marker')
  const [, unsloth] = await discover(home)
  assert.deepEqual(unsloth.modelRoots, [await realpath(shared)])
  assert.deepEqual(unsloth.runtimeDirectories, [])
})

test('Windows looks for .exe servers in Release layouts using actual filesystem paths', async t => {
  const home = await fixture(t)
  const lm = dirname(await file(join(home, '.lmstudio', 'extensions', 'backends', 'llama.cpp-win-x64-2.1.0', 'bin', 'Release', 'llama-server.exe')))
  const managed = dirname(await file(join(home, '.unsloth', 'llama.cpp', 'build', 'bin', 'Release', 'llama-server.exe')))
  const bonsai = dirname(await file(join(home, '.unsloth', 'llama.cpp-bonsai', 'build', 'Release', 'llama-server.exe')))
  const override = dirname(await file(join(home, 'managed override', 'Release', 'llama-server.exe')))
  const exact = await file(join(home, 'explicit', 'llama-server.exe'))
  const wrong = await file(join(home, 'explicit', 'llama-server'))
  const env = { UNSLOTH_LLAMA_CPP_PATH: '~/managed override', LLAMA_SERVER_PATH: exact }
  const [lmStudio, unsloth] = await discover(home, env, 'win32')
  assert.deepEqual(lmStudio.runtimeDirectories, [lm])
  assert.deepEqual(unsloth.runtimeDirectories, [dirname(exact), override, managed, bonsai])
  assert.deepEqual((await discover(home, { ...env, LLAMA_SERVER_PATH: wrong }, 'win32'))[1].runtimeDirectories, [override, managed, bonsai])
})

test('an exact generic server override provides a runtime directory without claiming the shared cache', async t => {
  const home = await fixture(t)
  await folder(home, '.cache', 'huggingface', 'hub')
  const exact = await file(join(home, 'custom', 'llama-server'))
  assert.deepEqual((await discover(home, { LLAMA_SERVER_PATH: '~/custom/llama-server' }))[1], {
    id: 'unsloth', modelRoots: [], runtimeDirectories: [dirname(exact)],
  })
  assert.deepEqual((await discover(home, { LLAMA_SERVER_PATH: dirname(exact) }))[1].runtimeDirectories, [])
  assert.deepEqual((await discover(home, { LLAMA_SERVER_PATH: join(home, 'missing', 'llama-server') }))[1].runtimeDirectories, [])
})

test('discovery propagates an AbortSignal before and during filesystem work', async t => {
  const home = await fixture(t)
  const reason = new Error('stop local app discovery')
  await assert.rejects(discoverLocalAppPaths({ home, env: {}, signal: AbortSignal.abort(reason) }), error => error === reason)
  const controller = new AbortController()
  const discovery = discoverLocalAppPaths({ home, env: {}, signal: controller.signal })
  controller.abort(reason)
  await assert.rejects(discovery, error => error === reason)
})
