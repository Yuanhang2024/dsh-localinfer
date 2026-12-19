import { readFileSync } from 'node:fs'

const ninferSchema = JSON.parse(readFileSync(new URL('./schema.json', import.meta.url), 'utf8'))
const llamaSchema = JSON.parse(readFileSync(new URL('./llama-schema.json', import.meta.url), 'utf8'))
const number = (key, label, min, max, defaultValue) => ({ key, label, type: 'number', min, max, ...(defaultValue === undefined ? {} : { default: defaultValue }) })
const string = (key, label, choices) => ({ key, label, type: 'string', ...(choices ? { choices } : {}) })
const pythonParameters = [number('tensor-parallel-size', 'Tensor parallel', 1, 256, 1), number('max-model-len', 'Context length', 1, 10485760), number('gpu-memory-utilization', 'GPU memory fraction', 0.01, 1, 0.8), string('dtype', 'Weight dtype', ['auto', 'float16', 'bfloat16', 'float32']), string('quantization', 'Quantization')]
const toggle = (key, label) => ({ key, label, type: 'boolean' })
// Native TensorFold serve only: zig/src/server/{cli,cli_gpu_flags,
// admission_cli,connection_cli}.zig. These are not SSH agent capabilities.
const serveCount = (key, min, max) => ({ ...number(key, '--' + key, min, max), integer: true, step: 1 })
const tensorfoldLocal = [
  serveCount('thinking-reserve', 0, 1048576),
  serveCount('compact-keep', 0, 1048576),
  string('compact-at', '--compact-at (auto / 0 < x ≤ 1)'),
  string('drafter-bits', '--drafter-bits', ['0', '4']),
  string('profile', '--profile', ['stable']),
  serveCount('device', 0, 4294967295),
  serveCount('segments', 1, 4294967295),
  serveCount('idle-unload', 0, 9223372036),
  serveCount('keep-warm', 0, 9223372036),
  serveCount('max-inflight', 0, 128),
  serveCount('max-inflight-per-key', 0, 128),
  serveCount('requests-per-second', 0, 100000),
  serveCount('request-burst', 0, 100000),
  serveCount('max-connections', 1, 1024),
  serveCount('max-connections-per-address', 0, 1024),
  ...['prompt-seed', 'loop-guard', 'loop-guard-stop', 'log-json'].map(key => toggle(key, '--' + key)),
].map(row => ({ ...row, localOnly: true, group: '运行时扩展' }))
const tensorfoldParameters = [
  string('backend', '执行后端', ['auto', 'cuda', 'mlx']),
  number('context', '上下文长度', 1, 1048576),
  string('kv-cache', 'KV 缓存类型', ['bf16', 'fp8']),
  number('parallel', '并发请求数', 1, 64),
  number('max-tokens', '最大生成 token 数', 1, 1048576),
  number('temperature', '温度', 0, 2),
  number('top-p', 'Top P', 0, 1),
  number('top-k', 'Top K', 0, 10000),
  number('min-p', 'Min P', 0, 1),
  number('prompt-cache-gib', '提示缓存 GiB', 0, 256),
  number('thinking-budget', '思考 token 预算', 0, 1048576),
  string('reasoning-effort', '思考档位', ['low', 'medium', 'high', 'xhigh']),
  toggle('thinking', '启用思考'),
  toggle('no-thinking', '关闭思考'),
  toggle('no-drafts', '关闭投机解码'),
  ...tensorfoldLocal,
]
const basaltParameters = [
  number('max-context', '上下文长度', 1, 1048576),
  number('max-running', '并发请求数', 1, 256),
  number('spec', '推测窗口（0 关闭）', 0, 64),
  string('drafter', '草稿模式'),
  string('kv', 'KV 缓存类型'),
  string('ple-io', 'Engram 读取模式', ['direct', 'ram']),
  string('vision', '视觉模式'),
  number('short-read', '短提示阈值', 0, 1048576),
  number('vram-reserve-mib', '预留显存 (MiB)', 0, 1048576),
  string('reasoning-effort', '思考档位', ['none', 'low', 'medium', 'high', 'xhigh', 'max']),
]
const lazyMode = llamaSchema.find(row => row.key === 'lazy-mode')
if (lazyMode) lazyMode.choices = ['on', 'auto', 'off']
const specType = llamaSchema.find(row => row.key === 'spec-type')
if (specType?.choices) specType.choices.push('draft-dflash2', 'draft-lilicorr')
export const ENGRAM_CPU_OVERRIDE = 'per_layer_token_embd=CPU'
export const OPENAI_ENDPOINT_BACKEND = 'openai-compatible'
export const LLAMACPP_PARAMETERS = llamaSchema
export const isLlamaBackend = id => id === 'llamacpp' || id === 'avalon'
export const NINFER_DEFAULT_OPTIONS = Object.freeze({ 'max-context':262144,'max-concurrency':1,'prefill-chunk':256,'kvmem-budget':65536,'kvmem-gen-reserve':16384,'kvmem-host-mib':12288,'kvmem-lrfu':true,'kvmem-lrfu-lambda':0.5,'kvmem-lrfu-top-frac':0.9,'kv-dtype':'int8',spec:'dflash2','draft-tokens':4,'ngram-draft-tokens':0,'device-profile':'off','default-max-tokens':32768,'default-thinking-budget':8192,'default-reasoning-effort':'medium','derive-session-keys':true,'no-webui':true,'log-level':'info','log-stats-interval-ms':5000 })
export const LLAMACPP_DEFAULT_OPTIONS = Object.freeze({'ctx-size':131072,parallel:1,'n-gpu-layers':999,threads:4,'threads-batch':4,'flash-attn':'on','cache-type-k':'q8_0','cache-type-v':'q8_0',jinja:true,'spec-type':'ngram-simple','spec-ngram-simple-size-n':12,'spec-ngram-simple-size-m':48,'spec-ngram-simple-min-hits':1,reasoning:'auto','reasoning-format':'deepseek','reasoning-preserve':true,metrics:true,'no-webui':true,temp:0.6,'top-p':0.95,'top-k':20})
const ggufLaunchProfiles = Object.freeze(['cpu', 'engine-default'])
const definitions = [
  { id: 'ninfer', name: 'Ninfer', formats: ['ninfer'], launchKind: 'native', executableNames: ['ninfer-serve'], officialSource: 'https://github.com/Neroued/ninfer', localFork: 'https://github.com/iamwavecut/ninfer-all', parameters: ninferSchema, defaults: NINFER_DEFAULT_OPTIONS, supportedHardware: ['cuda'], modelFlag: null, modelIdFlag: 'model-id' },
  { id: 'llamacpp', name: 'llama.cpp', formats: ['gguf'], launchKind: 'native', executableNames: ['llama-server', 'llama-server.exe'], officialSource: 'https://github.com/ggml-org/llama.cpp', parameters: llamaSchema, defaults: LLAMACPP_DEFAULT_OPTIONS, launchProfiles: ggufLaunchProfiles, supportedHardware: ['cpu', 'cuda', 'rocm', 'metal', 'vulkan'], modelFlag: 'model', modelIdFlag: 'alias' },
  { id: 'radiance', name: 'Radiance', formats: ['rad', 'hf-directory', 'gguf'], launchKind: 'native', executableNames: ['radiance'], officialSource: 'https://codeberg.org/StillDeadcode/radiance', documentation: 'https://codeberg.org/StillDeadcode/radiance/src/branch/main/docs/GUIDE.md', parameters: [number('tp', 'Tensor parallel', 1, 256, 1), number('max-model-len', 'Context length', 1, 10485760, 8192), number('max-num-seqs', 'Concurrent requests', 1, 65536, 1), number('host-pool-mib', 'Pinned host memory MiB', 0, 1048576, 0), number('gpu-headroom-mib', 'GPU headroom MiB', 0, 1048576, 512), number('num-speculative-tokens', 'Speculative tokens (0 disables)', 0, 256, 0), string('kv-cache-dtype', 'KV cache dtype', ['bf16', 'fp8', 'fp8_v4', 'k6_v4'])], defaults: { tp: 1, 'max-model-len': 8192, 'max-num-seqs': 1, 'num-speculative-tokens': 0 }, supportedHardware: ['rocm', 'x86-avx2', 'x86-avx512'], modelFlag: 'model', modelIdFlag: 'served-model-name', compatibilityNotes: 'AMD HIP or x86 AVX host kernels; NVIDIA CUDA support is not claimed. Requires RADIANCE_HOME plugin tree. Only downloaded local model paths are accepted.' },
  { id: 'avalon', name: 'Avalon', formats: ['gguf'], launchKind: 'native', executableNames: ['llama-server', 'llama-server.exe'], officialSource: 'https://github.com/freriadoc/avalon', documentation: 'https://github.com/freriadoc/avalon/blob/master/tools/server/README.md', parameters: llamaSchema, defaults: LLAMACPP_DEFAULT_OPTIONS, launchProfiles: ggufLaunchProfiles, supportedHardware: ['cpu', 'cuda', 'rocm', 'metal', 'vulkan'], modelFlag: 'model', modelIdFlag: 'alias', compatibilityNotes: 'Specialized llama.cpp fork; imported runtime help and model architecture must be verified. No installed runtime is implied.' },
  { id: 'sglang', name: 'SGLang', formats: ['hf-directory'], launchKind: 'python', executableNames: ['python', 'python3'], module: 'sglang.launch_server', distribution: 'sglang', officialSource: 'https://github.com/sgl-project/sglang', parameters: [number('tp-size', 'Tensor parallel', 1, 256, 1), number('context-length', 'Context length', 1, 10485760), number('mem-fraction-static', 'Static memory fraction', 0.01, 1, 0.8), number('max-running-requests', 'Concurrent requests', 1, 65536, 1), string('dtype', 'Weight dtype', ['auto', 'float16', 'bfloat16', 'float32']), string('quantization', 'Quantization')], defaults: { 'tp-size': 1, 'mem-fraction-static': 0.8, 'max-running-requests': 1 }, supportedHardware: ['cuda', 'rocm', 'cpu'], modelFlag: 'model-path', modelIdFlag: 'served-model-name' },
  { id: 'tensorfold', name: 'TensorFold', formats: ['mlx', 'exl3'], launchKind: 'native', launchSubcommand: 'serve', executableNames: ['tensorfold-native', 'tensorfold'], officialSource: 'https://github.com/ashhart/TensorFold', parameters: tensorfoldParameters, defaults: { backend: 'auto', context: 8192, parallel: 1 }, supportedHardware: ['cuda', 'metal'], modelFlag: null, modelIdFlag: 'name', localOnly: true, management: 'local-and-deployment', compatibilityNotes: 'Local management serves a complete local MLX or EXL3 checkpoint on one host. The cluster deployment controller owns existing multi-node profiles.' },
  { id: 'vllm', name: 'vLLM', formats: ['hf-directory'], launchKind: 'python', executableNames: ['python', 'python3'], module: 'vllm.entrypoints.openai.api_server', distribution: 'vllm', officialSource: 'https://github.com/vllm-project/vllm', parameters: pythonParameters, defaults: { 'tensor-parallel-size': 1, 'gpu-memory-utilization': 0.8, 'max-num-seqs': 1 }, supportedHardware: ['cuda', 'rocm', 'cpu'], modelFlag: 'model', modelIdFlag: 'served-model-name' },
  { id: 'basalt', name: 'Basalt', formats: ['basalt'], launchKind: 'native', launchSubcommand: 'serve', executableNames: ['basalt', 'basalt.exe'], officialSource: 'https://github.com/jesdga95/basalt', documentation: 'https://github.com/jesdga95/basalt/blob/main/docs/models/qwen4-35b-a3b.md', parameters: basaltParameters, defaults: { 'ple-io': 'direct' }, supportedHardware: ['cuda'], modelFlag: 'model', modelIdFlag: 'alias', compatibilityNotes: 'Requires a compatible NVIDIA CUDA build and serving Python environment. External Qwen4 Engram GGUF is staged into a private pack before launch.' },
  {
    id: OPENAI_ENDPOINT_BACKEND,
    name: 'OpenAI 兼容端点',
    launchKind: 'endpoint',
    endpointOnly: true,
    management: 'endpoint',
    formats: [],
    executableNames: [],
    parameters: [],
    defaults: {},
    supportedHardware: [],
  },
]

