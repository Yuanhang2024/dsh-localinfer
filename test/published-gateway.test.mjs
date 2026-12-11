import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { ConfigStore } from '../lib/config.js'
import { InferenceGateway, makePublishedInferenceHandler } from '../lib/gateway.js'
import { NinferManager } from '../lib/manager.js'
import { PublishedInferenceGateway } from '../lib/published-api.js'

const publicKey = 'fixture-published-key'
const upstreamKey = 'fixture-upstream-key'

async function listen(t, handler) {
  const server = createServer((request, response) => {
    Promise.resolve(handler(request, response)).catch(() => response.destroy())
  })
  t.after(() => {
    server.closeAllConnections()
    return new Promise(resolve => server.close(resolve))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return `http://127.0.0.1:${server.address().port}`
}

async function fixture(t, { serveHandler = true, pauseStream } = {}) {
  const parent = realpathSync(tmpdir())
  const directory = mkdtempSync(join(parent, 'localinfer-published-gateway-'))
  const store = new ConfigStore({ dataDir: directory })
  const manager = new NinferManager({ store })
  t.after(async () => {
    await manager.close()
    assert.equal(realpathSync(directory), directory)
    assert.equal(dirname(directory), parent)
    rmSync(directory, { recursive: true })
  })
  let replyStatus = 200
  let replyHeaders = {}
  const requests = []
  const upstream = await listen(t, async (request, response) => {
    const entry = { path: request.url, headers: request.headers }
    requests.push(entry)
    if (request.headers.authorization !== 'Bearer ' + upstreamKey) {
      response.writeHead(401).end()
      return
    }
    if (request.url === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ data: [{ id: 'model-served-by-engine' }] }))
      return
    }
    let raw = ''
    for await (const chunk of request) raw += chunk.toString()
    entry.body = JSON.parse(raw)
    if (replyStatus !== 200) {
      response.writeHead(replyStatus, { 'content-type': 'application/json', ...replyHeaders })
      response.end(JSON.stringify({ error: { message: upstreamKey } }))
      return
    }
    if (request.url === '/v1/embeddings') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ object: 'list', model: entry.body.model, data: [{ object: 'embedding', index: 0, embedding: [0.25, -0.75] }] }))
      return
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write('data: {"choices":[{"delta":{"content":"ready"}}]}\n\n')
    if (pauseStream) await pauseStream
    response.end('data: [DONE]\n\n')
  })
  for (const id of ['shared', 'private']) {
    await manager.importEndpoint({ id, baseUrl: upstream, apiKey: upstreamKey })
    await manager.start(id)
  }
  const published = serveHandler ? await listen(t, makePublishedInferenceHandler(manager, { apiKey: publicKey, modelIds: ['shared'] })) : null
  return { published, manager, store, directory, localKey: store.token, requests,
    setReplyStatus(status, headers = {}) { replyStatus = status; replyHeaders = headers },
  }
}

function sendTo(origin, route, { key = publicKey, body, headers = {} } = {}) {
  return fetch(origin + route, {
    method: body === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(5000), headers: {
      ...(key ? { authorization: 'Bearer ' + key } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

test('the published handler has its own key and exposes only loaded allowlisted models', async t => {
  const { published, manager, localKey, requests } = await fixture(t)
  const before = requests.length
  for (const key of [null, localKey]) {
    const unauthenticated = await sendTo(published, '/v1/models', { key })
    assert.equal(unauthenticated.status, 401)
    await unauthenticated.text()
  }
  const noKey = await sendTo(published, '/v1/health', { key: null })
  assert.equal(noKey.status, 401)
  assert.equal((await noKey.json()).error.code, 'AUTH_REQUIRED')
  const listed = await sendTo(published, '/v1/models')
  assert.deepEqual((await listed.json()).data.map(row => row.id), ['shared'])
  const health = await sendTo(published, '/v1/health')
  assert.equal(health.status, 200)
  assert.equal(health.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await health.json(), { status: 'ready', availableModelCount: 1, publishedModelCount: 1 })
  const management = await sendTo(published, '/plugins/dsh-localinfer/status')
  assert.equal(management.status, 404)
  await management.text()
  const forbidden = await sendTo(published, '/v1/chat/completions', { body: { model: 'private' } })
  assert.equal(forbidden.status, 404)
  await forbidden.text()
  for (const url of ['https://provider.invalid/photo', 'file:///fixture/blocked', '//provider.invalid/image']) {
    const unsupported = await sendTo(published, '/v1/chat/completions', {
      body: { model: 'shared', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url } }] }] },
    })
    assert.equal(unsupported.status, 400)
    assert.equal((await unsupported.json()).error.code, 'EXTERNAL_MEDIA_BLOCKED')
  }
  assert.equal(requests.length, before)

  await manager.stop('shared')
  const stopped = await sendTo(published, '/v1/chat/completions', { body: { model: 'shared' } })
  assert.equal(stopped.status, 409)
  assert.equal((await stopped.json()).error.code, 'MODEL_NOT_LOADED')
  assert.equal(manager.entry('shared').status, 'stopped')
  assert.equal(requests.length, before)
  const remaining = await sendTo(published, '/v1/models')
  assert.deepEqual((await remaining.json()).data, [])
  const unavailable = await sendTo(published, '/v1/health')
  assert.equal(unavailable.status, 503)
  assert.deepEqual(await unavailable.json(), { status: 'unavailable', availableModelCount: 0, publishedModelCount: 1 })
  assert.equal(manager.entry('private').status, 'running')
  assert.equal(requests.length, before)
})

