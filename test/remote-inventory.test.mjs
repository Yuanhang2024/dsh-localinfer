import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { handleAgentRequest } from '../lib/cluster-agent.mjs'
import { formatLaunchScript, MANAGED_KEY } from '../lib/launch-script.js'

const u32 = number => { const value = Buffer.alloc(4); value.writeUInt32LE(number); return value }
const u64 = number => { const value = Buffer.alloc(8); value.writeBigUInt64LE(BigInt(number)); return value }
const text = value => Buffer.concat([u64(Buffer.byteLength(value)), Buffer.from(value)])

async function gguf(path, {architecture = 'llama', tensor = 'token_embd.weight', ple = false, name, split, context} = {}) {
  const metadata = [text('general.architecture'), u32(8), text(architecture)]
  if (context) metadata.push(text(architecture + '.context_length'), u32(4), u32(context))
  if (ple) metadata.push(text('qwen4exp.ple.ngram_size'), u32(4), u32(3), text('qwen4exp.embedding_length_per_layer_input'), u32(4), u32(2))
  if (name) metadata.push(text('general.name'), u32(8), text(name))
  if (split) metadata.push(text('split.count'), u32(4), u32(split.count), text('split.no'), u32(4), u32(split.index))
  const header = Buffer.concat([Buffer.from('GGUF'), u32(3), u64(1), u64(metadata.length / 3), ...metadata,
    text(tensor), u32(2), u64(2), u64(2), u32(0), u64(0)])
  const file = Buffer.alloc(Math.ceil(header.length / 32) * 32 + 16)
  header.copy(file)
  await writeFile(path, file)
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'localinfer-peer-'))
  const models = join(root, 'models'), runtimes = join(root, 'runtimes')
  await mkdir(models)
  await mkdir(runtimes)
  t.after(async () => {
    const target = await realpath(root)
    assert.equal(target, resolve(root))
    assert(target.startsWith(resolve(tmpdir()) + '/localinfer-peer-'))
    await rm(target, {recursive:true})
  })
  return {root, models, runtimes}
}

async function occupy() {
  const server = createServer()
  await new Promise((done, fail) => {
    server.once('error', fail)
    server.listen({host:'::1', ipv6Only:true, port:0}, done)
  })
  return {port:server.address().port, close:() => new Promise(done => server.close(done))}
}

const engineFixture = `
#include <arpa/inet.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>

static const char *option(int argc, char **argv, const char *name) {
  for (int i = 1; i + 1 < argc; ++i) if (strcmp(argv[i], name) == 0) return argv[i + 1];
  return NULL;
}

int main(int argc, char **argv) {
  if (argc == 2 && strcmp(argv[1], "--version") == 0) {
    puts(FIXTURE_TENSORFOLD ? "tensorfold 1.3.1" : "llama.cpp fixture");
    return 0;
  }
  if (FIXTURE_TENSORFOLD && argc == 3 && strcmp(argv[1], "serve") == 0 && strcmp(argv[2], "--help") == 0) {
    puts("usage: tensorfold serve [--host HOST] [--port PORT] [--name NAME] [--api-key KEY] [--backend BACKEND] [--context N] [--no-update-check] [--drafter MODEL] [--kv-cache TYPE] [--snapshot-dir DIR] [--max-snapshots N] model");
    return 0;
  }
  if (argc == 2 && strcmp(argv[1], "--help") == 0) {
    puts("llama.cpp server\\n--model FILE\\n--alias ID\\n--host ADDRESS\\n--port PORT\\n--api-key KEY\\n--ctx-size N\\n--parallel N\\n--batch-size N\\n--n-gpu-layers N\\n--offline\\n--spec-type draft-dflash2\\n--spec-draft-model FILE\\n--gpu-layers-draft N\\n--ple FILE\\n--override-tensor RULE");
    if (FIXTURE_KEY_FILE) puts("--api-key-file FILE");
    return 0;
  }
  int marker = open("fixture-server-start", O_CREAT | O_WRONLY, 0600);
  if (marker >= 0) close(marker);
  const char *host = option(argc, argv, "--host");
  const char *port = option(argc, argv, "--port");
  const char *key = option(argc, argv, "--api-key");
  const char *key_path = option(argc, argv, "--api-key-file");
  if (!host || strcmp(host, "::1") || !port || !getenv("HF_HUB_OFFLINE")) return 2;
  if (FIXTURE_KEY_FILE) {
    struct stat info;
    int flags = fcntl(3, F_GETFL);
    if (key || !key_path || strcmp(key_path, "/proc/self/fd/3") || flags < 0 || (flags & O_ACCMODE) != O_RDONLY) return 4;
    if (fstat(3, &info) || !S_ISREG(info.st_mode) || (info.st_mode & 0777) != 0600 || info.st_nlink != 0) return 5;
    FILE *input = fopen(key_path, "r");
    if (!input) return 6;
    char file_key[258];
    const char *line = fgets(file_key, sizeof file_key, input);
    int eof = fgetc(input);
    fclose(input);
    if (!line || eof != EOF || strlen(file_key) < 25 || !strchr(file_key, '\\n')) return 7;
  } else if (!key || key_path) {
    return 8;
  }
  int socket_fd = socket(AF_INET6, SOCK_STREAM, 0);
  int only = 1;
  setsockopt(socket_fd, IPPROTO_IPV6, IPV6_V6ONLY, &only, sizeof only);
  struct sockaddr_in6 address = {0};
  address.sin6_family = AF_INET6;
  address.sin6_addr = in6addr_loopback;
  address.sin6_port = htons((unsigned short)atoi(port));
  if (bind(socket_fd, (struct sockaddr *)&address, sizeof address) || listen(socket_fd, 4)) return 3;
  if (FIXTURE_KEY_FILE) puts("fixture loaded protected descriptor");
  else printf("fixture loaded %s\\n", key);
  fflush(stdout);
  for (;;) pause();
}
`

