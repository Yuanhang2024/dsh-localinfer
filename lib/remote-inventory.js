import { constants } from 'node:fs'
import { access, open, opendir, realpath, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { endianness } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { backendFor, ENGRAM_CPU_OVERRIDE, isLlamaBackend, offlineEnvironment } from './backends.js'
import { validateOptions } from './config.js'
import { checkedAddressFamily, remoteContextKey, remoteRoots, remoteTuningKeys } from './remote-bindings.js'
import { inspectHfDirectory, modelBindingFormat, scanLibrary } from './library.js'
import { MANAGED_KEY, parseLaunchArguments } from './launch-script.js'
import { inspectResourceMetadata } from './resources.js'
import { inspectRuntimeBinary, RuntimeManager } from './runtimes.js'

export const AGENT_VERSION = 2
const BACKENDS = new Set(['llamacpp', 'avalon', 'ninfer', 'tensorfold'])
const MAX_ROOTS = 16
const MAX_PATH = 4096
const MAX_VISITS = 4096
const MAX_MODELS = 128
const MAX_RUNTIMES = 64
const MAX_ISSUES = 64
const MAX_RESPONSE = 512 * 1024
const MAX_METADATA = 32 * 1024 * 1024
const SCAN_MS = 7000
const GGUF_SHARD = /^(.*)-(\d{1,6})-of-(\d{1,6})\.gguf$/i
const NINFER_MAGIC = Buffer.from([78, 73, 78, 70, 69, 82, 0, 3])
const ENGRAM_TENSOR = 'per_layer_token_embd.weight'
const ENGRAM_TENSORS = new Set([ENGRAM_TENSOR, 'per_layer_token_embd.scale'])
const TUNING_ALIASES = {
  'n-gpu-layers': ['gpu-layers'],
  'spec-draft-ngl': ['gpu-layers-draft', 'n-gpu-layers-draft', 'spec-draft-n-gpu-layers'],
}
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const activeOption = value => value !== undefined && value !== null && value !== false && value !== ''
const error = (message, code = 'INVALID_AGENT_REQUEST') => Object.assign(new Error(message), {code})
const short = (value, limit = 240) => String(value ?? '').replace(/[\x00-\x1f\x7f]/g, '').slice(0, limit)
const hash = value => createHash('sha256').update(value).digest('hex')

function absolute(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.length > MAX_PATH || /[\x00-\x1f\x7f]/.test(path) || resolve(path) === '/') {
    throw error('需要非根目录的绝对路径')
  }
  return resolve(path)
}

function inside(root, path) {
  const suffix = relative(root, path)
  return suffix === '' || suffix !== '..' && !suffix.startsWith('..' + sep) && !isAbsolute(suffix)
}

function rootsInput(roots) {
  if (!Array.isArray(roots) || roots.length > MAX_ROOTS) throw error(`扫描目录最多 ${MAX_ROOTS} 个`)
  return [...new Set(roots.map(absolute))]
}

async function canonical(path, roots, type, lexicalRoots) {
  const resolved = absolute(path)
  if (lexicalRoots && !lexicalRoots.some(root => inside(root, resolved))) {
    throw error('所选远程文件不在批准的目录内', 'REMOTE_PATH_OUTSIDE_ROOTS')
  }
  let actual, info
  try { actual = await realpath(resolved); info = await stat(actual) } catch {
    throw error('所选远程文件不存在或不可访问', 'REMOTE_PATH_MISSING')
  }
  if (actual === '/' || roots?.length && !roots.some(root => inside(root, actual))) throw error('符号链接指向批准目录之外', 'REMOTE_PATH_OUTSIDE_ROOTS')
  if (type === 'file' && !info.isFile() || type === 'directory' && !info.isDirectory()) {
    throw error('所选路径的文件类型不匹配', 'REMOTE_PATH_TYPE')
  }
  return {path:resolved, actual, info}
}

async function canonicalRoots(roots) {
  const available = []
  for (const root of remoteRoots(roots)) {
    try { available.push(await canonical(root, null, 'directory')) }
    catch (err) { if (err.code !== 'REMOTE_PATH_MISSING') throw err }
  }
  if (!available.length) throw error('批准的目录均不可访问', 'REMOTE_PATH_MISSING')
  return {
    actual: [...new Set(available.map(root => root.actual))],
    lexical: [...new Set(available.flatMap(root => [root.path, root.actual]))],
  }
}

