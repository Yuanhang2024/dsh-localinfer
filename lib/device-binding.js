import { backendFor, isLlamaBackend } from './backends.js'

// Never resolve an ordinal, bus address, shortened UUID or display name into a
// persistent identity. CUDA re-enumerates the selected devices in this order.
const GPU_UUID = /^GPU-[\da-fA-F]{8}-[\da-fA-F]{4}-[\da-fA-F]{4}-[\da-fA-F]{4}-[\da-fA-F]{12}$/
export const isGpuUuid = value => typeof value === 'string' && GPU_UUID.test(value)
const visibility = /^(?:CUDA|GGML_CUDA|NVIDIA|HIP|ROCR|GGML_VK)_VISIBLE_DEVICES$/i
const deviceEnv = /^(?:VLLM_TARGET_DEVICE|SGLANG_DEVICE|TENSORFOLD_BACKEND)$/i
const aliases = new Map(Object.entries({
  '-ngl':'n-gpu-layers', '-dev':'device', '-devd':'spec-draft-device', '-ts':'tensor-split', '-mg':'main-gpu',
  '-tp':'tensor-parallel-size', '-pp':'pipeline-parallel-size', '-dp':'data-parallel-size',
  '-ot':'override-tensor', '-otd':'spec-draft-override-tensor',
}))

function fail(message, code = 'INVALID_DEVICE_BINDING', status = 400) {
  throw Object.assign(new Error(message), {code, status})
}
function conflict(field) {
  fail(`${field} 与 CUDA 设备绑定冲突；设备参数须使用绑定后的逻辑编号（从 0 开始）`, 'DEVICE_BINDING_CONFLICT')
}

// Inspect model fields and both sources of raw argv. Never rewrite manual
// tuning into a different split or silently drop a runtime's fixed arguments.
function checkSelectors(model, runtime, backend, count) {
  const llama = isLlamaBackend(backend)
  const index = value => /^(?:0|[1-9]\d*)$/.test(value) && Number(value) < count
  const cudaName = value => /^CUDA\d+$/.test(value) && index(value.slice(4))
  const workers = model.rpcNodeIds?.length || (typeof model.options?.rpc === 'string' && model.options.rpc ? model.options.rpc.split(',').length : 0)
  const layout = new Map()
  let explicitDevice = false
  function check(key, raw) {
    const value = String(raw), field = '--' + key
    const set = (name, n) => {
      if (layout.has(name)) conflict(field)
      layout.set(name, n)
    }
    switch (key) {
      case 'device': case 'devices': {
        const list = value.split(',')
        if (llama) {
          if (!list.every(cudaName) || new Set(list).size !== list.length) conflict(field)
          explicitDevice = key === 'device'
        } else if (key === 'devices') {
          if (!list.every(index) || new Set(list).size !== list.length) conflict(field)
        } else if (!index(value) && !(['sglang','vllm'].includes(backend) && (value === 'cuda' || /^cuda:\d+$/.test(value) && index(value.slice(5))))) conflict(field)
        set('devices', list.length)
        break
      }
      case 'device-draft': case 'spec-draft-device': case 'mmproj-device': {
        const list = value.split(',')
        if (!list.every(cudaName) || new Set(list).size !== list.length) conflict(field)
        break
      }
      case 'gpu': case 'gpu-id': case 'device-id': case 'main-gpu': case 'base-gpu-id':
        // Basalt's launcher can replace the mask via nvidia-smi, outside the
        // child's logical CUDA namespace. Only one authority may set it.
        if (backend === 'basalt' && key === 'gpu' || !index(value)) conflict(field)
        if (key === 'base-gpu-id') set('base', Number(value))
        if (key === 'main-gpu') set('main', Number(value))
        break
      case 'gpu-id-step': case 'tensor-parallel-size': case 'tp': case 'tp-size':
      case 'pipeline-parallel-size': case 'pp': case 'pp-size':
      case 'data-parallel-size': case 'dp': case 'dp-size':
        if (!/^[1-9]\d*$/.test(value) || Number(value) > count) conflict(field)
        set(key === 'gpu-id-step' ? 'step' : key[0], Number(value))
        break
      case 'tensor-split': {
        const parts = value.split(/[,/]/)
        if (parts.length > count + workers || !parts.some(n => Number(n) > 0) ||
            parts.some(n => !/^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(n) || !Number.isFinite(Number(n)))) conflict(field)
        break
      }
      case 'gpu-layers': case 'n-gpu-layers':
        if (llama && (!Number.isInteger(Number(value)) || Number(value) === 0 || Number(value) < -1)) conflict(field)
        break
      case 'backend':
        if (!['cuda','auto'].includes(value)) conflict(field)
        break
      case 'override-tensor': case 'spec-draft-override-tensor': case 'override-tensor-draft':
        for (const entry of value.split(',')) {
          const target = entry.slice(entry.lastIndexOf('=') + 1)
          if (target !== 'CPU' && !cudaName(target)) conflict(field)
        }
        break
      case 'cuda-visible-devices': case 'visible-devices': case 'gpu-ids': case 'device-ids':
        conflict(field)
    }
  }
  for (const [key, value] of Object.entries(model.options ?? {})) {
    if (value != null && value !== false && value !== '') check(key.replaceAll('_','-'), value)
  }
  for (const args of [model.extraArgs, runtime?.extraArgs]) {
    if (!Array.isArray(args)) continue
    for (let i = 0; i < args.length; i++) {
      if (typeof args[i] !== 'string' || !args[i].startsWith('-')) continue
      const [flag, ...rest] = args[i].split('=')
      const key = aliases.get(flag) ?? (flag.startsWith('--') ? flag.slice(2).replaceAll('_','-') : '')
      check(key, rest.length ? rest.join('=') : args[i+1])
    }
  }
  const ranks = (layout.get('t') ?? 1) * (layout.get('p') ?? 1) * (layout.get('d') ?? 1)
  if ((layout.get('base') ?? 0) + (ranks - 1) * (layout.get('step') ?? 1) >= count) conflict('并行进程数量')
  if (llama && layout.get('main') >= layout.get('devices')) conflict('--main-gpu')
  return explicitDevice
}

