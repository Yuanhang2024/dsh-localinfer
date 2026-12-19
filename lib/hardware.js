import { readFile, readdir, realpath, stat, statfs, access } from 'node:fs/promises'
import { constants } from 'node:fs'
import { arch, cpus, freemem, totalmem, platform, release, availableParallelism } from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'

const GiB = 1024 ** 3
const clean = value => String(value ?? '').replace(/\0/g, '').trim()
const finite = value => Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null
const nullableNumber = value => /^(?:N\/?A|\[N\/?A\]|Not Supported|\[Not Supported\])$/i.test(clean(value)) || !clean(value) ? null : finite(value)

/** Bounded read-only CLI probe. Never imports an inference module or allocates GPU memory. */
export function probeCommand(command, args = [], { timeoutMs = 3500, maxBytes = 256 * 1024, env = process.env, cwd } = {}) {
  return new Promise(resolveProbe => {
    let child, stdout = '', stderr = '', size = 0, reason = null, done = false
    const finish = value => { if (done) return; done = true; clearTimeout(timer); resolveProbe({ command, args, stdout, stderr, ...value }) }
    const timer = setTimeout(() => { reason = 'timeout'; child?.kill('SIGKILL') }, timeoutMs)
    try { child = spawn(command, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }) }
    catch (error) { finish({ available: false, code: null, error: error.message }); return }
    for (const stream of ['stdout', 'stderr']) child[stream].on('data', data => {
      size += data.length
      if (size > maxBytes) { reason = 'output-limit'; child.kill('SIGKILL'); return }
      if (stream === 'stdout') stdout += data.toString(); else stderr += data.toString()
    })
    child.on('error', error => finish({ available: false, code: null, error: error.message }))
    child.on('close', (code, signal) => finish({ available: code === 0 && !reason, code, signal, error: reason ?? (code === 0 ? null : clean(stderr).slice(0, 500) || `exit ${code}`) }))
  })
}

export async function findExecutables(name, { env = process.env, extraPaths = [], hostPlatform = platform(),
  absoluteOnly = false, limit = 16, signal } = {}) {
  const windows = hostPlatform === 'win32'
  const pathKey = windows ? Object.keys(env).find(key => key.toUpperCase() === 'PATH') : 'PATH'
  const paths = String(env[pathKey] ?? '').split(windows ? ';' : delimiter)
  const explicit = name.includes('/') || (windows && name.includes('\\'))
  const executable = windows && !/\.(?:exe|com)$/i.test(name) ? name + '.exe' : name
  let directories = [...paths, ...extraPaths].filter(Boolean)
  if (absoluteOnly) {
    if (windows) directories = directories.map(directory => directory.replace(/^"(.*)"$/, '$1'))
    directories = [...new Set(directories.filter(directory => isAbsolute(directory) && !/[\x00-\x1f\x7f]/.test(directory)))].slice(0, 256)
  }
  const choices = explicit ? [resolve(executable)] : directories.map(directory => join(directory, executable))
  const candidates = new Map()
  for (const path of choices) {
    signal?.throwIfAborted()
    try {
      if (!(await stat(path)).isFile()) continue
      await access(path, constants.X_OK)
      const canonical = await realpath(path)
      if (!candidates.has(canonical)) candidates.set(canonical, { path, realPath: canonical })
      if (candidates.size >= limit) break
    } catch { /* Try the next directory. */ }
  }
  signal?.throwIfAborted()
  return [...candidates.values()]
}

export async function findExecutable(name, options = {}) {
  const [candidate] = await findExecutables(name, { ...options, limit: 1 })
  return candidate?.realPath ?? null
}

// Use the same tool search order for discovery and the isolated source builder.
export function toolkitRoots(kind, env = process.env, os = platform()) {
  const keys = kind === 'cuda' ? ['CUDA_HOME', 'CUDA_PATH'] : ['ROCM_PATH', 'ROCM_HOME', 'HIP_PATH']
  const defaults = os === 'linux' ? [kind === 'cuda' ? '/usr/local/cuda' : '/opt/rocm'] : []
  return [...new Set([...keys.map(key => env[key]), ...defaults].filter(path => typeof path === 'string' && isAbsolute(path) && !/[\x00-\x1f\x7f]/.test(path)))]
}

