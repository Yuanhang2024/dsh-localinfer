import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { Server as HttpServer } from 'node:http'
import { Server as HttpsServer, request as httpsRequest } from 'node:https'
import { Server as NetServer, createConnection, isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { createTestCertificate } from '../test/support/loopback-certificate.mjs'

const management = '/plugins/dsh-localinfer'
const modelId = 'localinfer-smoke-first-model'
const clientDependencies = ['client-ui-renderer', 'client-ui-layout', 'client-ui-sidebar'].map(name => `@deepseek-ai/dsh-${name}`)
const operatorPort = 18080
const abort = new AbortController()
const noIPv6 = new Set(['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EPROTONOSUPPORT'])
const authority = (host, port) => `${host.includes(':') ? `[${host}]` : host}:${port}`

function existingServiceFixture() {
  const apiKey = randomUUID()
  const remoteModelId = 'existing-service-model'
  const replacementModelId = 'another-existing-model'
  const replies = new Map([[remoteModelId, '42'], [replacementModelId, '84']])
  const calls = []
  let streamGate
  const server = new HttpServer(async (request, response) => {
    if (request.headers.authorization !== 'Bearer ' + apiKey) return response.writeHead(401).end()
    if (request.method === 'GET' && request.url === '/v1/models') {
      calls.push('discovery')
      return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        data: [...replies.keys()].map(id => ({ id })),
      }))
    }
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') return response.writeHead(404).end()
    try {
      const chunks = []
      let bytes = 0
      for await (const chunk of request) {
        bytes += chunk.length
        if (bytes > 16 * 1024) return response.writeHead(413).end()
        chunks.push(chunk)
      }
      const body = JSON.parse(Buffer.concat(chunks))
      const content = replies.get(body.model)
      if (content === undefined) return response.writeHead(400).end()
      calls.push(body.stream === true ? 'stream' : 'trial')
      if (body.stream === true) {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.write('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n')
        if (streamGate) await streamGate
        return response.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
      }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 6, completion_tokens: 1 },
      }))
    } catch {
      response.destroy()
    }
  })
  return { server, apiKey, remoteModelId, replacementModelId, calls, setStreamGate(gate) { streamGate = gate } }
}

class CapturedResponse extends EventEmitter {
  headersSent = false
  writableEnded = false
  writeHead(status) {
    this.status = status
    this.headersSent = true
  }
  end(body) {
    this.body = body
    this.writableEnded = true
  }
}

async function managementRequest(routes, host, method, suffix, body, {
  cookie, origin = `http://${authority(host, operatorPort)}`, remoteAddress = host, expectedStatus = 200, lazy = false,
}) {
  abort.signal.throwIfAborted()
  const url = management + suffix
  const handler = routes.get(new URL(url, 'http://localhost').pathname)?.handler
  assert.equal(typeof handler, 'function', `LocalInfer did not register ${suffix}.`)
  const headers = { host: authority(host, operatorPort), origin, 'sec-fetch-site': 'same-origin' }
  if (lazy) Object.assign(headers, {'x-localinfer-view':'compact', 'x-localinfer-lazy':'1'})
  if (cookie !== undefined) headers.cookie = cookie
  if (body !== undefined) headers['content-type'] = 'application/json'
  const request = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
    method, url, headers, rawHeaders: Object.entries(headers).flat(), httpVersion: '1.1',
    socket: { remoteAddress, localAddress: host, localPort: operatorPort },
  })
  const response = new CapturedResponse()
  await handler(request, response)
  abort.signal.throwIfAborted()
  assert(response.writableEnded, `${method} ${suffix} did not finish.`)
  const value = JSON.parse(response.body)
  const configMessage = value.error?.code === 'NINFER_CONFIG' && typeof value.error.message === 'string'
    ? ` ${value.error.message.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 240)}` : ''
  assert.equal(response.status, expectedStatus, `${method} ${suffix} returned an unexpected status (${value.error?.code ?? response.status}).${configMessage}`)
  return value
}

function requestSignal(timeoutMs = 5000) {
  return AbortSignal.any([abort.signal, AbortSignal.timeout(timeoutMs)])
}

async function listenLoopback(nativeListen, server, host) {
  nativeListen.call(server, { host, port: 0, ...(host === '::1' && { ipv6Only: true }) })
  await once(server, 'listening', { signal: requestSignal() })
  const { address, port } = server.address()
  assert.equal(address, host)
  assert(port >= 1024, 'The fixture port must be unprivileged.')
  return port
}

function processStillRunning({ pid, processBirth }) {
  if (process.platform === 'linux' && processBirth) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] === processBirth
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ESRCH') return false
      throw error
    }
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === 'ESRCH') return false
    throw error
  }
}

async function assertPortClosed(host, port) {
  await new Promise((resolve, reject) => {
    const socket = createConnection({ host, port })
    socket.setTimeout(1500, () => socket.destroy(new Error('Timed out checking listener cleanup.')))
    socket.once('connect', () => socket.destroy(new Error(`Port ${port} still accepts connections.`)))
    socket.once('error', error => error.code === 'ECONNREFUSED' ? resolve() : reject(error))
  })
}

async function installEngineArchive(request, dataDir, archiveDir) {
  const route = '/engine-setup'
  const { plan } = await request('POST', route, { action: 'plan', plan: {
    backendId: 'llamacpp', method: 'install', source: 'archive', accelerator: 'cpu', archiveDir,
  } })
  assert.equal(plan.canStart, true, JSON.stringify(plan.blockers))
  assert(plan.assets.length > 0, 'The engine plan must specify the official archives.')
  const packageDirectory = realpathSync(join(dataDir, 'runtime-packages'))
  assert.equal(dirname(plan.packageRoot), packageDirectory)
  assert(!existsSync(plan.packageRoot), 'The engine package must be installed by this smoke test.')
  const expected = plan.assets.map(({ filename, sha256, reuse }) => {
    assert.equal(basename(filename), filename)
    assert.match(sha256, /^[a-f0-9]{64}$/i)
    assert(!reuse, 'The initial installation should use the supplied archives.')
    return { name: filename, sha256: sha256.toLowerCase(), transport: 'local-archive' }
  })

  const { job: submitted } = await request('POST', route, { action: 'start', planId: plan.id, register: true })
  assert.equal(submitted.id, plan.id)
  const deadline = Date.now() + 40_000
  const suffix = route + '?id=' + encodeURIComponent(plan.id)
  while (Date.now() < deadline) {
    const { job } = await request('GET', suffix)
    if (['failed', 'cancelled', 'interrupted'].includes(job.status) || job.registration?.status === 'error') {
      assert.fail(`Engine archive installation ended with ${job.status}. ${job.error?.message ?? job.registration?.message ?? ''}`)
    }
    if (job.registration?.status === 'ready') {
      assert.equal(job.status, 'succeeded')
      const { runtimes } = await request('GET', '/runtimes')
      assert.equal(runtimes.length, 1)
      const [runtime] = runtimes
      assert.equal(runtime.status, 'ready')
      assert.equal(runtime.id, job.registration.runtimeId)
      assert.equal(runtime.backendId, 'llamacpp')
      const packageRoot = realpathSync(plan.packageRoot)
      const installedPath = realpathSync(runtime.path)
      const installedMember = relative(packageRoot, installedPath)
      assert(installedMember && installedMember !== '..' && !installedMember.startsWith('..' + sep) && !isAbsolute(installedMember))
      assert.equal(installedPath, realpathSync(job.runtimeImport.path))
      const archives = JSON.parse(readFileSync(join(packageRoot, 'archive-receipt.json'), 'utf8'))
        .map(({ name, sha256, transport }) => ({ name, sha256, transport }))
      assert.deepEqual(archives, expected)
      return { runtime, receipt: { candidateId: plan.candidateId, runtimeId: runtime.id, archives } }
    }
    await delay(200, undefined, { signal: abort.signal })
  }
  assert.fail('The engine archive installation did not register within 40 seconds.')
}