async function fakeEngine(t, f, { keyFile = false, tensorfold = false } = {}) {
  const source = join(f.root,'fixture.c')
  const binary = join(f.runtimes, tensorfold ? 'tensorfold' : 'llama-server')
  await writeFile(source, engineFixture)
  const result = spawnSync('cc', [
    `-DFIXTURE_KEY_FILE=${Number(keyFile)}`, `-DFIXTURE_TENSORFOLD=${Number(tensorfold)}`, source, '-o', binary,
  ], { encoding: 'utf8' })
  if (result.error?.code === 'ENOENT') { t.skip('A C compiler is required for the ELF fixture'); return null }
  assert.equal(result.status,0,result.stderr)
  return binary
}

function startRequest(f, enginePath, artifactPath, port, extra = {}) {
  return {action:'start-tunnel', remoteRoot:f.root, modelRoots:[f.models], runtimeRoots:[f.runtimes],
    enginePath,apiKey:'local-only-credential-fixture-0123456789',model:{id:'peer-llama',engineType:'llamacpp',artifactPath,port,options:{'ctx-size':8192},...extra}}
}

async function fixtureStatus(request) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const status = await handleAgentRequest({ action: 'status', remoteRoot: request.remoteRoot, modelId: request.model.id })
    if (status.logs.some(line => line.includes('fixture loaded'))) return status
    await delay(20)
  }
  assert.fail('Engine fixture did not finish loading')
}

test('inventory reads scoped metadata and classifies executable candidates without probing them', async t => {
  const f = await fixture(t)
  const main = join(f.models,'Qwen main.gguf')
  await gguf(main,{architecture:'qwen4exp',ple:true})
  await gguf(join(f.models,'Engram.gguf'),{tensor:'per_layer_token_embd.weight'})
  await gguf(join(f.root,'outside.gguf'))
  await symlink(join(f.root,'outside.gguf'),join(f.models,'escaped.gguf'))
  await copyFile('/bin/true',join(f.runtimes,'llama-server'))
  const marker = join(f.root,'probe-marker')
  await writeFile(join(f.runtimes,'ninfer-serve'),`#!/bin/sh\ntouch '${marker}'\n`,{mode:0o700})
  const report = await handleAgentRequest({action:'inventory',modelRoots:[f.models,join(f.root,'unmounted')],runtimeRoots:[f.runtimes]})
  assert.equal(report.agentVersion,2)
  assert.equal(report.models.length,1)
  assert.equal(report.models[0].path,main)
  assert.equal(report.models[0].requiresEngram,true)
  assert(report.models[0].compatibleBackends.includes('llamacpp'))
  assert.equal(report.models[0].available,true)
  assert(report.issues.some(issue => issue.code === 'REMOTE_PATH_OUTSIDE_ROOTS'))
  assert(report.issues.some(issue => issue.code === 'REMOTE_PATH_MISSING'))
  assert.equal(report.runtimes.find(row => row.backendId === 'llamacpp').available,true)
  assert.equal(report.runtimes.find(row => row.backendId === 'ninfer').available,false)
  assert(!(await readdir(f.root)).includes('probe-marker'))
  assert(!(await readdir(f.root)).includes('.dsh-cluster'))
  await assert.rejects(handleAgentRequest({action:'inventory',modelRoots:['relative']}),{code:'INVALID_AGENT_REQUEST'})
})

