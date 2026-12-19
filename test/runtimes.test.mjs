import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, delimiter, join } from 'node:path'
import { RuntimeManager, RuntimeRegistryError, inspectRuntimeBinary, mergeRuntimeEnvironment, validateRuntimeRecord, validateRuntimeRecords } from '../lib/runtimes.js'
import { ConfigStore } from '../lib/config.js'

const HELP = `llama.cpp server
  --model FNAME        local GGUF model (LLAMA_ARG_MODEL)
  --host HOST          server listen address
  --port PORT          server listen port
  --ctx-size N         context size
  --threads N          CPU threads
  --n-gpu-layers N     GPU layers
  --batch-size N       logical batch
  --jinja             enable templates
  --flash-attn on|off  flash attention
  --spec-type TYPE     modes: none, draft-mtp, draft-dflash, draft-dspark,
                      ngram-simple, ngram-cache
  --spec-draft-n-max N draft tokens
  -ctk, --cache-type-k TYPE  values: f32, f16, bf16, q8_0
  -ctv, --cache-type-v TYPE  values: f16, q4_0, q8_0
  --rpc HOSTS         RPC client endpoints
`
class Store {
  constructor(path) { this.path = path; this.value = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : { revision: 1, settings: {}, runtimes: [], models: [] } }
  update(fn) {
    const next = structuredClone(this.value); fn(next)
    next.runtimes = validateRuntimeRecords(next.runtimes ?? []); next.revision++
    writeFileSync(this.path, JSON.stringify(next), { mode: 0o600 }); this.value = next
    return structuredClone(next)
  }
}
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ninfer-runtimes-')), store = new Store(join(dir, 'store.json'))
  return { dir, store, close() { const target = realpathSync(dir); assert(target.startsWith(join(realpathSync(tmpdir()), 'dsh-ninfer-runtimes-'))); rmSync(target, { recursive: true, force: true }) } }
}
function executable(dir, { layout = 'llama-server', version = 'fixture v1', mode = '', help = HELP, exitVersion = 0, cuda = true } = {}) {
  const path = join(dir, layout), log = path + '.calls.jsonl'; mkdirSync(dirname(path), { recursive: true })
  const source = `#!${process.execPath}
import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, cwd:process.cwd(), cuda:process.env.CUDA_VISIBLE_DEVICES, offline:process.env.HF_HUB_OFFLINE, inheritedModel:process.env.LLAMA_ARG_MODEL, custom:process.env.TEST_RUNTIME_OPTION, libs:process.env.LD_LIBRARY_PATH })+'\\n')
if(args.length!==1 || !['--version','--help'].includes(args[0])) process.exit(91)
if(${JSON.stringify(mode)}==='hang') { setInterval(()=>{},1000) }
else if(${JSON.stringify(mode)}==='flood') { process.stdout.write('X'.repeat(65536)) }
else if(args[0]==='--version') { process.stdout.write(${JSON.stringify(exitVersion ? 'error: unknown argument --version\n' : 'llama.cpp server ' + version + (cuda ? '\nbuilt with CUDA 13.0\n' : '\n'))}); process.exitCode=${exitVersion} }
else process.stdout.write(${JSON.stringify(help)})
`
  writeFileSync(path, source, { mode: 0o755 }); chmodSync(path, 0o755)
  return { path, log, source, calls: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [] }
}

test('portable runtime PATH discovery returns native filenames without executing candidates', async () => {
  const f = fixture()
  try {
    const windows = process.platform === 'win32'
    const filename = windows ? 'llama-server.exe' : 'llama-server'
    const first = executable(f.dir, { layout: `first runtime/${filename}` })
    const next = executable(f.dir, { layout: `second runtime/${filename}` })
    const firstDirectory = dirname(first.path)
    const env = { [windows ? 'Path' : 'PATH']: ['.', '', windows ? `"${firstDirectory}"` : firstDirectory,
      dirname(next.path), firstDirectory].join(delimiter) }
    const manager = new RuntimeManager({ store: f.store })
    assert.deepEqual(await manager.discoverOnPath({ env, home: f.dir }), [first, next].map(entry => ({
      path: entry.path, realPath: realpathSync.native(entry.path), source: 'path', runtimeId: null,
    })))
    assert.deepEqual(manager.records(), [])
    assert.deepEqual(first.calls(), [])
    assert.deepEqual(next.calls(), [])
    f.store.update(value => value.runtimes.push({ id: 'already-registered', path: first.path }))
    assert.equal((await manager.discoverOnPath({ env, home: f.dir }))[0].runtimeId, 'already-registered')
  } finally { f.close() }
})

test('portable runtime discovery includes Homebrew and WinGet links after PATH', async () => {
  const f = fixture()
  try {
    const terminal = executable(f.dir, { layout: 'terminal/llama-server' })
    const brew = executable(f.dir, { layout: 'custom brew/bin/llama-server' })
    const prefix = join(f.dir, 'custom brew')
    const mac = new RuntimeManager({ store: f.store, hostPlatform: 'darwin', hostArchitecture: 'arm64' })
    const env = { PATH: dirname(terminal.path), HOMEBREW_PREFIX: prefix }
    const macCandidates = await mac.discoverOnPath({ env, home: f.dir })
    assert.deepEqual(macCandidates.slice(0, 2).map(row => [row.path, row.source]), [[terminal.path, 'path'], [brew.path, 'homebrew']])
    const deduplicated = await mac.discoverOnPath({ env: { ...env, PATH: dirname(brew.path) }, home: f.dir })
    assert.deepEqual(deduplicated.filter(row => row.realPath === realpathSync.native(brew.path)).map(row => row.source), ['path'])

    const user = executable(f.dir, { layout: 'LocalAppData/Microsoft/WinGet/Links/llama-server.exe' })
    const machine = executable(f.dir, { layout: 'Program Files/WinGet/Links/llama-server.exe' })
    const windows = new RuntimeManager({ store: f.store, hostPlatform: 'win32' })
    const windowsCandidates = await windows.discoverOnPath({ home: f.dir, env: {
      Path: '', LocalAppData: join(f.dir, 'LocalAppData'), ProgramFiles: join(f.dir, 'Program Files'),
    } })
    assert.deepEqual(windowsCandidates.map(row => [row.path, row.source]), [[user.path, 'winget'], [machine.path, 'winget']])
    for (const entry of [terminal, brew, user, machine]) assert.deepEqual(entry.calls(), [])
    assert.deepEqual(f.store.value.runtimes, [])
  } finally { f.close() }
})

