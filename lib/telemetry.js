import { sanitizeHardware, sshInvocation } from './cluster.js'
import { mergeGpuReadings, staleGpu } from './hardware.js'
import { localPids, occupancySnapshot } from './occupancy.js'
import { DisplaySample } from './telemetry-samples.js'

const LOCAL_MS = 1500, PEER_MS = 15000, MAX_PEERS = 4
const iso = time => time == null ? null : new Date(time).toISOString()
const percent = value => Number.isFinite(value) && value >= 0 && value <= 100 ? value : null

// Keep display counters out of the hardware/admission caches. Only supported
// sensors contribute to GPU mean load and hottest GPU temperature.
function displayHardware(raw, sampledAt, gpuSampledAt) {
  const hw = sanitizeHardware(raw)
  if (hw.memoryTotalBytes !== null && hw.memoryAvailableBytes !== null) {
    hw.memoryUsedBytes = hw.memoryTotalBytes - hw.memoryAvailableBytes
  }
  const cpuUtilization = percent(raw.cpuUtilization)
  const gpus = hw.gpus.map(gpu => ({ ...gpu,
    ...(hw.unifiedMemory || gpu.sharesSystemMemory ? {
      memoryTotalBytes:null, memoryAvailableBytes:null, memoryUsedBytes:null,
    } : {}),
  }))
  const loads = gpus.map(gpu => gpu.utilization).filter(Number.isFinite)
  const temperatures = gpus.map(gpu => gpu.temperature).filter(Number.isFinite)
  return { ...hw, gpus, cpuUtilization,
    gpuUtilization: loads.length ? Math.round(loads.reduce((a,b) => a+b) * 10 / loads.length) / 10 : null,
    temperature: temperatures.length ? Math.max(...temperatures) : null,
    systemUsedBytes: hw.memoryUsedBytes, systemAvailableBytes: hw.memoryAvailableBytes,
    observedAt: sampledAt, sampledAt, memorySampledAt: sampledAt,
    cpuSampledAt: cpuUtilization === null ? null : sampledAt, gpuSampledAt }
}

// Preserve the identity and last observation time for stale peers, but never
// dress past utilization, power or available memory up as a current reading.
function staleHardware(hw) {
  return hw && { ...hw, cpuUtilization: null, gpuUtilization: null, temperature: null,
    memoryAvailableBytes: null, memoryUsedBytes: null, systemAvailableBytes: null, systemUsedBytes: null,
    memorySampledAt: null, cpuSampledAt: null, gpuSampledAt: null, gpus: hw.gpus.map(staleGpu) }
}

