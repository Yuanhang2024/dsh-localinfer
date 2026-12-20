import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createServer as createTCPServer } from 'node:net'
import { once } from 'node:events'
import { mkdtemp, writeFile, readFile, chmod, readdir, unlink, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { ClusterManager, ClusterError, normalizeBaseURL, endpointURL, validateNode, validateNodes, validateRPCEndpoint, sshInvocation, collectLocalHardware, isSparkUnifiedMemory, sanitizeHardware, shellQuote } from '../lib/cluster.js'
import { handleAgentRequest } from '../lib/cluster-agent.mjs'
import { InferenceGateway, makePublishedInferenceHandler } from '../lib/gateway.js'
import { ConfigStore } from '../lib/config.js'
import { NinferManager } from '../lib/manager.js'
import { sshNodeIdentity } from '../lib/remote-bindings.js'

const exec = promisify(execFile)
const agentPath = fileURLToPath(new URL('../lib/cluster-agent.mjs', import.meta.url))
function store(nodes = [], models = []) {
  return { value: { nodes, models }, update(fn) { const next = structuredClone(this.value); fn(next); validateNodes(next.nodes); this.value = next; return structuredClone(next) } }
}
async function mock(t, handler) {
  const server = createServer(handler)
  server.listen({ host: '::1', port: 0, ipv6Only: true })
  await once(server, 'listening')
  t.after(async () => { server.closeAllConnections(); await new Promise(done => server.close(done)) })
  return `http://[::1]:${server.address().port}`
}
const json = (response, value, status = 200) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)) }

// This removes only the exact private directory returned by mkdtemp, after resolving and checking it.
async function clearPrivateDirectory(directory) {
  const base = resolve(directory)
  assert.ok(base.startsWith(resolve(tmpdir()) + '/ninfer-cluster-test-'))
  async function visit(path) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const target = resolve(path, entry.name)
      assert.ok(target.startsWith(base + '/'))
      if (entry.isDirectory()) { await visit(target); await rmdir(target) } else await unlink(target)
    }
  }
  await visit(base); await rmdir(base)
}

test('URL validation normalizes /v1 once and rejects unsafe addresses and arbitrary request paths', () => {
  assert.equal(normalizeBaseURL('https://spark.example/prefix/v1/'), 'https://spark.example/prefix')
  assert.equal(endpointURL('http://[::1]:8000/v1', '/v1/chat/completions'), 'http://[::1]:8000/v1/chat/completions')
  for (const value of ['file:///etc/passwd', 'ftp://example.test', 'https://a:b@example.test', 'https://example.test?q=token', 'https://example.test/#x', 'http://host/a/../b', 'http://host/%2e%2e/b', 'http://host/a%2Fb', 'http://host/\\evil', ' http://host']) assert.throws(() => normalizeBaseURL(value), ClusterError)
  assert.throws(() => endpointURL('http://[::1]', '//evil.example/models'), /不支持/)
  assert.throws(() => endpointURL('http://[::1]', '/v1/models?url=evil'), /不支持/)
  assert.equal(validateRPCEndpoint('[::1]:50052'), '[::1]:50052')
  assert.equal(validateRPCEndpoint('[fe80::1234%enp1s0]:50052'), '[fe80::1234%enp1s0]:50052')
  for (const value of ['::1:50052', '[::::]:50052', '[::1%]:50052', 'example.test:0', 'example.test:65536', 'example.test:5/xx', 'x@host:7']) assert.throws(() => validateRPCEndpoint(value))
})

test('registry retains keys on masked edit, redacts status, protects local and prevents dangling placement', () => {
  const state = store(), cluster = new ClusterManager({ store: state })
  assert.equal(cluster.list()[0].id, 'local')
  cluster.upsert({ id: 'demo-peer-b', name: '示例节点', baseURL: 'http://[::1]:8000/v1', apiKey: 'super-secret' })
  cluster.upsert({ id: 'demo-peer-b', name: 'Demo peer', apiKey: '********' })
  assert.equal(state.value.nodes.find(node => node.id === 'demo-peer-b').apiKey, 'super-secret')
  assert.equal(cluster.list()[1].hasApiKey, true)
  assert.ok(!JSON.stringify(cluster.list()).includes('super-secret'))
  assert.ok(!Object.hasOwn(cluster.list()[1], 'apiKey'))
  cluster.upsert({ id: 'demo-peer-b', apiKey: '' })
  assert.equal(state.value.nodes[1].apiKey, 'super-secret')
  cluster.upsert({ id: 'demo-peer-b', apiKey: null })
  assert.equal(state.value.nodes[1].apiKey, '')
  assert.throws(() => cluster.upsert({ id: 'local', kind: 'endpoint', baseURL: 'http://[::1]' }))
  assert.throws(() => cluster.remove('local'))
  assert.throws(() => cluster.upsert({ id: 'bad', baseURL: 'http://[::1]', hardwareURL: 'https://other.test/hardware' }), /同源/)
  state.value.models.push({ id: 'model-a', nodeId: 'demo-peer-b' })
  assert.throws(() => cluster.remove('demo-peer-b'), /先移动/)
  state.value.models = [{ id: 'rpc-plan', nodeId: 'local', rpcNodeIds: ['demo-peer-b'] }]
  assert.throws(() => cluster.remove('demo-peer-b'), error => error.code === 'NODE_IN_USE' && /RPC/.test(error.message))
  assert.ok(cluster.list().some(node => node.id === 'demo-peer-b'))
  state.value.models = []
  assert.equal(cluster.remove('demo-peer-b').ok, true)
  assert.equal(cluster.list().length, 1)
})

test('masked node keys follow the normalized HTTP origin and rejected saves leave state intact', () => {
  const state = store()
  const cluster = new ClusterManager({ store: state })
  const id = 'endpoint'
  cluster.upsert({ id, baseURL: 'https://SPARK.example:443/first/v1', apiKey: 'original-key', hardwareURL: 'https://spark.example/hardware' })
  cluster.upsert({ id, baseURL: 'https://spark.example/second/v1/', apiKey: '[hidden]' })
  assert.equal(cluster.node(id).baseURL, 'https://spark.example/second')
  assert.equal(cluster.node(id).apiKey, 'original-key')

  const saved = state.value
  const before = structuredClone(saved)
  const publicBefore = cluster.list()
  let events = 0
  cluster.on('change', () => events++)
  cluster.on('catalog', () => events++)
  for (const baseURL of ['https://other.example/second', 'http://spark.example/second', 'https://spark.example:8443/second']) {
    for (const edit of [{}, { apiKey: undefined }, { apiKey: '' }, { apiKey: '[hidden]' }, { apiKey: '********' }]) {
      assert.throws(() => cluster.upsert({ id, baseURL, ...edit }), { code: 'NODE_KEY_RECONFIRM_REQUIRED', status: 409 })
    }
  }
  assert.throws(() => cluster.upsert({ id, baseURL: 'https://other.example', apiKey: 'invalid\nkey' }), { code: 'INVALID_NODE_KEY' })
  assert.equal(state.value, saved)
  assert.deepEqual(state.value, before)
  assert.deepEqual(cluster.list(), publicBefore)
  assert.equal(events, 0)

  cluster.upsert({ id, baseURL: 'https://other.example/v1', hardwareURL: 'https://other.example/hardware', apiKey: 'replacement-key' })
  assert.equal(cluster.node(id).baseURL, 'https://other.example')
  assert.equal(cluster.node(id).apiKey, 'replacement-key')
  cluster.upsert({ id, baseURL: 'https://third.example', hardwareURL: '', apiKey: null })
  assert.equal(cluster.node(id).apiKey, '')
  assert.equal(cluster.list().find(node => node.id === id).hasApiKey, false)
  cluster.upsert({ id, baseURL: 'https://fourth.example' })
  assert.equal(cluster.node(id).baseURL, 'https://fourth.example')
})

test('local probe refreshes inventory without republishing providers or relabeling a cached capacity reading as fresh', async () => {
  const state = store()
  const cluster = new ClusterManager({ store:state, hardwareInfo:async()=>({memoryTotalBytes:1024,memoryAvailableBytes:900}),
    probes:{ local:async()=>({physicalNodeId:'machine-test',memoryTotalBytes:1024,memoryAvailableBytes:300,hostname:'fixture',observedAt:'2026-12-18T10:00:00.000Z'}) } })
  let changed=0,catalog=0
  cluster.on('change',()=>changed++);cluster.on('catalog',()=>catalog++)
  const result = await cluster.probe('local')
  assert.equal(result.node.hardware.memoryAvailableBytes,300)
  assert.equal(changed,1);assert.equal(catalog,0)
  await cluster.close()
})

