import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, truncate, writeFile } from 'node:fs/promises'
import { Agent, request } from 'node:https'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { connect as connectTLS } from 'node:tls'
import { X509Certificate } from 'node:crypto'
import test from 'node:test'
import { inspectPublicationTLS, listPublicationAddresses, PublishedInferenceGateway } from '../lib/published-api.js'

const stopped = { status: 'stopped', baseURL: null, host: null, port: null, modelIds: [], sessionId: null,
  supportsCors: true, supportsPublicHostname: true, supportsTLSCheck: true, concurrencyLimits: { min: 1, max: 64, default: 4 },
  bindAddresses: listPublicationAddresses() }
const openssl = spawnSync('openssl', ['version'], { encoding: 'utf8' })
const tlsTest = (name, fn) => test(name, { skip: openssl.error?.code === 'ENOENT' ? 'openssl is unavailable' : false, timeout: 10_000 }, fn)

async function temporary(t) {
  const parent = await realpath(tmpdir())
  const root = await mkdtemp(join(parent, 'localinfer-published-'))
  t.after(async () => {
    const target = await realpath(root)
    assert.equal(dirname(target), parent)
    assert(basename(target).startsWith('localinfer-published-'))
    await rm(target, { recursive: true })
  })
  return root
}

async function certificate(t, { days = 2, address = '::1', addresses = ['127.0.0.1', '::1', address], dns } = {}) {
  assert.equal(openssl.status, 0, openssl.error?.message ?? openssl.stderr)
  const root = await temporary(t)
  const certPath = join(root, 'certificate.pem')
  const keyPath = join(root, 'key.pem')
  const san = [...new Set(addresses)].map(ip => `IP:${ip}`)
  if (dns) san.push(`DNS:${dns}`)
  const generated = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-nodes', '-days', String(days),
    '-subj', '/CN=LocalInfer Test', '-addext', `subjectAltName=${san.join(',')}`, '-keyout', keyPath, '-out', certPath],
  { encoding: 'utf8', timeout: 8_000 })
  assert.equal(generated.status, 0, generated.error?.message ?? generated.stderr)
  return { certPath, keyPath, ca: await readFile(certPath), root }
}

function fixture(t, makeHandler) {
  const manager = {
    config: { models: [{ id: 'ready', enabled: true }, { id: 'disabled', enabled: false }, { id: 'unloaded', enabled: true }] },
    loadedCatalog: () => [{ id: 'ready', enabled: true }, { id: 'disabled', enabled: true }],
    publicationBinding: id => id === 'ready' ? 'fixture-approved-binding' : null,
  }
  const gateway = new PublishedInferenceGateway({ manager, makeHandler })
  t.after(() => gateway.close())
  return { manager, gateway }
}

function get(url, options = {}, onData) {
  return new Promise((resolve, reject) => {
    const client = request(url, { agent: false, ...options }, response => {
      const protocol = response.socket.getProtocol?.() ?? null
      let body = ''
      response.setEncoding('utf8')
      response.on('data', chunk => {
        body += chunk
        onData?.()
      })
      response.on('error', reject)
      response.on('end', () => resolve({ status: response.statusCode, protocol, body }))
    })
    client.setTimeout(2000, () => client.destroy(new Error('HTTPS fixture request timed out')))
    client.on('error', reject)
    client.end()
  })
}

