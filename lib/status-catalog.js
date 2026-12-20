import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { inspectArtifact } from './artifact.js'
import { isEndpoint, isLlamaBackend } from './backends.js'
import { ggufShardPaths, inspectNumberedGguf, inspectBasaltArtifact, inspectHfDirectory, inspectRadianceArtifact } from './library.js'
import { inspectResourceMetadata } from './resources.js'
import { RuntimeManager } from './runtimes.js'
import { runtimeParameterExtras } from './runtime-parameters.js'

const primaryPath = model => model.artifactPath || model.modelPath || model.sourcePath
const local = model => model && !isEndpoint(model) && !model.remoteBinding && (model.nodeId ?? 'local') === 'local'
const text = value => typeof value === 'string' ? value : undefined
const scalar = value => Number.isFinite(value) ? value : text(value)
const list = values => Array.isArray(values) ? values.map(scalar) : undefined

// Keep the worker boundary narrow. Notably this is NOT a cloned model, library
// entry, runtime record, environment, remote binding, or launch preset.
export function artifactInput(model, library, byPath) {
  const path = primaryPath(model), candidate = path ? resolve(path) : ''
  const entry = byPath ? byPath.get(candidate) : library.entries.find(item => item.path === candidate || item.realPath === candidate || item.aliases?.includes(candidate))
  const shards = entry?.shards
  return {
    path, engineType:model.engineType, name:text(model.name), contextWindow:scalar(model.contextWindow ?? model.options?.['max-context']),
    entry:entry && {
      format:text(entry.format), available:entry.available === true, kind:text(entry.kind), name:text(entry.name), totalBytes:scalar(entry.totalBytes),
      nativeContext:scalar(entry.nativeContext), architecture:text(entry.architecture), components:list(entry.components),
      shards:shards && {expected:scalar(shards.expected), present:scalar(shards.present), missing:list(shards.missing),
        duplicates:list(shards.duplicates), complete:shards.complete === true},
      files:entry.files?.map(file => text(file.path)), error:text(entry.errors?.[0]?.message),
    },
  }
}