export const BACKENDS = Object.freeze(definitions.map(row => Object.freeze({ healthPath: '/v1/models', openAICompatible: true, ...row })))
export const BACKEND_IDS = Object.freeze(BACKENDS.map(row => row.id))
export function backendFor(id = 'ninfer') {
  const backend = BACKENDS.find(row => row.id === id)
  if (!backend) throw Object.assign(new Error(`Unsupported backend: ${id}`), { code: 'UNKNOWN_BACKEND', status: 400 })
  return backend
}
export function backendSchemas() { return Object.fromEntries(BACKENDS.map(row => [row.id, structuredClone(row.parameters)])) }
export function normalizeBaseUrl(value) {
  if (typeof value !== 'string' || !value || /[\x00-\x20\x7f]/.test(value)) throw Object.assign(new Error('Endpoint needs an absolute HTTP(S) URL'), { code: 'INVALID_ENDPOINT', status: 400 })
  let url
  try { url = new URL(value) } catch { throw Object.assign(new Error('Invalid endpoint URL'), { code: 'INVALID_ENDPOINT', status: 400 }) }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw Object.assign(new Error('Endpoint must use HTTP(S) without embedded credentials, query or fragment'), { code: 'INVALID_ENDPOINT', status: 400 })
  url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/v1$/, '')
  return url.toString().replace(/\/+$/, '')
}
export function isEndpoint(model) { return model?.connectMode === 'endpoint' }
export function servedModelId(model) {
  if (isEndpoint(model)) return model.remoteModelId
  if (isLlamaBackend(model.engineType) || model.engineType === 'basalt') return model.options?.alias || model.id
  if (model.engineType === 'ninfer' || !model.engineType) return model.options?.['model-id'] || model.id
  return model.id
}

