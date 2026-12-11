import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createServer as netServer } from 'node:net'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { ConfigStore, validateModel } from '../../lib/config.js'
import { NinferManager } from '../../lib/manager.js'
import { InferenceGateway } from '../../lib/gateway.js'
import { BACKENDS, OPENAI_ENDPOINT_BACKEND, managedArgument, normalizeBaseUrl } from '../../lib/backends.js'
import { EngineSetupManager } from '../../lib/engine-setup.js'
import { inspectHfDirectory, inspectRadianceArtifact, scanLibrary } from '../../lib/library.js'

const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b }
const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b }
const str = s => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)])
function gguf(path, context = 8192) {
  const head = Buffer.concat([Buffer.from('GGUF'), u32(3), u64(1), u64(2), str('general.architecture'), u32(8), str('llama'), str('llama.context_length'), u32(4), u32(context), str('token_embd.weight'), u32(2), u64(4), u64(4), u32(0), u64(0)])
  const out = Buffer.alloc(Math.ceil(head.length / 32) * 32 + 64); head.copy(out); writeFileSync(path, out)
}
function native(path) {
  const json = Buffer.from(JSON.stringify({ components: { text: { config: { model_type: 'llama', max_position_embeddings: 8192 } } }, files: [{ payload_bytes: 1 }], objects: [{ id: 'weight', offset: 0, bytes: 1, kind: 'tensor', format: 'bf16', shape: [1] }], bindings: {}, uses: [], metadata: { name: 'fixture' } }))
  const out = Buffer.alloc(Math.ceil((32 + json.length) / 4096) * 4096 + 1); Buffer.from([78, 73, 78, 70, 69, 82, 0, 3]).copy(out); out.writeBigUInt64LE(BigInt(json.length), 8); json.copy(out, 32); writeFileSync(path, out)
}
function safetensors(path, name = 'weight') {
  const json = Buffer.from(JSON.stringify({ [name]: { dtype: 'F32', shape: [1], data_offsets: [0, 4] } }))
  writeFileSync(path, Buffer.concat([u64(json.length), json, Buffer.alloc(4)]))
}
function hf(path, { sharded = false } = {}) {
  mkdirSync(path, { recursive: true }); writeFileSync(join(path, 'config.json'), JSON.stringify({ model_type: 'llama', architectures: ['LlamaForCausalLM'], max_position_embeddings: 4096 })); writeFileSync(join(path, 'tokenizer.json'), '{}')
  if (sharded) { safetensors(join(path, 'model-00001-of-00002.safetensors'), 'a'); safetensors(join(path, 'model-00002-of-00002.safetensors'), 'b'); writeFileSync(join(path, 'model.safetensors.index.json'), JSON.stringify({ weight_map: { a: 'model-00001-of-00002.safetensors', b: 'model-00002-of-00002.safetensors' } })) }
  else safetensors(join(path, 'model.safetensors'))
}
async function port() { return new Promise((done, fail) => { const server = netServer(); server.on('error', fail); server.listen(0, '127.0.0.1', () => { const p = server.address().port; server.close(() => done(p)) }) }) }
async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'localinfer-backends-')), store = new ConfigStore({ dataDir: join(dir, 'state') })
  store.update(value => { value.models = []; value.runtimes = []; value.settings.startupTimeoutMs = 3000; value.settings.modelRoots = []; value.settings.routerPort = 0 + 20000 })
  const manager = new NinferManager({ store }); manager.hardwareInfo = async () => ({ architecture: process.arch, unifiedMemory: false })
  t.after(async () => { await manager.close(); const target = realpathSync(dir); assert(target.startsWith(resolve(tmpdir()) + '/localinfer-backends-')); rmSync(target, { recursive: true, force: true }) })
  return { dir, store, manager }
}
function executable(path, backend) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `#!${process.execPath}
import {createServer} from 'node:http';
const args=process.argv.slice(2), opts={};for(let i=0;i<args.length;i++)if(args[i].startsWith('--'))opts[args[i].slice(2)]=args[i+1]&&!args[i+1].startsWith('--')?args[++i]:true;
if(opts.version){console.log(${JSON.stringify(backend + ' fixture test-only 1.0')});process.exit(0)}
if(opts.help){console.log(${JSON.stringify((backend === 'llamacpp' || backend === 'avalon' ? 'llama.cpp ' : '') + backend + ' server\n--model FILE\n--model-id ID\n--alias ID\n--served-model-name ID\n--host HOST\n--port N\n--api-key KEY\n--threads N\n--ctx-size N\n--batch-size N\n--n-gpu-layers N\n--jinja\n--spec-type none,ngram-simple,draft-mtp\n--tp N\n--max-model-len N\n--max-num-seqs N\n--num-speculative-tokens N')});process.exit(0)}
const id=opts['model-id']||opts.alias||opts['served-model-name'];const server=createServer(async(req,res)=>{res.setHeader('content-type','application/json');if(req.headers.authorization!=='Bearer '+opts['api-key']){res.writeHead(401);res.end('{}');return}if(req.url==='/v1/models'){res.end(JSON.stringify({data:[{id}]}));return}let text='';for await(const c of req)text+=c;const body=JSON.parse(text);res.end(JSON.stringify({choices:[{message:{content:JSON.stringify({backend:${JSON.stringify(backend)},id:body.model,offline:process.env.HF_HUB_OFFLINE,library:process.env.LD_LIBRARY_PATH})}}],usage:{prompt_tokens:1,completion_tokens:1}}))});server.listen(Number(opts.port),opts.host);process.on('SIGTERM',()=>server.close(()=>process.exit(0)));
`, { mode: 0o755 }); chmodSync(path, 0o755)
}
function pythonPackage(root, backend) {
  const base = join(root, backend), module = backend === 'sglang' ? join(base, 'launch_server.py') : join(base, 'entrypoints/openai/api_server.py')
  mkdirSync(dirname(module), { recursive: true }); for (const folder of [base, dirname(module), ...(backend === 'vllm' ? [join(base, 'entrypoints')] : [])]) writeFileSync(join(folder, '__init__.py'), '')
  const dist = join(root, backend + '-1.2.3.dist-info'); mkdirSync(dist); writeFileSync(join(dist, 'METADATA'), `Metadata-Version: 2.1\nName: ${backend}\nVersion: 1.2.3\n`)
  writeFileSync(module, `import argparse,json,os,signal\nfrom http.server import HTTPServer,BaseHTTPRequestHandler\np=argparse.ArgumentParser(description=${JSON.stringify(backend + ' fixture server test-only')})\nfor key in ['host','port','model','model-path','served-model-name','api-key','dtype','tp-size','tensor-parallel-size','mem-fraction-static','max-running-requests','gpu-memory-utilization','max-num-seqs']:p.add_argument('--'+key)\na=p.parse_args()\nclass Handler(BaseHTTPRequestHandler):\n def log_message(self,*args):pass\n def do_GET(self):\n  self.send_response(200 if self.headers.get('Authorization')=='Bearer '+a.api_key else 401);self.end_headers();self.wfile.write(json.dumps({'data':[{'id':a.served_model_name}]}).encode())\n def do_POST(self):\n  b=json.loads(self.rfile.read(int(self.headers['Content-Length'])));self.send_response(200);self.end_headers();self.wfile.write(json.dumps({'choices':[{'message':{'content':json.dumps({'backend':${JSON.stringify(backend)},'id':b['model'],'offline':os.environ.get('HF_HUB_OFFLINE')})}}],'usage':{'prompt_tokens':1,'completion_tokens':1}}).encode())\ns=HTTPServer((a.host,int(a.port)),Handler)\nsignal.signal(signal.SIGTERM,lambda *_:os._exit(0))\ns.serve_forever()\n`)
}

