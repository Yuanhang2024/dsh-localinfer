import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { ENGRAM_CPU_OVERRIDE, backendFor, isLlamaBackend } from './backends.js'
import { tokenizeLaunchScript } from './launch-script.js'

const HISTORY_LIMIT = 128 * 1024
const WORD_LIMIT = 1024
const PATH_LIMIT = 4096
const CONTROL = /[\x00-\x1f\x7f]/
const FLAG = /^(?:--[a-zA-Z][a-zA-Z0-9_-]*|-[a-zA-Z][a-zA-Z0-9-]*)$/
const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i
const SHELL_WORD = /^(?:[|&;<>()]+|\d*(?:>>?|<<?)[&]?[\d-]*)$/
const PYTHON = /^python(?:3(?:\.\d+)?)?(?:\.exe)?$/i
const WRAPPERS = new Set('sh bash dash zsh ksh fish eval exec command source timeout stdbuf taskset sudo setsid nohup tmux screen docker podman mpirun mpiexec srun numactl ssh systemd-run'.split(' '))
const NAMES = new Map([
  ['llama-server', 'llamacpp'], ['llama-server.exe', 'llamacpp'], ['avalon', 'avalon'], ['avalon-server', 'avalon'],
  ['ninfer-serve', 'ninfer'], ['basalt', 'basalt'], ['basalt.exe', 'basalt'], ['radiance', 'radiance'],
  ['tensorfold', 'tensorfold'], ['tensorfold-native', 'tensorfold'], ['vllm', 'vllm'], ['sglang', 'sglang'],
])
const MODULES = new Map([['sglang.launch_server', 'sglang'], ['vllm.entrypoints.openai.api_server', 'vllm']])
const LLAMA_ALIASES = new Map(Object.entries({
  '-m':'model', '-md':'spec-draft-model', '-a':'alias', '-c':'ctx-size', '-n':'n-predict', '-b':'batch-size',
  '-ub':'ubatch-size', '-t':'threads', '-tb':'threads-batch', '-np':'parallel', '-fa':'flash-attn', '-ngl':'n-gpu-layers',
  '-ngld':'spec-draft-ngl', '-ctk':'cache-type-k', '-ctv':'cache-type-v', '-ot':'override-tensor',
  '-lm':'load-mode', '-lzm':'lazy-mode', '-s':'seed', '-mm':'mmproj', 'gpu-layers':'n-gpu-layers',
  'spec-draft-n-gpu-layers':'spec-draft-ngl', 'gpu-layers-draft':'spec-draft-ngl', 'n-gpu-layers-draft':'spec-draft-ngl', 'model-draft':'spec-draft-model',
  'draft-model':'spec-draft-model', 'shard':'ple', 'speculative-type':'spec-type', 'predict':'n-predict',
}))
const PROTECTED_VALUE = new Set('host port api-key api-keys api-key-file auth-token token access-token hf-token hub-token authorization hf-repo hf-file hf-repo-draft model-url mmproj-url alias name model-id served-model-name name-priority unix-socket listen-address base-url python engine-bin config config-file rpc revision tokenizer tokenizer-path tokenizer-revision served-model-id download-dir proxy routing-address'.split(' '))
const PROTECTED_SWITCH = new Set('no-auth disable-auth no-update-check trust-remote-code insecure allow-anonymous allow-download download no-download'.split(' '))
const BENCH_VALUE = new Set('tokens reps temperatures timeout startup-timeout output upload-url server'.split(' '))
const BENCH_SWITCH = new Set('chat-only publish yes token-stdin download'.split(' '))
const MULTI_HOST = new Set('devices tensor-parallel tensor-split rpc rpc-server coordinator coordinator-url join group group-file group-config rank ranks rank-file rank-count tp tensor-parallel-size distributed-executor-backend nnodes node-rank'.split(' '))
const DROP_ENV = /^(?:CUDA_VISIBLE_DEVICES|NVIDIA_VISIBLE_DEVICES|HIP_VISIBLE_DEVICES|ROCR_VISIBLE_DEVICES|LD_LIBRARY_PATH|OMP_NUM_THREADS|OPENBLAS_NUM_THREADS|HF_HUB_OFFLINE|TRANSFORMERS_OFFLINE|TENSORFOLD_NO_LIVE|TENSORFOLD_NO_UPDATE_CHECK|NINFER_IPV6_ONLY|(?:TENSORFOLD|OPENAI|ANTHROPIC|HF|HUGGING_FACE|LLAMA)(?:_[A-Z0-9]+)*_(?:TOKEN|API_KEY))$/