test('remote GGUF inventory matches the startup shard layout and reports a removed shard', async t => {
  const f = await fixture(t)
  const first = join(f.models, 'Standard-00001-of-00002.gguf')
  const second = join(f.models, 'Standard-00002-of-00002.gguf')
  const odd = join(f.models, 'piece-left.gguf')
  const mixed = join(f.models, 'Mixed-1-of-2.gguf')
  for (const [a, b, name] of [
    [first, second, 'Standard model'],
    [odd, join(f.models, 'piece-right.gguf'), 'Unnumbered model'],
    [mixed, join(f.models, 'Mixed-00002-of-00002.gguf'), 'Mixed filename model'],
  ]) {
    await gguf(a, { name, split: { count: 2, index: 0 } })
    await gguf(b, { name, split: { count: 2, index: 1 } })
  }
  const engine = join(f.runtimes, 'llama-server')
  await copyFile('/bin/true', engine)
  const report = await handleAgentRequest({ action: 'inventory', modelRoots: [f.models], runtimeRoots: [f.runtimes] })
  const row = path => report.models.find(item => item.path === path)
  assert.equal(row(first)?.available, true)
  assert.equal(row(odd)?.available, false)
  assert.match(row(odd).reason, /标准编号/)
  assert.equal(row(mixed)?.available, false)
  assert.match(row(mixed).reason, /Mixed-2-of-2\.gguf/)

  assert.equal(await realpath(second), second)
  await unlink(second)
  const { port, close } = await occupy()
  await close()
  await assert.rejects(handleAgentRequest(startRequest(f, engine, first, port)), {
    code: 'REMOTE_PATH_MISSING', message: /第 2 片（共 2 片）.*Standard-00002-of-00002\.gguf/,
  })
})

test('inventory bounds model count and the JSON response', async t => {
  const f = await fixture(t)
  for (let index = 0; index < 130; index++) await gguf(join(f.models,`model-${index}.gguf`))
  const report = await handleAgentRequest({action:'inventory',modelRoots:[f.models],runtimeRoots:[]})
  assert.equal(report.truncated,true)
  assert.equal(report.models.length,128)
  assert(Buffer.byteLength(JSON.stringify(report)) < 512 * 1024)
})

test('managed preflight rejects unsafe options, an escaping path, and an occupied IPv6 port', async t => {
  const f = await fixture(t)
  const busy = await occupy()
  t.after(busy.close)
  const engine = join(f.runtimes,'llama-server'), artifact = join(f.models,'model.gguf')
  await copyFile('/bin/true',engine)
  await gguf(artifact)
  const request = startRequest(f,engine,artifact,busy.port)
  await assert.rejects(handleAgentRequest({...request,apiKey:''}),{code:'REMOTE_KEY_REQUIRED'})
  for (const key of ['modelRoots', 'runtimeRoots']) {
    for (const roots of [undefined, []]) {
      await assert.rejects(handleAgentRequest({ ...request, [key]: roots }), { code: 'INVALID_REMOTE_ROOTS' })
    }
  }
  await assert.rejects(handleAgentRequest({...request,model:{...request.model,options:{host:'::'}}}),{code:'REMOTE_LOOPBACK_REQUIRED'})
  await assert.rejects(handleAgentRequest({...request,model:{...request.model,options:{model:'other.gguf'}}}),{code:'REMOTE_OPTION_UNSUPPORTED'})
  await assert.rejects(handleAgentRequest({...request,model:{...request.model,options:{'api-key-file':'/tmp/external-key'}}}),{code:'REMOTE_OPTION_UNSUPPORTED'})
  await assert.rejects(handleAgentRequest({...request,model:{...request.model,extraArgs:['--port','19001']}}),{code:'REMOTE_OPTION_UNSUPPORTED'})
  await assert.rejects(handleAgentRequest({...request,model:{...request.model,engineType:'basalt'}}),{code:'REMOTE_BACKEND_UNSUPPORTED'})
  const outside = join(f.root,'other.gguf'), escaped = join(f.models,'escape.gguf')
  await gguf(outside)
  await symlink(outside,escaped)
  await assert.rejects(handleAgentRequest({...request,model:{...request.model,artifactPath:escaped}}),{code:'REMOTE_PATH_OUTSIDE_ROOTS'})
  await assert.rejects(handleAgentRequest(request),{code:'REMOTE_PORT_UNAVAILABLE'})
})