test('managed and endpoint-only descriptors advertise their launch capabilities', async t => {
  const f = await fixture(t)
  assert.deepEqual(BACKENDS.map(row => row.id), ['ninfer', 'llamacpp', 'radiance', 'avalon', 'sglang', 'tensorfold', 'vllm', 'basalt', OPENAI_ENDPOINT_BACKEND])
  for (const backend of BACKENDS) {
    if (!backend.endpointOnly) assert(backend.officialSource)
    assert.notEqual(backend.launchKind, 'unverified')
    assert.equal(backend.healthPath, '/v1/models')
  }
  const statuses = Object.fromEntries(f.manager.backendStatus().map(row => [row.id, row]))
  assert.equal(statuses.vllm.installed, false)
  assert.equal(statuses.vllm.availability, 'unavailable')
  assert.equal(statuses.tensorfold.management, 'local-and-deployment')
  const generic = statuses[OPENAI_ENDPOINT_BACKEND]
  assert.equal(generic.name, 'OpenAI 兼容端点')
  assert.equal(generic.launchKind, 'endpoint')
  assert.equal(generic.endpointOnly, true)
  assert.equal(generic.management, 'endpoint')
  assert.equal(generic.endpointSupported, true)
  assert.equal(generic.available, true)
  assert.equal(generic.availability, 'endpoint-only')
  assert.equal(generic.installed, false)
  assert.equal(generic.unavailableReason, null)
  for (const key of ['formats', 'executableNames', 'parameters', 'runtimeIds', 'supportedHardware']) assert.deepEqual(generic[key], [])
  assert.deepEqual(generic.defaults, {})
  assert.equal(normalizeBaseUrl('http://[::1]:8000/prefix/v1/'), 'http://[::1]:8000/prefix')
  for (const url of ['file:///tmp/model', 'https://key:secret@localhost:1', 'http://localhost:1?secret=x']) assert.throws(() => normalizeBaseUrl(url), { code: 'INVALID_ENDPOINT' })
})