function scanState() {
  return {
    visits:0, truncated:false, issues:[],
    issue(path, code, message) {
      if (this.issues.length < MAX_ISSUES) this.issues.push({path:short(path, MAX_PATH), code:short(code, 60), message:short(message)})
      else this.truncated = true
    },
  }
}

// Streaming directory reads bound the work for a large or changing tree.
async function walk(directories, state, visit, {maxDepth = 16, skipBlobs = true, check} = {}) {
  const approved = []
  for (const path of directories) {
    try { approved.push({path, actual:(await canonical(path, null, 'directory')).actual}) }
    catch (err) { state.issue(path, err.code, err.message) }
  }
  const seen = new Set()
  const stack = approved.map(row => ({...row, depth:0}))
  while (stack.length && state.visits < MAX_VISITS) {
    check?.()
    const current = stack.pop()
    if (seen.has(current.actual)) continue
    seen.add(current.actual)
    try {
      const directory = await opendir(current.path)
      for await (const item of directory) {
        check?.()
        if (++state.visits > MAX_VISITS) { state.truncated = true; break }
        const path = join(current.path, item.name)
        const actual = item.isSymbolicLink() ? await realpath(path).catch(() => null) : join(current.actual, item.name)
        if (!actual || !approved.some(root => inside(root.actual, actual))) {
          state.issue(path, 'REMOTE_PATH_OUTSIDE_ROOTS', '无法在批准的目录内解析此路径')
          continue
        }
        const linked = item.isSymbolicLink() ? await stat(actual).catch(() => null) : item
        if (linked?.isDirectory()) {
          if (skipBlobs && ['blobs', '.git', '.dsh-cluster', 'node_modules'].includes(item.name)) continue
          if (current.depth >= maxDepth) { state.truncated = true; continue }
          stack.push({path, actual, depth:current.depth + 1})
          continue
        }
        if (linked?.isFile()) await visit(path, actual)
      }
    } catch (err) { state.issue(current.path, err.code, '无法读取目录') }
  }
  if (stack.length) state.truncated = true
  return approved.map(root => root.actual)
}

async function prefix(path, length, offset = 0) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw error('需要普通文件', 'REMOTE_PATH_TYPE')
    const buffer = Buffer.alloc(length)
    const {bytesRead} = await handle.read(buffer, 0, length, offset)
    return buffer.subarray(0, bytesRead)
  } finally { await handle.close() }
}

async function nativeParts(path, roots) {
  const head = await prefix(path, 32)
  if (head.length !== 32 || !head.subarray(0, 8).equals(NINFER_MAGIC)) throw error('NInfer 模型需要完整的 v3 文件', 'REMOTE_MODEL_INVALID')
  const length = head.readBigUInt64LE(8)
  if (length === 0n || length > BigInt(MAX_METADATA)) throw error('NInfer 元数据超出检查上限', 'REMOTE_MODEL_INVALID')
  let directory
  try { directory = JSON.parse((await prefix(path, Number(length), 32)).toString('utf8')) }
  catch { throw error('NInfer 模型目录无效', 'REMOTE_MODEL_INVALID') }
  if (!Array.isArray(directory.files) || directory.files.length < 1 || directory.files.length > 128) {
    throw error('NInfer 分片清单无效', 'REMOTE_MODEL_INVALID')
  }
  const parts = []
  for (const item of directory.files.slice(1)) {
    if (typeof item?.path !== 'string' || basename(item.path) !== item.path || ['.', '..'].includes(item.path)) {
      throw error('NInfer 分片需要同目录文件名', 'REMOTE_MODEL_INVALID')
    }
    parts.push(await canonical(join(dirname(path), item.path), roots, 'file'))
  }
  return parts
}

function repoBoundary(path) {
  const parent = dirname(path)
  const repo = dirname(parent)
  return basename(parent) === 'snapshots' && basename(repo).startsWith('models--') ? repo : path
}

