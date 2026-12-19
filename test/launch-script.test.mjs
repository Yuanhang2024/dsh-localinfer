import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { ConfigStore } from '../lib/config.js'
import { NinferManager } from '../lib/manager.js'
import { formatLaunchScript, MANAGED_KEY, tokenizeLaunchScript } from '../lib/launch-script.js'

const u32 = value => { const out = Buffer.alloc(4); out.writeUInt32LE(value); return out }
const u64 = value => { const out = Buffer.alloc(8); out.writeBigUInt64LE(BigInt(value)); return out }
const text = value => Buffer.concat([u64(Buffer.byteLength(value)), Buffer.from(value)])

function gguf(path, { architecture, table = false, width = 4 } = {}) {
  const tensor = table ? 'per_layer_token_embd.weight' : 'token_embd.weight'
  const meta = architecture ? [text('general.architecture'), u32(8), text(architecture)] : []
  if (architecture === 'qwen4exp') meta.push(text('qwen4exp.ple.ngram_size'), u32(4), u32(3), text('qwen4exp.embedding_length_per_layer_input'), u32(4), u32(width))
  const head = Buffer.concat([Buffer.from('GGUF'), u32(3), u64(1), u64(meta.length / 3), ...meta, text(tensor), u32(2), u64(width), u64(4), u32(30), u64(0)])
  const out = Buffer.alloc(Math.ceil(head.length / 32) * 32 + width * 8)
  head.copy(out)
  writeFileSync(path, out)
}

function basaltPack(path) {
  const out = Buffer.alloc(2 ** 22 + 1)
  out.write('BASALTMF')
  out.writeUInt32LE(2, 8)
  out.writeUInt32LE(2, 12)
  out.writeBigUInt64LE(BigInt(out.length), 16)
  for (const [index, name] of ['meta', 'gguf'].entries()) {
    const offset = 64 + 128 * index
    out.write(name, offset)
    out.writeBigUInt64LE(BigInt(2 ** 21 * (index + 1)), offset + 64)
    out.writeBigUInt64LE(1n, offset + 72)
  }
  writeFileSync(path, out)
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer().once('error', reject)
    server.listen(0, '127.0.0.1', () => { const {port} = server.address(); server.close(() => resolve(port)) })
  })
}

function mockEngine(path, argvPath, backend, fileAuth) {
  const flags = [backend === 'basalt' ? 'basalt serve MODEL.basalt' : 'llama.cpp', ' --model FILE', ' --host HOST', ' --port PORT', ' --api-key KEY', ' --alias ID', ' --ctx-size N', ' --threads N', ' --batch-size N', ' --n-gpu-layers N', ' --ple FILE', ' --override-tensor PATTERN', ' --load-mode MODE', ' --lazy-mode MODE', ' --ple-io direct|ram', ' --spec N', ' --test-note TEXT']
  if (fileAuth) flags.push(' --api-key-file FILE')
  const help = flags.join('\n')
  writeFileSync(path, `#!${process.execPath}
import { createServer } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log(${JSON.stringify(backend + ' version: test')}); process.exit(0); }
if (args.includes('--help') || args.includes('--list-flags')) { console.log(${JSON.stringify(help)}); process.exit(0); }
const get = name => args[args.indexOf(name) + 1];
const key = args.includes('--api-key-file') ? readFileSync(get('--api-key-file'), 'utf8').trimEnd() : get('--api-key');
if (Object.keys(process.env).some(key => /^LLAMA_(?:API_KEY|ARG_API_KEY_FILE)$/i.test(key))) throw new Error('Inherited engine auth must be removed');
writeFileSync(${JSON.stringify(argvPath)}, JSON.stringify(args));
const server = createServer((req, res) => {
  if (req.headers.authorization !== 'Bearer ' + key) { res.writeHead(401).end(); return; }
  const id = args.includes('-a') ? get('-a') : get('--alias');
  const value = req.url === '/health' ? { service: 'basalt', loaded: true, model: id } : { data: [{ id }] };
  res.end(JSON.stringify(value));
});
server.listen(Number(get('--port')), get('--host'));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`, { mode: 0o700 })
}