test('published model lookup returns the catalog object only for an available approved ID', async t => {
  const { published, manager, localKey, requests } = await fixture(t)
  const before = requests.length
  const catalog = await sendTo(published, '/v1/models')
  const [model] = (await catalog.json()).data
  assert.deepEqual(model, { object: 'model', id: 'shared', created: 0, owned_by: 'localinfer', name: 'model-served-by-engine' })
  for (const path of ['/v1/models/shared', '/v1/models/%73hared']) {
    const reply = await sendTo(published, path)
    assert.equal(reply.status, 200)
    assert.deepEqual(await reply.json(), model)
  }
  for (const key of [null, localKey]) {
    const denied = await sendTo(published, '/v1/models/shared', { key })
    assert.equal(denied.status, 401)
    await denied.text()
  }
  for (const id of ['private', 'model-served-by-engine', 'missing', 'shared/extra', 'shared%2Fextra', '%zz']) {
    const missing = await sendTo(published, '/v1/models/' + id)
    assert.equal(missing.status, 404)
    assert.equal((await missing.json()).error.code, 'NOT_FOUND')
  }
  await manager.stop('shared')
  const stopped = await sendTo(published, '/v1/models/shared')
  assert.equal(stopped.status, 404)
  await stopped.text()
  assert.equal(requests.length, before)
})

test('the published handler streams authorized requests without forwarding the public key', async t => {
  const { published, manager, requests, setReplyStatus } = await fixture(t)
  const input = { model: 'shared', stream: true, messages: [{ role: 'user', content: 'ping' }] }
  const result = await sendTo(published, '/v1/chat/completions', {
    body: input, headers: { 'x-dsh-localinfer-effort': 'not-an-admin-option', 'x-ninfer-draft-session': 'not-an-admin-session' },
  })
  assert.equal(result.status, 200)
  assert.match(result.headers.get('content-type'), /^text\/event-stream/)
  const stream = await result.text()
  assert.match(stream, /ready/)
  assert.match(stream, /\[DONE\]/)
  const forwarded = requests.at(-1)
  assert.equal(forwarded.body.model, 'model-served-by-engine')
  assert.equal(forwarded.headers.authorization, 'Bearer ' + upstreamKey)
  assert.equal(forwarded.headers['x-ninfer-draft-session'], undefined)
  assert.equal(manager.entry('shared').inflight, 0)

  setReplyStatus(400)
  const rejected = await sendTo(published, '/v1/chat/completions', { body: input })
  assert.equal(rejected.status, 400)
  assert.doesNotMatch(await rejected.text(), new RegExp(upstreamKey))
  manager.configure('shared', { enabled: false })
  const disabled = await sendTo(published, '/v1/chat/completions', { body: input })
  assert.equal(disabled.status, 404)
  await disabled.text()
})

test('local and published embeddings preserve input and use the approved upstream model', async t => {
  const { published, manager, localKey, requests } = await fixture(t)
  const local = new InferenceGateway(manager)
  t.after(() => local.close())
  await local.listen()
  const input = { model: 'shared', input: ['fixture text'], dimensions: 2, encoding_format: 'float' }
  const localReply = await fetch(local.baseURL + '/embeddings', {
    method: 'POST', headers: { authorization: 'Bearer ' + localKey, 'content-type': 'application/json',
      'x-dsh-localinfer-effort': 'low', 'x-ninfer-draft-session': 'fixture-draft' },
    body: JSON.stringify(input),
  })
  const publishedReply = await sendTo(published, '/v1/embeddings', { body: input })
  for (const reply of [localReply, publishedReply]) {
    assert.equal(reply.status, 200)
    const payload = await reply.json()
    assert.deepEqual(payload.data[0].embedding, [0.25, -0.75])
  }
  const forwarded = requests.filter(entry => entry.path === '/v1/embeddings')
  assert.equal(forwarded.length, 2)
  for (const entry of forwarded) {
    assert.deepEqual(entry.body, { ...input, model: 'model-served-by-engine' })
    assert.equal(entry.headers.authorization, 'Bearer ' + upstreamKey)
    assert.equal(entry.headers['x-ninfer-draft-session'], undefined)
  }
  const before = requests.length
  const denied = await sendTo(published, '/v1/embeddings', { body: { ...input, model: 'private' } })
  assert.equal(denied.status, 404)
  await denied.text()
  await manager.stop('shared')
  const stopped = await sendTo(published, '/v1/embeddings', { body: input })
  assert.equal(stopped.status, 409)
  assert.equal((await stopped.json()).error.code, 'MODEL_NOT_LOADED')
  assert.equal(requests.length, before)
})

test('an interrupted published response releases its slot and counts as a failure', { timeout: 10000 }, async t => {
  const streamGate = Promise.withResolvers()
  const { manager } = await fixture(t, { serveHandler: false, pauseStream: streamGate.promise })
  const handler = makePublishedInferenceHandler(manager, { apiKey: publicKey, modelIds: ['shared'] })
  const settled = Promise.withResolvers()
  const published = await listen(t, async (request, response) => {
    try { await handler(request, response) } finally { settled.resolve() }
  })
  const controller = new AbortController()
  try {
    const stream = await fetch(published + '/v1/chat/completions', {
      method: 'POST',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]),
      headers: { authorization: 'Bearer ' + publicKey, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'shared', stream: true }),
    })
    assert.equal(stream.status, 200)
    const reader = stream.body.getReader()
    try { assert.equal((await reader.read()).done, false) } finally { reader.releaseLock() }
    assert.equal(handler.requestStats().active, 1)
    controller.abort()
    await settled.promise
    assert.deepEqual(handler.requestStats(), { active: 0, concurrencyLimit: 4, succeeded: 0, failed: 1, rateLimited: 0 })
    assert.equal(manager.entry('shared').inflight, 0)
  } finally {
    streamGate.resolve()
    controller.abort()
  }
})

