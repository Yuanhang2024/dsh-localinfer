import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ClusterManager, sshInvocation, validateNode } from '../lib/cluster.js'
import { handleAgentRequest } from '../lib/cluster-agent.mjs'
import { sshNodeIdentity } from '../lib/remote-bindings.js'

const peer = { kind: 'ssh', id: 'peer', host: 'peer.example', agentPath: '/opt/agent.mjs', remoteRoot: '/srv/state' }
const roots = { modelRoots: ['/srv/models'], runtimeRoots: ['/opt/runtime'] }
const state = () => ({ value: { nodes: [], models: [] }, token: 'gateway-only', update(fn) { fn(this.value) } })
const reply = payload => ({ stdout: JSON.stringify({ ok: true, ...payload }) })

test('SSH family validation rejects conflicts before dispatch and leaves auto resolution to OpenSSH', () => {
  for (const [host, family, expected, flag] of [
    ['peer.example', undefined, 'ipv6', '-6'], ['192.0.2.1', undefined, 'ipv4', '-4'],
    ['[fe80::1234%lan0]', 'ipv6', 'ipv6', '-6'], ['worker', 'ipv4', 'ipv4', '-4'], ['worker', 'auto', 'auto', null],
  ]) {
    const checked = validateNode({ ...peer, host, addressFamily: family })
    assert.equal(checked.addressFamily, expected)
    const { args, input } = sshInvocation(checked, { action: 'probe', addressFamily: 'ignored' })
    assert.deepEqual(args.filter(arg => ['-4', '-6'].includes(arg)), flag ? [flag] : [])
    assert.equal(args.at(-2), host.replace(/^\[|\]$/g, ''))
    assert.equal(JSON.parse(input).addressFamily, expected)
    assert(args.includes('StrictHostKeyChecking=yes') && args.includes('ControlMaster=no'))
  }
  for (const addressFamily of [null, 4, '', 'IPv6', 'dual', false, ['ipv4']]) {
    assert.throws(() => validateNode({ ...peer, addressFamily }), { code: 'INVALID_SSH_ADDRESS_FAMILY' })
  }
  for (const [host, addressFamily] of [['[::1]', 'ipv4'], ['127.0.0.1', 'ipv6']]) {
    assert.throws(() => sshInvocation({ ...peer, host, addressFamily }, { action: 'probe' }), { code: 'INVALID_SSH_ADDRESS_FAMILY' })
  }
  for (const host of ['[foo]', '[::1', '::1]', '0x7f000001', '127.0.01.1', '::ffff:127.0.0.1', '0.0.0.0', '::', 'a..b']) {
    assert.throws(() => validateNode({ ...peer, host }), { code: 'INVALID_SSH_HOST' })
  }
  assert.throws(() => validateNode({ kind: 'endpoint', baseURL: 'https://example.org', addressFamily: 'auto' }), { code: 'INVALID_NODE' })
  assert.throws(() => validateNode({ id: 'local', kind: 'local', addressFamily: 'auto' }), { code: 'LOCAL_NODE_IMMUTABLE' })
})

test('legacy SSH digests survive upgrade while new policies reset roots, keys and scanned bindings', async () => {
  const store = state()
  store.value.nodes.push({ ...peer, port: 22, apiKey: 'old-key', remoteScanRoots: roots })
  const cluster = new ClusterManager({ store, sshRunner: async () => reply({ agentVersion: 2, models: [], runtimes: [] }) })
  const legacyDigest = createHash('sha256').update(JSON.stringify(['ssh', peer.host, 22, '', '', peer.agentPath, '', peer.remoteRoot])).digest('hex')
  const checked = cluster.node(peer.id)
  assert.equal(sshNodeIdentity(checked), legacyDigest)
  assert.equal(cluster.list()[1].addressFamily, 'ipv6')
  cluster.upsert({ id: peer.id, addressFamily: 'ipv6', apiKey: '********' })
  assert.deepEqual(cluster.node(peer.id).remoteScanRoots, roots)
  const { scanId } = await cluster.scanRemote(peer.id)
  const model = { id: 'model', nodeId: peer.id, remoteBinding: { connection: legacyDigest } }
  assert.equal(cluster.routeFor(model).mode, 'ssh-tunnel')
  assert.throws(() => cluster.upsert({ id: peer.id, addressFamily: 'auto', apiKey: '[hidden]' }), { code: 'NODE_KEY_RECONFIRM_REQUIRED' })
  assert.equal(cluster.node(peer.id).apiKey, 'old-key')
  cluster.upsert({ id: peer.id, addressFamily: 'auto', apiKey: null })
  assert.equal(cluster.node(peer.id).remoteScanRoots, undefined)
  assert.equal(cluster.node(peer.id).apiKey, '')
  assert.throws(() => cluster.registerRemote(peer.id, { scanId }), { code: 'REMOTE_SCAN_STALE' })
  assert.throws(() => cluster.routeFor(model), { code: 'REMOTE_BINDING_STALE' })
  assert.equal(new Set(['auto', 'ipv4', 'ipv6'].map(addressFamily => sshNodeIdentity({ ...checked, addressFamily }))).size, 3)
})