async function fixture(t, { backend = 'llamacpp', fileAuth = false, prepareBasaltModel } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'localinfer-launch-'))
  const store = new ConfigStore({ dataDir: join(dir, 'state') })
  store.update(value => { value.models = []; value.settings.startupTimeoutMs = 2500 })
  const manager = new NinferManager({ store, prepareBasaltModel })
  const artifactPath = join(dir, backend === 'basalt' ? 'main.basalt' : 'main GGUF.gguf')
  if (backend === 'basalt') basaltPack(artifactPath)
  else gguf(artifactPath, { architecture: 'qwen4exp' })
  const engramPath = join(dir, 'Engram file.gguf')
  gguf(engramPath, { table: true })
  const argvPath = join(dir, 'argv.json')
  const enginePath = join(dir, "my model's server.mjs")
  mockEngine(enginePath, argvPath, backend, fileAuth)
  const env = backend === 'basalt' ? { BASALT_PYTHON: '/usr/bin/python3' } : fileAuth ? { LLAMA_API_KEY: 'fixture-inherited-key', llama_arg_api_key_file: '/unused/key' } : {}
  const {runtime} = await manager.runtimes.import({id:'runtime',backendId:backend,path:enginePath,env})
  const {id} = manager.createModel({id:'model',engineType:backend,artifactPath,engramPath,engineRuntimeId:runtime.id,port:await freePort(),options:backend==='basalt'?{'ple-io':'ram',spec:0}:{'ctx-size':4096}})
  t.after(async () => {
    await manager.close()
    const target = realpathSync(dir)
    assert(target.startsWith(join(tmpdir(), 'localinfer-launch-')))
    rmSync(target, { recursive: true, force: true })
  })
  return { dir, store, manager, artifactPath, engramPath, enginePath, argvPath, id }
}

const mutate = (script, edit) => formatLaunchScript(edit(tokenizeLaunchScript(script)))

test('launch script round-trips quoted literals as one command', () => {
  const argv = ["/file with a ' and \"", '', 'plain', 'émoji 🍊', 'a\tb', '$(literal) ; & | < > # * ? `', 'C:\\literal']
  assert.deepEqual(tokenizeLaunchScript(formatLaunchScript(argv)), argv)
  const multiline=['/local/bin','--chat-template',"{% set role='user' %}\n\n{{ message }}\n","'\\n' $'\\n'",'\na\nb\n']
  const line=formatLaunchScript(multiline)
  assert(!line.includes('\n'))
  assert.deepEqual(tokenizeLaunchScript(line),multiline)
  assert.throws(()=>tokenizeLaunchScript("/local/bin $'anything'"),{code:'INVALID_LAUNCH_SCRIPT'})
  assert.deepEqual(tokenizeLaunchScript('/local/bin \\\n --note "literal ; & \\$"'), ['/local/bin', '--note', 'literal ; & $'])
  for (const script of ['/local/bin ; other', '/local/bin | other', '/local/bin $(literal)', '/local/bin "$(literal)"', '/local/bin a\n/local/bin b', '/local/bin && other', '/local/bin `literal`', '/local/bin #comment', '/local/bin "unclosed', '/local/bin --arg *.gguf']) {
    assert.throws(() => tokenizeLaunchScript(script), { code: 'INVALID_LAUNCH_SCRIPT' })
  }
})

test('aliases sync visual settings and literal edits reach spawned argv', async t => {
  const f = await fixture(t)
  const preview = f.manager.launchPreview(f.id)
  const marker = 'literal ; && | $(name) `name` > [x] * # with spaces'
  const edit = mutate(preview.script, words => {
    words[words.indexOf('--model')] = '-m'
    words[words.indexOf('--alias')] = '-a'
    words[words.indexOf('-a') + 1] = 'renamed'
    words.splice(words.indexOf('--ctx-size'), 2, '-c=6144')
    return [...words, '--test-note', marker]
  })
  const parsed = f.manager.parseLaunch(f.id, edit)
  assert.equal(parsed.patch.options['ctx-size'], 6144)
  assert.equal(parsed.patch.options.alias, 'renamed')
  assert.equal(parsed.patch.engramPath, f.engramPath)
  assert.deepEqual(parsed.patch.extraArgs, ['--test-note', marker])
  assert.equal(f.manager.launchPreview(f.id, parsed.patch).patch.options['ctx-size'], 6144)
  await f.manager.start(f.id, {script:parsed.script,patch:parsed.patch})
  await f.manager.entry(f.id).startup
  const actual = JSON.parse(readFileSync(f.argvPath, 'utf8'))
  const engineKey = actual[actual.indexOf('--api-key') + 1]
  assert.match(engineKey, /^[a-f0-9]{64}$/)
  assert.notEqual(engineKey, f.store.token)
  const lease = await f.manager.lease(f.id)
  try { assert.equal(lease.apiKey, engineKey) } finally { lease.release() }
  const expected = tokenizeLaunchScript(parsed.script).slice(1).map(word => word === MANAGED_KEY ? engineKey : word)
  assert.deepEqual(actual, expected)
  assert.equal(actual[actual.indexOf('--load-mode') + 1], 'mmap')
  for (const key of [f.store.token, engineKey]) {
    assert(!parsed.script.includes(key))
    assert(!f.manager.entry(f.id).loadedModel.launchScript.includes(key))
  }
  assert.equal(f.manager.model(f.id).options['ctx-size'], 4096)
})