for (const backendId of ['ninfer', 'llamacpp', 'radiance', 'avalon', 'sglang', 'vllm']) test(`${backendId}: actual isolated process lifecycle, served identity, immutable snapshot and own-process stop`, async t => {
  const f = await fixture(t), backend = BACKENDS.find(row => row.id === backendId), modelPath = join(f.dir, backend.formats.includes('hf-directory') && backendId !== 'radiance' ? 'snapshot' : backendId === 'ninfer' ? 'model.ninfer' : 'model.gguf')
  let path, env = {}, libDirs = []
  if (backendId === 'ninfer') native(modelPath); else if (backend.launchKind === 'python') hf(modelPath); else gguf(modelPath)
  if (backend.launchKind === 'python') { path = '/usr/bin/python3'; assert(existsSync(path)); pythonPackage(f.dir, backendId); env.PYTHONPATH = f.dir }
  else { path = join(f.dir, backendId + '.mjs'); executable(path, backendId) }
  if (backendId === 'radiance') { const home = join(f.dir, 'radiance_home'); mkdirSync(join(home, 'kernels'), { recursive: true }); mkdirSync(join(home, 'architectures')); env.RADIANCE_HOME = home }
  const libraries = join(f.dir, 'custom-libs'); mkdirSync(libraries); libDirs.push(libraries); env.LD_LIBRARY_PATH = '/model/custom/lib'
  const runtime = (await f.manager.runtimes.import({ id: backendId, backendId, path, env, libDirs })).runtime
  assert.equal(runtime.status, 'ready'); assert.equal(runtime.backendId, backendId)
  if (backend.module) { assert.equal(runtime.module, backend.module); assert.match(runtime.version, /1\.2\.3/) }
  const model = f.manager.createModel({ id: 'm-' + backendId, engineType: backendId, modelPath, engineRuntimeId: runtime.id, options: {}, port: await port() }).model
  const command = f.manager.command(f.manager.model(model.id)); assert.equal(command.args.filter(arg => arg === '--port').length, 1); assert.equal(command.args.filter(arg => arg === '--api-key').length, 1); assert(command.env.LD_LIBRARY_PATH.includes(libraries)); assert.equal(command.env.HF_HUB_OFFLINE, '1')
  if (backend.module) assert.deepEqual(command.args.slice(0, 2), ['-m', backend.module])
  const launch = f.manager.launchPreview(model.id)
  assert.equal(f.manager.parseLaunch(model.id, launch.script, launch.patch).script, launch.script)
  await f.manager.ensureRunning(model.id)
  const state = f.manager.entry(model.id), originalPid = state.child.pid
  assert.equal((await f.manager.status()).models[0].engineType, backendId)
  assert.equal(f.manager.loadedCatalog()[0].availableToAgents, true); assert(Object.isFrozen(state.loadedModel)); assert(Object.isFrozen(state.loadedModel.options)); assert.equal(state.loadedModel.processIdentity.pid, originalPid)
  const reply = JSON.parse((await f.manager.test(model.id, 'identity', 4)).text); assert.equal(reply.backend, backendId); assert.equal(reply.id, model.id); assert.equal(reply.offline, '1')
  f.manager.configure(model.id, { name: 'Changed draft', options: {} }); assert.notEqual(state.loadedModel.name, 'Changed draft'); assert.equal(f.manager.loadedCatalog()[0].name, model.name)
  let catalogs = 0; f.manager.on('catalog', () => catalogs++)
  await f.manager.stop(model.id); assert.equal(state.status, 'stopped'); assert.equal(f.manager.loadedCatalog().length, 0); assert(catalogs > 0)
})

