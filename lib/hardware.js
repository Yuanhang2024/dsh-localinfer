import { readFile, readdir, realpath, stat, statfs, access } from 'node:fs/promises'
import { constants } from 'node:fs'
import { arch, cpus, freemem, totalmem, platform, release, availableParallelism } from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'

const MiB = 1024 ** 2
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

async function text(path, max = 1024 * 1024) {
  try { const data = await readFile(path); return data.length <= max ? clean(data.toString()) : '' } catch { return '' }
}

export function parseMeminfo(value) {
  const fields = Object.fromEntries(String(value).split('\n').flatMap(line => { const m = line.match(/^(\w+):\s*(\d+)\s+kB/); return m ? [[m[1], Number(m[2]) * 1024]] : [] }))
  return { physicalTotalBytes: fields.MemTotal ?? null, availableBytes: fields.MemAvailable ?? fields.MemFree ?? null }
}

function csv(line) {
  const out = []; let value = '', quoted = false
  for (let i = 0; i < line.length; i++) { const c = line[i]; if (c === '"') { if (quoted && line[i + 1] === '"') { value += c; i++ } else quoted = !quoted } else if (c === ',' && !quoted) { out.push(value.trim()); value = '' } else value += c }
  out.push(value.trim()); return out
}

export function parseNvidiaCsv(value, { compute = true } = {}) {
  return clean(value).split('\n').filter(Boolean).map(line => {
    const [name, driverVersion, total, used, computeCapability] = csv(line)
    return { vendor: 'nvidia', name, driverVersion: driverVersion || null,
      computeCapability: compute && /^\d+\.\d+$/.test(computeCapability ?? '') ? computeCapability : null,
      memoryTotalBytes: nullableNumber(total) === null ? null : nullableNumber(total) * MiB,
      memoryUsedBytes: nullableNumber(used) === null ? null : nullableNumber(used) * MiB,
      memoryEvidence: 'nvidia-smi allocator view; may overlap host physical memory', evidence: 'nvidia-smi --query-gpu' }
  }).filter(gpu => gpu.name)
}

export function classifyHardware({ platform: os, architecture, system = {}, cpu = {}, gpus = [] }) {
  const evidence = [system.productName, system.vendor, system.deviceTreeModel, system.deviceTreeCompatible, cpu.model, ...gpus.map(g => g.name)].filter(Boolean).join(' ')
  if (/\bGB10\b|DGX\s*Spark|GB10[\s_-]*superchip/i.test(evidence)) return { id: 'nvidia-gb10', name: 'NVIDIA GB10 / DGX Spark', memoryKind: 'unified', evidence: 'GB10 device/system identity' }
  if (os === 'darwin' && architecture === 'arm64' && /Apple\s+M\d|Apple silicon/i.test(evidence)) return { id: 'apple-silicon', name: 'Apple silicon', memoryKind: 'unified', evidence: 'Apple silicon CPU/system identity' }
  if (gpus.length) return { id: `${gpus[0].vendor}-${architecture}`, name: `${gpus[0].vendor.toUpperCase()} GPU host`, memoryKind: gpus.every(g => g.integrated === false) ? 'discrete' : 'unknown', evidence: 'enumerated GPU; integration not assumed' }
  return { id: `cpu-${architecture}`, name: `${architecture} CPU host`, memoryKind: 'unknown', evidence: 'No GPU reported by available probes; absence is not definitive' }
}

export function hardwareCompatibility(hardware) {
  const out = {}, nvidia = hardware.gpus.some(g => g.vendor === 'nvidia'), amd = hardware.gpus.some(g => g.vendor === 'amd')
  const result = (status, reasons, extra = {}) => ({ status, reasons, runtimeVerified: false, ...extra })
  out.llamacpp = result('needs-build', ['CPU source build supported; select a locally installed compiler and optional accelerator.'])
  out.ninfer = nvidia ? result(hardware.cuda?.toolkitVersion ? 'unknown' : 'missing-dependencies', [hardware.cuda?.toolkitVersion ? 'CUDA detected; supported SM targets and minimum CUDA version must be checked in the selected source. GB10 requires the existing custom 121a port.' : 'CUDA toolkit (nvcc) was not found.'], { recommendedArchitecture: hardware.gpus.find(g => g.vendor === 'nvidia')?.computeCapability?.replace('.', '') ?? null }) : result('unsupported', ['Official Ninfer requires a supported NVIDIA CUDA GPU.'])
  out.radiance = amd ? result(hardware.rocm?.compilerVersion ? 'unknown' : 'missing-dependencies', ['Radiance is an AMD/HIP engine; selected source and kernel-plugin GPU target still require verification.']) : hardware.cpu?.architecture === 'x64' ? result('unknown', ['Radiance has an x86 AVX2/AVX512 host backend; build CPU ISA requirements must be checked. NVIDIA/Metal GPU kernels are not supported.']) : result('unsupported', ['Radiance GPU kernels target AMD/HIP; bundled host SIMD kernels target x86. NVIDIA/Metal and ARM host inference support are not verified.'])
  out.avalon = result('unknown', ['Avalon is a specialized llama.cpp fork for Qwen3.8-Flash-Next. A CMake build is possible only when selected-source flags and toolchain prerequisites are present; inherited backends do not prove model performance or GB10 support.'])
  for (const id of ['sglang', 'vllm']) out[id] = result(nvidia || amd ? 'unknown' : 'unsupported', [nvidia || amd ? 'Driver/toolkit presence does not establish PyTorch, kernel-wheel, model or architecture compatibility. Supply an isolated local Python dependency set.' : 'This source-build profile requires a supported CUDA/ROCm device and matching local Python dependencies.'])
  return out
}