export function findToolkitExecutable(name, env = process.env) {
  const roots = toolkitRoots(name === 'nvcc' ? 'cuda' : 'rocm', env)
  const extraPaths = roots.flatMap(root => name === 'amdgpu-arch' ? [join(root, 'llvm', 'bin'), join(root, 'bin')] : [join(root, 'bin')])
  return findExecutable(name, { env, extraPaths, absoluteOnly: true })
}

async function text(path, max = 1024 * 1024) {
  try { const data = await readFile(path); return data.length <= max ? clean(data.toString()) : '' } catch { return '' }
}

export function parseMeminfo(value) {
  const fields = Object.fromEntries(String(value).split('\n').flatMap(line => { const m = line.match(/^(\w+):\s*(\d+)\s+kB/); return m ? [[m[1], Number(m[2]) * 1024]] : [] }))
  return { physicalTotalBytes: fields.MemTotal ?? null, availableBytes: fields.MemAvailable ?? fields.MemFree ?? null }
}

// These pure helpers also travel with the inline, read-only SSH probe. Do not
// coerce null / N/A into index zero, or promote a display ordinal to a UUID.
export function gpuIdentity({ index, uuid, pciBusId }) {
  const id = {}
  if (Number.isInteger(index) && index >= 0 && index <= 65535) id.index = index
  if (typeof uuid === 'string' && uuid.length <= 68 && /^GPU-[0-9a-fA-F]+(?:-[0-9a-fA-F]+)*$/.test(uuid)) id.uuid = uuid
  if (typeof pciBusId === 'string' && /^(?:[\da-f]{4}|[\da-f]{8}):[\da-f]{2}:[01][\da-f]\.[0-7]$/i.test(pciBusId)) id.pciBusId = pciBusId
  return id
}

export function gpuSensors({ temperature, utilization, powerWatts, measurementStale }) {
  const valid = (value, max) => !measurementStale && Number.isFinite(value) && value >= 0 && value <= max ? value : null
  return { temperature: valid(temperature, 200), utilization: valid(utilization, 100), powerWatts: valid(powerWatts, 10000) }
}

export function unsupportedNvidiaQuery(error) {
  return error?.code === 2 || /not a valid field|invalid (?:field|argument)|(?:unknown|unsupported|unrecognized) (?:field|option|query)/i.test(
    [error?.stdout, error?.stderr, error?.message, error?.error].join(' '))
}