// Scope every file the HF/TensorFold loader could open, including Hub blob links.
async function snapshot(path, roots) {
  const boundary = roots?.length ? roots : [repoBoundary(await realpath(path))]
  const stack = [{path, depth:0}], seen = new Set()
  let visits = 0
  while (stack.length) {
    const current = stack.pop()
    const actual = await realpath(current.path)
    if (!boundary.some(root => inside(root, actual))) throw error('模型目录包含指向批准目录之外的链接', 'REMOTE_PATH_OUTSIDE_ROOTS')
    if (seen.has(actual)) continue
    seen.add(actual)
    const directory = await opendir(current.path)
    for await (const item of directory) {
      if (++visits > 512 || current.depth > 8) throw error('模型目录超过检查范围', 'REMOTE_MODEL_INVALID')
      const member = join(current.path, item.name)
      const actualMember = await realpath(member)
      if (!boundary.some(root => inside(root, actualMember))) throw error('模型目录包含指向批准目录之外的链接', 'REMOTE_PATH_OUTSIDE_ROOTS')
      const info = await stat(actualMember)
      if (info.isDirectory()) stack.push({path:member, depth:current.depth + 1})
      else if (!info.isFile()) throw error('模型目录包含非普通文件', 'REMOTE_MODEL_INVALID')
    }
  }
  return inspectHfDirectory(path)
}

function ggufShardNames(path) {
  const split = GGUF_SHARD.exec(basename(path))
  if (!split) return null
  const count = Number(split[3])
  if (Number(split[2]) !== 1 || count < 1 || count > 128) {
    throw error('请从首个 GGUF 分片启动（最多 128 个）', 'REMOTE_MODEL_INVALID')
  }
  return Array.from({ length: count }, (_, offset) =>
    `${split[1]}-${String(offset + 1).padStart(split[2].length, '0')}-of-${split[3]}${extname(path)}`)
}

function missingGgufShard(filename, index, count) {
  return `远端 GGUF 第 ${index} 片（共 ${count} 片）缺失或不可读，请核对 ${short(filename)}`
}

async function ggufGroup(path, roots) {
  const names = ggufShardNames(path)
  if (!names) {
    const metadata = inspectResourceMetadata(path)
    if (metadata.splitCount > 1) throw error('请使用按标准编号命名的 GGUF 分片', 'REMOTE_MODEL_INVALID')
    return { paths:[path], metadata }
  }
  const paths = []
  for (const [offset, filename] of names.entries()) {
    try { paths.push((await canonical(join(dirname(path), filename), roots, 'file')).path) }
    catch (err) {
      if (err.code !== 'REMOTE_PATH_MISSING') throw err
      throw error(missingGgufShard(filename, offset + 1, names.length), err.code)
    }
  }
  return { paths, metadata:inspectResourceMetadata(path) }
}

function ggufLayoutIssue(entry) {
  try {
    const names = ggufShardNames(entry.path)
    if (!names) return entry.shards?.expected > 1 ? '请使用按标准编号命名的 GGUF 分片' : null
    const paths = new Set(entry.files.flatMap(file => [file.path, ...(file.aliases ?? [])]))
    const missing = names.findIndex(name => !paths.has(join(dirname(entry.path), name)))
    return missing >= 0 ? missingGgufShard(names[missing], missing + 1, names.length) : null
  } catch (err) {
    return err.message
  }
}

function needsEngram(metadata, files) {
  return metadata?.metadata?.['general.architecture'] === 'qwen4exp' && Boolean(metadata.metadata['qwen4exp.ple.ngram_size']) &&
    !files.some(path => inspectResourceMetadata(path).tensors?.some(tensor => tensor.name === ENGRAM_TENSOR))
}