test('portable runtime library paths use the platform loader variable and preserve precedence', () => {
  const f = fixture()
  try {
    const bin = executable(f.dir, { layout: 'runtime/llama-server' })
    const library = join(f.dir, 'private libs')
    mkdirSync(library)
    const realPath = realpathSync(bin.path)
    const s = statSync(realPath)
    const record = {
      id: 'loader-fixture', path: bin.path, backendId: 'llamacpp', status: 'ready', compatible: true, cliValidated: true,
      file: { realPath, device: s.dev, inode: s.ino, size: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs },
      libDirs: [library], env: { DYLD_LIBRARY_PATH: '/fixture/runtime/lib', Path: 'C:\\Vendor\\bin;C:\\Shared\\Bin' },
    }
    const mac = new RuntimeManager({ store: f.store, hostPlatform: 'darwin' })
    const darwin = mac.resolveInspected(record, { env: { DYLD_LIBRARY_PATH: '/fixture/model/lib' } })
    const dyldPrefix = [...darwin.resolvedLibDirs, '/fixture/model/lib', '/fixture/runtime/lib'].join(':')
    assert.ok(darwin.env.DYLD_LIBRARY_PATH === dyldPrefix || darwin.env.DYLD_LIBRARY_PATH.startsWith(dyldPrefix + ':'))
    assert.equal(darwin.env.LD_LIBRARY_PATH, undefined)

    const windows = new RuntimeManager({ store: f.store, hostPlatform: 'win32' })
    const win = windows.resolveInspected(record, { env: { path: 'C:/Shared/bin;C:\\Model\\bin' } })
    const entries = win.env.PATH.split(';')
    assert.deepEqual(entries.slice(0, win.resolvedLibDirs.length + 3),
      [...win.resolvedLibDirs, 'C:/Shared/bin', 'C:\\Model\\bin', 'C:\\Vendor\\bin'])
    assert.equal(entries.filter(path => path.replaceAll('\\', '/').toLowerCase() === 'c:/shared/bin').length, 1)
    assert.deepEqual(Object.keys(mergeRuntimeEnvironment(win.env, 'win32')).filter(key => key.toUpperCase() === 'PATH'), ['PATH'])
    assert.equal(win.env.LD_LIBRARY_PATH, undefined)
  } finally { f.close() }
})

const BASALT_ENGINE_HELP = `basalt serve MODEL.basalt [--python PY] [server args...]
  --model MODEL
  --host HOST
  --port PORT
  --alias ID
  --api-key KEY
  --gpu A,B,...         GPUs as nvidia-smi numbers them
  --ple-io direct|ram   n-gram table reads
  --spec N              speculative window
`
const BASALT_SERVE_HELP = `usage: server.py
  --model MODEL
  --alias ALIAS
  --host HOST
  --port PORT
  --api-key API_KEY
`
function basaltExecutable(dir, serveHelp = BASALT_SERVE_HELP) {
  const path = join(dir, 'basalt'), log = path + '.calls.jsonl'
  mkdirSync(dir, { recursive: true })
  writeFileSync(path, `#!${process.execPath}
import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, cuda: process.env.CUDA_VISIBLE_DEVICES, offline: process.env.HF_HUB_OFFLINE, cache: process.env.PYTHONDONTWRITEBYTECODE }) + '\\n')
if (args.length === 1 && args[0] === '--version') process.stdout.write('v0.7.1\\n')
else if (args.length === 1 && args[0] === '--help') process.stdout.write(${JSON.stringify(BASALT_ENGINE_HELP)})
else if (args[0] === 'serve' && args.at(-1) === '--help' && (args.length === 2 || args.length === 4 && args[1] === '--python')) process.stdout.write(${JSON.stringify(serveHelp)})
else process.exitCode = 91
`, { mode: 0o755 })
  return { path, calls: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [] }
}

// These tests invoke real isolated fixture processes, never a model/server/GPU command.
test('discovers the versioned Basalt package and probes native and serving help separately', async () => {
  const f = fixture()
  try {
    const bin = basaltExecutable(join(f.dir, 'basalt-v0.7.1-linux-arm64', 'bin'))
    const python = join(f.dir, 'venv python')
    writeFileSync(python, '', { mode: 0o755 })
    const manager = new RuntimeManager({ store: f.store })
    const options = { id: 'basalt-a', backendId: 'basalt', path: f.dir, env: { BASALT_PYTHON: python } }
    const { runtime } = await manager.import(options)
    assert.equal(runtime.path, bin.path)
    assert.equal(runtime.status, 'ready')
    assert.equal(runtime.version, 'v0.7.1')
    assert.equal(runtime.capabilities.cudaEvidence, 'cli')
    assert.equal(runtime.capabilities.cudaVerified, false)
    for (const flag of ['model', 'host', 'port', 'alias', 'api-key', 'python', 'ple-io', 'spec']) assert(runtime.flags.includes(flag), flag)
    assert.deepEqual(bin.calls().map(row => row.args), [['--version'], ['--help'], ['serve', '--python', python, '--help']])
    for (const row of bin.calls()) assert.deepEqual([row.cuda, row.offline, row.cache], ['', '1', '1'])
    assert.equal(manager.resolve(runtime.id, { env: { BASALT_PYTHON: '/unvalidated/python' } }).env.BASALT_PYTHON, python)
    chmodSync(python, 0o644)
    assert.equal(manager.get(runtime.id).validationError.code, 'BASALT_PYTHON_UNAVAILABLE')
  } finally { f.close() }
})

test('Basalt requires serving flags from serve help and rejects unusable interpreter overrides', async () => {
  const f = fixture()
  try {
    const bin = basaltExecutable(f.dir, BASALT_SERVE_HELP.replace('  --api-key API_KEY\n', ''))
    const manager = new RuntimeManager({ store: f.store })
    const options = { backendId: 'basalt', path: bin.path }
    const preview = await manager.inspect(options)
    assert.equal(preview.validationError.code, 'NOT_BACKEND_RUNTIME')
    assert.deepEqual(bin.calls().at(-1).args, ['serve', '--help'])
    await assert.rejects(manager.inspect({ ...options, env: { BASALT_PYTHON: 'python3' } }), { code: 'INVALID_RUNTIME_PATH' })
    const missing = await manager.inspect({ ...options, env: { BASALT_PYTHON: join(f.dir, 'absent-python') } })
    assert.equal(missing.status, 'unavailable')
    assert.equal(missing.validationError.code, 'BASALT_PYTHON_UNAVAILABLE')
    assert.equal(bin.calls().length, 3)
    assert.equal(manager.list().length, 0)
  } finally { f.close() }
})

