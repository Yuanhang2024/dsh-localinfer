import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

// Physical wiring and endpoint placement are descriptive. No ID here becomes a
// program, SSH destination, path, device argument or a lifecycle permission.
const object = value => value && typeof value === 'object' && !Array.isArray(value)
const rows = value => Array.isArray(value) ? value : []
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/.test(value)
function endpointIdentities(state) {
  const nodes = new Map(rows(state.nodes).map(node => [node.id, node]))
  const endpoints = new Map()
  for (const model of state.models) {
    if (model.deploymentId || model.nodeId?.startsWith('deployment-') || model.remoteBinding) continue
    const node = nodes.get(model.nodeId)
    const url = model.connectMode === 'endpoint' ? model.baseUrl : node?.kind === 'endpoint' ? node.baseURL : null
    if (url) endpoints.set(model.id, hash([model.id, model.nodeId, url, model.remoteModelId, model.engineType ?? 'ninfer']))
  }
  return endpoints
}
const optionalText = value => typeof value === 'string' ? value.trim().replace(/[\x00-\x1f\x7f]/g, '').slice(0, 120) : ''
const reject = (message, conflict = false) => {
  throw Object.assign(new Error(message), { status: conflict ? 409 : 400, code: conflict ? 'TOPOLOGY_CHANGED' : 'INVALID_TOPOLOGY' })
}
const checkKeys = (value, allowed) => {
  if (!object(value) || Object.keys(value).some(key => !allowed.includes(key))) reject('拓扑配置包含未知字段。')
}
function label(value, required = false) {
  if (typeof value !== 'string' || value.length > 120 || /[\x00-\x1f\x7f]/.test(value) || required && !value.trim()) {
    reject('名称和连接说明应为不超过 120 个字符的单行文本。')
  }
  return value.trim()
}

export const media = ['dac', 'fiber', 'ethernet', 'infiniband', 'thunderbolt', 'usb', 'wifi', 'management', 'rpc', 'other']

function validate(layout, { locked, endpoints }) {
  checkKeys(layout, ['devices', 'links', 'placements'])
  const { devices, links, placements } = layout
  if (!Array.isArray(devices) || devices.length > 256 || !Array.isArray(links) || links.length > 1024 ||
      !Array.isArray(placements) || placements.length > 2000) reject('无效的设备、链路或模型分组数量。')
  const byId = new Map(), linksSeen = new Set(), selected = new Set()
  const checkedDevices = devices.map(device => {
    checkKeys(device, ['id', 'kind', 'name', 'machineModel'])
    const { id, kind } = device
    if (!validId(id) || byId.has(id) || !['computer', 'switch'].includes(kind)) reject('设备标识重复或类型无效。')
    byId.set(id, kind)
    return { id, kind, name: label(device.name, true), machineModel: label(device.machineModel ?? '') }
  })
  for (const device of locked) if (byId.get(device.id) !== device.kind) reject('登记节点或配方绑定的计算节点不能在拓扑中删除或改成交换机。')
  const checkedLinks = links.map(link => {
    checkKeys(link, ['id', 'from', 'to', 'medium', 'transport', 'name', 'speedGbps', 'modelIds'])
    const { id, from, to, medium, speedGbps } = link
    if (!validId(id) || linksSeen.has(id) || !byId.has(from) || !byId.has(to) || from === to) reject('请为每条链路选择两个不同的设备。')
    if (!media.includes(medium)) reject('请选择连接介质。')
    if (speedGbps != null && (!Number.isFinite(speedGbps) || speedGbps <= 0 || speedGbps > 1e6)) reject('链路速率必须为正数，单位为 Gb/s。')
    if (link.modelIds != null && (!Array.isArray(link.modelIds) || link.modelIds.length > 2000 || !link.modelIds.every(validId))) reject('无效的链路适用模型。')
    linksSeen.add(id)
    return { id, from, to, medium, name: label(link.name ?? ''), transport: label(link.transport ?? ''),
      ...(speedGbps == null ? {} : { speedGbps }), ...(link.modelIds?.length ? { modelIds: [...new Set(link.modelIds)] } : {}) }
  })
  const checkedPlacements = placements.map(value => {
    checkKeys(value, ['modelId', 'nodeIds'])
    const { modelId, nodeIds } = value
    if (selected.has(modelId) || !endpoints.has(modelId) || !Array.isArray(nodeIds) || nodeIds.length < 2 ||
        new Set(nodeIds).size !== nodeIds.length || nodeIds.some(id => byId.get(id) !== 'computer')) {
      reject('外部服务的多机分组需要至少两台不同的计算节点。')
    }
    selected.add(modelId)
    return { modelId, nodeIds: [...nodeIds], identity: endpoints.get(modelId) }
  })
  return { devices: checkedDevices, links: checkedLinks, placements: checkedPlacements }
}

