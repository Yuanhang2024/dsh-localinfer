import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createTestCertificate } from './support/loopback-certificate.mjs'

const installedPackageRoot = process.env.LOCALINFER_PORTABLE_PACKAGE_ROOT
if (installedPackageRoot !== undefined) {
  assert(isAbsolute(installedPackageRoot), 'The installed LocalInfer package root must be absolute.')
}
const [config, inference, runtime, library, publication] = await Promise.all([
  'config.js', 'gateway.js', 'manager.js', 'library.js', 'published-api.js',
].map(file => {
  const url = installedPackageRoot === undefined
    ? new URL(`../lib/${file}`, import.meta.url)
    : pathToFileURL(join(installedPackageRoot, 'lib', file))
  return import(url.href)
}))
const { ConfigStore } = config
const { InferenceGateway } = inference
const { NinferManager } = runtime

function fixture(t, options) {
  const parent = realpathSync(tmpdir())
  const directory = mkdtempSync(join(parent, 'localinfer-portable-'))
  const store = new ConfigStore({ dataDir: directory })
  const manager = new NinferManager({ store })
  const gateway = new InferenceGateway(manager, options)
  t.after(async () => {
    await gateway.close()
    await manager.close()
    assert.equal(realpathSync(directory), directory)
    assert.equal(dirname(directory), parent)
    rmSync(directory, { recursive: true })
  })
  return { store, manager, gateway }
}

function faultyIPv6(attempts, code) {
  return handler => {
    const server = createServer(handler)
    const listen = server.listen.bind(server)
    server.listen = options => {
      attempts.push(options)
      if (options.host === '::1') {
        queueMicrotask(() => server.emit('error', Object.assign(new Error('Fixture bind failure'), { code })))
        return server
      }
      return listen(options)
    }
    return server
  }
}

test('a fresh workspace exposes an empty authenticated model catalog on loopback', async t => {
  const { store, manager, gateway } = fixture(t)
  assert.deepEqual(store.value.models, [])
  assert.deepEqual(store.value.archivedModels, [])
  assert.deepEqual(store.value.runtimes, [])
  assert.deepEqual(store.value.nodes.map(node => [node.id, node.kind]), [['local', 'local']])
  assert.deepEqual(store.value.deploymentLaunchProfiles ?? {}, {})
  for (const key of ['pinnedModelIds', 'modelRoots', 'hiddenBackends', 'recommendationSources']) {
    assert.deepEqual(store.value.settings[key], [])
  }
  assert.deepEqual(manager.loadedCatalog(), [])
  await gateway.listen()
  assert(['::1', '127.0.0.1'].includes(gateway.host))
  assert(gateway.port > 0)
  const rejected = await fetch(gateway.baseURL + '/models')
  assert.equal(rejected.status, 401)
  await rejected.text()
  const models = await fetch(gateway.baseURL + '/models', { headers: { authorization: 'Bearer ' + store.token } })
  assert.equal(models.status, 200)
  assert.deepEqual((await models.json()).data, [])
})

test('the model directory finder resolves GPT4All cache layouts on each desktop platform', async t => {
  const { store } = fixture(t)
  const home = join(store.dataDir, 'fixture home')
  const localAppData = join(store.dataDir, 'redirected app data')
  const layouts = [
    { platform: 'linux', dataHome: join(home, '.local', 'share'), env: {} },
    { platform: 'darwin', dataHome: join(home, 'Library', 'Application Support'), env: {} },
    { platform: 'win32', dataHome: join(home, 'AppData', 'Local'), env: {} },
    { platform: 'win32', dataHome: localAppData, env: { LOCALAPPDATA: localAppData } },
  ]
  for (const { platform, dataHome, env } of layouts) {
    const cache = join(dataHome, 'nomic.ai', 'GPT4All')
    mkdirSync(cache, { recursive: true })
    assert.deepEqual(await library.discoverLibraryRoots({ home, env, platform }), [
      { source: 'gpt4all', path: realpathSync(cache) },
    ])
  }
})

