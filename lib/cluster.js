import { EventEmitter } from 'node:events'
import { spawn, execFile, fork } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, posix, win32, delimiter } from 'node:path'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { isLlamaBackend } from './backends.js'
import { isGpuUuid } from './device-binding.js'
import { findExecutable, gpuIdentity, gpuSensors, gpuSharesSystemMemory, isNvidia, memoryKindFor, mergeGpuReadings, parseNvidiaCsv, staleGpu, unsupportedNvidiaQuery } from './hardware.js'
import { MANAGED_KEY, formatLaunchScript } from './launch-script.js'
import { peerInventory, remoteContextKey, remoteModelOptions, remotePath, remoteRoots, rpcDeviceId, sshDestination, sshFamilyArgs, sshNodeIdentity, tunnelLoopback } from './remote-bindings.js'
import { openInferenceTunnel } from './ssh-inference-tunnel.js'
import { readEndpointModelDefaults } from './deployment-model-defaults.js'
import { sampleCpu } from './telemetry-samples.js'

const exec = promisify(execFile)
const ID = /^[a-z0-9][a-z0-9_.-]{0,95}$/
const PATHS = new Set(['/v1/models', '/v1/chat/completions', '/v1/completions', '/v1/responses', '/v1/embeddings', '/v1/messages', '/health'])
const NODE_KEYS = new Set(['id', 'name', 'kind', 'enabled', 'baseURL', 'apiKey', 'hardwareURL', 'host', 'addressFamily', 'user', 'port', 'identityFile', 'remoteRoot', 'agentPath', 'nodePath', 'enginePath', 'rpcEndpoint', 'rpcServerPath', 'remoteScanRoots'])
const LOCAL = Object.freeze({ id: 'local', name: '本机', kind: 'local', enabled: true })
const MAX_JSON = 2 * 1024 * 1024

export class ClusterError extends Error {
  constructor(message, code = 'NINFER_CLUSTER', status = 400) {
    super(message); this.name = 'ClusterError'; this.code = code; this.status = status
  }
}
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const finite = value => typeof value === 'number' && Number.isFinite(value) && value >= 0
const text = (value, max = 512) => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, '').slice(0, max) : ''
function redactCredentials(value, credentials) {
  if (typeof value !== 'string') return ''
  for (const key of credentials) {
    if (typeof key === 'string' && key) value = value.replaceAll(key, '[hidden]')
  }
  return value
}
const cleanError = (error, node, credentials = []) => ({
  code: error?.code ?? 'NINFER_CLUSTER',
  message: text(redactCredentials(error?.message ?? '节点请求失败', [...credentials, node?.apiKey]), 1200),
})
const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const instanceKey = (node, modelId) => sshNodeIdentity(node) + ':' + modelId

function tunneledModelKey(gatewayKey, model) {
  return createHmac('sha256', gatewayKey)
    .update(JSON.stringify(['localinfer-peer-model', model.id, model.remoteBinding.connection, model.port])).digest('hex')
}

/** Accept a configured HTTP(S) root or /v1 base; never follow a user supplied request path. */
export function normalizeBaseURL(value, { allowEmpty = false, stripV1 = true } = {}) {
  if ((value === undefined || value === '') && allowEmpty) return ''
  if (typeof value !== 'string' || value.length > 4096 || /[\x00-\x20\x7f\\]/.test(value)) throw new ClusterError('节点地址必须是有效的 HTTP(S) URL', 'INVALID_NODE_URL')
  if (/%(?:2f|5c|2e|00)/i.test(value)) throw new ClusterError('节点地址不能包含编码的路径分隔符或相对路径', 'INVALID_NODE_URL')
  let url
  try { url = new URL(value) } catch { throw new ClusterError('节点地址必须是有效的 HTTP(S) URL', 'INVALID_NODE_URL') }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) throw new ClusterError('节点地址只支持 HTTP(S)，认证请使用 API Key 字段，不能包含查询或片段', 'INVALID_NODE_URL')
  // Reject path traversal before WHATWG URL normalization can hide it.
  const rawPath = value.replace(/^[a-z]+:\/\/[^/]+/i, '').split(/[?#]/)[0]
  if (/(^|\/)\.{1,2}(\/|$)/.test(rawPath)) throw new ClusterError('节点地址不能包含相对路径', 'INVALID_NODE_URL')
  let path = url.pathname.replace(/\/+$/, '')
  if (stripV1 && path.endsWith('/v1')) path = path.slice(0, -3)
  return url.origin + path
}

export function endpointURL(baseURL, path) {
  if (!PATHS.has(path)) throw new ClusterError('不支持此集群推理路径', 'INVALID_CLUSTER_PATH')
  return normalizeBaseURL(baseURL) + path
}

export function validateRPCEndpoint(value) {
  if (value === undefined || value === '') return ''
  if (typeof value !== 'string' || value.length > 512 || /[\s/\\?#@]/.test(value)) throw new ClusterError('RPC 地址需要 host:port 或 [IPv6]:port', 'INVALID_RPC_ENDPOINT')
  const match = value.match(/^(\[[^\]]+\]|[A-Za-z0-9][A-Za-z0-9._-]*):(\d{1,5})$/)
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 65535) throw new ClusterError('RPC 地址需要 host:port 或 [IPv6]:port', 'INVALID_RPC_ENDPOINT')
  if (match[1].startsWith('[')) {
    const parts = match[1].slice(1, -1).split('%')
    if (isIP(parts[0]) !== 6 || !(parts.length === 1 || parts.length === 2 && /^[A-Za-z0-9_.-]+$/.test(parts[1]))) throw new ClusterError('RPC IPv6 地址无效', 'INVALID_RPC_ENDPOINT')
  }
  return value
}

export function parseRPCEndpoint(value) {
  const checked = validateRPCEndpoint(value)
  if (!checked) throw new ClusterError('请先配置 RPC 地址', 'RPC_ENDPOINT_REQUIRED', 409)
  const colon = checked.lastIndexOf(':')
  return { host: checked.slice(0, colon).replace(/^\[|\]$/g, ''), port: Number(checked.slice(colon + 1)) }
}

// Reserve UUID-like values for the explicit binding protocol, never as raw
// --device arguments. Keep other runtime-specific IDs (Vulkan0, etc.) intact.
export const validRPCDevice = value => rpcDeviceId(value) && (!/^(?:GPU|MIG)-/i.test(value) || isGpuUuid(value))

function reportedRPCWorker(node, payload) {
  const endpoint = node.rpcEndpoint
  if (!payload) return { status: 'unknown', pid: null, endpoint, device: null }
  const { status, pid, device } = payload
  if (payload.id != null && payload.id !== 'rpc:' + endpoint || payload.endpoint != null && payload.endpoint !== endpoint ||
      !['running', 'stopped'].includes(status) || status === 'running' && (!Number.isSafeInteger(pid) || pid < 2) ||
      device != null && !validRPCDevice(device)) {
    throw new ClusterError('Agent 未返回所选 RPC 端点的有效进程状态。', 'INVALID_AGENT_RESPONSE', 502)
  }
  // A legacy agent can return an existing PID without reporting its device.
  // A request is never evidence of the configuration of the running process.
  return { status, endpoint, pid: status === 'running' ? pid : null, device: status === 'running' ? device ?? null : null }
}

function absolutePath(value, key, optional = true) {
  if ((value === undefined || value === '') && optional) return ''
  // Only the private key belongs to the client. Agent and engine paths are POSIX.
  const path = key === 'identityFile' && process.platform === 'win32' ? win32 : posix
  if (typeof value !== 'string' || value.length > 4096 || !path.isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) throw new ClusterError(`${key} 需要绝对路径`, 'INVALID_NODE_PATH')
  return path.normalize(value)
}

function checkedScanRoots(value) {
  const keys = ['modelRoots', 'runtimeRoots']
  if (!plain(value) || Object.keys(value).some(key => !keys.includes(key))) {
    throw new ClusterError('请分别设置远端模型目录和运行时目录', 'INVALID_REMOTE_ROOTS')
  }
  return Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key,
    Array.isArray(value[key]) && value[key].length === 0 ? [] : remoteRoots(value[key]),
  ]))
}

function nodeKeyScope(node) {
  const kind = node.kind ?? 'endpoint'
  const origin = node.baseURL ? new URL(node.baseURL).origin : ''
  if (kind !== 'ssh') return JSON.stringify([kind, origin])

  const [address, zone = ''] = node.host.replace(/^\[|\]$/g, '').split('%')
  const host = isIP(address) === 6 ? new URL(`http://[${address}]`).hostname : address.toLowerCase()
  return JSON.stringify([kind, origin, host, zone, node.port ?? 22, node.user ?? '', absolutePath(node.identityFile, 'identityFile'), sshDestination(node).addressFamily])
}