test('llama.cpp file authentication preserves launch presets and cleans up credentials', {
  skip: process.platform === 'win32' ? 'Uses a POSIX test launcher' : false,
}, async t => {
  const f = await fixture(t, { fileAuth: true })
  const preview = f.manager.launchPreview(f.id)
  const preset = f.manager.saveLaunchPreset(f.id, { name: 'private auth', ...preview })
  assert(tokenizeLaunchScript(preset.script).includes(MANAGED_KEY))
  for (const launch of [undefined, f.manager.loadLaunchPreset(f.id, 'private auth')]) {
    await f.manager.start(f.id, launch)
    await f.manager.entry(f.id).startup
    const actual = JSON.parse(readFileSync(f.argvPath, 'utf8'))
    assert(!actual.includes('--api-key'))
    const keyFileFlag = actual.indexOf('--api-key-file')
    assert(keyFileFlag >= 0)
    const keyFile = actual[keyFileFlag + 1]
    const usingProcDescriptor = process.platform === 'linux' && existsSync('/proc/self/fd')
    if (usingProcDescriptor) assert.equal(keyFile, '/proc/self/fd/3')
    else if (existsSync('/dev/fd')) assert.equal(keyFile, '/dev/fd/3')
    else assert(!existsSync(keyFile), 'The named key file survived authenticated readiness.')
    const lease = await f.manager.lease(f.id)
    const pid = f.manager.entry(f.id).child.pid
    try {
      const request = async apiKey => {
        const response = await fetch(lease.baseURL + '/v1/models', { headers: { authorization: 'Bearer ' + apiKey } })
        await response.text()
        return response.status
      }
      assert.equal(await request(lease.apiKey), 200)
      for (const wrong of [f.store.token, 'fixture-inherited-key']) assert.equal(await request(wrong), 401)
      assert(!actual.includes(lease.apiKey))
      assert(!f.manager.tail.some(line => line.includes(lease.apiKey)))
      if (usingProcDescriptor) {
        const fd = `/proc/${pid}/fd/3`
        const info = statSync(fd)
        assert.equal(info.mode & 0o777, 0o600)
        assert.equal(info.nlink, 0)
        assert.match(readlinkSync(fd), / \(deleted\)$/)
      }
    } finally { lease.release() }
    await f.manager.stop(f.id)
    if (usingProcDescriptor) assert(!existsSync(`/proc/${pid}/fd/3`))
  }
})

test('script guards selected executable, transport, model and Engram before launch', async t => {
  const f = await fixture(t)
  const {script} = f.manager.launchPreview(f.id)
  const value = (name, replacement) => mutate(script, words => { words[words.indexOf(name) + 1] = replacement; return words })
  await assert.rejects(f.manager.start(f.id, {script:mutate(script, words => ['/usr/bin/true', ...words.slice(1)])}), {code:'LAUNCH_EXECUTABLE_MISMATCH'})
  await assert.rejects(f.manager.start(f.id, {script:value('--host','0.0.0.0')}), {code:'MANAGED_LAUNCH_ARGUMENT'})
  await assert.rejects(f.manager.start(f.id, {script:value('--port','65532')}), {code:'MANAGED_LAUNCH_ARGUMENT'})
  await assert.rejects(f.manager.start(f.id, {script:value('--api-key','changed')}), {code:'MANAGED_LAUNCH_ARGUMENT'})
  await assert.rejects(f.manager.start(f.id, {script:script+' --config /tmp/override.json'}), {code:'MANAGED_LAUNCH_ARGUMENT'})
  await assert.rejects(f.manager.start(f.id, {script:value('--model','hub/repo')}), {code:'MODEL_NOT_READY'})
  await assert.rejects(f.manager.start(f.id, {script:value('--model',f.engramPath)}), {code:'MODEL_NOT_READY'})
  await assert.rejects(f.manager.start(f.id, {script:value('--ple',f.artifactPath)}), {code:'ENGRAM_NOT_READY'})
  await assert.rejects(f.manager.start(f.id, {patch:{engramPath:''}}), {code:'ENGRAM_REQUIRED'})
  const wrong = join(f.dir,'wrong.gguf')
  gguf(wrong,{table:true,width:8})
  await assert.rejects(f.manager.start(f.id, {script:value('--ple',wrong)}), {code:'ENGRAM_INCOMPATIBLE'})
  assert.equal(f.manager.entry(f.id).child, null)
  assert.throws(() => readFileSync(f.argvPath), {code:'ENOENT'})
})

