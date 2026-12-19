import { constants } from 'node:fs'
import { access, lstat, open, opendir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, sep } from 'node:path'

const MAX_PATH_LENGTH = 4096
const MAX_SETTINGS_BYTES = 64 * 1024
const MAX_DIRECTORY_ENTRIES = 256
const MAX_BACKEND_EXTENSIONS = 32
const MAX_LLMSTER_VERSIONS = 8
const compareNames = new Intl.Collator('en', { numeric: true }).compare

function localPath(value, home) {
  if (typeof value !== 'string' || value.length > MAX_PATH_LENGTH || /[\x00-\x1f\x7f]/.test(value)) return null
  if (isAbsolute(value)) return value
  if (!home) return null
  if (value === '~') return home
  if (value.startsWith('~/') || value.startsWith('~' + sep)) return localPath(join(home, value.slice(2)))
  return null
}

function child(base, ...parts) {
  return base ? localPath(join(base, ...parts)) : null
}

/** Returns the configured cache path without checking filesystem access or resolving symlinks. */
export function huggingFaceHubPath({ home, env = {} } = {}) {
  home = localPath(home)
  const hub = localPath(env.HF_HUB_CACHE, home) ?? localPath(env.HUGGINGFACE_HUB_CACHE, home)
  if (hub) return hub
  const hfHome = localPath(env.HF_HOME, home)
  if (hfHome) return child(hfHome, 'hub')
  const cacheHome = localPath(env.XDG_CACHE_HOME, home) ?? child(home, '.cache')
  return child(cacheHome, 'huggingface', 'hub')
}

async function readableDirectory(path, signal) {
  signal?.throwIfAborted()
  if (!path) return null
  try {
    const canonical = localPath(await realpath(path))
    signal?.throwIfAborted()
    if (!canonical || !(await stat(canonical)).isDirectory()) return null
    signal?.throwIfAborted()
    await access(canonical, constants.R_OK | constants.X_OK)
    signal?.throwIfAborted()
    return canonical
  } catch {
    signal?.throwIfAborted()
    return null
  }
}

async function isFile(path, signal) {
  signal?.throwIfAborted()
  if (!path) return false
  try {
    const info = await stat(path)
    signal?.throwIfAborted()
    return info.isFile()
  } catch {
    signal?.throwIfAborted()
    return false
  }
}

async function lmStudioDownloadsFolder(path, signal) {
  signal?.throwIfAborted()
  if (!path) return null
  let file
  try {
    const entry = await lstat(path)
    signal?.throwIfAborted()
    if (!entry.isFile() || entry.size > MAX_SETTINGS_BYTES) return null
    // The leaf must stay a regular file if it is replaced between lstat and open.
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
    file = await open(path, flags)
    signal?.throwIfAborted()
    const info = await file.stat()
    signal?.throwIfAborted()
    if (!info.isFile() || info.size > MAX_SETTINGS_BYTES || info.dev !== entry.dev || info.ino !== entry.ino) return null
    const buffer = Buffer.alloc(MAX_SETTINGS_BYTES + 1)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length)
      signal?.throwIfAborted()
      if (!bytesRead) break
      length += bytesRead
    }
    if (length > MAX_SETTINGS_BYTES) return null
    // TextDecoder also strips the optional UTF-8 BOM.
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length)))?.downloadsFolder
  } catch {
    signal?.throwIfAborted()
    return null
  } finally {
    await file?.close().catch(() => {})
  }
}

async function matchingDirectories(path, pattern, signal) {
  signal?.throwIfAborted()
  if (!path) return []
  const names = []
  let directory
  try {
    directory = await opendir(path, { bufferSize: 16 })
    for (let i = 0; i < MAX_DIRECTORY_ENTRIES; i++) {
      signal?.throwIfAborted()
      const entry = await directory.read()
      if (!entry) break
      if ((entry.isDirectory() || entry.isSymbolicLink()) && pattern.test(entry.name)) names.push(entry.name)
    }
  } catch {
    signal?.throwIfAborted()
  } finally {
    await directory?.close().catch(() => {})
  }
  signal?.throwIfAborted()
  return names
}

async function addModelRoot(roots, path, signal) {
  const canonical = await readableDirectory(path, signal)
  if (canonical) roots.add(canonical)
}

async function addRuntimeDirectories(directories, root, layouts, serverName, signal) {
  for (const layout of layouts) {
    const path = child(root, ...layout)
    if (path && !directories.has(path) && await isFile(child(path, serverName), signal)) directories.add(path)
  }
}

const extensionVersion = name => /-(\d+(?:\.\d+)+)$/.exec(name)?.[1] ?? ''

async function addLMStudioBackends(directories, root, layouts, serverName, signal) {
  const names = await matchingDirectories(root, /^llama\.cpp-/i, signal)
  names.sort((a, b) => compareNames(extensionVersion(b), extensionVersion(a)) || compareNames(a, b))
  for (const name of names.slice(0, MAX_BACKEND_EXTENSIONS)) {
    await addRuntimeDirectories(directories, child(root, name), layouts, serverName, signal)
  }
}