async function waitForModel(request, onModel) {
  const deadline = Date.now() + 40_000
  while (Date.now() < deadline) {
    const status = await request('GET', '/status')
    const model = status.models.find(row => row.id === modelId)
    assert(model, 'The registered model disappeared.')
    onModel(model)
    if (model.status === 'running') return model
    if (model.status === 'error') throw new Error('The smoke model exited before becoming ready.')
    await delay(200, undefined, { signal: abort.signal })
  }
  throw new Error('The smoke model did not become ready within 40 seconds.')
}

async function assertStreamingResponse(response, fixture) {
  assert.equal(response.status, 200, 'The inference gateway rejected the streaming request.')
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream\b/i)
  const decoder = new TextDecoder()
  let stream = ''
  for await (const chunk of response.body) {
    stream += decoder.decode(chunk, { stream: true })
    assert(stream.length <= 256 * 1024, 'The smoke stream exceeded its output limit.')
  }
  stream += decoder.decode()
  const events = stream.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trim())
  assert.equal(events.at(-1), '[DONE]')
  const choices = events.slice(0, -1).flatMap(event => JSON.parse(event).choices ?? [])
  assert(choices.some(choice => choice.finish_reason), 'The stream omitted the finish reason.')
  const text = choices.map(choice => choice.delta?.content ?? choice.text ?? '').join('')
  if (fixture) assert.equal(text, '42')
  else assert(text.length > 0, 'The local llama.cpp model emitted no completion text.')
  return events.length
}

async function verifyClient(registry) {
  const entry = registry?.graph().entries.find(row => row.id === 'dsh-localinfer')
  assert(entry, 'The installed client is missing from the Host module graph.')
  assert.deepEqual(entry.inject, clientDependencies)
  const response = await registry.fetchBundle(new Request(new URL(entry.url, 'http://localhost')))
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type') ?? '', /javascript/)
  let registration
  vm.runInNewContext(await response.text(), { window: { __ModuleLoader__: { load(bundle) { registration = bundle } } } }, { timeout: 1500 })
  assert.equal(registration?.id, 'dsh-localinfer')
  const client = registration.factory(name => {
    assert.equal(name, 'react')
    return { createElement() {} }
  })
  assert.equal(typeof client.apply, 'function')
  assert.deepEqual(Array.from(client.inject), ['slots', 'layout'])
}

async function startSmokePublication({ request, scratch, host, gatewayKey }) {
  const { certificate, key } = createTestCertificate([host])
  const certPath = join(scratch, 'publication certificate.pem')
  const keyPath = join(scratch, 'publication key.pem')
  writeFileSync(certPath, certificate, { flag: 'wx', mode: 0o600 })
  writeFileSync(keyPath, key, { flag: 'wx', mode: 0o600 })
  const tls = { host, certPath, keyPath }
  const checked = await request('POST', '/published-api', { action: 'check-tls', ...tls })
  assert.equal(checked.certificate.name, host)
  assert(Date.parse(checked.certificate.tlsExpiresAt) > Date.now())
  const { publishedApi, apiKey } = await request('POST', '/published-api', { action: 'start', ...tls, port: 0, modelIds: [modelId] })
  assert.equal(publishedApi.baseURL, `https://${authority(host, publishedApi.port)}/v1`)
  assert.equal(publishedApi.canUpdateModels, true)
  assert(/^[a-f0-9]{64}$/.test(apiKey) && apiKey !== gatewayKey)
  return { publishedApi, apiKey, certificate }
}

function publishedResponse(url, { certificate, bearer, body, holdBody = false, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const client = httpsRequest(url, {
      ca: certificate, agent: false, rejectUnauthorized: true, signal: requestSignal(timeoutMs),
      method: payload === undefined ? 'GET' : 'POST', headers: {
        ...(bearer && { authorization: 'Bearer ' + bearer }),
        ...(payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }),
      },
    }, resolve)
    client.once('error', reject)
    if (holdBody) client.flushHeaders()
    else client.end(payload)
  })
}

async function verifyPublishedModelSwitch({ request, scratch, host, endpoint, connection, gatewayKey }) {
  const replacement = { ...connection, id: 'localinfer-smoke-replacement', name: 'Replacement smoke model', remoteModelId: endpoint.replacementModelId }
  const created = await request('POST', '/models', { action: 'import-endpoint', model: replacement })
  assert.equal(created.id, replacement.id)
  assert.equal((await request('POST', '/start', { id: replacement.id })).status, 'running')

  const { publishedApi, apiKey, certificate } = await startSmokePublication({ request, scratch, host, gatewayKey })
  const { baseURL, port, sessionId, modelRevision } = publishedApi
  assert(apiKey !== endpoint.apiKey)
  const send = async (path, { body, bearer = apiKey, onData, holdBody } = {}) => {
    const response = await publishedResponse(baseURL + path, { certificate, bearer, body, holdBody })
    const { authorized } = response.socket
    const chunks = []
    for await (const chunk of response) {
      chunks.push(chunk)
      onData?.()
    }
    return { status: response.statusCode, authorized, text: Buffer.concat(chunks).toString('utf8') }
  }
  const modelList = async () => {
    const result = await send('/models')
    assert(result.authorized)
    assert.equal(result.status, 200)
    return JSON.parse(result.text).data.map(model => model.id)
  }
  assert.deepEqual(await modelList(), [modelId])
  assert.equal((await send('/models', { bearer: gatewayKey })).status, 401)
  const update = { action: 'update-models', sessionId, modelRevision, modelIds: [replacement.id] }
  const rejected = await request('POST', '/published-api', update, { cookie: undefined, expectedStatus: 401 })
  assert.equal(rejected.error.code, 'OPERATOR_AUTH')
  assert.deepEqual(await modelList(), [modelId])

  const changed = await request('POST', '/published-api', update)
  assert(changed.apiKey === undefined, 'Updating the selection returned a credential.')
  assert.equal(changed.publishedApi.baseURL, baseURL)
  assert.equal(changed.publishedApi.sessionId, sessionId)
  assert.equal(changed.publishedApi.modelRevision, modelRevision + 1)
  const stale = await request('POST', '/published-api', { ...update, modelIds: [modelId] }, { expectedStatus: 409 })
  assert.equal(stale.error.code, 'PUBLISHED_API_MODELS_CHANGED')
  assert.deepEqual(await modelList(), [replacement.id])

  const chatBody = id => ({ model: id, messages: [{ role: 'user', content: 'What is seven times twelve?' }], max_tokens: 4 })
  const chat = id => send('/chat/completions', { body: chatBody(id) })
  const removed = await chat(modelId)
  assert.equal(removed.status, 404)
  assert.equal(JSON.parse(removed.text).error.code, 'NOT_FOUND')
  const reply = await chat(replacement.id)
  assert.equal(reply.status, 200)
  const replacementText = JSON.parse(reply.text).choices[0].message.content
  assert.equal(replacementText, '84')
  const health = await send('/health')
  assert.equal(health.status, 200)
  assert.deepEqual(JSON.parse(health.text), { status: 'ready', availableModelCount: 1, publishedModelCount: 1 })
  const { publishedApi: current } = await request('GET', '/published-api')
  assert.equal(current.requestStats.succeeded, 1)
  assert.equal(current.requestStats.failed, 1)
  assert(!JSON.stringify(current).includes(apiKey), 'The publication status returned the bearer.')

  const streamGate = Promise.withResolvers(), admitted = Promise.withResolvers()
  const handshake = createConnection({ host, port })
  endpoint.setStreamGate(streamGate.promise)
  try {
    await once(handshake, 'connect', { signal: requestSignal() })
    const body = chatBody(replacement.id)
    const stream = send('/chat/completions', { body: { ...body, stream: true }, onData: admitted.resolve })
    stream.catch(admitted.reject)
    await admitted.promise
    const upload = send('/chat/completions', { body, holdBody: true })
    upload.catch(() => {})
    const deadline = Date.now() + 3000
    let active
    do {
      const { publishedApi: status } = await request('GET', '/published-api')
      active = status.requestStats.active
      if (active === 2) break
      await delay(15, undefined, { signal: abort.signal })
    } while (Date.now() < deadline)
    assert.equal(active, 2, 'The upload must reach the gateway before requesting a graceful stop.')
    const upstreamCalls = endpoint.calls.length
    assert(!handshake.destroyed, 'The pending TLS connection must be open at shutdown.')
    const handshakeClosed = once(handshake, 'close', { signal: requestSignal(2000) })
    handshakeClosed.catch(() => {})
    const stopping = request('POST', '/published-api', { action: 'drain-stop', sessionId })
    stopping.catch(() => {})
    const pending = await upload
    assert.equal(pending.status, 503)
    assert.equal(JSON.parse(pending.text).error.code, 'PUBLISHED_API_STOPPING')
    await handshakeClosed
    assert.equal(endpoint.calls.length, upstreamCalls)
    streamGate.resolve()
    const completed = await stream
    assert.equal(completed.status, 200)
    assert.match(completed.text, /"content":"84".*data: \[DONE\]/s)
    assert.equal((await stopping).publishedApi.status, 'stopped')
  } finally {
    handshake.destroy()
    streamGate.resolve()
    endpoint.setStreamGate(null)
  }
  await assertPortClosed(host, port)
  assert.equal((await request('POST', '/stop', { id: replacement.id })).status, 'stopped')
  return { host, tlsVerified: true, missingSession: 401, staleSelection: 409, removedModel: removed.status,
    replacementText, modelRevision: current.modelRevision, drainedStream: true, rejectedUpload: 503, closedHandshake: true, listenerClosed: true }
}