/** Actual host facts only. Allocation measurements never add GPU usage to host physical usage. */
export async function detectHardware({ root = process.cwd(), env = process.env, run = probeCommand } = {}) {
  const os = platform(), architecture = arch(), errors = [], evidence = [], cpuRows = cpus()
  const [memText, cpuText, vendor, productName, deviceTreeModel, deviceTreeCompatible, releaseText] = await Promise.all([
    text('/proc/meminfo'), text('/proc/cpuinfo'), text('/sys/class/dmi/id/sys_vendor'), text('/sys/class/dmi/id/product_name'), text('/proc/device-tree/model'), text('/proc/device-tree/compatible'), text('/etc/os-release'),
  ])
  const reportedModel = cpuRows[0]?.model
  const model = reportedModel && !/^(?:unknown|undefined)$/i.test(reportedModel) ? reportedModel : cpuText.match(/^(?:model name|Model|Hardware)\s*:\s*(.+)$/m)?.[1] || null
  const report = { sampledAt: new Date().toISOString(), os: { platform: os, release: release(), distribution: releaseText.match(/^PRETTY_NAME="?([^"\n]+)/m)?.[1] ?? null },
    cpu: { model, architecture, logicalCores: cpuRows.length || availableParallelism(), availableCores: availableParallelism(), features: cpuText.match(/^(?:flags|Features)\s*:\s*(.+)$/m)?.[1]?.split(/\s+/) ?? [] },
    system: { vendor: vendor || null, productName: productName || null, deviceTreeModel: deviceTreeModel || null, deviceTreeCompatible: deviceTreeCompatible || null },
    gpus: [], cuda: { toolkitVersion: null, driverApiVersion: null }, rocm: { compilerVersion: null, gpuTargets: [] }, metal: { available: null },
    memory: { kind: 'unknown', physicalTotalBytes: totalmem(), availableBytes: freemem(), usedBytes: totalmem() - freemem(), gpuBytesOverlapPhysical: null, accounting: 'Host physical memory is one observed pool; GPU allocator views are never added to it.' }, disk: null, evidence, errors }
  if (memText) { Object.assign(report.memory, parseMeminfo(memText)); report.memory.usedBytes = report.memory.physicalTotalBytes - report.memory.availableBytes; evidence.push({ probe: '/proc/meminfo', status: 'available' }) }
  const [smi, nvcc, hipcc, rocmArch] = await Promise.all([
    findExecutable('nvidia-smi', { env }), findExecutable('nvcc', { env, extraPaths: ['/usr/local/cuda/bin'] }),
    findExecutable('hipcc', { env, extraPaths: ['/opt/rocm/bin'] }), findExecutable('amdgpu-arch', { env, extraPaths: ['/opt/rocm/llvm/bin', '/opt/rocm/bin'] }),
  ])
  const tasks = []
  if (os === 'linux') tasks.push((async () => {
    const lscpu = await findExecutable('lscpu', { env })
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
    report.rocm.runtimeVersion = await text('/opt/rocm/.info/version') || null
  })())
  if (smi) tasks.push((async () => {
    let response = await run(smi, ['--query-gpu=name,driver_version,memory.total,memory.used,compute_cap', '--format=csv,noheader,nounits'], { env })
    let compute = true
    if (!response.available) { compute = false; response = await run(smi, ['--query-gpu=name,driver_version,memory.total,memory.used', '--format=csv,noheader,nounits'], { env }) }
    evidence.push({ probe: 'nvidia-smi', available: response.available, error: response.error })
    if (response.available) report.gpus.push(...parseNvidiaCsv(response.stdout, { compute })); else errors.push({ probe: 'nvidia-smi', error: response.error })
    const summary = await run(smi, [], { env }); report.cuda.driverApiVersion = summary.stdout.match(/CUDA Version:\s*([\d.]+)/)?.[1] ?? null
  })())
  if (nvcc) tasks.push((async () => { const r = await run(nvcc, ['--version'], { env }); report.cuda.toolkitVersion = r.stdout.match(/release\s+([\d.]+)/)?.[1] ?? null; report.cuda.compilerPath = nvcc; evidence.push({ probe: 'nvcc --version', available: r.available, error: r.error }) })())
  if (hipcc) tasks.push((async () => { const r = await run(hipcc, ['--version'], { env }); report.rocm.compilerVersion = clean(r.stdout).slice(0, 400) || null; report.rocm.compilerPath = hipcc; evidence.push({ probe: 'hipcc --version', available: r.available, error: r.error }) })())
  if (rocmArch) tasks.push((async () => { const r = await run(rocmArch, [], { env }); report.rocm.gpuTargets = [...new Set(r.stdout.match(/gfx[0-9a-f]+/g) ?? [])].filter(v => v !== 'gfx000'); evidence.push({ probe: 'amdgpu-arch', available: r.available, error: r.error }) })())
  if (os === 'linux') tasks.push((async () => {
    let cards = []; try { cards = (await readdir('/sys/class/drm')).filter(n => /^card\d+$/.test(n)).slice(0, 16) } catch {}
    for (const card of cards) {
      const base = `/sys/class/drm/${card}/device`, vendorId = await text(`${base}/vendor`)
      const vendor = ({ '0x1002': 'amd', '0x8086': 'intel', '0x10de': 'nvidia' })[vendorId]
      if (!vendor || vendor === 'nvidia' && smi) continue
      const [deviceId, product, total, used, driver] = await Promise.all([text(`${base}/device`), text(`${base}/product_name`), text(`${base}/mem_info_vram_total`), text(`${base}/mem_info_vram_used`), realpath(`${base}/driver`).catch(() => null)])
      report.gpus.push({ vendor, name: product || `${vendor.toUpperCase()} PCI ${deviceId || 'unknown'} (${card})`, deviceId: deviceId || null, driverVersion: null, driverPath: driver, memoryTotalBytes: nullableNumber(total), memoryUsedBytes: nullableNumber(used), evidence: 'Linux DRM sysfs; PCI id is reported when product name is unavailable' })
    }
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
      for (const gpu of (data.SPDisplaysDataType ?? [])) report.gpus.push({ vendor: /apple/i.test(gpu.sppci_model ?? gpu._name ?? '') ? 'apple' : 'unknown', name: gpu.sppci_model ?? gpu._name, metalSupport: gpu.spdisplays_metal ?? null, evidence: 'system_profiler SPDisplaysDataType' })
      report.metal.available = report.gpus.some(g => g.metalSupport && !/unsupported/i.test(g.metalSupport))
    } catch { errors.push({ probe: 'system_profiler', error: r.error ?? 'unparseable JSON' }) }
  })())
  await Promise.all(tasks)
  report.family = classifyHardware({ platform: os, architecture, ...report })
  report.memory.kind = report.family.memoryKind
  report.memory.gpuBytesOverlapPhysical = report.memory.kind === 'unified' ? true : report.memory.kind === 'discrete' ? false : null
  try { const disk = await statfs(resolve(root)); report.disk = { path: resolve(root), availableBytes: Number(disk.bavail) * Number(disk.bsize), totalBytes: Number(disk.blocks) * Number(disk.bsize) } } catch (error) { errors.push({ probe: 'statfs', error: error.message }) }
  const cgroupLimit = await text('/sys/fs/cgroup/memory.max'), cgroupCurrent = await text('/sys/fs/cgroup/memory.current')
  if (/^\d+$/.test(cgroupLimit)) report.memory.processLimitBytes = Number(cgroupLimit)
  if (/^\d+$/.test(cgroupCurrent)) report.memory.processCurrentBytes = Number(cgroupCurrent)
  report.buildBudget = { recommendedJobs: Math.max(1, Math.min(2, report.cpu.availableCores)), maxJobs: Math.max(1, Math.min(8, report.cpu.availableCores)), reserveMemoryBytes: Math.max(2 * GiB, Math.floor(report.memory.physicalTotalBytes * 0.05)), independentWorkloads: 'No GPU kernels, GPU reservations or process lifecycle changes are performed by discovery.' }
  report.compatibility = hardwareCompatibility(report)
  return report
}