test('GGUF CPU start caps context and uses the selected runtime’s supported flags', async t => {
  const { dir, manager } = await fixture(t)
  const weights = join(dir, 'limited.gguf')
  const enginePath = join(dir, 'llama-server.mjs')
  gguf(weights, 2048)
  executable(enginePath, 'llamacpp')
  const source = readFileSync(enginePath, 'utf8').replace('--n-gpu-layers N', '--gpu-layers N')
  writeFileSync(enginePath, source)
  const { runtime } = await manager.runtimes.import({ id: 'llama-cpu', path: enginePath })
  assert(runtime.flags.includes('gpu-layers'))
  const importModel = { engineType: 'llamacpp', modelPath: weights }
  const backendStatus = () => manager.backendStatus().find(row => row.id === 'llamacpp')
  assert.equal(backendStatus().defaultRuntimeId, runtime.id)
  const cpu = manager.createModel({ ...importModel, id: 'fresh-cpu', launchProfile: 'cpu', options: { threads: 2 } }).model
  assert.equal(cpu.engineRuntimeId, runtime.id)
  assert.deepEqual(cpu.options, { 'ctx-size': 2048, 'n-gpu-layers': 0, threads: 2 })
  const command = manager.command(manager.model(cpu.id))
  assert.equal(command.args[command.args.indexOf('--gpu-layers') + 1], '0')
  assert(!command.args.includes('--flash-attn'))
  const status = (await manager.status()).models.find(model => model.id === cpu.id)
  assert.deepEqual(status.runtimeCompatibility.unsupportedOptions, [])
  await manager.ensureRunning(cpu.id)
  assert.equal(JSON.parse((await manager.test(cpu.id, 'CPU defaults', 4)).text).backend, 'llamacpp')
  await manager.stop(cpu.id)

  const implicit = manager.createModel({ ...importModel, id: 'implicit' }).model
  assert.deepEqual(implicit.options, { 'ctx-size': 2048, 'n-gpu-layers': 0 })
  const engine = manager.createModel({ ...importModel, id: 'native-default', launchProfile: 'engine-default', options: { threads: 3 } }).model
  assert.deepEqual(engine.options, { threads: 3 })
  const explicit = manager.createModel({ ...importModel, id: 'explicit', options: { 'gpu-layers': 1 } }).model
  assert.deepEqual(explicit.options, { 'gpu-layers': 1 })
  const aliasOverride = manager.createModel({ ...importModel, id: 'explicit-alias', launchProfile: 'cpu', options: { 'gpu-layers': 1 } }).model
  assert.deepEqual(aliasOverride.options, { 'ctx-size': 2048, 'gpu-layers': 1 })
  assert.throws(() => manager.createModel({ ...importModel, launchProfile: 'unknown' }), /启动配置/)

  const alternativePath = join(dir, 'alternative.mjs')
  executable(alternativePath, 'llamacpp')
  const { runtime: alternative } = await manager.runtimes.import({ id: 'alternative', path: alternativePath })
  assert.equal(backendStatus().runtimeSelectionRequired, true)
  assert.equal((await manager.inspectBinding({ path: weights })).recommendedRuntimeId, null)
  assert.throws(() => manager.createModel({ ...importModel, id: 'ambiguous' }), { code: 'RUNTIME_SELECTION_REQUIRED', status: 409 })
  const explicitRuntime = manager.createModel({ ...importModel, id: 'chosen', engineRuntimeId: alternative.id }).model
  assert.equal(explicitRuntime.engineRuntimeId, alternative.id)
  assert.equal(manager.model(cpu.id).engineRuntimeId, runtime.id)

  await manager.updateSettings({ llamaEnginePath: enginePath })
  assert.equal(backendStatus().runtimeSelectionRequired, false)
  assert.equal(backendStatus().defaultRuntimeId, null)
  const configured = manager.createModel({ ...importModel, id: 'configured' }).model
  assert.equal(configured.engineRuntimeId, '')
  assert.equal(manager.resolvedRuntimeFor(manager.model(configured.id)).path, enginePath)
})

test('scanned GGUFs use the same CPU start options and a rescan preserves saved tuning', async t => {
  const { dir, manager } = await fixture(t)
  const weights = join(dir, 'scanned.gguf')
  gguf(weights)
  const scan = await manager.scan({ roots: [weights] })
  assert.equal(scan.added.length, 1)
  const id = scan.added[0]
  assert.equal(manager.model(id).engineType, 'llamacpp')
  assert.deepEqual(manager.model(id).options, { 'ctx-size': 4096, parallel: 1, 'n-gpu-layers': 0 })
  manager.configure(id, { options: { 'ctx-size': 8192, 'n-gpu-layers': 12 } })
  assert.deepEqual((await manager.scan({ roots: [weights] })).added, [])
  assert.deepEqual(manager.model(id).options, { 'ctx-size': 8192, 'n-gpu-layers': 12 })
})

test('local HF snapshots group sidecars and strictly validate index completeness before registration', async t => {
  const f = await fixture(t), path = join(f.dir, 'downloaded'); hf(path, { sharded: true }); writeFileSync(join(path, 'README.md'), 'downloaded fixture')
  const info = inspectHfDirectory(path); assert.equal(info.available, true); assert.equal(info.weights.length, 2)
  const report = await scanLibrary({ roots: [path] }); assert.equal(report.entries.length, 1); assert.equal(report.entries[0].format, 'hf-directory'); assert.equal(report.entries[0].path, path); assert.equal(report.entries[0].files.length, 6); assert(report.entries[0].compatibleBackends.includes('vllm'))
  assert.equal(f.manager.createModel({ engineType: 'vllm', modelPath: path, options: {} }).model.artifactPath, path)
  writeFileSync(join(path, 'model.safetensors.index.json'), JSON.stringify({ weight_map: { a: 'missing.safetensors' } })); assert.equal(inspectHfDirectory(path).available, false)
  assert.throws(() => f.manager.createModel({ engineType: 'sglang', modelPath: path }), { code: 'MODEL_NOT_READY' })
  writeFileSync(join(path, 'model.safetensors.index.json'), JSON.stringify({ weight_map: { a: '../escape.safetensors' } })); assert.match(inspectHfDirectory(path).error, /inside the model directory/)
  assert.throws(() => f.manager.createModel({ engineType: 'vllm', modelPath: 'org/download-me' }), { code: 'MODEL_NOT_READY' })
})