async function verifyNativePublication({ request, scratch, host, gatewayKey, gatewayURL, fetcher, completion }) {
  const { publishedApi, apiKey, certificate } = await startSmokePublication({ request, scratch, host, gatewayKey })
  const { baseURL, port, sessionId } = publishedApi
  const send = (path, options) => publishedResponse(new URL(path, baseURL), { certificate, bearer: apiKey, ...options })
  const json = async (path, status, options) => {
    const response = await send(path, options)
    assert.equal(response.statusCode, status, path)
    assert(response.socket.authorized, 'The client must verify the publication certificate.')
    const chunks = []
    for await (const chunk of response) chunks.push(chunk)
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  }

  for (const bearer of [null, gatewayKey]) {
    const denied = await json('/v1/models', 401, { bearer })
    assert.equal(denied.error.code, 'AUTH_REQUIRED')
  }
  const privateGateway = await fetcher(gatewayURL + '/v1/models', {
    headers: { authorization: 'Bearer ' + apiKey }, signal: requestSignal(),
  })
  await privateGateway.body?.cancel()
  assert.equal(privateGateway.status, 401)
  const managementReply = await json(management + '/status', 404)
  assert.equal(managementReply.error.code, 'NOT_FOUND')
  const catalog = await json('/v1/models', 200)
  assert.deepEqual(catalog.data.map(model => model.id), [modelId])

  const stream = await send('/v1/completions', { body: completion, timeoutMs: 30_000 })
  assert(stream.socket.authorized)
  const tlsVersion = stream.socket.getProtocol()
  assert(['TLSv1.2', 'TLSv1.3'].includes(tlsVersion))
  const sseEvents = await assertStreamingResponse(new Response(Readable.toWeb(stream), {
    status: stream.statusCode, headers: stream.headers,
  }), false)
  const { publishedApi: current } = await request('GET', '/published-api')
  assert.equal(current.requestStats.succeeded, 1)
  assert(!JSON.stringify(current).includes(apiKey), 'The publication status returned the bearer.')
  const { publishedApi: stopped } = await request('POST', '/published-api', { action: 'drain-stop', sessionId })
  assert.equal(stopped.status, 'stopped')
  await assertPortClosed(host, port)
  return { host, tlsVersion, missingBearer: 401, gatewayKeyRejected: 401, privateGatewayRejected: 401,
    managementRoute: 404, sseEvents, listenerClosed: true }
}