test('the published scope follows an unchanged reconnect but excludes a replaced endpoint', async t => {
  const { published, manager } = await fixture(t)
  const input = { body: { model: 'shared', stream: true } }
  const replacementKey = 'fixture-replacement-key'
  let replacementCalls = 0
  const replacement = await listen(t, (request, response) => {
    replacementCalls++
    if (request.headers.authorization !== 'Bearer ' + replacementKey) return response.writeHead(401).end()
    return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'model-served-by-engine' }] }))
  })
  const list = async () => (await (await sendTo(published, '/v1/models')).json()).data.map(model => model.id)
  await manager.stop('shared')
  await manager.start('shared')
  assert.deepEqual(await list(), ['shared'])

  manager.configure('shared', { baseUrl: replacement, apiKey: replacementKey })
  const live = await sendTo(published, '/v1/chat/completions', input)
  assert.equal(live.status, 200)
  assert.match(await live.text(), /\[DONE\]/)
  assert.equal(replacementCalls, 0)

  await manager.stop('shared')
  await manager.start('shared')
  assert.equal(replacementCalls, 1)
  assert.deepEqual(await list(), [])
  const denied = await sendTo(published, '/v1/chat/completions', input)
  assert.equal(denied.status, 404)
  assert.equal((await denied.json()).error.code, 'PUBLISHED_MODEL_CHANGED')
  assert.equal(replacementCalls, 1)
})

test('a confirmed remote process exit withdraws the published model without applying stale probes', async t => {
  const { manager, store } = await fixture(t, { serveHandler: false })
  const origin = manager.model('shared').baseUrl
  const id = 'peer-model'
  const path = '/srv/models/peer.gguf'
  store.update(config => config.models.push({
    id, name: 'Peer model', nodeId: 'peer', engineType: 'llamacpp', connectMode: 'managed',
    modelPath: path, artifactPath: path, sourcePath: path, enginePath: '/srv/runtime/llama-server', draftPath: '',
    options: {}, env: {}, extraArgs: [], port: 19080,
    remoteBinding: { connection: 'a'.repeat(64), runtimeId: 'runtime', runtimeName: 'Peer runtime', format: 'gguf', bytes: 1024,
      components: ['text'], modelRoots: ['/srv/models'], runtimeRoots: ['/srv/runtime'] },
  }))
  let pid = 7000, closedTunnels = 0, checks = 0
  const stale = Promise.withResolvers()
  let observe = async () => { throw new Error('SSH timeout fixture') }
  manager.cluster = {
    isRemote: model => model.id === id,
    routeFor: () => ({ nodeId: 'peer', baseURL: origin, remoteModelId: id, apiKey: upstreamKey,
      metadata: { kind: 'ssh', mode: 'ssh-tunnel' } }),
    async start() { return { status: 'running', pid: ++pid } },
    async stop() { return { status: 'stopped' } },
    async runtime(_model, options) { checks++; assert.equal(options.includeLogs, false); return observe() },
    async releaseStoppedTunnel() { closedTunnels++ },
  }
  await manager.start(id)
  const published = await listen(t, makePublishedInferenceHandler(manager, { apiKey: publicKey, modelIds: [id] }))
  const list = async () => (await (await sendTo(published, '/v1/models')).json()).data.map(row => row.id)
  await manager.refreshEndpoints({ force: true })
  assert.deepEqual(await list(), [id])
  assert.equal(closedTunnels, 0)
  observe = () => stale.promise
  const pending = manager.refreshEndpoints({ force: true })
  const concurrent = manager.refreshEndpoints({ force: true })
  try {
    assert.equal(checks, 2)
    await manager.stop(id)
    await manager.start(id)
  } finally {
    stale.resolve({ status: 'stopped' })
    await Promise.all([pending, concurrent])
  }
  assert.deepEqual(await list(), [id])
  assert.equal(closedTunnels, 0)
  assert.equal(manager.entry(id).remotePID, pid)

  observe = async () => ({ status: 'stopped' })
  await manager.checkIdle()
  assert.deepEqual(await list(), [])
  assert(!manager.loadedCatalog().some(row => row.id === id))
  assert.equal(closedTunnels, 1)
  assert.equal(manager.entry(id).remotePID, null)
  assert.match(manager.entry(id).lastError, /进程已停止/)
  const denied = await sendTo(published, '/v1/chat/completions', { body: { model: id } })
  assert.equal(denied.status, 409)
  assert.equal((await denied.json()).error.code, 'MODEL_NOT_LOADED')
})

test('a cluster route change cannot widen a live publication', async t => {
  const { manager, requests } = await fixture(t, { serveHandler: false })
  const model = manager.model('shared')
  let route = {
    nodeId: 'fixture-node', baseURL: model.baseUrl, remoteModelId: model.remoteModelId,
    apiKey: model.apiKey, metadata: { kind: 'endpoint', mode: 'remote-endpoint' },
  }
  manager.cluster = { isRemote: value => value.id === 'shared', routeFor: () => route }
  const published = await listen(t, makePublishedInferenceHandler(manager, { apiKey: publicKey, modelIds: ['shared'] }))
  const before = requests.length
  route = { ...route, apiKey: 'fixture-different-account' }
  const catalog = await sendTo(published, '/v1/models')
  assert.deepEqual((await catalog.json()).data, [])
  const denied = await sendTo(published, '/v1/chat/completions', { body: { model: 'shared' } })
  assert.equal(denied.status, 404)
  assert.equal((await denied.json()).error.code, 'PUBLISHED_MODEL_CHANGED')
  assert.equal(requests.length, before)
})

