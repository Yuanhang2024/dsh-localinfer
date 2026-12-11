import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'

const productName = 'DeepSeek Harness'
const binaryNames = {
  linux: ['deepseek-harness'],
  darwin: [productName, 'deepseek-harness'],
  win32: [`${productName}.exe`, 'deepseek-harness.exe'],
}

export const isAsarRuntime = runtime => /\.asar[/\\]/i.test(runtime)

function resolvedFile(value, executable = false) {
  try {
    const path = realpathSync(value)
    if (!statSync(path).isFile()) return null
    if (executable) accessSync(path, constants.X_OK)
    return path
  } catch {
    return null
  }
}

function desktopDirectories(platform, paths, env, home) {
  if (platform === 'linux') return [paths.join('/opt', productName)]
  if (platform === 'darwin') {
    const applications = ['/Applications', ...(paths.isAbsolute(home) ? [paths.join(home, 'Applications')] : [])]
    return applications.map(dir => paths.join(dir, `${productName}.app`, 'Contents', 'MacOS'))
  }
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA
    const roots = [local && paths.isAbsolute(local) ? paths.join(local, 'Programs') : null, env.ProgramFiles, env['ProgramFiles(x86)']]
    return [...new Set(roots.filter(dir => dir && paths.isAbsolute(dir)))].flatMap(dir => [
      paths.join(dir, productName), paths.join(dir, 'deepseek-harness'),
    ])
  }
  return []
}

export function resolveTestHost({
  env = process.env, platform = process.platform, home = homedir(),
  currentElectron = process.versions.electron ? process.execPath : null,
  requireDesktop = false, inspectFile = resolvedFile,
} = {}) {
  const paths = platform === 'win32' ? win32 : posix
  const { DSH_TEST_RUNTIME_ROOT: runtimeOverride, DSH_TEST_ELECTRON: electronOverride } = env
  if (runtimeOverride && !paths.isAbsolute(runtimeOverride)) throw new Error('Set DSH_TEST_RUNTIME_ROOT to an absolute DSH runtime path.')
  const runtimeRoot = runtimeOverride ? paths.normalize(runtimeOverride) : null
  if (runtimeRoot && !requireDesktop && !isAsarRuntime(runtimeRoot)) return { runtimeRoot, electron: null }
  if (electronOverride && !paths.isAbsolute(electronOverride)) throw new Error('Set DSH_TEST_ELECTRON to an absolute desktop executable path.')

  const directories = desktopDirectories(platform, paths, env, home)
  if (runtimeRoot && paths.basename(paths.dirname(runtimeRoot)).toLowerCase() === 'app.asar') {
    const application = paths.resolve(runtimeRoot, '..', '..', '..')
    directories.unshift(platform === 'darwin' ? paths.join(application, 'MacOS') : application)
  }
  const candidates = electronOverride ? [electronOverride] : [currentElectron, ...directories.flatMap(dir =>
    (binaryNames[platform] ?? []).map(name => paths.join(dir, name)))].filter(Boolean)
  for (const candidate of candidates) {
    const electron = inspectFile(candidate, true)
    if (!electron) continue
    if (runtimeRoot) return { runtimeRoot, electron }
    const resources = platform === 'darwin'
      ? paths.resolve(paths.dirname(electron), '..', 'Resources') : paths.join(paths.dirname(electron), 'resources')
    const archive = paths.join(resources, 'app.asar')
    const bundledRuntime = paths.join(archive, 'dsh')
    // Electron sees an ASAR directory where Node sees the archive file.
    if (inspectFile(archive) || inspectFile(paths.join(bundledRuntime, 'package.json'))) return { runtimeRoot: bundledRuntime, electron }
  }
  throw new Error('Could not locate the DSH desktop installation. Set DSH_TEST_ELECTRON to its executable. Set DSH_TEST_RUNTIME_ROOT for a separately located runtime.')
}