const TENSORFOLD_SERVE_HELP = 'usage: tensorfold serve [--host HOST] [--port PORT] [--name NAME] [--api-key API_KEY] [--context CONTEXT] [--no-drafts] [--drafter DRAFTER] [--no-update-check] [--backend {auto,mlx,cuda}] model\n'
const TENSORFOLD_HIDDEN_PROBE = ['serve', '--no-update-check', '--kv-cache', 'fp8', '--snapshot-dir', 'none', '--max-snapshots', '0']

function tensorFoldExecutable(dir, { version = 'tensorfold-native 1.3.1', help = TENSORFOLD_SERVE_HELP, hidden = true } = {}) {
  const path = join(dir, 'tensorfold-native'), log = path + '.calls.jsonl'
  mkdirSync(dir, { recursive: true })
  writeFileSync(path, `#!${process.execPath}
import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, cuda: process.env.CUDA_VISIBLE_DEVICES, offline: process.env.HF_HUB_OFFLINE, live: process.env.TENSORFOLD_NO_LIVE, hasApiKey: Boolean(process.env.TENSORFOLD_API_KEY) }) + '\\n')
const is = expected => JSON.stringify(expected) === JSON.stringify(args)
if (is(['--version'])) console.log(${JSON.stringify(version)})
else if (is(['serve', '--help'])) process.stdout.write(${JSON.stringify(help)})
else if (is(${JSON.stringify(TENSORFOLD_HIDDEN_PROBE)})) {
  console.error(${JSON.stringify('tensorfold serve: error: ' + (hidden ? 'the following arguments are required: model' : 'unrecognized arguments: --kv-cache'))})
  process.exitCode = 2
} else process.exitCode = 91
`, { mode: 0o755 })
  return { path, calls: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [] }
}

test('discovers TensorFold within a version directory and validates bracketed native serve options without a model', async () => {
  const f = fixture()
  try {
    const versionRoot = join(f.dir, 'v1.3.1')
    const bin = tensorFoldExecutable(join(versionRoot, 'linux-aarch64', 'bin'))
    const manager = new RuntimeManager({ store: f.store })
    const { runtime } = await manager.import({ id: 'tensorfold-v1.3.1', backendId: 'tensorfold', path: versionRoot, env: { CUDA_VISIBLE_DEVICES: '0', TENSORFOLD_API_KEY: 'fixture' } })
    assert.equal(runtime.path, bin.path)
    assert.equal(runtime.version, 'tensorfold-native 1.3.1')
    assert.equal(runtime.capabilities.cudaVerified, false)
    for (const flag of ['host', 'port', 'name', 'api-key', 'backend', 'drafter', 'no-drafts', 'no-update-check', 'kv-cache', 'snapshot-dir', 'max-snapshots']) assert(runtime.flags.includes(flag), flag)
    assert.deepEqual(bin.calls().map(row => row.args), [['--version'], ['serve', '--help'], TENSORFOLD_HIDDEN_PROBE])
    for (const row of bin.calls()) assert.deepEqual([row.cuda, row.offline, row.live, row.hasApiKey], ['', '1', '1', false])
    const reloaded = new RuntimeManager({ store: new Store(f.store.path) })
    assert(reloaded.resolve(runtime.id).flags.includes('kv-cache'))
  } finally { f.close() }
})

test('TensorFold requires the positional serving CLI and treats failed hidden option probes as absent', async () => {
  const f = fixture()
  try {
    const unrelated = tensorFoldExecutable(join(f.dir, 'unrelated'), { version: 'other server 1.3.1' })
    const noModel = tensorFoldExecutable(join(f.dir, 'no-model'), { help: TENSORFOLD_SERVE_HELP.replace('] model', '] --model MODEL') })
    const noDisableUpdates = tensorFoldExecutable(join(f.dir, 'update'), { help: TENSORFOLD_SERVE_HELP.replace(' [--no-update-check]', '') })
    const noHidden = tensorFoldExecutable(join(f.dir, 'no-hidden'), { hidden: false })
    const manager = new RuntimeManager({ store: f.store })
    for (const fixture of [unrelated, noModel, noDisableUpdates]) {
      const result = await manager.inspect({ backendId: 'tensorfold', path: fixture.path })
      assert.equal(result.validationError.code, 'NOT_BACKEND_RUNTIME')
      assert.deepEqual(fixture.calls().map(row => row.args), [['--version'], ['serve', '--help']])
    }
    const result = await manager.inspect({ backendId: 'tensorfold', path: noHidden.path })
    assert.equal(result.status, 'ready')
    assert(!result.flags.includes('kv-cache'))
    assert(!result.flags.includes('max-snapshots'))
  } finally { f.close() }
})