function seededLinks(topology, computers, resolve) {
  const result = [], seen = new Set()
  for (const [links, management] of [[topology.links, false], [topology.managementLinks, true]]) {
    for (const link of rows(links)) {
      const fallback = computers.length === 2 && !link.from && !link.to && !link.source && !link.target
      const from = fallback ? computers[0].id : link.from ?? link.source
      const to = fallback ? computers[1].id : link.to ?? link.target
      const via = link.via ?? link.switchId
      const hops = [from, ...(Array.isArray(via) ? via : via ? [via] : []), to].map(resolve)
      if (!hops.every(validId)) continue
      for (let i = 1; i < hops.length; i++) {
        let n = result.length, id = validId(link.id) && hops.length === 2 ? link.id : `segment-${n}`
        while (seen.has(id)) id = `segment-${++n}`
        seen.add(id)
        result.push({ id, from: hops[i - 1], to: hops[i], name: optionalText(link.name), transport: optionalText(link.transport),
          medium: management ? 'management' : media.includes(link.medium) ? link.medium : 'other',
          ...(Number.isFinite(link.speedGbps) && link.speedGbps > 0 ? { speedGbps: link.speedGbps } : {}),
          ...(rows(link.modelIds).length ? { modelIds: link.modelIds } : {}) })
      }
    }
  }
  return result
}

/** The editor is also available for an ordinary install without a deployment controller. */
export class NetworkTopology {
  constructor(manager, deployments) {
    this.manager = manager
    this.deployments = deployments
  }

  get store() { return this.manager.store }

  attachProfiles(profiles) {
    const assignments = new Map(rows(this.store.value.networkLayout?.placements).map(p => [p.modelId, p]))
    if (!assignments.size) return
    const state = this.store.value
    const endpoints = endpointIdentities(state)
    const rendered = endpointIdentities({ nodes: state.nodes, models: profiles })
    for (const profile of profiles) {
      const target = assignments.get(profile.id)
      if (target && endpoints.has(profile.id) && target.identity === endpoints.get(profile.id) && target.identity === rendered.get(profile.id)) {
        profile.nodeIds = [...target.nodeIds]
      }
    }
  }