const TUNING = {
  llamacpp: 'ctx-size n-predict parallel threads threads-batch batch-size ubatch-size n-gpu-layers flash-attn cache-type-k cache-type-v cache-ram cache-prompt no-cache-prompt cont-batching no-cont-batching no-webui no-mmproj jinja no-jinja metrics perf offline fit mmap no-mmap mlock load-mode lazy-mode kv-unified no-kv-unified temp top-p top-k min-p seed repeat-penalty presence-penalty frequency-penalty reasoning reasoning-effort reasoning-format reasoning-preserve spec-type spec-draft-ngl spec-draft-n-max spec-draft-n-min spec-draft-p-min spec-ngram-simple-size-n spec-ngram-simple-size-m spec-ngram-simple-min-hits spec-ngram-mod-n-min',
  ninfer: 'max-context max-concurrency prefill-chunk kvmem-budget kvmem-gen-reserve kvmem-host-mib kvmem-lrfu kvmem-lrfu-lambda kvmem-lrfu-top-frac kv-dtype spec draft-tokens ngram-draft-tokens vision vision-residency rope-yarn mtp-attention-window default-max-tokens default-thinking-budget default-reasoning-effort default-temp default-top-p default-top-k default-min-p no-webui derive-session-keys device-profile log-level log-stats-interval-ms',
  basalt: 'max-context max-running spec drafter kv ple-io vision short-read vram-reserve-mib reasoning-effort',
  tensorfold: 'backend context kv-cache parallel prompt-cache-gib no-thinking thinking no-drafts max-tokens thinking-budget reasoning-effort temperature top-p top-k min-p',
  sglang: 'tp-size context-length mem-fraction-static max-running-requests dtype quantization',
  vllm: 'tensor-parallel-size max-model-len gpu-memory-utilization max-num-seqs dtype quantization',
  radiance: 'tp max-model-len max-num-seqs host-pool-mib gpu-headroom-mib num-speculative-tokens kv-cache-dtype',
}
const limit = (min, max, integer = true) => ({type:'number', min, max, integer})
const pick = (...choices) => ({type:'string', choices})
const BOOL = {type:'boolean'}
const TENSORFOLD = Object.freeze({
  ...Object.fromEntries(backendFor('tensorfold').parameters.map(row => [row.key, row])),
  thinking:BOOL,
  'no-drafts':BOOL,
  'prompt-cache-gib':{...backendFor('tensorfold').parameters.find(row => row.key === 'prompt-cache-gib'),integer:false},
})
const RESTRICTED_STRINGS = {
  kv:pick('fp16','int8','nvfp4','fp8','bf16','e8','tq3','tq4'),
  drafter:pick('mtp','dflash2','dspark','auto','none'),
  quantization:pick('awq','gptq','fp8','compressed-tensors','bitsandbytes','marlin','gptq_marlin','awq_marlin','modelopt','nvfp4','none'),
}
const FORMATS = {
  gguf:['llamacpp','avalon','radiance'], ninfer:['ninfer'], basalt:['basalt'], rad:['radiance'],
  'hf-directory':['sglang','vllm','radiance'], mlx:['tensorfold'], exl3:['tensorfold'],
}