test('published CORS admits browser preflights without granting inference access', async t => {
  const { published: defaultPublication, manager, requests } = await fixture(t)
  const origin = 'https://[fd12::1]:8443'
  const published = await listen(t, makePublishedInferenceHandler(manager, { apiKey: publicKey, modelIds: ['shared'], allowedOrigins: [origin] }))
  const path = '/v1/chat/completions'
  const preflight = (base, route = path, headers = {}) => fetch(base + route, {
    method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'POST',
      'access-control-request-headers': 'Authorization, Content-Type, X-Stainless-Lang', ...headers },
  })
  const before = requests.length
  const allowed = await preflight(published)
  assert.equal(allowed.status, 204)
  assert.equal(allowed.headers.get('access-control-allow-origin'), origin)
  assert.equal(allowed.headers.get('access-control-allow-methods'), 'POST')
  assert.equal(allowed.headers.get('access-control-allow-headers'), 'authorization, content-type, x-stainless-lang')
  assert.equal(allowed.headers.get('access-control-allow-credentials'), null)
  assert.equal(allowed.headers.get('vary'), 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers')
  assert.equal((await preflight(published, '/v1/embeddings')).status, 204)
  for (const route of ['/v1/models/shared', '/v1/health']) {
    const getPreflight = await preflight(published, route, {
      'access-control-request-method': 'GET', 'access-control-request-headers': 'Authorization',
    })
    assert.equal(getPreflight.status, 204)
    assert.equal(getPreflight.headers.get('access-control-allow-origin'), origin)
  }
  const modelLookup = await sendTo(published, '/v1/models/shared', { headers: { origin } })
  assert.equal(modelLookup.status, 200)
  assert.equal(modelLookup.headers.get('access-control-allow-origin'), origin)
  assert.equal((await modelLookup.json()).id, 'shared')
  for (const rejected of [await preflight(defaultPublication), await preflight(published, '/plugins/dsh-localinfer/status'),
    await preflight(published, path, { origin: 'https://[fd12::1]:9443' }),
    await preflight(published, path, { origin: 'null' }),
    await preflight(published, path, { 'access-control-request-method': 'GET' }),
    await preflight(published, path, { 'access-control-request-headers': 'authorization, x-ninfer-draft-session' })]) {
    assert.equal(rejected.status, 403)
    assert.equal(rejected.headers.get('access-control-allow-origin'), null)
    assert.equal((await rejected.json()).error.code, 'CORS_NOT_ALLOWED')
  }
  const unauthorized = await sendTo(published, '/v1/models', { key: null, headers: { origin } })
  assert.equal(unauthorized.status, 401)
  assert.equal(unauthorized.headers.get('access-control-allow-origin'), origin)
  await unauthorized.text()
  assert.equal(requests.length, before)

  const inference = await sendTo(published, path, { body: { model: 'shared', stream: true }, headers: { origin } })
  assert.equal(inference.status, 200)
  assert.equal(inference.headers.get('access-control-allow-origin'), origin)
  assert.match(await inference.text(), /\[DONE\]/)
  const cli = await sendTo(published, '/v1/models')
  assert.equal(cli.headers.get('access-control-allow-origin'), null)
  assert.deepEqual((await cli.json()).data.map(model => model.id), ['shared'])
})

const openssl = spawnSync('openssl', ['version'], { stdio: 'ignore' })
const tlsTestsUnavailable = openssl.error?.code === 'ENOENT' ? 'openssl is unavailable' : false

function testCertificate(directory, host) {
  const certPath = join(directory, 'cert.pem')
  const keyPath = join(directory, 'key.pem')
  const certificate = spawnSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-nodes', '-days', '1', '-subj', '/CN=LocalInfer test',
    '-addext', `subjectAltName=IP:${host}`, '-out', certPath, '-keyout', keyPath,
  ], { stdio: 'ignore', timeout: 8000 })
  assert.equal(certificate.status, 0, 'The HTTPS fixture certificate could not be generated.')
  return { certPath, keyPath, ca: readFileSync(certPath) }
}

