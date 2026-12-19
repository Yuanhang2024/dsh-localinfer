import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { posix } from 'node:path'
import { BACKEND_IDS, backendFor, isLlamaBackend } from './backends.js'

export const REMOTE_ROOT_LIMIT = 16
export const REMOTE_MODEL_LIMIT = 160
export const REMOTE_RUNTIME_LIMIT = 80
const FORMATS = new Set(['gguf', 'ninfer', 'basalt', 'rad', 'hf-directory', 'mlx', 'exl3'])
const COMPONENTS = new Set(['text', 'vision', 'mtp', 'dflash', 'dflash2', 'dspark', 'engram', 'draft'])
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const label = (value, fallback = '') => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 400) : fallback
const id = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_.-]{0,159}$/i.test(value)

export const remotePath = value => typeof value === 'string' && value.length <= 4096 &&
  posix.isAbsolute(value) && !/[\u0000-\u001f\u007f]/.test(value) && posix.normalize(value) !== '/'

export function remoteRoots(values) {
  if (!Array.isArray(values) || !values.length || values.length > REMOTE_ROOT_LIMIT || !values.every(remotePath)) {
    throw Object.assign(new Error('请输入 1–16 个远端绝对目录路径'), { code: 'INVALID_REMOTE_ROOTS', status: 400 })
  }
  return [...new Set(values.map(value => posix.normalize(value)))]
}

// Saved peers predate addressFamily and always used ssh -6. An IPv4 literal
// is the only unambiguous exception, as it never worked with that policy.
function legacyFamily(host) { return isIP(host) === 4 ? 'ipv4' : 'ipv6' }

// A single device token from the installed worker, never a flag or a device list.
export const rpcDeviceId = value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/.test(value)

export function checkedAddressFamily(value = 'ipv6') {
  if (!['auto', 'ipv4', 'ipv6'].includes(value)) {
    throw Object.assign(new Error('SSH 地址族必须是 auto、ipv4 或 ipv6'), { code: 'INVALID_SSH_ADDRESS_FAMILY', status: 400 })
  }
  return value
}

export function sshDestination(node) {
  const invalid = () => Object.assign(new Error('SSH 主机需要有效的主机名、IPv4 或 IPv6 地址'), { code: 'INVALID_SSH_HOST', status: 400 })
  const value = node.host
  if (typeof value !== 'string' || !value || value.length > 255) throw invalid()
  const host = value.replace(/^\[([^\]]+)\]$/, '$1')
  const [address, zone, extra] = host.split('%')
  const literal = isIP(address)
  if (host.length > 253 || (host !== value && literal !== 6) || extra !== undefined ||
      zone !== undefined && (literal !== 6 || !/^[A-Za-z0-9_.-]+$/.test(zone))) throw invalid()
  if (literal === 6) {
    const canonical = new URL(`http://[${address}]/`).hostname
    if (canonical === '[::]' || canonical.startsWith('[::ffff:')) throw invalid()
  } else if (literal === 4) {
    if (address === '0.0.0.0') throw invalid()
  } else if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(host) || host.includes('..') ||
      /^(?:0x[\da-f]+|\d+)(?:\.(?:0x[\da-f]+|\d+))*\.?$/i.test(host)) {
    // Reject ambiguous integer, abbreviated and octal spellings of IPv4.
    throw invalid()
  }
  const addressFamily = checkedAddressFamily(node.addressFamily === undefined ? legacyFamily(host) : node.addressFamily)
  if (literal && addressFamily !== 'auto' && addressFamily !== `ipv${literal}`) {
    throw Object.assign(new Error('SSH 主机地址与所选地址族不匹配'), { code: 'INVALID_SSH_ADDRESS_FAMILY', status: 400 })
  }
  return { host, addressFamily }
}

export function sshFamilyArgs({ addressFamily }) {
  return addressFamily === 'auto' ? [] : [addressFamily === 'ipv4' ? '-4' : '-6']
}

// Auto leaves DNS and SSH aliases to OpenSSH. The two loopback endpoints
// must agree with the agent's managed --host independently of that route.
export function tunnelLoopback({ host, addressFamily }) {
  return addressFamily === 'ipv6' || addressFamily === 'auto' && isIP(host) === 6 ? '::1' : '127.0.0.1'
}

export function sshNodeIdentity(node) {
  const original = legacyFamily(node.host)
  const family = node.addressFamily ?? original
  return createHash('sha256').update(JSON.stringify([
    node.kind, node.host, node.port, node.user ?? '', node.identityFile ?? '',
    node.agentPath ?? '', node.nodePath ?? '', node.remoteRoot ?? '',
    // Keep the exact pre-upgrade digest (including its derived model key).
    ...(family === original ? [] : [family]),
  ])).digest('hex')
}

