import { generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { isIP } from 'node:net'

// Minimal DER encoding for an ephemeral X.509 test certificate.
function der(tag, ...parts) {
  const value = Buffer.concat(parts)
  let length
  if (value.length < 128) length = Buffer.from([value.length])
  else if (value.length < 256) length = Buffer.from([0x81, value.length])
  else length = Buffer.from([0x82, value.length >>> 8, value.length & 0xff])
  return Buffer.concat([Buffer.from([tag]), length, value])
}

const sequence = (...parts) => der(0x30, ...parts)
const oid = hex => der(0x06, Buffer.from(hex, 'hex'))

function certificateTime(timestamp) {
  const date = new Date(timestamp)
  const text = date.toISOString().slice(0, 19).replace(/[-:T]/g, '') + 'Z'
  const year = date.getUTCFullYear()
  return year >= 1950 && year < 2050
    ? der(0x17, Buffer.from(text.slice(2), 'ascii'))
    : der(0x18, Buffer.from(text, 'ascii'))
}

function ipBytes(address) {
  const family = isIP(address)
  if (family === 4) return Buffer.from(address.split('.').map(Number))
  if (family !== 6 || address.includes('%')) throw new TypeError('Expected an IPv4 or unscoped IPv6 address.')
  const canonical = new URL(`http://[${address}]`).hostname.slice(1, -1)
  const [head, tail] = canonical.split('::')
  const prefix = head ? head.split(':') : []
  const suffix = tail ? tail.split(':') : []
  const words = tail === undefined ? prefix : [...prefix, ...Array(8 - prefix.length - suffix.length).fill('0'), ...suffix]
  const bytes = Buffer.alloc(16)
  for (const [index, word] of words.entries()) bytes.writeUInt16BE(Number.parseInt(word, 16), index * 2)
  return bytes
}

export function createTestCertificate(ipAddresses = ['127.0.0.1', '::1']) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const algorithm = sequence(oid('2a8648ce3d040302')) // ecdsa-with-SHA256
  const name = sequence(der(0x31, sequence(oid('550403'), der(0x0c, Buffer.from('LocalInfer HTTPS test')))))
  const now = Date.now()
  const validity = sequence(certificateTime(now - 60_000), certificateTime(now + 3_600_000))
  const addresses = sequence(...ipAddresses.map(address => der(0x87, ipBytes(address))))
  const subjectAltName = sequence(oid('551d11'), der(0x04, addresses))
  const serverAuth = sequence(oid('551d25'), der(0x04, sequence(oid('2b06010505070301'))))
  const body = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))), // X.509 version 3
    der(0x02, Buffer.from([1]), randomBytes(15)),
    algorithm, name, validity, name, publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, sequence(subjectAltName, serverAuth)),
  )
  const signature = der(0x03, Buffer.from([0]), sign('sha256', body, privateKey))
  const encoded = sequence(body, algorithm, signature).toString('base64').match(/.{1,64}/g).join('\n')
  return {
    certificate: `-----BEGIN CERTIFICATE-----\n${encoded}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  }
}