test('named presets survive reopening config and return the matching visual settings', async t => {
  const f = await fixture(t)
  const patch = {options:{'ctx-size':8192,'load-mode':'mmap','lazy-mode':'off'}}
  const preview = f.manager.launchPreview(f.id, patch)
  const saved = f.manager.saveLaunchPreset(f.id, {name:'  Bigger context ',script:preview.script,patch})
  assert.deepEqual(saved.presets.map(preset => preset.name), ['Bigger context'])
  const reopened = new NinferManager({store:new ConfigStore({dataDir:f.store.dataDir})})
  t.after(() => reopened.close())
  const loaded = reopened.loadLaunchPreset(f.id, 'Bigger context')
  assert.equal(loaded.script, saved.script)
  assert.equal(loaded.patch.options['ctx-size'], 8192)
  assert.equal(loaded.patch.options['lazy-mode'], 'off')
  assert.equal(loaded.patch.engramPath, f.engramPath)
  assert.deepEqual(reopened.parseLaunch(f.id, loaded.script, loaded.patch).patch, loaded.patch)
  assert.equal(reopened.model(f.id).options['ctx-size'], 4096)
  assert.deepEqual(reopened.deleteLaunchPreset(f.id, 'Bigger context').presets, [])
  assert.throws(() => reopened.loadLaunchPreset(f.id, 'Bigger context'), {code:'UNKNOWN_LAUNCH_PRESET'})
  assert.deepEqual(new ConfigStore({dataDir:f.store.dataDir}).value.models[0].launchPresets, [])
})

test('Basalt protects the serving Python interpreter and spawns one staged artifact', async t => {
  let stagedPath, preparations = 0
  const f = await fixture(t, {backend:'basalt',prepareBasaltModel:async ({model,runtime}) => {
    assert(model.engramPath)
    assert.equal(runtime.launchPython, '/usr/bin/python3')
    preparations++
    return {...model,artifactPath:stagedPath}
  }})
  stagedPath = join(f.dir,'staged.basalt')
  basaltPack(stagedPath)
  const preview = f.manager.launchPreview(f.id)
  const words = tokenizeLaunchScript(preview.script)
  assert.deepEqual(words.slice(1,3), ['serve',f.artifactPath])
  assert.equal(words[words.indexOf('--ple-io')+1], 'ram')
  assert.equal(words[words.indexOf('--spec')+1], '0')
  assert.equal(words[words.indexOf('--python')+1], '/usr/bin/python3')
  assert.equal(preview.preparesEngram, true)
  const explicit = mutate(preview.script, args => {args.splice(2,0,'-m');return args})
  assert.throws(() => f.manager.parseLaunch(f.id, mutate(explicit, args => {args[args.indexOf('--python')+1]='/usr/bin/true';return args})), {code:'MANAGED_LAUNCH_ARGUMENT'})
  await f.manager.start(f.id, {script:explicit})
  await f.manager.entry(f.id).startup
  const actual = JSON.parse(readFileSync(f.argvPath,'utf8'))
  assert.deepEqual(actual.slice(0,3), ['serve','--model',stagedPath])
  assert(!actual.includes(f.artifactPath))
  assert.equal(preparations, 1)
  assert.equal(f.manager.entry(f.id).loadedModel.preparedArtifactPath, stagedPath)
  assert.equal(f.manager.model(f.id).artifactPath, f.artifactPath)
})