test('tunnel preview compiles numeric tuning edits and keeps the bound service arguments', async t => {
  const f = await fixture(t)
  const engine = await fakeEngine(t, f, { keyFile: true })
  if (!engine) return
  const artifact = join(f.models, 'Qwen main.gguf')
  const draft = join(f.models, 'Qwen draft.gguf')
  const engram = join(f.models, 'Engram table.gguf')
  await gguf(artifact, { architecture: 'qwen4exp', ple: true })
  await gguf(draft)
  await gguf(engram, { tensor: 'per_layer_token_embd.weight' })
  const busy = await occupy()
  t.after(busy.close)

  const options = { 'ctx-size': 8192, 'spec-draft-ngl': 7, 'spec-type': 'draft-dflash2' }
  const { apiKey, ...launch } = startRequest(f, engine, artifact, busy.port, { options, draftPath: draft, engramPath: engram })
  const request = { ...launch, action: 'preview-tunnel' }
  const preview = await handleAgentRequest(request)
  assert.deepEqual(preview, {
    ok: true, agentVersion: 2, file: engine, options,
    args: ['--model', artifact, '--alias', launch.model.id, '--host', '::1', '--port', String(busy.port),
      '--api-key', MANAGED_KEY, '--offline', '--spec-draft-model', draft, '--ple', engram,
      '--override-tensor', 'per_layer_token_embd=CPU', '--ctx-size', '8192', '--gpu-layers-draft', '7', '--spec-type', 'draft-dflash2'],
  })

  const edit = update => {
    const words = [preview.file, ...preview.args]
    update(words)
    return { ...request, script: formatLaunchScript(words) }
  }
  const replace = (flag, value) => edit(words => { words[words.indexOf(flag) + 1] = value })
  const edited = await handleAgentRequest(edit(words => { words.splice(words.indexOf('--ctx-size'), 2, '-c=4096') }))
  const args = [...preview.args]
  args[args.indexOf('--ctx-size') + 1] = '4096'
  assert.deepEqual(edited, { ...preview, args, options: { ...options, 'ctx-size': 4096 } })
  assert.equal((await handleAgentRequest({ action: 'probe' })).launchPreview, true)
  await assert.rejects(handleAgentRequest({ ...request, apiKey }), { code: 'INVALID_AGENT_REQUEST' })
  await assert.rejects(handleAgentRequest(edit(words => { words[0] = '/bin/true' })), { code: 'LAUNCH_EXECUTABLE_MISMATCH' })
  for (const [flag, value] of [
    ['--host', '::'], ['--port', busy.port === 1024 ? '1025' : '1024'], ['--alias', 'other'], ['--api-key', apiKey],
    ['--model', join(f.root, 'outside.gguf')], ['--spec-draft-model', artifact], ['--ple', artifact],
  ]) {
    await assert.rejects(handleAgentRequest(replace(flag, value)), error =>
      error.code === 'MANAGED_LAUNCH_ARGUMENT' && !error.message.includes(apiKey))
  }
  await assert.rejects(handleAgentRequest(edit(words => { words[words.indexOf('--offline')] = '--offline=false' })),
    { code: 'MANAGED_LAUNCH_ARGUMENT' })
  await assert.rejects(handleAgentRequest(edit(words => { words.splice(words.indexOf('--override-tensor'), 2) })),
    { code: 'INVALID_LAUNCH_SCRIPT' })
  for (const flag of ['--threads', '--unknown-tuning']) {
    await assert.rejects(handleAgentRequest(edit(words => { words.push(flag, '4') })), { code: 'REMOTE_OPTION_UNSUPPORTED' })
  }
  const outsideAlias = join(f.root, 'outside.gguf')
  await symlink(artifact, outsideAlias)
  await assert.rejects(handleAgentRequest({ ...request, model: { ...request.model, artifactPath: outsideAlias } }),
    { code: 'REMOTE_PATH_OUTSIDE_ROOTS' })
  assert(!(await readdir(f.runtimes)).includes('fixture-server-start'))
  assert(!(await readdir(f.root)).includes('.dsh-cluster'))
})