function modelRow(entry, files = []) {
  const format = modelBindingFormat(entry)
  const compatibleBackends = (entry.compatibleBackends ?? []).filter(id => BACKENDS.has(id))
  const layoutIssue = format === 'gguf' && entry.available ? ggufLayoutIssue(entry) : null
  const available = entry.available === true && !layoutIssue && compatibleBackends.length > 0
  return {
    id:entry.id ?? format + '-' + hash(entry.path).slice(0, 24), name:short(entry.name || basename(entry.path)), path:entry.path,
    format, compatibleBackends, available, components:entry.components ?? [],
    contextWindow:entry.nativeContext ?? entry.contextWindow ?? null, bytes:entry.totalBytes ?? entry.bytes ?? null,
    ...(format === 'gguf' && available && needsEngram(inspectResourceMetadata(entry.path), files) ? {requiresEngram:true} : {}),
    reason:available ? null : compatibleBackends.length ? short(layoutIssue ?? entry.error ?? entry.errors?.[0]?.message ?? '模型文件不完整') : '此 agent 版本不支持此模型格式的托管启动',
  }
}

function runtimeBackend(path) {
  const name = basename(path)
  if (name === 'ninfer-serve') return 'ninfer'
  if (['tensorfold', 'tensorfold-native'].includes(name)) return 'tensorfold'
  if (name === 'avalon-server' || name === 'llama-server' && /(?:^|[\/_.-])avalon(?:[\/_.-]|$)/i.test(path)) return 'avalon'
  return name === 'llama-server' ? 'llamacpp' : null
}

function isHostElf(path) {
  try {
    const binary = inspectRuntimeBinary(path)
    return binary.format === 'elf' && binary.architecture === process.arch &&
      binary.platform === process.platform && binary.endianness === endianness()
  } catch { return false }
}

async function collectInventory(modelRoots, runtimeRoots) {
  const state = scanState(), paths = [], snapshots = new Map(), runtimes = [], runtimeKeys = new Set()
  const allowedModels = await walk(modelRoots, state, (path, actual) => {
    if (/\.(gguf|ninfer|basalt|rad)$/i.test(path) && paths.length < MAX_MODELS) paths.push(path)
    else if (/\.(gguf|ninfer|basalt|rad)$/i.test(path)) state.truncated = true
    if (basename(path) === 'config.json' && snapshots.size < MAX_MODELS) snapshots.set(dirname(path), dirname(actual))
    else if (basename(path) === 'config.json') state.truncated = true
  })
  const admitted = []
  for (const path of paths) {
    try {
      if (/\.ninfer$/i.test(path)) {
        const parts = await nativeParts(path, allowedModels)
        if (admitted.length + parts.length >= MAX_VISITS) { state.truncated = true; continue }
        admitted.push(...parts.map(part => part.path))
      }
      admitted.push(path)
    } catch (err) { state.issue(path, err.code, err.message) }
  }
  const report = await scanLibrary({roots:[...new Set(admitted)]})
  const models = report.entries.filter(row => row.kind === 'main').map(row => modelRow(row, row.files.map(file => file.path)))
  for (const row of report.errors) state.issue(row.path, row.code, row.message)
  for (const path of snapshots.keys()) {
    if (models.length >= MAX_MODELS) { state.truncated = true; break }
    try {
      const info = await snapshot(path, allowedModels)
      if (info.recognized && info.kind === 'main') models.push(modelRow(info))
    } catch (err) { state.issue(path, err.code, err.message) }
  }
  await walk(runtimeRoots, state, async (path, actual) => {
    const backendId = runtimeBackend(path)
    if (!backendId) {
      if (['basalt', 'python', 'python3', 'sglang', 'vllm'].includes(basename(path))) state.issue(path, 'REMOTE_BACKEND_UNSUPPORTED', '此 agent 版本未启用此运行时')
      return
    }
    const key = `${backendId}\0${actual}`
    if (runtimeKeys.has(key)) return
    if (runtimes.length >= MAX_RUNTIMES) { state.truncated = true; return }
    runtimeKeys.add(key)
    let available
    try { await access(actual, constants.X_OK); available = isHostElf(actual) } catch { available = false }
    runtimes.push({id:'runtime-' + hash(key).slice(0, 24),name:basename(path),path,backendId,available,
      reason:available ? null : '此运行时需要可执行的本机 ELF 文件'})
  })
  const result = {ok:true,agentVersion:AGENT_VERSION,models,runtimes,issues:state.issues}
  while (Buffer.byteLength(JSON.stringify(result)) > MAX_RESPONSE) {
    state.truncated = true
    if (result.issues.length) result.issues.pop()
    else if (result.models.length) result.models.pop()
    else result.runtimes.pop()
  }
  if (state.truncated) result.truncated = true
  return result
}