/** These controls are emitted exactly once by the manager, never by a tuning argument. */
export function managedArgument(value) {
  if (typeof value !== 'string') return false
  if (/^-(?:m|hf|a|dr)(?!-)/.test(value)) return true
  if (!value.startsWith('--')) return false
  const key = value.slice(2).split('=')[0].replace(/_/g, '-')
  return /^(?:model(?:$|-path$|-id$|-url(?:-|$)|-draft(?:-|$))|models-(?:dir|preset|autoload)(?:-|$)|no-models-autoload$|tokenizer(?:$|-path$)|hf(?:-|$)|host$|port$|api-key(?:-|$)|alias$|served-model-name$|spec-draft-(?:model|hf)(?:-|$)|download-dir$|docker-repo$|mmproj-url$|model-revision$|draft-model(?:$|-path$)|speculative-config$|load-format$|revision$|code-revision$|tokenizer-revision$|trust-remote-code$|ple$|shard$|rpc$|config(?:-file)?$|python$|engine-bin$|mock-engine$)/.test(key)
}
export function validateExtraArguments(args) {
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string' || /[\x00\r\n]/.test(arg))) throw Object.assign(new Error('extraArgs must be a string array'), { code: 'INVALID_RUNTIME_ARGS', status: 400 })
  if (args.some(managedArgument)) throw Object.assign(new Error('Model paths, downloads, endpoint identity and authentication must use managed fields'), { code: 'MANAGED_RUNTIME_ARGUMENT', status: 400 })
  // No positional model/repository or Python execution override can bypass offline validation.
  if (args.some(arg => ['-m', '-c', '--'].includes(arg))) throw Object.assign(new Error('Execution and positional model overrides are not tuning arguments'), { code: 'MANAGED_RUNTIME_ARGUMENT', status: 400 })
  let valueAllowed = false
  for (const arg of args) {
    if (/^--[a-z][a-z0-9_-]*(?:=.*)?$/.test(arg)) valueAllowed = !arg.includes('=')
    else if (/^-[a-zA-Z][a-zA-Z0-9-]*$/.test(arg)) valueAllowed = true
    else if (valueAllowed && !arg.startsWith('--')) valueAllowed = false
    else throw Object.assign(new Error('extraArgs cannot contain positional model paths or execution overrides'), { code: 'MANAGED_RUNTIME_ARGUMENT', status: 400 })
  }
  return args
}
export function offlineEnvironment(env = {}) {
  const result = { ...env }
  for (const key of Object.keys(result)) {
    const name = key.toUpperCase()
    if (name === 'LLAMA_API_KEY' || /^(?:LLAMA_ARG_|SGLANG_(?:MODEL|HOST|PORT|API_KEY)|VLLM_(?:MODEL|HOST|PORT|API_KEY))/.test(name)) delete result[key]
  }
  return { ...result, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_DATASETS_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1', NINFER_IPV6_ONLY: '1', OMP_NUM_THREADS: env.OMP_NUM_THREADS ?? '4', OPENBLAS_NUM_THREADS: env.OPENBLAS_NUM_THREADS ?? '4' }
}