test('the HTTPS publication relays only validated Retry-After hints for upstream 429 responses', {
  skip: tlsTestsUnavailable,
  timeout: 15000,
}, async t => {
  const { manager, directory, setReplyStatus } = await fixture(t, { serveHandler: false })
  const host = process.env.LOCALINFER_PUBLISHED_TEST_ADDR || '::1'
  const { certPath, keyPath, ca } = testCertificate(directory, host)
  const publication = new PublishedInferenceGateway({ manager })
  const origin = 'https://fixture.localinfer.example'
  const otherOrigin = 'https://other.localinfer.example'
  try {
    const { publishedApi, apiKey } = await publication.start({ host, port: 0, modelIds: ['shared'], certPath, keyPath, allowedOrigins: [origin] })
    const send = requestOrigin => new Promise((resolve, reject) => {
      const request = httpsRequest(publishedApi.baseURL + '/embeddings', {
        ca, agent: false, method: 'POST', signal: AbortSignal.timeout(5000),
        headers: { authorization: 'Bearer ' + apiKey, 'content-type': 'application/json', origin: requestOrigin },
      }, response => {
        let body = ''
        assert.equal(response.socket.authorized, true)
        response.setEncoding('utf8')
        response.on('data', chunk => { body += chunk })
        response.once('end', () => resolve({ status: response.statusCode, headers: response.headers, body }))
        response.once('error', reject)
      })
      request.once('error', reject)
      request.end(JSON.stringify({ model: 'shared', input: 'fixture text' }))
    })
    const cases = [
      { hint: '0007', expected: '7' },
      { hint: 'Sun, 08 Nov 2026 08:49:37 GMT', expected: '7' },
      { hint: 'Sunday, 08-Nov-26 08:49:37 GMT', expected: '7' },
      { hint: 'Sun Nov  8 08:49:37 2026', expected: '7' },
      { hint: 'Sun, 08 Nov 2026 08:49:29 GMT', expected: '0' },
      { hint: '0', expected: '0' },
      { hint: '4', expected: '4', requestOrigin: otherOrigin },
      { hint: undefined },
      { hint: '1.5' },
      { hint: ['2', '3'] },
      { hint: '9007199254740992' },
      { hint: 'Sun, 31 Feb 2026 08:49:37 GMT' },
      { hint: upstreamKey },
      { hint: '4', connection: 'close, Retry-After' },
      { hint: '4', upstreamStatus: 401, status: 502 },
      { hint: '4', upstreamStatus: 503, status: 502 },
    ]
    const clock = t.mock.method(Date, 'now', () => Date.UTC(2026, 10, 8, 8, 49, 30, 500))
    try {
      for (const { hint, expected, requestOrigin = origin, connection, upstreamStatus = 429, status = 429 } of cases) {
        setReplyStatus(upstreamStatus, {
          'x-fixture-upstream': upstreamKey,
          ...(hint === undefined ? {} : { 'retry-after': hint }),
          ...(connection ? { connection } : {}),
        })
        const reply = await send(requestOrigin)
        assert.equal(reply.status, status)
        assert.equal(reply.headers['retry-after'], expected)
        assert.equal(reply.headers['access-control-allow-origin'], requestOrigin === origin ? origin : undefined)
        assert.equal(reply.headers['access-control-expose-headers'], expected !== undefined && requestOrigin === origin ? 'Retry-After' : undefined)
        assert.equal(reply.headers['x-fixture-upstream'], undefined)
        assert.equal(JSON.parse(reply.body).error.code, 'UPSTREAM_ERROR')
        assert(!reply.body.includes(upstreamKey))
      }
    } finally { clock.mock.restore() }
    const stats = publication.snapshot().requestStats
    assert.equal(stats.active, 0)
    assert.equal(stats.failed, cases.length)
    assert.equal(stats.rateLimited, 0)
    t.diagnostic(`Verified Retry-After normalization, origin checks, and upstream error handling over HTTPS on ${host}.`)
  } finally { await publication.close() }
})

test('the HTTPS publication sends JSON 413 for oversized declared and chunked requests', {
  skip: tlsTestsUnavailable,
  timeout: 15000,
}, async t => {
  const { manager, directory, requests } = await fixture(t, { serveHandler: false })
  const host = process.env.LOCALINFER_PUBLISHED_TEST_ADDR || '::1'
  const { certPath, keyPath, ca } = testCertificate(directory, host)
  const publication = new PublishedInferenceGateway({ manager })
  const origin = 'https://fixture.localinfer.example'
  const limit = 4 * 1024 * 1024
  const agent = new HttpsAgent({ ca, keepAlive: true, maxSockets: 1 })
  try {
    const { publishedApi, apiKey } = await publication.start({ host, port: 0, modelIds: ['shared'], certPath, keyPath, allowedOrigins: [origin] })
    const post = (headers, payload, leaveBodyOpen = false) => new Promise((resolve, reject) => {
      const request = httpsRequest({
        hostname: host, port: publishedApi.port, path: '/v1/embeddings', method: 'POST', agent, signal: AbortSignal.timeout(5000),
        headers: { origin, authorization: 'Bearer ' + apiKey, 'content-type': 'application/json', ...headers },
      }, response => {
        let body = ''
        const verifiedTLS = response.socket.authorized
        response.setEncoding('utf8')
        response.on('data', chunk => { body += chunk })
        response.once('end', () => resolve({ status: response.statusCode, headers: response.headers, body, verifiedTLS }))
        response.once('error', reject)
      })
      request.once('error', reject)
      if (!leaveBodyOpen) request.end(payload)
      else if (payload) request.write(payload)
      else request.flushHeaders()
    })
    const initialRequests = requests.length
    const overflow = Buffer.alloc(limit + 1, 32)
    overflow.write('{"model":"shared","input":"fixture text"}')
    const chunked = await post({ 'transfer-encoding': 'chunked' }, overflow, true)
    const declared = await post({ 'content-length': overflow.length }, undefined, true)
    for (const reply of [declared, chunked]) {
      assert.equal(reply.status, 413)
      assert.equal(reply.headers.connection, 'close')
      assert.equal(reply.headers['access-control-allow-origin'], origin)
      assert.equal(JSON.parse(reply.body).error.code, 'REQUEST_TOO_LARGE')
      assert.equal(reply.verifiedTLS, true)
    }
    assert.equal(requests.length, initialRequests)
    assert.equal(publication.snapshot().requestStats.active, 0)
    assert.equal(publication.snapshot().requestStats.failed, 2)
    const atLimit = await post({ 'transfer-encoding': 'chunked' }, overflow.subarray(0, limit))
    assert.equal(atLimit.status, 200)
    assert.deepEqual(JSON.parse(atLimit.body).data[0].embedding, [0.25, -0.75])
    assert.equal(requests.length, initialRequests + 1)
    assert.equal(publication.snapshot().requestStats.succeeded, 1)
    t.diagnostic(`Verified the 4 MiB HTTPS boundary on ${host}, with two limit failures and one subsequent successful request.`)
  } finally {
    agent.destroy()
    await publication.close()
  }
})

function observeUpload(readingBody) {
  return (manager, options) => {
    const handler = makePublishedInferenceHandler(manager, options)
    const observe = (request, response) => {
      const result = handler(request, response)
      if (request.headers['x-fixture-held-body']) readingBody.resolve()
      return result
    }
    observe.requestStats = handler.requestStats
    return observe
  }
}