export async function remoteInventory({modelRoots = [], runtimeRoots = []}) {
  const models = rootsInput(modelRoots), runtimes = rootsInput(runtimeRoots)
  return new Promise((done, fail) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData:{inventory:true, modelRoots:models, runtimeRoots:runtimes},
      resourceLimits:{maxOldGenerationSizeMb:160}, execArgv:[],
    })
    let settled = false
    const finish = (error, result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      worker.unref()
      void worker.terminate()
      if (error) fail(error)
      else done(result)
    }
    const timer = setTimeout(() => finish(null, {ok:true,agentVersion:AGENT_VERSION,models:[],runtimes:[],issues:[
      {path:'',code:'REMOTE_INVENTORY_TIMEOUT',message:'远程目录扫描超时，请缩小目录范围'},
    ],truncated:true}), SCAN_MS)
    worker.once('message', result => {
      if (result.ok) finish(null, result)
      else finish(error('远程目录扫描失败', result.code ?? 'REMOTE_INVENTORY_FAILED'))
    })
    worker.once('error', () => finish(error('远程目录扫描失败', 'REMOTE_INVENTORY_FAILED')))
    worker.once('exit', () => finish(error('远程目录扫描结束前未返回结果', 'REMOTE_INVENTORY_FAILED')))
  })
}

if (!isMainThread && workerData?.inventory) {
  collectInventory(workerData.modelRoots, workerData.runtimeRoots).then(result => parentPort.postMessage(result),
    err => parentPort.postMessage({ok:false,code:err.code}))
}

function optionsFor(model, backendId, host) {
  if (!plain(model.options ?? {}) || !plain(model.env ?? {}) || !Array.isArray(model.extraArgs ?? [])) throw error('远程模型调优设置无效')
  if (model.connectMode === 'endpoint' || model.rpcNodeIds?.length || Object.keys(model.env ?? {}).length || model.extraArgs?.length) {
    throw error('隧道托管启动使用受管环境与单机参数', 'REMOTE_OPTION_UNSUPPORTED')
  }
  const input = {...model.options}
  if (input.host !== undefined && input.host !== host) throw error('远程隧道只允许与所选地址族匹配的环回地址', 'REMOTE_LOOPBACK_REQUIRED')
  delete input.host
  if (input.offline === true && isLlamaBackend(backendId)) delete input.offline
  const allow = new Set(remoteTuningKeys(backendId))
  for (const [key, value] of Object.entries(input)) {
    if (!allow.has(key)) throw error('选项不支持远程托管启动', 'REMOTE_OPTION_UNSUPPORTED')
    if (typeof value === 'string' && !/^[a-zA-Z0-9][a-zA-Z0-9_.,+-]{0,127}$/.test(value)) {
      throw error('远程调优参数含有无效文字', 'REMOTE_OPTION_UNSUPPORTED')
    }
  }
  if (input['device-profile'] === 'calibrate') throw error('远程托管启动不运行设备校准', 'REMOTE_OPTION_UNSUPPORTED')
  try { validateOptions(input, backendId) }
  catch (err) { throw error('远程调优参数的类型、数值范围或选项值无效', err.code) }
  return Object.fromEntries(Object.entries(input).sort(([a], [b]) => a.localeCompare(b)))
}