test('an IPv4-only host can connect and stream from an existing endpoint with no engine installed', async t => {
  const attempts = []
  const { store, manager, gateway } = fixture(t, { serverFactory: faultyIPv6(attempts, 'EAFNOSUPPORT') })
  const seen = []
  const endpoint = createServer(async (request, response) => {
    seen.push({ route: request.url, authorization: request.headers.authorization })
    if (request.url === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ data: [{ id: 'socket-fixture' }] }))
      return
    }
    let body = ''
    for await (const chunk of request) body += chunk
    seen.at(-1).model = JSON.parse(body).model
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write('data: {"choices":[{"delta":{"content":"ready"}}]}\n\n')
    response.end('data: [DONE]\n\n')
  })
  t.after(() => {
    endpoint.closeAllConnections()
    return new Promise(resolve => endpoint.close(resolve))
  })
  await new Promise((resolve, reject) => {
    endpoint.once('error', reject)
    endpoint.listen(0, '127.0.0.1', resolve)
  })
  const upstream = `http://127.0.0.1:${endpoint.address().port}/v1`
  await gateway.listen()
  assert.deepEqual(attempts, [{ host: '::1', port: 0, ipv6Only: true }, { host: '127.0.0.1', port: 0 }])
  assert.equal(gateway.host, '127.0.0.1')
  assert.equal(gateway.baseURL, `http://127.0.0.1:${gateway.port}/v1`)
  const { id, model } = await manager.importEndpoint({ baseUrl: upstream, apiKey: 'fixture-endpoint-key' })
  assert.equal(model.engineType, 'openai-compatible')
  assert.equal(model.remoteModelId, 'socket-fixture')
  assert.equal(model.apiKey, undefined)
  await manager.start(id)
  const response = await fetch(gateway.baseURL + '/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + store.token },
    body: JSON.stringify({ model: id, stream: true, messages: [{ role: 'user', content: 'ping' }] }),
  })
  assert.equal(response.status, 200)
  const stream = await response.text()
  assert.match(stream, /ready/)
  assert.match(stream, /\[DONE\]/)
  assert.deepEqual(seen.at(-1), { route: '/v1/chat/completions', authorization: 'Bearer fixture-endpoint-key', model: 'socket-fixture' })
  assert.equal(manager.loadedCatalog()[0].processOwned, false)
  assert.deepEqual(store.value.runtimes, [])
  await manager.stop(id)
  assert(endpoint.listening)
})

function writeFixtureWeights(path) {
  const directory = Buffer.from(JSON.stringify({
    components: { text: { config: { max_position_embeddings: 4096 } } },
    files: [{ payload_bytes: 4 }],
    objects: [{ id: 'weight', kind: 'tensor', offset: 0, bytes: 4, shape: [1], format: 'f32' }],
    bindings: { 'text/token_embedding': { object: 'weight' } },
  }))
  const artifact = Buffer.alloc(4100)
  Buffer.from([78, 73, 78, 70, 69, 82, 0, 3]).copy(artifact)
  artifact.writeBigUInt64LE(BigInt(directory.length), 8)
  directory.copy(artifact, 32)
  writeFileSync(path, artifact, { flag: 'wx' })
}

test('scanning registers a batch on distinct ports when the former default is occupied', async t => {
  const { store, manager } = fixture(t)
  const signal = AbortSignal.any([t.signal, AbortSignal.timeout(5000)])
  const host = '127.0.0.1'
  const formerDefault = 19000
  const occupant = createServer((_request, response) => response.end('existing service'))
  t.after(() => {
    if (!occupant.listening) return
    const closed = new Promise((resolve, reject) => occupant.close(error => error ? reject(error) : resolve()))
    occupant.closeAllConnections()
    return closed
  })
  occupant.listen({ host, port: formerDefault })
  try {
    await once(occupant, 'listening', { signal })
  } catch (error) {
    if (!['EADDRINUSE', 'EACCES'].includes(error.code)) throw error
  }

  const directory = join(store.dataDir, 'model weights')
  mkdirSync(directory)
  const paths = [join(directory, 'first.ninfer'), join(directory, 'second.ninfer')]
  for (const path of paths) writeFixtureWeights(path)
  const revision = store.value.revision
  const preview = await manager.scan({ roots: [directory], register: false, signal })
  assert.equal(preview.counts.registerable, 2)
  assert.equal(preview.revision, revision)
  assert.deepEqual(store.value.models, [])

  const scan = await manager.scan({ roots: [directory], register: true, signal })
  assert.equal(scan.counts.registered, 2)
  assert.equal(scan.revision, revision + 1)
  const { models } = new ConfigStore({ dataDir: store.dataDir }).value
  assert.deepEqual(models.map(model => model.artifactPath).sort(), paths)
  const ports = models.map(model => model.port)
  assert.equal(new Set(ports).size, 2)
  assert(ports.every(port => port >= 1024 && port <= 65535 && port !== formerDefault))
  assert(models.every(model => model.enabled === false))
  assert.equal(manager.runtime.size, 0)
  assert.deepEqual((await manager.scan({ roots: [directory], signal })).added, [])
  assert.equal(store.value.revision, revision + 1)
  if (occupant.listening) {
    const response = await fetch(`http://${host}:${formerDefault}`, { signal })
    assert.equal(await response.text(), 'existing service')
  }
  t.diagnostic(`Batch registration saved two distinct ports while ${host}:${formerDefault} was occupied or reserved.`)
})