test('actual IPv6 endpoint model verification never owns or stops the external service and routes its real model id', async t => {
  const f = await fixture(t); let live = true, requested = null, auth = null
  const server = createServer(async (req, res) => { auth = req.headers.authorization; res.setHeader('content-type', 'application/json'); if (!live) { res.writeHead(503); res.end('{}'); return } if (req.url === '/v1/models') { res.end(JSON.stringify({ data: [{ id: 'org/actual-model' }] })); return } let body = ''; for await (const c of req) body += c; requested = JSON.parse(body); res.end(JSON.stringify({ choices: [{ message: { content: 'external' } }], usage: { completion_tokens: 1 } })) })
  await new Promise(done => server.listen({ host: '::1', port: 0, ipv6Only: true }, done)); t.after(() => new Promise(done => server.close(done)))
  const baseUrl = `http://[::1]:${server.address().port}/v1`
  await assert.rejects(f.manager.importEndpoint({ engineType: 'vllm', baseUrl, apiKey: 'external-secret', remoteModelId: 'invented' }), { code: 'ENDPOINT_MODEL_MISMATCH' })
  const imported = await f.manager.importEndpoint({ id: 'endpoint', engineType: 'vllm', baseUrl, apiKey: 'external-secret', remoteModelId: 'org/actual-model' }); assert.equal(imported.model.apiKey, undefined)
  await f.manager.start(imported.id); assert.equal(f.manager.entry(imported.id).child, null); assert.equal(f.manager.loadedCatalog()[0].external, true)
  assert.equal((await f.manager.test(imported.id, 'test', 4)).text, 'external'); assert.equal(requested.model, 'org/actual-model'); assert.equal(auth, 'Bearer external-secret')
  const status = await f.manager.status(); assert.equal(status.models[0].processOwned, false); assert.equal(status.models[0].availableToAgents, true); assert(!JSON.stringify(status).includes('external-secret'))
  const lease = await f.manager.lease(imported.id); await assert.rejects(f.manager.stop(imported.id), { code: 'MODEL_BUSY' }); lease.release()
  await f.manager.stop(imported.id); assert.equal((await fetch(baseUrl + '/models')).status, 200); assert.equal(f.manager.loadedCatalog().length, 0)
  await f.manager.start(imported.id); live = false; await f.manager.refreshEndpoints({ force: true }); assert.equal(f.manager.entry(imported.id).status, 'error'); assert.equal(f.manager.loadedCatalog().length, 0)
})

test('a delayed health failure for an old endpoint connection cannot invalidate a reconnect', async t => {
  const { manager } = await fixture(t)
  const baseUrl = 'http://[::1]:18901'
  const remoteModelId = 'fixture-reconnect-model'
  const oldProbe = Promise.withResolvers()
  const newProbe = Promise.withResolvers()
  const catalog = () => Response.json({ data: [{ id: remoteModelId }] })
  let delayOldCheck = false
  let newKeyChecks = 0
  manager.fetch = async (url, { headers } = {}) => {
    assert.equal(url, baseUrl + '/v1/models')
    if (headers?.authorization === 'Bearer old-fixture-key' && delayOldCheck) return oldProbe.promise
    if (headers?.authorization === 'Bearer new-fixture-key' && ++newKeyChecks === 2) return newProbe.promise
    return catalog()
  }
  const { id } = await manager.importEndpoint({ id: 'reconnect', baseUrl, remoteModelId, apiKey: 'old-fixture-key' })
  await manager.start(id)
  delayOldCheck = true
  const stale = manager.refreshEndpoints({ force: true })
  const replacementChecks = []
  try {
    await manager.stop(id)
    manager.configure(id, { apiKey: 'new-fixture-key' })
    assert.equal(manager.artifact(manager.model(id)).available, false)
    assert.equal((await manager.status()).models[0].endpointVerification, null)
    await manager.start(id)
    replacementChecks.push(manager.refreshEndpoints({ force: true }))
    oldProbe.resolve(new Response(null, { status: 503 }))
    await stale
    assert.equal(manager.entry(id).status, 'running')
    assert.equal(manager.entry(id).lastError, null)
    assert.equal(manager.loadedCatalog().some(row => row.id === id), true)
    replacementChecks.push(manager.refreshEndpoints({ force: true }))
    assert.equal(newKeyChecks, 2)
  } finally {
    oldProbe.resolve(new Response(null, { status: 503 }))
    newProbe.resolve(catalog())
    await Promise.all([stale, ...replacementChecks])
  }
  assert.equal(manager.entry(id).status, 'running')
  assert.equal(manager.artifact(manager.model(id)).available, true)
})