test('imports a directory, probes only version/help without GPU/model env, and persists capabilities', async () => {
  const f = fixture()
  try {
    const bin = executable(join(f.dir, 'release with spaces;literal'), { layout: 'bin/llama-server' })
    const lib = join(f.dir, 'extra library'); mkdirSync(lib)
    const manager = new RuntimeManager({ store: f.store })
    const result = await manager.import({ id: 'custom-a', name: 'Custom A', path: dirname(dirname(bin.path)), env: { TEST_RUNTIME_OPTION: 'literal $(not-a-command)', CUDA_VISIBLE_DEVICES: '0', LLAMA_ARG_MODEL: '/must/not/load.gguf', LD_LIBRARY_PATH: '/vendor/runtime/lib' }, libDirs: [lib], extraArgs: ['--threads', '7'] })
    assert.equal(result.runtime.path, bin.path); assert.equal(result.runtime.status, 'ready'); assert.equal(result.runtime.compatible, true)
    assert.match(result.runtime.version, /fixture v1/); assert(result.runtime.helpText.includes('--ctx-size'))
    assert.deepEqual(bin.calls().map(row => row.args), [['--version'], ['--help']])
    for (const call of bin.calls()) {
      assert.equal(call.cuda, ''); assert.equal(call.offline, '1'); assert.equal(call.inheritedModel, undefined)
      assert.equal(call.custom, 'literal $(not-a-command)'); assert.equal(call.cwd, dirname(bin.path))
      assert(call.libs.split(delimiter).includes(lib)); assert(call.libs.split(delimiter).includes(dirname(bin.path)))
    }
    const caps = result.runtime.capabilities
    for (const key of ['mtp', 'dflash', 'dspark', 'ngram', 'rpc', 'cuda']) assert.equal(caps[key], true, key)
    assert.equal(caps.rpcVerified, false); assert.equal(caps.cudaVerified, false); assert.equal(caps.cudaEvidence, 'cli'); assert.equal(caps.modelCompatibility, 'unverified')
    assert(caps.speculativeModes.includes('draft-mtp')); assert(caps.cacheTypesK.includes('bf16')); assert(caps.cacheTypesV.includes('q4_0'))
    assert(result.runtime.flags.includes('spec-type')); assert(!result.runtime.flags.includes('--model'))
    assert.equal(manager.list()[0].helpText, undefined); assert(manager.get('custom-a').helpText)
    const reloaded = new RuntimeManager({ store: new Store(f.store.path) }); assert.equal(reloaded.resolve('custom-a').path, bin.path)
    const launch = manager.resolve('custom-a', { env: { TEST_RUNTIME_OPTION: 'model override', LD_LIBRARY_PATH: '/model/library' } })
    assert.equal(launch.env.TEST_RUNTIME_OPTION, 'model override'); assert.equal(launch.env.CUDA_VISIBLE_DEVICES, '0')
    for (const path of [lib, dirname(bin.path), '/vendor/runtime/lib', '/model/library']) assert(launch.env.LD_LIBRARY_PATH.split(delimiter).includes(path))
    if (process.env.LD_LIBRARY_PATH) for (const path of process.env.LD_LIBRARY_PATH.split(delimiter).filter(Boolean)) assert(launch.env.LD_LIBRARY_PATH.split(delimiter).includes(path))
    assert(launch.resolvedLibDirs.includes(lib)); assert.deepEqual(launch.extraArgs, ['--threads', '7'])
    launch.extraArgs.push('must-not-persist'); launch.env.TEST_RUNTIME_OPTION = 'must-not-persist'
    assert.deepEqual(manager.resolve('custom-a').extraArgs, ['--threads', '7'])
  } finally { f.close() }
})

test('an engine setup receipt commits with its runtime and survives removal of the runtime', async () => {
  const f = fixture()
  try {
    const dataDir = join(f.dir, 'profile')
    const store = new ConfigStore({ dataDir })
    const manager = new RuntimeManager({ store })
    const bin = executable(f.dir)
    const input = { id: 'engine-from-setup', path: bin.path }
    const jobId = 'setup-00000000-0000-4000-8000-000000000001'
    const onCommit = (config, runtime) => { config.runtimeSetupReceipts = { [jobId]: runtime.id } }
    const persist = store.persist
    store.persist = () => { throw new Error('fixture configuration write failure') }
    try {
      await assert.rejects(manager.import(input, { onCommit }), /fixture configuration write failure/)
    } finally {
      store.persist = persist
    }
    assert.deepEqual(store.value.runtimes, [])
    assert.equal(store.value.runtimeSetupReceipts, undefined)

    const { runtime } = await manager.import(input, { onCommit })
    const registered = new ConfigStore({ dataDir }).value
    assert.deepEqual(registered.runtimeSetupReceipts, { [jobId]: runtime.id })
    assert.deepEqual(registered.runtimes.map(row => row.id), [runtime.id])
    manager.remove(runtime.id)
    const removed = new ConfigStore({ dataDir }).value
    assert.deepEqual(removed.runtimes, [])
    assert.deepEqual(removed.runtimeSetupReceipts, registered.runtimeSetupReceipts)
  } finally { f.close() }
})

test('CUDA library presence is recorded as evidence without claiming GPU verification', async () => {
  const f = fixture()
  try {
    const bin = executable(f.dir, { cuda: false }), manager = new RuntimeManager({ store: f.store })
    const first = await manager.import({ id: 'a', path: bin.path })
    assert.equal(first.runtime.capabilities.cuda, false); assert.equal(first.runtime.capabilities.cudaEvidence, 'not-reported')
    writeFileSync(join(f.dir, 'libggml-cuda.so'), 'fixture backend filename only')
    const next = await manager.probe('a')
    assert.equal(next.runtime.capabilities.cuda, true); assert.equal(next.runtime.capabilities.cudaEvidence, 'library')
    assert.equal(next.runtime.capabilities.cudaVerified, false); assert.equal(next.runtime.capabilities.modelCompatibility, 'unverified')
    assert(bin.calls().every(call => call.cuda === '' && ['--version', '--help'].includes(call.args[0])))
  } finally { f.close() }
})

test('multiple model bindings resolve independently and block removal until all references clear', async () => {
  const f = fixture()
  try {
    const a = executable(join(f.dir, 'a')), b = executable(join(f.dir, 'b'), { version: 'fixture v2' })
    const manager = new RuntimeManager({ store: f.store })
    await manager.import({ id: 'a', path: a.path, env: { TEST_RUNTIME_OPTION: 'A' } })
    await manager.import({ id: 'b', path: b.path, env: { TEST_RUNTIME_OPTION: 'B' } })
    f.store.update(value => { value.models = [{ id: 'one', engineRuntimeId: 'a' }, { id: 'two', engineRuntimeId: 'a' }, { id: 'three', engineRuntimeId: 'b' }] })
    assert.deepEqual(manager.get('a').boundModelIds, ['one', 'two'])
    assert.equal(manager.resolve('a').env.TEST_RUNTIME_OPTION, 'A'); assert.equal(manager.resolve('b').env.TEST_RUNTIME_OPTION, 'B')
    assert.throws(() => manager.remove('a'), error => error.status === 409 && error.code === 'RUNTIME_IN_USE' && error.details.modelIds.length === 2)
    f.store.update(value => { value.models[0].engineRuntimeId = 'b' })
    assert.throws(() => manager.remove('a'), { code: 'RUNTIME_IN_USE' })
    f.store.update(value => { value.models[1].engineRuntimeId = 'b' })
    assert.equal(manager.remove('a').ok, true); assert.equal(existsSync(a.path), true)
    assert.equal(f.store.value.models.length, 3); assert.throws(() => manager.resolve('a'), { code: 'UNKNOWN_RUNTIME' })
  } finally { f.close() }
})

