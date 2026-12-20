import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRecipeBook } from '../lib/recipes.js'
import { validateCatalog } from '../lib/recipe-schema.js'
import { parseCurated } from '../lib/curated-schema.js'

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)))
const packageFiles = ['CONTRIBUTING.md', 'PROVENANCE.md', 'README.md', 'README.zh-CN.md', 'cordis.patch.yml', 'package.json',
  'components/studio/icon.svg', 'locale/en.json', 'locale/zh.json', 'docs/DETAIL.md', 'docs/DETAIL.zh.md', 'docs/preview.svg',
  ...['deploy','maintain','recipes'].flatMap(part => ['icon.svg','locale/zh.json','locale/en.json'].map(file => `components/${part}/${file}`)),
  'recipes/catalog.json',
  'skills/localinfer-deploy/SKILL.md', 'skills/localinfer-maintain/SKILL.md']
const licenseFiles = ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'LICENCE', 'LICENCE.md', 'COPYING', 'NOTICE', 'NOTICE.md']
// GitHub's gallery belongs in the source export, not in the installed plugin.
const sourceFiles = ['.gitignore', '.github/workflows/ci.yml',
  ...['library', 'parameters', 'import', 'topology'].map(name => `docs/screenshots/${name}.png`)]

function regularFile(path, directory = root) {
  const file = join(directory, path)
  if (realpathSync(file) !== file || !lstatSync(file).isFile()) {
    throw new Error(`Expected a regular source file at ${path}`)
  }
  return file
}

function matchingFiles(directory, pattern) {
  const path = join(root, directory)
  if (realpathSync(path) !== path || !lstatSync(path).isDirectory()) {
    throw new Error(`Expected a source directory at ${directory}`)
  }
  return readdirSync(path).filter(name => pattern.test(name)).sort().map(name => `${directory}/${name}`)
}

function runtimeFiles() {
  // Never discover JSON by extension: a developer may have copied a profile or
  // a private preset beside the runtime. Source exports use the same boundary.
  return [...matchingFiles('lib', /^[a-z][a-z0-9-]*\.(?:js|mjs)$/), 'lib/deployment-guard.py', 'lib/style.css',
    'lib/builtin-recipes.json', 'lib/curated-builtin.json', 'lib/llama-schema.json', 'lib/locale-en.json', 'lib/schema.json']
}

function checkCatalogs(directory) {
  const read = path => readFileSync(regularFile(path, directory), 'utf8')
  // A private launch profile must not ship under an otherwise public filename.
  try {
    createRecipeBook(JSON.parse(read('recipes/catalog.json')))
    validateCatalog(JSON.parse(read('lib/builtin-recipes.json')))
    parseCurated(read('lib/curated-builtin.json'))
  } catch {
    throw new Error('Invalid bundled recipe data. Check the public schemas before exporting.')
  }
}

function exportSource(destination) {
  if (!destination) throw new Error('Provide a new source export directory.')
  const requested = resolve(destination)
  const output = join(realpathSync(dirname(requested)), basename(requested))
  if (output === root || (output.startsWith(root + sep) && !relative(root, output).startsWith('.release' + sep))) {
    throw new Error('Choose a source export directory outside the project or inside .release/.')
  }
  const files = [
    ...packageFiles, ...sourceFiles,
    ...[...licenseFiles, 'SECURITY.md', 'CHANGELOG.md'].filter(path => existsSync(join(root, path))),
    ...runtimeFiles(),
    ...matchingFiles('scripts', /^[a-z][a-z0-9-]*\.mjs$/),
    ...matchingFiles('test', /^[a-z][a-z0-9-]*\.test\.mjs$/),
    ...matchingFiles('test/backend', /^[a-z][a-z0-9-]*\.test\.mjs$/),
    ...matchingFiles('test/support', /^[a-z][a-z0-9-]*\.mjs$/),
    'test/fixtures/engine.mjs',
  ].sort()
  for (const path of files) regularFile(path)
  checkCatalogs(root)
  mkdirSync(output, { mode: 0o755 })
  for (const path of files) {
    const target = join(output, path)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(root, path), target, constants.COPYFILE_EXCL)
  }
  console.log(`Exported ${files.length} source files to ${output}`)
}