export class DashboardTelemetry {
  constructor({manager, cluster, probes, occupancy, now = Date.now}) {
    this.manager = manager; this.cluster = cluster; this.probes = probes; this.occupancy = occupancy
    this.now = now; this.system = new DisplaySample(LOCAL_MS, now); this.peers = new Map()
    this.peerStarts = []
  }
  // Never await an OS, CLI or SSH read in a display request. The next visible
  // poll gets completed samples, with separate timestamps for independent reads.
  read(params = new URLSearchParams()) {
    const local = this.cluster.cache.get('local')?.hardware
    const base = this.manager.hardware ?? local ?? {}
    const config = new Map(this.manager.config.models.map(model => [model.id, model]))
    const models = this.manager.liveStatus().models.map(row => {
      const {name,engineType,nodeId,connectMode} = config.get(row.id) ?? {}
      return {...row,name,engineType,nodeId,connectMode}
    })
    const pids = localPids(models)
    this.system.refresh(signal => this.probes.system(pids,signal))
    const counters = this.system.current()
    const gpu = this.occupancy.observe(base,pids.length > 0)
    // Retain device identity, never relabel an old inventory counter as live.
    const gpus = mergeGpuReadings((base.gpus ?? []).map(staleGpu), gpu.devices)
    const sampledAt = counters ? iso(this.system.sampledAt) : base.observedAt ?? base.profileSampledAt ?? null
    const hardware = displayHardware({...base, ...counters, physicalNodeId:local?.physicalNodeId,
      cpuUtilization:counters?.cpuUtilization, gpus}, sampledAt, gpu.sampledAt)
    if (!counters && (this.system.failed || this.system.sampledAt !== null)) {
      hardware.memoryAvailableBytes = hardware.memoryUsedBytes = hardware.systemAvailableBytes = hardware.systemUsedBytes = null
      hardware.memorySampledAt = null
    }
    const occupancy = occupancySnapshot({hardware,models,processes:counters?.processes ?? new Map(),
      gpuProcesses:gpu.processes,now:sampledAt})
    const aliases = []
    return { hardware, occupancy, peers: this.readPeers(params.getAll('peer'), aliases), aliases }
  }
  readPeers(pairs, aliases) {
    if (this.closed || !pairs.length || pairs.length > MAX_PEERS) return []
    const selected = new Set(pairs.filter(pair => /^[a-z0-9][a-z0-9_.-]{0,95}:[a-f0-9]{24}$/.test(pair)))
    if (!selected.size) return []
    const rows = [], targets = new Map(), seen = new Map(), configured = new Set()
    const local = this.cluster.cache.get('local')?.hardware?.physicalNodeId
    if (local) seen.set(local,'local')
    for (const node of this.cluster.configured()) {
      const telemetryId = this.cluster.telemetryId(node)
      if (!telemetryId) continue
      configured.add(telemetryId)
      const expected = this.cluster.cache.get(node.id)?.hardware?.physicalNodeId
      const previous = this.peers.get(telemetryId)?.value?.physicalNodeId
      const physical = expected ?? previous
      const address = `${node.host.toLowerCase()}:${node.port}`
      if (expected && previous && expected !== previous) continue
      const aliasOf = seen.get(physical) || seen.get(address)
      if (aliasOf) {
        // A first SSH observation may reveal that an unprobed registration
        // aliases another host. Collapse the display, never reprobe or transfer
        // consent to the primary registration.
        if (selected.has(node.id+':'+telemetryId)) aliases.push({nodeId:node.id,telemetryId,aliasOf})
        continue
      }
      seen.set(address,node.id)
      if (physical) seen.set(physical,node.id)
      targets.set(telemetryId,{node,physical})
    }
    // Retire detached targets without touching the cluster, health, discovery,
    // model registrations, or any running operation's claims.
    // Keep newly discovered aliases cached; forgetting them here would cause
    // another SSH read every other tick, even when they alias this machine.
    for (const [id, sample] of this.peers) if (!configured.has(id)) {
      sample.close(); this.peers.delete(id)
    }
    const now = this.now()
    this.peerStarts = this.peerStarts.filter(at => at <= now && now - at < PEER_MS)
    for (const [telemetryId,{node,physical}] of targets) {
      if (!selected.has(node.id + ':' + telemetryId)) continue
      let sample = this.peers.get(telemetryId)
      if (!sample) {
        sample = new DisplaySample(PEER_MS,this.now)
        this.peers.set(telemetryId,sample)
      }
      if (!sample.pending && this.peerStarts.length < MAX_PEERS) {
        const started = sample.refresh(async signal => {
          const current = this.cluster.node(node.id)
          if (this.cluster.telemetryId(current) !== telemetryId) throw new Error('stale selection')
          const spec = sshInvocation(current,{action:'probe',telemetry:true})
          const result = await this.probes.ssh(spec,{signal,timeoutMs:6000})
          if (result.stdout.length > 128 * 1024) throw new Error('invalid observation')
          const payload = JSON.parse(result.stdout)
          if (payload?.ok !== true) throw new Error('probe failed')
          const at = iso(this.now())
          const hw = displayHardware(payload.hardware,at,payload.hardware?.gpus?.length ? at : null)
          if (!hw.physicalNodeId || physical && hw.physicalNodeId !== physical) throw new Error('invalid observation')
          return hw
        })
        if (started) this.peerStarts.push(now)
      }
      const stale = sample.failed || sample.sampledAt !== null && (!sample.current() || this.now() - sample.sampledAt > PEER_MS * 2)
      rows.push({ nodeId:node.id,telemetryId,physicalNodeId:physical ?? null,
        hardware:stale ? staleHardware(sample.value) : sample.value,checkedAt:iso(sample.checkedAt),sampling:Boolean(sample.pending),stale,
        offline:sample.failed,error:sample.failed ? 'unavailable' : null })
    }
    return rows
  }
  close() {
    this.closed = true; this.system.close(); this.occupancy.close()
    for (const sample of this.peers.values()) sample.close()
    this.peers.clear()
  }
}
