import assert from 'node:assert/strict'
import dns from 'node:dns/promises'
import { EventEmitter } from 'node:events'
import https from 'node:https'
import { Readable } from 'node:stream'
import test from 'node:test'
import {
  ModelDownloadError, openModelDownload, parseModelDownloadUrl, resolveModelDownload, validateDownloadNetwork,
} from '../lib/model-download-source.js'

const commit = 'a'.repeat(40)
const blob = 'b'.repeat(40)
const checksum = 'c'.repeat(64)
const v4 = { family: 4, address: '8.8.8.8' }
const v6 = { family: 6, address: '2606:4700::1111' }
const json = (value, headers) => ({ body: JSON.stringify(value), headers: { 'content-type': 'application/json', ...headers } })

function mockNetwork(t, answer, reply) {
  const lookup = t.mock.method(dns, 'lookup', async hostname => answer(hostname))
  const request = t.mock.method(https, 'request', (options, onResponse) => {
    const req = new EventEmitter()
    req.destroy = error => req.emit('error', error)
    req.end = () => {
      const result = reply(options)
      queueMicrotask(() => {
        if (result instanceof Error) return req.emit('error', result)
        const incoming = Readable.from(result.body === undefined ? [] : [Buffer.from(result.body)])
        incoming.statusCode = result.status ?? 200
        incoming.headers = result.headers ?? {}
        incoming.setTimeout = (time, onTimeout) => {
          assert.ok(time > 0)
          if (result.timeout) queueMicrotask(onTimeout)
        }
        onResponse(incoming)
      })
    }
    return req
  })
  return { lookup: lookup.mock, request: request.mock }
}

test('parse supported model links and strip sensitive or unrelated parameters', () => {
  const root = 'https://huggingface.co/owner/name'
  assert.deepEqual(parseModelDownloadUrl(root), {
    provider: 'huggingface', repo: 'owner/name', revision: null, path: null, sourceUrl: root,
  })
  assert.deepEqual(parseModelDownloadUrl(` ${root}/tree/refs%2Fheads%2Fmain/sub%20dir#section `), {
    provider: 'huggingface', repo: 'owner/name', revision: 'refs/heads/main', path: 'sub dir',
    pathType: 'directory', sourceUrl: `${root}/tree/refs%2Fheads%2Fmain/sub%20dir`,
  })
  assert.equal(parseModelDownloadUrl(`${root}/blob/main/q/model.gguf?download=true`).path, 'q/model.gguf')
  assert.equal(parseModelDownloadUrl(`${root}/resolve/main/q/model.gguf?token=discard`).sourceUrl, `${root}/resolve/main/q/model.gguf`)
  const ms = 'https://www.modelscope.cn/models/Owner/Name'
  assert.equal(parseModelDownloadUrl(ms).provider, 'modelscope')
  assert.equal(parseModelDownloadUrl(`${ms}/files`).path, null)
  assert.equal(parseModelDownloadUrl(`${ms}/files?revision=v1&filePath=q%2Fm.gguf`).path, 'q/m.gguf')
  assert.equal(parseModelDownloadUrl(`${ms}/resolve/v1/q/m.gguf`).revision, 'v1')
  assert.equal(parseModelDownloadUrl(`${ms}/file/v1/q/m.gguf`).pathType, 'file')
  assert.equal(parseModelDownloadUrl('https://modelscope.cn/api/v1/models/Owner/Name/repo?Revision=v1&FilePath=q%2Fm.gguf&token=ignore').sourceUrl,
    'https://modelscope.cn/api/v1/models/Owner/Name/repo?Revision=v1&FilePath=q%2Fm.gguf')
  assert.equal(validateDownloadNetwork(), 'dual')
  assert.equal(validateDownloadNetwork('ipv6'), 'ipv6')
  assert.equal(validateDownloadNetwork('ipv4'), 'ipv4')
  assert.throws(() => validateDownloadNetwork('v4'), { code: 'MODEL_DOWNLOAD_NETWORK' })
  assert.throws(() => validateDownloadNetwork(null), { code: 'MODEL_DOWNLOAD_NETWORK' })
})

test('reject malformed or unsafe URLs and paths before any normalization hides them', () => {
  const root = 'https://huggingface.co/owner/name'
  for (const input of [
    'http://huggingface.co/owner/name', 'https://@huggingface.co/owner/name', 'https://huggingface.co:444/owner/name',
    'https://huggingface.co.evil.test/owner/name', 'https://huggingface.co/datasets/owner/name', 'https://huggingface.co/owner/../owner/name',
    `${root}/blob/main/%2e%2e/README.md`, `${root}/resolve/main/sub%2Ffile.gguf`, `${root}/resolve/main/sub/%252e%252e`,
    `${root}/resolve/main/GIT~1/config`, `${root}/blob/main/.Git/config`, `${root}/blob/main/NUL.txt`,
    `${root}/blob/main/CON%20.txt`, `${root}/blob/main/FOO.`, `${root}/blob/main/C:%5Cfile`, `${root}/blob/main/has%00null`,
    `${root}/tree/refs%2F.%2Fmain`, `${root}/blob/main`,
    'https://modelscope.cn/models/Owner/Name/files?Revision=main&revision=master',
    'https://modelscope.cn/models/Owner/Name/files?FilePath=..%2Fmodel.gguf',
  ]) assert.throws(() => parseModelDownloadUrl(input), ModelDownloadError, input)
})