test('an edited peer closes an opening tunnel before the agent receives any secret', async () => {
  const gate = Promise.withResolvers()
  let sent = 0, closed = 0
  const cluster = new ClusterManager({ store: state(), sshRunner: () => { sent++ }, tunnelFactory: async () => gate.promise })
  cluster.upsert({ ...peer, addressFamily: 'auto' })
  const model = { id: 'model', nodeId: peer.id, port: 12000, remoteBinding: { connection: sshNodeIdentity(cluster.node(peer.id)), ...roots } }
  const pending = cluster.start(model)
  cluster.upsert({ id: peer.id, addressFamily: 'ipv4' })
  gate.resolve({ async close() { closed++ } })
  await assert.rejects(pending, { code: 'REMOTE_BINDING_STALE' })
  assert.equal(sent, 0)
  assert.equal(closed, 1)
  assert.equal(cluster.tunnels.size, 0)
})

test('an older IPv6-only agent rejects IPv4 startup before launch and its tunnel is released', async () => {
  const done = Promise.withResolvers()
  const cluster = new ClusterManager({ store: state(), sshRunner: async ({ input }) => {
    const request = JSON.parse(input)
    assert.equal(request.action, 'start-tunnel')
    assert.equal(request.model.options.host, '127.0.0.1')
    return reply({ ok: false, error: { code: 'REMOTE_LOOPBACK_REQUIRED' } })
  }, tunnelFactory: async () => ({ closed: done.promise, close: () => done.resolve(true) }) })
  cluster.upsert({ ...peer, addressFamily: 'ipv4' })
  const model = { id: 'model', nodeId: peer.id, port: 12001, remoteBinding: { connection: sshNodeIdentity(cluster.node(peer.id)), ...roots } }
  await assert.rejects(cluster.start(model), { code: 'SSH_AGENT_UPGRADE_REQUIRED' })
  assert.equal(await done.promise, true)
  assert.equal(cluster.tunnels.size, 0)
})

// A tiny native server lets the real Agent validate the ELF, service CLI,
// managed arguments, listener and /proc ownership without any model download.
const serverSource = String.raw`
#include <arpa/inet.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
int main(int argc, char **argv) {
  if (argc == 2 && !strcmp(argv[1], "--version")) { puts("llama.cpp fixture"); return 0; }
  if (argc == 2 && !strcmp(argv[1], "--help")) {
    puts("llama.cpp server\n--model FILE\n--alias ID\n--host ADDRESS\n--port PORT\n--api-key KEY\n--ctx-size N\n--batch-size N\n--n-gpu-layers N\n--parallel N\n--offline");
    return 0;
  }
  const char *host = "";
  int port = 0;
  for (int i=1; i+1<argc; i++) {
    if (!strcmp(argv[i], "--host")) host = argv[i+1];
    if (!strcmp(argv[i], "--port")) port = atoi(argv[i+1]);
  }
  if (strcmp(host,"127.0.0.1") || !port) return 1;
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  struct sockaddr_in addr = { .sin_family = AF_INET, .sin_port = htons(port) };
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  if (bind(fd,(struct sockaddr *)&addr,sizeof addr) || listen(fd,4)) return 2;
  for (;;) { int client = accept(fd,NULL,NULL); if (client >= 0) close(client); }
}`