export function peerInventory(payload) {
  if (!plain(payload) || !Number.isSafeInteger(payload.agentVersion) || payload.agentVersion < 2 || !Array.isArray(payload.models) || !Array.isArray(payload.runtimes)) {
    throw Object.assign(new Error('此 SSH 节点需要支持目录扫描的 LocalInfer Agent'), { code: 'SSH_AGENT_UPGRADE_REQUIRED', status: 409 })
  }
  const models = []
  const runtimes = []
  const modelIds = new Set()
  const runtimeIds = new Set()
  for (const row of payload.models.slice(0, REMOTE_MODEL_LIMIT)) {
    if (!plain(row) || !id(row.id) || modelIds.has(row.id) || !remotePath(row.path) || !FORMATS.has(row.format)) continue
    const compatibleBackends = Array.isArray(row.compatibleBackends)
      ? [...new Set(row.compatibleBackends.filter(name => BACKEND_IDS.includes(name) && !backendFor(name).endpointOnly))]
      : []
    models.push({
      id: row.id, name: label(row.name) || label(posix.basename(row.path)) || row.id, path: row.path, format: row.format,
      available: row.available === true, compatibleBackends, requiresEngram: row.requiresEngram === true,
      bytes: Number.isSafeInteger(row.bytes) && row.bytes >= 0 ? row.bytes : null,
      contextWindow: Number.isSafeInteger(row.contextWindow) && row.contextWindow > 0 ? Math.min(row.contextWindow, 1048576) : null,
      components: Array.isArray(row.components) ? [...new Set(row.components.filter(name => COMPONENTS.has(name)))] : ['text'],
      reason: label(row.reason) || null,
    })
    modelIds.add(row.id)
  }
  for (const row of payload.runtimes.slice(0, REMOTE_RUNTIME_LIMIT)) {
    if (!plain(row) || !id(row.id) || runtimeIds.has(row.id) || !remotePath(row.path) || !BACKEND_IDS.includes(row.backendId)) continue
    runtimes.push({ id: row.id, name: label(row.name) || label(posix.basename(row.path)) || row.id, path: row.path,
      backendId: row.backendId, available: row.available === true, reason: label(row.reason) || null })
    runtimeIds.add(row.id)
  }
  const issues = Array.isArray(payload.issues) ? payload.issues.slice(0, 60).filter(plain).map(issue => ({
    path: label(issue.path), code: label(issue.code), message: label(issue.message),
  })) : []
  return { models, runtimes, issues, truncated: payload.truncated === true || payload.models.length > REMOTE_MODEL_LIMIT || payload.runtimes.length > REMOTE_RUNTIME_LIMIT }
}

const SAFE_TUNING = {
  llamacpp: 'ctx-size parallel threads threads-batch n-predict batch-size ubatch-size n-gpu-layers flash-attn cache-type-k cache-type-v cache-ram cache-prompt no-cache-prompt no-cont-batching fit mmap no-mmap mlock load-mode lazy-mode kv-unified no-kv-unified jinja no-jinja metrics perf no-webui no-mmproj reasoning reasoning-format reasoning-preserve reasoning-effort temp top-k top-p min-p repeat-penalty seed spec-type spec-draft-ngl spec-draft-n-max spec-draft-n-min spec-draft-p-min spec-ngram-simple-size-n spec-ngram-simple-size-m spec-ngram-simple-min-hits spec-ngram-mod-n-min'.split(' '),
  ninfer: 'max-context max-concurrency prefill-chunk kvmem-budget kvmem-gen-reserve kvmem-host-mib kvmem-lrfu kvmem-lrfu-lambda kvmem-lrfu-top-frac kv-dtype spec draft-tokens ngram-draft-tokens vision vision-residency rope-yarn mtp-attention-window default-max-tokens default-thinking-budget default-reasoning-effort no-webui derive-session-keys device-profile log-level log-stats-interval-ms'.split(' '),
  tensorfold: 'backend context kv-cache parallel max-tokens temperature top-p top-k min-p prompt-cache-gib thinking-budget reasoning-effort thinking no-thinking no-drafts'.split(' '),
}

export function remoteTuningKeys(backendId) {
  const key = isLlamaBackend(backendId) ? 'llamacpp' : backendId
  return Object.hasOwn(SAFE_TUNING, key) ? [...SAFE_TUNING[key]] : []
}

export function remoteContextKey(backendId) {
  if (isLlamaBackend(backendId)) return 'ctx-size'
  if (backendId === 'tensorfold') return 'context'
  if (backendId === 'sglang') return 'context-length'
  if (backendId === 'vllm' || backendId === 'radiance') return 'max-model-len'
  return 'max-context'
}

export function remoteModelOptions(backendId, context) {
  const options = { [remoteContextKey(backendId)]: context }
  if (isLlamaBackend(backendId) || backendId === 'tensorfold') return { ...options, parallel: 1 }
  if (backendId === 'sglang') return { ...options, 'max-running-requests': 1 }
  if (backendId === 'vllm' || backendId === 'radiance') return { ...options, 'max-num-seqs': 1 }
  if (backendId === 'basalt') return { ...options, 'max-running': 1 }
  return { ...options, 'max-concurrency': 1 }
}

export function validateRemoteBinding(binding) {
  if (!plain(binding) || !/^[a-f0-9]{64}$/.test(binding.connection ?? '') || !id(binding.runtimeId) ||
      typeof binding.runtimeName !== 'string' || !binding.runtimeName || binding.runtimeName.length > 400 ||
      !FORMATS.has(binding.format) || (binding.bytes !== null && (!Number.isSafeInteger(binding.bytes) || binding.bytes < 0)) ||
      !Array.isArray(binding.components) || binding.components.length > COMPONENTS.size || binding.components.some(value => !COMPONENTS.has(value))) return false
  try { remoteRoots(binding.modelRoots); remoteRoots(binding.runtimeRoots) } catch { return false }
  return true
}