/** This is also the persistence validation entry point for the host ConfigStore. */
export function validateNode(input, { existing } = {}) {
  if (!plain(input) || Object.keys(input).some(key => !NODE_KEYS.has(key))) throw new ClusterError('节点配置包含不支持的字段', 'INVALID_NODE')
  const merged = { ...existing, ...input }
  const id = merged.id ?? `node-${randomUUID().slice(0, 8)}`
  if (typeof id !== 'string' || !ID.test(id)) throw new ClusterError('无效节点标识', 'INVALID_NODE_ID')
  const kind = merged.kind ?? 'endpoint'
  if (!['local', 'endpoint', 'ssh'].includes(kind)) throw new ClusterError('节点类型必须是 local、endpoint 或 ssh', 'INVALID_NODE')
  if (kind === 'local') {
    if (id !== 'local' || Object.keys(merged).some(key => !['id', 'kind', 'name', 'enabled'].includes(key))) throw new ClusterError('本机节点不能修改连接配置', 'LOCAL_NODE_IMMUTABLE')
    if (merged.enabled === false) throw new ClusterError('本机节点不能禁用', 'LOCAL_NODE_IMMUTABLE')
    return { ...LOCAL, name: text(merged.name || LOCAL.name, 120) }
  }
  if (id === 'local') throw new ClusterError('local 是保留节点标识', 'LOCAL_NODE_IMMUTABLE')
  if (merged.enabled !== undefined && typeof merged.enabled !== 'boolean') throw new ClusterError('节点 enabled 必须是布尔值', 'INVALID_NODE')
  if (merged.name !== undefined && (typeof merged.name !== 'string' || !merged.name.trim() || merged.name.length > 120)) throw new ClusterError('节点名称需要 1–120 个字符', 'INVALID_NODE')
  const result = { id, name: text(merged.name ?? id, 120), kind, enabled: merged.enabled !== false, baseURL: normalizeBaseURL(merged.baseURL, { allowEmpty: kind === 'ssh' }) }
  // An omitted key, empty edit, or displayed mask retains the stored key. null explicitly clears it.
  const keyEdit = Object.hasOwn(input, 'apiKey') ? input.apiKey : undefined
  const retainKey = keyEdit === undefined || keyEdit === '' || keyEdit === '[hidden]' || keyEdit === '********'
  const apiKey = retainKey ? existing?.apiKey ?? '' : keyEdit ?? ''
  if (typeof apiKey !== 'string' || apiKey.length > 8192 || /[\x00-\x1f\x7f]/.test(apiKey)) throw new ClusterError('节点 API Key 无效', 'INVALID_NODE_KEY')
  result.apiKey = apiKey
  if (kind === 'ssh') {
    try { Object.assign(result, sshDestination(merged)) }
    catch (error) { throw new ClusterError(error.message, error.code) }
    if (merged.user !== undefined && merged.user !== '' && (typeof merged.user !== 'string' || !/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(merged.user))) throw new ClusterError('SSH 用户名无效', 'INVALID_SSH_USER')
    const port = merged.port ?? 22
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ClusterError('SSH 端口需要 1–65535', 'INVALID_SSH_PORT')
    Object.assign(result, { user: merged.user ?? '', port })
    for (const key of ['identityFile', 'remoteRoot', 'agentPath', 'nodePath', 'enginePath', 'rpcServerPath']) result[key] = absolutePath(merged[key], key)
    // Saved directories belong to the connection they were entered for.
    const roots = Object.hasOwn(input, 'remoteScanRoots') ? input.remoteScanRoots
      : existing && sshNodeIdentity(existing) === sshNodeIdentity(result) ? existing.remoteScanRoots : undefined
    if (roots !== undefined) result.remoteScanRoots = checkedScanRoots(roots)
  }
  if (retainKey && apiKey && nodeKeyScope(existing) !== nodeKeyScope(result)) {
    throw new ClusterError('节点连接信息已变更，请重新填写 API Key 或清除已保存的密钥', 'NODE_KEY_RECONFIRM_REQUIRED', 409)
  }
  if (kind !== 'ssh') {
    if (merged.addressFamily !== undefined) throw new ClusterError('addressFamily 只能用于 SSH 节点', 'INVALID_NODE')
    for (const key of ['host', 'user', 'port', 'identityFile', 'remoteRoot', 'agentPath', 'nodePath', 'enginePath', 'rpcServerPath', 'remoteScanRoots']) if (merged[key]) throw new ClusterError(`${key} 只能用于 SSH 节点`, 'INVALID_NODE')
  }
  if (merged.hardwareURL) {
    result.hardwareURL = normalizeBaseURL(merged.hardwareURL, { stripV1: false })
    if (!result.baseURL || new URL(result.hardwareURL).origin !== new URL(result.baseURL).origin) throw new ClusterError('硬件接口必须与节点地址同源，避免将认证发送到其他主机', 'INVALID_HARDWARE_URL')
  }
  result.rpcEndpoint = validateRPCEndpoint(merged.rpcEndpoint)
  return result
}

export function validateNodes(nodes) {
  if (!Array.isArray(nodes) || nodes.length > 128) throw new ClusterError('节点列表需要数组，最多 128 个节点', 'INVALID_NODES')
  const checked = nodes.map(node => validateNode(node))
  if (new Set(checked.map(node => node.id)).size !== checked.length) throw new ClusterError('节点标识不能重复', 'DUPLICATE_NODE')
  if (!checked.some(node => node.id === 'local')) checked.unshift({ ...LOCAL })
  return checked
}

/** Known GB10 / DGX Spark host memory, not the separate CPU and HBM pools on GB200/300. */
export function isSparkUnifiedMemory({ architecture, gpus = [], machineModel = '' }) {
  return architecture === 'arm64' && (gpus.some(gpu => /\bGB10\b/i.test(gpu.name)) || /\bDGX[\s-]+Spark\b|\bGB10\b/i.test(machineModel))
}

/** SSH serializes this read-only probe together with its fixed classification helper. */
export async function collectLocalHardware(displayOnly = false) {
  const os = await import('node:os')
  const fs = await import('node:fs/promises')
  const crypto = await import('node:crypto')
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const run = promisify(execFile)
  let identity = os.hostname(), machineModel = ''
  try { identity = (await fs.readFile('/etc/machine-id', 'utf8')).trim() || identity } catch {}
  try { machineModel = (await fs.readFile('/proc/device-tree/model', 'utf8')).replace(/\0/g, '').trim() } catch {}
  let gpus = []
  try {
    const legacy = '--query-gpu=name,uuid,driver_version,memory.total,memory.free,temperature.gpu,utilization.gpu'
    const read = async query => {
      const { stdout } = await run('nvidia-smi', [query, '--format=csv,noheader,nounits'],
        { timeout: 4000, maxBuffer: 64 * 1024, ...(displayOnly && {killSignal:'SIGKILL'}) })
      return parseNvidiaCsv(stdout, { query })
    }
    try { gpus = await read(legacy + ',index,pci.bus_id,power.draw,memory.used') }
    catch (error) { if (unsupportedNvidiaQuery(error)) gpus = await read(legacy) }
    for (const gpu of gpus) gpu.driver = gpu.driverVersion
  } catch {}
  const cpu = { model: os.cpus()[0]?.model, architecture: os.arch(), availableCores: os.availableParallelism?.() }
  const unified = isSparkUnifiedMemory({ architecture: os.arch(), gpus, machineModel }) ||
    os.platform() === 'darwin' && os.arch() === 'arm64' && /\bApple\s+(?:M\d+\b|silicon\b)/i.test(cpu.model)
  for (const gpu of gpus) gpu.sharesSystemMemory = unified && /\bGB10\b/i.test(gpu.name) ? true : null
  let available = os.freemem()
  try { const match = (await fs.readFile('/proc/meminfo', 'utf8')).match(/^MemAvailable:\s+(\d+)\s+kB$/m); if (match) available = Number(match[1]) * 1024 } catch {}
  let storage = {}
  if (!displayOnly) try { const disk = await fs.statfs(os.homedir()); storage = { storageTotalBytes: disk.blocks * disk.bsize, storageAvailableBytes: disk.bavail * disk.bsize } } catch {}
  return { physicalNodeId: 'machine-' + crypto.createHash('sha256').update(identity).digest('hex').slice(0, 24), hostname: os.hostname(), cpu, architecture: os.arch(), platform: os.platform(), machineModel, memoryKind: unified ? 'unified' : 'unknown', memoryTotalBytes: os.totalmem(), memoryAvailableBytes: available, ...storage, gpus, observedAt: new Date().toISOString() }
}

function memoryCounters(total, available, used) {
  const bytes = value => Number.isSafeInteger(value) && value >= 0 ? value : null
  total = bytes(total)
  available = bytes(available)
  used = bytes(used)
  if (total !== null) {
    if (available !== null) available = Math.min(total, available)
    if (used !== null) used = Math.min(total, used)
    if (available === null && used !== null) available = total - used
    if (used === null && available !== null) used = total - available
  }
  return { memoryTotalBytes: total, memoryAvailableBytes: available, memoryUsedBytes: used }
}