async function lmStudioPaths(home, env, windows, serverName, signal) {
  const modelRoots = new Set(), runtimeDirectories = new Set()
  const homes = new Set([localPath(env.LMSTUDIO_HOME, home), child(home, '.lmstudio')].filter(Boolean))
  const layouts = windows ? [[], ['bin'], ['Release'], ['bin', 'Release']] : [[], ['bin']]
  for (const root of homes) {
    const downloads = await lmStudioDownloadsFolder(child(root, 'settings.json'), signal)
    await addModelRoot(modelRoots, localPath(downloads, home), signal)
    await addModelRoot(modelRoots, child(root, 'models'), signal)
    await addLMStudioBackends(runtimeDirectories, child(root, 'extensions', 'backends'), layouts, serverName, signal)
  }
  await addModelRoot(modelRoots, child(home, '.cache', 'lm-studio', 'models'), signal)
  for (const root of homes) {
    const llmster = child(root, 'llmster')
    const versions = await matchingDirectories(llmster, /^v?\d+(?:\.\d+)+(?:[-+][\da-z.-]+)?$/i, signal)
    versions.sort((a, b) => compareNames(b, a))
    for (const version of versions.slice(0, MAX_LLMSTER_VERSIONS)) {
      const backends = child(llmster, version, '.bundle', 'bin', 'extensions', 'backends')
      await addLMStudioBackends(runtimeDirectories, backends, layouts, serverName, signal)
    }
  }
  return { id: 'lm-studio', modelRoots: [...modelRoots], runtimeDirectories: [...runtimeDirectories] }
}

async function unslothPaths(home, env, windows, serverName, signal) {
  const modelRoots = new Set(), runtimeDirectories = new Set()
  const defaultMaster = child(home, '.unsloth')
  const master = localPath(env.UNSLOTH_HOME, home)
  const defaultStudio = child(defaultMaster, 'studio')
  const studio = localPath(env.UNSLOTH_STUDIO_HOME, home) ?? localPath(env.STUDIO_HOME, home) ?? child(master, 'studio')
  const studios = new Set([studio, defaultStudio].filter(Boolean))
  for (const root of studios) {
    await addModelRoot(modelRoots, child(root, 'models'), signal)
    // Legacy and portable installations both keep the isolated Hub here.
    await addModelRoot(modelRoots, child(root, 'cache', 'huggingface', 'hub'), signal)
  }

  const layouts = [[], ['build', 'bin'], ['bin']]
  if (windows) layouts.push(['build', 'bin', 'Release'], ['build', 'Release'], ['bin', 'Release'], ['Release'])
  const llamaRoots = new Set([
    localPath(env.UNSLOTH_LLAMA_CPP_PATH, home),
    child(master, 'llama.cpp'), child(master, 'llama.cpp-bonsai'),
    child(defaultMaster, 'llama.cpp'), child(defaultMaster, 'llama.cpp-bonsai'),
  ].filter(Boolean))
  for (const root of llamaRoots) {
    await addRuntimeDirectories(runtimeDirectories, root, layouts, serverName, signal)
  }

  // A generic LLAMA_SERVER_PATH alone does not establish that Studio uses the shared Hub.
  let installed = modelRoots.size > 0 || runtimeDirectories.size > 0
  for (const root of studios) {
    if (installed) break
    installed = await isFile(child(root, 'share', 'studio.conf'), signal)
      || await isFile(child(root, 'bin', windows ? 'unsloth.exe' : 'unsloth'), signal)
  }
  if (installed) await addModelRoot(modelRoots, huggingFaceHubPath({ home, env }), signal)

  const server = localPath(env.LLAMA_SERVER_PATH, home)
  if (server) {
    const name = basename(server)
    if ((windows ? name.toLowerCase() : name) === serverName && await isFile(server, signal)) {
      // Keep the explicitly configured server first when it is also in a managed layout.
      return { id: 'unsloth', modelRoots: [...modelRoots], runtimeDirectories: [...new Set([dirname(server), ...runtimeDirectories])] }
    }
  }
  return { id: 'unsloth', modelRoots: [...modelRoots], runtimeDirectories: [...runtimeDirectories] }
}

/** Discover readable model roots and known llama-server locations using filesystem metadata. */
export async function discoverLocalAppPaths({ home = homedir(), env = process.env, hostPlatform = process.platform, signal } = {}) {
  signal?.throwIfAborted()
  home = localPath(home)
  const windows = hostPlatform === 'win32'
  const serverName = windows ? 'llama-server.exe' : 'llama-server'
  const lmStudio = await lmStudioPaths(home, env, windows, serverName, signal)
  const unsloth = await unslothPaths(home, env, windows, serverName, signal)
  signal?.throwIfAborted()
  return [lmStudio, unsloth]
}