test('untyped OpenAI services import with a generic endpoint profile and use the exact upstream model ID', async t => {
  const { dir, manager } = await fixture(t)
  const remoteModelId = 'fixture/model-from-an-external-service'
  const requests = []
  const server = createServer(async (request, response) => {
    requests.push({ path: request.url, authorization: request.headers.authorization })
    response.setHeader('content-type', 'application/json')
    if (request.url === '/proxy/v1/models') return response.end(JSON.stringify({ data: [{ id: remoteModelId }] }))
    if (request.url === '/proxy/v1/chat/completions') {
      let payload = ''
      for await (const chunk of request) payload += chunk
      const body = JSON.parse(payload)
      if (Object.hasOwn(body, 'reasoning_effort') || Object.hasOwn(body, 'chat_template_kwargs')) {
        return response.writeHead(400).end(JSON.stringify({ error: { message: 'Unexpected backend-specific parameter' } }))
      }
      return response.end(JSON.stringify({ choices: [{ message: { content: body.model } }] }))
    }
    response.writeHead(404).end('{}')
  })
  await new Promise(done => server.listen({ host: '::1', port: 0, ipv6Only: true }, done))
  t.after(() => new Promise(done => server.close(done)))
  const baseURL = `http://[::1]:${server.address().port}/proxy`
  manager.prepareRuntime = async () => assert.fail('Connecting an endpoint attempted to prepare a native runtime')
  const discovered = await manager.discoverEndpoint({ baseURL: baseURL + '/v1/' })
  assert.equal(discovered.backendId, OPENAI_ENDPOINT_BACKEND)
  assert.equal(discovered.baseUrl, baseURL)
  assert.deepEqual(discovered.modelIds, [remoteModelId])

  const { id, model } = await manager.importEndpoint({ id: 'generic-service', baseURL, apiKey: 'fixture-generic-key' })
  assert.equal(model.engineType, OPENAI_ENDPOINT_BACKEND)
  assert.equal(model.connectMode, 'endpoint')
  assert.equal(model.remoteModelId, remoteModelId)
  for (const key of ['artifactPath', 'sourcePath', 'modelPath', 'enginePath', 'engineRuntimeId']) assert.equal(model[key], '')
  assert.deepEqual(model.options, {})
  assert.equal(model.launchScript, null)
  assert.equal(model.hasApiKey, true)
  assert.equal(model.apiKey, undefined)
  assert.deepEqual(manager.runtimes.list(), [])
  await assert.rejects(manager.importEndpoint({ baseURL, backendId: 'unknown-engine' }), { code: 'UNKNOWN_BACKEND' })
  assert.throws(() => manager.createModel({ engineType: OPENAI_ENDPOINT_BACKEND }), /仅连接已有服务/)

  assert.equal((await manager.start(id)).processOwned, false)
  assert.equal(manager.entry(id).child, null)
  const status = await manager.status()
  assert.equal(status.models[0].resolvedRuntime.status, 'external')
  assert.equal(status.models[0].backendName, 'OpenAI 兼容端点')
  assert.equal(status.models[0].availableToAgents, true)
  assert.deepEqual(status.schemas[OPENAI_ENDPOINT_BACKEND], [])
  assert.equal(status.provider.id, 'localinfer')
  assert.equal(status.provider.modelCount, 1)
  assert.equal(manager.loadedCatalog()[0].external, true)
  assert.equal((await manager.test(id, 'echo the served model ID', 4)).text, remoteModelId)
  assert.deepEqual(requests.at(-1), { path: '/proxy/v1/chat/completions', authorization: 'Bearer fixture-generic-key' })
  assert.equal((await manager.stop(id)).status, 'stopped')
  assert.equal(manager.entry(id).child, null)
  assert.equal(manager.loadedCatalog().length, 0)
  assert.equal((await fetch(baseURL + '/v1/models')).status, 200)

  for (const explicit of [{ engineType: 'ninfer' }, { backendId: 'tensorfold' }]) {
    const key = explicit.engineType ?? explicit.backendId
    assert.equal((await manager.discoverEndpoint({ baseURL, ...explicit })).backendId, key)
    assert.equal((await manager.importEndpoint({ id: `explicit-${key}`, baseURL, ...explicit })).model.engineType, key)
  }
  const reloaded = new ConfigStore({ dataDir: join(dir, 'state') })
  assert.deepEqual(reloaded.value.models.map(row => row.engineType), [OPENAI_ENDPOINT_BACKEND, 'ninfer', 'tensorfold'])
})