/** Configuration validation is independent of whether the cards are online. */
export function validateDeviceBinding(model, runtime) {
  const binding = model.deviceBinding
  if (binding == null) return
  if (typeof binding !== 'object' || Array.isArray(binding) || Object.keys(binding).length !== 2 ||
      !Object.hasOwn(binding,'type') || binding.type !== 'cuda' || !Object.hasOwn(binding,'uuids') ||
      !Array.isArray(binding.uuids) || !binding.uuids.length || binding.uuids.length > 256 ||
      !Array.from(binding.uuids).every(isGpuUuid) || new Set(binding.uuids.map(id => id.toLowerCase())).size !== binding.uuids.length) {
    fail('deviceBinding 需要 type: cuda 和 1–256 个有序、不重复的完整 NVIDIA GPU UUID')
  }
  const backend = backendFor(model.engineType ?? model.backendId ?? 'ninfer')
  if ((model.connectMode ?? 'managed') !== 'managed' || (model.nodeId ?? 'local') !== 'local' || model.deploymentId ||
      model.remoteBinding || !backend.supportedHardware.includes('cuda') || model.launchProfile === 'cpu') {
    fail('CUDA 设备绑定仅适用于本机托管的 CUDA 引擎（含本机 llama.cpp RPC 协调器），不能使用 CPU 配置')
  }
  for (const env of [model.env, runtime?.env]) {
    for (const key of Object.keys(env ?? {})) {
      if (visibility.test(key) || deviceEnv.test(key) && env[key] !== 'cuda') conflict(key)
    }
  }
  if (runtime?.status === 'ready' && isLlamaBackend(backend.id) && runtime.capabilities?.cuda !== true &&
      ![true, 'cli', 'library'].includes(runtime.capabilities?.acceleratorEvidence?.cuda)) {
    fail('所选运行时未报告 CUDA 支持，请验证 CUDA 版本的运行时', 'CUDA_RUNTIME_UNSUPPORTED', 409)
  }
  checkSelectors(model, runtime, backend.id, binding.uuids.length)
}