export async function managedBinding(request) {
  const model = request.model
  if (!plain(model) || typeof model.id !== 'string' || !/^[a-z0-9][a-z0-9_.-]{0,127}$/.test(model.id)) throw error('无效本机模型标识')
  const backendId = model.engineType ?? 'ninfer'
  if (!BACKENDS.has(backendId)) throw error('所选后端不支持远程托管启动', 'REMOTE_BACKEND_UNSUPPORTED')
  if (!Number.isInteger(model.port) || model.port < 1024 || model.port > 65535) throw error('模型端口需要 1024–65535')
  const preview = request.action === 'preview-tunnel'
  const apiKey = request.apiKey
  if (preview) {
    if (apiKey !== undefined) throw error('远程启动预览不接受认证密钥')
  } else if (typeof apiKey !== 'string' || !/^[A-Za-z0-9_-]{24,256}$/.test(apiKey)) {
    throw error('远程隧道需要专用认证密钥', 'REMOTE_KEY_REQUIRED')
  }
  const family = checkedAddressFamily(request.addressFamily)
  const host = family === 'ipv6' || family === 'auto' && model.options?.host === '::1' ? '::1' : '127.0.0.1'
  const options = optionsFor(model, backendId, host)
  const modelRoots = await canonicalRoots(request.modelRoots)
  const runtimeRoots = await canonicalRoots(request.runtimeRoots)
  const modelType = backendId === 'tensorfold' ? 'directory' : 'file'
  const runtime = await canonical(request.enginePath, runtimeRoots.actual, 'file', runtimeRoots.lexical)
  const artifact = await canonical(model.artifactPath || model.modelPath || model.sourcePath, modelRoots.actual, modelType, modelRoots.lexical)
  const draft = model.draftPath ? await canonical(model.draftPath, modelRoots.actual, modelType, modelRoots.lexical) : null
  const engram = model.engramPath ? await canonical(model.engramPath, modelRoots.actual, 'file', modelRoots.lexical) : null
  const binding = {
    id:model.id, backendId, host, port:model.port, runtime, artifact, draft, engram, options, modelRoots:modelRoots.actual,
    registeredContext:model.contextWindow,
  }
  if (preview) return binding
  const authHash = hash(apiKey)
  const paths = [runtime, artifact, draft, engram].map(entry => entry ? [entry.path, entry.actual] : null)
  // Preserve the existing IPv6 process identity across agent upgrades. A
  // different listener must never adopt the process from the other family.
  const bindingHash = hash(JSON.stringify([model.id, backendId, model.port, paths, options, authHash, ...(host === '::1' ? [] : [host])]))
  return {...binding, apiKey, authHash, bindingHash}
}

function validateRegisteredContext({ backendId, options, registeredContext }, nativeContext) {
  if (!Number.isSafeInteger(nativeContext) || nativeContext < 1 || !Number.isSafeInteger(registeredContext) || registeredContext <= nativeContext) return
  const llama = isLlamaBackend(backendId)
  // A multi-slot llama.cpp context is a shared KV budget.
  if (llama && (options.parallel ?? 1) !== 1) return
  const key = remoteContextKey(backendId)
  const requested = options[key]
  if (!Number.isSafeInteger(requested) || requested <= nativeContext || requested > registeredContext) return
  throw error(`远端模型当前上下文上限为 ${nativeContext} token，请将 --${key} 从 ${requested} 调低后重试`, 'REMOTE_CONTEXT_EXCEEDS_MODEL')
}