test('a registered IPv4 peer previews, binds and stops only its managed loopback engine', { skip: process.platform !== 'linux' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'localinfer-v4-peer-'))
  const engine = join(root, 'llama-server'), artifact = join(root, 'model.gguf')
  const store = state()
  const seen = []
  const cluster = new ClusterManager({ store,
    sshRunner: async ({ args, input }) => {
      assert(args.includes('-4') && !args.includes('-6'))
      const request = JSON.parse(input)
      assert.equal(request.addressFamily, 'ipv4')
      if (request.action === 'start-tunnel') seen.push(request)
      return reply(await handleAgentRequest(request))
    },
    tunnelFactory: async (node, port) => {
      assert.equal(node.addressFamily, 'ipv4')
      const done = Promise.withResolvers()
      return { baseURL: `http://127.0.0.1:${port}`, closed: done.promise, close: () => done.resolve() }
    },
  })
  const busy = createServer()
  t.after(async () => {
    if (busy.listening) await new Promise(done => busy.close(done))
    await cluster.close()
    assert.equal(await realpath(root), resolve(root))
    assert(root.startsWith(resolve(tmpdir()) + '/localinfer-v4-peer-'))
    await rm(root, { recursive: true })
  })
  const compile = spawnSync('cc', ['-x', 'c', '-', '-o', engine], { input: serverSource, encoding: 'utf8', timeout: 10000 })
  if (compile.error?.code === 'ENOENT') return t.skip('A C compiler is required for the native engine fixture')
  assert.equal(compile.status, 0, compile.stderr)
  const u32 = n => Buffer.from([n,0,0,0]), u64 = n => Buffer.concat([u32(n),u32(0)])
  const text = word => Buffer.concat([u64(word.length), Buffer.from(word)])
  const header = Buffer.concat([Buffer.from('GGUF'), u32(3), u64(1), u64(1), text('general.architecture'), u32(8), text('llama'),
    text('token_embd.weight'), u32(2), u64(2), u64(2), u32(0), u64(0)])
  const file = Buffer.alloc(Math.ceil(header.length / 32) * 32 + 16)
  header.copy(file)
  await writeFile(artifact, file)

  cluster.upsert({ ...peer, addressFamily: 'ipv4', remoteRoot: root })
  const scan = await cluster.scanRemote(peer.id, { modelRoots: [root], runtimeRoots: [root] })
  cluster.registerRemote(peer.id, { scanId: scan.scanId, modelId: scan.models[0].id, runtimeId: scan.runtimes[0].id })
  const [model] = store.value.models
  busy.listen({ host: '127.0.0.1', port: 0 }); await once(busy, 'listening')
  model.port = busy.address().port
  const { script } = await cluster.previewTunneled(model)
  assert.match(script, /--host 127\.0\.0\.1/)
  await assert.rejects(cluster.previewTunneled(model, { script: script.replace('127.0.0.1', '::1') }), { code: 'MANAGED_LAUNCH_ARGUMENT' })
  await assert.rejects(cluster.start(model), { code: 'REMOTE_PORT_UNAVAILABLE', message: /127\.0\.0\.1:/ })
  assert(busy.listening)
  assert.equal(cluster.tunnels.size, 0)
  await new Promise(done => busy.close(done))
  const launch = await cluster.start(model)
  assert.equal(launch.status, 'starting')
  assert.equal((await cluster.runtime(model)).pid, launch.pid)
  const args = (await readFile(`/proc/${launch.pid}/cmdline`, 'utf8')).split('\0')
  assert.equal(args[args.indexOf('--host') + 1], '127.0.0.1')
  const client = createConnection({ host: '127.0.0.1', port: model.port })
  try { await once(client, 'connect', { signal: AbortSignal.timeout(2000) }) } finally { client.destroy() }
  assert.throws(() => cluster.upsert({ id: peer.id, addressFamily: 'auto' }), { code: 'NODE_IN_USE' })
  const request = seen.at(-1)
  const other = { ...request, addressFamily: 'ipv6', model: { ...request.model, options: { ...request.model.options, host: '::1' } } }
  await assert.rejects(handleAgentRequest(other), { code: 'REMOTE_BINDING_CONFLICT' })
  await assert.rejects(handleAgentRequest({ ...request, addressFamily: 'ipv6' }), { code: 'REMOTE_LOOPBACK_REQUIRED' })
  assert.equal((await cluster.stop(model)).status, 'stopped')
  assert.equal((await cluster.runtime(model)).status, 'stopped')
  assert.equal(cluster.tunnels.size, 0)
})