  source() {
    const plan = this.deployments?.plan() ?? { models: [] }
    const topology = plan.topology ?? {}
    const state = this.store.value, saved = state.networkLayout, base = new Map(), aliases = new Map()
    function install(device, kind = 'computer') {
      if (!validId(device?.id)) return
      const prior = base.get(device.id)
      base.set(device.id, { id: device.id, kind, name: optionalText(device.name || prior?.name || device.hostname || device.id),
        machineModel: optionalText(device.machineModel || prior?.machineModel) })
      for (const alias of [device.hostname, device.name, device.host, device.rpcEndpoint, ...rows(device.aliases)]) {
        if (typeof alias !== 'string' || !alias) continue
        if (aliases.has(alias) && aliases.get(alias) !== device.id) aliases.set(alias, null)
        else aliases.set(alias, device.id)
      }
    }
    for (const node of state.nodes ?? []) if (!node.id.startsWith('deployment-') && (node.kind !== 'endpoint' || node.rpcEndpoint)) install(node)
    for (const node of rows(topology.nodes)) install(node, [node.kind, node.type, node.role].includes('switch') ? 'switch' : 'computer')
    for (const item of rows(topology.switches)) install(item, 'switch')
    const resolve = id => base.has(id) ? id : aliases.get(id) || id
    const assigned = new Set(plan.models.flatMap(row => rows(row.nodeIds)).map(resolve))
    for (const id of assigned) if (!base.has(id)) install({ id })
    const locked = [...base.values()].filter(device => device.kind === 'computer')
    const planComputers = locked.filter(device => rows(topology.nodes).some(node => node.id === device.id))
    const devices = saved ? new Map(saved.devices.map(item => [item.id, item])) : new Map(base)
    for (const device of locked) if (devices.get(device.id)?.kind !== device.kind) devices.set(device.id, device)
    const endpoints = endpointIdentities(state)
    const placements = rows(saved?.placements).filter(p => endpoints.get(p.modelId) === p.identity).map(({ modelId, nodeIds }) => ({ modelId, nodeIds: [...nodeIds] }))
    const baseline = seededLinks(topology, planComputers, resolve)
    const layout = { devices: [...devices.values()], links: saved?.links ?? baseline, placements }
    const revision = hash([[...base.values()], [...aliases], baseline, [...endpoints], saved])
    return { layout, revision, locked, endpoints, baseline, customized: Boolean(saved) }
  }

  describe(snapshot) {
    const { layout, revision, locked, customized, endpoints, baseline } = this.source()
    const topology = snapshot.topology ?? {}, registered = this.manager.cluster?.list() ?? []
    const nodes = new Map(registered.map(node => [node.id, { id: node.id, hardware: node.hardware, health: node.health }]))
    for (const node of rows(topology.nodes)) nodes.set(node.id, { ...nodes.get(node.id), ...node })
    const devices = layout.devices.map(device => ({ ...nodes.get(device.id), ...device,
      ...(customized && device.name !== nodes.get(device.id)?.name ? { displayName: device.name } : {}) }))
    const result = { ...topology, nodes: devices.filter(device => device.kind === 'computer'), switches: devices.filter(device => device.kind === 'switch') }
    if (customized) {
      // An unrelated edit must not discard controller telemetry or relabel an indirect path.
      const original = new Map([...rows(topology.links), ...rows(topology.managementLinks)].map(link => [link.id, link]))
      const initial = new Map(baseline.map(link => [link.id, link]))
      result.links = []
      result.managementLinks = []
      const computers = new Set(result.nodes.map(node => node.id))
      for (const link of layout.links) {
        const unchanged = isDeepStrictEqual(initial.get(link.id), link)
        const prior = unchanged && original.get(link.id)
        const current = prior ? { ...prior, ...link } : { ...link, direct: computers.has(link.from) && computers.has(link.to) && !['rpc', 'other', 'management'].includes(link.medium) }
        if (link.medium === 'management') result.managementLinks.push(current)
        else result.links.push(current)
      }
    }
    return { ...snapshot, topology: result, network: { revision, customized, layout, endpointIds: [...endpoints.keys()], lockedIds: locked.map(node => node.id) } }
  }

  update(input) {
    checkKeys(input, ['action', 'revision', 'layout'])
    const current = this.source()
    if (input.revision !== current.revision) reject('拓扑或节点登记已变化，请重新读取后再编辑。', true)
    if (!['save', 'reset'].includes(input.action) || input.action === 'reset' && input.layout !== undefined) reject('无效的拓扑操作。')
    const layout = input.action === 'save' ? validate(input.layout, current) : null
    this.store.update(state => {
      if (layout) state.networkLayout = layout
      else delete state.networkLayout
    })
    this.manager.emit('change')
    return { ok: true, revision: this.source().revision }
  }
}