test('empty env/libDirs/extraArgs replace old values and duplicate ids do not reprobe', async () => {
  const f = fixture()
  try {
    const bin = executable(f.dir), lib = join(f.dir, 'lib-extra'); mkdirSync(lib)
    const manager = new RuntimeManager({ store: f.store })
    await manager.import({ id: 'a', path: bin.path, env: { TEST_RUNTIME_OPTION: 'old' }, libDirs: [lib], extraArgs: ['--threads', '7'] })
    await assert.rejects(manager.import({ id: 'a', path: bin.path }), { code: 'DUPLICATE_RUNTIME_ID', status: 409 })
    assert.equal(bin.calls().length, 2)
    await manager.update('a', { env: {}, libDirs: [], extraArgs: [], name: 'Renamed' })
    const row = manager.get('a'); assert.deepEqual(row.env, {}); assert.deepEqual(row.libDirs, []); assert.deepEqual(row.extraArgs, [])
    assert.equal(row.name, 'Renamed'); assert(manager.resolve('a').resolvedLibDirs.includes(dirname(bin.path)))
  } finally { f.close() }
})

test('revalidation updates changed versions without mutating a previously resolved launch snapshot', async () => {
  const f = fixture()
  try {
    const bin = executable(f.dir), manager = new RuntimeManager({ store: f.store })
    await manager.import({ id: 'a', path: bin.path }); const loadedSnapshot = manager.resolve('a')
    executable(f.dir, { version: 'fixture updated version 2026' })
    assert.equal(manager.list()[0].status, 'unavailable'); assert.throws(() => manager.resolve('a'), { code: 'RUNTIME_CHANGED' })
    const after = await manager.probe('a'); assert.equal(after.runtime.status, 'ready'); assert.match(after.runtime.version, /updated version/)
    assert.match(loadedSnapshot.version, /fixture v1/); assert.notEqual(loadedSnapshot.file.size, manager.resolve('a').file.size)
    const absolute = realpathSync(bin.path); assert(absolute.startsWith(realpathSync(f.dir) + '/')); unlinkSync(absolute)
    const missing = await manager.probe('a'); assert.equal(missing.runtime.status, 'unavailable'); assert.equal(missing.runtime.cliValidated, false)
    assert.throws(() => manager.resolve('a'), { status: 409 })
  } finally { f.close() }
})

test('nonzero version is acceptable only with distinctive llama server help', async () => {
  const f = fixture()
  try {
    const good = executable(join(f.dir, 'good'), { exitVersion: 2 })
    const bad = executable(join(f.dir, 'not-llama'), { help: 'Usage: utility --help --version\n' })
    const manager = new RuntimeManager({ store: f.store })
    const imported = await manager.import({ id: 'good', path: good.path })
    assert.equal(imported.runtime.status, 'ready'); assert.equal(imported.runtime.probe.versionExitCode, 2); assert.equal(imported.runtime.warnings.length, 1)
    assert.equal(imported.runtime.version, '版本未报告')
    const preview = await manager.inspect({ path: bad.path }); assert.equal(preview.status, 'invalid'); assert.equal(preview.validationError.code, 'NOT_LLAMA_RUNTIME')
    await assert.rejects(manager.import({ id: 'bad', path: bad.path }), { code: 'NOT_LLAMA_RUNTIME' })
    assert.equal(manager.list().length, 1)
  } finally { f.close() }
})

const MACH_CPU_X64 = 0x01000007
const MACH_CPU_ARM64 = 0x0100000c

function thinMachO(cpu, { little = true, bits = 64 } = {}) {
  const bytes = Buffer.alloc(bits === 64 ? 32 : 28)
  const word = little ? bytes.writeUInt32LE.bind(bytes) : bytes.writeUInt32BE.bind(bytes)
  word(bits === 64 ? 0xfeedfacf : 0xfeedface, 0)
  word(cpu, 4)
  word(2, 12) // MH_EXECUTE
  return bytes
}

function universalMachO(cpus, { little = false, large = false } = {}) {
  const entrySize = large ? 32 : 20
  const bytes = Buffer.alloc((cpus.length + 1) * 4096)
  const word = little ? bytes.writeUInt32LE.bind(bytes) : bytes.writeUInt32BE.bind(bytes)
  const wide = little ? bytes.writeBigUInt64LE.bind(bytes) : bytes.writeBigUInt64BE.bind(bytes)
  word(large ? 0xcafebabf : 0xcafebabe, 0)
  word(cpus.length, 4)
  cpus.forEach((cpu, index) => {
    const header = thinMachO(cpu)
    const row = 8 + entrySize * index
    const offset = 4096 * (index + 1)
    word(cpu, row)
    if (large) {
      wide(BigInt(offset), row + 8)
      wide(BigInt(header.length), row + 16)
    } else {
      word(offset, row + 8)
      word(header.length, row + 12)
    }
    word(12, row + (large ? 24 : 16))
    header.copy(bytes, offset)
  })
  return bytes
}

function portableExecutable(machine, { offset = 64, bits = 64 } = {}) {
  const optionalSize = bits === 64 ? 240 : 224
  const bytes = Buffer.alloc(offset + 24 + optionalSize + 40)
  bytes.write('MZ')
  bytes.writeUInt32LE(offset, 60)
  bytes.write('PE\0\0', offset)
  bytes.writeUInt16LE(machine, offset + 4)
  bytes.writeUInt16LE(1, offset + 6)
  bytes.writeUInt16LE(optionalSize, offset + 20)
  bytes.writeUInt16LE(0x0002, offset + 22)
  bytes.writeUInt16LE(bits === 64 ? 0x020b : 0x010b, offset + 24)
  return bytes
}

function writeNativeFixture(directory, name, data) {
  const path = join(directory, name)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, data, { mode: 0o755 })
  return path
}