export function sanitizeHardware(value) {
  if (!plain(value)) throw new ClusterError('硬件接口没有返回有效硬件对象', 'INVALID_HARDWARE')
  const data = plain(value.hardware) ? value.hardware : value
  const profile = plain(value.hardwareProfile) ? value.hardwareProfile : data
  const cpu = data.cpu ?? profile.cpu, system = data.system ?? profile.system
  const memory = data.memory ?? profile.memory, disk = data.disk ?? profile.disk
  const storage = memoryCounters(data.storageTotalBytes ?? disk?.totalBytes, data.storageAvailableBytes ?? disk?.availableBytes)
  const result = {
    hostname: text(data.hostname, 253), architecture: text(data.architecture ?? data.arch ?? cpu?.architecture, 40),
    platform: text(data.platform ?? profile.os?.platform, 40), machineModel: text(data.machineModel || system?.deviceTreeModel || system?.productName, 200),
    ...memoryCounters(data.memoryTotalBytes ?? data.systemTotalBytes ?? memory?.physicalTotalBytes,
      data.memoryAvailableBytes ?? data.systemAvailableBytes ?? memory?.availableBytes, data.memoryUsedBytes ?? data.systemUsedBytes ?? memory?.usedBytes),
    storageTotalBytes: storage.memoryTotalBytes, storageAvailableBytes: storage.memoryAvailableBytes, gpus: [],
  }
  if (typeof data.physicalNodeId === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(data.physicalNodeId)) result.physicalNodeId = data.physicalNodeId
  if (plain(cpu)) {
    result.cpu = { model: text(cpu.model, 200), architecture: result.architecture }
    for (const key of ['logicalCores', 'availableCores']) if (Number.isSafeInteger(cpu[key]) && cpu[key] > 0) result.cpu[key] = cpu[key]
  }
  const gpus = data.gpus ?? profile.gpus
  if (Array.isArray(gpus)) result.gpus = gpus.slice(0, 64).filter(plain).map(gpu => {
    const item = { name: text(gpu.name, 200), ...gpuIdentity(gpu), ...gpuSensors(gpu),
      ...memoryCounters(gpu.memoryTotalBytes, gpu.memoryAvailableBytes, gpu.memoryUsedBytes) }
    for (const key of ['vendor', 'driver', 'driverVersion', 'computeCapability', 'metalSupport', 'evidence', 'memoryEvidence']) {
      if (typeof gpu[key] === 'string') item[key] = text(gpu[key], 200)
    }
    if (!item.driver && item.driverVersion) item.driver = item.driverVersion
    for (const key of ['sharesSystemMemory', 'integrated', 'measurementStale']) if (typeof gpu[key] === 'boolean') item[key] = gpu[key]
    return item.measurementStale ? staleGpu(item) : item
  })
  result.name = text(data.name, 200) || result.gpus[0]?.name || result.cpu?.model || result.machineModel || result.hostname
  result.memoryKind = memoryKindFor({ ...result, memoryKind: data.memoryKind ?? memory?.kind ?? profile.family?.memoryKind,
    unifiedMemory: data.unifiedMemory ?? memory?.gpuBytesOverlapPhysical })
  result.unifiedMemory = result.memoryKind === 'unified' ? true : result.memoryKind === 'discrete' ? false : null
  for (const gpu of result.gpus) gpu.sharesSystemMemory = gpuSharesSystemMemory(gpu) ?? result.unifiedMemory
  const observedAt = data.observedAt ?? profile.sampledAt
  result.observedAt = typeof observedAt === 'string' && Number.isFinite(Date.parse(observedAt)) ? new Date(observedAt).toISOString() : new Date().toISOString()
  return result
}

function modelMetadata(item, { deployment = false } = {}) {
  if (!plain(item) || typeof item.id !== 'string' || !item.id || item.id.length > 4096 || /[\x00-\x1f\x7f]/.test(item.id)) return null
  const defaults = readEndpointModelDefaults(item)
  const result = { id: item.id, name: text(item.name ?? item.id, 300), inputModalities: defaults.inputModalities ?? ['text'] }
  if (defaults.contextWindow) result.contextWindow = defaults.contextWindow
  if (deployment) result.nativeDefaults = defaults
  const context = [item.max_context_length, item.context_window, item.meta?.n_ctx_train, item.meta?.context_length]
    .find(value => finite(value) && value > 0)
  if (!result.contextWindow && context) result.contextWindow = Math.floor(context)
  if (typeof item.reasoning === 'boolean') result.reasoning = item.reasoning
  else if (typeof item.capabilities?.reasoning === 'boolean') result.reasoning = item.capabilities.reasoning
  if (typeof item.owned_by === 'string') result.ownedBy = text(item.owned_by, 160)
  return result
}

