import assert from 'node:assert/strict'
import test from 'node:test'
import { authorizeRequest } from '../lib/operator-auth.js'

function request({ remoteAddress = '127.0.0.1', localAddress = '127.0.0.1', localPort = 18088, headers = {} } = {}) {
  return {
    socket: { remoteAddress, localAddress, localPort },
    headers: { host: '127.0.0.1:18088', ...headers },
  }
}

const unexpectedRPC = () => assert.fail('This request must not call the legacy RPC.')

test('Host Peer admission is restricted to live loopback owners and never repeats a carrier decision', async () => {
  const abort = new AbortController()
  const peer = {principal:{kind:'owner'}, signal:abort.signal}
  const incoming = request(); let calls=0
  const connection={admit(req){assert.equal(req,incoming);calls++;return {peer}}}
  assert.equal((await authorizeRequest(incoming, unexpectedRPC, connection, peer)).ok,true)
  assert.equal(calls,0)
  assert.equal((await authorizeRequest(incoming, unexpectedRPC, connection)).ok,true)
  assert.equal(calls,1)
  assert.equal((await authorizeRequest(request({remoteAddress:'192.0.2.50'}), unexpectedRPC,connection,peer)).status,403)
  assert.equal((await authorizeRequest(incoming,unexpectedRPC,connection,{...peer,principal:{kind:'other'}})).status,403)
  abort.abort()
  assert.equal((await authorizeRequest(incoming,unexpectedRPC,connection,peer)).status,401)
  for (const rejection of [401,403,503]) {
    assert.equal((await authorizeRequest(incoming,unexpectedRPC,{admit:()=>({rejection})})).status,rejection)
  }
  assert.equal((await authorizeRequest(incoming,unexpectedRPC,{admit(){throw Error('bad verifier')}})).status,503)
})

test('the Host Connection service receives the original request without a second HTTP call', async () => {
  const incoming = request({ headers: { cookie: 'fixture-session=opaque', origin: 'http://127.0.0.1:18088' } })
  const connection = { requestRejection(input) {
    assert.equal(this, connection)
    assert.equal(input, incoming)
  } }
  const result = await authorizeRequest(incoming, unexpectedRPC, connection)
  assert.deepEqual(result, { ok: true })
})

test('Host denial or failure ends authorization without trying the compatibility route', async () => {
  let legacyCalls = 0
  const legacy = () => { legacyCalls++; return Response.json({ result: { ok: true, value: [] } }) }
  for (const [check, expected] of [
    [() => 401, 401], [() => 403, 403], [() => false, 503], [() => null, 503],
    [() => { throw new Error('Host is unavailable') }, 503],
  ]) {
    const result = await authorizeRequest(request(), legacy, { requestRejection: check })
    assert.equal(result.ok, false)
    assert.equal(result.status, expected)
  }
  assert.equal(legacyCalls, 0)
})

test('management rejects non-loopback connections before the Host decision', async () => {
  let hostCalls = 0
  const connection = { requestRejection() { hostCalls++ } }
  for (const address of ['192.0.2.1', '2001:db8::1', '::ffff:192.0.2.1', '127.invalid', '']) {
    const result = await authorizeRequest(request({ remoteAddress: address }), unexpectedRPC, connection)
    assert.equal(result.status, 403)
  }
  assert.equal(hostCalls, 0)
  for (const address of ['127.0.0.1', '127.0.0.2', '::1', '::ffff:127.0.0.1', '::ffff:7f00:1']) {
    assert.deepEqual(await authorizeRequest(request({ remoteAddress: address }), unexpectedRPC, connection), { ok: true })
  }
})

test('legacy authorization retains the browser authority and cookie, including IPv6 listeners', async () => {
  const cookie = 'fixture-session=opaque'
  const variants = [
    { address: '127.0.0.1', host: 'localhost:18088', upstream: 'http://127.0.0.1:18088' },
    { address: '::1', host: '[::1]:18088', upstream: 'http://[::1]:18088' },
  ]
  for (const { address, host, upstream } of variants) {
    const incoming = request({ remoteAddress: address, localAddress: address, headers: { host, cookie, origin: 'http://' + host } })
    const result = await authorizeRequest(incoming, async (url, options) => {
      assert.equal(url, upstream + '/api/llm/listProviders')
      assert.equal(options.headers.host, host)
      assert.equal(options.headers.cookie, cookie)
      assert.equal(options.method, 'POST')
      assert.equal(options.redirect, 'error')
      assert.equal(JSON.parse(options.body).method, 'llm/listProviders')
      return Response.json({ result: { ok: true, value: [] } })
    })
    assert.deepEqual(result, { ok: true })
  }
})

test('legacy authorization requires a local authority and a successful Host envelope', async () => {
  let legacyCalls = 0
  const legacy = () => { legacyCalls++; return Response.json({ result: { ok: true, value: [] } }) }
  for (const headers of [
    { host: undefined }, { host: 'external.invalid:18088' }, { host: '127.0.0.1:38080' },
    { origin: 'https://127.0.0.1:18088' }, { origin: 'null' }, { 'sec-fetch-site': 'cross-site' },
  ]) {
    assert.equal((await authorizeRequest(request({ headers }), legacy)).status, 403)
  }
  assert.equal(legacyCalls, 0)
  for (const [reply, expected] of [
    [new Response('', { status: 401 }), 401], [new Response('', { status: 403 }), 403],
    [new Response('', { status: 404 }), 503], [new Response('<html></html>'), 503],
    [Response.json({ result: { ok: true, value: null } }), 503],
  ]) {
    assert.equal((await authorizeRequest(request(), () => reply)).status, expected)
  }
})