async function validateAssets(binding) {
  const {backendId, artifact, draft, engram, options, modelRoots} = binding
  const roots = modelRoots?.length ? modelRoots : [dirname(artifact.actual)]
  if (isLlamaBackend(backendId)) {
    const group = await ggufGroup(artifact.path, roots)
    const report = await scanLibrary({roots:group.paths})
    const main = report.entries.find(entry => entry.path === artifact.path || entry.realPath === artifact.actual)
    if (!main?.available || main.kind !== 'main' || main.format !== 'gguf') throw error('远程主模型不是完整的 GGUF', 'REMOTE_MODEL_INVALID')
    validateRegisteredContext(binding, main.nativeContext)
    const required = needsEngram(group.metadata, group.paths)
    if (required && !engram) throw error('Qwen4 GGUF 需要单独的 Engram GGUF', 'ENGRAM_REQUIRED')
    if (engram) {
      const table = inspectResourceMetadata(engram.path)
      const tensor = table.tensors?.find(row => row.name === ENGRAM_TENSOR)
      const width = group.metadata.metadata?.['qwen4exp.embedding_length_per_layer_input']
      if (!required || engram.path.includes(',') || !table.available || table.format !== 'gguf' || tensor?.shape.length !== 2 ||
          width && tensor.shape[0] !== width || table.tensors.some(row => !ENGRAM_TENSORS.has(row.name))) {
        throw error('Engram 与主模型不匹配', 'ENGRAM_INCOMPATIBLE')
      }
    }
    const needsDraft = /(?:^|,)draft-(?:dflash2?|dspark|simple|eagle3|lilicorr)(?:,|$)/.test(options['spec-type'] ?? '')
    if (needsDraft && !draft) throw error('推测解码需要明确的本机草稿', 'DRAFT_NOT_READY')
    if (draft) {
      const candidate = inspectResourceMetadata(draft.path)
      if (!needsDraft || !candidate.available || candidate.format !== 'gguf' || candidate.splitCount > 1 ||
          !candidate.tensors?.some(row => !ENGRAM_TENSORS.has(row.name)) || draft.actual === artifact.actual) {
        throw error('草稿 GGUF 未通过检查或与推测模式不匹配', 'DRAFT_NOT_READY')
      }
    }
    return
  }
  if (engram) throw error('所选远程后端不接受单独 Engram', 'ENGRAM_INCOMPATIBLE')
  if (backendId === 'ninfer') {
    if (draft) throw error('远程 NInfer 使用产物内的草稿组件', 'DRAFT_NOT_READY')
    await nativeParts(artifact.path, roots)
    const info = inspectResourceMetadata(artifact.path)
    if (!info.available || info.format !== 'ninfer') throw error('远程 NInfer 模型文件不完整', 'REMOTE_MODEL_INVALID')
    validateRegisteredContext(binding, info.config?.max_position_embeddings)
    for (const required of [options.spec, options.vision ? 'vision' : null].filter(Boolean)) {
      if (!Object.hasOwn(info.components ?? {}, required)) throw error('NInfer 模型缺少所选组件', 'REMOTE_MODEL_INVALID')
    }
    return
  }
  const candidate = await snapshot(artifact.path, modelRoots)
  if (!candidate.available || candidate.kind !== 'main' || !['mlx','exl3'].includes(modelBindingFormat(candidate))) {
    throw error('TensorFold 需要完整的本机 MLX 或 EXL3 目录', 'REMOTE_MODEL_INVALID')
  }
  validateRegisteredContext(binding, candidate.nativeContext)
  if (draft) {
    const companion = await snapshot(draft.path, modelRoots)
    if (!companion.available || companion.kind !== 'draft' || draft.actual === artifact.actual || options['no-drafts']) {
      throw error('TensorFold 草稿目录未通过检查', 'DRAFT_NOT_READY')
    }
  }
}

function managedControls(binding, backend) {
  const controls = { [backend.modelIdFlag]:binding.id, host:binding.host, port:String(binding.port), 'api-key':MANAGED_KEY }
  if (isLlamaBackend(backend.id)) {
    Object.assign(controls, { offline:true, 'spec-draft-model':binding.draft?.path, ple:binding.engram?.path })
  }
  if (backend.id === 'tensorfold') {
    Object.assign(controls, { 'no-update-check':true, drafter:binding.draft?.path ?? 'none' })
  }
  return controls
}

function optionsFromScript(script, binding, backend, controls) {
  const allow = new Set(remoteTuningKeys(backend.id))
  const aliasKeys = new Map()
  const parameters = []
  for (const row of backend.parameters) {
    if (!allow.has(row.key)) continue
    parameters.push(row)
    for (const key of TUNING_ALIASES[row.key] ?? []) {
      parameters.push({...row, key})
      aliasKeys.set(key, row.key)
    }
  }
  let parsed
  try {
    parsed = parseLaunchArguments(script, {
      backend:{...backend, parameters}, model:binding, runtime:{path:binding.runtime.path}, bindings:controls,
    })
  } catch (err) {
    // Parser diagnostics can include text from an edited flag. Return a safe message instead.
    const messages = {
      LAUNCH_EXECUTABLE_MISMATCH:'远程启动脚本必须使用已登记的运行时路径',
      MANAGED_LAUNCH_ARGUMENT:'请保留远程启动脚本中的受管参数与原值',
    }
    throw error(messages[err.code] ?? '远程启动脚本格式或参数无效', err.code ?? 'INVALID_LAUNCH_SCRIPT')
  }
  if (parsed.modelPath !== binding.artifact.path) throw error('远程启动脚本必须使用已登记的主模型路径', 'MANAGED_LAUNCH_ARGUMENT')
  if (parsed.extraArgs.length) throw error('远程启动脚本只接受已知的调优选项', 'REMOTE_OPTION_UNSUPPORTED')
  const edited = {}
  for (const [key, value] of Object.entries(parsed.options)) {
    const name = aliasKeys.get(key) ?? key
    if (Object.hasOwn(edited, name)) throw error('远程调优选项不能重复设置', 'INVALID_LAUNCH_SCRIPT')
    edited[name] = value
  }
  const inactive = Object.fromEntries(Object.entries(binding.options).filter(([, value]) => !activeOption(value)))
  return optionsFor({options:{...inactive, ...edited}}, backend.id, binding.host)
}