test('a managed fixture process serves a streamed request and exits on stop', async t => {
  const { store, manager, gateway } = fixture(t)
  const signal = AbortSignal.any([t.signal, AbortSignal.timeout(10000)])
  store.update(config => { config.settings.startupTimeoutMs = 5000 })
  await gateway.listen()

  const defaultPort = 19000
  const occupant = createServer(socket => socket.end('existing service'))
  t.after(() => occupant.listening && new Promise((resolve, reject) => occupant.close(error => error ? reject(error) : resolve())))
  occupant.listen({ host: gateway.host, port: defaultPort })
  try {
    await once(occupant, 'listening', { signal })
  } catch (error) {
    if (!['EADDRINUSE', 'EACCES'].includes(error.code)) throw error
  }

  const modelPath = join(store.dataDir, 'fixture weights.ninfer')
  writeFixtureWeights(modelPath)

  const engine = fileURLToPath(new URL('./fixtures/engine.mjs', import.meta.url))
  const command = manager.command.bind(manager)
  // Invoke the fixture with Node so the launcher works on Windows too.
  t.mock.method(manager, 'command', (model, options) => {
    const launch = command(model, options)
    return { ...launch, args: [engine, ...launch.args], modelIndex: launch.modelIndex + 1, keyIndex: launch.keyIndex + 1 }
  })

  const { id, model } = await manager.importLocalModel({
    id: 'portable-managed', engineType: 'ninfer', enginePath: process.execPath,
    modelPath, options: { host: gateway.host },
  })
  const { port } = model
  assert(Number.isInteger(port) && port >= 1024 && port <= 65535)
  assert.notEqual(port, defaultPort)
  assert.equal(new ConfigStore({ dataDir: store.dataDir }).value.models.find(row => row.id === id).port, port)
  assert.equal((await manager.start(id)).status, 'starting')
  const state = manager.entry(id)
  const child = state.child
  assert(Number.isInteger(child?.pid) && child.pid > 0 && child.pid !== process.pid)
  await manager.ensureRunning(id, signal)
  assert.equal(state.child, child)
  assert.equal(state.loadedModel.port, port)
  assert.equal(manager.loadedCatalog().find(model => model.id === id)?.processOwned, true)

  const response = await fetch(gateway.baseURL + '/chat/completions', {
    method: 'POST', signal, headers: { authorization: 'Bearer ' + store.token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: id, stream: true, messages: [{ role: 'user', content: 'portable fixture' }] }),
  })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /^text\/event-stream/)
  assert.match(await response.text(), /"content":"42".*data: \[DONE\]/s)

  const denied = await fetch(manager.inferenceTarget(state.loadedModel).baseURL + '/v1/models', {
    signal, headers: { authorization: 'Bearer ' + store.token },
  })
  assert.equal(denied.status, 401)
  await denied.text()

  assert.equal((await manager.stop(id)).status, 'stopped')
  assert(child.exitCode !== null || child.signalCode !== null)
  assert.equal(state.child, null)
  assert.deepEqual(manager.loadedCatalog(), [])
  const connection = createConnection({ host: gateway.host, port })
  try {
    await assert.rejects(once(connection, 'connect', { signal }), { code: 'ECONNREFUSED' })
  } finally {
    connection.destroy()
  }
  t.diagnostic(`The managed fixture used ${gateway.host} port ${port} with port ${defaultPort} occupied or reserved, served SSE, and closed its port on stop.`)
})