function publicationRequest(baseURL, ca, apiKey, path, { body, onData, holdBody = false, agent = false } = {}) {
  const finished = Promise.withResolvers()
  const payload = body === undefined ? undefined : JSON.stringify(body)
  const request = httpsRequest(baseURL + path, {
    ca, agent, signal: AbortSignal.timeout(5000), method: payload === undefined ? 'GET' : 'POST',
    headers: { authorization: 'Bearer ' + apiKey,
      ...(payload !== undefined && { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }),
      ...(holdBody && { 'x-fixture-held-body': 'yes' }),
    },
  }, response => {
    assert.equal(response.socket.authorized, true)
    let content = ''
    response.setEncoding('utf8')
    response.on('data', chunk => { content += chunk; onData?.() })
    response.once('error', finished.reject)
    response.once('end', () => finished.resolve({ status: response.statusCode, headers: response.headers, content }))
  })
  request.once('error', finished.reject)
  finished.promise.catch(() => {})
  if (holdBody) request.flushHeaders()
  else request.end(payload)
  return { request, reply: finished.promise, completeBody: () => request.end(payload) }
}

test('a live HTTPS publication replaces its model list while admitted inference completes', {
  skip: tlsTestsUnavailable,
  timeout: 15000,
}, async t => {
  const streamGate = Promise.withResolvers(), readingBody = Promise.withResolvers()
  const { manager, directory, requests } = await fixture(t, { serveHandler: false, pauseStream: streamGate.promise })
  const host = process.env.LOCALINFER_PUBLISHED_TEST_ADDR || '::1'
  const { certPath, keyPath, ca } = testCertificate(directory, host)
  const publication = new PublishedInferenceGateway({ manager, makeHandler: observeUpload(readingBody) })
  try {
    const { publishedApi, apiKey } = await publication.start({ host, port: 0, modelIds: ['shared'], certPath, keyPath })
    const { baseURL, sessionId, modelRevision } = publishedApi
    assert.equal(publishedApi.canUpdateModels, true)
    const send = (path, options) => publicationRequest(baseURL, ca, apiKey, path, options)
    const body = { model: 'shared', stream: true }
    const admitted = Promise.withResolvers()
    const stream = send('/chat/completions', { body, onData: admitted.resolve }).reply
    stream.catch(admitted.reject)
    await admitted.promise
    const held = send('/chat/completions', { body, holdBody: true })
    held.reply.catch(readingBody.reject)
    await readingBody.promise
    const before = publication.snapshot()
    assert.equal(before.requestStats.active, 2)
    assert.equal(manager.entry('shared').inflight, 1)
    await assert.rejects(publication.updateModels(sessionId, modelRevision, ['private', 'missing']), { code: 'PUBLISHED_API_MODEL_UNAVAILABLE' })
    assert.deepEqual(publication.snapshot(), before)

    const pending = publication.updateModels(sessionId, modelRevision, ['private'])
    const stale = assert.rejects(publication.updateModels(sessionId, modelRevision, ['shared']), { code: 'PUBLISHED_API_MODELS_CHANGED', status: 409 })
    const updated = await pending
    await stale
    assert.equal(updated.apiKey, undefined)
    assert.deepEqual(updated.publishedApi, { ...before, modelIds: ['private'], availableModelIds: ['private'], modelRevision: modelRevision + 1 })
    const upstreamCalls = requests.length
    held.completeBody()
    assert.equal((await held.reply).status, 404)
    assert.equal((await send('/chat/completions', { body }).reply).status, 404)
    assert.equal((await send('/models/shared').reply).status, 404)
    const catalog = await send('/models').reply
    assert.equal(catalog.status, 200)
    assert.deepEqual(JSON.parse(catalog.content).data.map(model => model.id), ['private'])
    assert.deepEqual(JSON.parse((await send('/health').reply).content), { status: 'ready', availableModelCount: 1, publishedModelCount: 1 })
    assert.equal(requests.length, upstreamCalls)
    streamGate.resolve()
    assert.match((await stream).content, /\[DONE\]/)
    assert.equal((await send('/chat/completions', { body: { ...body, model: 'private' } }).reply).status, 200)
    assert.equal(publication.snapshot().requestStats.succeeded, 2)
    t.diagnostic(`Updated the model list over HTTPS on ${host}, preserving the key and the admitted stream.`)
  } finally {
    streamGate.resolve()
    await publication.close()
  }
})

test('draining an HTTPS publication rejects pending uploads on reused connections', {
  skip: tlsTestsUnavailable,
  timeout: 15000,
}, async t => {
  const streamGate = Promise.withResolvers(), readingBody = Promise.withResolvers()
  const { manager, directory, requests } = await fixture(t, { serveHandler: false, pauseStream: streamGate.promise })
  const host = process.env.LOCALINFER_PUBLISHED_TEST_ADDR || '::1'
  const { certPath, keyPath, ca } = testCertificate(directory, host)
  const publication = new PublishedInferenceGateway({ manager, makeHandler: observeUpload(readingBody) })
  const agent = new HttpsAgent({ ca, keepAlive: true, maxSockets: 1 })
  let upload
  try {
    const { publishedApi, apiKey } = await publication.start({ host, port: 0, modelIds: ['shared'], certPath, keyPath })
    const send = (path, options) => publicationRequest(publishedApi.baseURL, ca, apiKey, path, options)
    const reusable = once(agent, 'free', { signal: AbortSignal.timeout(3500) })
    reusable.catch(() => {})
    assert.equal((await send('/health', { agent }).reply).status, 200)
    await reusable

    const body = { model: 'shared', stream: true }
    const admitted = Promise.withResolvers()
    const stream = send('/chat/completions', { body, onData: admitted.resolve }).reply
    stream.catch(admitted.reject)
    await admitted.promise
    upload = send('/chat/completions', { body, agent, holdBody: true })
    upload.reply.catch(readingBody.reject)
    await readingBody.promise
    assert.equal(upload.request.reusedSocket, true)
    assert.equal(publication.snapshot().requestStats.active, 2)
    assert.equal(manager.entry('shared').inflight, 1)
    const upstreamCalls = requests.length

    const stopping = publication.stop(publishedApi.sessionId, { drain: true })
    await Promise.resolve()
    assert.equal(publication.snapshot().status, 'stopping')
    const rejected = await upload.reply
    assert.equal(rejected.status, 503)
    assert.equal(rejected.headers.connection, 'close')
    assert.equal(JSON.parse(rejected.content).error.code, 'PUBLISHED_API_STOPPING')
    await assert.rejects(send('/health').reply, { code: 'ECONNREFUSED' })
    assert.equal(manager.entry('shared').inflight, 1)
    assert.equal(requests.length, upstreamCalls)
    streamGate.resolve()
    const streamed = await stream
    assert.equal(streamed.status, 200)
    assert.match(streamed.content, /\[DONE\]/)
    assert.equal((await stopping).publishedApi.status, 'stopped')
    assert.equal(manager.entry('shared').inflight, 0)
    t.diagnostic(`Graceful stop on ${host} completed inference and rejected the pending upload before its body arrived.`)
  } finally {
    streamGate.resolve()
    upload?.request.destroy()
    agent.destroy()
    await publication.close()
  }
})