test('TensorFold preview keeps the selected drafter and update checks disabled', async t => {
  const f = await fixture(t)
  const engine = await fakeEngine(t, f, { tensorfold: true })
  if (!engine) return
  const artifact = join(f.models, 'MLX main'), draft = join(f.models, 'MLX draft')
  const config = { model_type: 'llama', quantization: { mode: 'affine', bits: 4, group_size: 64 } }
  const header = Buffer.from(JSON.stringify({ weight: { dtype: 'F32', shape: [1], data_offsets: [0, 4] } }))
  for (const path of [artifact, draft]) {
    await mkdir(path)
    await writeFile(join(path, 'config.json'), JSON.stringify(config))
    await writeFile(join(path, 'model.safetensors'), Buffer.concat([u64(header.length), header, Buffer.alloc(4)]))
  }
  const request = {
    action: 'preview-tunnel', enginePath: engine, modelRoots: [f.models], runtimeRoots: [f.runtimes],
    model: { id: 'peer-tensorfold', engineType: 'tensorfold', sourcePath: artifact, draftPath: draft, port: 19001, options: { context: 8192 } },
  }
  const preview = await handleAgentRequest(request)
  assert.deepEqual(preview.args, ['serve', artifact, '--name', request.model.id, '--host', '::1', '--port', '19001',
    '--api-key', MANAGED_KEY, '--no-update-check', '--drafter', draft, '--context', '8192'])
  const roundTrip = await handleAgentRequest({ ...request, script: formatLaunchScript([preview.file, ...preview.args]) })
  assert.deepEqual(roundTrip, preview)
  for (const args of [preview.args.filter(word => word !== '--no-update-check'), preview.args.map(word => word === draft ? 'none' : word)]) {
    const script = formatLaunchScript([preview.file, ...args])
    await assert.rejects(handleAgentRequest({ ...request, script }), { code: 'MANAGED_LAUNCH_ARGUMENT' })
  }
  assert(!(await readdir(f.runtimes)).includes('fixture-server-start'))
})

test('managed startup revalidates the registered context after a remote GGUF is replaced', async t => {
  const f = await fixture(t)
  const engine = await fakeEngine(t, f)
  if (!engine) return
  const artifact = join(f.models, 'context-fixture.gguf')
  await gguf(artifact, { context: 8192 })
  const inventory = await handleAgentRequest({ action: 'inventory', modelRoots: [f.models], runtimeRoots: [f.runtimes] })
  const scanned = inventory.models.find(row => row.path === artifact)
  assert.equal(scanned.contextWindow, 8192)
  await gguf(artifact, { context: 2048 })
  const { port, close } = await occupy()
  await close()
  const request = startRequest(f, engine, artifact, port, { contextWindow: scanned.contextWindow })
  await assert.rejects(handleAgentRequest(request), { code: 'REMOTE_CONTEXT_EXCEEDS_MODEL', message: /2048.*--ctx-size.*8192/ })
  const statusRequest = { action: 'status', remoteRoot: f.root, modelId: request.model.id }
  assert.equal((await handleAgentRequest(statusRequest)).status, 'stopped')
  for (const options of [{ 'ctx-size': 2048 }, { 'ctx-size': 8192, parallel: 4 }]) {
    try {
      const started = await handleAgentRequest({ ...request, model: { ...request.model, options } })
      const args = (await readFile(`/proc/${started.pid}/cmdline`, 'utf8')).split('\0')
      assert.equal(args[args.indexOf('--ctx-size') + 1], String(options['ctx-size']))
      if (options.parallel) assert.equal(args[args.indexOf('--parallel') + 1], String(options.parallel))
    } finally {
      await handleAgentRequest({ ...statusRequest, action: 'stop' })
    }
  }
})