function checkPackage({ directory = root, packDestination, env = process.env } = {}) {
  checkCatalogs(directory)
  const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
  for (const field of ['os', 'cpu', 'libc']) {
    if (Object.hasOwn(manifest, field)) throw new Error(`The shared plugin package must omit the ${field} selector.`)
  }
  for (const hook of ['preinstall', 'install', 'postinstall']) {
    if (Object.hasOwn(manifest.scripts ?? {}, hook)) throw new Error(`Engine installation must not run from the ${hook} package hook.`)
  }
  const npm = process.env.npm_execpath || (process.platform === 'win32'
    ? join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js') : null)
  if (npm && (!isAbsolute(npm) || !lstatSync(realpathSync(npm)).isFile())) throw new Error('Choose an installed npm CLI.')
  const result = spawnSync(npm ? process.execPath : 'npm', [
    ...(npm ? [npm] : []), 'pack', '--offline', '--json', '--ignore-scripts',
    ...(packDestination ? ['--pack-destination', packDestination] : ['--dry-run']),
  ], { cwd: directory, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`npm pack exited with ${result.signal ?? result.status}`)
  const [pkg] = JSON.parse(result.stdout)
  if (!pkg || pkg.name !== manifest.name || pkg.version !== manifest.version || !/^dsh-localinfer-[a-zA-Z0-9.+-]+\.tgz$/.test(pkg.filename)) {
    throw new Error('npm returned an unexpected LocalInfer archive.')
  }
  const required = [...packageFiles, ...runtimeFiles()]
  const actual = new Set(pkg.files.map(file => file.path))
  for (const path of actual) {
    if (!required.includes(path) && !licenseFiles.includes(path)) throw new Error(`Unexpected package entry: ${path}`)
    regularFile(path, directory)
  }
  for (const path of required) if (!actual.has(path)) throw new Error(`Missing package entry: ${path}`)
  if (!packDestination) console.log(`Verified ${pkg.id}: ${actual.size} files, ${pkg.size} packed bytes`)
  return pkg
}

// The offline archive has its own small detail illustration. Link to the gallery
// instead of leaving broken relative images or loading remote images on open.
function packagedReadme(path, source) {
  const link = path === 'README.zh-CN.md'
    ? '[在 GitHub 查看界面截图](https://github.com/Yuanhang2024/dsh-localinfer/blob/main/README.zh-CN.md#界面截图)'
    : '[View screenshots on GitHub](https://github.com/Yuanhang2024/dsh-localinfer#screenshots)'
  const text = readFileSync(source, 'utf8')
  const result = text.replace(/^## (?:Screenshots|界面截图)\r?\n[\s\S]*?(?=^## )/m, `${link}\n\n`)
  if (text === result || result.includes('docs/screenshots/')) throw new Error(`Check the screenshot gallery in ${path}.`)
  return result
}

function packRelease(destination) {
  if (!destination) throw new Error('Provide an existing directory for the release archive.')
  const output = realpathSync(resolve(destination))
  if (!lstatSync(output).isDirectory()) throw new Error('The release destination must be a directory.')
  const temp = realpathSync(tmpdir())
  const scratchPrefix = 'localinfer-pack-release-'
  const scratch = mkdtempSync(join(temp, scratchPrefix))
  const identity = lstatSync(scratch)
  try {
    const directory = join(scratch, 'source')
    mkdirSync(directory)
    const files = [...packageFiles, ...runtimeFiles(), ...licenseFiles.filter(path => existsSync(join(root, path)))].sort()
    for (const path of files) {
      const source = regularFile(path)
      const staged = join(directory, path)
      mkdirSync(dirname(staged), { recursive: true })
      if (path === 'README.md' || path === 'README.zh-CN.md') {
        writeFileSync(staged, packagedReadme(path, source), { flag: 'wx' })
      } else copyFileSync(source, staged, constants.COPYFILE_EXCL)
      chmodSync(staged, 0o644)
    }
    const inherited = new Set(['path', 'systemroot', 'windir', 'comspec', 'pathext'])
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => inherited.has(key.toLowerCase())))
    env.npm_config_cache = join(scratch, 'npm-cache')
    env.npm_config_userconfig = join(scratch, 'user.npmrc')
    env.npm_config_globalconfig = join(scratch, 'global.npmrc')
    env.npm_config_update_notifier = 'false'
    writeFileSync(env.npm_config_userconfig, '', { flag: 'wx' })
    writeFileSync(env.npm_config_globalconfig, '', { flag: 'wx' })

    const { filename, size } = checkPackage({ directory, packDestination: scratch, env })
    const archive = regularFile(filename, scratch)
    const bytes = readFileSync(archive)
    if (bytes.length !== size) throw new Error('The packed archive size does not match npm output.')
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    try {
      copyFileSync(archive, join(output, filename), constants.COPYFILE_EXCL)
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      const existing = regularFile(filename, output)
      if (lstatSync(existing).size !== bytes.length || !readFileSync(existing).equals(bytes)) {
        throw new Error('The destination already contains a different archive with this name. Choose another output directory.')
      }
    }
    console.log(JSON.stringify({ filename, sha256, bytes: bytes.length }))
  } finally {
    const current = lstatSync(scratch)
    if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino || realpathSync(scratch) !== scratch ||
        dirname(scratch) !== temp || !basename(scratch).startsWith(scratchPrefix)) {
      throw new Error('The release scratch directory changed while packing.')
    }
    rmSync(scratch, { recursive: true, maxRetries: 3 })
  }
}

try {
  const [action, destination, ...extra] = process.argv.slice(2)
  if (action === 'export-source' && !extra.length) exportSource(destination)
  else if (action === 'pack-release' && !extra.length) packRelease(destination)
  else if (action === 'check-package' && !destination) checkPackage()
  else throw new Error('Usage: release.mjs export-source DIRECTORY | check-package | pack-release DIRECTORY')
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