// Also used synchronously by launch / import / validation. The worker never
// writes into the authoritative manager's metadata cache.
export function inspectLocalArtifact({path, engineType, name, contextWindow, entry}, cache) {
  const hf = () => {
    const info = inspectHfDirectory(path)
    if (info.kind !== 'main') return {...info, available:false, error:'请选择包含主模型权重的 Hugging Face 目录'}
    if (info.available && !info.compatibleBackends.includes(engineType)) {
      return {...info, available:false, error:`${info.bindingFormat} 权重与所选后端不匹配`}
    }
    return info
  }
  if (['sglang','vllm','tensorfold'].includes(engineType)) return hf()
  if (engineType === 'radiance') {
    try { if (statSync(path).isDirectory()) return hf() } catch {}
    if (entry?.format === 'rad' || (entry?.format !== 'gguf' && inspectResourceMetadata(path).format !== 'gguf')) return inspectRadianceArtifact(path)
  }
  const gguf = isLlamaBackend(engineType) || engineType === 'radiance'
  let numberedPaths
  try {
    if (gguf) numberedPaths = ggufShardPaths(path ? resolve(path) : '')
  } catch {
    return { available:false, error:'无法读取 GGUF 分片所在目录', components:[] }
  }
  const files = numberedPaths ?? (entry?.files?.length ? entry.files : [path])
  let missing = false
  const signature = files.map(file => {
    try {
      const stat = statSync(file)
      return `${file}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
    } catch {
      missing = true
      return `${file}:absent`
    }
  }).join('|')
  const key = `${engineType}:${signature}:${entry?.available}:${entry?.kind}`
  if (cache.has(key)) return cache.get(key)
  let info
  if (gguf) {
    const group = numberedPaths ? inspectNumberedGguf(numberedPaths) : entry
    const metadata = inspectResourceMetadata(numberedPaths ? group.path : path)
    const architecture = metadata.metadata?.['general.architecture']
    const mtp = Number(metadata.metadata?.[`${architecture}.nextn_predict_layers`] ?? 0) > 0
    const main = metadata.format === 'gguf' && (group ? group.kind === 'main' :
      metadata.tensors?.some(tensor => !['per_layer_token_embd.weight', 'per_layer_token_embd.scale'].includes(tensor.name)) &&
      !['adapter', 'lora', 'projector', 'mmproj'].includes(metadata.metadata?.['general.type']) &&
      !['clip', 'siglip', 'mmproj', 'projector', 'vision_encoder'].includes(architecture))
    const ungrouped = !group && metadata.splitCount > 1
    const available = Boolean(main && metadata.available && !missing && !ungrouped && (!group || group.available))
    const error = (numberedPaths ? group.errors?.[0]?.message : entry?.error) ?? (missing ? '模型文件或分片已缺失' : metadata.error) ??
      (ungrouped ? '请先扫描包含整组 GGUF 分片的目录' : !main ? '需要完整的主模型 GGUF 文件' : undefined)
    info = {
      available, error, bytes:group?.totalBytes ?? metadata.diskBytes,
      components:group?.components?.length ? group.components : mtp ? ['text', 'mtp'] : ['text'],
      contextWindow:group?.nativeContext ?? metadata.config?.max_position_embeddings ?? 262144,
      name:group?.name ?? metadata.metadata?.['general.name'] ?? name,
      modelConfig:metadata.config, architecture:group?.architecture ?? metadata.config?.model_type,
      shards:group?.shards ?? null, compatibility:'unverified',
      ...(numberedPaths && {firstShardPath:group.path, files:group.files}),
    }
  } else if (engineType === 'basalt') {
    const pack = inspectBasaltArtifact(path)
    info = {components:[],...pack,bytes:pack.diskBytes,name:name || basename(path || ''),contextWindow:contextWindow ?? 262144}
  } else info = inspectArtifact(path)
  cache.set(key,info)
  if (cache.size > 256) cache.delete(cache.keys().next().value)
  return info
}

export function profileReferences(path) {
  const refs = [resolve(path)]
  try {
    refs.push(realpathSync(path))
    const stat = statSync(path, {bigint:true})
    if (stat.isFile() && stat.ino > 0n) refs.push(`${stat.dev}:${stat.ino}`)
  } catch { /* retain the configured path for missing archives */ }
  return new Set(refs)
}

export function executable(path) {
  if (!path) return false
  try { accessSync(path, constants.X_OK); return statSync(path).isFile() } catch { return false }
}

function signature(file) {
  if (!file) return
  return {realPath:text(file.realPath),device:scalar(file.device),inode:scalar(file.inode),
    size:scalar(file.size),mtimeMs:scalar(file.mtimeMs),ctimeMs:scalar(file.ctimeMs)}
}

function runtimeFiles({id, backendId, path, status, file, moduleFile, libDirs, env}) {
  return {id,backendId,path,status,file:signature(file),moduleFile:signature(moduleFile),libDirs,
    python:backendId === 'basalt' ? env?.BASALT_PYTHON : undefined}
}

// The file part of one display snapshot. Never execute a binary or invoke a
// probe; reuse the registry's exact file and library-directory checks.
export function inspectCatalog({artifacts, paths, defaults, profiles, runtimes}) {
  const cache = new Map(), results = new Map()
  const registry = new RuntimeManager({store:{value:{models:[]}, update(){ throw new Error('Read-only registry') }}})
  return {
    artifacts:artifacts.map(input => {
      const key = JSON.stringify([input.engineType, input.path])
      if (!results.has(key)) results.set(key, inspectLocalArtifact(input, cache))
      return results.get(key)
    }),
    existing:new Set([...paths].filter(path => path && existsSync(path))),
    executables:new Set(defaults.filter(executable)),
    references:new Map([...profiles].map(path => [path,profileReferences(path)])),
    checks:runtimes.map(({python,...files}) => {
      const dto = registry.dto({...files, env:{BASALT_PYTHON:python}})
      return {
        status:dto.status,
        ...(dto.validationError && {validationError:dto.validationError}),
        ...(dto.resolvedLibDirs && {resolvedLibDirs:dto.resolvedLibDirs}),
      }
    }),
  }
}

function profilePaths(config) {
  const profiles = new Set()
  for (const model of [...config.models,...(config.archivedModels ?? [])]) if (local(model) && primaryPath(model)) profiles.add(primaryPath(model))
  return profiles
}

// A direct library read needs path aliases and runtime availability, not
// weight headers, draft files or the flags of unrelated manual binaries.
export async function libraryCatalog(manager) {
  const {config} = manager, {settings,runtimes = []} = config
  const {references,executables,checks} = await manager.resourcePool.run('library',{
    artifacts:[], paths:[], defaults:[settings.enginePath,settings.llamaEnginePath],
    profiles:profilePaths(config), runtimes:runtimes.map(runtimeFiles),
  })
  return {references,executables,runtimes:runtimes.map(({id,backendId,path},i)=>({id,backendId,path,status:checks[i].status}))}
}

export async function statusCatalog(manager, loaded) {
  const {config,library} = manager, {models,settings} = config
  const defaults = [settings.enginePath,settings.llamaEnginePath]
  const paths = new Set([...defaults,settings.rpcEnginePath])
  const profiles = library.entries.length ? profilePaths(config) : new Set()
  const localModels = [...new Set([...models,...loaded].filter(local))]
  const manual = new Set()
  for (const model of models) {
    if (!model.remoteBinding) { paths.add(model.sourcePath); paths.add(model.draftPath) }
    if (local(model)) {
      paths.add(model.enginePath)
      if (!model.engineRuntimeId && manager.manualRuntimes.size) {
        const checked = manager.manualRuntimes.get(manager.runtimeKey(model))
        if (checked) manual.add(checked)
      }
      paths.add(model.engramPath)
      if (Array.isArray(model.engramChoices)) for (const choice of model.engramChoices) paths.add(choice?.path)
    }
  }
  const byPath = localModels.length > 1 ? new Map() : null
  for (const entry of library.entries) {
    if (entry.available && entry.components?.includes('engram')) paths.add(entry.path)
    // Preserve Array.find's first match even for ambiguous aliases.
    if (byPath) for (const path of [entry.path,entry.realPath,...(Array.isArray(entry.aliases) ? entry.aliases : [])]) {
      if (typeof path === 'string' && !byPath.has(path)) byPath.set(path,entry)
    }
  }
  const records = config.runtimes ?? [], all = [...records,...manual]
  for (const runtime of all) paths.add(runtime.path)
  const input = {artifacts:localModels.map(model => artifactInput(model,library,byPath)),paths:[...paths].filter(path => text(path)),
    defaults,profiles,runtimes:all.map(runtimeFiles)}
  const {artifacts,checks,...files} = await manager.resourcePool.run('catalog',input)
  const checked = all.map(({helpText,...record},i) => ({...record,...checks[i],
    parameterExtras:runtimeParameterExtras(all[i], checks[i].status),
    boundModelIds:models.filter(model => model.engineRuntimeId === record.id).map(model => model.id)}))
  return {
    ...files, artifacts:new Map(localModels.map((model,i) => [model,artifacts[i]])),
    runtimes:checked.slice(0,records.length), manual:new Map([...manual].map((record,i) => [record,checked[records.length+i]])),
  }
}