test('managed start validates the ELF and argv, reuses only its own binding, and redacts credentials', async t => {
  const f = await fixture(t)
  const engine = await fakeEngine(t,f)
  if (!engine) return
  const artifact = join(f.models,'Qwen main.gguf'), engram = join(f.models,'Engram table.gguf'), draft = join(f.models,'Qwen draft.gguf')
  await gguf(artifact,{architecture:'qwen4exp',ple:true})
  await gguf(engram,{tensor:'per_layer_token_embd.weight'})
  await gguf(draft)
  const {port,close} = await occupy()
  await close()
  const request = startRequest(f,engine,artifact,port,{engramPath:engram,draftPath:draft,options:{'ctx-size':8192,'spec-type':'draft-dflash2'}})
  await assert.rejects(handleAgentRequest({...request,model:{...request.model,engramPath:''}}),{code:'ENGRAM_REQUIRED'})
  await assert.rejects(handleAgentRequest({...request,model:{...request.model,draftPath:''}}),{code:'DRAFT_NOT_READY'})
  // Stop before the directory cleanup hook runs, even when an assertion fails.
  try {
    const started = await handleAgentRequest(request)
    assert.equal(started.agentVersion,2)
    assert.equal(await realpath(`/proc/${started.pid}/exe`),engine)
    const command = (await readFile(`/proc/${started.pid}/cmdline`,'utf8')).split('\0')
    const value = key => command[command.indexOf(key) + 1]
    assert.equal(value('--host'),'::1')
    assert.equal(value('--port'),String(port))
    assert.equal(value('--alias'),request.model.id)
    assert.equal(value('--api-key'),request.apiKey)
    assert(!command.includes('--api-key-file'))
    assert.equal(value('--ple'),engram)
    assert.equal(value('--override-tensor'),'per_layer_token_embd=CPU')
    assert.equal(value('--spec-draft-model'),draft)
    const env = (await readFile(`/proc/${started.pid}/environ`,'utf8')).split('\0')
    assert(env.includes('HF_HUB_OFFLINE=1'))
    assert.equal((await handleAgentRequest(request)).pid,started.pid)
    await assert.rejects(handleAgentRequest({...request,apiKey:'replacement-credential-0123456789'}),{code:'REMOTE_BINDING_CONFLICT'})
    const status = await fixtureStatus(request)
    assert.equal(status.status,'running')
    assert(status.logs.some(line => line.includes('fixture loaded [hidden]')))
    assert(!JSON.stringify(status).includes(request.apiKey))
    const processStatus = await handleAgentRequest({ action: 'status', remoteRoot: f.root, modelId: request.model.id, includeLogs: false })
    assert.equal(processStatus.pid, started.pid)
    assert.equal(processStatus.status, 'running')
    assert.equal(processStatus.logs, undefined)
  } finally {
    assert.equal((await handleAgentRequest({action:'stop',remoteRoot:f.root,modelId:request.model.id})).status,'stopped')
  }
})

test('Avalon reads its key from a private descriptor with no credential in argv or state', async t => {
  const f = await fixture(t)
  const engine = await fakeEngine(t, f, { keyFile: true })
  if (!engine) return
  const artifact = join(f.models, 'model.gguf')
  await gguf(artifact)
  const { port, close } = await occupy()
  await close()
  const request = startRequest(f, engine, artifact, port, { engineType: 'avalon' })
  const identity = { remoteRoot: f.root, modelId: request.model.id }
  try {
    const started = await handleAgentRequest(request)
    const status = await fixtureStatus(request)
    assert.equal(status.status, 'running')
    assert(status.logs.includes('fixture loaded protected descriptor'))
    assert.equal(await realpath(`/proc/${started.pid}/exe`), engine)

    const command = (await readFile(`/proc/${started.pid}/cmdline`, 'utf8')).split('\0')
    assert(!command.includes('--api-key'))
    assert(!command.some(arg => arg.includes(request.apiKey)))
    assert.deepEqual(command.slice(command.indexOf('--api-key-file'), command.indexOf('--api-key-file') + 2), ['--api-key-file', '/proc/self/fd/3'])
    const keyFd = `/proc/${started.pid}/fd/3`
    const info = await stat(keyFd)
    assert.equal(info.mode & 0o777, 0o600)
    assert.equal(info.nlink, 0)
    assert((await readFile(keyFd, 'utf8')) === request.apiKey + '\n')

    const stateDir = join(f.root, '.dsh-cluster')
    const records = await readdir(stateDir)
    assert.deepEqual(records.map(name => name.slice(name.lastIndexOf('.'))).sort(), ['.json', '.log'])
    for (const name of records) assert(!(await readFile(join(stateDir, name), 'utf8')).includes(request.apiKey))
    assert.equal((await handleAgentRequest(request)).pid, started.pid)
    await assert.rejects(handleAgentRequest({ ...request, apiKey: 'replacement-credential-0123456789' }), { code: 'REMOTE_BINDING_CONFLICT' })
  } finally {
    assert.equal((await handleAgentRequest({ action: 'stop', ...identity })).status, 'stopped')
  }
  assert.equal((await handleAgentRequest({ action: 'status', ...identity })).status, 'stopped')
})