test('SSH credentials require confirmation on connection changes and accept equivalent spelling', () => {
  const state = store()
  const cluster = new ClusterManager({ store: state })
  const id = 'worker'
  cluster.upsert({ id, kind: 'ssh', host: '[FE80:0000:0000:0000:0000:0000:0000:0001%eth0]', user: 'operator',
    baseURL: 'https://inference.example:443/v1', identityFile: '/fixture/keys/id', apiKey: 'worker-key' })
  cluster.upsert({ id, host: 'fe80::1%eth0', port: 22, identityFile: '/fixture/keys/./id', baseURL: 'https://inference.example/new-prefix/v1',
    agentPath: '/fixture/agent-v2.mjs', remoteRoot: '/fixture/work-v2', apiKey: '********' })
  assert.equal(cluster.node(id).apiKey, 'worker-key')

  const saved = state.value
  for (const edit of [{ host: 'fe80::2%eth0' }, { host: 'fe80::1%eth1' }, { port: 2200 }, { user: 'other' },
    { identityFile: '/fixture/keys/another' }, { baseURL: 'https://other.example' }, { kind: 'endpoint' }]) {
    assert.throws(() => cluster.upsert({ id, ...edit }), { code: 'NODE_KEY_RECONFIRM_REQUIRED', status: 409 })
    assert.equal(state.value, saved)
  }
  cluster.upsert({ id, user: 'other', apiKey: 'new-worker-key' })
  assert.equal(cluster.node(id).user, 'other')
  assert.equal(cluster.node(id).apiKey, 'new-worker-key')
  cluster.upsert({ id, host: 'different.example', apiKey: null })
  assert.equal(cluster.node(id).apiKey, '')

  const endpoint = validateNode({ id: 'with-key', baseURL: 'https://same.example', apiKey: 'endpoint-key' })
  const ssh = { kind: 'ssh', host: 'WORKER.example' }
  assert.throws(() => validateNode(ssh, { existing: endpoint }), { code: 'NODE_KEY_RECONFIRM_REQUIRED', status: 409 })
  const replacement = validateNode({ ...ssh, apiKey: 'ssh-key' }, { existing: endpoint })
  assert.equal(validateNode({ host: 'worker.example' }, { existing: replacement }).apiKey, 'ssh-key')
})

test('real IPv6 endpoint discovery, unified hardware and inference route use the configured node and remote model ID', async t => {
  const requests = []
  const root = await mock(t, async (request, response) => {
    requests.push({ path: request.url, auth: request.headers.authorization })
    assert.equal(request.headers.authorization, 'Bearer node-secret')
    if (request.url === '/proxy/v1/models') return json(response, { data: [{ id: 'remote/model-v2', name: 'Remote Qwen', context_length: 65536, capabilities: { vision: true, reasoning: true }, apiKey: 'must-not-escape' }, { id: 'remote/model-v2' }, { id: 123 }] })
    if (request.url === '/proxy/hardware') return json(response, { hardware: { physicalNodeId: 'spark-physical-b', architecture: 'arm64', memoryKind: 'unified', memoryTotalBytes: 128, memoryAvailableBytes: 48, gpus: [{ name: 'NVIDIA GB10', memoryTotalBytes: 128, sharesSystemMemory: true }], apiKey: 'must-not-escape' } })
    if (request.url === '/proxy/v1/chat/completions') {
      let body = ''; for await (const chunk of request) body += chunk
      const payload = JSON.parse(body)
      assert.equal(payload.model, 'remote/model-v2')
      return json(response, { id: 'actual-remote-response', choices: [{ message: { content: 'served by Demo peer' } }] })
    }
    json(response, { error: 'unexpected path' }, 404)
  })
  const cluster = new ClusterManager({ store: store() })
  cluster.upsert({ id: 'demo-peer-b', baseURL: root + '/proxy/v1/', apiKey: 'node-secret', hardwareURL: root + '/proxy/hardware' })
  const discovered = await cluster.discover('demo-peer-b')
  assert.equal(discovered.models.length, 1)
  assert.deepEqual(discovered.models[0], { id: 'remote/model-v2', name: 'Remote Qwen', contextWindow: 65536, inputModalities: ['text', 'image'], reasoning: true })
  assert.equal(discovered.node.health.status, 'healthy')
  assert.equal(discovered.node.hardware.memoryKind, 'unified')
  assert.equal(discovered.node.hardware.gpus[0].sharesSystemMemory, true)
  assert.ok(!JSON.stringify(discovered).includes('must-not-escape'))
  const route = cluster.routeFor({ id: 'local-alias', nodeId: 'demo-peer-b', remoteModelId: 'remote/model-v2', engineType: 'llamacpp' })
  assert.equal(route.baseURL, root + '/proxy')
  assert.equal(route.remoteModelId, 'remote/model-v2')
  assert.deepEqual(route.metadata, { nodeId: 'demo-peer-b', nodeName: 'demo-peer-b', kind: 'endpoint', engineType: 'llamacpp', remoteModelId: 'remote/model-v2', mode: 'remote-endpoint', ninferCrossHost: false })
  const response = await fetch(route.urlFor('/v1/chat/completions'), { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + route.apiKey }, body: JSON.stringify({ model: route.remoteModelId, messages: [{ role: 'user', content: 'hello' }] }) })
  assert.equal((await response.json()).choices[0].message.content, 'served by Demo peer')
  assert.equal(requests.filter(item => item.path === '/proxy/v1/models').length, 1)
  assert.equal((await cluster.start({ id: 'local-alias', nodeId: 'demo-peer-b', remoteModelId: 'remote/model-v2' })).status, 'connected')
  assert.equal((await cluster.stop({ id: 'local-alias', nodeId: 'demo-peer-b' })).status, 'external')
  await assert.rejects(cluster.start({ id: 'not-listed', nodeId: 'demo-peer-b' }), /没有公开/)
})