const CONTROL_ALIASES = { 'spec-draft-model':['model-draft'], ple:['shard'] }

export async function managedCommand(binding, {script} = {}) {
  const backend = backendFor(binding.backendId)
  const controls = managedControls(binding, backend)
  const options = script === undefined ? binding.options : optionsFromScript(script, binding, backend, controls)
  await validateAssets({...binding, options})
  if (await realpath(binding.runtime.path).catch(() => null) !== binding.runtime.actual || !isHostElf(binding.runtime.actual)) {
    throw error('隧道托管启动需要已安装的本机 ELF 引擎', 'REMOTE_RUNTIME_UNSUPPORTED')
  }
  const registry = new RuntimeManager({store:{value:{models:[],runtimes:[]},update(){ throw new Error('Read-only validation') }},timeoutMs:2500,maxOutputBytes:256*1024})
  const checked = await registry.inspect({backendId:binding.backendId,path:binding.runtime.path})
  if (checked.status !== 'ready' || checked.path !== binding.runtime.path || checked.file?.realPath !== binding.runtime.actual || checked.binary?.format !== 'elf') {
    throw error('所选远程运行时未通过服务 CLI 验证', checked.validationError?.code ?? 'REMOTE_RUNTIME_NOT_READY')
  }
  const runtime = registry.resolveInspected(checked)
  const flags = new Set(runtime.flags)
  const args = []
  if (backend.launchSubcommand) args.push(backend.launchSubcommand)
  if (backend.modelFlag) args.push('--' + backend.modelFlag)
  args.push(binding.artifact.path)
  for (const [key, value] of Object.entries(controls)) {
    if (value === undefined) continue
    const flag = [key, ...(CONTROL_ALIASES[key] ?? [])].find(candidate => flags.has(candidate))
    if (!flag) throw error(`远程运行时未报告受管选项 --${key}`, 'REMOTE_RUNTIME_NOT_READY')
    args.push('--' + flag)
    if (value !== true) args.push(value)
    if (key === 'ple') {
      if (!flags.has('override-tensor')) throw error('所选 llama.cpp 运行时不支持 Engram', 'REMOTE_RUNTIME_NOT_READY')
      args.push('--override-tensor', ENGRAM_CPU_OVERRIDE)
    }
  }
  const keyIndex = args.indexOf('--api-key') + 1
  const useKeyFile = isLlamaBackend(backend.id) && flags.has('api-key-file')
  for (const [key, value] of Object.entries(options)) {
    if (!activeOption(value)) continue
    const flag = [key, ...(TUNING_ALIASES[key] ?? [])].find(candidate => flags.has(candidate))
    if (!flag) throw error(`远程运行时未报告 --${key}`, 'REMOTE_OPTION_UNSUPPORTED')
    args.push('--' + flag)
    if (value !== true) args.push(String(value))
  }
  const env = offlineEnvironment({PATH:process.env.PATH, LANG:process.env.LANG, LD_LIBRARY_PATH:runtime.env.LD_LIBRARY_PATH})
  if (backend.id === 'tensorfold') {
    env.TENSORFOLD_NO_LIVE = '1'
    env.TENSORFOLD_NO_UPDATE_CHECK = '1'
  }
  return {file:runtime.path,args,options,keyIndex,useKeyFile,env,expected:runtime.file.realPath,executableIdentity:runtime.file}
}
