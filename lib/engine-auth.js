import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, closeSync, constants, existsSync, fchmodSync, mkdtempSync, openSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const namedKeys = new WeakMap()
const WINDOWS_ACL_SCRIPT = `
$ErrorActionPreference = 'Stop'
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$security = [System.Security.AccessControl.DirectorySecurity]::new()
$security.SetSecurityDescriptorSddlForm("D:P(A;OICI;FA;;;$sid)", [System.Security.AccessControl.AccessControlSections]::Access)
[System.IO.Directory]::SetAccessControl($env:LOCALINFER_KEY_DIRECTORY, $security)
`

function protectWindowsDirectory(directory) {
  const systemRoot = process.env.SystemRoot
  if (!systemRoot || !/^[A-Za-z]:[\\/]/.test(systemRoot)) throw new Error('Windows system directory is unavailable.')
  const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const result = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_ACL_SCRIPT], {
    env: { SystemRoot: systemRoot, LOCALINFER_KEY_DIRECTORY: directory },
    shell: false,
    windowsHide: true,
    stdio: 'ignore',
    timeout: 5000,
    killSignal: 'SIGKILL',
  })
  if (result.error || result.status !== 0) throw new Error('Windows could not protect the engine key directory.')
}

function removeKeyFile({ path, directory }) {
  try {
    unlinkSync(path)
  } catch (error) {
    if (error.code !== 'ENOENT') return false
  }
  try { rmdirSync(directory) } catch { /* The credential file has already been removed. */ }
  return true
}

function createKeyFile(apiKey) {
  const directory = mkdtempSync(join(resolve(tmpdir()), 'localinfer-engine-key-'))
  const key = { directory, path: join(directory, 'key') }
  const windows = process.platform === 'win32'
  try {
    if (windows) protectWindowsDirectory(directory)
    else chmodSync(directory, 0o700)
    const output = openSync(key.path, 'wx', 0o600)
    try {
      if (!windows) fchmodSync(output, 0o600)
      writeFileSync(output, apiKey + '\n')
    } finally {
      closeSync(output)
    }
    return key
  } catch (error) {
    removeKeyFile(key)
    throw error
  }
}

function descriptorPath() {
  if (process.platform === 'win32') return null
  if (process.platform === 'linux' && existsSync('/proc/self/fd')) return '/proc/self/fd/3'
  return existsSync('/dev/fd') ? '/dev/fd/3' : null
}

/** Drop a named key after the engine has authenticated its readiness check. */
export function releaseEngineKey(child) {
  const key = namedKeys.get(child)
  if (!key) return true
  if (!removeKeyFile(key)) return false
  namedKeys.delete(child)
  return true
}

export function spawnEngineWithKey({ file, args, keyIndex, apiKey, useKeyFile, options }, launch = spawn) {
  if (!Number.isInteger(keyIndex) || keyIndex < 1 || keyIndex >= args.length || args[keyIndex - 1].replaceAll('_', '-') !== '--api-key') {
    throw new TypeError('Managed engine arguments must supply an API key slot.')
  }
  if (typeof apiKey !== 'string' || !apiKey || /[\x00-\x1f\x7f]/.test(apiKey)) {
    throw Object.assign(new Error('引擎密钥必须是单行文本'), { code: 'INVALID_ENGINE_KEY', status: 400 })
  }
  const argv = args.slice()
  // llama.cpp parses lines beginning with # as comments.
  if (!useKeyFile || apiKey.startsWith('#')) {
    argv[keyIndex] = apiKey
    return launch(file, argv, options)
  }

  const path = descriptorPath()
  if (path && (!Array.isArray(options.stdio) || options.stdio.length !== 3)) {
    throw new TypeError('Managed engine must supply its standard streams.')
  }
  let key, fd
  try {
    key = createKeyFile(apiKey)
    if (path) {
      fd = openSync(key.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      unlinkSync(key.path)
      rmdirSync(key.directory)
    }
  } catch (cause) {
    if (fd !== undefined) closeSync(fd)
    if (key) removeKeyFile(key)
    throw Object.assign(new Error('无法创建私有引擎密钥文件', { cause }), { code: 'ENGINE_KEY_FILE_UNAVAILABLE', status: 503 })
  }
  argv.splice(keyIndex - 1, 2, '--api-key-file', path ?? key.path)
  if (path) {
    try {
      return launch(file, argv, { ...options, stdio: [...options.stdio, fd] })
    } finally {
      closeSync(fd)
    }
  }

  let child
  try {
    child = launch(file, argv, options)
  } catch (error) {
    removeKeyFile(key)
    throw error
  }
  namedKeys.set(child, key)
  const cleanup = () => releaseEngineKey(child)
  child.once('error', cleanup)
  child.once('exit', cleanup)
  child.once('close', cleanup)
  return child
}