test('portable runtime discovery lists compatible LM Studio servers without running them', async () => {
  const f = fixture()
  try {
    const home = join(f.dir, 'desktop profile')
    const root = join(home, '.lmstudio', 'extensions', 'backends')
    const first = writeNativeFixture(root, 'llama.cpp-win-arm64-2.9.0/llama-server.exe', portableExecutable(0xaa64))
    const recent = writeNativeFixture(root, 'llama.cpp-win-arm64-2.10.0/llama-server.exe', portableExecutable(0xaa64))
    writeNativeFixture(root, 'llama.cpp-win-x64-2.100.0/llama-server.exe', portableExecutable(0x8664))
    const mac = writeNativeFixture(root, 'llama.cpp-mac-arm64-metal-2.10.0/llama-server', thinMachO(MACH_CPU_ARM64))
    const windows = new RuntimeManager({ store: f.store, hostPlatform: 'win32', hostArchitecture: 'arm64' })
    assert.deepEqual((await windows.discoverOnPath({ home, env: {} })).map(row => [row.path, row.source]), [
      [recent, 'lm-studio'], [first, 'lm-studio'],
    ])
    const withPath = await windows.discoverOnPath({ home, env: { Path: dirname(recent) } })
    assert.deepEqual(withPath.map(row => [row.path, row.source]), [[recent, 'path'], [first, 'lm-studio']])
    const macManager = new RuntimeManager({ store: f.store, hostPlatform: 'darwin', hostArchitecture: 'arm64' })
    assert.deepEqual((await macManager.discoverOnPath({ home, env: {} })).filter(row => row.source === 'lm-studio').map(row => row.path), [mac])
    assert.deepEqual(f.store.value.runtimes, [])
    assert.equal(existsSync(f.store.path), false)
  } finally { f.close() }
})

test('portable runtime discovery reports Unsloth alongside LM Studio when PATH already knows the copy', async () => {
  const f = fixture()
  try {
    const home = join(f.dir, 'desktop profile')
    const studio = writeNativeFixture(home, '.lmstudio/extensions/backends/llama.cpp-win-arm64-2.10.0/llama-server.exe', portableExecutable(0xaa64))
    const bonsai = writeNativeFixture(home, '.unsloth/llama.cpp-bonsai/bin/llama-server.exe', portableExecutable(0xaa64))
    const release = writeNativeFixture(home, '.unsloth/llama.cpp/build/bin/Release/llama-server.exe', portableExecutable(0xaa64))
    writeNativeFixture(home, '.unsloth/llama.cpp/bin/llama-server.exe', portableExecutable(0x8664))
    const roots = join(home, '.unsloth', 'studio', 'models')
    mkdirSync(roots, { recursive: true })
    const manager = new RuntimeManager({ store: f.store, hostPlatform: 'win32', hostArchitecture: 'arm64' })
    const env = { Path: dirname(bonsai) }
    const apps = await manager.discoverLocalApps({ home, env })
    assert.deepEqual(apps.map(app => app.id), ['lm-studio', 'unsloth'])
    assert.deepEqual(apps[0].runtimes.map(candidate => candidate.path), [studio])
    assert.deepEqual(new Set(apps[1].runtimes.map(candidate => candidate.path)), new Set([bonsai, release]))
    assert.deepEqual(apps[1].modelRoots, [realpathSync.native(roots)])
    const combined = await manager.discoverOnPath({ home, env })
    assert.deepEqual(combined.find(candidate => candidate.path === bonsai)?.source, 'path')
    assert(combined.some(candidate => candidate.path === release && candidate.source === 'unsloth'))
    assert.deepEqual(f.store.value.runtimes, [])
    f.store.update(value => value.runtimes.push({ id: 'case-alias', path: release.replace('.unsloth', '.UNSLOTH') }))
    const rescanned = await manager.discoverLocalApps({ home, env })
    assert.equal(rescanned[1].runtimes.find(candidate => candidate.path === release)?.runtimeId, 'case-alias')
  } finally { f.close() }
})

test('app runtime imports probe a selected candidate and reuse its registration on retry', { skip: process.platform === 'win32' }, async () => {
  const f = fixture()
  try {
    const home = join(f.dir, 'desktop profile')
    const lm = executable(home, { layout: '.lmstudio/extensions/backends/llama.cpp-test-2.10.0/llama-server' })
    const unsloth = executable(home, { layout: '.unsloth/llama.cpp-bonsai/bin/llama-server' })
    const manager = new RuntimeManager({ store: f.store })
    const options = { home, env: {} }
    const apps = await manager.discoverLocalApps(options)
    assert.equal(apps[0].runtimes[0].path, lm.path)
    assert.equal(apps[1].runtimes[0].path, unsloth.path)
    assert.deepEqual(unsloth.calls(), [])
    assert.equal(existsSync(f.store.path), false)
    await assert.rejects(manager.importLocalAppRuntime({ source: 'unsloth', path: lm.path }, options), { code: 'LOCAL_APP_RUNTIME_NOT_FOUND' })
    assert.deepEqual(lm.calls(), [])
    const [added, retried] = await Promise.all([
      manager.importLocalAppRuntime({ source: 'unsloth', path: unsloth.path }, options),
      manager.importLocalAppRuntime({ source: 'unsloth', path: unsloth.path }, options),
    ])
    assert.equal(added.importStatus, 'imported')
    assert.equal(retried.importStatus, 'existing')
    assert.equal(retried.runtime.id, added.runtime.id)
    assert.equal(retried.revision, added.revision)
    assert.equal(added.runtime.backendId, 'llamacpp')
    assert.equal(added.runtime.status, 'ready')
    assert.deepEqual(unsloth.calls().map(call => call.args), [['--version'], ['--help']])
    assert.deepEqual(f.store.value.models, [])
    assert.equal((await manager.discoverLocalApps(options))[1].runtimes[0].runtimeId, added.runtime.id)
    unlinkSync(unsloth.path)
    await assert.rejects(manager.importLocalAppRuntime({ source: 'unsloth', path: unsloth.path }, options), { code: 'LOCAL_APP_RUNTIME_NOT_FOUND' })
  } finally { f.close() }
})