test('Engine Setup omits generic endpoints and returns connection guidance for direct setup requests', async t => {
  const { dir, manager } = await fixture(t)
  let hardwareProbes = 0
  const setup = new EngineSetupManager({
    root: join(dir, 'engine-setup'), runtimeManager: manager.runtimes, env: { PATH: dir }, packageCatalog: [],
    hardware: () => {
      hardwareProbes++
      return { os: { platform: process.platform }, cpu: { architecture: process.arch }, gpus: [] }
    },
  })
  try {
    for (const [method, source] of [['install', 'official'], ['compile', 'mirror']]) {
      const plan = await setup.plan({ backendId: OPENAI_ENDPOINT_BACKEND, method, source })
      assert.equal(plan.status, 'blocked')
      assert.equal(plan.canStart, false)
      assert.equal(plan.packageRoot, null)
      assert.deepEqual(plan.steps, [])
      assert.equal(plan.blockers.length, 1)
      assert.match(plan.blockers[0], /Connect an existing OpenAI-compatible service/)
      assert.throws(() => setup.start(plan.id), { code: 'ENGINE_SETUP_BLOCKED' })
    }
    assert.equal(hardwareProbes, 0)
    const catalog = await setup.catalog()
    assert(!catalog.backends.some(row => row.id === OPENAI_ENDPOINT_BACKEND))
    assert(catalog.backends.some(row => row.id === 'tensorfold'))
  } finally {
    await setup.close()
  }
})

test('endpoint edits keep credentials scoped to the verified origin and running connection', async t => {
  const {manager,store} = await fixture(t)
  async function endpoint() {
    const requests = []
    const server = createServer((request, response) => {
      requests.push({url:request.url, authorization:request.headers.authorization})
      response.setHeader('content-type','application/json')
      if (request.url.endsWith('/v1/models')) response.end(JSON.stringify({data:[{id:'fixture-model'}]}))
      else response.end(JSON.stringify({choices:[{message:{content:'ok'}}]}))
    })
    await new Promise(resolve => server.listen({host:'::1', port:0, ipv6Only:true},resolve))
    t.after(() => new Promise(resolve => server.close(resolve)))
    return {baseUrl:`http://[::1]:${server.address().port}`, requests}
  }
  const [old, next] = await Promise.all([endpoint(),endpoint()])
  const {id} = await manager.importEndpoint({engineType:'vllm',baseUrl:old.baseUrl,apiKey:'fixture-old-key'})
  manager.configure(id,{baseUrl:old.baseUrl+'/prefix/v1',apiKey:'[hidden]'})
  await manager.start(id)
  assert.equal(old.requests.at(-1).authorization,'Bearer fixture-old-key')

  const revision = store.value.revision
  for (const apiKey of [undefined,'[hidden]','********']) {
    assert.throws(() => manager.configure(id,{baseUrl:next.baseUrl,apiKey}), {code:'ENDPOINT_KEY_RECONFIRM_REQUIRED'})
  }
  assert.equal(store.value.revision,revision)
  assert.deepEqual(next.requests,[])

  manager.configure(id,{baseUrl:next.baseUrl,apiKey:'fixture-new-key'})
  assert.equal((await manager.test(id,'verify current connection',4)).text,'ok')
  assert.equal(old.requests.at(-1).authorization,'Bearer fixture-old-key')
  assert.deepEqual(next.requests,[])
  await manager.stop(id)
  await manager.start(id)
  assert.equal(next.requests.at(-1).authorization,'Bearer fixture-new-key')

  manager.configure(id,{baseUrl:old.baseUrl,apiKey:null})
  await manager.stop(id)
  await manager.start(id)
  assert.equal(old.requests.at(-1).authorization,undefined)
  assert.equal(manager.model(id).apiKey,'')
})

test('managed identity/download overrides are rejected before subprocesses, while explicit speculation off survives', async t => {
  const f = await fixture(t), path = join(f.dir, 'model.gguf'); gguf(path)
  const model = f.manager.createModel({ engineType: 'llamacpp', modelPath: path, options: { 'spec-type': 'none' } }).model
  for (const key of ['model', 'model-path', 'model-url', 'hf-repo', 'model-revision', 'mmproj-url', 'docker-repo', 'speculative-config', 'served-model-name']) { assert(managedArgument('--' + key)); assert.throws(() => f.manager.configure(model.id, { options: { [key]: 'remote/repo' } })) }
  for (const arg of ['--host=0.0.0.0', '--port', '--api-key=other', '--model-path=/tmp/x', '-hf', '--served-model-name=other']) assert.throws(() => f.manager.configure(model.id, { extraArgs: [arg] }), { code: 'MANAGED_RUNTIME_ARGUMENT' })
  assert.equal(f.manager.model(model.id).options['spec-type'], 'none'); assert.equal(f.manager.entry(model.id).child, null)
  const bin = join(f.dir, 'llama.mjs'); executable(bin, 'llamacpp'); await f.manager.runtimes.import({ id: 'llama', path: bin }); assert.throws(() => f.manager.createModel({ engineType: 'vllm', modelPath: path, engineRuntimeId: 'llama' }))
})

