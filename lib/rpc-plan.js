import { createHash } from 'node:crypto'
import { parseRPCEndpoint } from './cluster.js'
import { isGpuUuid } from './device-binding.js'
import { launchError } from './launch-script.js'
import { rpcDeviceId, sshNodeIdentity } from './remote-bindings.js'

const conflict = (message, code) => launchError(message, code, 409)
const stale = () => conflict('RPC 节点或连接已变化。请移除该节点并保存后重新选择，或新建方案；如使用预设，请重新保存预设。', 'RPC_PLAN_STALE')
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
// Keep the exact spelling as well as the registration identity: the Agent's
// state key is literally rpc:<endpoint>. Canonicalize only for duplicate checks.
const connection = node => digest([node.id, node.kind, node.rpcEndpoint,
  node.kind === 'ssh' ? sshNodeIdentity(node) : node.baseURL, node.rpcServerPath])
const validDevice = device => rpcDeviceId(device) && (!/^(GPU|MIG)-/i.test(device) || isGpuUuid(device))

function endpointKey(endpoint) {
  const { host, port } = parseRPCEndpoint(endpoint)
  const [address, zone] = host.split('%')
  const canonical = address.includes(':') ? new URL(`http://[${address}]`).hostname : address.toLowerCase().replace(/\.$/, '')
  return JSON.stringify([canonical, zone, port])
}

function workers(cluster, ids) {
  if (!Array.isArray(ids) || ids.length > 16) throw stale()
  if (!ids.length) return []
  const nodes = cluster?.list() ?? [], endpoints = new Set(), hosts = new Set()
  return ids.map((id, i) => {
    const node = nodes.find(item => item.id === id)
    if (!node?.enabled || !['ssh', 'endpoint'].includes(node.kind) || !node.rpcEndpoint) {
      throw conflict(`RPC 节点 ${i + 1} 未登记、已停用或缺少地址。`, 'RPC_NODE_UNAVAILABLE')
    }
    const target = endpointKey(node.rpcEndpoint), physical = node.resource?.physicalNodeId
    if (node.resource?.aliasOf || physical && hosts.has(physical) || endpoints.has(target)) {
      throw conflict('所选 RPC 节点存在主机别名或重复地址。', 'INVALID_RPC_NODES')
    }
    endpoints.add(target)
    if (physical) hosts.add(physical)
    return node
  })
}

function matches(node, saved) {
  const physical = node.hardware?.physicalNodeId
  return saved?.id === node.id && saved.connection === connection(node) &&
    (!saved.physical || !physical || saved.physical === digest(physical))
}

// Only copy/configure/preset commits create bindings. Never refresh the identity
// of a retained node just because an editor submitted its full draft again.
export function bindRPCPlan(cluster, model, previous = [], warnings) {
  if (model.options?.rpc || !Array.isArray(previous)) throw stale()
  return workers(cluster, model.rpcNodeIds).map((node, i) => {
    const saved = previous.find(row => row?.id === node.id)
    if (saved && !matches(node, saved)) throw stale()
    if (warnings) {
      const worker = node.rpcWorker
      if (worker?.status !== 'running') warnings.push(`RPC 节点 ${i + 1} 未确认工作进程正在运行，请在启动模型前单独启动并检查。`)
      else if (worker.endpoint && endpointKey(worker.endpoint) !== endpointKey(node.rpcEndpoint) || worker.device != null && !validDevice(worker.device)) {
        throw conflict(`RPC 节点 ${i + 1} 的工作进程与登记不符，请先核对。`, 'RPC_WORKER_MISMATCH')
      }
    }
    const physical = node.hardware?.physicalNodeId
    return saved ?? { id: node.id, connection: connection(node), ...(physical && {physical:digest(physical)}) }
  })
}

// Only explicitly managed SSH workers have a process identity API. An external
// endpoint is registration-only; never open a socket or infer liveness from it.
const managed = node => node.kind === 'ssh' && node.agentPath && node.remoteRoot && node.rpcServerPath

// One deadline for the whole selection, not one per node. Pass cancellation on
// to the existing SSH runner and release the launch queue even on a late reply.
async function workerStatus(cluster, node, signal) {
  signal.throwIfAborted()
  let abort
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, {once:true})
  })
  try {
    const request = {action:'status-rpc', rpcEndpoint:node.rpcEndpoint, includeLogs:false}
    return await Promise.race([cluster.ssh(node, request, {signal}), cancelled])
  } finally { signal.removeEventListener('abort', abort) }
}

export function rpcLaunchGuard(manager, configured, model, { preset, signal, implicit } = {}) {
  if (!Object.hasOwn(configured, 'rpcPlan')) return
  const plan = preset ? preset.rpcPlan : configured.rpcPlan
  const ids = model.rpcNodeIds
  if (model.options?.rpc || !Array.isArray(plan) || plan.length !== ids?.length) throw stale()
  if (!plan.length) return
  const check = () => {
    signal?.throwIfAborted()
    if (manager.closed || manager.model(model.id) !== configured) throw stale()
    const nodes = workers(manager.cluster, ids)
    if (nodes.some((node, i) => !matches(node, plan[i]))) throw stale()
    return nodes
  }
  if (check().some(managed) && implicit) {
    throw conflict('请先在 LocalInfer 中手动启动并核验 RPC 工作进程。', 'MODEL_NOT_LOADED')
  }
  async function verify(args) {
    const nodes = check(), index = args.indexOf('--rpc')
    if (index < 0 || args[index + 1] !== nodes.map(node => node.rpcEndpoint).join(',') || args.lastIndexOf('--rpc') !== index) throw stale()
    if (!nodes.some(managed)) return
    const deadline = AbortSignal.timeout(15_000)
    const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline
    for (const [i, worker] of nodes.entries()) {
      if (!managed(worker)) continue
      const node = manager.cluster.rpcNode(worker.id)
      if (connection(node) !== plan[i].connection) throw stale()
      const {rpcEndpoint} = node
      let report
      try {
        report = await workerStatus(manager.cluster, node, bounded)
        bounded.throwIfAborted()
      } catch {
        signal?.throwIfAborted()
        throw conflict(`无法核验 RPC 节点 ${i + 1} 的工作进程，请检查连接。`, 'RPC_WORKER_UNAVAILABLE')
      }
      check()
      if (report?.status !== 'running') throw conflict(`请先启动 RPC 节点 ${i + 1} 的工作进程。`, 'RPC_WORKER_UNAVAILABLE')
      if (report.id !== 'rpc:' + rpcEndpoint || report.endpoint != null && report.endpoint !== rpcEndpoint ||
          !Number.isSafeInteger(report.pid) || report.pid < 2 || report.device != null && !validDevice(report.device)) {
        throw conflict(`RPC 节点 ${i + 1} 的工作进程与登记不符，请先核对。`, 'RPC_WORKER_MISMATCH')
      }
    }
  }
  return { check, verify }
}