test('publication address choices prefer IPv6 and omit wildcard and scope-dependent addresses', () => {
  const entries = listPublicationAddresses({
    'Test NIC': [
      { address: '192.0.2.10', family: 'IPv4', netmask: '255.255.255.0', mac: '02:00:00:00:00:01' },
      { address: 'FD12:0:0:0:0:0:0:10', family: 'IPv6' },
      { address: 'fe80::1', scopeid: 2 }, { address: 'febf::1' }, { address: 'fe80::3%Test NIC' },
      { address: '::ffff:192.0.2.10' }, { address: '0.0.0.0' }, { address: '::' },
    ],
    'Loopback NIC': [{ address: '127.0.0.1', internal: true }, { address: '::1', internal: true }],
    'Duplicate NIC': [{ address: 'fd12::10' }],
  })
  assert.deepEqual(entries, [
    { address: 'fd12::10', family: 6, interfaceName: 'Test NIC', internal: false },
    { address: '::1', family: 6, interfaceName: 'Loopback NIC', internal: true },
    { address: '192.0.2.10', family: 4, interfaceName: 'Test NIC', internal: false },
    { address: '127.0.0.1', family: 4, interfaceName: 'Loopback NIC', internal: true },
  ])
})

test('publication validates local addresses, unprivileged ports, and enabled loaded models', async t => {
  const { gateway } = fixture(t, () => assert.fail('Validation allowed an invalid request'))
  const input = { host: '127.0.0.1', port: 0, modelIds: ['ready'] }
  await assert.rejects(gateway.start(null), { code: 'PUBLISHED_API_INVALID_CONFIG' })
  for (const host of ['0.0.0.0', '::', '0:0:0:0:0:0:0:0', '::1%lo', '[::1]', 'localhost', '198.51.100.17']) {
    await assert.rejects(gateway.start({ ...input, host }), { code: 'PUBLISHED_API_INVALID_HOST' })
  }
  for (const publicHostname of [null, 'https://api.example', 'api.example:8443', 'api.example/path', '*.example', '127.0.0.1', '[::1]', 'bad..example', '-bad.example']) {
    await assert.rejects(gateway.start({ ...input, publicHostname }), { code: 'PUBLISHED_API_INVALID_HOSTNAME' })
  }
  for (const concurrencyLimit of [-1, 0, 65, 1.5, '2', null]) {
    await assert.rejects(gateway.start({ ...input, concurrencyLimit }), { code: 'PUBLISHED_API_INVALID_CONCURRENCY_LIMIT' })
  }
  for (const port of [-1, 80, 1023, 65536, '8443', undefined]) {
    await assert.rejects(gateway.start({ ...input, port }), { code: 'PUBLISHED_API_INVALID_PORT' })
  }
  for (const modelIds of [[], ['ready', 'ready'], [' ready'], [null], undefined]) {
    await assert.rejects(gateway.start({ ...input, modelIds }), { code: 'PUBLISHED_API_INVALID_MODELS' })
  }
  for (const id of ['disabled', 'unloaded', 'unknown']) {
    await assert.rejects(gateway.start({ ...input, modelIds: ['ready', id] }), { code: 'PUBLISHED_API_MODEL_UNAVAILABLE', status: 409 })
  }
  for (const allowedOrigins of [null, '*', Array.from({ length: 33 }, () => 'https://browser.example'),
    ...['*', 'null', 'http://*.example', 'https://example.com/app', 'https://example.com/?', 'https://example.com/#',
      'https://user@example.com', 'file://local', 'https://bad host', 'https://example.com\\'].map(value => [value])]) {
    await assert.rejects(gateway.start({ ...input, allowedOrigins }), { code: 'PUBLISHED_API_INVALID_ORIGINS' })
  }
  assert.deepEqual(gateway.snapshot(), stopped)
})

test('TLS files require absolute paths and bounded regular files with sanitized errors', async t => {
  const { gateway } = fixture(t, () => () => {})
  const root = await temporary(t)
  const oversized = join(root, 'oversized.pem')
  const malformed = join(root, 'malformed.pem')
  const directory = join(root, 'directory')
  await mkdir(directory)
  await writeFile(oversized, '')
  await truncate(oversized, 1024 * 1024 + 1)
  await writeFile(malformed, 'synthetic-key-material-do-not-return')
  const input = { host: '127.0.0.1', port: 0, modelIds: ['ready'], keyPath: malformed }
  for (const certPath of ['relative.pem', directory, oversized, join(root, 'nonexistent.pem')]) {
    await assert.rejects(gateway.start({ ...input, certPath }), error => {
      assert.equal(error.code, 'PUBLISHED_API_INVALID_TLS_FILES')
      assert.equal(error.cause, undefined)
      assert(!error.message.includes(root))
      return true
    })
    assert.deepEqual(gateway.snapshot(), stopped)
  }
  await assert.rejects(gateway.start({ ...input, certPath: malformed }), error => {
    assert.equal(error.code, 'PUBLISHED_API_INVALID_TLS')
    assert.equal(error.cause, undefined)
    assert(!error.message.includes('synthetic-key-material'))
    return true
  })
  assert.deepEqual(gateway.snapshot(), stopped)
})