export function shellQuote(value) { return "'" + String(value).replace(/'/g, "'\\''") + "'" }

export function sshInvocation(node, request) {
  const checked = validateNode(node)
  if (checked.kind !== 'ssh') throw new ClusterError('此节点不是 SSH 节点', 'NOT_SSH_NODE')
  // A multiplexed connection from an SSH profile could have been authenticated
  // on a different address family. Only the owned inference tunnel uses a mux.
  const args = [...sshFamilyArgs(checked), '-T', '-S', 'none', '-o', 'ControlMaster=no', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no', '-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', '-o', 'PermitLocalCommand=no', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2', '-p', String(checked.port)]
  if (checked.identityFile) args.push('-i', checked.identityFile)
  if (checked.user) args.push('-l', checked.user)
  // Display reads use only the built-in hardware probe. The full installed
  // agent would rediscover toolchains, devices and possibly RPC state as well.
  const displayOnly = request.action === 'probe' && request.telemetry === true
  let command
  if (checked.agentPath && !displayOnly) command = 'exec ' + (checked.nodePath ? shellQuote(checked.nodePath) : 'node') + ' -- ' + shellQuote(checked.agentPath)
  else {
    if (request.action !== 'probe') throw new ClusterError('远程启动需要预先安装 agentPath，并配置 remoteRoot 和 enginePath', 'SSH_AGENT_REQUIRED', 409)
    const probe = displayOnly
      ? `Promise.all([(${collectLocalHardware.toString()})(true),(${sampleCpu.toString()})()]).then(([hardware,cpuUtilization])=>({...hardware,cpuUtilization}))`
      : `(${collectLocalHardware.toString()})()`
    const helpers = [isSparkUnifiedMemory, gpuIdentity, gpuSensors, parseNvidiaCsv, unsupportedNvidiaQuery].map(fn => fn.toString()).join('\n')
    const script = `${helpers}\n${probe}.then(hardware=>process.stdout.write(JSON.stringify({ok:true,hardware,managedLifecycle:false}))).catch(()=>{process.stderr.write('hardware probe failed');process.exitCode=1})`
    command = 'exec ' + (checked.nodePath ? shellQuote(checked.nodePath) : 'node') + ' --input-type=module -e ' + shellQuote(script)
  }
  args.push('--', checked.host, command)
  return { file: 'ssh', args, input: JSON.stringify(displayOnly ? { action: 'probe' } : { ...request, addressFamily: checked.addressFamily, remoteRoot: checked.remoteRoot ?? '' }) + '\n' }
}

export { runProcess as runProbeProcess }
function runProcess({ file, args, input }, { signal, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let stdout = '', stderr = '', bytes = 0, settled = false, timer
    const finish = (error, result) => {
      if (settled) return
      settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort)
      if (error) reject(error); else resolve(result)
    }
    const abort = () => { child.kill('SIGTERM'); finish(signal?.reason ?? new ClusterError('节点请求已取消', 'ABORTED', 499)) }
    timer = setTimeout(() => { child.kill('SIGKILL'); finish(new ClusterError('SSH 节点请求超时', 'NODE_TIMEOUT', 504)) }, timeoutMs)
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    for (const [stream, key] of [[child.stdout, 'stdout'], [child.stderr, 'stderr']]) {
      stream.setEncoding('utf8'); stream.on('data', chunk => {
        bytes += Buffer.byteLength(chunk)
        if (bytes > MAX_JSON) { child.kill('SIGKILL'); finish(new ClusterError('SSH 节点响应超过限制', 'NODE_RESPONSE_TOO_LARGE', 502)); return }
        if (key === 'stdout') stdout += chunk; else stderr += chunk
      })
    }
    child.once('error', error => finish(error))
    child.once('close', code => code === 0 ? finish(null, { stdout, stderr }) : finish(new ClusterError(`SSH 节点请求失败（退出码 ${code ?? 'signal'}）：${text(stderr, 600)}`, 'SSH_FAILED', 502)))
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

/** Inspect the actual exported runtime capability; help text by itself is not evidence. */
export async function inspectLocalRPC(serverPath = '') {
  const result = { serverPath, clientSupported: false, advertisesRPC: false, workerAvailable: false, workerPath: null, checkedAt: new Date().toISOString(), reason: '未找到可执行 llama-server' }
  if (!serverPath || !existsSync(serverPath)) return result
  try {
    const { stdout, stderr } = await exec(serverPath, ['--help'], { timeout: 15000, maxBuffer: MAX_JSON })
    result.advertisesRPC = /^\s*--rpc\s/m.test(stdout + stderr)
    const directory = dirname(serverPath)
    const windows = process.platform === 'win32', mac = process.platform === 'darwin'
    const libraries = windows ? ['llama.dll', 'libllama.dll'] : mac ? ['libllama.dylib'] : ['libllama.so']
    const candidates = ['.', '../bin'].flatMap(folder => ['ggml-rpc-server', 'rpc-server'].map(name => join(directory, folder, name + (windows ? '.exe' : ''))))
    const worker = candidates.find(file => existsSync(file))
    if (worker) { result.workerAvailable = true; result.workerPath = worker }
    const libraryCandidates = ['.', '../src', '../lib'].flatMap(folder => libraries.map(name => join(directory, folder, name)))
    const actualLibrary = libraryCandidates.find(file => existsSync(file))
    if (actualLibrary) {
      const python = await findExecutable('python3') || await findExecutable('python')
      if (!python) { result.reason = '无法使用 Python 检查 RPC 动态库。'; return result }
      const code = 'import ctypes,os,sys; dll=os.add_dll_directory(sys.argv[2]) if hasattr(os,"add_dll_directory") else None; x=ctypes.CDLL(sys.argv[1]); x.llama_supports_rpc.restype=ctypes.c_bool; print("RPC_SUPPORTED="+str(int(x.llama_supports_rpc())))'
      const key = mac ? 'DYLD_LIBRARY_PATH' : 'LD_LIBRARY_PATH'
      const env = windows ? process.env : { ...process.env, [key]: [directory, dirname(actualLibrary), process.env[key]].filter(Boolean).join(delimiter) }
      const { stdout: support } = await exec(python, ['-I', '-c', code, actualLibrary, directory], { timeout: 10000, maxBuffer: 64 * 1024, windowsHide:true, env })
      result.clientSupported = /RPC_SUPPORTED=1\b/.test(support)
      result.reason = result.clientSupported ? 'llama_supports_rpc() = true' : 'llama_supports_rpc() = false；帮助中的 --rpc 不代表实际编译了 RPC 后端'
    } else {
      result.reason = '未找到可检查 llama_supports_rpc() 的动态库；RPC 能力尚未验证'
    }
  } catch (error) { result.reason = 'RPC 能力检查失败：' + text(error.message, 400) }
  return result
}

export class ClusterManager extends EventEmitter {
  #telemetrySession = randomUUID()
  #owned = new Map()
  #launches = new Set()
  #exitGuard
  #closing
  constructor({ store, fetchImpl = globalThis.fetch, hardwareInfo, probes, sshRunner = runProcess, tunnelFactory = openInferenceTunnel, timeoutMs = 10000, llamaServerPath = '' } = {}) {
    super()
    if (!store || !store.value || typeof store.update !== 'function') throw new ClusterError('ClusterManager 需要配置存储', 'CLUSTER_STORE_REQUIRED')
    this.store = store; this.fetch = fetchImpl; this.hardwareInfo = hardwareInfo; this.sshRunner = sshRunner; this.timeoutMs = timeoutMs; this.llamaServerPath = llamaServerPath
    this.probes=probes
    this.cache = new Map(); this.pending = new Map(); this.cacheEpoch = new Map()
    this.inventories = new Map()
    this.tunnels = new Map()
    this.openTunnel = tunnelFactory
    this.closed = false
    this.rpc = { clientSupported: false, workerAvailable: false, verified: false, reason: '尚未检查 RPC 运行时' }
  }
  configured() { return validateNodes(this.store.value.nodes ?? [{ ...LOCAL }]) }
  touch(id) { this.cacheEpoch.set(id, (this.cacheEpoch.get(id) ?? 0) + 1) }
  current(node, epoch) { return (this.cacheEpoch.get(node.id) ?? 0) === epoch && this.configured().some(item => item.id === node.id && fingerprint(item) === fingerprint(node)) }
  node(id = 'local') {
    const node = this.configured().find(item => item.id === id)
    if (!node) throw new ClusterError(`没有节点 ${text(id, 96)}`, 'UNKNOWN_NODE', 404)
    return node
  }
  isRemote(model) { return (model.nodeId ?? 'local') !== 'local' }
  snapshot(node) {
    const { apiKey, ...safe } = node
    const cached = this.cache.get(node.id) ?? {}
    const health = !node.enabled ? { status: 'disabled', checkedAt: null, latencyMs: null, error: null } : cached.health ?? { status: 'unknown', checkedAt: null, latencyMs: null, error: null }
    const remoteInventory = node.kind === 'ssh' && Boolean(node.agentPath) && (cached.agentVersion ?? 0) >= 2
    const rpcManagedLifecycle = node.kind === 'ssh' && cached.managedLifecycle !== false && Boolean(node.agentPath && node.remoteRoot && node.rpcServerPath && node.rpcEndpoint)
    const rpcCudaUuid = rpcManagedLifecycle && cached.rpcCudaUuid === true
    let remoteScanRoots = safe.remoteScanRoots
    if (!remoteScanRoots && remoteInventory) {
      const connection = sshNodeIdentity(node)
      const profile = (this.store.value.models ?? []).findLast(model =>
        model.nodeId === node.id && model.remoteBinding?.connection === connection)
      if (profile) {
        const { modelRoots, runtimeRoots } = profile.remoteBinding
        remoteScanRoots = structuredClone({ modelRoots, runtimeRoots })
      }
    }
    return {
      ...safe, ...(remoteScanRoots && { remoteScanRoots, remoteScanRootsSaved: safe.remoteScanRoots !== undefined }),
      hasApiKey: Boolean(apiKey), health: structuredClone(health),
      hardware: cached.hardware ? structuredClone(cached.hardware) : null, models: structuredClone(cached.models ?? []),
      agentVersion: cached.agentVersion ?? null,
      rpcWorker: node.rpcEndpoint ? structuredClone(cached.rpcWorker ?? reportedRPCWorker(node)) : null,
      ...(rpcCudaUuid && { rpcCudaDevices: structuredClone(cached.rpcCudaDevices) }),
      capabilities: {
        endpoint: Boolean(node.baseURL), modelDiscovery: Boolean(node.baseURL) || node.kind === 'local',
        inference: remoteInventory || Boolean(node.baseURL) || node.kind === 'local',
        hardware: node.kind !== 'endpoint' || Boolean(node.hardwareURL), ssh: node.kind === 'ssh', remoteInventory,
        remoteLaunchPreview: remoteInventory && cached.launchPreview === true,
        managedLifecycle: node.kind === 'ssh' && cached.managedLifecycle !== false && Boolean(node.agentPath && node.remoteRoot && node.enginePath),
        rpcConfigured: Boolean(node.rpcEndpoint),
        rpcManagedLifecycle, rpcCudaUuid,
        ninferCrossHost: false,
      },
    }
  }
  // Not an authorization token. Bind a UI opt-in to this specific saved SSH
  // target, even across edits in other windows and remove/re-add of the same ID.
  telemetryId(node) {
    if (node.kind !== 'ssh' || !node.enabled) return null
    return fingerprint([this.#telemetrySession, node.id, sshNodeIdentity(node), this.cacheEpoch.get(node.id) ?? 0]).slice(0, 24)
  }
  list() {
    const seen = new Map()
    return this.configured().map(node => {
      const result = this.snapshot(node)
      const physicalNodeId = result.hardware?.physicalNodeId ?? (node.kind === 'local' ? 'local-unprobed' : node.kind === 'ssh' ? `ssh:${node.addressFamily}:${node.host}:${node.port}` : 'endpoint:' + node.baseURL)
      result.resource = { physicalNodeId, aliasOf: seen.get(physicalNodeId) ?? null }
      const telemetryId = this.telemetryId(node)
      if (telemetryId && !result.resource.aliasOf) result.resource.telemetryId = telemetryId
      if (!seen.has(physicalNodeId)) seen.set(physicalNodeId, node.id)
      return result
    })
  }
  summary() {
    const nodes = this.list()
    return { mode: 'independent-endpoints', ninferCrossHost: false, resourceAccounting: 'per-node', uniqueResourceNodes: nodes.filter(node => !node.resource.aliasOf).length, rpc: structuredClone(this.rpc), limitation: '各节点分别计量内存和显存，共享内存只计算一次。Ninfer --devices 仅控制单机设备。llama.cpp 跨机分片需要经过验证的 RPC 客户端和工作进程。' }
  }
  upsert(patch) {
    const existing = patch?.id ? this.configured().find(node => node.id === patch.id) : undefined
    const node = validateNode(patch, { existing })
    if (existing && [...this.tunnels.values()].some(entry => entry.node.id === node.id) &&
        (!node.enabled || sshNodeIdentity(existing) !== sshNodeIdentity(node))) {
      throw new ClusterError('请先停止此节点的受管模型再更改连接', 'NODE_IN_USE', 409)
    }
    this.store.update(value => { const nodes = validateNodes(value.nodes ?? [{ ...LOCAL }]); const index = nodes.findIndex(item => item.id === node.id); if (index < 0) nodes.push(node); else nodes[index] = node; value.nodes = nodes })
    this.inventories.delete(node.id)
    this.cache.delete(node.id); this.touch(node.id); this.emit('change'); this.emit('catalog')
    return { ok: true, node: this.snapshot(node) }
  }
  remove(id) {
    if (id === 'local') throw new ClusterError('本机节点不能删除', 'LOCAL_NODE_IMMUTABLE', 409)
    this.node(id)
    if (this.store.value.models?.some(model => model.nodeId === id || model.rpcNodeIds?.includes(id))) throw new ClusterError('请先移动或删除分配到此节点的模型，以及引用此节点的 RPC 计划', 'NODE_IN_USE', 409)
    this.store.update(value => { value.nodes = validateNodes(value.nodes ?? [{ ...LOCAL }]).filter(node => node.id !== id) })
    this.inventories.delete(id)
    this.cache.delete(id); this.touch(id); this.emit('change'); this.emit('catalog'); return { ok: true, id }
  }
  async requestJSON(node, url, { signal } = {}) {
    const timeout = AbortSignal.timeout(this.timeoutMs)
    const response = await this.fetch(url, { method: 'GET', redirect: 'error', headers: { accept: 'application/json', ...(node.apiKey ? { authorization: 'Bearer ' + node.apiKey } : {}) }, signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
    if (!response.ok) throw new ClusterError(`节点返回 HTTP ${response.status}${response.status === 401 || response.status === 403 ? '；请检查 API Key' : ''}`, 'NODE_HTTP_' + response.status, response.status === 401 || response.status === 403 ? 400 : 502)
    const declared = Number(response.headers.get('content-length'))
    if (declared > MAX_JSON) { await response.body?.cancel(); throw new ClusterError('节点响应超过 2 MiB 限制', 'NODE_RESPONSE_TOO_LARGE', 502) }
    let body = '', bytes = 0
    if (response.body) {
      const reader = response.body.getReader(), decoder = new TextDecoder()
      try {
        while (true) { const { done, value } = await reader.read(); if (done) break; bytes += value.byteLength; if (bytes > MAX_JSON) { await reader.cancel(); throw new ClusterError('节点响应超过 2 MiB 限制', 'NODE_RESPONSE_TOO_LARGE', 502) } body += decoder.decode(value, { stream: true }) }
        body += decoder.decode()
      } finally { reader.releaseLock() }
    }
    try { return JSON.parse(body) } catch { throw new ClusterError('节点没有返回有效 JSON', 'INVALID_NODE_RESPONSE', 502) }
  }
  async endpointModels(node, options) {
    const payload = await this.requestJSON(node, endpointURL(node.baseURL, '/v1/models'), options)
    if (!plain(payload) || !Array.isArray(payload.data)) throw new ClusterError('节点 /v1/models 响应缺少 data 数组', 'INVALID_MODELS_RESPONSE', 502)
    if (payload.data.length > 10000) throw new ClusterError('节点返回的模型数量超过限制', 'INVALID_MODELS_RESPONSE', 502)
    const seen = new Set()
    const deployment = node.id.startsWith('deployment-')
    return payload.data.map(item => modelMetadata(item, { deployment })).filter(item => item && !seen.has(item.id) && seen.add(item.id))
  }
  async ssh(node, request, options, credentials = []) {
    const privateValues = [this.store.token, request.apiKey, request.instanceToken, ...credentials]
    try {
      const allowance = request.action === 'inventory' || request.action === 'start-tunnel' ? 60_000
        : request.action === 'start-cuda-rpc' ? 30_000
        : ['stop', 'stop-owned', 'stop-rpc'].includes(request.action) ? 20_000 : 15_000
      const runner = request.action === 'probe' && this.probes ? this.probes.ssh : this.sshRunner
      const result = await runner(sshInvocation(node, request), { ...options, timeoutMs: Math.max(this.timeoutMs, allowance) })
      let payload
      try { payload = JSON.parse(result.stdout) } catch { throw new ClusterError('SSH agent 没有返回有效 JSON；请检查远端 node 和 agentPath', 'INVALID_AGENT_RESPONSE', 502) }
      if (!plain(payload) || payload.ok !== true) {
        if (payload?.error?.code === 'REMOTE_LOOPBACK_REQUIRED' && request.model?.options?.host === '127.0.0.1') {
          throw new ClusterError('请更新远端 LocalInfer Agent 以支持 IPv4 环回监听', 'SSH_AGENT_UPGRADE_REQUIRED', 409)
        }
        const message = payload?.error?.message
        throw new ClusterError(typeof message === 'string' ? message : 'SSH agent 请求失败', payload?.error?.code ?? 'SSH_AGENT_FAILED', 502)
      }
      if (Array.isArray(payload.logs)) {
        const logKeys = [...privateValues, node.apiKey]
        payload.logs = payload.logs.slice(-80).map(line => text(redactCredentials(line, logKeys), 16000))
      }
      return payload
    } catch (error) {
      const safe = cleanError(error, node, privateValues)
      throw new ClusterError(safe.message, safe.code, error.status ?? 502)
    }
  }
  async probe(id = 'local', options = {}) {
    const node = this.node(id)
    if (!node.enabled) throw new ClusterError('节点已禁用', 'NODE_DISABLED', 409)
    const epoch = this.cacheEpoch.get(id) ?? 0, key = id + ':' + fingerprint(node) + ':' + epoch
    if (this.pending.has(key) && !options.signal) return this.pending.get(key)
    const work = this.probeNode(node, options).then(result => {
      // A late probe must never overwrite a newly saved connection or re-add a removed node.
      // Probe results belong to the node inventory. They do not register or
      // unload models. A catalog notification here causes every connected DSH
      // client to rescan both providers once per probed node.
      if (this.current(node, epoch)) { this.cache.set(id, result); this.emit('change') }
      const safe = this.snapshot(node)
      return { ok: result.health.status === 'healthy' || result.health.status === 'degraded', node: safe, ...(result.health.error ? { error: result.health.error } : {}) }
    }).finally(() => { if (this.pending.get(key) === work) this.pending.delete(key) })
    if (!options.signal) this.pending.set(key, work)
    return work
  }
  async probeNode(node, options) {
    const start = performance.now(), previous = this.cache.get(node.id) ?? {}, result = { ...previous, models: previous.models ?? [], hardware: previous.hardware ?? null }
    let reached = false
    try {
      options.signal?.throwIfAborted()
      if (node.kind === 'local') {
        const hardware = this.hardwareInfo ? await this.hardwareInfo() : await collectLocalHardware()
        // Legacy manager telemetry lacks physical identity and per-GPU unified flags.
        if (hardware.physicalNodeId) result.hardware = sanitizeHardware(hardware)
        else {
          const local = await (this.probes?.local() ?? collectLocalHardware())
          // Never overwrite just-observed admission counters with the cached
          // display sample. Injected/test hardware sources remain authoritative.
          result.hardware = sanitizeHardware({ ...local, ...hardware, ...(this.probes && {
            memoryTotalBytes:local.memoryTotalBytes,memoryAvailableBytes:local.memoryAvailableBytes,observedAt:local.observedAt,
            gpus: mergeGpuReadings((hardware.gpus ?? []).map(gpu => isNvidia(gpu) ? staleGpu(gpu) : gpu), local.gpus),
          }) })
        }
        result.models = (this.store.value.models ?? []).filter(model => !this.isRemote(model)).map(model => modelMetadata({ id: model.id, name: model.name, contextWindow: model.options?.['max-context'] })).filter(Boolean)
      } else {
        if (node.kind === 'ssh') {
          result.rpcCudaUuid = false
          result.rpcCudaDevices = []
          result.rpcWorker = null
          const payload = await this.ssh(node, {action:'probe', ...(node.rpcEndpoint && node.agentPath && node.remoteRoot ? {rpcEndpoint:node.rpcEndpoint} : {})}, options)
          result.hardware = sanitizeHardware(payload.hardware)
          result.agentVersion = Number.isSafeInteger(payload.agentVersion) ? payload.agentVersion : null
          result.managedLifecycle = payload.managedLifecycle !== false
          result.launchPreview = payload.launchPreview === true
          if (node.rpcEndpoint) result.rpcWorker = reportedRPCWorker(node, payload.rpcWorker)
          if (payload.rpcCudaUuid === true && Array.isArray(payload.rpcCudaUuids)) {
            // Only the installed agent can authorize card choices. An optional
            // HTTP hardware URL may describe an entirely different machine.
            result.rpcCudaUuid = true
            const allowed = new Set(payload.rpcCudaUuids.filter(isGpuUuid))
            result.rpcCudaDevices = result.hardware.gpus.filter(gpu => gpu.vendor === 'nvidia' && allowed.has(gpu.uuid) && !gpu.measurementStale)
              .map(({ uuid, name, index }) => ({ uuid, name, index }))
          }
          reached = true
        }
        if (node.baseURL) { result.models = await this.endpointModels(node, options); reached = true }
        if (node.hardwareURL) result.hardware = sanitizeHardware(await this.requestJSON(node, node.hardwareURL, options))
      }
      result.health = { status: 'healthy', checkedAt: new Date().toISOString(), latencyMs: Math.round(performance.now() - start), error: null }
    } catch (error) {
      if (options.signal?.aborted) throw error
      const issue = cleanError(error, node)
      result.health = { status: reached ? 'degraded' : 'offline', checkedAt: new Date().toISOString(), latencyMs: Math.round(performance.now() - start), error: issue }
    }
    return result
  }
  async discover(id, options = {}) {
    const result = await this.probe(id, options)
    const node = this.node(id)
    if (node.kind !== 'local' && !node.baseURL) throw new ClusterError('请先配置远程 OpenAI 服务地址，再发现模型', 'NODE_ENDPOINT_REQUIRED', 409)
    if (!result.ok || result.node.health.status === 'degraded') throw new ClusterError(result.node.health.error?.message ?? '模型发现失败', result.node.health.error?.code ?? 'DISCOVERY_FAILED', 502)
    return { ok: true, nodeId: id, models: result.node.models, node: result.node }
  }
  inventoryNode(id) {
    const node = this.node(id)
    if (!node.enabled) throw new ClusterError('节点已禁用', 'NODE_DISABLED', 409)
    if (node.kind !== 'ssh' || !node.agentPath) {
      throw new ClusterError('目录扫描需要已配置 LocalInfer Agent 的 SSH 节点', 'SSH_AGENT_REQUIRED', 409)
    }
    return node
  }
  saveRemoteRoots(id, input) {
    const node = this.inventoryNode(id)
    const roots = checkedScanRoots(input)
    const remoteScanRoots = { ...this.snapshot(node).remoteScanRoots, ...roots }
    if (!Object.keys(roots).length) throw new ClusterError('请选择要保存的目录', 'INVALID_REMOTE_ROOTS')
    const next = { ...node, remoteScanRoots }
    if (fingerprint(next) !== fingerprint(node)) {
      this.store.update(value => { value.nodes = value.nodes.map(row => row.id === id ? next : row) })
      this.inventories.delete(id)
      this.touch(id)
      this.emit('change')
    }
    return { ok: true, nodeId: id, remoteScanRoots: structuredClone(remoteScanRoots) }
  }
  async scanRemote(id, {modelRoots, runtimeRoots, signal} = {}) {
    const node = this.inventoryNode(id)
    const saved = this.snapshot(node).remoteScanRoots
    const roots = {
      modelRoots: remoteRoots(modelRoots ?? saved?.modelRoots),
      runtimeRoots: remoteRoots(runtimeRoots ?? saved?.runtimeRoots),
    }
    const epoch = this.cacheEpoch.get(id) ?? 0
    const payload = await this.ssh(node, {action:'inventory', ...roots}, {signal})
    signal?.throwIfAborted()
    if (!this.current(node, epoch)) throw new ClusterError('节点已更改，请重新扫描', 'REMOTE_SCAN_STALE', 409)
    const inventory = peerInventory(payload)
    const scanId = randomUUID()
    this.inventories.set(id, {scanId, epoch, connection:sshNodeIdentity(node), expires:Date.now()+10*60_000, roots, inventory})
    return {ok:true, nodeId:id, scanId, ...structuredClone(inventory)}
  }
  registerRemote(id, {scanId, modelId, runtimeId, draftPath = '', engramPath = '', contextWindow} = {}) {
    const node = this.inventoryNode(id)
    const scan = this.inventories.get(id)
    if (!scan || scan.scanId !== scanId || scan.expires <= Date.now() || scan.connection !== sshNodeIdentity(node) || !this.current(node, scan.epoch)) {
      throw new ClusterError('扫描结果已过期，请重新扫描', 'REMOTE_SCAN_STALE', 409)
    }
    if (!node.remoteRoot) throw new ClusterError('登记前需要为 SSH 节点设置受管状态目录', 'REMOTE_ROOT_REQUIRED', 409)
    const model = scan.inventory.models.find(row => row.id === modelId)
    const runtime = scan.inventory.runtimes.find(row => row.id === runtimeId)
    if (!model?.available || !runtime?.available || !model.compatibleBackends.includes(runtime.backendId)) {
      throw new ClusterError('请选择完整的模型和匹配的远端运行时', 'INCOMPATIBLE_REMOTE_BINDING', 409)
    }
    if (![draftPath, engramPath].every(value => value === '' || remotePath(value))) {
      throw new ClusterError('草稿和 Engram 需要远端绝对路径', 'INVALID_REMOTE_PATH')
    }
    if ((draftPath && !isLlamaBackend(runtime.backendId) && runtime.backendId !== 'tensorfold') ||
        (engramPath && !isLlamaBackend(runtime.backendId)) || (model.requiresEngram && !engramPath)) {
      throw new ClusterError('请为所选后端设置兼容的草稿与 Engram 路径', 'INCOMPATIBLE_REMOTE_BINDING', 409)
    }
    const maxContext = model.contextWindow ?? 1048576
    const context = contextWindow ?? Math.min(4096, maxContext)
    if (!Number.isSafeInteger(context) || context < 128 || context > maxContext) {
      throw new ClusterError(`上下文需为 128–${maxContext} token`, 'INVALID_REMOTE_CONTEXT')
    }
    const connection = sshNodeIdentity(node)
    const existing = this.store.value.models.find(row => row.nodeId === id && row.remoteBinding?.connection === connection &&
      row.artifactPath === model.path && row.enginePath === runtime.path && row.engineType === runtime.backendId &&
      row.draftPath === draftPath && (row.engramPath ?? '') === engramPath)
    if (existing) {
      const result = { ok: true, id: existing.id, nodeId: id, created: false }
      if (contextWindow == null) return result
      const key = remoteContextKey(runtime.backendId)
      if (existing.contextWindow === context && existing.options?.[key] === context) return result
      this.store.update(config => {
        const profile = config.models.find(row => row.id === existing.id)
        profile.contextWindow = context
        profile.options = { ...profile.options, [key]: context }
      })
      this.emit('change')
      this.emit('catalog')
      return { ...result, updated: true }
    }
    let registeredId
    this.store.update(config => {
      const reserved = [...config.models, ...(config.archivedModels ?? [])]
      const baseId = `ssh-${id}-${fingerprint([model.path,runtime.path]).slice(0,16)}`
      const ids = new Set(reserved.map(row => row.id))
      registeredId = baseId
      for (let n = 2; ids.has(registeredId); n++) registeredId = `${baseId}-${n}`
      const ports = new Set(reserved.map(row => row.port))
      ports.add(config.settings?.routerPort)
      let port = 19000
      while (ports.has(port)) port++
      if (port > 65535) throw new ClusterError('无可用的模型端口', 'NO_REMOTE_MODEL_PORT', 409)
      config.models.push({
        id:registeredId, name:model.name, nodeId:id, connectMode:'managed', engineType:runtime.backendId,
        enginePath:runtime.path, engineRuntimeId:'', sourcePath:model.path, artifactPath:model.path,
        modelPath:model.path, draftPath, engramPath, port, enabled:true, contextWindow:context,
        options:remoteModelOptions(runtime.backendId, context), env:{}, extraArgs:[],
        reasoningMode:'none', reasoningEfforts:[{id:'none',name:'默认'}], defaultReasoningEffort:'',
        remoteBinding:{connection, runtimeId:runtime.id, runtimeName:runtime.name, format:model.format,
          bytes:model.bytes, components:model.components, ...structuredClone(scan.roots)},
      })
    })
    this.emit('change')
    this.emit('catalog')
    return {ok:true, id:registeredId, nodeId:id, created:true}
  }
  tunnelRoute(model, node) {
    const metadata = {nodeId:node.id, nodeName:node.name, kind:'ssh', engineType:model.engineType,
      remoteModelId:model.id, mode:'ssh-tunnel', ninferCrossHost:false}
    const entry = this.tunnels.get(model.id)
    if (!entry || entry.ended) return {nodeId:node.id, remoteModelId:model.id, mode:'ssh-tunnel', metadata}
    return {nodeId:node.id, remoteModelId:model.id, mode:'ssh-tunnel', metadata,
      baseURL:entry.tunnel.baseURL, apiBaseURL:entry.tunnel.baseURL+'/v1', apiKey:entry.apiKey,
      connectionSetupMs:entry.tunnel.connectionSetupMs,
      get readinessFailure() { return entry.tunnel.readinessFailure },
      urlFor:path => endpointURL(entry.tunnel.baseURL, path)}
  }
  routeFor(model) {
    const node = this.node(model.nodeId ?? 'local')
    if (model.remoteBinding) {
      if (!node.enabled || sshNodeIdentity(node) !== model.remoteBinding.connection) throw new ClusterError('SSH 节点已变更，请重新扫描登记', 'REMOTE_BINDING_STALE', 409)
      return this.tunnelRoute(model, node)
    }
    if (!node.enabled) throw new ClusterError('模型所在节点已禁用', 'NODE_DISABLED', 409)
    const remoteModelId = model.remoteModelId || model.id
    if (typeof remoteModelId !== 'string' || !remoteModelId || remoteModelId.length > 4096 || /[\x00-\x1f\x7f]/.test(remoteModelId)) throw new ClusterError('远程模型标识无效', 'INVALID_REMOTE_MODEL')
    const metadata = { nodeId: node.id, nodeName: node.name, kind: node.kind, engineType: model.engineType ?? 'ninfer', remoteModelId, mode: node.kind === 'local' ? 'local' : 'remote-endpoint', ninferCrossHost: false }
    if (node.kind === 'local') return { nodeId: node.id, remoteModelId, mode: 'local', metadata }
    if (!node.baseURL) throw new ClusterError('模型所在节点没有配置推理服务地址', 'NODE_ENDPOINT_REQUIRED', 409)
    return { nodeId: node.id, remoteModelId, mode: 'endpoint', baseURL: node.baseURL, apiBaseURL: node.baseURL + '/v1', apiKey: node.apiKey ?? '', metadata, urlFor: path => endpointURL(node.baseURL, path) }
  }
  tunneledRequest(model, node) {
    if (this.closed) throw new ClusterError('集群服务已关闭', 'CLUSTER_CLOSED', 503)
    if (node.kind !== 'ssh' || !node.enabled || !node.agentPath || !node.remoteRoot ||
        sshNodeIdentity(node) !== model.remoteBinding?.connection) {
      throw new ClusterError('SSH 节点已变更，请重新扫描登记', 'REMOTE_BINDING_STALE', 409)
    }
    const { modelRoots, runtimeRoots } = model.remoteBinding
    const host = tunnelLoopback(node)
    if (model.options?.host !== undefined && model.options.host !== host) {
      throw new ClusterError('远端隧道的监听地址由 SSH 节点管理', 'REMOTE_LOOPBACK_REQUIRED')
    }
    return {
      modelRoots, runtimeRoots, enginePath: model.enginePath,
      model: { id: model.id, engineType: model.engineType, artifactPath: model.artifactPath, sourcePath: model.sourcePath,
        draftPath: model.draftPath, engramPath: model.engramPath, port: model.port,
        // Older agents validate this field and safely reject an unsupported IPv4 bind.
        contextWindow: model.contextWindow, options: { ...structuredClone(model.options), host } },
    }
  }
  async previewTunneled(model, { script, signal } = {}) {
    const node = this.inventoryNode(model.nodeId)
    const request = this.tunneledRequest(model, node)
    if (script !== undefined && (typeof script !== 'string' || Buffer.byteLength(script) > 64 * 1024)) {
      throw new ClusterError('启动脚本需要有效文本（最多 64 KiB）', 'INVALID_LAUNCH_SCRIPT')
    }
    const epoch = this.cacheEpoch.get(node.id) ?? 0
    const probe = this.cache.get(node.id)?.launchPreview === true ? null : await this.probe(node.id, { signal })
    if (probe && !probe.ok) throw new ClusterError(probe.error?.message ?? 'SSH 节点探测失败', probe.error?.code ?? 'SSH_FAILED', 502)
    if (!this.current(node, epoch)) throw new ClusterError('SSH 节点已变更，请重新预览', 'REMOTE_BINDING_STALE', 409)
    if (this.cache.get(node.id)?.launchPreview !== true) {
      throw new ClusterError('此节点的 Agent 需要更新以预览启动脚本', 'SSH_AGENT_PREVIEW_REQUIRED', 409)
    }
    const { file, args, options } = await this.ssh(node, { action: 'preview-tunnel', ...request, script }, { signal })
    signal?.throwIfAborted()
    if (!this.current(node, epoch)) throw new ClusterError('SSH 节点已变更，请重新预览', 'REMOTE_BINDING_STALE', 409)
    if (file !== model.enginePath || !Array.isArray(args) || args.length > 512 ||
        args.some(word => typeof word !== 'string' || /[\x00-\x1f\x7f]/.test(word)) || !plain(options) ||
        args.indexOf('--host') === -1 || args[args.indexOf('--host') + 1] !== request.model.options.host ||
        args.indexOf('--port') === -1 || args[args.indexOf('--port') + 1] !== String(model.port) ||
        args.indexOf('--api-key') === -1 || args[args.indexOf('--api-key') + 1] !== MANAGED_KEY) {
      throw new ClusterError('Agent 未返回有效的受管启动命令', 'INVALID_AGENT_RESPONSE', 502)
    }
    return { script: formatLaunchScript([file, ...args]), options }
  }
  // Only the built-in transport may spawn a helper. Never bypass a custom SSH runner.
  #syncExitGuard() {
    if (this.sshRunner !== runProcess || !this.#owned.size && !this.#exitGuard) return
    try {
      if (!this.#exitGuard?.connected) {
        if (!this.#owned.size) return
        const env = { ELECTRON_RUN_AS_NODE: '1', SSH_ASKPASS_REQUIRE: 'never' }
        for (const key of ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'SSH_AUTH_SOCK']) {
          if (process.env[key]) env[key] = process.env[key]
        }
        const child = fork(new URL('./ssh-exit-guard.mjs', import.meta.url), {
          detached: true, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true, env,
        })
        child.on('error', () => {})
        child.unref()
        child.channel?.unref()
        this.#exitGuard = child
      }
      // An empty snapshot retires the guard. The parent always handles orderly shutdown.
      this.#exitGuard.send([...this.#owned.values()].map(({node, request}) => ({node, request})), () => {})
      if (!this.#owned.size) this.#exitGuard = undefined
    } catch { /* Best effort; a missing helper must not disable orderly cleanup. */ }
  }
  async #trackLaunch(launch) {
    // Include tunnel setup and its rollback so close() cannot finish before either.
    this.#launches.add(launch)
    try { return await launch } finally { this.#launches.delete(launch) }
  }
  async #startAgent(node, request, options) {
    if (this.closed) throw new ClusterError('集群服务已关闭', 'CLUSTER_CLOSED', 503)
    const instanceToken = randomBytes(32).toString('hex'), modelId = request.model.id
    const result = await this.ssh(node, { ...request, instanceToken }, options)
    if (result.status === 'starting' && result.id === modelId && result.instanceToken === instanceToken &&
        Number.isSafeInteger(result.pid) && result.pid > 1) {
      // Pin just the validated connection, not node/model/store credentials or the start request.
      const { id, kind, host, port, addressFamily, user, identityFile, remoteRoot, nodePath, agentPath } = node
      this.#owned.set(instanceKey(node, modelId), {
        node: { id, kind, host, port, addressFamily, user, identityFile, remoteRoot, nodePath, agentPath },
        request: { action: 'stop-owned', modelId, pid: result.pid, instanceToken },
      })
      this.#syncExitGuard()
    }
    if (this.closed) throw new ClusterError('集群服务已关闭', 'CLUSTER_CLOSED', 503)
    return result
  }
  #forget(key, instance) {
    if (instance && this.#owned.get(key) === instance) {
      this.#owned.delete(key)
      this.#syncExitGuard()
    }
  }
  #stopInstance(key, options) {
    const instance = this.#owned.get(key)
    if (!instance) return
    // No fallback to stop: the Agent may have changed or the id may have been reused.
    return instance.pending ??= this.ssh(instance.node, instance.request, options)
      .then(() => this.#forget(key, instance))
      .finally(() => { instance.pending = null })
  }
  async stopOwned(model, options = {}) {
    if (!model.remoteBinding) return this.#stopInstance(instanceKey(this.node(model.nodeId), model.remoteModelId || model.id), options)
    const entry = this.tunnels.get(model.id)
    if (!entry || entry.model.port !== model.port || entry.model.remoteBinding.connection !== model.remoteBinding.connection) return
    entry.stopping = true
    try { await this.#stopInstance(instanceKey(entry.node, model.id), options) }
    finally { await this.#dropTunnel(entry) }
  }
  async startTunneled(model, node, options = {}) {
    const request = this.tunneledRequest(model, node)
    const epoch = this.cacheEpoch.get(node.id) ?? 0
    const previous = this.tunnels.get(model.id)
    if (previous) await this.stopOwned(previous.model, options)
    const credential = tunneledModelKey(this.store.token, model)
    const tunnel = await this.openTunnel(node, model.port, options)
    if (this.closed || !this.current(node, epoch)) {
      await tunnel.close()
      if (!this.closed) throw new ClusterError('SSH 节点已变更，请重新扫描登记', 'REMOTE_BINDING_STALE', 409)
      throw new ClusterError('集群服务已关闭', 'CLUSTER_CLOSED', 503)
    }
    const entry = {node, tunnel, apiKey:credential, model:structuredClone(model), stopping:false, started:false, ended:false}
    this.tunnels.set(model.id, entry)
    let lossReported = false
    const reportLoss = () => {
      if (lossReported || this.tunnels.get(model.id) !== entry || !entry.started || entry.stopping || this.closed) return
      lossReported = true
      this.emit('tunnel-lost', model.id, tunnel.readinessFailure)
    }
    tunnel.failureSignal?.addEventListener('abort', reportLoss, { once: true })
    void tunnel.closed.then(() => {
      tunnel.failureSignal?.removeEventListener('abort', reportLoss)
      entry.ended = true
      reportLoss()
    })
    try {
      // A dedicated action prevents older agents from falling back to their endpoint launch path.
      const payload = await this.#startAgent(node, { action: 'start-tunnel', ...request, apiKey: credential }, options)
      entry.started = true
      if (tunnel.readinessFailure) throw tunnel.readinessFailure
      if (entry.ended || this.closed) throw new ClusterError('SSH 推理隧道已断开', 'SSH_TUNNEL_CLOSED', 502)
      this.emit('change')
      return {ok:true, id:model.id, nodeId:node.id, status:'starting', processStatus:payload.status ?? 'starting',
        external:false, pid:payload.pid ?? null, route:this.tunnelRoute(model,node).metadata}
    } catch (error) {
      if (entry.started) await this.stopOwned(model).catch(() => {})
      else await this.#dropTunnel(entry)
      if (error.code === 'REMOTE_PORT_UNAVAILABLE') {
        const address = request.model.options.host === '::1' ? '[::1]' : '127.0.0.1'
        throw new ClusterError(`远端 ${address}:${model.port} 已占用或不可用。请在「远端模型与服务」设置可用端口后重试。`, error.code, error.status)
      }
      throw error
    }
  }
  async stopTunneled(model, node, options = {}) {
    const entry = this.tunnels.get(model.id)
    const key = instanceKey(node, model.id), instance = this.#owned.get(key)
    if (entry) entry.stopping = true
    try {
      const result = await this.ssh(node, {action:'stop', modelId:model.id}, options)
      this.#forget(key, instance)
      if (entry) await this.#dropTunnel(entry)
      else this.emit('change')
      return {ok:true, id:model.id, nodeId:node.id, status:result.status ?? 'stopped', external:false}
    } catch (error) {
      if (entry) entry.stopping = false
      throw error
    }
  }
  close() {
    this.closed = true
    return this.#closing ??= this.#shutdown()
  }
  async #shutdown() {
    await Promise.allSettled(this.#launches)
    await Promise.allSettled([...this.#owned.keys()].map(key => this.#stopInstance(key)))
    this.#owned.clear()
    this.#syncExitGuard()
    await Promise.allSettled([...this.tunnels.values()].map(entry => this.#dropTunnel(entry)))
    this.inventories.clear()
  }
  async start(model, options = {}) {
    if (this.closed) throw new ClusterError('集群服务已关闭', 'CLUSTER_CLOSED', 503)
    const node = this.node(model.nodeId ?? 'local')
    if (model.remoteBinding) {
      this.inventoryNode(node.id)
      return this.#trackLaunch(this.startTunneled(model, node, options))
    }
    if (node.kind !== 'local' && model.engineRuntimeId) {
      throw new ClusterError('请使用此节点扫描登记的运行时', 'REMOTE_NODE_BINDING_REQUIRED', 409)
    }
    const route = this.routeFor(model)
    if (node.kind === 'local') throw new ClusterError('本机启动由 Ninfer manager 管理', 'LOCAL_LIFECYCLE', 409)
    if (node.kind === 'endpoint' || !node.agentPath || !node.remoteRoot || !node.enginePath) {
      const discovered = await this.discover(node.id, options)
      if (!discovered.models.some(item => item.id === route.remoteModelId)) throw new ClusterError('远程服务没有公开所选模型；请发现模型或检查 remoteModelId', 'REMOTE_MODEL_NOT_FOUND', 409)
      return { ok: true, id: model.id, nodeId: node.id, status: 'connected', external: true, route: route.metadata }
    }
    const payload = await this.#trackLaunch(this.#startAgent(node, { action: 'start', model: { ...structuredClone(model), id: route.remoteModelId },
      enginePath: node.enginePath, apiKey: node.apiKey ?? '' }, options))
    this.emit('change')
    return { ok: true, id: model.id, nodeId: node.id, status: 'starting', processStatus: payload.status ?? 'starting', external: false, pid: payload.pid ?? null, route: route.metadata }
  }
  remoteProcessNode(model) {
    const node = this.tunnels.get(model.id)?.node ?? this.node(model.nodeId)
    if (node.kind !== 'ssh' || !node.agentPath || !node.remoteRoot || sshNodeIdentity(node) !== model.remoteBinding.connection) {
      throw new ClusterError('无法确认此远端进程所属的 SSH 节点', 'REMOTE_BINDING_STALE', 409)
    }
    return node
  }
  async releaseStoppedTunnel(model) {
    const entry = this.tunnels.get(model.id)
    if (!entry || entry.model.port !== model.port || entry.model.remoteBinding?.connection !== model.remoteBinding.connection) return
    const key = instanceKey(entry.node, model.id)
    this.#forget(key, this.#owned.get(key))
    await this.#dropTunnel(entry)
  }
  async #dropTunnel(entry) {
    if (this.tunnels.get(entry.model.id) !== entry) return
    entry.stopping = true
    this.tunnels.delete(entry.model.id)
    await entry.tunnel.close()
    this.emit('change')
  }
  async stop(model, options = {}) {
    if (model.remoteBinding) return this.stopTunneled(model, this.remoteProcessNode(model), options)
    const node = this.node(model.nodeId ?? 'local')
    if (node.kind === 'local') throw new ClusterError('本机停止由 Ninfer manager 管理', 'LOCAL_LIFECYCLE', 409)
    if (node.kind !== 'ssh' || !node.agentPath || !node.remoteRoot || !node.enginePath) return { ok: true, id: model.id, nodeId: node.id, status: 'external', external: true }
    const modelId = model.remoteModelId || model.id, key = instanceKey(node, modelId), instance = this.#owned.get(key)
    const payload = await this.ssh(node, { action: 'stop', modelId }, options)
    this.#forget(key, instance)
    this.emit('change')
    return { ok: true, id: model.id, nodeId: node.id, status: payload.status ?? 'stopped', external: false }
  }
  async runtime(model, options = {}) {
    if (model.remoteBinding) {
      const node = this.remoteProcessNode(model)
      if (!node.enabled) throw new ClusterError('节点已禁用', 'NODE_DISABLED', 409)
      const epoch = this.cacheEpoch.get(node.id) ?? 0
      const tunnel = this.tunnels.get(model.id)
      const logKey = options.includeLogs !== false && this.store.token
        ? tunnel?.apiKey ?? tunneledModelKey(this.store.token, model) : null
      const payload = await this.ssh(node, { action: 'status', modelId: model.id,
        ...(options.includeLogs === false ? { includeLogs: false } : {}) }, options, [logKey])
      options.signal?.throwIfAborted()
      if (!this.current(node, epoch) || this.tunnels.get(model.id) !== tunnel) {
        throw new ClusterError('节点或隧道已更改，请重新读取远端进程状态', 'REMOTE_BINDING_STALE', 409)
      }
      if (payload.id !== model.id || !['running', 'stopped'].includes(payload.status)) {
        throw new ClusterError('Agent 未返回所选模型的有效进程状态', 'INVALID_AGENT_RESPONSE', 502)
      }
      return payload
    }
    const node = this.node(model.nodeId ?? 'local')
    if (node.kind === 'ssh' && node.agentPath && node.remoteRoot && node.enginePath) return this.ssh(node, { action: 'status', modelId: model.remoteModelId || model.id }, options)
    const result = await this.probe(node.id, options), remoteModelId = model.remoteModelId || model.id
    return { ok: result.ok, status: result.node.models.some(item => item.id === remoteModelId) && result.node.health.status === 'healthy' ? 'connected' : 'unavailable', external: true, nodeId: node.id }
  }
  rpcNode(id) {
    const node = this.node(id)
    if (!node.enabled) throw new ClusterError('节点已禁用', 'NODE_DISABLED', 409)
    if (node.kind !== 'ssh' || !node.agentPath || !node.remoteRoot || !node.rpcServerPath || !node.rpcEndpoint) throw new ClusterError('RPC 启停需要明确配置 SSH、agentPath、remoteRoot、rpcServerPath 和 rpcEndpoint', 'RPC_AGENT_REQUIRED', 409)
    return node
  }
  async startRPC(id, { signal, device } = {}) {
    const node = this.rpcNode(id), epoch = this.cacheEpoch.get(id) ?? 0
    if (device === undefined) device = this.cache.get(id)?.hardware?.gpus.some(gpu => gpu.vendor === 'nvidia' || /^NVIDIA\b/i.test(gpu.name)) ? 'CUDA0' : 'CPU'
    if (!validRPCDevice(device)) throw new ClusterError('请填写单个 RPC 工作设备标识。', 'INVALID_RPC_DEVICE')
    const bound = isGpuUuid(device), rpcEndpoint = node.rpcEndpoint
    const status = () => this.ssh(node, { action: 'status-rpc', rpcEndpoint, includeLogs: false }, { signal })
    let worker, previous
    try {
      if (bound) {
        // Re-negotiate without sending a UUID. The agent may have changed since
        // the last probe; the dedicated action also fails closed on downgrade.
        const current = await status()
        signal?.throwIfAborted()
        if (!this.current(node, epoch)) throw new ClusterError('节点已更改，请重新探测。', 'REMOTE_BINDING_STALE', 409)
        previous = reportedRPCWorker(node, current)
        if (current.rpcCudaUuid !== true || current.id !== 'rpc:' + rpcEndpoint) {
          this.cache.set(id, { ...this.cache.get(id), rpcCudaUuid: false, rpcCudaDevices: [] })
          throw new ClusterError('请更新远端 LocalInfer Agent 并重新探测，才能按 UUID 绑定 RPC 设备。', 'SSH_AGENT_UPGRADE_REQUIRED', 409)
        }
      }
      const payload = await this.ssh(node, { action: bound ? 'start-cuda-rpc' : 'start-rpc', rpcServerPath: node.rpcServerPath, rpcEndpoint, rpcDevice: device }, { signal })
      worker = reportedRPCWorker(node, payload)
      if (worker.status !== 'running') throw new ClusterError('Agent 未返回所选 RPC 端点的有效进程状态。', 'INVALID_AGENT_RESPONSE', 502)
      if ((bound || worker.device != null) && worker.device !== device) {
        throw new ClusterError('RPC Worker 正在运行，设备或程序不符或无法确认。请先核对并手动停止。', 'RPC_DEVICE_CONFLICT', 409)
      }
      return { ok: true, nodeId: id, ...worker }
    } catch (error) {
      if (!worker && error.code === 'RPC_DEVICE_CONFLICT' && this.current(node, epoch)) {
        try { worker = reportedRPCWorker(node, await status()) } catch { /* keep the original conflict */ }
      }
      if (!worker && previous?.status === 'running' && ['SSH_AGENT_UPGRADE_REQUIRED', 'DEVICE_BINDING_CONFLICT', 'DEVICE_BINDING_UNAVAILABLE'].includes(error.code)) worker = previous
      worker ??= { status: 'error', pid: null, endpoint: rpcEndpoint, device: null, error: cleanError(error, node) }
      throw error
    } finally {
      if (this.current(node, epoch)) { this.cache.set(id, { ...this.cache.get(id), rpcWorker: worker }); this.touch(id) }
      this.emit('change')
    }
  }
  async stopRPC(id, { signal } = {}) {
    const node = this.rpcNode(id), epoch = this.cacheEpoch.get(id) ?? 0
    const payload = await this.ssh(node, { action: 'stop-rpc', rpcEndpoint: node.rpcEndpoint }, { signal })
    const worker = reportedRPCWorker(node, payload)
    if (worker.status !== 'stopped') throw new ClusterError('Agent 未返回所选 RPC 端点的有效进程状态。', 'INVALID_AGENT_RESPONSE', 502)
    if (this.current(node, epoch)) { this.cache.set(id, { ...this.cache.get(id), rpcWorker: worker }); this.touch(id) }
    this.emit('change')
    return { ok: true, nodeId: id, ...worker }
  }
  async inspectRPC(serverPath = this.llamaServerPath) {
    this.rpc = { ...await inspectLocalRPC(serverPath), verified: true }
    this.emit('change'); return structuredClone(this.rpc)
  }
  rpcArguments(nodeIds) {
    if (!this.rpc.clientSupported) throw new ClusterError('当前 llama.cpp 客户端尚未验证支持 RPC', 'RPC_CLIENT_UNAVAILABLE', 409)
    if (!Array.isArray(nodeIds) || !nodeIds.length || new Set(nodeIds).size !== nodeIds.length) throw new ClusterError('RPC 节点列表需要不重复的节点标识', 'INVALID_RPC_NODES')
    const endpoints = nodeIds.map(id => { const node = this.node(id); if (!node.enabled || !node.rpcEndpoint) throw new ClusterError(`节点 ${id} 未启用或缺少 RPC 地址`, 'RPC_NODE_UNAVAILABLE', 409); return validateRPCEndpoint(node.rpcEndpoint) })
    return ['--rpc', endpoints.join(',')]
  }
}