test('real DSH gateway proxies IPv6 streaming to the selected node with its upstream model ID and key', async t => {
  let seen, released = 0
  const endpoint = await mock(t, async (request, response) => {
    let body = ''; for await (const chunk of request) body += chunk
    seen = { path: request.url, body: JSON.parse(body), auth: request.headers.authorization, session: request.headers['x-ninfer-draft-session'] }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write('data: {"id":"remote","choices":[{"delta":{"content":"Demo peer"}}]}\n\n')
    queueMicrotask(() => response.end('data: [DONE]\n\n'))
  })
  const cluster = new ClusterManager({ store: store() })
  cluster.upsert({ id: 'demo-peer-b', baseURL: endpoint + '/bridge/v1', apiKey: 'upstream-only' })
  const model = { id: 'dsh-alias', nodeId: 'demo-peer-b', remoteModelId: 'upstream/qwen', engineType: 'llamacpp', options: {} }
  const route = cluster.routeFor(model)
  const manager = { config: { settings: { routerPort: 0 } }, store: { token: 'gateway-only' }, fetch, log() {}, catalog: () => [model],
    lease: async id => { assert.equal(id, model.id); return { ...route, model, release() { released++ } } } }
  const gateway = new InferenceGateway(manager)
  await gateway.listen()
  t.after(() => gateway.close())
  const response = await fetch(`http://[::1]:${gateway.server.address().port}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer gateway-only', 'x-ninfer-draft-session': 'session-123' }, body: JSON.stringify({ model: model.id, messages: [{ role: 'user', content: 'hello' }], stream: true }) })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /text\/event-stream/)
  assert.match(await response.text(), /Demo peer[\s\S]*\[DONE\]/)
  await new Promise(done => setImmediate(done))
  assert.equal(seen.path, '/bridge/v1/chat/completions')
  assert.equal(seen.body.model, 'upstream/qwen')
  assert.equal(seen.auth, 'Bearer upstream-only')
  assert.equal(seen.session, 'session-123')
  assert.equal(released, 1)
})

test('node failures, redirects, malformed model lists and oversized payloads fail closed', async t => {
  let mode = 'unauthorized', redirected = false
  const root = await mock(t, (request, response) => {
    if (request.url === '/redirected') { redirected = true; return json(response, { data: [] }) }
    if (mode === 'unauthorized') return json(response, { error: { message: 'key=secret-key' } }, 401)
    if (mode === 'redirect') { response.writeHead(302, { location: '/redirected' }); return response.end() }
    if (mode === 'malformed') return json(response, { data: 'not-an-array' })
    if (mode === 'oversize') { response.writeHead(200, { 'content-length': 3 * 1024 * 1024 }); return response.end() }
  })
  const cluster = new ClusterManager({ store: store(), timeoutMs: 500 })
  cluster.upsert({ id: 'node', baseURL: root, apiKey: 'secret-key' })
  let result = await cluster.probe('node')
  assert.equal(result.ok, false); assert.equal(result.node.health.status, 'offline')
  assert.ok(!JSON.stringify(result).includes('secret-key'))
  mode = 'redirect'; result = await cluster.probe('node')
  assert.equal(result.ok, false); assert.equal(redirected, false)
  mode = 'malformed'; await assert.rejects(cluster.discover('node'), /data 数组/)
  mode = 'oversize'; result = await cluster.probe('node')
  assert.equal(result.ok, false); assert.equal(result.error.code, 'NODE_RESPONSE_TOO_LARGE')
})

test('disabled nodes never connect and cancelled or stale probes do not alter saved node status', async () => {
  let requests = 0, resolveFetch
  const cluster = new ClusterManager({ store: store(), fetchImpl: async () => { requests++; return new Promise(done => { resolveFetch = done }) } })
  cluster.upsert({ id: 'node', baseURL: 'http://[::1]:8', enabled: false })
  await assert.rejects(cluster.probe('node'), /禁用/)
  assert.throws(() => cluster.routeFor({ id: 'x', nodeId: 'node' }), /禁用/)
  assert.equal(requests, 0)
  cluster.upsert({ id: 'node', enabled: true })
  const pending = cluster.probe('node')
  assert.equal(requests, 1)
  cluster.upsert({ id: 'node', baseURL: 'http://[::1]:9' })
  resolveFetch(new Response(JSON.stringify({ data: [{ id: 'old' }] }), { headers: { 'content-type': 'application/json' } }))
  await pending
  assert.equal(cluster.list()[1].health.status, 'unknown')
  assert.equal(cluster.list()[1].models.length, 0)
  const controller = new AbortController(); controller.abort(new Error('cancelled'))
  await assert.rejects(cluster.probe('node', { signal: controller.signal }), /cancelled/)
})

test('resource identities deduplicate aliases without adding unified GPU memory to system memory', async () => {
  const hardware = { physicalNodeId: 'same-machine', hostname: 'spark', architecture: 'arm64', memoryKind: 'unified', memoryTotalBytes: 128, memoryAvailableBytes: 70, gpus: [{ name: 'GB10', memoryTotalBytes: 128, sharesSystemMemory: true }] }
  const cluster = new ClusterManager({ store: store(), hardwareInfo: async () => hardware, sshRunner: async () => ({ stdout: JSON.stringify({ ok: true, hardware }) }) })
  await cluster.probe('local')
  cluster.upsert({ id: 'alias', kind: 'ssh', host: '::1' })
  await cluster.probe('alias')
  assert.equal(cluster.list()[1].resource.aliasOf, 'local')
  assert.equal(cluster.summary().uniqueResourceNodes, 1)
  assert.equal(cluster.list()[0].hardware.memoryTotalBytes, 128)
  assert.ok(!Object.hasOwn(cluster.summary(), 'memoryTotalBytes'))
  assert.equal(cluster.summary().ninferCrossHost, false)
})

test('SSH command uses IPv6, fixed policy, safe argv and shell quoting while credentials stay on stdin', async () => {
  const suspiciousPath = "/tmp/agent's $(printf injected);.mjs"
  const node = validateNode({ id: 'ssh', kind: 'ssh', host: '2001:db8::10', user: 'operator', port: 2222, agentPath: suspiciousPath, remoteRoot: '/srv/models', enginePath: '/srv/llama-server', identityFile: '/tmp/id with spaces', apiKey: 'secret' })
  const invocation = sshInvocation(node, { action: 'start', apiKey: 'secret', model: { id: 'x' } })
  assert.equal(invocation.file, 'ssh')
  for (const argument of ['-6', 'BatchMode=yes', 'StrictHostKeyChecking=yes', '2001:db8::10', '/tmp/id with spaces']) assert.ok(invocation.args.includes(argument))
  assert.ok(!invocation.args.join(' ').includes('secret'))
  assert.ok(invocation.input.includes('secret'))
  assert.ok(invocation.args.at(-1).includes(shellQuote(suspiciousPath)))
  // Let a real POSIX shell parse the quoting; the returned argument must remain byte-identical.
  const { stdout } = await exec('/bin/sh', ['-c', 'printf %s ' + shellQuote(suspiciousPath)])
  assert.equal(stdout, suspiciousPath)
  for (const host of ['-oProxyCommand=x', 'host;touch /tmp/x', 'user@host', 'host\nother']) assert.throws(() => validateNode({ id: 'x', kind: 'ssh', host }))
  const noAgent = sshInvocation(validateNode({ id: 'read-only', kind: 'ssh', host: '::1' }), { action: 'probe' })
  assert.ok(noAgent.args.at(-1).startsWith('exec node --input-type=module -e '))
  const inline = await exec('/bin/sh', ['-c', noAgent.args.at(-1)])
  const inlineProbe = JSON.parse(inline.stdout)
  assert.equal(inlineProbe.ok, true)
  assert.match(inlineProbe.hardware.physicalNodeId, /^machine-[a-f0-9]{24}$/)
  assert.throws(() => sshInvocation(validateNode({ id: 'read-only', kind: 'ssh', host: '::1' }), { action: 'start' }), /预先安装/)
})

test('unified memory classification recognizes only GB10 or a known Spark machine model', () => {
  const classify = (name, machineModel = '', architecture = 'arm64') => isSparkUnifiedMemory({ architecture, gpus: name ? [{ name }] : [], machineModel })
  assert.equal(classify('NVIDIA GB10'), true)
  assert.equal(classify('', 'NVIDIA DGX Spark Developer Kit'), true)
  assert.equal(classify('', 'NVIDIA GB10 Superchip'), true)
  for (const name of ['NVIDIA GB200', 'NVIDIA GB300', 'NVIDIA GB100', 'NVIDIA GB20', 'NVIDIA H100']) assert.equal(classify(name), false)
  assert.equal(classify('NVIDIA GB200', 'NVIDIA DGX GB200'), false)
  assert.equal(classify('', 'NVIDIA DGX Sparkler'), false)
  assert.equal(classify('NVIDIA GB10', '', 'x64'), false)
})

test('remote telemetry preserves separate, mixed and unknown memory pools and bounds untrusted fields', () => {
  const mixed = sanitizeHardware({ hardware: {
    hostname: 'workstation', memoryKind: 'unknown', memoryTotalBytes: 100, memoryAvailableBytes: 150,
    cpu: { model: 'sample CPU', architecture: 'x64', availableCores: 4, env: 'private' },
    gpus: [{ name: 'Integrated GPU', integrated: true, memoryTotalBytes: 100 },
      { name: 'Radeon RX 7800', vendor: 'amd', driverVersion: '6.2', memoryTotalBytes: 16, memoryUsedBytes: 9, key: 'private' }],
    storageTotalBytes: 250, storageAvailableBytes: 300,
  } })
  assert.equal(mixed.architecture, 'x64')
  assert.equal(mixed.memoryAvailableBytes, 100)
  assert.equal(mixed.storageAvailableBytes, 250)
  assert.equal(mixed.unifiedMemory, null)
  assert.deepEqual(mixed.gpus.map(gpu => gpu.sharesSystemMemory), [true, false])
  assert.equal(mixed.gpus[1].memoryAvailableBytes, 7)
  assert.equal(mixed.gpus[1].driver, '6.2')
  assert(!JSON.stringify(mixed).includes('private'))
  const separate = sanitizeHardware({ os: { platform: 'linux' }, memory: { kind: 'discrete', physicalTotalBytes: 128, availableBytes: 60 },
    gpus: [{ name: 'card', memoryTotalBytes: 24, memoryAvailableBytes: 40, vendor: 'intel' }] })
  assert.equal(separate.platform, 'linux')
  assert.equal(separate.memoryKind, 'discrete')
  assert.equal(separate.unifiedMemory, false)
  assert.equal(separate.memoryUsedBytes, 68)
  assert.equal(separate.gpus[0].memoryAvailableBytes, 24)
  assert.equal(separate.gpus[0].sharesSystemMemory, false)
  const unknown = sanitizeHardware({ memoryKind: 'system', gpus: [{ name: 'GPU', memoryTotalBytes: -1 }] })
  assert.equal(unknown.memoryKind, 'unknown')
  assert.equal(unknown.gpus[0].sharesSystemMemory, null)
  assert.equal(unknown.gpus[0].memoryTotalBytes, null)
  const unified = sanitizeHardware({ platform: 'darwin', cpu: { model: 'Apple M3', architecture: 'arm64' } })
  assert.equal(unified.unifiedMemory, true)
  assert.equal(sanitizeHardware({ memoryKind: 'unified', gpus: [{ sharesSystemMemory: false }] }).gpus[0].sharesSystemMemory, false)
})

test('real host probe reports physical identity and counts shared memory once', async () => {
  const hardware = await collectLocalHardware()
  assert.match(hardware.physicalNodeId, /^machine-[a-f0-9]{24}$/)
  assert.ok(hardware.memoryTotalBytes > 0)
  assert.ok(hardware.memoryAvailableBytes >= 0)
  assert.ok(hardware.memoryAvailableBytes <= hardware.memoryTotalBytes)
  if (hardware.architecture === 'arm64' && hardware.gpus.some(gpu => /GB10/.test(gpu.name))) {
    assert.equal(hardware.memoryKind, 'unified')
    assert.ok(hardware.gpus.every(gpu => gpu.sharesSystemMemory))
  }
  assert.deepEqual(sanitizeHardware(hardware).physicalNodeId, hardware.physicalNodeId)
})

test('real local agent starts, identifies, observes and stops only its managed worker', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ninfer-cluster-test-'))
  const engine = join(directory, "worker's $literal.mjs"), artifact = join(directory, 'weights.bin')
  await writeFile(engine, '#!' + process.execPath + '\nsetInterval(()=>{},1000)\n')
  await chmod(engine, 0o700); await writeFile(artifact, 'test artifact')
  const model = { id: 'remote/model', nodeId: 'ssh', engineType: 'ninfer', artifactPath: artifact, port: 18341, options: {}, env: {}, extraArgs: [] }
  const request = { action: 'start', remoteRoot: directory, enginePath: engine, model, apiKey: 'do-not-persist' }
  t.after(async () => { await handleAgentRequest({ action: 'stop', remoteRoot: directory, modelId: model.id }); await clearPrivateDirectory(directory) })
  const first = await handleAgentRequest(request)
  assert.equal(first.status, 'starting'); assert.ok(first.pid > 1)
  assert.equal((await handleAgentRequest(request)).pid, first.pid)
  let state = await handleAgentRequest({ action: 'status', remoteRoot: directory, modelId: model.id })
  assert.equal(state.status, 'running')
  const stateDirectory = join(directory, '.dsh-cluster')
  const stateFile = (await readdir(stateDirectory)).find(name => name.endsWith('.json'))
  assert.ok(!(await readFile(join(stateDirectory, stateFile), 'utf8')).includes('do-not-persist'))
  assert.equal((await handleAgentRequest({ action: 'stop', remoteRoot: directory, modelId: model.id })).status, 'stopped')
  state = await handleAgentRequest({ action: 'status', remoteRoot: directory, modelId: model.id })
  assert.equal(state.status, 'stopped')
  assert.equal((await handleAgentRequest({ action: 'stop', remoteRoot: directory, modelId: model.id })).status, 'stopped')
  // Forging the saved PID with a different start-time must never target the current test process.
  await writeFile(join(stateDirectory, stateFile), JSON.stringify({ id: model.id, pid: process.pid, startTime: 'wrong', commandHash: 'wrong' }))
  assert.equal((await handleAgentRequest({ action: 'stop', remoteRoot: directory, modelId: model.id })).status, 'stopped')
  process.kill(process.pid, 0)
})

test('ClusterManager SSH lifecycle talks to the real local agent through stdin without connecting unknown hosts', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ninfer-cluster-test-'))
  const engine = join(directory, 'worker.mjs'), artifact = join(directory, 'weights.bin')
  await writeFile(engine, '#!' + process.execPath + '\nsetInterval(()=>{},1000)\n'); await chmod(engine, 0o700); await writeFile(artifact, 'test')
  const state = store(), model = { id: 'managed', nodeId: 'ssh', engineType: 'ninfer', artifactPath: artifact, port: 18342, options: {}, env: {}, extraArgs: [] }
  const sshRunner = async invocation => {
    assert.equal(invocation.file, 'ssh')
    return new Promise((done, fail) => {
      const child = spawn(process.execPath, [agentPath], { stdio: ['pipe', 'pipe', 'pipe'] }); let stdout = '', stderr = ''
      child.stdout.on('data', chunk => { stdout += chunk }); child.stderr.on('data', chunk => { stderr += chunk })
      child.on('error', fail); child.on('close', code => code === 0 ? done({ stdout, stderr }) : fail(new Error(stderr)))
      child.stdin.end(invocation.input)
    })
  }
  const cluster = new ClusterManager({ store: state, sshRunner })
  cluster.upsert({ id: 'ssh', kind: 'ssh', host: '::1', agentPath, remoteRoot: directory, enginePath: engine, baseURL: 'http://[::1]:18342' })
  t.after(async () => { await cluster.stop(model); await clearPrivateDirectory(directory) })
  assert.equal(cluster.list()[1].capabilities.managedLifecycle, true)
  const started = await cluster.start(model)
  assert.equal(started.status, 'starting'); assert.equal(started.external, false)
  const reconnected = await cluster.start(model)
  assert.equal(reconnected.status, 'starting'); assert.equal(reconnected.processStatus, 'running')
  assert.equal((await cluster.runtime(model)).status, 'running')
  assert.equal((await cluster.stop(model)).status, 'stopped')
})

test('SSH startup reports a confirmed process exit before the readiness deadline', { timeout: 12000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ninfer-cluster-test-'))
  const state = new ConfigStore({ dataDir: directory })
  state.update(config => { config.settings.startupTimeoutMs = 10000 })
  const nodeKey = 'fixture-node-key'
  let ready = false
  let launchedId, engineKey
  const endpoint = await mock(t, (request, response) => {
    assert.equal(request.headers.authorization, 'Bearer ' + engineKey)
    if (request.url === '/health') return json(response, { status: 'ok', warming: !ready })
    assert.equal(request.url, '/v1/models')
    assert(ready, 'A warming engine must not be queried for its model catalog')
    json(response, { data: [{ id: launchedId }] })
  })
  let checks = 0, closedTunnels = 0, stopCalls = 0
  const cluster = new ClusterManager({
    store: state,
    tunnelFactory: async () => {
      const closed = Promise.withResolvers()
      return { baseURL: endpoint, closed: closed.promise, async close() { closedTunnels++; closed.resolve() } }
    },
    sshRunner: async invocation => {
      const request = JSON.parse(invocation.input)
      const reply = data => ({ stdout: JSON.stringify({ ok: true, ...data }) })
      if (request.action === 'inventory') return reply({ agentVersion: 2, models: [{
        id: 'model', name: 'Remote model', path: '/srv/models/model', format: 'mlx',
        available: true, compatibleBackends: ['tensorfold'], contextWindow: 8192,
      }], runtimes: [{ id: 'runtime', path: '/srv/runtime/tensorfold', backendId: 'tensorfold', available: true }] })
      if (request.action === 'start-tunnel') {
        launchedId = request.model.id
        engineKey = request.apiKey
        return reply({ status: 'starting', pid: ready ? 1235 : 1234 })
      }
      if (request.action === 'stop') {
        stopCalls++
        return reply({ status: 'stopped', pid: null })
      }
      assert.equal(request.action, 'status')
      assert.equal(request.modelId, launchedId)
      if (request.includeLogs === false) {
        if (++checks === 1) throw new Error('Temporary SSH status failure')
        return reply({ id: launchedId, status: 'stopped', pid: null })
      }
      return reply({ id: launchedId, status: 'stopped', pid: null,
        logs: [`Engine exited keyprefix_${engineKey}_suffix`, `node=${nodeKey} gateway=${state.token}`] })
    },
  })
  const manager = new NinferManager({ store: state })
  manager.cluster = cluster
  t.after(async () => {
    await manager.close()
    await cluster.close()
    await clearPrivateDirectory(directory)
  })
  cluster.upsert({ id: 'ssh', kind: 'ssh', host: 'fixture-ipv6', agentPath: '/srv/agent.mjs', remoteRoot: '/srv/state', apiKey: nodeKey })
  const scan = await cluster.scanRemote('ssh', { modelRoots: ['/srv/models'], runtimeRoots: ['/srv/runtime'] })
  const { id } = cluster.registerRemote('ssh', { scanId: scan.scanId, modelId: 'model', runtimeId: 'runtime' })
  await assert.rejects(manager.ensureRunning(id, AbortSignal.timeout(8000)), { code: 'REMOTE_ENGINE_EXITED' })
  assert.equal(checks, 2)
  assert.equal(stopCalls, 0)
  assert.equal(closedTunnels, 1)
  assert.equal(cluster.tunnels.size, 0)
  assert.equal(manager.entry(id).remotePID, null)
  assert.equal(manager.entry(id).status, 'error')
  assert.match(manager.entry(id).lastError, /在就绪前退出/)
  assert.deepEqual(manager.loadedCatalog(), [])
  const diagnostic = await cluster.runtime(manager.model(id))
  assert.equal(diagnostic.status, 'stopped')
  assert.deepEqual(diagnostic.logs, ['Engine exited keyprefix_[hidden]_suffix', 'node=[hidden] gateway=[hidden]'])

  ready = true
  await manager.ensureRunning(id, AbortSignal.timeout(3000))
  assert.equal(manager.entry(id).remotePID, 1235)
  assert.deepEqual(manager.loadedCatalog().map(row => row.id), [id])
  await manager.stop(id)
  assert.equal(closedTunnels, 2)
  assert.equal(cluster.tunnels.size, 0)
})

test('stdio SSH readiness allows a fresh connection per probe within the startup deadline', { timeout: 14000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ninfer-cluster-test-'))
  const state = new ConfigStore({ dataDir: directory })
  state.update(config => { config.settings.startupTimeoutMs = 6500 })
  const paths = []
  let launchedId, engineKey, readinessFailure
  let denyForward = false, stops = 0
  const endpoint = await mock(t, (request, response) => {
    assert.equal(request.headers.authorization, 'Bearer ' + engineKey)
    paths.push(request.url)
    if (denyForward) {
      readinessFailure = Object.assign(new Error('SSH 节点拒绝 TCP 转发'), { code: 'SSH_TUNNEL_FORWARD_DENIED', status: 502 })
      response.destroy()
      return
    }
    const timer = setTimeout(() => {
      if (request.url === '/health') json(response, { status: 'ok' })
      else json(response, { data: [{ id: launchedId }] })
    }, 2150)
    response.once('close', () => clearTimeout(timer))
  })
  const cluster = new ClusterManager({
    store: state,
    tunnelFactory: async () => {
      const closed = Promise.withResolvers()
      return { baseURL: endpoint, connectionSetupMs: 8000, get readinessFailure() { return readinessFailure },
        closed: closed.promise, async close() { closed.resolve() } }
    },
    sshRunner: async invocation => {
      const request = JSON.parse(invocation.input)
      const reply = payload => ({ stdout: JSON.stringify({ ok: true, ...payload }) })
      if (request.action === 'inventory') return reply({ agentVersion: 2,
        models: [{ id: 'model', path: '/srv/models/model', format: 'mlx', available: true, compatibleBackends: ['tensorfold'] }],
        runtimes: [{ id: 'runtime', path: '/srv/runtime/tensorfold', backendId: 'tensorfold', available: true }],
      })
      if (request.action === 'start-tunnel') {
        launchedId = request.model.id
        engineKey = request.apiKey
        return reply({ status: 'starting', pid: 1234, id: launchedId, instanceToken: request.instanceToken })
      }
      if (request.action === 'status') return reply({ id: launchedId, status: 'running', pid: 1234 })
      assert.equal(request.action, stops ? 'stop-owned' : 'stop')
      assert.equal(request.modelId, launchedId)
      stops++
      return reply({ status: 'stopped', pid: null })
    },
  })
  const manager = new NinferManager({ store: state })
  manager.cluster = cluster
  t.after(async () => {
    await manager.close()
    await cluster.close()
    await clearPrivateDirectory(directory)
  })
  cluster.upsert({ id: 'ssh', kind: 'ssh', host: 'fixture-ipv6', agentPath: '/srv/agent.mjs', remoteRoot: '/srv/state' })
  const scan = await cluster.scanRemote('ssh', { modelRoots: ['/srv/models'], runtimeRoots: ['/srv/runtime'] })
  const { id } = cluster.registerRemote('ssh', { scanId: scan.scanId, modelId: 'model', runtimeId: 'runtime' })
  await manager.ensureRunning(id, AbortSignal.timeout(8000))
  assert.equal(manager.entry(id).status, 'running')
  assert.deepEqual(paths, ['/health', '/v1/models'])
  await manager.stop(id)

  state.update(config => { config.settings.startupTimeoutMs = 1000 })
  paths.length = 0
  await assert.rejects(manager.ensureRunning(id, AbortSignal.timeout(3000)), { code: 'REMOTE_MODEL_UNAVAILABLE' })
  assert.deepEqual(paths, ['/health'])
  assert.equal(cluster.tunnels.size, 0)
  assert.equal(stops, 2)

  state.update(config => { config.settings.startupTimeoutMs = 60000 })
  paths.length = 0
  denyForward = true
  await assert.rejects(manager.ensureRunning(id, AbortSignal.timeout(3000)), { code: 'SSH_TUNNEL_FORWARD_DENIED' })
  assert.deepEqual(paths, ['/health'])
  assert.equal(stops, 3)
  assert.equal(cluster.tunnels.size, 0)
  assert.equal(manager.entry(id).status, 'error')
  assert.equal(manager.entry(id).remotePID, null)
  assert.equal(manager.entry(id).lastError, 'SSH 节点拒绝 TCP 转发')
})

test('a terminal SSH channel fault withdraws readiness and lets an admitted stream finish', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ninfer-cluster-test-'))
  const state = new ConfigStore({ dataDir: directory })
  const streamGate = Promise.withResolvers()
  let channelFailure, launchedId, engineKey
  let forwarded = 0, stops = 0, closedTunnels = 0
  const endpoint = await mock(t, async (request, response) => {
    assert.equal(request.headers.authorization, 'Bearer ' + engineKey)
    if (request.url === '/v1/models') return json(response, { data: [{ id: launchedId }] })
    assert.equal(request.url, '/v1/chat/completions')
    forwarded++
    request.resume()
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write('data: first\n\n')
    await streamGate.promise
    response.end('data: [DONE]\n\n')
  })
  const cluster = new ClusterManager({
    store: state,
    tunnelFactory: async () => {
      const failure = new AbortController(), closed = Promise.withResolvers()
      channelFailure = failure
      return { baseURL: endpoint, failureSignal: failure.signal, get readinessFailure() { return failure.signal.reason },
        closed: closed.promise, async close() { closedTunnels++; closed.resolve() } }
    },
    sshRunner: async invocation => {
      const request = JSON.parse(invocation.input)
      const reply = payload => ({ stdout: JSON.stringify({ ok: true, ...payload }) })
      if (request.action === 'inventory') return reply({ agentVersion: 2,
        models: [{ id: 'model', path: '/srv/models/model.gguf', format: 'gguf', available: true, compatibleBackends: ['llamacpp'] }],
        runtimes: [{ id: 'runtime', path: '/srv/runtime/llama-server', backendId: 'llamacpp', available: true }],
      })
      if (request.action === 'stop-owned' || request.action === 'stop') {
        assert.equal(request.action, stops ? 'stop' : 'stop-owned')
        stops++
        return reply({ status: 'stopped', pid: null })
      }
      assert.equal(request.action, 'start-tunnel')
      launchedId = request.model.id
      engineKey = request.apiKey
      return reply({ status: 'starting', pid: 9876, id: launchedId, instanceToken: request.instanceToken })
    },
  })
  const manager = new NinferManager({ store: state })
  manager.cluster = cluster
  cluster.on('tunnel-lost', (id, error) => manager.recordRemoteTunnelLoss(id, error))
  t.after(async () => {
    streamGate.resolve()
    await manager.close()
    await cluster.close()
    await clearPrivateDirectory(directory)
  })
  cluster.upsert({ id: 'ssh', kind: 'ssh', host: 'fixture-ipv6', agentPath: '/srv/agent.mjs', remoteRoot: '/srv/state' })
  const scan = await cluster.scanRemote('ssh', { modelRoots: ['/srv/models'], runtimeRoots: ['/srv/runtime'] })
  const { id } = cluster.registerRemote('ssh', { scanId: scan.scanId, modelId: 'model', runtimeId: 'runtime' })
  await manager.ensureRunning(id, AbortSignal.timeout(3000))
  const publicKey = 'fixture-published-key'
  const url = await mock(t, makePublishedInferenceHandler(manager, { apiKey: publicKey, modelIds: [id] }))
  const send = (path, body) => fetch(url + path, {
    method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(4000),
    headers: { authorization: 'Bearer ' + publicKey, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const body = { model: id, stream: true }
  const active = await send('/v1/chat/completions', body)
  assert.equal(active.status, 200)
  const reader = active.body.getReader()
  try {
    assert.match(Buffer.from((await reader.read()).value).toString(), /data: first/)
    assert.equal(manager.entry(id).inflight, 1)
    const fault = Object.assign(new Error('SSH 节点拒绝 TCP 转发'), { code: 'SSH_TUNNEL_FORWARD_DENIED', status: 502 })
    channelFailure.abort(fault)
    assert.equal(manager.entry(id).status, 'error')
    assert.equal(manager.entry(id).lastError, fault.message)
    assert.equal(manager.entry(id).remotePID, 9876)
    assert.deepEqual(manager.loadedCatalog(), [])
    const catalog = await send('/v1/models')
    assert.deepEqual((await catalog.json()).data, [])
    const health = await send('/v1/health')
    assert.equal(health.status, 503)
    assert.deepEqual(await health.json(), { status: 'unavailable', availableModelCount: 0, publishedModelCount: 1 })
    const denied = await send('/v1/chat/completions', body)
    assert.equal(denied.status, 409)
    assert.equal((await denied.json()).error.code, 'MODEL_NOT_LOADED')
    await assert.rejects(manager.start(id), { code: 'MODEL_BUSY' })
    await assert.rejects(manager.stop(id), { code: 'MODEL_BUSY' })
    assert.equal(forwarded, 1)
    assert.equal(stops, 0)
    assert.equal(closedTunnels, 0)

    const released = once(manager, 'change', { signal: AbortSignal.timeout(3000) })
    released.catch(() => {})
    streamGate.resolve()
    let tail = ''
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      tail += Buffer.from(chunk.value).toString()
    }
    assert.match(tail, /\[DONE\]/)
    await released
    assert.equal(manager.entry(id).inflight, 0)
    await manager.ensureRunning(id, AbortSignal.timeout(3000))
    assert.equal(stops, 1)
    assert.equal(closedTunnels, 1)
    const recovered = await send('/v1/health')
    assert.equal(recovered.status, 200)
    assert.equal((await recovered.json()).availableModelCount, 1)
    await manager.stop(id)
  } finally {
    streamGate.resolve()
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
})

test('a remote profile can recover from an occupied port and reload on a newly saved port', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ninfer-cluster-test-'))
  const state = new ConfigStore({ dataDir: directory })
  const launchedPorts = [], forwardedPorts = []
  let occupiedPort, launchedId, engineKey, closedTunnels = 0
  const endpoint = await mock(t, (request, response) => {
    assert.equal(request.url, '/v1/models')
    assert.equal(request.headers.authorization, 'Bearer ' + engineKey)
    json(response, { data: [{ id: launchedId }] })
  })
  const cluster = new ClusterManager({
    store: state,
    tunnelFactory: async (_node, port) => {
      forwardedPorts.push(port)
      const closed = Promise.withResolvers()
      return { baseURL: endpoint, closed: closed.promise, async close() { closedTunnels++; closed.resolve() } }
    },
    sshRunner: async invocation => {
      const request = JSON.parse(invocation.input)
      const reply = payload => ({ stdout: JSON.stringify(payload) })
      if (request.action === 'inventory') return reply({ ok: true, agentVersion: 2,
        models: [{ id: 'model', path: '/srv/models/model.gguf', format: 'gguf', available: true, compatibleBackends: ['llamacpp'] }],
        runtimes: [{ id: 'runtime', path: '/srv/runtime/llama-server', backendId: 'llamacpp', available: true }],
      })
      if (request.action === 'stop') return reply({ ok: true, status: 'stopped', pid: null })
      assert.equal(request.action, 'start-tunnel')
      if (request.model.port === occupiedPort) return reply({ ok: false, error: { code: 'REMOTE_PORT_UNAVAILABLE' } })
      launchedPorts.push(request.model.port)
      launchedId = request.model.id
      engineKey = request.apiKey
      return reply({ ok: true, status: 'starting', pid: 1233 + launchedPorts.length })
    },
  })
  const manager = new NinferManager({ store: state })
  manager.cluster = cluster
  t.after(async () => {
    await manager.close()
    await cluster.close()
    await clearPrivateDirectory(directory)
  })
  cluster.upsert({ id: 'ssh', kind: 'ssh', host: 'fixture-ipv6', agentPath: '/srv/agent.mjs', remoteRoot: '/srv/state' })
  const scan = await cluster.scanRemote('ssh', { modelRoots: ['/srv/models'], runtimeRoots: ['/srv/runtime'] })
  const { id } = cluster.registerRemote('ssh', { scanId: scan.scanId, modelId: 'model', runtimeId: 'runtime' })
  occupiedPort = manager.model(id).port
  await assert.rejects(manager.start(id), { code: 'REMOTE_PORT_UNAVAILABLE', status: 502 })
  assert.match(manager.entry(id).lastError, new RegExp(`\\[::1\\]:${occupiedPort}.*远端模型与服务`))
  assert.equal(cluster.tunnels.size, 0)
  assert.equal(closedTunnels, 1)
  assert.deepEqual(launchedPorts, [])

  assert.throws(() => manager.configure(id, { port: 1023 }), { code: 'NINFER_CONFIG' })
  assert.throws(() => manager.configure(id, { port: occupiedPort + 1, enginePath: '/srv/other/llama-server' }), { code: 'NINFER_CONFIG' })
  assert.equal(manager.model(id).port, occupiedPort)
  const recoveredPort = occupiedPort + 1
  const laterPort = occupiedPort + 2
  manager.configure(id, { port: recoveredPort })
  const active = await manager.ensureRunning(id, AbortSignal.timeout(3000))
  assert.equal(active.port, recoveredPort)
  const approved = manager.publicationBinding(id)
  assert(approved)
  assert.equal(manager.configure(id, { port: laterPort }).restartRequired, true)
  assert.equal(manager.model(id).port, laterPort)
  assert.equal(manager.entry(id).loadedModel, active)
  assert.equal(manager.publicationBinding(id), approved)
  await manager.stop(id)
  assert.equal((await manager.ensureRunning(id, AbortSignal.timeout(3000))).port, laterPort)
  assert.notEqual(manager.publicationBinding(id), approved)
  assert.deepEqual(forwardedPorts, [occupiedPort, recoveredPort, laterPort])
  assert.deepEqual(launchedPorts, [recoveredPort, laterPort])
  await manager.stop(id)
  assert.equal(cluster.tunnels.size, 0)
})

test('re-registering a remote binding saves an explicit context without replacing the profile', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ninfer-cluster-test-'))
  const state = new ConfigStore({ dataDir: directory })
  const sshRunner = async invocation => {
    const { action } = JSON.parse(invocation.input)
    if (action === 'probe') return { stdout: JSON.stringify({ ok: true, agentVersion: 2, hardware: { hostname: 'fixture-peer' } }) }
    assert.equal(action, 'inventory')
    return { stdout: JSON.stringify({ ok: true, agentVersion: 2, models: [{
      id: 'model', name: 'Remote model', path: '/srv/models/model.gguf', format: 'gguf',
      available: true, compatibleBackends: ['llamacpp'], contextWindow: 8192,
    }], runtimes: [{ id: 'runtime', path: '/srv/runtime/llama-server', backendId: 'llamacpp', available: true }] }) }
  }
  const cluster = new ClusterManager({ store: state, sshRunner })
  try {
    cluster.upsert({ id: 'ssh', kind: 'ssh', host: 'fixture-ipv6', agentPath: '/srv/agent.mjs', remoteRoot: '/srv/state' })
    const scan = await cluster.scanRemote('ssh', { modelRoots: ['/srv/models'], runtimeRoots: ['/srv/runtime'] })
    const selection = { scanId: scan.scanId, modelId: 'model', runtimeId: 'runtime' }
    const first = cluster.registerRemote('ssh', { ...selection, contextWindow: 4096 })
    state.update(config => {
      const model = config.models[0]
      model.name = 'Custom profile'
      Object.assign(model.options, { threads: 7, parallel: 2 })
    })
    const before = structuredClone(state.value.models[0])
    assert.deepEqual(cluster.registerRemote('ssh', selection), { ok: true, id: first.id, nodeId: 'ssh', created: false })
    assert.deepEqual(state.value.models, [before])
    const updated = cluster.registerRemote('ssh', { ...selection, contextWindow: 2048 })
    assert.deepEqual(updated, { ok: true, id: first.id, nodeId: 'ssh', created: false, updated: true })
    const expected = { ...before, contextWindow: 2048, options: { ...before.options, 'ctx-size': 2048 } }
    assert.deepEqual(state.value.models, [expected])
    assert.equal(cluster.registerRemote('ssh', { ...selection, contextWindow: 2048 }).updated, undefined)
    assert.throws(() => cluster.registerRemote('ssh', { ...selection, contextWindow: 16384 }), { code: 'INVALID_REMOTE_CONTEXT' })
    assert.deepEqual(state.value.models, [expected])

    const reloaded = new ClusterManager({ store: new ConfigStore({ dataDir: directory }), sshRunner })
    try {
      assert.equal(reloaded.list().find(node => node.id === 'ssh').remoteScanRoots, undefined)
      const probe = await reloaded.probe('ssh')
      const roots = { modelRoots: ['/srv/models'], runtimeRoots: ['/srv/runtime'] }
      assert.deepEqual(probe.node.remoteScanRoots, roots)
      probe.node.remoteScanRoots.runtimeRoots.push('/unrelated/runtime')
      assert.deepEqual(reloaded.list().find(node => node.id === 'ssh').remoteScanRoots, roots)
      reloaded.upsert({ id: 'ssh', host: 'different-ipv6-peer' })
      assert.equal((await reloaded.probe('ssh')).node.remoteScanRoots, undefined)
      assert.equal(reloaded.store.value.models[0].remoteBinding.connection, before.remoteBinding.connection)
    } finally { await reloaded.close() }
  } finally {
    await cluster.close()
    await clearPrivateDirectory(directory)
  }
})

test('saved SSH roots stay separate by node and launch previews keep a scan-bound model and runtime', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ninfer-cluster-test-'))
  const state = new ConfigStore({ dataDir: directory })
  const calls = []
  const nodeIds = ['peer-a', 'peer-b']
  const rootPair = id => ({ modelRoots: [`/srv/${id}/models`], runtimeRoots: [`/opt/${id}/engines`] })
  const sshRunner = async ({ args, input }) => {
    assert(args.includes('-6'))
    const id = args.at(-2)
    const request = JSON.parse(input)
    calls.push({ id, request })
    const roots = rootPair(id)
    const output = value => ({ stdout: JSON.stringify({ ok: true, ...value }) })
    if (request.action === 'probe') return output({ agentVersion: 2, launchPreview: true, hardware: { hostname: id } })
    const { modelRoots, runtimeRoots } = request
    assert.deepEqual({ modelRoots, runtimeRoots }, roots)
    if (request.action === 'inventory') return output({ agentVersion: 2, models: [{
      id: `${id}-model`, name: 'Remote GGUF', path: `${modelRoots[0]}/main.gguf`, format: 'gguf',
      available: true, compatibleBackends: ['llamacpp'], contextWindow: 8192,
    }], runtimes: [{ id: `${id}-runtime`, path: `${runtimeRoots[0]}/llama-server`, backendId: 'llamacpp', available: true }] })
    assert.equal(request.action, 'preview-tunnel')
    assert.equal(request.apiKey, undefined)
    assert.equal(request.enginePath, `${runtimeRoots[0]}/llama-server`)
    const context = request.script ? 2048 : request.model.options['ctx-size']
    return output({ file: request.enginePath, options: { 'ctx-size': context, parallel: 1 }, args: [
      '--model', request.model.artifactPath, '--alias', request.model.id, '--host', '::1', '--port', String(request.model.port),
      '--api-key', '<managed>', '--offline', '--ctx-size', String(context), '--parallel', '1',
    ] })
  }
  const cluster = new ClusterManager({ store: state, sshRunner })
  const manager = new NinferManager({ store: state })
  manager.cluster = cluster
  try {
    for (const id of nodeIds) {
      cluster.upsert({ id, host: id, kind: 'ssh', agentPath: '/opt/localinfer/lib/cluster-agent.mjs', remoteRoot: '/srv/state' })
      const { modelRoots, runtimeRoots } = rootPair(id)
      cluster.saveRemoteRoots(id, { modelRoots })
      cluster.saveRemoteRoots(id, { runtimeRoots })
    }
    assert.equal(calls.length, 0)
    assert.deepEqual(new ConfigStore({ dataDir: directory }).value.nodes.slice(1).map(node => node.remoteScanRoots), nodeIds.map(rootPair))
    const [a, b] = await Promise.all(nodeIds.map(id => cluster.scanRemote(id)))
    const choice = { scanId: a.scanId, modelId: 'peer-a-model', runtimeId: 'peer-a-runtime' }
    assert.throws(() => cluster.registerRemote('peer-b', choice), { code: 'REMOTE_SCAN_STALE' })
    assert.throws(() => cluster.registerRemote('peer-a', { ...choice, runtimeId: b.runtimes[0].id }), { code: 'INCOMPATIBLE_REMOTE_BINDING' })
    const { id } = cluster.registerRemote('peer-a', choice)
    const preview = await manager.launchPreview(id)
    assert.match(preview.script, /\/opt\/peer-a\/engines\/llama-server --model \/srv\/peer-a\/models\/main.gguf/)
    assert.match(preview.script, /--api-key '<managed>'/)
    assert(!preview.script.includes(state.token))
    const edits = preview.script.replace('--ctx-size 4096', '--ctx-size 2048')
    const saved = await manager.saveLaunchPreset(id, { name: 'SSH 2K', script: edits })
    assert.equal(saved.patch.options['ctx-size'], 2048)
    assert.equal(manager.loadLaunchPreset(id, 'SSH 2K').script, saved.script)
    assert.equal(manager.model(id).options['ctx-size'], 4096)
    await assert.rejects(manager.launchPreview(id, { enginePath: '/opt/peer-b/engines/llama-server' }), { code: 'MANAGED_LAUNCH_ARGUMENT' })
    assert.throws(() => manager.configure(id, { nodeId: 'peer-b' }), { code: 'REMOTE_NODE_BINDING_REQUIRED' })
    assert.equal(cluster.tunnels.size, 0)
    assert.deepEqual(calls.map(({ id, request }) => [id, request.action]), [
      ['peer-a', 'inventory'], ['peer-b', 'inventory'], ['peer-a', 'probe'], ['peer-a', 'preview-tunnel'], ['peer-a', 'preview-tunnel'],
    ])
    cluster.upsert({ id: 'peer-a', host: 'replaced-peer' })
    assert.equal(cluster.node('peer-a').remoteScanRoots, undefined)
    assert.deepEqual(cluster.node('peer-b').remoteScanRoots, rootPair('peer-b'))
    await assert.rejects(manager.launchPreview(id), { code: 'REMOTE_BINDING_STALE' })
  } finally { await manager.close(); await cluster.close(); await clearPrivateDirectory(directory) }
})

test('directory-registered model status queries the bound Agent and discards a replaced node', async () => {
  const calls = []
  let status = 'running'
  let deferred = null
  const cluster = new ClusterManager({ store: store(), sshRunner: async invocation => {
    const request = JSON.parse(invocation.input)
    calls.push(request)
    if (deferred) return deferred.promise
    return { stdout: JSON.stringify({ ok: true, id: request.modelId, status, pid: status === 'running' ? 1234 : null }) }
  } })
  try {
    cluster.upsert({ id: 'ssh', kind: 'ssh', host: 'fixture-ipv6', agentPath: '/srv/agent.mjs', remoteRoot: '/srv/models' })
    const model = { id: 'directory-model', nodeId: 'ssh', remoteBinding: { connection: sshNodeIdentity(cluster.node('ssh')) } }
    assert.equal((await cluster.runtime(model)).pid, 1234)
    status = 'stopped'
    assert.equal((await cluster.runtime(model)).status, 'stopped')
    deferred = Promise.withResolvers()
    const late = cluster.runtime(model)
    cluster.upsert({ id: 'ssh', host: 'replacement-ipv6' })
    deferred.resolve({ stdout: JSON.stringify({ ok: true, id: model.id, status: 'running', pid: 1234 }) })
    await assert.rejects(late, { code: 'REMOTE_BINDING_STALE' })
    await assert.rejects(cluster.runtime(model), { code: 'REMOTE_BINDING_STALE' })
    assert.deepEqual(calls.map(({ action, modelId }) => [action, modelId]), Array.from({ length: 3 }, () => ['status', model.id]))
  } finally { await cluster.close() }
})

test('SSH RPC lifecycle verifies both listener families and preserves unrelated listeners', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ninfer-cluster-test-'))
  const worker = join(directory, "rpc worker's.mjs")
  await writeFile(worker, '#!' + process.execPath + '\n' + `
if (process.argv.includes('--help')) { console.log('--host HOST --port PORT --device DEVICE --threads N --list-devices'); process.exit(0) }
if (process.argv.includes('--list-devices')) { console.log('  Vulkan0: fixture GPU'); process.exit(0) }
const {createServer} = await import('node:net')
const value = key => process.argv[process.argv.indexOf(key)+1]
const host = value('--host')
createServer(socket=>socket.end()).listen({host,port:Number(value('--port')),...(host.includes(':') && {ipv6Only:true})})
`)
  await chmod(worker, 0o700)
  const reservation = createTCPServer(); reservation.listen({ host: '::1', port: 0, ipv6Only: true }); await once(reservation, 'listening')
  const port = reservation.address().port; await new Promise(done => reservation.close(done))
  const sshRunner = invocation => new Promise((done, fail) => {
    assert.equal(invocation.file, 'ssh')
    const child = spawn(process.execPath, [agentPath], { stdio: ['pipe', 'pipe', 'pipe'] }); let stdout = '', stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk }); child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', fail); child.on('close', code => code === 0 ? done({ stdout, stderr }) : fail(new Error(stderr)))
    child.stdin.end(invocation.input)
  })
  const cluster = new ClusterManager({ store: store(), sshRunner })
  cluster.upsert({ id: 'rpc', kind: 'ssh', host: '::1', agentPath, remoteRoot: directory, rpcServerPath: worker, rpcEndpoint: `[::1]:${port}` })
  t.after(async () => { await cluster.stopRPC('rpc'); await clearPrivateDirectory(directory) })
  assert.equal(cluster.list()[1].capabilities.managedLifecycle, false)
  assert.equal(cluster.list()[1].capabilities.rpcManagedLifecycle, true)
  // Read-only probing must not create lifecycle files on the remote node.
  assert.equal((await cluster.probe('rpc')).node.rpcWorker.status, 'stopped')
  assert.deepEqual(await readdir(directory), ["rpc worker's.mjs"])
  const started = await cluster.startRPC('rpc', { device: 'CPU' })
  assert.equal(started.status, 'running'); assert.ok(started.pid > 1); assert.equal(started.device, 'CPU')
  await assert.rejects(cluster.startRPC('rpc', { device: 'Vulkan0' }), { code: 'RPC_DEVICE_CONFLICT' })
  assert.equal(cluster.list()[1].rpcWorker.device, 'CPU')
  assert.equal((await cluster.startRPC('rpc', { device: 'CPU' })).pid, started.pid)
  const probed = (await cluster.probe('rpc')).node.rpcWorker
  assert.equal(probed.status, 'running'); assert.equal(probed.device, 'CPU'); assert.equal(probed.pid, started.pid)
  const statePath = join(directory, '.dsh-cluster', (await readdir(join(directory, '.dsh-cluster'))).find(name => name.endsWith('.json')))
  const saved = JSON.parse(await readFile(statePath, 'utf8'))
  await writeFile(statePath, JSON.stringify({ ...saved, id: 'rpc:wrong-endpoint' }))
  try { await assert.rejects(cluster.stopRPC('rpc'), { code: 'RPC_WORKER_MISMATCH' }) }
  finally { await writeFile(statePath, JSON.stringify({ ...saved, rpcDevice: undefined, rpcServerPath: undefined })) }
  // The original proc identity still allows an explicit stop after upgrading
  // from a legacy agent, but cannot attest to a device for reuse.
  await assert.rejects(cluster.startRPC('rpc', { device: 'CPU' }), { code: 'RPC_DEVICE_CONFLICT' })
  assert.equal(cluster.list()[1].rpcWorker.pid, started.pid)
  assert.equal(cluster.list()[1].rpcWorker.device, null)
  assert.equal((await cluster.stopRPC('rpc')).status, 'stopped')
  assert.equal((await cluster.probe('rpc')).node.rpcWorker.status, 'stopped')
  await assert.rejects(cluster.startRPC('rpc', { device: '--device' }), { code: 'INVALID_RPC_DEVICE' })
  await assert.rejects(cluster.startRPC('rpc', { device: 'Vulkan9' }), { code: 'RPC_DEVICE_UNVERIFIED' })
  assert.equal((await cluster.startRPC('rpc', { device: 'Vulkan0' })).device, 'Vulkan0')
  assert.equal((await cluster.stopRPC('rpc')).status, 'stopped')
  const unrelated = createTCPServer(socket => socket.end())
  unrelated.listen({ host: '::1', port, ipv6Only: true }); await once(unrelated, 'listening')
  t.after(() => new Promise(done => unrelated.close(done)))
  await assert.rejects(cluster.startRPC('rpc', { device: 'CPU' }), /端口已被其他进程/)
  assert.equal((await cluster.stopRPC('rpc')).status, 'stopped')
  assert.equal(unrelated.listening, true)
  cluster.upsert({ id: 'rpc', rpcEndpoint: '127.0.0.1:50052' })
  await assert.rejects(cluster.startRPC('rpc', { device: 'CPU' }), /IPv6/)
  const v4 = createTCPServer()
  v4.listen({ host: '127.0.0.1', port: 0 }); await once(v4, 'listening')
  const endpoint = `127.0.0.1:${v4.address().port}`
  await new Promise(done => v4.close(done))
  for (const addressFamily of ['ipv4', 'auto']) {
    cluster.upsert({ id: 'rpc', host: '127.0.0.1', addressFamily, rpcEndpoint: endpoint })
    const worker = await cluster.startRPC('rpc')
    assert.equal(worker.status, 'running')
    assert.equal(worker.device, 'CPU')
    assert.equal(worker.endpoint, endpoint)
    assert.equal((await cluster.stopRPC('rpc')).status, 'stopped')
  }
  assert.equal(unrelated.listening, true)
  for (const rpcEndpoint of ['0.0.0.0:50052', '[0:0:0:0:0:0:0:0]:50052', '[::ffff:127.0.0.1]:50052']) {
    cluster.upsert({ id: 'rpc', rpcEndpoint })
    await assert.rejects(cluster.startRPC('rpc'), { code: 'INVALID_RPC_ENDPOINT' })
  }
})

test('a late hardware probe cannot replace a newer RPC lifecycle result', async () => {
  let finishProbe
  const runner = async invocation => {
    const request = JSON.parse(invocation.input)
    if (request.action === 'probe') return new Promise(done => { finishProbe = done })
    return { stdout: JSON.stringify({ ok: true, status: 'running', pid: 12345 }) }
  }
  const cluster = new ClusterManager({ store: store(), sshRunner: runner })
  cluster.upsert({ id: 'rpc', kind: 'ssh', host: '::1', agentPath: '/explicit/agent.mjs', remoteRoot: '/explicit/root', rpcServerPath: '/explicit/worker', rpcEndpoint: '[::1]:50052' })
  const probing = cluster.probe('rpc')
  await cluster.startRPC('rpc')
  finishProbe({ stdout: JSON.stringify({ ok: true, hardware: { physicalNodeId: 'explicit-node', architecture: 'arm64', memoryKind: 'unified', memoryTotalBytes: 128, memoryAvailableBytes: 64 }, rpcWorker: { status: 'stopped', pid: null } }) })
  await probing
  assert.equal(cluster.list()[1].rpcWorker.status, 'running')
  assert.equal(cluster.list()[1].rpcWorker.pid, 12345)
})

test('RPC metadata remains gated until the actual runtime capability is verified', () => {
  const cluster = new ClusterManager({ store: store() })
  cluster.upsert({ id: 'demo-peer-b', baseURL: 'http://[::1]:8000', rpcEndpoint: '[::1]:50052' })
  assert.throws(() => cluster.rpcArguments(['demo-peer-b']), /尚未验证/)
  cluster.rpc.clientSupported = true
  assert.deepEqual(cluster.rpcArguments(['demo-peer-b']), ['--rpc', '[::1]:50052'])
  assert.throws(() => cluster.rpcArguments(['demo-peer-b', 'demo-peer-b']), /不重复/)
  assert.equal(cluster.list()[1].capabilities.rpcConfigured, true)
  assert.equal(cluster.summary().ninferCrossHost, false)
})

test('RPC uses a fresh remote UUID and a narrowed mask for introspection and launch', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ninfer-cluster-test-'))
  const worker = join(directory, 'rpc-server'), smi = join(directory, 'nvidia-smi')
  const a = 'GPU-aaaaaaaa-0000-0000-0000-000000000001', b = 'GPU-bbbbbbbb-0000-0000-0000-000000000002'
  const env = { PATH: directory, CUDA_VISIBLE_DEVICES: a + ',' + b, CARDS: a + ',' + b, TARGET: b }
  await writeFile(smi, '#!' + process.execPath + '\n' + `
for (const [i, uuid] of process.env.CARDS.split(',').entries()) {
  console.log('NVIDIA Fixture, ' + uuid + ', 550, 8192, 2048, 39, 11, ' + i + ', 00000000:00:00.0, 20, 6144')
}`, { mode: 0o700 })
  await writeFile(worker, '#!' + process.execPath + '\n' + `
if (process.env.CUDA_VISIBLE_DEVICES !== process.env.TARGET) process.exit(2)
if (process.argv.includes('--help')) { console.log('--host --port --device --threads --list-devices'); process.exit(0) }
if (process.argv.includes('--list-devices')) { console.log(process.env.DEVICES || 'CUDA0: test device'); process.exit(0) }
const value = key => process.argv[process.argv.indexOf(key) + 1]
if (value('--device') !== 'CUDA0') process.exit(3)
import('node:net').then(({createServer}) => createServer(s => s.end()).listen({host:value('--host'), port:Number(value('--port'))}))
`, { mode: 0o700 })
  const socket = createTCPServer(); socket.listen({ host: '127.0.0.1', port: 0 }); await once(socket, 'listening')
  const rpcEndpoint = '127.0.0.1:' + socket.address().port; await new Promise(done => socket.close(done))
  const requests = []
  const cluster = new ClusterManager({ store: store(), sshRunner: invocation => new Promise((done, fail) => {
    requests.push(JSON.parse(invocation.input))
    const child = spawn(process.execPath, [agentPath], { env, timeout: 8000 })
    let stdout = '', stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk }); child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', fail); child.on('close', code => code === 0 ? done({stdout,stderr}) : fail(new Error(stderr)))
    child.stdin.end(invocation.input)
  }) })
  cluster.upsert({ id:'rpc', kind:'ssh', host:'127.0.0.1', addressFamily:'ipv4', agentPath, remoteRoot:directory, rpcServerPath:worker, rpcEndpoint })
  t.after(async () => { await cluster.stopRPC('rpc'); await cluster.close(); await clearPrivateDirectory(directory) })
  const snapshot = (await cluster.probe('rpc')).node
  assert.equal(snapshot.capabilities.rpcCudaUuid, true)
  assert.deepEqual(snapshot.rpcCudaDevices.map(card => card.uuid), [a, b])
  env.CARDS = a
  await assert.rejects(cluster.startRPC('rpc', {device:b}), {code:'DEVICE_BINDING_UNAVAILABLE'})
  env.CARDS = [b, a, b].join(',')
  await assert.rejects(cluster.startRPC('rpc', {device:b}), {code:'DEVICE_BINDING_UNAVAILABLE'})
  env.CARDS = b + ',' + a
  for (const mask of [a, '', '0,1']) {
    env.CUDA_VISIBLE_DEVICES = mask
    await assert.rejects(cluster.startRPC('rpc', {device:b}), {code:'DEVICE_BINDING_CONFLICT'})
  }
  env.CUDA_VISIBLE_DEVICES = a + ',' + b
  for (const devices of ['CPU', 'CUDA0: first\nCUDA1: second']) {
    env.DEVICES = devices
    await assert.rejects(cluster.startRPC('rpc', {device:b}), {code:'RPC_DEVICE_UNVERIFIED'})
  }
  delete env.DEVICES
  const result = await cluster.startRPC('rpc', {device:b})
  assert.equal(result.device, b)
  assert.equal((await cluster.startRPC('rpc', {device:b})).pid, result.pid)
  await assert.rejects(cluster.startRPC('rpc', {device:'CUDA0'}), {code:'RPC_DEVICE_CONFLICT'})
  await assert.rejects(cluster.startRPC('rpc', {device:a}), {code:'RPC_DEVICE_CONFLICT'})
  const running = (await cluster.probe('rpc')).node.rpcWorker
  assert.equal(running.pid, result.pid); assert.equal(running.device, b)
  assert.equal(requests.filter(row => row.action === 'start-rpc').every(row => row.rpcDevice === 'CUDA0'), true)
  assert.equal((await cluster.stopRPC('rpc')).device, null)
})

test('legacy RPC starts do not fabricate a device and downgrade never receives a UUID', async () => {
  const uuid = 'GPU-fedcba98-7654-3210-0000-000000000001', rpcEndpoint = 'peer:5555', requests = []
  let device
  const cluster = new ClusterManager({store:store(), sshRunner:async ({input}) => {
    const request = JSON.parse(input); requests.push(request)
    const status = { status:'running', pid:12345, device }
    return {stdout:JSON.stringify({ok:true, id:'rpc:' + rpcEndpoint, agentVersion:2, ...(request.action === 'probe'
      ? {hardware:{gpus:[]}, rpcWorker:status, rpcCudaUuid:true, rpcCudaUuids:[]} : status)})}
  }})
  cluster.upsert({id:'peer', kind:'ssh', host:'peer', agentPath:'/agent.mjs', remoteRoot:'/srv/root', rpcServerPath:'/rpc', rpcEndpoint})
  assert.equal((await cluster.startRPC('peer', {device:'Vulkan0'})).device, null)
  assert.equal((await cluster.probe('peer')).node.rpcWorker.device, null)
  await assert.rejects(cluster.startRPC('peer', {device:uuid}), {code:'SSH_AGENT_UPGRADE_REQUIRED'})
  assert.equal(cluster.list()[1].capabilities.rpcCudaUuid, false)
  assert.equal(cluster.list()[1].rpcWorker.pid, 12345)
  await assert.rejects(cluster.startRPC('peer', {device:'GPU-fedd'}), {code:'INVALID_RPC_DEVICE'})
  assert.deepEqual(requests.map(req => req.action), ['start-rpc','probe','status-rpc'])
  assert.ok(!JSON.stringify(requests).includes(uuid))
  device = 'CPU'
  await assert.rejects(cluster.startRPC('peer', {device:'CUDA0'}), {code:'RPC_DEVICE_CONFLICT'})
  assert.equal(cluster.list()[1].rpcWorker.device, 'CPU')
  await cluster.close()
})
