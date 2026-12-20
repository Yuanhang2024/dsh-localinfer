import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, accessSync, copyFileSync, createReadStream, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, extname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveTestHost } from './test-host-paths.mjs'

const project = fileURLToPath(new URL('../', import.meta.url))
const profile = 'localinfer-install-smoke'
const scratchPrefix = 'dsh-localinfer-install-smoke-'
const abort = new AbortController()
const exitOnSignal = { SIGINT: 130, SIGTERM: 143 }

function existingFile(value, variable, executable = false) {
  assert(value && isAbsolute(value), `Set ${variable} to an absolute path.`)
  const path = realpathSync(value)
  assert(lstatSync(path).isFile(), `${variable} must be a regular file.`)
  if (executable) accessSync(path, constants.X_OK)
  return path
}

function environment(scratch, runtime, { enginePath, engineArchiveDir, modelPath, publicationHost }) {
  const inherited = Object.fromEntries(['SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT']
    .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]))
  const temp = join(scratch, 'temp')
  mkdirSync(temp, { mode: 0o700 })
  const userNpmrc = join(scratch, 'user.npmrc')
  const globalNpmrc = join(scratch, 'global.npmrc')
  for (const path of [userNpmrc, globalNpmrc]) writeFileSync(path, '', { flag: 'wx' })
  const engineDirectory = enginePath && /^llama-server(?:\.exe)?$/i.test(basename(enginePath)) ? dirname(enginePath) : null
  return {
    ...inherited,
    PATH: [dirname(process.execPath), engineDirectory, process.env.PATH ?? process.env.Path].filter(Boolean).join(delimiter),
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp,
    DSH_HOME: join(scratch, 'dsh'),
    DSH_TEST_RUNTIME_ROOT: runtime,
    DSH_TELEMETRY_DISABLED: '1',
    npm_config_cache: join(scratch, 'npm-cache'),
    npm_config_userconfig: userNpmrc,
    npm_config_globalconfig: globalNpmrc,
    npm_config_offline: 'true',
    npm_config_ignore_scripts: 'true',
    XDG_CACHE_HOME: join(scratch, 'xdg-cache'),
    XDG_CONFIG_HOME: join(scratch, 'xdg-config'),
    XDG_DATA_HOME: join(scratch, 'xdg-data'),
    XDG_STATE_HOME: join(scratch, 'xdg-state'),
    CUDA_VISIBLE_DEVICES: '',
    GGML_CUDA_VISIBLE_DEVICES: '',
    HIP_VISIBLE_DEVICES: '',
    ROCR_VISIBLE_DEVICES: '',
    ...(modelPath && { LOCALINFER_SMOKE_MODEL: modelPath }),
    ...(engineArchiveDir && { LOCALINFER_SMOKE_ARCHIVE_DIR: engineArchiveDir }),
    ...(publicationHost && { LOCALINFER_SMOKE_PUBLISH_HOST: publicationHost }),
    ...(enginePath && {
      LOCALINFER_SMOKE_ENGINE: enginePath,
      LOCALINFER_SMOKE_LD_LIBRARY_PATH: process.env.LOCALINFER_SMOKE_LD_LIBRARY_PATH ?? process.env.LD_LIBRARY_PATH ?? '',
    }),
  }
}

function runStep(label, command, args, { cwd, env, capture = false } = {}) {
  return new Promise((resolve, reject) => {
    abort.signal.throwIfAborted()
    const child = spawn(command, args, { cwd, env, windowsHide: true, stdio: ['ignore', capture ? 'pipe' : 'inherit', 'inherit'] })
    let output = ''
    let failure
    let watchdog
    const terminate = error => {
      failure ??= error
      if (watchdog) return
      child.kill('SIGTERM')
      watchdog = setTimeout(() => child.kill('SIGKILL'), 20_000)
    }
    const interrupt = () => terminate(abort.signal.reason)
    abort.signal.addEventListener('abort', interrupt, { once: true })
    const deadline = setTimeout(() => terminate(new Error(`${label} exceeded its time limit.`)), 120_000)
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', chunk => {
      if (output.length + chunk.length > 2 * 1024 * 1024) terminate(new Error(`${label} exceeded its output limit.`))
      else output += chunk
    })
    child.once('error', error => { failure ??= error })
    child.once('close', (code, signal) => {
      clearTimeout(deadline)
      clearTimeout(watchdog)
      abort.signal.removeEventListener('abort', interrupt)
      if (failure) reject(failure)
      else if (code === 0) resolve(output)
      else reject(new Error(`${label} exited with ${signal ?? code}.`))
    })
  })
}

async function stagePackage(scratch, env, suppliedArchive) {
  if (suppliedArchive) {
    const archive = join(scratch, basename(suppliedArchive))
    copyFileSync(suppliedArchive, archive, constants.COPYFILE_EXCL)
    return archive
  }
  const npm = process.env.npm_execpath
  const output = await runStep('Pack release archive', process.execPath, [
    join(project, 'scripts', 'release.mjs'), 'pack-release', scratch,
  ], { cwd: project, env: { ...env, ...(npm ? { npm_execpath: npm } : {}) }, capture: true })
  const { filename } = JSON.parse(output)
  assert.match(filename, /^dsh-localinfer-[a-zA-Z0-9.+-]+\.tgz$/, 'The packer returned an unexpected archive filename.')
  return join(scratch, filename)
}

async function archiveSha256(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path, { signal: abort.signal })) hash.update(chunk)
  return hash.digest('hex')
}

