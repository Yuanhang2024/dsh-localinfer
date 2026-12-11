import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const packageName = 'dsh-localinfer'
const scratchPrefix = 'localinfer-portable-package-'
const installedArchiveName = 'dsh-localinfer.tgz'
const maxArchiveBytes = 64 * 1024 * 1024
const portableTests = fileURLToPath(new URL('../test/portable.test.mjs', import.meta.url))

async function fileDigests(path) {
  const sha256 = createHash('sha256')
  const sha512 = createHash('sha512')
  let bytes = 0
  for await (const chunk of createReadStream(path)) {
    bytes += chunk.length
    assert(bytes <= maxArchiveBytes, 'Package archive exceeds 64 MiB.')
    sha256.update(chunk)
    sha512.update(chunk)
  }
  return { sha256: sha256.digest('hex'), integrity: 'sha512-' + sha512.digest('base64') }
}

async function environment(scratch) {
  const inherited = new Set(['path', 'systemroot', 'windir', 'comspec', 'pathext'])
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => inherited.has(key.toLowerCase())))
  const temp = join(scratch, 'temp')
  const userConfig = join(scratch, 'user.npmrc')
  const globalConfig = join(scratch, 'global.npmrc')
  await mkdir(temp)
  await writeFile(userConfig, '', { flag: 'wx' })
  await writeFile(globalConfig, '', { flag: 'wx' })
  return {
    ...env, TMPDIR: temp, TMP: temp, TEMP: temp,
    NODE_DISABLE_COMPILE_CACHE: '1',
    npm_config_cache: join(scratch, 'npm-cache'),
    npm_config_userconfig: userConfig,
    npm_config_globalconfig: globalConfig,
    npm_config_update_notifier: 'false',
  }
}

async function npmCommand() {
  let entry = process.env.npm_execpath
  if (!entry && process.platform === 'win32') {
    entry = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  }
  if (!entry) return ['npm']
  assert(isAbsolute(entry) && (await lstat(await realpath(entry))).isFile(), 'Choose an installed npm CLI or run the script through npm.')
  return [process.execPath, entry]
}

function run(label, command, args, cwd, env) {
  const result = spawnSync(command, args, { cwd, env, stdio: 'inherit', shell: false, windowsHide: true, timeout: 60_000, killSignal: 'SIGKILL' })
  if (result.error) throw new Error(`${label} failed: ${result.error.message}`)
  if (result.status !== 0) throw new Error(`${label} exited with ${result.signal ?? result.status}.`)
}

async function validateInstalledPackage(scratch, integrity) {
  const nodeModules = join(scratch, 'node_modules')
  const packageRoot = join(nodeModules, packageName)
  assert.deepEqual((await readdir(nodeModules)).filter(name => !name.startsWith('.')), [packageName])
  const require = createRequire(join(scratch, 'package.json'))
  const packageFile = require.resolve(`${packageName}/package.json`)
  assert.equal(packageFile, join(packageRoot, 'package.json'))
  const manifest = JSON.parse(await readFile(packageFile, 'utf8'))
  assert.equal(manifest.name, packageName)
  assert(typeof manifest.version === 'string' && manifest.version.length > 0, 'The package must declare a version.')
  assert.equal(manifest.type, 'module')
  assert.equal(require.resolve(packageName), join(packageRoot, 'lib', 'index.js'))
  assert.equal(require.resolve(`${packageName}/client`), join(packageRoot, 'lib', 'client.js'))
  assert.equal(manifest.dsh?.client?.platform, 'web')
  assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml')
  const patch = await readFile(join(packageRoot, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /^\s+name:\s*dsh-localinfer\s*$/m)

  const lock = JSON.parse(await readFile(join(scratch, 'package-lock.json'), 'utf8'))
  const installed = lock.packages?.[`node_modules/${packageName}`]
  assert.equal(installed?.version, manifest.version)
  assert.equal(installed.integrity, integrity, 'npm must install the verified tarball bytes.')
  return { packageRoot, version: manifest.version }
}

async function testPackage() {
  const [archiveArg, digestArg, ...extra] = process.argv.slice(2)
  assert(archiveArg && /^[0-9a-f]{64}$/i.test(digestArg ?? '') && extra.length === 0,
    'Usage: node scripts/test-portable-package.mjs TAR_PATH EXPECTED_SHA256')
  const archive = await realpath(resolve(archiveArg))
  const archiveInfo = await lstat(archive)
  assert(archiveInfo.isFile() && archiveInfo.size > 0 && archiveInfo.size <= maxArchiveBytes,
    'Use a local package archive up to 64 MiB.')
  const parent = await realpath(tmpdir())
  const scratch = await mkdtemp(join(parent, scratchPrefix))
  const identity = await lstat(scratch)
  try {
    const copy = join(scratch, installedArchiveName)
    await copyFile(archive, copy, constants.COPYFILE_EXCL)
    const { sha256, integrity } = await fileDigests(copy)
    assert.equal(sha256, digestArg.toLowerCase(), 'Package SHA-256 does not match the supplied digest.')
    const env = await environment(scratch)
    await writeFile(join(scratch, 'package.json'), JSON.stringify({ name: 'localinfer-portable-consumer', private: true }), { flag: 'wx' })

    const [command, ...prefix] = await npmCommand()
    run('Offline npm installation', command, [...prefix, 'install', '--offline', '--ignore-scripts', '--legacy-peer-deps', '--omit=peer',
      '--no-audit', '--no-fund', `./${installedArchiveName}`], scratch, env)
    const { packageRoot, version } = await validateInstalledPackage(scratch, integrity)
    run('Installed package portable tests', process.execPath, ['--test', '--test-isolation=none', '--test-timeout=15000', portableTests], scratch,
      { ...env, LOCALINFER_PORTABLE_PACKAGE_ROOT: packageRoot })
    console.log(`Verified ${packageName}@${version} on ${process.platform}/${process.arch} with SHA-256 ${sha256}.`)
  } finally {
    const current = await lstat(scratch)
    assert(current.isDirectory() && current.dev === identity.dev && current.ino === identity.ino)
    const target = await realpath(scratch)
    assert.equal(target, scratch)
    assert.equal(dirname(target), parent)
    assert(basename(target).startsWith(scratchPrefix))
    await rm(target, { recursive: true, maxRetries: 3 })
  }
}

try {
  await testPackage()
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