test('the portable package serves authenticated HTTPS on the available loopback family', async t => {
  const { store, manager, gateway } = fixture(t)
  const { PublishedInferenceGateway } = publication
  const published = new PublishedInferenceGateway({ manager })
  t.after(() => published.close())
  await gateway.listen()
  const host = gateway.host
  const authority = host === '::1' ? '[::1]' : host
  const signal = AbortSignal.any([t.signal, AbortSignal.timeout(10000)])

  const engineKey = 'portable-https-upstream-fixture'
  const engineModel = 'upstream-model'
  const requests = []
  const upstream = createServer((request, response) => {
    requests.push({ path: request.url, authorization: request.headers.authorization })
    if (request.headers.authorization !== 'Bearer ' + engineKey) return response.writeHead(401).end()
    if (request.url !== '/v1/models') return response.writeHead(404).end()
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: engineModel }] }))
  })
  t.after(() => {
    const closed = new Promise((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()))
    upstream.closeAllConnections()
    return closed
  })
  upstream.listen({ host, port: 0 })
  await once(upstream, 'listening', { signal })
  const id = 'portable-https', replacementId = 'portable-https-replacement'
  const baseUrl = `http://${authority}:${upstream.address().port}/v1`
  for (const modelId of [id, replacementId]) {
    await manager.importEndpoint({ id: modelId, baseUrl, apiKey: engineKey })
    await manager.start(modelId)
  }
  const contacts = requests.length

  const { certificate, key } = createTestCertificate()
  const certPath = join(store.dataDir, 'loopback certificate.pem')
  const keyPath = join(store.dataDir, 'loopback key.pem')
  writeFileSync(certPath, certificate, { flag: 'wx', mode: 0o600 })
  writeFileSync(keyPath, key, { flag: 'wx', mode: 0o600 })
  const { publishedApi, apiKey } = await published.start({ host, port: 0, modelIds: [id], certPath, keyPath })
  assert.equal(publishedApi.baseURL, `https://${authority}:${publishedApi.port}/v1`)
  assert.notEqual(apiKey, engineKey)
  assert.notEqual(apiKey, store.token)

  const get = (path, bearer, ca = certificate) => new Promise((resolve, reject) => {
    const request = httpsRequest(publishedApi.baseURL + path, {
      ca, agent: false, rejectUnauthorized: true, signal,
      headers: bearer ? { authorization: 'Bearer ' + bearer } : {},
    }, response => {
      const { authorized } = response.socket
      let body = ''
      response.setEncoding('utf8')
      response.on('data', chunk => { body += chunk })
      response.once('error', reject)
      response.once('end', () => resolve({ status: response.statusCode, authorized, body }))
    })
    request.once('error', reject)
    request.end()
  })
  await assert.rejects(get('/models', null, []), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' })
  assert.equal((await get('/models', null)).status, 401)
  assert.equal((await get('/models', store.token)).status, 401)
  const listing = await get('/models', apiKey)
  assert.equal(listing.authorized, true)
  assert.equal(listing.status, 200)
  const models = JSON.parse(listing.body).data
  assert.deepEqual(models.map(model => model.id), [id])
  const detail = await get(`/models/${id}`, apiKey)
  assert.equal(detail.status, 200)
  assert.deepEqual(JSON.parse(detail.body), models[0])
  const changed = await published.updateModels(publishedApi.sessionId, publishedApi.modelRevision, [replacementId])
  assert.equal(changed.apiKey, undefined)
  assert.equal(changed.publishedApi.baseURL, publishedApi.baseURL)
  assert.equal(changed.publishedApi.sessionId, publishedApi.sessionId)
  assert.equal((await get(`/models/${id}`, apiKey)).status, 404)
  const replacement = await get(`/models/${replacementId}`, apiKey)
  assert.equal(replacement.status, 200)
  assert.equal(JSON.parse(replacement.body).id, replacementId)
  assert.equal(requests.length, contacts, 'Model metadata lookups must use the publication catalog.')

  await published.stop(publishedApi.sessionId)
  await assert.rejects(get('/models', apiKey), { code: 'ECONNREFUSED' })
  t.diagnostic(`Authenticated HTTPS and listener shutdown verified on ${host}.`)
})

test('a port conflict does not change the requested gateway family', async t => {
  const attempts = []
  const { gateway } = fixture(t, { serverFactory: faultyIPv6(attempts, 'EADDRINUSE') })
  await assert.rejects(gateway.listen(), { code: 'EADDRINUSE' })
  assert.deepEqual(attempts, [{ host: '::1', port: 0, ipv6Only: true }])
  assert.equal(gateway.port, null)
})