test('portable runtime Mach-O headers resolve x64 and arm64 thin or universal slices', async () => {
  const f = fixture()
  try {
    for (const [architecture, cpu] of [['x64', MACH_CPU_X64], ['arm64', MACH_CPU_ARM64]]) {
      const path = writeNativeFixture(f.dir, `thin-${architecture}`, thinMachO(cpu))
      assert.deepEqual(inspectRuntimeBinary(path), { format: 'mach-o', architecture, platform: 'darwin', bits: '64', endianness: 'LE' })
    }
    const legacy = writeNativeFixture(f.dir, 'thin-ppc', thinMachO(18, { bits: 32, little: false }))
    assert.deepEqual(inspectRuntimeBinary(legacy), { format: 'mach-o', architecture: 'ppc', platform: 'darwin', bits: '32', endianness: 'BE' })
    for (const [large, little] of [[false, false], [true, false], [false, true], [true, true]]) {
      const path = writeNativeFixture(f.dir, `universal-${large}-${little}`, universalMachO([MACH_CPU_X64, MACH_CPU_ARM64], { large, little }))
      assert.equal(inspectRuntimeBinary(path, 'x64').architecture, 'x64')
      assert.equal(inspectRuntimeBinary(path, 'arm64').architecture, 'arm64')
    }
    const path = writeNativeFixture(f.dir, 'universal-x64', universalMachO([MACH_CPU_X64]))
    const manager = new RuntimeManager({ store: f.store, hostPlatform: 'darwin', hostArchitecture: 'arm64' })
    const runtime = await manager.inspect({ path })
    assert.equal(runtime.status, 'incompatible')
    assert.equal(runtime.validationError.code, 'INCOMPATIBLE_RUNTIME')
    assert.equal(runtime.cliValidated, false)
  } finally { f.close() }
})

test('portable runtime Mach-O rejects malformed slice tables before CLI admission', async () => {
  const f = fixture()
  try {
    const single = universalMachO([MACH_CPU_X64])
    const double = universalMachO([MACH_CPU_X64, MACH_CPU_ARM64])
    const oversized = Buffer.from(single); oversized.writeUInt32BE(65, 4)
    const overlapping = Buffer.from(double); overlapping.writeUInt32BE(4096, 36)
    const mismatch = Buffer.from(double); mismatch.writeUInt32BE(MACH_CPU_X64, 28)
    const badAlignment = Buffer.from(single); badAlignment.writeUInt32BE(64, 24)
    const beyondFile = universalMachO([MACH_CPU_X64], { large: true }); beyondFile.writeBigUInt64BE(1n << 54n, 16)
    const manager = new RuntimeManager({ store: f.store, hostPlatform: 'darwin', hostArchitecture: 'arm64' })
    const invalid = [single.subarray(0, 20), oversized, overlapping, mismatch, badAlignment, beyondFile,
      thinMachO(MACH_CPU_X64, { bits: 32 }), thinMachO(MACH_CPU_ARM64).subarray(0, 20)]
    for (const [index, data] of invalid.entries()) {
      const path = writeNativeFixture(f.dir, `bad-mach-${index}`, data)
      const result = await manager.inspect({ path })
      assert.equal(result.status, 'invalid')
      assert.equal(result.validationError.code, 'INVALID_EXECUTABLE')
      assert.equal(result.cliValidated, false)
    }
  } finally { f.close() }
})

test('portable runtime PE reads distant headers and distinguishes invalid images from foreign machines', async () => {
  const f = fixture()
  try {
    const offset = 16_384
    for (const [machine, architecture, bits] of [[0x8664, 'x64', 64], [0xaa64, 'arm64', 64], [0x014c, 'ia32', 32]]) {
      const path = writeNativeFixture(f.dir, `pe-${architecture}.exe`, portableExecutable(machine, { offset, bits }))
      assert.deepEqual(inspectRuntimeBinary(path), { format: 'pe', architecture, platform: 'win32', bits: String(bits), endianness: 'LE' })
    }
    const pe = portableExecutable(0x8664, { offset })
    const far = Buffer.from(pe); far.writeUInt32LE(0xfffffff0, 60)
    const badSignature = Buffer.from(pe); badSignature.writeUInt32LE(0, offset)
    const dll = Buffer.from(pe); dll.writeUInt16LE(0x2002, offset + 22)
    const manager = new RuntimeManager({ store: f.store, hostPlatform: 'win32', hostArchitecture: 'arm64' })
    assert.equal((await manager.inspect({ path: join(f.dir, 'pe-x64.exe') })).validationError.code, 'INCOMPATIBLE_RUNTIME')
    for (const [index, data] of [far, badSignature, pe.subarray(0, offset + 23), dll, portableExecutable(0x8664, { bits: 32 })].entries()) {
      const path = writeNativeFixture(f.dir, `bad-pe-${index}.exe`, data)
      const result = await manager.inspect({ path })
      assert.equal(result.status, 'invalid')
      assert.equal(result.validationError.code, 'INVALID_EXECUTABLE')
    }
  } finally { f.close() }
})

test('portable runtime Windows discovery finds Release and Python Scripts executables', async () => {
  const f = fixture()
  try {
    const pe = portableExecutable(0x8664, { offset: 8192 })
    const manager = new RuntimeManager({ store: f.store, hostPlatform: 'win32', hostArchitecture: 'arm64' })
    const root = join(f.dir, 'release')
    const server = writeNativeFixture(root, 'llama-b123-bin-win-cpu-x64/build/bin/Release/llama-server.exe', pe)
    const ninferRoot = join(f.dir, 'ninfer')
    const ninfer = writeNativeFixture(ninferRoot, 'bin/ninfer-serve.exe', pe)
    const pythonRoot = join(f.dir, 'python')
    const python = writeNativeFixture(pythonRoot, 'venv/Scripts/python.exe', pe)
    for (const [path, backendId, expected] of [[root, 'llamacpp', server], [ninferRoot, 'ninfer', ninfer],
      [pythonRoot, 'vllm', python], [dirname(dirname(python)), 'sglang', python]]) {
      const result = await manager.inspect({ path, backendId })
      assert.equal(result.path, expected)
      assert.equal(result.binary.architecture, 'x64')
      assert.equal(result.status, 'incompatible')
      assert.equal(result.cliValidated, false)
      if (backendId === 'vllm' || backendId === 'sglang') assert.equal(result.pythonPath, python)
    }
  } finally { f.close() }
})

test('architecture/OS mismatches are surfaced before executing foreign binaries', async () => {
  const f = fixture()
  try {
    const elf = Buffer.alloc(64); Buffer.from([127, 69, 76, 70, 2, 1, 1]).copy(elf); elf.writeUInt16LE(process.arch === 'arm64' ? 62 : 183, 18)
    const elfPath = join(f.dir, 'foreign-llama-server'); writeFileSync(elfPath, elf, { mode: 0o755 })
    const pePath = writeNativeFixture(f.dir, 'llama-server.exe', portableExecutable(0x8664))
    const manager = new RuntimeManager({ store: f.store, hostPlatform: 'linux' })
    for (const path of [elfPath, pePath]) {
      const result = await manager.inspect({ path }); assert.equal(result.status, 'incompatible'); assert.equal(result.compatible, false)
      await assert.rejects(manager.import({ path }), error => error.code === 'INCOMPATIBLE_RUNTIME' && error.details.status === 'incompatible')
    }
    assert.equal(manager.list().length, 0)
  } finally { f.close() }
})