// Append fields to each existing grammar. Old drivers and fixtures can still
// return the shorter prefix, and a quoted comma in a GPU name is not a column.
export function parseNvidiaCsv(value, { compute = true, query } = {}) {
  const fields = (query ?? `name,driver_version,memory.total,memory.used,${compute ? 'compute_cap,' : ''}index,uuid,pci.bus_id,power.draw,temperature.gpu,utilization.gpu,memory.free`)
    .replace(/^--query-gpu=/, '').split(',')
  const number = value => /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : null
  const bytes = value => {
    const mib = number(value)
    return mib !== null && Number.isSafeInteger(mib * 1048576) ? mib * 1048576 : null
  }
  const gpus = []
  for (const line of String(value ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue
    const columns = []; let cell = '', quoted = false
    for (let i = 0; i < line.length; i++) {
      const c = line[i]
      if (c === '"') { if (quoted && line[i + 1] === '"') { cell += c; i++ } else quoted = !quoted }
      else if (c === ',' && !quoted) { columns.push(cell.trim()); cell = '' }
      else cell += c
    }
    columns.push(cell.trim())
    if (quoted) continue
    // Older nvidia-smi releases can leave commas in the product name unquoted.
    // The device query's trailing five numeric fields precede any new IDs.
    if (fields[0] === 'index' && columns.length > 7) {
      const width = columns.length >= fields.length ? fields.length : 7
      if (columns.length > width && !/^(?:\d|\[|N\/A|-)/i.test(columns[2])) {
        const count = columns.length - width + 1
        columns.splice(1, count, columns.slice(1, count + 1).join(', '))
      }
    }
    if (columns.length > fields.length) continue
    const row = Object.fromEntries(fields.map((key, i) => [key, columns[i]]))
    const name = row.name?.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 200)
    const driverVersion = row.driver_version?.slice(0, 128)
    const id = gpuIdentity({ index: number(row.index), uuid: row.uuid, pciBusId: row['pci.bus_id'] })
    if (!name || row['memory.total'] === undefined || (row['memory.used'] ?? row['memory.free']) === undefined ||
        fields[0] === 'index' && id.index === undefined && !id.uuid || fields[1] === 'driver_version' && !driverVersion) continue
    gpus.push({ vendor: 'nvidia', name, ...id, ...(driverVersion && { driverVersion }),
      ...(fields[1] === 'driver_version' && { computeCapability: compute && /^\d+\.\d+$/.test(row.compute_cap ?? '') ? row.compute_cap : null }),
      memoryTotalBytes: bytes(row['memory.total']), memoryUsedBytes: bytes(row['memory.used']), memoryAvailableBytes: bytes(row['memory.free']),
      ...gpuSensors({ temperature: number(row['temperature.gpu']), utilization: number(row['utilization.gpu']), powerWatts: number(row['power.draw']) }),
      memoryEvidence: 'nvidia-smi allocator view; may overlap host physical memory', evidence: 'nvidia-smi --query-gpu' })
    if (gpus.length === 64) break
  }
  return gpus
}

export const isNvidia = gpu => gpu.vendor === 'nvidia' || /\bnvidia\b/i.test(gpu.name) || Boolean(gpuIdentity(gpu).uuid)
export const staleGpu = gpu => ({ ...gpu, measurementStale: true, temperature: null, utilization: null,
  powerWatts: null, memoryAvailableBytes: null, memoryUsedBytes: null })

// Driver snapshots are complete enumerations, not positionally aligned deltas.
// Never copy identity from a same-name sibling (or a previous occupant of a slot).
export function mergeGpuReadings(inventory = [], readings = []) {
  if (!readings.length) return inventory
  const cards = inventory.filter(isNvidia)
  const merged = readings.map(live => {
    const id = gpuIdentity(live)
    const matches = cards.filter(card => {
      const prior = gpuIdentity(card)
      if (prior.uuid && id.uuid) return prior.uuid.toLowerCase() === id.uuid.toLowerCase()
      if (prior.pciBusId && id.pciBusId) return prior.pciBusId.toLowerCase() === id.pciBusId.toLowerCase()
      return !prior.uuid && !prior.pciBusId && card.name === live.name &&
        (prior.index == null ? readings.filter(item => item.name === live.name).length === 1 : prior.index === id.index)
    })
    if (matches.length !== 1) return live
    const [card] = matches
    return { ...card, ...live, sharesSystemMemory: live.sharesSystemMemory ?? card.sharesSystemMemory,
      measurementStale: live.measurementStale === true }
  })
  return [...inventory.filter(gpu => !isNvidia(gpu)), ...merged]
}

const gb10 = /\bGB10\b|\bDGX[\s-]+Spark\b/i
const appleSilicon = /\bApple\s+(?:M\d+\b|silicon\b)/i

/** A VRAM counter or a vendor name alone does not establish separate memory. */
export function gpuSharesSystemMemory(gpu) {
  if (typeof gpu?.sharesSystemMemory === 'boolean') return gpu.sharesSystemMemory
  if (typeof gpu?.integrated === 'boolean') return gpu.integrated
  const name = String(gpu?.name ?? '').replace(/\((?:R|TM)\)/gi, '')
  if (gpu?.vendor === 'intel' && /\b(?:UHD|HD|Iris(?:\s+Xe)?) Graphics\b/i.test(name) && !/\b(?:MAX|DG1)\b/i.test(name)) return true
  if (gpu?.vendor === 'nvidia' && /\b(?:GeForce|Quadro|RTX)\b/i.test(name)) return false
  if (gpu?.vendor === 'amd' && /\bRadeon\s+RX\s+\d{3,4}\b/i.test(name)) return false
  return null
}

export function classifyHardware(hardware = {}) {
  const system = hardware.system ?? {}, cpu = hardware.cpu ?? {}, gpus = Array.isArray(hardware.gpus) ? hardware.gpus : []
  const os = hardware.platform ?? hardware.os?.platform
  const architecture = hardware.architecture ?? cpu.architecture
  const evidence = [hardware.name, hardware.machineModel, system.productName, system.deviceTreeModel, system.deviceTreeCompatible, cpu.model, ...gpus.map(g => g.name)].filter(Boolean).join(' ')
  const arm = !architecture || /^(arm64|aarch64)$/i.test(architecture)
  const spark = arm && gb10.test(evidence)
  const apple = arm && os === 'darwin' && appleSilicon.test(evidence)
  const sharing = gpus.map(gpu => gpuSharesSystemMemory(gpu) ?? (spark && (gpu.vendor === 'nvidia' || gb10.test(gpu.name)) || apple && (gpu.vendor === 'apple' || appleSilicon.test(gpu.name)) ? true : null))
  if ((spark || apple) && sharing.every(value => value === true)) return spark
    ? { id: 'nvidia-gb10', name: 'NVIDIA GB10 / DGX Spark', memoryKind: 'unified', evidence: 'GB10 device/system identity' }
    : { id: 'apple-silicon', name: 'Apple silicon', memoryKind: 'unified', evidence: 'Apple silicon CPU/system identity' }
  const archName = architecture || 'unknown'
  if (gpus.length) {
    const vendors = [...new Set(gpus.map(gpu => gpu.vendor || 'unknown'))].sort()
    const memoryKind = sharing.every(value => value === true) ? 'unified' : sharing.every(value => value === false) && !spark && !apple ? 'discrete' : 'unknown'
    return { id: `${vendors.length > 1 ? 'mixed' : vendors[0]}-${archName}`, name: `${vendors.map(vendor => vendor.toUpperCase()).join(' + ')} GPU host`, memoryKind, evidence: memoryKind === 'unknown' ? 'GPU memory sharing is mixed or unconfirmed' : 'Enumerated GPU memory topology' }
  }
  return { id: `cpu-${archName}`, name: architecture ? `${architecture} CPU host` : 'CPU host', memoryKind: 'unknown', evidence: 'No GPU reported by available probes; absence is not definitive' }
}

/** Normalize local profiles, flattened status rows and remote snapshots without turning unknown into discrete. */
export function memoryKindFor(hardware = {}) {
  const kind = hardware.memoryKind ?? hardware.memory?.kind ?? hardware.family?.memoryKind
  if (kind === 'unified' || kind === 'discrete') return kind
  const overlap = hardware.unifiedMemory ?? hardware.memory?.gpuBytesOverlapPhysical
  if (typeof overlap === 'boolean') return overlap ? 'unified' : 'discrete'
  return classifyHardware(hardware).memoryKind
}

export function hardwareCompatibility(hardware) {
  const out = {}, gpus = hardware.gpus ?? [], os = hardware.os?.platform ?? hardware.platform
  const nvidia = gpus.find(g => g.vendor === 'nvidia' && g.computeCapability) ?? gpus.find(g => g.vendor === 'nvidia')
  const amd = gpus.some(g => g.vendor === 'amd') || hardware.rocm?.gpuTargets?.length > 0
  const x64 = (hardware.cpu?.architecture ?? hardware.architecture) === 'x64'
  const linux = !os || os === 'linux', sourceRunner = linux || os === 'darwin'
  const result = (status, reasons, extra = {}) => ({ status, reasons, runtimeVerified: false, ...extra })
  const unsupported = reason => result('unsupported', [reason])
  const externalBuild = 'The isolated build runner requires Linux or macOS. Check for a native package or import a compatible local runtime.'
  out.llamacpp = result(sourceRunner ? 'needs-build' : 'unknown', [sourceRunner ? 'A CPU build can be reviewed with the local toolchain. Acceleration depends on the selected runtime.' : externalBuild])
  const sm = nvidia?.computeCapability?.replace('.', '') ?? null
  out.ninfer = nvidia && linux ? result(hardware.cuda?.toolkitVersion ? 'unknown' : 'missing-dependencies', [hardware.cuda?.toolkitVersion ? 'Check the selected source for its supported SM targets and minimum CUDA version.' : 'CUDA toolkit (nvcc) was not found.', ...(sm === '121' ? ['SM 121a requires a checkout with explicit support.'] : [])], { recommendedArchitecture: sm === '121' ? '121a' : sm }) : unsupported('The managed Ninfer build requires Linux and a supported NVIDIA CUDA GPU.')
  out.basalt = linux && gpus.some(g => g.vendor === 'nvidia' && ['12.0', '12.1'].includes(g.computeCapability)) ? result('unknown', ['Verify the selected Linux package or source, CUDA versions and Python dependencies.']) : unsupported('Managed Basalt builds require Linux and an NVIDIA GPU with compute capability 12.0 or 12.1.')
  const simd = x64 && hardware.cpu?.features?.some(flag => /^avx2$/i.test(flag))
  out.radiance = linux && (amd || simd) ? result(simd || hardware.rocm?.compilerVersion && hardware.rocm?.gpuTargets?.length ? 'unknown' : 'missing-dependencies', ['Verify the Linux x86 AVX2 CPU backend or AMD/HIP toolchain and kernel plugin target.']) : unsupported('The Radiance build profile requires Linux with x86 AVX2 or a supported AMD/HIP device.')
  out.avalon = result('unknown', [sourceRunner ? 'Avalon requires compatible source flags, a matching toolchain and model-specific verification.' : externalBuild])
  const torch = 'Driver detection alone cannot verify PyTorch, kernel wheels or model compatibility. Supply matching local Python dependencies.'
  out.sglang = linux && (nvidia || amd) ? result('unknown', [torch]) : unsupported('The managed SGLang build profile requires Linux and a supported CUDA/ROCm device.')
  out.vllm = linux ? result('unknown', [torch, 'The CPU build also requires a supported CPU ISA and toolchain.']) : unsupported('The managed vLLM build profile requires Linux.')
  out.tensorfold = result('unknown', ['Import and verify a matching native TensorFold runtime for the selected model and accelerator.'])
  return out
}

// Win32_VideoController.AdapterRAM is a 32-bit number and can truncate modern VRAM.
// Keep display identity only. Neither a PCI ID nor a Windows driver version proves CUDA support.
export function displayAdapters(rows, os) {
  return (Array.isArray(rows) ? rows : [rows]).slice(0, 32).flatMap(row => {
    const mac = os === 'darwin'
    const name = clean(mac ? row?.sppci_model ?? row?._name : row?.Name).slice(0, 200)
    if (!name) return []
    const id = `${mac ? row.spdisplays_vendor ?? '' : row.AdapterCompatibility ?? ''} ${name}`
    const vendor = /\bapple\b/i.test(id) ? 'apple' : /nvidia|0x10de/i.test(id) ? 'nvidia'
      : /\bamd\b|radeon|advanced micro devices|0x1002/i.test(id) ? 'amd' : /intel|0x8086/i.test(id) ? 'intel' : 'unknown'
    if (mac) return [{ vendor, name, metalSupport: row.spdisplays_metal ?? row.spdisplays_metalFamily ?? null, evidence: 'system_profiler SPDisplaysDataType' }]
    return [{ vendor, name, displayDriverVersion: clean(row.DriverVersion).slice(0, 128) || null, evidence: 'Windows CIM Win32_VideoController' }]
  })
}

/** Actual host facts only. Allocation measurements never add GPU usage to host physical usage. */
export async function detectHardware({ root = process.cwd(), env = process.env, run = probeCommand } = {}) {
  const os = platform(), architecture = arch(), errors = [], evidence = [], cpuRows = cpus()
  const [memText, cpuText, vendor, productName, deviceTreeModel, deviceTreeCompatible, releaseText] = os === 'linux' ? await Promise.all([
    text('/proc/meminfo'), text('/proc/cpuinfo'), text('/sys/class/dmi/id/sys_vendor'), text('/sys/class/dmi/id/product_name'), text('/proc/device-tree/model'), text('/proc/device-tree/compatible'), text('/etc/os-release'),
  ]) : ['', '', '', '', '', '', '']
  const reportedModel = cpuRows[0]?.model
  const model = reportedModel && !/^(?:unknown|undefined)$/i.test(reportedModel) ? reportedModel : cpuText.match(/^(?:model name|Model|Hardware)\s*:\s*(.+)$/m)?.[1] || null
  const report = { sampledAt: new Date().toISOString(), os: { platform: os, release: release(), distribution: releaseText.match(/^PRETTY_NAME="?([^"\n]+)/m)?.[1] ?? null },
    cpu: { model, architecture, logicalCores: cpuRows.length || availableParallelism(), availableCores: availableParallelism(), features: cpuText.match(/^(?:flags|Features)\s*:\s*(.+)$/m)?.[1]?.split(/\s+/) ?? [] },
    system: { vendor: vendor || null, productName: productName || null, deviceTreeModel: deviceTreeModel || null, deviceTreeCompatible: deviceTreeCompatible || null },
    gpus: [], cuda: { toolkitVersion: null, driverApiVersion: null }, rocm: { compilerVersion: null, gpuTargets: [] }, metal: { available: null },
    memory: { kind: 'unknown', physicalTotalBytes: totalmem(), availableBytes: freemem(), usedBytes: totalmem() - freemem(), gpuBytesOverlapPhysical: null, accounting: 'Host physical memory is one observed pool; GPU allocator views are never added to it.' }, disk: null, evidence, errors }
  if (memText) {
    const memory = parseMeminfo(memText)
    report.memory.physicalTotalBytes = memory.physicalTotalBytes ?? report.memory.physicalTotalBytes
    report.memory.availableBytes = memory.availableBytes ?? report.memory.availableBytes
    evidence.push({ probe: '/proc/meminfo', status: 'available' })
  }
  report.memory.usedBytes = Math.max(0, report.memory.physicalTotalBytes - report.memory.availableBytes)
  const systemRoot = env.SystemRoot ?? env.SYSTEMROOT
  const system32 = os === 'win32' && systemRoot && isAbsolute(systemRoot) ? join(systemRoot, 'System32') : null
  const [smi, nvcc, hipcc, rocmArch] = await Promise.all([
    findExecutable('nvidia-smi', { env, absoluteOnly: true, extraPaths: system32 ? [system32] : [] }), findToolkitExecutable('nvcc', env),
    findToolkitExecutable('hipcc', env), findToolkitExecutable('amdgpu-arch', env),
  ])
  const tasks = [], displays = []
  if (os === 'linux') tasks.push((async () => {
    const lscpu = await findExecutable('lscpu', { env, absoluteOnly: true })
    if (lscpu) {
      const response = await run(lscpu, ['--json'], { env: { ...env, LC_ALL: 'C' } })
      try {
        const data = JSON.parse(response.stdout), rows = []
        const flatten = values => { for (const value of values ?? []) { rows.push(value); if (value.children) flatten(value.children) } }; flatten(data.lscpu)
        const models = [...new Set(rows.filter(row => /^Model name:/.test(row.field)).map(row => clean(row.data)).filter(Boolean))]
        if (models.length) { report.cpu.model = models.join(' / '); report.cpu.coreModels = models }
        report.cpu.vendor = rows.find(row => /^Vendor ID:/.test(row.field))?.data ?? null
        evidence.push({ probe: 'lscpu --json (LC_ALL=C)', available: response.available })
      } catch { errors.push({ probe: 'lscpu', error: response.error ?? 'unparseable JSON' }) }
    }
    report.cpu.implementers = [...new Set(cpuText.match(/^CPU implementer\s*:\s*\S+/gm) ?? [])].map(value => value.split(':')[1].trim())
    report.cpu.parts = [...new Set(cpuText.match(/^CPU part\s*:\s*\S+/gm) ?? [])].map(value => value.split(':')[1].trim())
    for (const root of toolkitRoots('rocm', env)) {
      const version = await text(join(root, '.info', 'version'), 1024)
      if (version) { report.rocm.runtimeVersion = version; break }
    }
  })())
  if (smi) tasks.push((async () => {
    const legacy = '--query-gpu=name,driver_version,memory.total,memory.used'
    const details = ',index,uuid,pci.bus_id,power.draw,temperature.gpu,utilization.gpu,memory.free'
    const read = query => run(smi, [query, '--format=csv,noheader,nounits'], { env })
    let query = legacy + ',compute_cap' + details
    let [response, summary] = await Promise.all([read(query), run(smi, [], { env })])
    if (!response.available && unsupportedNvidiaQuery(response)) {
      query = /compute_cap/i.test([response.stdout, response.stderr, response.error].join(' ')) ? legacy + details : legacy + ',compute_cap'
      response = await read(query)
    }
    if (!response.available && !['timeout', 'output-limit'].includes(response.error)) {
      query = legacy
      response = await read(query)
    }
    evidence.push({ probe: 'nvidia-smi', available: response.available, error: response.error })
    if (response.available) report.gpus.push(...parseNvidiaCsv(response.stdout, { query })); else errors.push({ probe: 'nvidia-smi', error: response.error })
    if (summary.available) report.cuda.driverApiVersion = summary.stdout.match(/CUDA Version:\s*([\d.]+)/)?.[1] ?? null
  })())
  if (nvcc) tasks.push((async () => { const r = await run(nvcc, ['--version'], { env }); if (r.available) { report.cuda.toolkitVersion = r.stdout.match(/release\s+([\d.]+)/)?.[1] ?? null; report.cuda.compilerPath = nvcc } evidence.push({ probe: 'nvcc --version', available: r.available, error: r.error }) })())
  if (hipcc) tasks.push((async () => { const r = await run(hipcc, ['--version'], { env }); if (r.available) { report.rocm.compilerVersion = clean(r.stdout).slice(0, 400) || null; report.rocm.compilerPath = hipcc } evidence.push({ probe: 'hipcc --version', available: r.available, error: r.error }) })())
  if (rocmArch) tasks.push((async () => { const r = await run(rocmArch, [], { env }); if (r.available) report.rocm.gpuTargets = [...new Set(r.stdout.match(/\bgfx[0-9a-f]+\b/g) ?? [])].filter(v => v !== 'gfx000'); evidence.push({ probe: 'amdgpu-arch', available: r.available, error: r.error }) })())
  if (os === 'linux') tasks.push((async () => {
    let cards = []; try { cards = (await readdir('/sys/class/drm')).filter(n => /^card\d+$/.test(n)).slice(0, 16) } catch {}
    for (const card of cards) {
      const base = `/sys/class/drm/${card}/device`, vendorId = await text(`${base}/vendor`)
      const vendor = ({ '0x1002': 'amd', '0x8086': 'intel', '0x10de': 'nvidia' })[vendorId]
      if (!vendor) continue
      const [deviceId, product, total, used, driver] = await Promise.all([text(`${base}/device`), text(`${base}/product_name`), text(`${base}/mem_info_vram_total`), text(`${base}/mem_info_vram_used`), realpath(`${base}/driver`).catch(() => null)])
      displays.push({ vendor, name: product || `${vendor.toUpperCase()} PCI ${deviceId || 'unknown'} (${card})`, deviceId: deviceId || null, driverVersion: null, driverPath: driver, memoryTotalBytes: nullableNumber(total), memoryUsedBytes: nullableNumber(used), evidence: 'Linux DRM sysfs; PCI id is reported when product name is unavailable' })
    }
  })())
  if (system32) tasks.push((async () => {
    const script = '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_VideoController -ErrorAction Stop | Select-Object -First 32 Name,AdapterCompatibility,DriverVersion | ConvertTo-Json -Compress'
    const response = await run(join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], { env, timeoutMs: 6000 })
    try {
      if (!response.available) throw new Error(response.error || 'unavailable')
      displays.push(...displayAdapters(JSON.parse(response.stdout.trim() || '[]'), os))
    } catch (error) { errors.push({ probe: 'Win32_VideoController', error: error.message }) }
  })())
  if (os === 'darwin') tasks.push((async () => {
    const [version, r] = await Promise.all([
      run('/usr/bin/sw_vers', ['-productVersion'], { env }),
      run('/usr/sbin/system_profiler', ['-json', 'SPHardwareDataType', 'SPDisplaysDataType'], { env, timeoutMs: 6000 }),
    ])
    const versionString = clean(version.stdout)
    report.os.productVersion = version.available && /^\d+(?:\.\d+){1,2}$/.test(versionString) ? versionString : null
    try {
      const data = JSON.parse(r.stdout), host = data.SPHardwareDataType?.[0]
      if (host?.chip_type) report.cpu.model = host.chip_type
      if (host?.machine_name) report.system.productName = host.machine_name
      displays.push(...displayAdapters(data.SPDisplaysDataType ?? [], os))
      const support = displays.map(gpu => gpu.metalSupport).filter(Boolean)
      const unavailable = /unsupported|not[\s_-]*supported/i
      if (support.some(value => !unavailable.test(value) && /supported|metal[\s_]*\d+|metalfeature/i.test(value))) report.metal.available = true
      else if (support.length && support.every(value => unavailable.test(value))) report.metal.available = false
    } catch { errors.push({ probe: 'system_profiler', error: r.error ?? 'unparseable JSON' }) }
  })())
  await Promise.all(tasks)
  // Prefer driver data, but keep the OS inventory if the CLI exists and its query failed.
  const hasNvidia = report.gpus.some(gpu => gpu.vendor === 'nvidia')
  report.gpus.push(...displays.filter(gpu => !hasNvidia || gpu.vendor !== 'nvidia'))
  report.family = classifyHardware({ platform: os, architecture, ...report })
  report.memory.kind = report.family.memoryKind
  report.memory.gpuBytesOverlapPhysical = report.memory.kind === 'unified' ? true : report.memory.kind === 'discrete' ? false : null
  for (const gpu of report.gpus) {
    gpu.sharesSystemMemory = gpuSharesSystemMemory(gpu) ?? report.memory.gpuBytesOverlapPhysical
    gpu.memoryAvailableBytes ??= gpu.memoryTotalBytes != null && gpu.memoryUsedBytes != null ? Math.max(0, gpu.memoryTotalBytes - gpu.memoryUsedBytes) : null
  }
  try { const disk = await statfs(resolve(root)); report.disk = { path: resolve(root), availableBytes: Number(disk.bavail) * Number(disk.bsize), totalBytes: Number(disk.blocks) * Number(disk.bsize) } } catch (error) { errors.push({ probe: 'statfs', error: error.message }) }
  if (os === 'linux') {
    const cgroupLimit = await text('/sys/fs/cgroup/memory.max'), cgroupCurrent = await text('/sys/fs/cgroup/memory.current')
    if (/^\d+$/.test(cgroupLimit)) report.memory.processLimitBytes = Number(cgroupLimit)
    if (/^\d+$/.test(cgroupCurrent)) report.memory.processCurrentBytes = Number(cgroupCurrent)
  }
  report.buildBudget = { recommendedJobs: Math.max(1, Math.min(2, report.cpu.availableCores)), maxJobs: Math.max(1, Math.min(8, report.cpu.availableCores)), reserveMemoryBytes: Math.max(2 * GiB, Math.floor(report.memory.physicalTotalBytes * 0.05)), independentWorkloads: 'No GPU kernels, GPU reservations or process lifecycle changes are performed by discovery.' }
  report.compatibility = hardwareCompatibility(report)
  return report
}