async function installSmoke() {
  const [archiveArg, expectedSha256, ...extra] = process.argv.slice(2)
  assert(!extra.length && Boolean(archiveArg) === Boolean(expectedSha256), 'Run node scripts/test-install.mjs [ARCHIVE SHA256].')
  const suppliedArchive = archiveArg && existingFile(archiveArg, 'ARCHIVE')
  if (suppliedArchive) {
    assert.equal(extname(suppliedArchive).toLowerCase(), '.tgz', 'ARCHIVE must be a local .tgz package.')
    assert(/^[a-f0-9]{64}$/i.test(expectedSha256), 'SHA256 must contain 64 hexadecimal digits.')
  }
  const engineArg = process.env.LOCALINFER_SMOKE_ENGINE
  const engineArchivesArg = process.env.LOCALINFER_SMOKE_ARCHIVE_DIR
  const modelArg = process.env.LOCALINFER_SMOKE_MODEL
  assert(!(engineArg && engineArchivesArg), 'Choose one engine source with LOCALINFER_SMOKE_ENGINE or LOCALINFER_SMOKE_ARCHIVE_DIR.')
  assert.equal(Boolean(engineArg || engineArchivesArg), Boolean(modelArg), 'Set LOCALINFER_SMOKE_MODEL together with LOCALINFER_SMOKE_ENGINE or LOCALINFER_SMOKE_ARCHIVE_DIR to test llama.cpp CPU.')
  const enginePath = engineArg && existingFile(engineArg, 'LOCALINFER_SMOKE_ENGINE', true)
  const modelPath = modelArg && existingFile(modelArg, 'LOCALINFER_SMOKE_MODEL')
  if (modelPath) assert.equal(extname(modelPath).toLowerCase(), '.gguf', 'LOCALINFER_SMOKE_MODEL must be a local GGUF.')
  let engineArchiveDir
  if (engineArchivesArg) {
    assert(isAbsolute(engineArchivesArg), 'Set LOCALINFER_SMOKE_ARCHIVE_DIR to an absolute path.')
    engineArchiveDir = realpathSync(engineArchivesArg)
    assert(lstatSync(engineArchiveDir).isDirectory(), 'LOCALINFER_SMOKE_ARCHIVE_DIR must be a directory.')
  }
  const publishArg = process.env.LOCALINFER_SMOKE_PUBLISH_HOST
  let publicationHost
  if (publishArg) {
    const family = isIP(publishArg)
    assert(family && !publishArg.includes('%'), 'LOCALINFER_SMOKE_PUBLISH_HOST must be an unscoped literal IPv4 or IPv6 address.')
    publicationHost = family === 6 ? new URL(`https://[${publishArg}]`).hostname.slice(1, -1) : publishArg
    assert(publicationHost !== '::' && publicationHost !== '0.0.0.0', 'LOCALINFER_SMOKE_PUBLISH_HOST must identify a single interface address.')
  }
  const { runtimeRoot: runtime, electron } = resolveTestHost({ requireDesktop: true })

  const scratchParent = realpathSync(tmpdir())
  const scratch = mkdtempSync(join(scratchParent, scratchPrefix))
  const identity = lstatSync(scratch)
  try {
    const env = environment(scratch, runtime, { enginePath, engineArchiveDir, modelPath, publicationHost })
    mkdirSync(env.DSH_HOME, { mode: 0o700 })
    const archive = await stagePackage(scratch, env, suppliedArchive)
    assert.equal(realpathSync(archive), archive)
    assert(lstatSync(archive).isFile())
    const sha256 = await archiveSha256(archive)
    if (expectedSha256) assert.equal(sha256, expectedSha256.toLowerCase(), 'The DSH install archive does not match the release SHA-256.')

    const desktopEnv = { ...env, ELECTRON_RUN_AS_NODE: '1', LOCALINFER_SMOKE_ARCHIVE_SHA256: sha256 }
    const cli = join(runtime, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
    await runStep('Desktop plugin add', electron, [
      '--expose-internals', cli, 'plugin', '--profile', profile, 'add', archive,
      '--offline', '--ignore-scripts', '--store-dir', join(scratch, 'pnpm-store'),
    ], { cwd: scratch, env: desktopEnv })
    const manifest = JSON.parse(readFileSync(join(env.DSH_HOME, 'profiles', profile, 'package.json'), 'utf8'))
    assert(manifest.dependencies?.['dsh-localinfer'], 'Desktop did not install the tarball.')
    assert(manifest.dsh?.profile?.bundles?.includes('dsh-localinfer'), 'Desktop did not enable the installed bundle.')

    await runStep('Installed LocalInfer lifecycle', electron, [
      '--expose-internals', join(project, 'scripts', 'install-smoke-host.mjs'), scratch, profile,
    ], { cwd: scratch, env: desktopEnv })
    await runStep('Desktop Plugin Manager switches', electron, [
      '--expose-internals', join(project, 'scripts', 'install-smoke-switches.mjs'), scratch, profile,
    ], { cwd: scratch, env: desktopEnv })
  } finally {
    const current = lstatSync(scratch)
    assert(current.isDirectory() && current.dev === identity.dev && current.ino === identity.ino, 'The smoke scratch directory changed ownership.')
    assert.equal(realpathSync(scratch), scratch)
    assert.equal(dirname(scratch), scratchParent)
    assert(basename(scratch).startsWith(scratchPrefix))
    rmSync(scratch, { recursive: true })
  }
}

const signalHandlers = new Map(Object.entries(exitOnSignal).map(([signal, code]) => [signal, () => {
  process.exitCode = code
  abort.abort(new Error(`Install smoke interrupted by ${signal}.`))
}]))
for (const [signal, handler] of signalHandlers) process.on(signal, handler)
try {
  await installSmoke()
} catch (error) {
  console.error(error.message)
  process.exitCode ||= 1
} finally {
  for (const [signal, handler] of signalHandlers) process.off(signal, handler)
}