test('nonexecutable, malformed ELF and absent files fail with useful statuses', async () => {
  const f = fixture()
  try {
    const bin = executable(f.dir); chmodSync(bin.path, 0o644)
    const malformed = join(f.dir, 'malformed'); writeFileSync(malformed, Buffer.from([127, 69, 76, 70]), { mode: 0o755 })
    const manager = new RuntimeManager({ store: f.store })
    assert.equal((await manager.inspect({ path: bin.path })).status, 'unavailable')
    assert.equal((await manager.inspect({ path: malformed })).status, 'invalid')
    assert.equal((await manager.inspect({ path: join(f.dir, 'missing') })).status, 'unavailable')
    assert.equal(bin.calls().length, 0)
  } finally { f.close() }
})

test('bounded known backend discovery refuses ambiguity and does not scan arbitrary model subtrees', async () => {
  const f = fixture()
  try {
    const manager = new RuntimeManager({ store: f.store }), release = join(f.dir, 'backends')
    const one = executable(join(release, 'llama.cpp-linux-arm64-v1'), { layout: 'bin/llama-server' })
    assert.equal((await manager.inspect({ path: release })).path, one.path)
    executable(join(release, 'llama.cpp-linux-arm64-v2'))
    const ambiguous = await manager.inspect({ path: release }); assert.equal(ambiguous.validationError.code, 'AMBIGUOUS_RUNTIME_DIRECTORY'); assert.equal(ambiguous.candidates.length, 2)
    const tree = join(f.dir, 'tree'); executable(join(tree, 'models', 'unrelated', 'deep'))
    assert.equal((await manager.inspect({ path: tree })).validationError.code, 'RUNTIME_NOT_FOUND')
  } finally { f.close() }
})

test('timeout and output limits terminate probes without persisting a runnable entry', async () => {
  const f = fixture()
  try {
    const hung = executable(join(f.dir, 'hung'), { mode: 'hang' }), flood = executable(join(f.dir, 'flood'), { mode: 'flood' })
    const manager = new RuntimeManager({ store: f.store, timeoutMs: 150, maxOutputBytes: 4096 })
    const start = Date.now(), timed = await manager.inspect({ path: hung.path })
    assert.equal(timed.status, 'invalid'); assert.equal(timed.validationError.code, 'RUNTIME_PROBE_TIMEOUT'); assert(Date.now() - start < 3000)
    const big = await manager.inspect({ path: flood.path }); assert.equal(big.validationError.code, 'RUNTIME_OUTPUT_LIMIT')
    assert.deepEqual(hung.calls().map(row => row.args), [['--version']]); assert.equal(manager.list().length, 0)
  } finally { f.close() }
})

test('persistence validation and runtime arguments reject source/identity controls while allowing tuning', () => {
  const record = { id: 'a', path: '/local/llama-server', env: {}, libDirs: [], extraArgs: [] }
  assert.equal(validateRuntimeRecord(record).status, 'unavailable'); assert.deepEqual(validateRuntimeRecords([]), [])
  assert.throws(() => validateRuntimeRecords([record, record]), { code: 'DUPLICATE_RUNTIME_ID' })
  for (const value of [{ X: 3 }, { 'bad-name': 'x' }, { X: '\0' }]) assert.throws(() => validateRuntimeRecord({ ...record, env: value }), { code: 'INVALID_RUNTIME_ENV' })
  for (const arg of ['--model=x.gguf', '-m', '-m/path.gguf', '--host', '--port=1234', '--alias=other', '--api-key-file', '--hf-file-draft', '--hf-token=x', '--model-url-draft', '--spec-draft-model', '--spec-draft-hf-repo']) assert.throws(() => validateRuntimeRecord({ ...record, extraArgs: [arg] }), { code: 'MANAGED_RUNTIME_ARGUMENT' })
  assert.deepEqual(validateRuntimeRecord({ ...record, extraArgs: ['--threads', '4', '--flash-attn', 'on'] }).extraArgs, ['--threads', '4', '--flash-attn', 'on'])
  assert.throws(() => validateRuntimeRecord({ ...record, status: 'ready', compatible: true }), /CLI/)
  assert.throws(() => validateRuntimeRecord({ ...record, libDirs: ['relative'] }), { code: 'INVALID_RUNTIME_PATH' })
})

test('bootstrap imports only available runtimes, deduplicates and leaves models untouched', async () => {
  const f = fixture()
  try {
    const bin = executable(f.dir), manager = new RuntimeManager({ store: f.store })
    f.store.update(value => { value.models = [{ id: 'existing', enginePath: bin.path, engineRuntimeId: '' }] })
    const before = structuredClone(f.store.value.models)
    const first = await manager.bootstrap([{ id: 'seed', path: bin.path }, { id: 'missing', path: join(f.dir, 'absent') }])
    assert.equal(first.imported.length, 1); assert.equal(first.skipped.length, 1)
    const second = await manager.bootstrap([{ id: 'seed', path: bin.path }]); assert.equal(second.imported.length, 0)
    assert.deepEqual(f.store.value.models, before); assert.equal(manager.list().length, 1)
  } finally { f.close() }
})

test('concurrent imports cannot duplicate ids and failed revalidation clears stale readiness', async () => {
  const f = fixture()
  try {
    const bin = executable(f.dir), manager = new RuntimeManager({ store: f.store })
    const imported = await Promise.allSettled([manager.import({ id: 'a', path: bin.path }), manager.import({ id: 'a', path: bin.path })])
    assert.equal(imported.filter(result => result.status === 'fulfilled').length, 1); assert.equal(manager.list().length, 1)
    executable(f.dir, { help: 'unrelated program --help\n' })
    const result = await manager.probe('a'); assert.equal(result.runtime.status, 'invalid'); assert.equal(result.runtime.cliValidated, false)
    assert.throws(() => manager.resolve('a'), { code: 'NOT_LLAMA_RUNTIME', status: 409 })
  } finally { f.close() }
})