test('the HTTPS publication rotates the key while admitted streams and limits stay active', {
  skip: tlsTestsUnavailable,
  timeout: 15000,
}, async t => {
  const streamGate = Promise.withResolvers()
  const { manager, store, directory, requests } = await fixture(t, { serveHandler: false, pauseStream: streamGate.promise })
  const host = process.env.LOCALINFER_PUBLISHED_TEST_ADDR || '::1'
  const { certPath, keyPath, ca } = testCertificate(directory, host)
  const publication = new PublishedInferenceGateway({ manager })
  const before = readFileSync(store.path)
  const origin = 'https://fixture.localinfer.example'
  const options = { host, port: 0, modelIds: ['shared'], certPath, keyPath, allowedOrigins: [origin] }
  const send = (port, path, key, body, { onData, origin: requestOrigin } = {}) => new Promise((resolve, reject) => {
    const request = httpsRequest({
      hostname: host, port, path, ca, agent: false, method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + key, ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(requestOrigin ? { origin: requestOrigin } : {}) },
    }, response => {
      const verifiedTLS = response.socket.authorized
      let content = ''
      response.setEncoding('utf8')
      response.on('data', chunk => {
        content += chunk
        onData?.()
      })
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, content, verifiedTLS }))
      response.once('error', reject)
    })
    request.setTimeout(4500, () => request.destroy(new Error('HTTPS fixture request timed out.')))
    request.once('error', reject)
    request.end(body === undefined ? undefined : JSON.stringify(body))
  })
  try {
    const concurrencyLimit = 2
    const first = await publication.start({ ...options, concurrencyLimit })
    const { port, baseURL } = first.publishedApi
    assert.equal(new URL(baseURL).protocol, 'https:')
    assert(!JSON.stringify(publication.snapshot()).includes(first.apiKey))
    assert.deepEqual(first.publishedApi.availableModelIds, ['shared'])
    const emptyStats = { active: 0, concurrencyLimit, succeeded: 0, failed: 0, rateLimited: 0 }
    const stats = () => publication.snapshot().requestStats
    assert.deepEqual(first.publishedApi.requestStats, emptyStats)
    const ready = await send(port, '/v1/health', first.apiKey, undefined, { origin })
    assert.equal(ready.status, 200)
    assert.equal(ready.verifiedTLS, true)
    assert.equal(ready.headers['access-control-allow-origin'], origin)
    assert.deepEqual(JSON.parse(ready.content), { status: 'ready', availableModelCount: 1, publishedModelCount: 1 })
    const list = await send(port, '/v1/models', first.apiKey)
    assert.equal(list.verifiedTLS, true)
    const listed = JSON.parse(list.content).data
    assert.deepEqual(listed.map(model => model.id), ['shared'])
    const lookup = await send(port, '/v1/models/shared', first.apiKey)
    assert.equal(lookup.status, 200)
    assert.equal(lookup.verifiedTLS, true)
    assert.deepEqual(JSON.parse(lookup.content), listed[0])
    assert.equal((await send(port, '/v1/models/private', first.apiKey)).status, 404)
    assert.equal((await send(port, '/v1/models', store.token)).status, 401)
    assert.equal((await send(port, '/v1/chat/completions', first.apiKey, { model: 'private' })).status, 404)
    assert.equal((await send(port, '/plugins/dsh-localinfer/status', first.apiKey)).status, 404)
    assert.deepEqual(stats(), { ...emptyStats, failed: 1 })
    const input = { model: 'shared', stream: true }
    const streams = Array.from({ length: concurrencyLimit }, () => {
      const admitted = Promise.withResolvers()
      const result = send(port, '/v1/chat/completions', first.apiKey, input, { onData: admitted.resolve })
      result.catch(admitted.reject)
      return { admitted: admitted.promise, result }
    })
    const results = Promise.all(streams.map(stream => stream.result))
    results.catch(() => {})
    await Promise.all(streams.map(stream => stream.admitted))
    assert.equal(manager.entry('shared').inflight, concurrencyLimit)
    assert.deepEqual(stats(), { ...emptyStats, active: concurrencyLimit, failed: 1 })
    const beforeRotation = publication.snapshot()

    assert.equal(first.publishedApi.canRotateKey, true)
    const pendingRotation = publication.rotateKey(first.publishedApi.sessionId)
    const staleRotation = assert.rejects(publication.rotateKey(first.publishedApi.sessionId), { code: 'PUBLISHED_API_SESSION_CHANGED', status: 409 })
    const rotated = await pendingRotation
    await staleRotation
    assert.notEqual(rotated.apiKey, first.apiKey)
    assert.notEqual(rotated.publishedApi.sessionId, first.publishedApi.sessionId)
    assert.deepEqual(rotated.publishedApi, { ...beforeRotation, sessionId: rotated.publishedApi.sessionId })
    assert.deepEqual(publication.snapshot(), rotated.publishedApi)
    assert(!JSON.stringify(publication.snapshot()).includes(rotated.apiKey))
    assert.equal(rotated.publishedApi.canStopBySession, true)
    await assert.rejects(publication.stop(first.publishedApi.sessionId), { code: 'PUBLISHED_API_SESSION_CHANGED', status: 409 })
    assert.equal(manager.entry('shared').inflight, concurrencyLimit)
    assert.equal((await send(port, '/v1/models', first.apiKey)).status, 401)
    const catalog = await send(port, '/v1/models', rotated.apiKey)
    assert.deepEqual(JSON.parse(catalog.content).data.map(model => model.id), ['shared'])
    const rejected = await send(port, '/v1/chat/completions', rotated.apiKey, input, { origin })
    assert.equal(rejected.status, 429)
    assert.equal(rejected.headers['retry-after'], '1')
    assert.equal(rejected.headers['access-control-allow-origin'], origin)
    assert.equal(rejected.headers['access-control-expose-headers'], 'Retry-After')
    assert.equal(JSON.parse(rejected.content).error.code, 'RATE_LIMITED')
    const crossOrigin = await send(port, '/v1/chat/completions', rotated.apiKey, input, { origin: 'https://other.localinfer.example' })
    assert.equal(crossOrigin.status, 429)
    assert.equal(crossOrigin.headers['retry-after'], '1')
    assert.equal(crossOrigin.headers['access-control-allow-origin'], undefined)
    assert.equal(crossOrigin.headers['access-control-expose-headers'], undefined)
    const unauthorized = await send(port, '/v1/chat/completions', first.apiKey, input, { origin })
    assert.equal(unauthorized.status, 401)
    assert.equal(unauthorized.headers['retry-after'], undefined)
    assert.equal(unauthorized.headers['access-control-expose-headers'], undefined)
    assert.equal(manager.entry('shared').inflight, concurrencyLimit)
    assert.deepEqual(stats(), { ...emptyStats, active: concurrencyLimit, failed: 1, rateLimited: 2 })
    const reloaded = await publication.reloadTLS(rotated.publishedApi.sessionId)
    assert.deepEqual(reloaded.publishedApi.requestStats, stats())
    assert.deepEqual(stats(), { ...emptyStats, active: concurrencyLimit, failed: 1, rateLimited: 2 })
    streamGate.resolve()
    for (const reply of await results) {
      assert.equal(reply.status, 200)
      assert.match(reply.content, /ready/)
      assert.match(reply.content, /\[DONE\]/)
    }
    const later = await send(port, '/v1/chat/completions', rotated.apiKey, input)
    assert.equal(later.status, 200)
    assert.match(later.content, /\[DONE\]/)
    assert.equal(requests.at(-1).body.model, 'model-served-by-engine')

    const model = manager.model('shared')
    const originalCalls = requests.length
    manager.cluster = {
      isRemote: value => value.id === 'shared',
      routeFor: () => ({ nodeId: 'replacement', baseURL: model.baseUrl, apiKey: 'fixture-other-account',
        remoteModelId: model.remoteModelId, metadata: { kind: 'endpoint', mode: 'remote-endpoint' } }),
    }
    assert.deepEqual(publication.snapshot().modelIds, ['shared'])
    assert.deepEqual(publication.snapshot().availableModelIds, [])
    const notReady = await send(port, '/v1/health', rotated.apiKey)
    assert.equal(notReady.status, 503)
    assert.deepEqual(JSON.parse(notReady.content), { status: 'unavailable', availableModelCount: 0, publishedModelCount: 1 })
    assert.equal((await send(port, '/v1/models/shared', rotated.apiKey)).status, 404)
    assert.equal((await send(port, '/v1/chat/completions', rotated.apiKey, input)).status, 404)
    assert.equal(requests.length, originalCalls)
    manager.cluster = undefined
    assert.deepEqual(publication.snapshot().availableModelIds, ['shared'])
    assert.deepEqual(stats(), { ...emptyStats, succeeded: concurrencyLimit + 1, failed: 2, rateLimited: 2 })

    const oldSessionId = rotated.publishedApi.sessionId
    const stopping = publication.stop(oldSessionId)
    const restarting = publication.start({ ...options, port })
    const staleStop = assert.rejects(publication.stop(oldSessionId), { code: 'PUBLISHED_API_SESSION_CHANGED', status: 409 })
    const { publishedApi: stopped } = await stopping
    assert.equal(stopped.status, 'stopped')
    assert.equal(stopped.requestStats, undefined)
    const second = await restarting
    await staleStop
    assert.deepEqual(second.publishedApi.requestStats, { ...emptyStats, concurrencyLimit: 4 })
    assert.notEqual(rotated.apiKey, second.apiKey)
    assert.notEqual(oldSessionId, second.publishedApi.sessionId)
    assert.equal((await send(port, '/v1/models', rotated.apiKey)).status, 401)
    assert.equal((await send(port, '/v1/models', second.apiKey)).status, 200)
    await publication.stop(second.publishedApi.sessionId)
    await assert.rejects(send(port, '/v1/models', second.apiKey), { code: 'ECONNREFUSED' })
    assert(readFileSync(store.path).equals(before))
    t.diagnostic(`HTTPS readiness on ${host} changed from 200 to 503 after the last approved binding became unavailable.`)
  } finally {
    streamGate.resolve()
    await publication.close()
  }
})