test('pin every HTTPS hop, fall back across public families, and forward only safe headers', async t => {
  const addresses = [
    { family: 4, address: '127.0.0.1' }, { family: 4, address: '100.64.1.2' },
    { family: 6, address: '::ffff:8.8.8.8' }, v6, v4,
  ]
  const { lookup, request } = mockNetwork(t, host => host === 'huggingface.co' ? addresses : [v6], options => {
    if (options.servername === 'huggingface.co' && options.family === 6) return Error('connect failed')
    if (options.servername === 'huggingface.co') return { status: 302, headers: { location: 'https://cas-bridge.xethub.hf.co/file?signature=opaque' } }
    return { status: 416 }
  })
  const response = await openModelDownload('https://huggingface.co/owner/name/resolve/main/m.gguf', {
    headers: { Range: 'bytes=200-', Cookie: 'secret', Authorization: 'secret', Host: 'bad.host', 'Accept-Encoding': 'gzip' },
  })
  assert.equal(response.statusCode, 416)
  response.destroy()
  assert.deepEqual(lookup.calls.map(call => call.arguments[0]), ['huggingface.co', 'cas-bridge.xethub.hf.co'])
  assert.deepEqual(request.calls.map(call => call.arguments[0].hostname), [v6.address, v4.address, v6.address])
  for (const { arguments: [options] } of request.calls) {
    assert.equal(options.agent, false)
    assert.equal(options.port, 443)
    assert.equal(options.rejectUnauthorized, true)
    assert.equal(options.headers.host, options.servername)
    assert.equal(options.headers.range, 'bytes=200-')
    assert.equal(options.headers['accept-encoding'], 'identity')
    assert.equal(options.headers.cookie, undefined)
    assert.equal(options.headers.authorization, undefined)
  }
})

test('an IPv4-only download rejects an IPv6-only redirect and private IPv4 addresses', async t => {
  const { request } = mockNetwork(t, host => host === 'huggingface.co' ? [v6, v4] : [v6, { family: 4, address: '127.0.0.1' }], () => ({
    status: 302, headers: { location: 'https://cdn-lfs.huggingface.co/path' },
  }))
  await assert.rejects(openModelDownload('https://huggingface.co/file', { network: 'ipv4' }), { code: 'MODEL_DOWNLOAD_IPV4_UNAVAILABLE' })
  assert.deepEqual(request.calls.map(call => call.arguments[0].hostname), [v4.address])
})

test('strict IPv6 rejects transition and non-global addresses even on an official redirect', async t => {
  const redirectHost = 'cdn-lfs-cn-1.modelscope.cn'
  const disallowed = [
    '::ffff:8.8.8.8', '2001::a01:102', '2002:0808:0808::', '64:ff9b::808:808', '64:ff9b:1::808:808',
    'fd01::1', 'fe80::1%eth0', '2001:db8::1', '3fff::1', '::1',
  ].map(address => ({ family: 6, address }))
  const { request } = mockNetwork(t, host => host === redirectHost ? [...disallowed, v4] : [v4, v6], () => ({
    status: 302, headers: { location: `https://${redirectHost}/blob?private=secret` },
  }))
  await assert.rejects(openModelDownload('https://modelscope.cn/file', { network: 'ipv6' }), {
    code: 'MODEL_DOWNLOAD_IPV6_UNAVAILABLE', status: 422, message: /公网原生 IPv6/,
  })
  assert.deepEqual(request.calls.map(call => call.arguments[0].hostname), [v6.address])
})

test('native IPv6 filters a public-prefix NAT64 address advertised by DNS64', async t => {
  const synthetic = { family: 6, address: '2606:4266::808:808' }
  const discovery = { family: 6, address: '2606:4266::c000:aa' }
  const { lookup, request } = mockNetwork(t, host => host === 'ipv4only.arpa' ? [discovery] : [synthetic, v6], () => ({ status: 200 }))
  const response = await openModelDownload('https://huggingface.co/file', { network: 'ipv6' })
  response.destroy()
  assert.deepEqual(lookup.calls.map(call => call.arguments[0]), ['huggingface.co', 'ipv4only.arpa'])
  assert.deepEqual(request.calls.map(call => call.arguments[0].hostname), [v6.address])
})