tlsTest('IPv6 HTTPS returns a fresh session and token on restart and contains handler failures', async t => {
  const { certPath, keyPath, ca } = await certificate(t)
  const { gateway } = fixture(t, (_manager, { getApiKey, modelIds, allowedOrigins }) => {
    assert(Object.isFrozen(modelIds))
    assert.deepEqual(allowedOrigins, ['https://browser.example', 'http://[::1]:8000'])
    return (req, res) => {
      const apiKey = getApiKey()
      if (req.headers.authorization !== 'Bearer ' + apiKey) return res.writeHead(401).end()
      if (req.url === '/failure') throw new Error('fixture secret ' + apiKey + ' ' + keyPath)
      res.end(JSON.stringify(modelIds))
    }
  })
  const input = { host: '0:0:0:0:0:0:0:1', port: 0, modelIds: ['ready'], certPath, keyPath,
    allowedOrigins: ['HTTPS://BROWSER.example:443/', 'https://browser.example', 'http://[0:0:0:0:0:0:0:1]:8000/'] }
  const pending = gateway.start(input)
  input.modelIds[0] = 'disabled'
  await Promise.resolve()
  const starting = gateway.snapshot()
  assert.equal(starting.status, 'starting')
  assert.equal(starting.baseURL, null)
  assert.match(starting.sessionId, /^[a-f0-9-]{36}$/)
  assert.deepEqual(starting.modelIds, ['ready'])
  const duplicate = assert.rejects(gateway.start({ ...input, modelIds: ['ready'] }), { code: 'PUBLISHED_API_ALREADY_RUNNING', status: 409 })
  const first = await pending
  await duplicate
  assert.match(first.apiKey, /^[a-f0-9]{64}$/)
  assert.equal(first.publishedApi.host, '::1')
  assert.equal(first.publishedApi.sessionId, starting.sessionId)
  assert.equal(first.publishedApi.baseURL, `https://[::1]:${first.publishedApi.port}/v1`)
  assert(!JSON.stringify(first.publishedApi).includes(first.apiKey))
  first.publishedApi.modelIds.push('disabled')
  first.publishedApi.allowedOrigins.push('https://wrong-origin.example')
  assert.deepEqual(gateway.snapshot().modelIds, ['ready'])
  assert.deepEqual(gateway.snapshot().allowedOrigins, ['https://browser.example', 'http://[::1]:8000'])

  const protocol = { ca, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' }
  const headers = { authorization: 'Bearer ' + first.apiKey }
  assert.deepEqual(await get(first.publishedApi.baseURL + '/models', { ...protocol, headers }),
    { status: 200, protocol: 'TLSv1.2', body: '["ready"]' })
  const older = { ca, minVersion: 'TLSv1.1', maxVersion: 'TLSv1.1', ciphers: 'DEFAULT@SECLEVEL=0' }
  await assert.rejects(get(first.publishedApi.baseURL + '/models', older))
  const response = await get(new URL('/failure', first.publishedApi.baseURL), { ...protocol, headers })
  assert.equal(response.status, 500)
  assert(!response.body.includes(first.apiKey))
  assert(!response.body.includes(keyPath))

  assert.deepEqual(await gateway.stop(), { publishedApi: stopped })
  const second = await gateway.start({ ...input, port: first.publishedApi.port, modelIds: ['ready'] })
  assert.equal(second.publishedApi.baseURL, first.publishedApi.baseURL)
  assert.notEqual(second.publishedApi.sessionId, first.publishedApi.sessionId)
  assert.notEqual(second.apiKey, first.apiKey)
  assert.equal((await get(second.publishedApi.baseURL + '/models', { ...protocol, headers })).status, 401)
})

tlsTest('publication rejects a binding changed while TLS is starting', async t => {
  const { certPath, keyPath } = await certificate(t)
  const { gateway, manager } = fixture(t)
  const pending = gateway.start({ host: '::1', port: 0, modelIds: ['ready'], certPath, keyPath })
  await Promise.resolve()
  assert.equal(gateway.snapshot().status, 'starting')
  manager.publicationBinding = () => 'fixture-binding-after-start'
  await assert.rejects(pending, { code: 'PUBLISHED_API_MODEL_CHANGED', status: 409 })
  assert.deepEqual(gateway.snapshot(), stopped)
})

tlsTest('HTTPS startup and reload validate the selected IP and preserve live connections', async t => {
  const host = process.env.LOCALINFER_PUBLISHED_TEST_ADDR || '::1'
  const first = await certificate(t, { address: host })
  const next = await certificate(t, { address: host, days: 3 })
  const wrongAddress = await certificate(t, { addresses: ['192.0.2.55'] })
  const oldCert = new X509Certificate(first.ca)
  const newCert = new X509Certificate(next.ca)
  const streamGate = Promise.withResolvers()
  const { gateway } = fixture(t, (_manager, { getApiKey }) => async (req, res) => {
    if (req.headers.authorization !== 'Bearer ' + getApiKey()) return res.writeHead(401).end()
    if (req.url !== '/v1/stream') return res.end('ok')
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: before\n\n')
    await streamGate.promise
    res.end('data: [DONE]\n\n')
  })
  try {
    const input = { host, port: 0, modelIds: ['ready'], certPath: first.certPath, keyPath: first.keyPath }
    const wrongInput = { ...input, certPath: wrongAddress.certPath, keyPath: wrongAddress.keyPath }
    const mismatchedIP = { code: 'PUBLISHED_API_TLS_IP_MISMATCH', status: 400 }
    assert.equal((await inspectPublicationTLS(input)).name, host)
    await assert.rejects(inspectPublicationTLS(wrongInput), mismatchedIP)
    await assert.rejects(gateway.start(wrongInput), mismatchedIP)
    assert.deepEqual(gateway.snapshot(), stopped)

    const expired = t.mock.method(Date, 'now', () => Date.parse(oldCert.validTo))
    try {
      await assert.rejects(gateway.start(input), { code: 'PUBLISHED_API_TLS_OUTSIDE_VALIDITY' })
    } finally {
      expired.mock.restore()
    }
    assert.deepEqual(gateway.snapshot(), stopped)

    const { publishedApi, apiKey } = await gateway.start(input)
    const { baseURL, port, sessionId } = publishedApi
    assert.equal(publishedApi.canReloadTLS, true)
    assert.equal(publishedApi.tlsExpiresAt, new Date(oldCert.validTo).toISOString())
    const headers = { authorization: 'Bearer ' + apiKey }
    const protocol = { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' }
    const peer = async (ca, session) => {
      const socket = connectTLS({ host, port, ca, session, ...protocol })
      try {
        await once(socket, 'secureConnect', { signal: AbortSignal.timeout(2000) })
        assert(socket.authorized)
        return { fingerprint: socket.getPeerCertificate().fingerprint256, reused: socket.isSessionReused(), session: socket.getSession() }
      } finally {
        socket.end()
      }
    }
    const prior = await peer(first.ca)
    assert.equal(prior.fingerprint, oldCert.fingerprint256)
    assert(prior.session?.length > 0)
    assert.equal((await peer(first.ca, prior.session)).reused, true)
    const admitted = Promise.withResolvers()
    const stream = get(baseURL + '/stream', { ca: first.ca, headers }, admitted.resolve)
    stream.catch(admitted.reject)
    await admitted.promise

    await writeFile(first.certPath, wrongAddress.ca)
    await writeFile(first.keyPath, await readFile(wrongAddress.keyPath))
    await assert.rejects(gateway.reloadTLS(sessionId), mismatchedIP)
    assert.deepEqual(gateway.snapshot(), publishedApi)
    assert.equal((await peer(first.ca)).fingerprint, oldCert.fingerprint256)

    await writeFile(first.certPath, next.ca)
    await assert.rejects(gateway.reloadTLS(sessionId), error => {
      assert.equal(error.code, 'PUBLISHED_API_INVALID_TLS')
      assert(!error.message.includes(first.keyPath))
      return true
    })
    assert.deepEqual(gateway.snapshot(), publishedApi)
    assert.equal((await peer(first.ca)).fingerprint, oldCert.fingerprint256)

    await writeFile(first.keyPath, await readFile(next.keyPath))
    await assert.rejects(gateway.reloadTLS('stale-publication'), { code: 'PUBLISHED_API_SESSION_CHANGED', status: 409 })
    const clock = t.mock.method(Date, 'now', () => Date.parse(newCert.validTo) + 1000)
    try {
      await assert.rejects(gateway.reloadTLS(sessionId), { code: 'PUBLISHED_API_TLS_OUTSIDE_VALIDITY' })
    } finally {
      clock.mock.restore()
    }
    assert.equal((await peer(first.ca)).fingerprint, oldCert.fingerprint256)

    const expiry = new Date(newCert.validTo).toISOString()
    assert.deepEqual(await gateway.reloadTLS(sessionId), { publishedApi: { ...publishedApi, tlsExpiresAt: expiry } })
    const refreshed = await peer(next.ca, prior.session)
    assert.equal(refreshed.reused, false)
    assert.equal(refreshed.fingerprint, newCert.fingerprint256)
    assert.equal((await get(baseURL + '/models', { ca: next.ca, headers })).status, 200)
    assert(!JSON.stringify(gateway.snapshot()).includes(apiKey))
    assert(!JSON.stringify(gateway.snapshot()).includes(first.certPath))
    streamGate.resolve()
    assert.equal((await stream).body, 'data: before\n\ndata: [DONE]\n\n')
    t.diagnostic(`Startup and reload rejected a mismatched certificate on ${host}. A valid reload replaced the certificate, and the live stream finished.`)
  } finally {
    streamGate.resolve()
    await gateway.close()
  }
})

tlsTest('a published hostname serves its matching DNS certificate over the selected IPv6 address', async t => {
  const { gateway } = fixture(t)
  const expected = process.env.LOCALINFER_PUBLISHED_TEST_ADDR || '::1'
  const choice = gateway.snapshot().bindAddresses.find(row => row.address === expected)
  assert.equal(choice?.family, 6, 'The configured IPv6 address must be offered for publication.')
  const host = choice.address
  const hostname = 'api.localinfer.example'
  const matching = await certificate(t, { addresses: [], dns: hostname })
  const unrelated = await certificate(t, { addresses: [], dns: 'other.localinfer.example' })
  const input = { host, port: 0, modelIds: ['ready'], publicHostname: 'API.LocalInfer.Example.' }
  await assert.rejects(gateway.start({ ...input, certPath: unrelated.certPath, keyPath: unrelated.keyPath }), {
    code: 'PUBLISHED_API_TLS_HOSTNAME_MISMATCH',
  })
  assert.deepEqual(gateway.snapshot(), stopped)
  const configuration = { ...input, certPath: matching.certPath, keyPath: matching.keyPath }
  const leaf = new X509Certificate(matching.ca)
  const tlsExpiresAt = new Date(leaf.validTo).toISOString()
  const paths = { certPath: matching.certPath, keyPath: matching.keyPath }
  assert.deepEqual(await inspectPublicationTLS({ publicHostname: input.publicHostname, ...paths }), { name: hostname, tlsExpiresAt })
  await assert.rejects(inspectPublicationTLS({ host, ...paths }), { code: 'PUBLISHED_API_TLS_IP_MISMATCH' })
  await assert.rejects(inspectPublicationTLS({ publicHostname: hostname, ...paths, keyPath: unrelated.keyPath }), {
    code: 'PUBLISHED_API_INVALID_TLS',
  })
  const clock = t.mock.method(Date, 'now', () => Date.parse(leaf.validTo) + 1000)
  try {
    await assert.rejects(inspectPublicationTLS({ host, ...paths }), { code: 'PUBLISHED_API_TLS_OUTSIDE_VALIDITY' })
    await assert.rejects(gateway.start(configuration), { code: 'PUBLISHED_API_TLS_OUTSIDE_VALIDITY' })
  } finally {
    clock.mock.restore()
  }
  assert.deepEqual(gateway.snapshot(), stopped)

  const { publishedApi, apiKey } = await gateway.start(configuration)
  assert.equal(publishedApi.host, host)
  assert.equal(publishedApi.publicHostname, hostname)
  assert.equal(publishedApi.baseURL, `https://${hostname}:${publishedApi.port}/v1`)
  const namedRequest = () => get(publishedApi.baseURL + '/models', {
    ca: matching.ca, headers: { authorization: 'Bearer ' + apiKey },
    lookup: (name, options, resolve) => {
      assert.equal(name, hostname)
      if (options.all) resolve(null, [{ address: host, family: 6 }])
      else resolve(null, host, 6)
    },
  })
  const list = await namedRequest()
  assert.equal(list.status, 200)
  assert.deepEqual(JSON.parse(list.body).data.map(model => model.id), ['ready'])
  await writeFile(matching.certPath, unrelated.ca)
  await writeFile(matching.keyPath, await readFile(unrelated.keyPath))
  await assert.rejects(gateway.reloadTLS(publishedApi.sessionId), { code: 'PUBLISHED_API_TLS_HOSTNAME_MISMATCH' })
  assert.deepEqual(gateway.snapshot(), publishedApi)
  assert.equal((await namedRequest()).status, 200)
  t.diagnostic(`Verified the DNS-only certificate for ${hostname} at ${host} on ${choice.interfaceName}.`)
})

tlsTest('IPv4 bind failure leaves no published state and close permanently disposes the gateway', async t => {
  const { certPath, keyPath } = await certificate(t)
  const { gateway } = fixture(t, () => (_req, res) => res.end('ok'))
  const occupant = createServer()
  occupant.listen(0, '127.0.0.1')
  await once(occupant, 'listening')
  t.after(() => new Promise(done => occupant.close(done)))
  const input = { host: '127.0.0.1', port: occupant.address().port, modelIds: ['ready'], certPath, keyPath }
  await assert.rejects(gateway.start(input), { code: 'PUBLISHED_API_PORT_IN_USE', status: 409 })
  assert.deepEqual(gateway.snapshot(), stopped)

  const started = gateway.start({ ...input, port: 0 })
  const closing = gateway.close()
  const rejected = assert.rejects(gateway.start({ ...input, port: 0 }), { code: 'PUBLISHED_API_CLOSED', status: 409 })
  const result = await started
  assert.match(result.publishedApi.baseURL, /^https:\/\/127\.0\.0\.1:\d+\/v1$/)
  await closing
  await rejected
  assert.deepEqual(await gateway.stop(), { publishedApi: stopped })
  await gateway.close()
})

tlsTest('stop closes active HTTPS responses and TCP sockets still handshaking', async t => {
  const { certPath, keyPath, ca } = await certificate(t)
  const { gateway } = fixture(t, () => (_req, res) => {
    res.writeHead(200)
    res.write('partial response')
  })
  const { publishedApi } = await gateway.start({ host: '127.0.0.1', port: 0, modelIds: ['ready'], certPath, keyPath })
  const tlsHandshake = createConnection({ host: publishedApi.host, port: publishedApi.port })
  t.after(() => tlsHandshake.destroy())
  const handshakeClosed = new Promise(done => tlsHandshake.once('close', done))
  await once(tlsHandshake, 'connect')
  const client = request(publishedApi.baseURL + '/request', { agent: false, ca })
  t.after(() => client.destroy())
  const clientClosed = new Promise(done => client.once('close', done))
  const responsePending = once(client, 'response')
  client.end()
  const [response] = await responsePending
  response.on('error', () => {})
  response.resume()
  await gateway.stop()
  await Promise.all([handshakeClosed, clientClosed])
  assert.equal(response.complete, false)
  assert.deepEqual(gateway.snapshot(), stopped)
})

tlsTest('waiting to stop completes an active HTTPS stream and limits the wait for a stalled stream', async t => {
  const host = process.env.LOCALINFER_PUBLISHED_TEST_ADDR || '::1'
  const { certPath, keyPath, ca } = await certificate(t, { address: host })
  const agent = new Agent({ keepAlive: true, ca })
  let gate = Promise.withResolvers()
  const { gateway } = fixture(t, () => async (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: first\n\n')
    await gate.promise
    res.end('data: [DONE]\n\n')
  })
  const options = { host, port: 0, modelIds: ['ready'], certPath, keyPath }
  let pendingHandshake
  const openStream = async baseURL => {
    const chunk = Promise.withResolvers()
    const response = get(baseURL + '/stream', { agent }, chunk.resolve)
    response.catch(chunk.reject)
    await chunk.promise
    return { response }
  }
  try {
    const first = await gateway.start(options)
    const { baseURL, sessionId, drainStopSeconds } = first.publishedApi
    assert.equal(drainStopSeconds, 10)
    await assert.rejects(gateway.stop('stale-session', { drain: true }), { status: 409, code: 'PUBLISHED_API_SESSION_CHANGED' })
    pendingHandshake = createConnection({ host, port: first.publishedApi.port })
    const handshakeClosed = once(pendingHandshake, 'close', { signal: AbortSignal.timeout(2000) })
    handshakeClosed.catch(() => {})
    await once(pendingHandshake, 'connect', { signal: AbortSignal.timeout(2000) })
    const stream = await openStream(baseURL)
    const stopping = gateway.stop(sessionId, { drain: true })
    await Promise.resolve()
    assert.equal(gateway.snapshot().status, 'stopping')
    await assert.rejects(get(baseURL + '/new-request', { ca }), { code: 'ECONNREFUSED' })
    await handshakeClosed
    assert.equal(gateway.snapshot().status, 'stopping')
    gate.resolve()
    assert.equal((await stream.response).body, 'data: first\n\ndata: [DONE]\n\n')
    assert.deepEqual(await stopping, { publishedApi: stopped })

    gate = Promise.withResolvers()
    const second = await gateway.start(options)
    const stalled = await openStream(second.publishedApi.baseURL)
    const interrupted = assert.rejects(stalled.response)
    const originalTimer = globalThis.setTimeout
    let deadlineMs
    const timer = t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
      if (ms === drainStopSeconds * 1000) { deadlineMs = ms; return originalTimer(callback, 30, ...args) }
      return originalTimer(callback, ms, ...args)
    })
    try {
      assert.deepEqual(await gateway.stop(second.publishedApi.sessionId, { drain: true }), { publishedApi: stopped })
    } finally { timer.mock.restore() }
    await interrupted
    assert.equal(deadlineMs, 10000)
    t.diagnostic(`HTTPS on ${host} closed an incomplete handshake, completed an accepted stream, and applied the bounded deadline to a stalled stream.`)
  } finally {
    pendingHandshake?.destroy()
    gate.resolve()
    agent.destroy()
    await gateway.close()
  }
})