async function smoke() {
  const [, , scratchArg, profileName] = process.argv
  assert(scratchArg && isAbsolute(scratchArg) && lstatSync(scratchArg).isDirectory(), 'Run the install smoke launcher to create a temporary profile.')
  const scratch = realpathSync(scratchArg)
  assert.equal(scratch, scratchArg)
  assert.equal(realpathSync(tmpdir()), join(scratch, 'temp'))
  assert(basename(scratch).startsWith('dsh-localinfer-install-smoke-'))
  assert.equal(profileName, 'localinfer-install-smoke')
  const profileHome = join(scratch, 'dsh')
  assert.equal(realpathSync(process.env.DSH_HOME), profileHome)
  assert(process.versions.electron && process.env.ELECTRON_RUN_AS_NODE === '1', 'This smoke requires Electron in Node mode.')
  const archiveSha256 = process.env.LOCALINFER_SMOKE_ARCHIVE_SHA256
  assert(/^[a-f0-9]{64}$/.test(archiveSha256 ?? ''), 'The launcher must measure the installed archive.')
  const runtime = process.env.DSH_TEST_RUNTIME_ROOT
  const hostModules = join(runtime, 'node_modules', '@deepseek-ai')
  const installAnchor = join(hostModules, 'dsh', 'package.json')
  const { boot, composeEntries, createRuntimeResolution, loadProfileDirectory, PluginPackages } = await import(pathToFileURL(join(hostModules, 'dsh-app-boot', 'lib', 'index.js')).href)
  const { HostConnectionService, ConnectionAuthentication } = await import(pathToFileURL(join(hostModules, 'dsh-client-connection', 'lib', 'index.js')).href)
  assert.equal(typeof HostConnectionService, 'function', 'The install smoke requires the Host Connection service.')
  const dir = join(profileHome, 'profiles', profileName)
  assert.equal(realpathSync(dir), dir)
  const profile = loadProfileDirectory('localinfer-install-smoke', dir, installAnchor)
  assert.deepEqual(profile.skippedBundles, [])
  const bundle = profile.layers.find(layer => layer.packageName === 'dsh-localinfer')
  assert(bundle, 'The installed tarball supplied no active bundle layer.')
  assert.equal(realpathSync(bundle.packageDir), realpathSync(join(dir, 'node_modules', 'dsh-localinfer')))
  const patches = [...bundle.patches, ...profile.patches, { insert: [
    { id: 'smoke-client-modules', name: '@deepseek-ai/dsh-client-modules' },
    ...clientDependencies.map((name, index) => ({ id: `smoke-client-${index}`, name })),
  ] }]
  assert.deepEqual(composeEntries([patches]).find(row => row.id === 'localinfer-studio').config, {})
  const hostModule = name => import(pathToFileURL(join(hostModules, name, 'lib', 'index.js')).href)
  const { SkillRegistry } = await hostModule('dsh-skill')
  const { ToolsService } = await hostModule('dsh-tools')
  const nativeTools = await hostModule('dsh-tool-registry-native')
  const resolution = await createRuntimeResolution({ installAnchor, profile, home: profileHome })
  const rootConfig = join(dir, 'cordis.yml')
  writeFileSync(rootConfig, '[]\n', { flag: 'wx', mode: 0o600 })

  const enginePath = process.env.LOCALINFER_SMOKE_ENGINE
  const engineArchiveDir = process.env.LOCALINFER_SMOKE_ARCHIVE_DIR
  const modelPath = process.env.LOCALINFER_SMOKE_MODEL
  const endpoint = enginePath || engineArchiveDir ? null : existingServiceFixture()
  const nativeListen = NetServer.prototype.listen
  const nativeFetch = globalThis.fetch
  const routes = new Map()
  const sessionCookie = `localinfer-smoke=${randomUUID()}`
  let browserSessionChecks = 0
  let legacyAuthorizationRequests = 0
  let gateway
  let publicationListener
  let publicationHost
  let loopback = '::1'
  let modelPort
  let automaticPortProbes = 0
  let child
  let ctx
  let summary
  const gatewayAttempts = []
  const failures = []
  const upstreamOrigin = () => `http://${authority(loopback, modelPort)}`
  const request = (method, suffix, body, options) => managementRequest(routes, loopback, method, suffix, body, { cookie: sessionCookie, ...options })

  try {
    const loopbackProbe = endpoint?.server ?? new NetServer()
    try {
      let port
      try {
        port = await listenLoopback(nativeListen, loopbackProbe, loopback)
      } catch (error) {
        if (!noIPv6.has(error.code)) throw error
        loopback = '127.0.0.1'
        port = await listenLoopback(nativeListen, loopbackProbe, loopback)
      }
      if (endpoint) modelPort = port
    } finally {
      if (!endpoint && loopbackProbe.listening) {
        await new Promise((resolve, reject) => loopbackProbe.close(error => error ? reject(error) : resolve()))
      }
    }
    publicationHost = process.env.LOCALINFER_SMOKE_PUBLISH_HOST || loopback
    NetServer.prototype.listen = function (...args) {
      const options = args[0]
      if (this instanceof HttpsServer) {
        assert(!publicationListener, 'Unexpected HTTPS listener during Host smoke.')
        assert.equal(options?.port, 0, 'The publication must request an ephemeral port.')
        assert.equal(options.host, publicationHost, 'The publication must bind the specified smoke-test address.')
        if (isIP(options.host) === 6) assert.equal(options.ipv6Only, true)
        publicationListener = this
      } else if (this instanceof HttpServer) {
        assert(!gateway || gateway === this, 'Unexpected HTTP listener during Host smoke.')
        assert.equal(options?.port, 0, 'The LocalInfer gateway must request an ephemeral port.')
        assert.equal(options.host, gatewayAttempts.length === 0 ? '::1' : loopback)
        if (options.host === '::1') assert.equal(options.ipv6Only, true)
        gatewayAttempts.push(options.host)
        gateway = this
      } else {
        assert(!endpoint && options?.host === loopback, 'Unexpected model port check.')
        if (modelPort === undefined) {
          assert.equal(options.port, 0, 'LocalInfer must request an automatic model port.')
          automaticPortProbes++
        } else assert.equal(options.port, modelPort)
      }
      return nativeListen.apply(this, args)
    }
    globalThis.fetch = async (input, options) => {
      const url = new URL(input)
      if (url.pathname === '/api/llm/listProviders') legacyAuthorizationRequests++
      assert(modelPort && url.origin === upstreamOrigin(), 'Install smoke attempted an unexpected upstream request.')
      return nativeFetch(url, { ...options, redirect: 'error' })
    }
    ctx = await boot('localinfer-install-smoke', rootConfig, patches, async host => {
      host.provide('profileContext', {
        name: profileName, dir, home: profileHome, installAnchor, patchPath: profile.patchPath, cwd: scratch,
        startedBundles: profile.layers.map(layer => layer.packageName), overlays: [], telemetryDisabledEnv: '1',
      })
      await host.plugin(PluginPackages, { resolution })
      host.provide('systemPrompt', { tools() {} })
      await host.plugin(SkillRegistry)
      await host.plugin(ToolsService)
      await host.plugin(nativeTools)
      host.provide('webServer', {
        host: loopback, protocol: 'http:',
        register(route) {
          assert(!routes.has(route.path), `Duplicate management route ${route.path}.`)
          routes.set(route.path, route)
          return () => routes.delete(route.path)
        },
      })
      // Use the Host's admission checks with a disposable browser session verifier.
      const verified = request => { browserSessionChecks++; return request.headers.cookie === sessionCookie }
      if (typeof HostConnectionService.prototype.admit === 'function') {
        const auth = new ConnectionAuthentication(host)
        const connection = new HostConnectionService(host, [])
        auth.register({ authenticate: request => verified(request) ? connection.browserPeer : undefined })
      } else new HostConnectionService(host, [], { isAuthenticated: verified, authenticateApi() { return undefined } })
    })
    assert(ctx.get('connection') instanceof HostConnectionService)
    assert.equal(ctx.get('llm'), undefined, 'The smoke must exercise management without the LLM service.')
    for (const row of ctx.registry.values()) await Promise.all([...row.fibers].map(fiber => fiber.await()))
    const skillNames = (await ctx.get('skills').list()).map(skill => skill.name)
    assert.deepEqual(skillNames, ['localinfer-deploy','localinfer-maintain'])
    const handoff = ctx.get('tools').get('localinfer_handoff')
    const review = ctx.get('tools').get('localinfer_review')
    assert(handoff && review)
    await verifyClient(ctx.get('clientModules'))
    const english = await request('GET', '/locale/en')
    assert.equal(english['工作区设置'], 'Workspace settings')
    assert(gateway, 'LocalInfer did not create its gateway.')
    if (!gateway.listening) {
      const signal = requestSignal()
      try {
        await once(gateway, 'listening', { signal })
      } catch (error) {
        if (loopback !== '127.0.0.1' || !noIPv6.has(error.code)) throw error
        if (!gateway.listening) await once(gateway, 'listening', { signal })
      }
    }
    assert.equal(gateway.address()?.address, loopback)
    assert.deepEqual(gatewayAttempts, loopback === '::1' ? ['::1'] : ['::1', '127.0.0.1'])
    const gatewayPort = gateway.address().port
    const gatewayURL = `http://${authority(loopback, gatewayPort)}`
    const deployment = await request('GET', '/deployments')
    assert.equal(deployment.configured, false)
    assert.equal(deployment.models.length, 0)
    const initial = await request('GET', '/status')
    assert.deepEqual(initial.handoff, {deploy:true, maintain:true, items:[]})
    assert.equal(initial.recipes.builds.length, 7)
    assert.deepEqual(initial.recipes.deployments[0].targets, [])
    assert.equal(initial.recipeStudio.enabled,true)
    assert.deepEqual(initial.recipeStudio.sources.map(row=>row.id), ['builtin'])
    const compactDetail = async expected => {
      const status = await request('GET','/status',undefined,{lazy:true})
      assert.equal(status.studioLive.features.recipeChecks,true)
      assert.deepEqual(status.sharedModelSchemas[status.sharedCatalog.schema],initial.schema)
      assert.equal(status.schema,undefined)
      assert.equal(status.recipeStudio.lazy,true)
      assert.equal(status.recipeStudio.recipes,undefined)
      assert.equal(status.recipeStudio.counts.recipes,expected.recipes.length)
      assert.equal(status.recipeStudio.token,expected.token)
      const detail = {action:'detail',token:expected.token}
      assert.equal((await request('POST','/recipe-studio',detail,{cookie:undefined,expectedStatus:401})).error.code,'OPERATOR_AUTH')
      const {studio} = await request('POST','/recipe-studio',detail)
      assert.deepEqual(studio,{...expected,matchSets:[]})
      assert.equal(status.library.lazy,true)
      assert.equal(status.library.entries,undefined)
      const listing = await request('GET','/library')
      assert.equal(status.library.token,listing.token)
      assert.deepEqual(listing.library,initial.library)
    }
    await compactDetail(initial.recipeStudio)
    const recipeTool = ctx.get('tools').get('localinfer_recipes')
    assert.equal(JSON.parse(await recipeTool.execute({}, {signal:requestSignal()})).total,3)
    assert.equal(initial.studioLive.features.curatedCatalog,true)
    assert(!JSON.stringify(initial).includes('jrb-ai/ripple-65b-single-spark'))
    const openDirectory = {action:'curated',token:initial.recipeStudio.token}
    const refresh = {...openDirectory,action:'curated-refresh'}
    for (const body of [openDirectory, refresh]) {
      assert.equal((await request('POST','/recipe-studio',body,{cookie:undefined,expectedStatus:401})).error.code,'OPERATOR_AUTH')
    }
    const {curated} = await request('POST','/recipe-studio',openDirectory)
    assert.equal(curated.origin,'bundled')
    assert.equal(curated.formatVersion,3)
    assert(curated.entries.some(entry=>entry.templateId === initial.recipes.deployments[0].id))
    assert(curated.entries.some(entry=>entry.source === 'indexed' && entry.upstream.repo === 'jrb-ai/ripple-65b-single-spark'))
    assert(curated.entries.every(entry=>!entry.targets.length))
    const offline = JSON.parse(await recipeTool.execute({action:'curated'}, {signal:requestSignal()}))
    assert.equal(offline.total,curated.entries.length)
    assert.deepEqual(offline.entries.map(row=>row.id),curated.entries.slice(0,32).map(row=>row.id))
    await assert.rejects(recipeTool.execute({action:'curated-refresh'}, {signal:requestSignal()}))
    const {key,sourceId,...recipe} = initial.recipeStudio.recipes[0]
    const subscribe = {action:'import', label:'Smoke', token:initial.recipeStudio.token, catalog:{formatVersion:2,recipes:[recipe]}}
    assert.equal((await request('POST','/recipe-studio',subscribe,{cookie:undefined,expectedStatus:401})).error.code,'OPERATOR_AUTH')
    assert.equal((await request('POST','/recipe-studio',subscribe)).ok,true)
    assert.equal((await request('POST','/recipe-studio',subscribe,{expectedStatus:409})).error.code,'RECIPE_STALE')
    // A real unload and reload of the packed subpath must not recreate Studio.
    for (const disabled of [true, false]) {
      await ctx.loader.update('include:localinfer-recipes', { disabled })
      await ctx.loader.await()
      for (const row of ctx.registry.values()) await Promise.all([...row.fibers].map(fiber => fiber.await()))
      const snapshot = await request('GET', '/status?compact=1')
      await compactDetail(snapshot.recipeStudio)
      assert.deepEqual(snapshot.recipes, disabled ? undefined : initial.recipes)
      assert.equal(snapshot.recipeStudio.enabled,!disabled)
      assert.equal(snapshot.recipeStudio.recipes.length,disabled ? 0 : 4)
      assert.equal(Boolean(ctx.get('tools').get('localinfer_recipes')),!disabled)
      if (disabled) {
        const body = {...subscribe,token:snapshot.recipeStudio.token}
        assert.equal((await request('POST','/recipe-studio',body,{expectedStatus:409})).error.code,'RECIPES_UNAVAILABLE')
        for (const query of [openDirectory, refresh]) {
          const blocked = {...query,token:snapshot.recipeStudio.token}
          assert.equal((await request('POST','/recipe-studio',blocked,{expectedStatus:409})).error.code,'RECIPES_UNAVAILABLE')
        }
        await assert.rejects(recipeTool.execute({action:'curated'}, {signal:requestSignal()}))
        await assert.rejects(recipeTool.execute({}, {signal:requestSignal()}))
      } else {
        const body = {...openDirectory,token:snapshot.recipeStudio.token}
        assert.deepEqual((await request('POST','/recipe-studio',body)).curated,curated)
      }
      assert.equal(snapshot.studioLive.instance, initial.studioLive.instance)
      assert(snapshot.studioLive.versions.catalog > initial.studioLive.versions.catalog)
      assert.equal(snapshot.revision, initial.revision)
      assert.deepEqual(snapshot.handoff, initial.handoff)
    }
    assert.equal(JSON.parse(await review.execute({}, {signal:requestSignal()})).models.length, 0)
    const proposedPath = join(scratch, 'local-model.gguf')
    const proposal = await handoff.execute({engineType:'llamacpp',modelPath:proposedPath,options:{'ctx-size':8192}}, {signal:requestSignal()})
    assert(!proposal.includes('local-model.gguf'))
    const pending = (await request('GET', '/status?compact=1')).handoff.items
    assert.equal(pending.length,1)
    assert.equal(pending[0].draft.modelPath,proposedPath)
    assert.equal(pending[0].id.slice(0,8),JSON.parse(proposal).reference)
    const claim = {action:'take',id:pending[0].id,revision:initial.revision}
    assert.equal((await request('POST','/handoffs',claim,{cookie:undefined,expectedStatus:401})).error.code,'OPERATOR_AUTH')
    assert.equal((await request('POST','/handoffs',claim)).ok,true)
    assert.equal((await request('POST','/handoffs',claim,{expectedStatus:409})).error.code,'HANDOFF_EXPIRED')
    const afterClaim = await request('GET','/status')
    assert.equal(afterClaim.handoff.items.length,0)
    assert.equal(afterClaim.models.length,0)
    assert.equal(afterClaim.revision,initial.revision)
    assert.equal(initial.models.length, 0)
    assert.equal(initial.runningCount, 0)
    assert.equal(initial.provider.registered, false)
    assert.equal(initial.gateway.port, gatewayPort)
    assert.equal(initial.gateway.host, loopback)
    const snapshot = await request('GET', '/status/live')
    assert.equal(snapshot.revision, initial.revision)
    assert.deepEqual(snapshot.jobs, [])
    assert.equal(snapshot.instance, initial.studioLive.instance)
    assert(!('schemas' in snapshot) && !('logs' in snapshot))
    assert.equal((await request('GET','/operations',undefined,{cookie:undefined,expectedStatus:401})).error.code,'OPERATOR_AUTH')
    assert.equal((await request('GET','/events',undefined,{cookie:undefined,expectedStatus:401})).error.code,'OPERATOR_AUTH')
    assert.equal(initial.publishedApi.status, 'stopped')
    assert.equal(initial.publishedApi.supportsCors, true)
    assert.equal(initial.publishedApi.supportsPublicHostname, true)
    assert.deepEqual(initial.publishedApi.concurrencyLimits, { min: 1, max: 64, default: 4 })
    const bindAddresses = initial.publishedApi.bindAddresses
    assert(bindAddresses.some(row => row.address === loopback && row.internal))
    assert(bindAddresses.some(row => row.address === publicationHost), 'The publication test address must appear in the host bind-address list.')
    assert.deepEqual(bindAddresses.map(row => row.family), bindAddresses.map(row => row.family).sort((a, b) => b - a))
    const deniedPublication = await request('GET', '/published-api', undefined, { cookie: undefined, expectedStatus: 401 })
    assert.equal(deniedPublication.error.code, 'OPERATOR_AUTH')
    assert.equal(initial.publishedApi.supportsTLSCheck, true)
    const tlsCheck = { action: 'check-tls', host: loopback, certPath: 'relative-cert.pem', keyPath: 'relative-key.pem' }
    const deniedTLSCheck = await request('POST', '/published-api', tlsCheck, { cookie: undefined, expectedStatus: 401 })
    assert.equal(deniedTLSCheck.error.code, 'OPERATOR_AUTH')
    const invalidTLSCheck = await request('POST', '/published-api', tlsCheck, { expectedStatus: 400 })
    assert.equal(invalidTLSCheck.error.code, 'PUBLISHED_API_INVALID_TLS_FILES')
    assert.equal(initial.canDiscoverModelRoots, true)
    assert.equal(initial.canDiscoverLocalApps, true)
    const lmFixture = join(scratch, 'lm-studio-fixture')
    const unslothFixture = join(scratch, 'unsloth-studio-fixture')
    const lmModels = join(lmFixture, 'models')
    const unslothModels = join(unslothFixture, 'models')
    for (const dir of [lmModels, unslothModels]) mkdirSync(dir, { recursive: true, mode: 0o700 })
    process.env.LMSTUDIO_HOME = lmFixture
    process.env.UNSLOTH_STUDIO_HOME = unslothFixture
    const deniedApps = await request('GET', '/local-apps', undefined, { cookie: undefined, expectedStatus: 401 })
    assert.equal(deniedApps.error.code, 'OPERATOR_AUTH')
    const { apps } = await request('GET', '/local-apps')
    assert.deepEqual(apps.map(app => app.id), ['lm-studio', 'unsloth'])
    assert(apps[0].modelRoots.includes(realpathSync.native(lmModels)))
    assert(apps[1].modelRoots.includes(realpathSync.native(unslothModels)))
    const missingAppRuntime = await request('POST', '/local-apps', {
      action: 'import-runtime', source: 'unsloth', path: join(scratch, 'missing-llama-server'),
    }, { expectedStatus: 409 })
    assert.equal(missingAppRuntime.error.code, 'LOCAL_APP_RUNTIME_NOT_FOUND')
    const fixtureCache = join(scratch, 'xdg-cache', 'huggingface', 'hub')
    mkdirSync(fixtureCache, { recursive: true, mode: 0o700 })
    const gpt4allCache = process.platform === 'linux' ? join(scratch, 'xdg-data', 'nomic.ai', 'GPT4All') : null
    if (gpt4allCache) mkdirSync(gpt4allCache, { recursive: true, mode: 0o700 })
    const deniedRoots = await request('GET', '/library/roots', undefined, { cookie: undefined, expectedStatus: 401 })
    assert.equal(deniedRoots.error.code, 'OPERATOR_AUTH')
    const { candidates: modelRoots } = await request('GET', '/library/roots')
    assert(modelRoots.some(row => row.source === 'huggingface' && row.path === realpathSync(fixtureCache)))
    if (gpt4allCache) assert(modelRoots.some(row => row.source === 'gpt4all' && row.path === realpathSync(gpt4allCache)))
    const rotation = { action: 'rotate-key', sessionId: 'fixture-prior-publication' }
    const unauthorizedRotation = await request('POST', '/published-api', rotation, { cookie: undefined, expectedStatus: 401 })
    assert.equal(unauthorizedRotation.error.code, 'OPERATOR_AUTH')
    const inactiveRotation = await request('POST', '/published-api', rotation, { expectedStatus: 409 })
    assert.equal(inactiveRotation.error.code, 'PUBLISHED_API_SESSION_CHANGED')
    const reload = { action: 'reload-tls', sessionId: rotation.sessionId }
    const unauthorizedReload = await request('POST', '/published-api', reload, { cookie: undefined, expectedStatus: 401 })
    assert.equal(unauthorizedReload.error.code, 'OPERATOR_AUTH')
    const inactiveReload = await request('POST', '/published-api', reload, { expectedStatus: 409 })
    assert.equal(inactiveReload.error.code, 'PUBLISHED_API_SESSION_CHANGED')
    const updateModels = { action: 'update-models', sessionId: rotation.sessionId, modelRevision: 1, modelIds: [modelId] }
    const unauthorizedModelUpdate = await request('POST', '/published-api', updateModels, { cookie: undefined, expectedStatus: 401 })
    assert.equal(unauthorizedModelUpdate.error.code, 'OPERATOR_AUTH')
    const inactiveModelUpdate = await request('POST', '/published-api', updateModels, { expectedStatus: 409 })
    assert.equal(inactiveModelUpdate.error.code, 'PUBLISHED_API_SESSION_CHANGED')
    const stop = { action: 'stop', sessionId: rotation.sessionId }
    const unauthorizedStop = await request('POST', '/published-api', stop, { cookie: undefined, expectedStatus: 401 })
    assert.equal(unauthorizedStop.error.code, 'OPERATOR_AUTH')
    const inactiveStop = await request('POST', '/published-api', stop, { expectedStatus: 409 })
    assert.equal(inactiveStop.error.code, 'PUBLISHED_API_SESSION_CHANGED')
    const drainStop = { action: 'drain-stop', sessionId: stop.sessionId }
    const unauthorizedDrain = await request('POST', '/published-api', drainStop, { cookie: undefined, expectedStatus: 401 })
    assert.equal(unauthorizedDrain.error.code, 'OPERATOR_AUTH')
    const inactiveDrain = await request('POST', '/published-api', drainStop, { expectedStatus: 409 })
    assert.equal(inactiveDrain.error.code, 'PUBLISHED_API_SESSION_CHANGED')
    assert.deepEqual((await request('POST', '/published-api', { action: 'stop' })).publishedApi, initial.publishedApi)
    assert.deepEqual((await request('GET', '/published-api')).publishedApi, initial.publishedApi)
    assert.deepEqual(initial.runtimes, [])
    assert.equal(initial.engine.exists, false)
    const endpointBackend = initial.backends.find(backend => backend.id === 'openai-compatible')
    assert(endpointBackend?.endpointSupported && endpointBackend.endpointOnly)
    assert.equal(endpointBackend.installed, false)
    assert(browserSessionChecks >= 2, 'Host browser-session verification must precede operator access.')
    const loadedNotes = {}
    for (const [backendId, filename] of [['ninfer', 'schema.json'], ['llamacpp', 'llama-schema.json']]) {
      const packaged = JSON.parse(readFileSync(join(bundle.packageDir, 'lib', filename), 'utf8'))
      const notes = rows => rows.map(({ key, description }) => ({ key, description }))
      assert.deepEqual(notes(initial.schemas[backendId]), notes(packaged))
      loadedNotes[backendId] = packaged.filter(row => row.description).length
    }
    const token = readFileSync(join(dir, 'localinfer', 'gateway.key'), 'utf8').trim()
    assert(token.length > 0, 'The temporary profile did not create a gateway key.')
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
    const getModels = async () => {
      const response = await nativeFetch(gatewayURL + '/v1/models', { headers, signal: requestSignal() })
      assert.equal(response.status, 200)
      return (await response.json()).data.map(row => row.id)
    }
    assert.equal((await getModels()).length, 0)
    const identity = { id: modelId, name: 'Install smoke model' }
    let runtime
    let engineArchiveInstall
    let runtimePathDiscovered = false
    let createModel
    if (endpoint) {
      createModel = { action: 'import-endpoint', model: {
        ...identity, baseUrl: upstreamOrigin() + '/v1', apiKey: endpoint.apiKey, remoteModelId: endpoint.remoteModelId,
      } }
    } else {
      if (engineArchiveDir) {
        const installed = await installEngineArchive(request, join(dir, 'localinfer'), engineArchiveDir)
        runtime = installed.runtime
        engineArchiveInstall = installed.receipt
      } else {
        let selectedPath = enginePath
        if (/^llama-server(?:\.exe)?$/i.test(basename(enginePath))) {
          const configPath = join(dir, 'localinfer', 'config.json')
          const before = readFileSync(configPath)
          const { candidates } = await request('POST', '/runtimes', { action: 'discover-path' })
          const candidate = candidates.find(row => row.realPath === enginePath)
          assert(candidate, 'The browser operator could not discover the fixture engine on PATH.')
          assert.equal(candidate.runtimeId, null)
          assert(readFileSync(configPath).equals(before), 'PATH discovery changed the profile.')
          selectedPath = candidate.realPath
          runtimePathDiscovered = true
        }
        runtime = (await request('POST', '/runtimes', {
          action: 'import', id: 'smoke-llama', backendId: 'llamacpp', path: selectedPath,
          env: {
            CUDA_VISIBLE_DEVICES: '', GGML_CUDA_VISIBLE_DEVICES: '', HIP_VISIBLE_DEVICES: '', ROCR_VISIBLE_DEVICES: '',
            ...(process.env.LOCALINFER_SMOKE_LD_LIBRARY_PATH && { LD_LIBRARY_PATH: process.env.LOCALINFER_SMOKE_LD_LIBRARY_PATH }),
          },
        })).runtime
      }
      createModel = { action: 'create', model: {
        ...identity, engineType: 'llamacpp', modelPath, options: { host: loopback },
        launchProfile: 'cpu',
      } }
    }
    const configPath = join(dir, 'localinfer', 'config.json')
    const configBeforeRejections = readFileSync(configPath)
    const checksBeforeRejections = browserSessionChecks
    const deniedRequests = [
      { cookie: undefined, expectedStatus: 401 },
      { origin: 'https://untrusted.example', expectedStatus: 403 },
      { remoteAddress: '192.0.2.10', expectedStatus: 403 },
    ]
    for (const denied of deniedRequests) {
      const response = await request('POST', '/models', createModel, denied)
      assert.equal(response.error?.code, 'OPERATOR_AUTH')
    }
    assert.equal(browserSessionChecks, checksBeforeRejections + 1, 'The request fences must reject before browser-session verification.')
    assert(readFileSync(configPath).equals(configBeforeRejections), 'Unauthorized model creation changed the profile.')
    assert.deepEqual(await getModels(), [])
    if (endpoint) {
      assert.deepEqual(endpoint.calls, [], 'A rejected browser request contacted the service.')
      const discovered = await request('POST', '/backends', {
        action: 'discover-endpoint', baseUrl: createModel.model.baseUrl, apiKey: endpoint.apiKey,
      })
      assert.equal(discovered.backendId, 'openai-compatible')
      assert.deepEqual(discovered.modelIds, [endpoint.remoteModelId, endpoint.replacementModelId])
    }
    const created = await request('POST', '/models', createModel)
    assert.equal(created.id, modelId)
    if (endpoint) {
      assert.equal(created.model.engineType, 'openai-compatible')
      assert.equal(created.model.remoteModelId, endpoint.remoteModelId)
      assert(!JSON.stringify(created).includes(endpoint.apiKey), 'The import response exposed the endpoint credential.')
    }
    const cpuOptions = endpoint ? null : created.model.options
    if (cpuOptions) {
      modelPort = created.model.port
      assert(Number.isInteger(modelPort) && modelPort >= 1024 && modelPort <= 65535)
      assert.notEqual(modelPort, gatewayPort)
      assert.equal(automaticPortProbes, 1, 'Model import must allocate an available port.')
      const saved = JSON.parse(readFileSync(configPath, 'utf8')).models.find(row => row.id === modelId)
      assert.equal(saved?.port, modelPort)
      assert.equal(created.model.engineRuntimeId, runtime.id, 'The new model must bind the sole verified runtime.')
      assert(cpuOptions['n-gpu-layers'] === 0 || cpuOptions.device === 'none')
      if (cpuOptions['ctx-size'] !== undefined) assert(cpuOptions['ctx-size'] <= 4096)
      assert.equal(cpuOptions['spec-type'], undefined)
    }
    assert.deepEqual(await getModels(), [modelId])
    const logsPath = '/logs?model=' + encodeURIComponent(modelId)
    const deniedLogs = await request('GET', logsPath, undefined, { cookie: undefined, expectedStatus: 401 })
    assert.equal(deniedLogs.error.code, 'OPERATOR_AUTH')
    const modelLogs = await request('GET', logsPath)
    assert(Array.isArray(modelLogs.logs))
    assert.equal(modelLogs.remoteLogs, undefined)
    assert.equal(modelLogs.remoteProcess, undefined)
    const callsBeforeLookup = endpoint?.calls.length
    const lookup = await nativeFetch(gatewayURL + '/v1/models/' + encodeURIComponent(modelId), { headers, signal: requestSignal() })
    assert.equal(lookup.status, 200)
    assert.deepEqual(await lookup.json(), { id: modelId, object: 'model', created: 0, owned_by: 'localinfer', name: identity.name })
    if (endpoint) assert.equal(endpoint.calls.length, callsBeforeLookup, 'The catalog lookup contacted the upstream service.')
    if (endpoint) {
      const payload = {scope:'model',id:modelId,operation:'start',requestId:randomUUID(),params:{}}
      const submit = () => request('POST','/operations',payload,{expectedStatus:202})
      const {job} = await submit()
      assert.equal(job.status,'queued'); assert.equal(job.requestId,payload.requestId)
      assert.equal((await submit()).job.jobId,job.jobId)
      const terminal = async () => {
        const deadline = requestSignal(8000)
        for (;;) {
          const find = (await request('GET','/operations')).jobs.find(row => row.jobId === job.jobId)
          assert(find)
          if (!['queued','running'].includes(find.status)) return find
          await delay(20,null,{signal:deadline})
        }
      }
      const done = await terminal()
      assert.equal(done.status,'succeeded',done.error?.message)
      assert(!JSON.stringify(done).includes(endpoint.apiKey))
      assert.deepEqual((await request('GET','/status/live')).activeModelIds,[modelId])
      const lines = await request('GET',logsPath+'&delta=1')
      assert.equal(lines.reset,true)
      assert.deepEqual((await request('GET',logsPath+'&delta=1&after='+encodeURIComponent(lines.cursor))).logs,[])
    }
    assert.equal((await request('POST', '/start', { id: modelId })).status, endpoint ? 'running' : 'starting')
    const active = await waitForModel(request, model => {
      if (model.processOwned && Number.isSafeInteger(model.pid) && model.pid > 0) child = { pid: model.pid, processBirth: model.processBirth }
    })
    if (endpoint) {
      assert(active.external && active.availableToAgents)
      assert.equal(active.processOwned, false)
      assert.equal(active.pid, null)
      assert(!JSON.stringify(active).includes(endpoint.apiKey), 'The model status exposed the endpoint credential.')
      assert.deepEqual((await request('GET', '/status')).runtimes, [])
    } else {
      assert.equal(active.processOwned, true)
      assert(child && processStillRunning(child), 'LocalInfer did not own the model process.')
      assert.equal(active.loadedModel.engineRuntimeId, runtime.id)
      assert.equal(realpathSync(active.actualEnginePath), realpathSync(runtime.path))
      if (active.firstShardPath) {
        assert.equal(active.shards?.complete, true)
        assert.equal(created.model.artifactPath, active.firstShardPath)
        assert.equal(active.loadedModel.artifactPath, active.firstShardPath)
      }
    }
    const keyUsesDescriptor = process.platform === 'linux' && existsSync('/proc/self/fd') &&
      runtime?.flags.includes('api-key-file') === true
    if (keyUsesDescriptor) {
      const argv = readFileSync(`/proc/${child.pid}/cmdline`, 'utf8').split('\0')
      const keyFileFlag = argv.indexOf('--api-key-file')
      assert(keyFileFlag > 0 && argv[keyFileFlag + 1] === '/proc/self/fd/3')
      assert(!argv.includes('--api-key') && !argv.includes(token), 'Engine argv contains an inline key.')
      const file = statSync(`/proc/${child.pid}/fd/3`)
      assert.equal(file.mode & 0o777, 0o600)
      assert.equal(file.nlink, 0)
    }
    const prompt = 'What is six times seven?'
    const input = endpoint ? { messages: [{ role: 'user', content: prompt }] } : { prompt: 'The answer is' }
    const direct = await nativeFetch(upstreamOrigin() + (endpoint ? '/v1/models' : '/v1/completions'), {
      headers, signal: requestSignal(),
      ...(!endpoint && { method: 'POST', body: JSON.stringify({ model: modelId, max_tokens: 1, ...input }) }),
    })
    await direct.body?.cancel()
    assert.equal(direct.status, 401, 'The upstream should reject the profile gateway key.')
    const completion = { model: modelId, stream: true, max_tokens: 4, temperature: 0, ...input }
    const response = await nativeFetch(gatewayURL + (endpoint ? '/v1/chat/completions' : '/v1/completions'), {
      method: 'POST', headers, signal: requestSignal(30_000), body: JSON.stringify(completion),
    })
    const events = await assertStreamingResponse(response, Boolean(endpoint))
    let trialText
    let publishedModelSwitch
    let nativePublication
    if (endpoint) {
      const trial = await request('POST', '/test', { id: modelId, mode: 'chat', prompt, maxTokens: 4 })
      assert.equal(trial.ok, true)
      assert.equal(trial.text, '42')
      assert.deepEqual(endpoint.calls.filter(call => call !== 'discovery'), ['stream', 'trial'])
      trialText = trial.text
      publishedModelSwitch = await verifyPublishedModelSwitch({ request, scratch, host: publicationHost, endpoint, connection: createModel.model, gatewayKey: token })
    } else {
      const receipt = await verifyNativePublication({
        request, scratch, host: publicationHost, gatewayKey: token, gatewayURL, fetcher: nativeFetch, completion,
      })
      const stillRunning = (await request('GET', '/status')).models.find(row => row.id === modelId)
      assert.equal(stillRunning?.status, 'running')
      assert.equal(stillRunning.pid, child.pid)
      assert(processStillRunning(child))
      nativePublication = { ...receipt, engineKeptRunning: true }
    }
    assert(publicationListener && !publicationListener.listening, 'The published listener survived the stop request.')
    assert.equal((await request('POST', '/stop', { id: modelId })).status, 'stopped')
    const stopped = (await request('GET', '/status')).models.find(row => row.id === modelId)
    assert.equal(stopped?.status, 'stopped')
    assert.equal(stopped.processOwned, false)
    assert.equal(stopped.pid, null)
    assert.equal(stopped.availableToAgents, false)
    if (endpoint) {
      const upstream = await nativeFetch(upstreamOrigin() + '/v1/models', {
        headers: { authorization: 'Bearer ' + endpoint.apiKey }, signal: requestSignal(),
      })
      assert.equal(upstream.status, 200, 'The external service stopped responding after disconnect.')
      assert((await upstream.json()).data.some(model => model.id === endpoint.remoteModelId))
    } else {
      assert(!processStillRunning(child), 'The smoke model process survived stop.')
      await assertPortClosed(loopback, modelPort)
    }
    summary = {
      archiveSha256, platform: process.platform, architecture: process.arch, skillNames, handoff:'owner-only, draft only',
      engine: endpoint ? 'external endpoint fixture' : 'llama.cpp CPU', client: 'loaded', initialModels: 0, model: modelId,
      operatorAuth: { service: 'HostConnectionService', missingSession: 401, crossOrigin: 403, nonLoopback: 403, legacyAuthorizationRequests },
      publicationRotation: { missingSession: 401, stopped: 409 },
      publicationTLSReload: { missingSession: 401, stopped: 409 },
      publicationModelUpdate: { missingSession: 401, stopped: 409 },
      publicationTLSCheck: { missingSession: 401, invalidFiles: 400 },
      publicationSessionStop: { missingSession: 401, stopped: 409, legacyStop: 200 },
      publicationDrainStop: { missingSession: 401, stopped: 409 },
      publicationBrowserOrigins: initial.publishedApi.supportsCors,
      publicationPublicHostname: initial.publishedApi.supportsPublicHostname,
      publicationConcurrencyLimits: initial.publishedApi.concurrencyLimits,
      publicationBindAddressDiscovery: true,
      modelRootDiscovery: initial.canDiscoverModelRoots,
      ...(gpt4allCache && { gpt4allModelRootDiscovery: true }),
      modelMetadataLookup: true,
      ...(endpoint && { trialText, publishedModelSwitch, runtimeCount: 0, processOwned: false, upstreamRemainedAvailable: true }),
      ...(nativePublication && { nativePublication }),
      ...(cpuOptions && { cpuLaunch: cpuOptions, automaticModelPort: modelPort, runtimeAutoBound: created.model.engineRuntimeId === runtime.id, runtimePathDiscovered }),
      ...(engineArchiveInstall && { engineArchiveInstall }),
      ...(active.firstShardPath && { modelShards: active.shards.expected, launchShard: basename(active.firstShardPath) }),
      sseEvents: events, modelStopped: true, engineKeyFile: keyUsesDescriptor, parameterNotes: loadedNotes,
      firstRunEndpoint: endpointBackend.id, gatewayHost: initial.gateway.host,
    }
  } catch (error) {
    failures.push(error)
  } finally {
    const port = gateway?.address()?.port
    const publicationPort = publicationListener?.address()?.port
    try {
      if (ctx) await ctx.fiber.dispose()
      if (port) await assertPortClosed(loopback, port)
      if (publicationPort) await assertPortClosed(publicationHost, publicationPort)
      if (child) {
        assert(!processStillRunning(child), 'The smoke model process survived disposal.')
        await assertPortClosed(loopback, modelPort)
      }
      assert.equal(routes.size, 0, 'The Host retained LocalInfer management routes.')
      assert.equal(legacyAuthorizationRequests, 0, 'Management unexpectedly used the LLM RPC authorization bridge.')
    } catch (error) {
      failures.push(error)
    } finally {
      NetServer.prototype.listen = nativeListen
      globalThis.fetch = nativeFetch
      if (endpoint?.server.listening) {
        try {
          const { port: upstreamPort } = endpoint.server.address()
          await new Promise((resolve, reject) => {
            endpoint.server.close(error => error ? reject(error) : resolve())
            endpoint.server.closeAllConnections()
          })
          await assertPortClosed(loopback, upstreamPort)
        } catch (error) {
          failures.push(error)
        }
      }
    }
  }
  if (failures.length) throw new Error(failures.map(error => error.message).join('\n'))
  console.log(JSON.stringify({ ...summary, gatewayClosed: true }))
}

const interrupt = signal => abort.abort(new Error(`Install smoke interrupted by ${signal}.`))
const sigint = () => interrupt('SIGINT')
const sigterm = () => interrupt('SIGTERM')
process.on('SIGINT', sigint)
process.on('SIGTERM', sigterm)
try {
  await smoke()
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
} finally {
  process.off('SIGINT', sigint)
  process.off('SIGTERM', sigterm)
}