test('block host-changing redirects, keep signed queries out of errors, and support DNS cancellation', async t => {
  let failure = false
  const { request } = mockNetwork(t, hostname => hostname === 'modelscope.cn' ? new Promise(() => {}) : [v4], () => failure
    ? Error('connection refused https://huggingface.co/file?token=private')
    : { status: 302, headers: { location: 'https://untrusted.example/a?token=private' } })
  await assert.rejects(openModelDownload('https://huggingface.co/file'), { code: 'MODEL_DOWNLOAD_REDIRECT' })
  failure = true
  await assert.rejects(openModelDownload('https://huggingface.co/file?token=private'), error =>
    error.code === 'MODEL_DOWNLOAD_CONNECTION' && !error.message.includes('private') && error.cause === undefined)
  const controller = new AbortController()
  const pending = openModelDownload('https://modelscope.cn/file', { signal: controller.signal })
  controller.abort(new Error('private'))
  await assert.rejects(pending, { code: 'MODEL_DOWNLOAD_ABORTED' })
  assert.equal(request.callCount(), 2)
})

test('Hugging Face gets anonymous pinned metadata and groups a linked GGUF shard', async t => {
  const prefix = '/api/models/Owner/Model'
  const path = `${prefix}/tree/${commit}/gguf`
  const first = 'gguf/model-00001-of-00002.gguf'
  const second = 'gguf/model-00002-of-00002.gguf'
  const parsed = parseModelDownloadUrl('https://huggingface.co/Owner/Model/blob/refs%2Fheads%2Fmain/' + second)
  const { request } = mockNetwork(t, () => [v4, v6], options => {
    const url = new URL(options.path, 'https://huggingface.co')
    assert.equal(options.family, 6)
    assert.equal(options.headers.accept, 'application/json')
    if (url.pathname.endsWith('/revision/refs%2Fheads%2Fmain')) return json({ sha: commit, private: false, gated: false })
    assert.equal(url.pathname, path)
    assert.equal(url.searchParams.get('recursive'), 'false')
    return url.searchParams.has('cursor')
      ? json([{ path: second, type: 'file', size: 120, lfs: { size: 2_500_000_000, oid: checksum } }])
      : json([{ path: first, type: 'file', size: 2_000_000_000, lfs: { oid: checksum } }, { path: 'gguf/README.md', type: 'file', size: 1, oid: blob }],
        { link: `<${path}?recursive=false&cursor=next>; rel="next"` })
  })
  const result = await resolveModelDownload(parsed, { network: 'ipv6' })
  assert.equal(result.revision, commit)
  assert.deepEqual(result.files.map(({ path, size, sha256 }) => [path, size, sha256]), [[first, 2_000_000_000, checksum], [second, 2_500_000_000, checksum]])
  assert.ok(result.files.every(file => file.url.includes(`/resolve/${commit}/`)))
  assert.equal(request.callCount(), 3)
})

test('ModelScope queries a scoped tree using the actual ref SHA and publishes stable file URLs', async t => {
  const base = '/api/v1/models/Owner/Name'
  const file = 'sub/config.json'
  mockNetwork(t, () => [v4], options => {
    const url = new URL(options.path, 'https://modelscope.cn')
    if (url.pathname === `${base}/revisions`) return json({ Code: 200, Data: { RevisionMap: {
      Branches: [{ Revision: 'master', Sha: commit }], Tags: [],
    } } })
    assert.equal(url.pathname, `${base}/repo/files`)
    assert.equal(url.searchParams.get('Revision'), commit)
    assert.equal(url.searchParams.get('Root'), 'sub')
    assert.equal(url.searchParams.get('Recursive'), 'false')
    return json({ Code: 200, Data: { Files: [{ Path: file, Size: 65, Type: 'blob', Sha256: checksum, Revision: blob }] } })
  })
  assert.deepEqual(await resolveModelDownload(parseModelDownloadUrl('https://modelscope.cn/models/Owner/Name/resolve/master/' + file)), {
    revision: commit, files: [{ path: file, size: 65, sha256: checksum, url: `https://modelscope.cn${base}/repo?Revision=${commit}&FilePath=sub%2Fconfig.json` }],
  })
})

test('metadata refuses redirects to file bodies and rejects unsafe or conflicting manifests', async t => {
  const source = parseModelDownloadUrl('https://huggingface.co/owner/name')
  let outcome = 'redirect'
  const { request } = mockNetwork(t, () => [v4], options => {
    if (outcome === 'redirect') return { status: 302, headers: { location: `/owner/name/resolve/${commit}/model` } }
    if (!options.path.includes('/tree/')) return json({ sha: commit })
    return json(outcome === 'conflict'
      ? [{ path: 'Dir/a', type: 'file', size: 1 }, { path: 'dir/b', type: 'file', size: 2 }]
      : [{ path: 'config.json', type: 'file', size: 1, oid: blob }, { path: 'sub/COM1.txt', type: 'file', size: 2 }])
  })
  await assert.rejects(resolveModelDownload(source), { code: 'MODEL_DOWNLOAD_REDIRECT' })
  assert.equal(request.callCount(), 1)
  for (outcome of ['conflict', 'reserved']) await assert.rejects(resolveModelDownload(source), { code: 'MODEL_DOWNLOAD_PATH' })
})