function invalid(message, code = 'INVALID_LAUNCH_HISTORY') {
  return Object.assign(new Error(message), {status:400, code})
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function pathValue(value, cwd) {
  if (typeof value !== 'string' || !value || value.length > PATH_LIMIT || CONTROL.test(value) || value.startsWith('//')) return null
  if (isAbsolute(value)) return resolve(value)
  if (/^\.{1,2}\//.test(value) && typeof cwd === 'string' && isAbsolute(cwd)) return resolve(cwd, value)
  return null
}

function realPath(path) {
  try { return realpathSync(path) } catch { return null }
}

function stat(path) {
  try { return statSync(path) } catch { return null }
}

function filePrefix(path, limit) {
  let fd
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
    const info = fstatSync(fd)
    if (!info.isFile() || info.size <= 0) return null
    const buffer = Buffer.alloc(Math.min(info.size, limit))
    const bytes = readSync(fd, buffer, 0, buffer.length, 0)
    return {buffer:buffer.subarray(0, bytes), size:info.size}
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function inputFormat(path) {
  if (!path) return null
  const info = stat(path)
  if (info?.isFile()) {
    const bytes = filePrefix(path, 8)?.buffer
    if (!bytes) return null
    if (bytes.subarray(0,4).toString('ascii') === 'GGUF') return 'gguf'
    if (bytes.equals(Buffer.from([78,73,78,70,69,82,0,3]))) return 'ninfer'
    if (bytes.equals(Buffer.from('BASALTMF'))) return 'basalt'
    if (bytes.subarray(0,4).toString('ascii') === 'RAD1') return 'rad'
  } else if (info?.isDirectory()) {
    const metadata = filePrefix(join(path,'config.json'), 1024 * 1024)
    if (!metadata || metadata.size !== metadata.buffer.length) return null
    try {
      const config = JSON.parse(metadata.buffer.toString('utf8'))
      if (!object(config) || !(typeof config.model_type === 'string' || Array.isArray(config.architectures))) return null
      const quantization = config.quantization ?? config.quantization_config
      const mlx = object(config.quantization) && Object.hasOwn(config.quantization,'bits') && Object.hasOwn(config.quantization,'group_size')
      if (quantization?.quant_method === 'exl3') return 'exl3'
      if (mlx || quantization?.quant_method === 'mlx') return 'mlx'
      return 'hf-directory'
    } catch { return null }
  }
  return null
}

function runtimeList(runtimes) {
  return Array.isArray(runtimes) ? runtimes.filter(row => object(row) && typeof row.path === 'string' && typeof row.id === 'string') : []
}

/** Infer compatible backend candidates only from local headers and supplied registry records. */
export function detectLaunchHistoryBackend({modelPath, runtimeId, runtimes = []} = {}) {
  const format = inputFormat(pathValue(modelPath))
  const candidates = FORMATS[format] ?? []
  const runtime = runtimeList(runtimes).find(row => row.id === runtimeId && row.status === 'ready' && candidates.includes(row.backendId))
  return { backendId:runtime?.backendId ?? candidates[0] ?? null, candidates:[...candidates], runtimeId:runtime?.id ?? null, format }
}

function inputPayload(input) {
  if (typeof input === 'string') {
    if (Buffer.byteLength(input) > HISTORY_LIMIT) throw invalid('历史记录需要在 128 KiB 以内')
    const text = input.trim()
    if (text.startsWith('[') || text.startsWith('{')) {
      try { return JSON.parse(input) } catch { throw invalid('历史记录的 JSON 无法解析') }
    }
    try { return tokenizeLaunchScript(input) } catch { throw invalid('请输入一条可识别的命令，参数中的空格需要引号') }
  }
  return input
}

function argvFrom(payload) {
  if (Array.isArray(payload)) return payload
  if (!object(payload)) throw invalid('需要单条历史命令或已知基准记录')
  const hasArgv = Object.hasOwn(payload,'argv'), hasCommand = Object.hasOwn(payload,'command')
  if (hasArgv && hasCommand) throw invalid('历史记录只需要一组 argv 或 command')
  if (!hasArgv && !hasCommand) return null
  const argv = hasArgv ? payload.argv : payload.command
  if (!Array.isArray(argv)) throw invalid('历史记录的 argv 或 command 必须是字符串数组')
  return argv
}

function unwrap(argv) {
  if (!argv.length || argv.length > WORD_LIMIT || argv.some(word => typeof word !== 'string' || word.length > PATH_LIMIT || CONTROL.test(word))) {
    throw invalid('历史命令的参数无效')
  }
  if (argv.reduce((bytes, word) => bytes + Buffer.byteLength(word), 0) > HISTORY_LIMIT) throw invalid('历史记录需要在 128 KiB 以内')
  if (argv.some(word => SHELL_WORD.test(word))) throw invalid('历史记录需要一条命令')
  let offset = 0
  const env = ['env','/usr/bin/env','/bin/env'].includes(argv[0])
  if (env) offset++
  while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[offset] ?? '')) {
    const key = argv[offset].slice(0, argv[offset].indexOf('='))
    if (!DROP_ENV.test(key)) throw invalid('历史命令含有不受支持的环境变量设置')
    offset++
  }
  if (env && argv[offset] === '--') offset++
  if (!argv[offset]) throw invalid('历史记录缺少可识别的可执行程序')
  return { argv:argv.slice(offset), ignoredEnvironment:offset > 0 }
}

function identify(argv, runtimes, cwd) {
  const [program, mode, module] = argv
  const executablePath = pathValue(program,cwd)
  const basenameValue = basename(program).toLowerCase()
  if (WRAPPERS.has(basenameValue.replace(/\.exe$/, ''))) throw invalid('历史命令需要直接使用引擎可执行程序', 'UNSUPPORTED_HISTORY_EXECUTABLE')
  const physicalPath = executablePath ? realPath(executablePath) : null
  const matching = runtimes.filter(row => executablePath && (row.path === executablePath || physicalPath && row.file?.realPath === physicalPath))
  const explicitModule = mode === '-m' ? MODULES.get(module) : null
  const isPythonRuntime = matching.some(row => ['sglang','vllm'].includes(row.backendId))
  let backendId, start = 1
  if (PYTHON.test(basenameValue) || isPythonRuntime) {
    if (!explicitModule) throw invalid('Python 历史命令只识别 SGLang 和 vLLM 服务模块', 'UNSUPPORTED_HISTORY_EXECUTABLE')
    backendId = explicitModule
    start = 3
  } else {
    const exact = matching.find(row => row.path === executablePath && row.status === 'ready') ?? matching.find(row => row.status === 'ready') ?? matching[0]
    backendId = exact?.backendId ?? NAMES.get(basenameValue)
    if (!exact && backendId === 'llamacpp' && /\bavalon\b/i.test(program)) backendId = 'avalon'
  }
  if (!Object.hasOwn(TUNING, backendId === 'avalon' ? 'llamacpp' : backendId)) throw invalid('历史命令的可执行程序无法识别', 'UNSUPPORTED_HISTORY_EXECUTABLE')
  let sourceKind = 'command'
  if (backendId === 'tensorfold') {
    if (argv[start] === 'benchmark') sourceKind = 'benchmark-command'
    else if (argv[start] !== 'serve') throw invalid('TensorFold 历史命令仅接受 serve 或 benchmark')
    start++
  } else if (backendId === 'basalt' || MODULES.has(backendFor(backendId).module) && start === 1) {
    if (argv[start] !== 'serve' && !(backendId === 'basalt' && argv[start] === '--serve')) throw invalid('历史命令缺少对应引擎的 serve 子命令')
    start++
  }
  const runtime = matching.find(row => row.backendId === backendId && row.status === 'ready')
  return { backendId, executablePath, runtimeId:runtime?.id ?? null, sourceKind, start }
}

function optionRows(backendId) {
  const names = TUNING[isLlamaBackend(backendId) ? 'llamacpp' : backendId].split(' ')
  if (backendId === 'tensorfold') return new Map(names.map(key => [key, TENSORFOLD[key]]))
  const parameters = new Map(backendFor(backendId).parameters.map(row => [row.key,row]))
  const rows = new Map()
  for (const key of names) {
    const row = RESTRICTED_STRINGS[key] ?? parameters.get(key)
    if (row) rows.set(key,row)
    else if (['max-num-seqs','spec-draft-ngl'].includes(key)) rows.set(key,limit(-1,1048576))
  }
  return rows
}

function splitFlag(token, llama) {
  const equals = token.indexOf('=')
  const name = equals < 0 ? token : token.slice(0, equals)
  if (!FLAG.test(name)) throw invalid('历史命令含有无效参数')
  const base = name.startsWith('--') ? name.slice(2).replaceAll('_','-') : name
  return {key:llama ? LLAMA_ALIASES.get(base) ?? base : base, inline:equals < 0 ? undefined : token.slice(equals + 1)}
}

function typedOption(key, value, row) {
  if (row.type === 'boolean') {
    if (value === undefined || value === true || value === 'true') return true
    if (value === false || value === 'false') return false
  } else if (row.type === 'number') {
    if (['n-gpu-layers','spec-draft-ngl'].includes(key) && value === 'all') value = 999
    if (['n-gpu-layers','spec-draft-ngl'].includes(key) && value === 'auto') value = -1
    if (typeof value === 'number' || typeof value === 'string' && NUMBER.test(value)) {
      const number = Number(value)
      const integer = row.integer ?? !/(?:^|[-_])(?:temp|temperature|top-p|min-p|penalty|fraction|utilization|lambda|frac|p-min|mib-per-token)(?:[-_]|$)/.test(key)
      if (Number.isFinite(number) && Math.abs(number) <= Number.MAX_SAFE_INTEGER && (!integer || Number.isSafeInteger(number)) && number >= (row.min ?? -10485760) && number <= (row.max ?? 10485760)) return number
    }
  } else if (typeof value === 'string' && value.length <= 128 && /^[a-zA-Z0-9][a-zA-Z0-9_.+,-]*$/.test(value)) {
    if (!row.choices || row.choices.includes(value)) return value
  }
  throw invalid(`历史参数 --${key} 的值无效`, 'INVALID_HISTORY_OPTION')
}

function parseInvocation(argv, identity, cwd) {
  const {backendId, sourceKind, start} = identity
  const llama = isLlamaBackend(backendId)
  const benchmark = sourceKind === 'benchmark-command'
  const rows = optionRows(backendId)
  const assets = {modelPath:null,draftPath:null,engramPath:null}
  const missing = new Set(), warnings = [], options = {}
  let ignored = false, redirected = false, attached = false, serial = false, seenModel = false, seenDraft = false
  let drafter
  const addAsset = (key, value) => {
    const path = pathValue(value,cwd)
    assets[key] = path
    if (!path) missing.add(key)
  }
  for (let index = start; index < argv.length; index++) {
    const token = argv[index]
    if (!token.startsWith('-')) {
      if (seenModel || !['ninfer','basalt','tensorfold','vllm','sglang'].includes(backendId)) throw invalid('历史命令包含额外的位置参数')
      if (backendId === 'tensorfold' && ['inspect','suites','publish','login','logout'].includes(token)) throw invalid('请选择启动本地基准测试的命令')
      addAsset('modelPath',token)
      seenModel = true
      continue
    }
    const {key, inline} = splitFlag(token,llama)
    const readValue = (required = true) => {
      if (inline !== undefined) return inline
      const next = argv[index + 1]
      if (next !== undefined && (!next.startsWith('-') || NUMBER.test(next))) { index++; return next }
      if (required) throw invalid('历史命令缺少参数值')
      return undefined
    }
    if (backendId === 'tensorfold' && MULTI_HOST.has(key)) throw invalid('历史 TensorFold 命令需要本机单进程', 'UNSUPPORTED_HISTORY_PLACEMENT')
    if (key === 'model' || key === 'model-path' || key === '-m' && backendId === 'basalt') {
      if (seenModel) throw invalid('历史命令指定了多个模型路径')
      addAsset('modelPath',readValue())
      seenModel = true
    } else if (key === 'spec-draft-model' || key === 'draft-model' || key === 'draft-model-path' || key === 'drafter' && backendId === 'tensorfold') {
      if (seenDraft) throw invalid('历史命令指定了多个草稿模型路径')
      drafter = readValue()
      seenDraft = true
    } else if (key === 'ple' && llama) {
      const value = readValue()
      if (value.includes(',') || assets.engramPath || missing.has('engramPath')) throw invalid('历史命令只能导入一个 Engram 路径')
      addAsset('engramPath',value)
    } else if (key === 'mmproj' && llama) {
      const path = pathValue(readValue(),cwd)
      if (path && stat(path)?.isFile()) options.mmproj = path
      else missing.add('projectorPath')
    } else if (key === 'override-tensor' && llama) {
      if (readValue() !== ENGRAM_CPU_OVERRIDE) ignored = true
    } else if (benchmark && key === 'serial') {
      serial = typedOption(key,inline,BOOL)
    } else if (benchmark && BENCH_VALUE.has(key)) {
      readValue()
      if (key === 'server') attached = true
      ignored = true
    } else if (benchmark && BENCH_SWITCH.has(key)) {
      ignored = true
    } else if (PROTECTED_VALUE.has(key)) {
      readValue()
      redirected = true
    } else if (PROTECTED_SWITCH.has(key)) {
      redirected = true
    } else if (rows.has(key)) {
      const row = rows.get(key)
      const value = row.type === 'boolean' ? inline : readValue()
      options[key] = typedOption(key,value,row)
    } else {
      readValue(false)
      ignored = true
    }
  }
  if (benchmark) {
    if (!Object.hasOwn(options,'parallel')) options.parallel = 1
    if (!Object.hasOwn(options,'prompt-cache-gib')) options['prompt-cache-gib'] = 0
    warnings.push('已从基准命令提取本机服务设置。')
  }
  if (serial) options['no-drafts'] = true
  if (seenDraft && !options['no-drafts'] && !(backendId === 'tensorfold' && drafter === 'none')) addAsset('draftPath',drafter)
  if (attached) warnings.push('历史基准连接了另一个服务，当前启动参数需单独确认。')
  if (redirected) warnings.push('历史端口、服务名称、认证及运行环境由当前配置管理。')
  if (ignored) warnings.push('已忽略基准专用参数或未验证的参数。')
  return { ...assets, options, warnings, missing }
}

function receiptPlan(receipt) {
  const options = {}, warnings = [], missing = new Set()
  let modelPath = null, draftPath = null, executablePath = null
  const checkpoint = object(receipt.checkpoints) ? receipt.checkpoints : null
  if (checkpoint?.target && typeof receipt.nativeRuntime === 'string' && typeof receipt.runtimeVersion === 'string') {
    // Native benchmark preflight names exact snapshot roots, while portable result receipts usually omit paths.
    executablePath = pathValue(receipt.nativeRuntime)
    const target = checkpoint.target
    const draft = checkpoint.dflash2
    modelPath = target.ready === true ? pathValue(target.root) : null
    if (draft?.ready === true) draftPath = pathValue(draft.root)
    if (draft && !draftPath) missing.add('draftPath')
    warnings.push('已读取 TensorFold 基准预检中的模型路径。')
  } else if (object(receipt.runtime) && typeof receipt.runtime.tensorfold_version === 'string' && object(receipt.settings) && object(receipt.model)) {
    const {settings, runtime, model} = receipt
    if (Number.isInteger(settings.rank_count) && settings.rank_count > 1 || Number.isInteger(receipt.group?.rank_count) && receipt.group.rank_count > 1) {
      warnings.push('多节点基准记录需要手动选择单机运行时和模型。')
    }
    const values = {backend:runtime.backend, context:settings.context_tokens, 'kv-cache':settings.kv_cache}
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined || value === null) continue
      try { options[key] = typedOption(key,value,TENSORFOLD[key]) } catch { warnings.push(`已忽略历史记录中无效的 --${key}。`) }
    }
    if (settings.serial === true) options['no-drafts'] = true
    modelPath = pathValue(model.path ?? model.local_path)
    draftPath = pathValue(model.drafter_path ?? receipt.draft?.path)
    if (!draftPath && (model.drafter_repo_id || receipt.drafter_passed === true)) missing.add('draftPath')
    warnings.push('基准结果只描述历史运行，请核对实际模型、草稿和当前运行时。')
  } else if (receipt.schema === 'tensorfold-benchmark-drafts/1' && typeof receipt.run_id === 'string') {
    if (receipt.drafter_passed === true) missing.add('draftPath')
    warnings.push('此草稿计数记录未包含启动资产。')
  } else {
    throw invalid('历史 JSON 不含可识别的启动命令或基准记录')
  }
  return {backendId:'tensorfold',sourceKind:'benchmark-receipt',executablePath,runtimeId:null,modelPath,draftPath,engramPath:null,options,warnings,missing}
}

/** Parse history into a declarative preview. Executable paths are provenance, never authority. */
export function parseLaunchHistory(input,{runtimes = [], cwd} = {}) {
  const payload = inputPayload(input)
  const argv = argvFrom(payload)
  let plan
  if (argv) {
    const unpacked = unwrap(argv)
    const identity = identify(unpacked.argv,runtimeList(runtimes),cwd)
    const {start,...provenance} = identity
    plan = {...provenance,...parseInvocation(unpacked.argv,identity,cwd)}
    if (unpacked.ignoredEnvironment) plan.warnings.push('已忽略历史环境变量。')
  } else plan = receiptPlan(payload)
  if (!plan.modelPath || !(stat(plan.modelPath)?.isFile() || stat(plan.modelPath)?.isDirectory())) plan.missing.add('modelPath')
  for (const key of ['draftPath','engramPath']) {
    if (plan[key] && !(stat(plan[key])?.isFile() || key === 'draftPath' && stat(plan[key])?.isDirectory())) plan.missing.add(key)
  }
  if (plan.missing.size) plan.warnings.push('请选择仍可访问的本地模型或配套文件。')
  return {...plan,missing:[...plan.missing]}
}