test('Radiance RAD1/version2 header verifies the downloaded file length and bounded section references', async t => {
  const f = await fixture(t), path = join(f.dir, 'local.rad'), out = Buffer.alloc(1024), strings = Buffer.from('\0qwen35\0Fixture RAD\0')
  out.writeUInt32LE(0x31444152, 0); out.writeUInt32LE(2, 4)
  const field = (offset, n) => out.writeBigUInt64LE(BigInt(n), offset)
  field(8, out.length); field(16, 1); field(24, 8); field(56, 248); field(64, strings.length); strings.copy(out, 248)
  field(88, 300); field(96, 1); field(104, 400); field(112, 1); field(120, 420); field(128, 1); field(168, 512); field(176, 512); field(400, 512); field(408, 4)
  writeFileSync(path, out); assert.equal(inspectRadianceArtifact(path).available, true); assert.equal(inspectRadianceArtifact(path).name, 'Fixture RAD')
  const report = await scanLibrary({ roots: [path] }); assert.equal(report.entries[0].engineType, 'radiance'); assert.equal(report.entries[0].available, true)
  writeFileSync(path, out.subarray(0, 900)); assert.equal(inspectRadianceArtifact(path).available, false); assert.match(inspectRadianceArtifact(path).error, /file size/)
})

test('GGUF conversion config sidecars are not advertised as broken safetensors models', async t => {
  const f = await fixture(t), path = join(f.dir, 'gguf-with-config'); mkdirSync(path)
  gguf(join(path, 'model.gguf')); writeFileSync(join(path, 'config.json'), JSON.stringify({ model_type: 'llama', architectures: ['LlamaForCausalLM'] }))
  const report = await scanLibrary({ roots: [path] })
  assert.equal(report.entries.filter(entry => entry.format === 'gguf' && entry.kind === 'main').length, 1)
  assert.equal(report.entries.filter(entry => entry.format === 'hf-directory').length, 0)
  assert.equal(report.errors.length, 0)
})

test('hardware identity and unified memory survive a transient GPU probe failure without inventing CUDA on CPU hosts', async t => {
  const f = await fixture(t)
  const stable = { sampledAt: '2026-11-03T00:00:00Z', cpu: { architecture: 'arm64', model: 'ARM' }, family: { name: 'NVIDIA GB10 / DGX Spark', memoryKind: 'unified' }, memory: { kind: 'unified', physicalTotalBytes: 128 * 1024 ** 3 }, gpus: [{ name: 'NVIDIA GB10', vendor: 'nvidia', driverVersion: 'test-driver', memoryUsedBytes: 123 }], cuda: { toolkitVersion: '13.0', driverApiVersion: '13.1' }, errors: [] }
  let calls = 0
  const manager = new NinferManager({ store: f.store, hardwareProbe: async () => { calls++; return calls === 1 ? structuredClone(stable) : { ...structuredClone(stable), gpus: [], memory: { kind: 'unknown' }, family: { name: 'CPU host' }, cuda: {}, errors: [{ probe: 'nvidia-smi', error: 'timeout' }] } } })
  t.after(() => manager.close())
  const first = await manager.hardwareInfo(); assert.equal(first.unifiedMemory, true); assert.equal(first.cuda, '13.0')
  await manager.hardwareInfo(); assert.equal(calls, 1)
  manager.hardwareAt = 0; manager.hardwareProfileAt = 0
  const failed = await manager.hardwareInfo(); assert.equal(failed.name, 'NVIDIA GB10'); assert.equal(failed.unifiedMemory, true); assert.equal(failed.memoryKind, 'unified'); assert.equal(failed.identityCached, true); assert.equal(failed.gpus[0].memoryUsedBytes, null)
  assert(failed.systemAvailableBytes > 0)
  const cpu = new NinferManager({ store: f.store, hardwareProbe: async () => ({ cpu: { architecture: 'x64', model: 'CPU fixture' }, family: { name: 'x64 CPU host' }, memory: { kind: 'unknown' }, gpus: [], cuda: {}, errors: [] }) }); t.after(() => cpu.close())
  const plain = await cpu.hardwareInfo(); assert.equal(plain.cuda, null); assert.equal(plain.name, 'x64 CPU host'); assert.equal(plain.unifiedMemory, null); assert(!plain.name.includes('NVIDIA'))
})

test('unowned subprocess objects cannot be stopped and manager shutdown preserves independent work', async t => {
  const f = await fixture(t), independent = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' })
  t.after(async () => { if(independent.exitCode === null && independent.signalCode === null) await new Promise(done => { independent.once('exit', done); independent.kill('SIGTERM') }) })
  await f.manager.stopChild(independent)
  assert.doesNotThrow(() => process.kill(independent.pid, 0))
  await f.manager.close()
  assert.doesNotThrow(() => process.kill(independent.pid, 0))
})