/** Only a fresh, unambiguous NVIDIA identity authorizes a launch. */
export function assertBoundGpus(binding, hardware) {
  const cards = Array.isArray(hardware?.gpus) ? hardware.gpus : []
  const time = hardware?.sampledAt ?? hardware?.observedAt
  const age = time == null ? 0 : Date.now() - Date.parse(time)
  for (const uuid of binding.uuids) {
    const matches = cards.filter(gpu => isGpuUuid(gpu?.uuid) && gpu.uuid.toLowerCase() === uuid.toLowerCase())
    if (!Number.isFinite(age) || age < -15_000 || age > 60_000 || hardware?.identityCached || hardware?.measurementStale ||
        matches.length !== 1 || matches[0].vendor !== 'nvidia' || matches[0].measurementStale || matches[0].identityCached) {
      fail('无法确认所绑定的 NVIDIA GPU，请重新探测或修改设备绑定；不会自动改用其他设备', 'DEVICE_BINDING_UNAVAILABLE', 409)
    }
  }
}

export function applyDeviceBinding(env, binding) {
  if (!binding) return
  // The caller already checked explicit model/runtime overrides. An inherited
  // device allowlist must never be widened, including on Windows (case blind).
  for (const key of Object.keys(env)) {
    if (deviceEnv.test(key) && env[key] !== 'cuda') conflict(key)
    if (!visibility.test(key)) continue
    const name = key.toUpperCase()
    if (name === 'NVIDIA_VISIBLE_DEVICES' && env[key] === 'all') continue
    const allowed = env[key].split(',')
    if (!allowed.every(isGpuUuid) || !binding.uuids.every(id => allowed.some(item => item.toLowerCase() === id.toLowerCase()))) conflict(key)
    if (name === 'CUDA_VISIBLE_DEVICES') delete env[key]
  }
  env.CUDA_VISIBLE_DEVICES = binding.uuids.join(',')
}

// Parse only the engine's inventory, never initialization logs, help examples
// or a nearby plugin library. A mask constrains visibility, not layer offload.
function llamaCudaInventory({stdout = '', stderr = ''}, count) {
  let ordinal = 0, mixed = false, found = false
  for (const output of [stdout, stderr]) {
    let listing = false
    for (const raw of output.split(/\r?\n/)) {
      const line = raw.trim()
      if (!line) continue
      if (line === 'Available devices:') {
        if (found) return null
        found = listing = true
        continue
      }
      const match = /^([\w.-]+):\s+\S.* \((\d+) MiB, (\d+) MiB free\)$/.exec(line)
      if (!listing && !match) continue // unrelated startup diagnostics
      if (!listing || !match) return null
      const [, name, total, free] = match
      if (!/^cuda/i.test(name)) { mixed = true; continue }
      if (name !== `CUDA${ordinal}` || !Number.isSafeInteger(+total) || +total <= 0 || +free > +total) return null
      ordinal++
    }
  }
  return ordinal === count ? {mixed} : null
}

/** Launch only: inspect the resolved executable in the actual child environment.
 * Do not pass model, authentication, tuning or RPC arguments to this probe. */
export async function verifyLlamaDevices(model, runtime, {file, cwd, env}, run, signal) {
  const {uuids} = model.deviceBinding
  if (env.CUDA_VISIBLE_DEVICES !== uuids.join(',')) conflict('CUDA_VISIBLE_DEVICES')
  if (!runtime.flags?.includes('list-devices')) {
    fail('所选运行时不支持 --list-devices，无法验证绑定的 CUDA 设备', 'CUDA_RUNTIME_UNSUPPORTED', 409)
  }
  signal?.throwIfAborted()
  let inventory
  try {
    const result = await run(file, ['--list-devices'], {
      cwd, env, signal, shell:false, windowsHide:true, timeout:5000, killSignal:'SIGKILL', maxBuffer:128 * 1024,
    })
    inventory = llamaCudaInventory(result, uuids.length)
  } catch { /* execFile errors may contain private paths, arguments and output. */ }
  signal?.throwIfAborted()
  if (!inventory) {
    fail('运行时未能在绑定范围内列出全部 CUDA 设备，已取消启动', 'DEVICE_BINDING_UNAVAILABLE', 409)
  }
  // Do not synthesize --device: it would change script/preset semantics and
  // could exclude separately configured RPC workers from the device list.
  if (inventory.mixed && (!runtime.flags.includes('device') || !checkSelectors(model, runtime, model.engineType, uuids.length))) {
    fail('运行时还列出了其他后端设备，请明确设置 --device 指定 CUDA 逻辑设备，或使用仅列出 CUDA 设备的运行时', 'DEVICE_BINDING_CONFLICT', 409)
  }
}
