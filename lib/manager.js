import { EventEmitter } from 'node:events'
import { execFile, spawn } from 'node:child_process'
import { createHmac, randomUUID } from 'node:crypto'
import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, statSync, appendFileSync, writeFileSync, renameSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, dirname, resolve, basename, isAbsolute } from 'node:path'
import { freemem, totalmem, arch } from 'node:os'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual, promisify } from 'node:util'
import { ConfigStore, ConfigError, DEFAULT_OPTIONS, LLAMA_DEFAULT_OPTIONS, LLAMA_SCHEMA, SCHEMA, validateModel, validateOptions, validateSettings } from './config.js'
import { validateRPCEndpoint } from './cluster.js'
import { inspectResourceMetadata } from './resources.js'
import { artifactInput, inspectLocalArtifact, executable, profileReferences, statusCatalog, libraryCatalog } from './status-catalog.js'
import { ResourcePool, resourceInput, planResources } from './resource-pool.js'
import { backendCandidatesFor, modelBindingFormat, scanLibrary, ggufShardPaths, inspectBasaltArtifact, inspectHfDirectory, pruneDeletedLibraryFiles } from './library.js'
import { mergeRuntimeEnvironment, RuntimeManager } from './runtimes.js'
import { detectHardware, parseMeminfo } from './hardware.js'
import { BACKENDS, ENGRAM_CPU_OVERRIDE, OPENAI_ENDPOINT_BACKEND, backendFor, backendSchemas, normalizeBaseUrl, isEndpoint, isLlamaBackend, servedModelId, offlineEnvironment, validateExtraArguments } from './backends.js'
import { LAUNCH_PATCH_FIELDS, MANAGED_KEY, MAX_PRESETS, formatLaunchScript, launchError, parseLaunchArguments, presetName } from './launch-script.js'
import { apiNodeModel, checkPresetVersion, connectionModel, connectionPatch, connectionTarget, selectedPreset, stalePreset } from './model-presets.js'
import { prepareAutoLaunch, usesExternalDraft } from './auto-launch.js'
import { instanceDraft, preflightInstance } from './instance-copy.js'
import { bindRPCPlan, rpcLaunchGuard } from './rpc-plan.js'
import { parseLaunchHistory } from './launch-history.js'
import { releaseEngineKey } from './engine-auth.js'
import { processBirth, spawnLocalEngine, stopLocalEngine } from './engine-process.js'
import { remoteTuningKeys } from './remote-bindings.js'
import { resolveManagedDirectory } from './managed-storage.js'
import { ContextLaneReservations, reserveRequestContext } from './context-lanes.js'
import { applyDeviceBinding, assertBoundGpus, validateDeviceBinding, verifyLlamaDevices } from './device-binding.js'
import { applyDeploymentModelDefaults, deploymentRecipeDefaults, isDeploymentEndpoint, readEndpointModelDefaults } from './deployment-model-defaults.js'

const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]/g
const MAX_LOGS = 700
const REMOTE_PROCESS_TIMEOUT_MS = 3000
const REMOTE_START_PROCESS_INTERVAL_MS = 2000
const REMOTE_HTTP_PROBE_TIMEOUT_MS = 2000
export class RuntimeError extends Error {
  constructor(message, code='NINFER_RUNTIME', status=503){super(message);this.code=code;this.status=status;this.failure={message,code,status}}
}
function localHost(host){return host==='::'?'::1':host==='0.0.0.0'?'127.0.0.1':host??'127.0.0.1'}
export function endpointFor(model){if(isEndpoint(model))return normalizeBaseUrl(model.baseUrl);const host=localHost(model.options?.host);return `http://${host.includes(':')?'['+host+']':host}:${model.port}`}
function apiKeyFor(model, gatewayKey) {
  if (isEndpoint(model)) return model.apiKey ?? ''
  const configured = model.apiKey || model.options?.['api-key']
  if (configured && configured !== gatewayKey) return configured
  return createHmac('sha256', gatewayKey)
    .update(JSON.stringify(['localinfer-local-engine', model.id, model.port]))
    .digest('hex')
}
function presetSummaries(model) {
  const connection = connectionModel(model)
  return (model.launchPresets ?? []).filter(row => (row.kind === 'connection') === connection).map(({name,updatedAt})=>({name,updatedAt}))
}
function publicModel(model){
  if(!model)return null
  const { launchPresets, recipeLock, ...other } = model
  const result=structuredClone(other)
  result.hasApiKey=Boolean(result.apiKey||result.options?.['api-key'])
  delete result.apiKey
  if(result.options)delete result.options['api-key']
  delete result.remoteBinding
  delete result.rpcPlan
  return {...result, ...(model.remoteBinding ? {remoteManaged:true, remoteTuningKeys:remoteTuningKeys(model.engineType)} : {}), engramPath:model.engramPath??'',launchScript:model.launchScript??null,launchPresets:presetSummaries(model)}
}
function frozenSnapshot(value){const result=structuredClone(value);const freeze=object=>{if(object&&typeof object==='object'&&!Object.isFrozen(object)){for(const child of Object.values(object))freeze(child);Object.freeze(object)}return object};return freeze(result)}
function modelDefaults(backendId){return backendId==='ninfer'?{...DEFAULT_OPTIONS}:backendId==='llamacpp'||backendId==='avalon'?{...LLAMA_DEFAULT_OPTIONS}:{...backendFor(backendId).defaults}}

export function initialGgufOptions(nativeContext, flags) {
  const supports = key => !flags?.length || flags.includes(key)
  const context = Number.isSafeInteger(nativeContext) && nativeContext > 0 ? Math.min(4096, nativeContext) : 4096
  const options = {}
  if (context >= 128 && supports('ctx-size')) options['ctx-size'] = context
  if (supports('parallel')) options.parallel = 1
  if (supports('n-gpu-layers') || supports('gpu-layers')) options['n-gpu-layers'] = 0
  if (flags?.includes('device')) options.device = 'none'
  if (flags?.includes('offline')) options.offline = true
  if (flags?.includes('no-webui')) options['no-webui'] = true
  return options
}
const redact = text => text.replace(/(--api-key(?:\s+|=))\S+/g,'$1[hidden]').replace(/Bearer\s+[A-Za-z0-9_.-]+/gi,'Bearer [hidden]')
const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const primaryModelPath = model => model.artifactPath || model.modelPath || model.sourcePath
// Keep the file-library badge consistent with the client's single-node view.
const distributed = model => Boolean(model.deploymentId || model.nodeId?.startsWith('deployment-') ||
  model.rpcNodeIds?.some(Boolean) || typeof model.options?.rpc === 'string' && model.options.rpc.split(',').some(row => row.trim()) ||
  new Set(model.nodeIds?.filter(Boolean)).size > 1)

function useFirstGgufShard(model, firstShardPath) {
  const selected = primaryModelPath(model)
  if (!firstShardPath || selected === firstShardPath) return
  model.artifactPath = firstShardPath
  if (model.modelPath === selected) model.modelPath = firstShardPath
  if (model.sourcePath === selected) model.sourcePath = firstShardPath
}

const isActiveOption = value => value !== undefined && value !== null && value !== false && value !== ''
const ENGRAM_TENSOR = 'per_layer_token_embd.weight'
const TRANSPORT_FIELDS = ['nodeId','remoteModelId','connectMode','baseUrl']
const staleGpu = gpu => ({...gpu, measurementStale:true, memoryUsedBytes:null, memoryAvailableBytes:null,
  memoryFreeBytes:null, powerWatts:null, utilization:null, temperature:null})

function sameEndpointConnection(a, b) {
  return isEndpoint(a) && isEndpoint(b) && a.baseUrl === b.baseUrl && a.remoteModelId === b.remoteModelId &&
    (a.apiKey ?? '') === (b.apiKey ?? '') && (a.engineType ?? 'ninfer') === (b.engineType ?? 'ninfer')
}

function activity(models) {
  const activeModelIds = models.filter(row => row.status === 'running' || row.status === 'starting').map(row => row.id)
  return {activeModelIds, activeModelId:activeModelIds[0] ?? null, runningCount:models.filter(row => row.status === 'running').length}
}

function configuredModelPorts({ models, archivedModels = [], settings }) {
  return new Set([settings.routerPort, ...models.map(model => model.port), ...archivedModels.map(model => model.port)])
}

function probePort(host, port) {
  return new Promise((resolve, reject) => {
    const server = createServer(socket => socket.destroy())
    server.once('error', reject)
    server.listen({ host, port, ...(host === '::1' ? { ipv6Only: true } : {}) }, () => {
      const assigned = server.address().port
      server.close(error => error ? reject(error) : resolve(assigned))
    })
  })
}
export async function requireFreePort(model) {
  const endpoint = new URL(endpointFor(model))
  if (Number(endpoint.port) !== model.port || model.port < 1024) throw new ConfigError('端口必须在 1024–65535 之间')
  try { await probePort(localHost(model.options.host), model.port) }
  catch { throw new RuntimeError(`端口 ${model.port} 已被其他服务使用`, 'PORT_BUSY', 409) }
}
function unownedProcess() {
  return new RuntimeError('无法确认当前进程由本次 LocalInfer 会话启动，未停止该进程', 'MODEL_NOT_OWNED', 409)
}
function revalidatedPreset(preset, script, patch) {
  if (script !== preset.script || Object.keys(preset.patch).some(key => key !== 'enabled' && !isDeepStrictEqual(patch[key], preset.patch[key]))) {
    throw launchError('预设与当前验证后的启动计划不一致，请重新预览并保存', 'LAUNCH_PRESET_STALE', 409)
  }
}
async function endpointPayload(response){
  const limit=2*1024*1024,chunks=[];let bytes=0
  if(response.body){for await(const chunk of response.body){bytes+=chunk.byteLength;if(bytes>limit)throw new Error('Model catalog exceeds 2 MiB');chunks.push(Buffer.from(chunk))}return JSON.parse(Buffer.concat(chunks).toString('utf8'))}
  const text=await response.text();if(Buffer.byteLength(text)>limit)throw new Error('Model catalog exceeds 2 MiB');return JSON.parse(text)
}
export class NinferManager extends EventEmitter {
  constructor({store=new ConfigStore(),fetchImpl=fetch,hardwareProbe=detectHardware,llamaDeviceProbe=promisify(execFile),prepareBasaltModel}={}){
    super();this.store=store;this.fetch=fetchImpl;this.hardwareProbe=hardwareProbe;this.hardwareProfile=null;this.hardwareProfileAt=0;this.hardwareProfilePromise=null;this.llamaSchema=LLAMA_SCHEMA;this.runtimes=new RuntimeManager({store});this.library={entries:[],files:[],errors:[],roots:[],totals:{},scannedAt:null,complete:true};this.scanPromise=null;this.runtime=new Map();this.tail=[];this.closed=false;this.queue=Promise.resolve();this.hardware=null;this.hardwareAt=0;this.scanAt=0;this.artifactCache=new Map();this.conversions=new Map();this.manualRuntimes=new Map();this.endpointRefreshes=new WeakMap();this.endpointChecks=new Map();this.ownedChildren=new WeakMap()
    this.remoteProcessChecks = new WeakMap()
    this.loadedPresets = new WeakMap()
    this.automaticLaunches = new WeakSet()
    this.lastAvailability = new WeakMap()
    this.resourcePool = new ResourcePool()
    this.ownedTunnels = new WeakMap()
    this.presetCommits = new Set()
    this.presetClock = 0
    this.llamaDeviceProbe = llamaDeviceProbe
    this.prepareBasaltModel=prepareBasaltModel
    this.logDir=join(store.dataDir,'logs');mkdirSync(this.logDir,{recursive:true,mode:0o700})
    try{const cached=JSON.parse(readFileSync(join(store.dataDir,'library.json'),'utf8'));if(Array.isArray(cached.entries)&&cached.entries.every(entry=>typeof entry.path==='string'&&Array.isArray(entry.files))&&Array.isArray(cached.files)&&Array.isArray(cached.errors)&&Array.isArray(cached.roots))this.library=cached}catch{}
    this.idleTimer=setInterval(()=>this.checkIdle(),10000);this.idleTimer.unref()
  }
  get config(){return this.store.value}
  model(id){const model=this.config.models.find(m=>m.id===id);if(!model)throw new RuntimeError(`没有模型 ${id}`,'UNKNOWN_MODEL',404);return model}
  enginePathFor(model){
    if(model.engineRuntimeId)return this.runtimes.get(model.engineRuntimeId).path
    if(model.enginePath)return model.enginePath
    if(model.engineType==='llamacpp')return this.config.settings.llamaEnginePath||''
    if(!model.engineType||model.engineType==='ninfer')return this.config.settings.enginePath
    return ''
  }
  runtimeKey(model){return JSON.stringify([model.engineType??'ninfer',this.enginePathFor(model),model.env])}
  resolvedRuntimeFor(model,options){
    const runtime = this.#resolveRuntime(model,options)
    validateDeviceBinding(model,runtime)
    return runtime
  }
  #resolveRuntime(model,{launch=false,inventory}={}){
    if (launch) inventory = undefined // display snapshots are never launch credentials
    const backend=backendFor(model.engineType)
    if(isEndpoint(model))return {source:'endpoint',backendId:backend.id,id:null,name:backend.name,path:null,status:'external',env:{},extraArgs:[],flags:[]}
    if(model.engineRuntimeId){
      const record=inventory ? inventory.runtimes.find(row => row.id === model.engineRuntimeId) : this.runtimes.get(model.engineRuntimeId)
      if (!record) throw new RuntimeError(`没有运行时 ${model.engineRuntimeId}`, 'UNKNOWN_RUNTIME', 404)
      if(record.backendId!==backend.id)throw new ConfigError('运行时后端与模型后端不匹配')
      const runtime=launch?this.runtimes.resolve(model.engineRuntimeId,{env:model.env}):record
      return {...runtime,source:'registered',launchPython:backend.id==='basalt'?record.env.BASALT_PYTHON:undefined}
    }
    const checked=this.manualRuntimes.size && this.manualRuntimes.get(this.runtimeKey(model))
    if(checked){const runtime=launch?this.runtimes.resolveInspected(checked,{env:model.env}):inventory?.manual.get(checked)??this.runtimes.dto(checked);return {...runtime,source:'manual',launchPython:backend.id==='basalt'?checked.env.BASALT_PYTHON:undefined}}
    const path=this.enginePathFor(model),source=model.enginePath?'manual':'default'
    const known=(inventory?.runtimes ?? this.runtimes.list()).find(runtime=>runtime.path===path&&runtime.backendId===backend.id)
    if(known?.status==='ready'){
      const runtime=launch?this.runtimes.resolve(known.id,{env:model.env}):known
      return {...runtime,source,launchPython:backend.id==='basalt'?known.env.BASALT_PYTHON:undefined}
    }
    const exists = path && (inventory ? inventory.existing.has(path) : existsSync(path))
    return {id:null,backendId:backend.id,module:backend.module,name:known?.name??backend.name,path,source,status:exists?'unverified':'unavailable',version:known?.version??'',capabilities:known?.capabilities,flags:known?.flags??[],env:inventory?{}:model.deviceBinding?{...model.env}:{...process.env,...model.env},extraArgs:[],launchPython:backend.id==='basalt'?model.env.BASALT_PYTHON:undefined}
  }
  async prepareRuntime(model, { verify = false } = {}){
    const backend=backendFor(model.engineType)
    if(model.engineRuntimeId)return this.resolvedRuntimeFor(model,{launch:true})
    const selected=this.resolvedRuntimeFor(model)
    if(selected.status==='ready'||!verify&&!model.deviceBinding&&(backend.id==='ninfer'||backend.id==='llamacpp'&&!model.engramPath))return this.resolvedRuntimeFor(model,{launch:true})
    const path=this.enginePathFor(model)
    if(!path)throw new RuntimeError(`${backend.name} 未安装；请导入此后端的本地运行时或连接现有服务`,'BACKEND_UNAVAILABLE',409)
    if (verify && (this.manualRuntimes.has(this.runtimeKey(model)) || path !== this.enginePathFor(this.model(model.id)) ||
        this.runtimes.list().some(row => row.backendId === backend.id && row.path === path))) {
      throw new RuntimeError('预设中的运行时不可用或文件已变更，请先验证此运行时', 'RUNTIME_NOT_READY', 409)
    }
    const checked=await this.runtimes.inspect({backendId:backend.id,path,env:model.env,module:backend.module})
    if(checked.status!=='ready')throw new RuntimeError(checked.validationError?.message??'运行时未通过验证',checked.validationError?.code??'BACKEND_UNAVAILABLE',409)
    this.manualRuntimes.set(this.runtimeKey(model),checked)
    this.statusFiles = null
    return this.resolvedRuntimeFor(model,{launch:true})
  }
  verifyPresetRuntime(model, runtime) {
    const current = this.resolvedRuntimeFor(model, {launch:true})
    if (current.status !== 'ready' || current.path !== runtime.path || !isDeepStrictEqual(current.file, runtime.file)) {
      throw new RuntimeError('运行时在启动前已更改，请重新验证', 'RUNTIME_CHANGED', 409)
    }
  }
  importRuntimeChoice(backendId, readyIds, inventory) {
    const configuredPath = this.enginePathFor({ engineType: backendId })
    const hasConfiguredRuntime = inventory ? inventory.executables.has(configuredPath) : executable(configuredPath)
    return {
      hasConfiguredRuntime,
      defaultRuntimeId: !hasConfiguredRuntime && readyIds.length === 1 ? readyIds[0] : null,
      runtimeSelectionRequired: !hasConfiguredRuntime && readyIds.length > 1,
    }
  }
  backendStatus(inventory){
    const runtimes=inventory?.runtimes ?? this.runtimes.list()
    return BACKENDS.map(backend=>{
      const records=runtimes.filter(runtime=>runtime.backendId===backend.id),runtimeIds=records.filter(runtime=>runtime.status==='ready').map(runtime=>runtime.id)
      const runtimeChoice = this.importRuntimeChoice(backend.id, runtimeIds, inventory)
      const installed = runtimeIds.length > 0 || runtimeChoice.hasConfiguredRuntime
      if (backend.endpointOnly) {
        return { ...structuredClone(backend), defaults: {}, installed: false, available: true, availability: 'endpoint-only',
          runtimeIds: [], unavailableReason: null, management: backend.management ?? 'deployment', endpointSupported: true }
      }
      return {...structuredClone(backend),defaults:modelDefaults(backend.id),installed,available:installed,availability:installed?'ready':'unavailable',runtimeIds,...runtimeChoice,canDiscoverOnPath:backend.id==='llamacpp',unavailableReason:installed?null:records[0]?.validationError?.message??backend.unavailableReason??`${backend.name} has no validated local runtime. Import a runtime or connect an existing endpoint.`,endpointSupported:true}
    })
  }
  archiveModel(id,{reason='missing-local-artifact',evidence=null}={}){
    const model=this.model(id),state=this.entry(id)
    if(state.child||state.inflight||['running','starting','stopping'].includes(state.status))throw new RuntimeError('运行或使用中的模型不能归档','MODEL_BUSY',409)
    if((model.nodeId??'local')!=='local'||isEndpoint(model))throw new ConfigError('远端或端点模型需要明确的部署迁移，不能按本地文件缺失归档')
    if(this.artifact(model).available)throw new ConfigError('模型文件仍可用，不按过时文件自动归档')
    const archive={...structuredClone(model),archivedAt:new Date().toISOString(),archiveReason:reason,archiveEvidence:evidence,restorable:true}
    const next=this.store.update(value=>{value.models=value.models.filter(row=>row.id!==id);value.archivedModels=[...(value.archivedModels??[]),archive]})
    this.emit('catalog');this.emit('change');return {ok:true,id,revision:next.revision,archived:true}
  }
  deleteArchivedModel(id, archivedAt) {
    return this.deleteArchivedModels([{ id, archivedAt }]).then(({ revision }) => ({ ok: true, id, revision, deleted: true }))
  }
  deleteArchivedModels(items) {
    if (!Array.isArray(items) || !items.length) throw new ConfigError('请选择要删除的归档配置。')
    const selection = new Map()
    for (const item of items) {
      if (!plainObject(item) || typeof item.id !== 'string' || !item.id || typeof item.archivedAt !== 'string' ||
          !Number.isFinite(Date.parse(item.archivedAt)) || selection.has(item.id)) {
        throw new ConfigError('请选择有效且不重复的归档配置。')
      }
      selection.set(item.id, item.archivedAt)
    }
    return this.serial(() => {
      const archives = new Map((this.config.archivedModels ?? []).map(model => [model.id, model]))
      for (const [id, archivedAt] of selection) {
        const archived = archives.get(id)
        if (!archived) throw new RuntimeError('所选归档配置已不存在，请刷新清单。', 'UNKNOWN_ARCHIVED_MODEL', 404)
        if (archived.archivedAt !== archivedAt) throw new RuntimeError('所选归档配置已更改，请重新确认。', 'ARCHIVED_MODEL_CHANGED', 409)
      }
      const next = this.store.update(value => {
        value.archivedModels = value.archivedModels.filter(model => !selection.has(model.id))
        value.settings.pinnedModelIds = (value.settings.pinnedModelIds ?? []).filter(id => !selection.has(id))
      })
      this.emit('catalog')
      this.emit('change')
      return { ok: true, deletedIds: [...selection.keys()], revision: next.revision }
    })
  }
  restoreArchivedModel(id,{artifactPath,sourcePath,engineRuntimeId,enginePath}={}){
    const archived=(this.config.archivedModels??[]).find(model=>model.id===id)
    if(!archived)throw new RuntimeError('归档模型不存在','UNKNOWN_ARCHIVED_MODEL',404)
    const {archivedAt,archiveReason,archiveEvidence,restorable,...model}=structuredClone(archived)
    if(artifactPath!==undefined){model.artifactPath=artifactPath;model.modelPath=artifactPath;model.sourcePath=sourcePath??artifactPath}
    else if(sourcePath!==undefined)model.sourcePath=sourcePath
    if(engineRuntimeId!==undefined){model.engineRuntimeId=engineRuntimeId;if(engineRuntimeId)model.enginePath=''}
    if(enginePath!==undefined){model.enginePath=enginePath;if(enginePath)model.engineRuntimeId=''}
    if(!this.artifact(model).available)throw new RuntimeError('恢复需要当前可访问且完整的模型文件','MODEL_NOT_READY',409)
    if(model.engineRuntimeId)this.runtimes.resolve(model.engineRuntimeId,{env:model.env})
    if(model.deviceBinding)this.resolvedRuntimeFor(model)
    const next=this.store.update(value=>{value.archivedModels=value.archivedModels.filter(row=>row.id!==id);value.models.push(model)})
    this.emit('catalog');this.emit('change');return {ok:true,id,revision:next.revision,restored:true}
  }
  async inspectBinding({ id, path, signal } = {}) {
    const model = id ? this.model(id) : null
    path = path ?? (model ? primaryModelPath(model) : '')
    if (typeof path !== 'string' || !isAbsolute(path) || path.length > 4096 || /[\u0000-\u001f\u007f]/.test(path)) {
      throw new ConfigError('请填写本机模型文件或目录的绝对路径')
    }
    const target = resolve(path)
    let info, issue
    try {
      const stat = statSync(target)
      if (stat.isDirectory()) info = inspectHfDirectory(target)
      else if (stat.isFile()) {
        const scan = await scanLibrary({ roots: ggufShardPaths(target) ?? [target], signal })
        info = scan.entries.find(entry => entry.path === target || entry.aliases?.includes(target) ||
          entry.files.some(file => file.path === target || file.aliases?.includes(target)))
      }
    } catch (error) {
      signal?.throwIfAborted()
      issue = error.code === 'ENOENT' ? '本机模型路径不存在' : error.message
    }
    const format = info ? modelBindingFormat(info) : null
    const candidates = info ? backendCandidatesFor(info).compatibleBackends : []
    const available = info?.available === true && info.kind === 'main'
    const runtimes = this.runtimes.list()
    const reason = available ? null : issue || info?.error || info?.errors?.[0]?.message || '请选择完整的主模型文件或目录'
    const backends = BACKENDS.map(backend => {
      const compatible = available && candidates.includes(backend.id)
      return {
        id: backend.id, name: backend.name, launchKind: backend.launchKind, endpointOnly: backend.endpointOnly === true,
        compatible, reason: compatible ? null : reason || `此后端不接受 ${format ?? '未知格式'}`,
        runtimes: runtimes.filter(runtime => runtime.backendId === backend.id).map(runtime => ({
          id: runtime.id, name: runtime.name, status: runtime.status, version: runtime.version, path: runtime.path,
          reason: runtime.validationError?.message ?? null,
        })),
      }
    })
    const ready = runtimes.filter(runtime => runtime.status === 'ready')
    const suggestedBackend = available ? candidates.find(backendId => ready.some(runtime => runtime.backendId === backendId)) ?? candidates[0] ?? null : null
    const matching = ready.filter(runtime => runtime.backendId === suggestedBackend)
    const choice = suggestedBackend ? this.importRuntimeChoice(suggestedBackend, matching.map(runtime => runtime.id)) : null
    const configuredPath = choice?.hasConfiguredRuntime ? this.enginePathFor({ engineType: suggestedBackend }) : null
    return {
      path: info?.path ?? target, format, name: info?.name ?? basename(target), available, reason, backends,
      suggestedBackend,
      recommendedRuntimeId: matching.find(runtime => runtime.path === configuredPath)?.id ?? choice?.defaultRuntimeId ?? null,
    }
  }
  async inspectLaunchHistory({ id, path, script, signal } = {}) {
    const model = id ? this.model(id) : null
    const recorded = script === undefined && id ? this.recordedLaunch(id) : null
    const runtimes = this.runtimes.list()
    const history = parseLaunchHistory(recorded?.script ?? script, {runtimes})
    const selectedPath = history.modelPath ?? path ?? (model ? primaryModelPath(model) : '')
    const binding = selectedPath ? await this.inspectBinding({path:selectedPath, signal}) : null
    const engine = binding?.backends.find(backend => backend.id === history.backendId)
    const matched = runtimes.find(runtime => runtime.id === history.runtimeId && runtime.status === 'ready')
    const candidates = engine?.runtimes.filter(runtime => runtime.status === 'ready') ?? []
    const runtime = matched ?? candidates.find(candidate => candidate.id === model?.engineRuntimeId) ?? (candidates.length === 1 ? candidates[0] : null)
    const builtin = ['ninfer','llamacpp'].includes(history.backendId) ? this.enginePathFor({engineType:history.backendId}) : ''
    const enginePath = runtime ? '' : (builtin && existsSync(builtin) ? builtin : '')
    const warnings = [...history.warnings]
    const options = {...history.options}
    if (history.backendId === 'tensorfold' && options.thinking === true) delete options['no-thinking']
    const flags = runtimes.find(candidate => candidate.id === runtime?.id)?.flags
    if (flags?.length) for (const key of Object.keys(options)) {
      if (flags.includes(key) || (key === 'n-gpu-layers' && flags.includes('gpu-layers'))) continue
      delete options[key]
      warnings.push(`所选运行时未报告 --${key}，应用时将使用运行时默认值`)
    }
    validateOptions(options, history.backendId)
    if (!matched && history.executablePath && (runtime || enginePath) && history.executablePath !== (runtime?.path ?? enginePath)) {
      warnings.push('历史可执行文件与当前运行时不同，请核对计划后保存')
    }
    if (!runtime && !enginePath) warnings.push('请选择或导入该后端的本机运行时')
    const missing = history.missing.filter(field => field !== 'modelPath' || !binding?.available)
    return {
      backendId:history.backendId, engineRuntimeId:runtime?.id ?? '', enginePath, modelPath:binding?.path ?? selectedPath,
      path:binding?.path ?? selectedPath, draftPath:history.draftPath ?? '', engramPath:history.engramPath ?? '', options,
      warnings, source:recorded?.source ?? history.sourceKind, binding, missing,
      canApply:Boolean(engine?.compatible && (runtime || enginePath) && !missing.length && !model?.deploymentId && !isEndpoint(model)),
    }
  }
  recordedLaunch(id) {
    const model = this.model(id)
    const path = join(this.logDir, id + '-last-launch.json')
    const script = this.entry(id).lastLaunchScript
    if (script) return { script, source: 'last-run' }
    try {
      if (statSync(path).size <= 70 * 1024) {
        const record = JSON.parse(readFileSync(path, 'utf8'))
        if (typeof record.script === 'string' && record.id === id) return { script: record.script, source: 'last-run' }
      }
    } catch { /* older installations may have only saved presets */ }
    const preset = (model.launchPresets ?? []).filter(row => typeof row.script === 'string').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
    if (preset) return { script: preset.script, source: 'preset' }
    throw new RuntimeError('此配置还没有可识别的运行命令，请粘贴原有脚本', 'LAUNCH_HISTORY_MISSING', 404)
  }
  librarySnapshot(library = this.library, config = this.config, inventory, countOnly = false) {
    if (!library.entries.length) return countOnly ? 0 : library
    const excluded = countOnly && new Set([...config.models,...(config.archivedModels ?? [])].filter(distributed).map(model => model.id))
    if (countOnly && !excluded.size) return library.entries.reduce((count,entry) => count + Number(!distributed(entry)),0)
    const indexProfiles = models => {
      const keys = new Map()
      for (const model of models) {
        if (isEndpoint(model) || (model.nodeId ?? 'local') !== 'local') continue
        const path = primaryModelPath(model)
        if (!path) continue
        const refs = inventory ? inventory.references.get(path) : profileReferences(path)
        for (const ref of refs ?? []) {
          if (!keys.has(ref)) keys.set(ref, [])
          keys.get(ref).push(model.id)
        }
      }
      return keys
    }
    const active = indexProfiles(config.models)
    const archived = indexProfiles(config.archivedModels ?? [])
    const runtimes = (inventory?.runtimes ?? this.runtimes.list()).filter(runtime => runtime.status === 'ready')
    const defaults = new Map([
      ['ninfer', config.settings.enginePath], ['llamacpp', config.settings.llamaEnginePath],
    ].filter(([, path]) => inventory ? inventory.executables.has(path) : executable(path)))
    const references = entry => {
      const refs = new Set([entry.path, entry.realPath, ...(entry.aliases ?? [])].filter(Boolean))
      if (entry.kind === 'main' && entry.format !== 'hf-directory') {
        for (const file of entry.files) {
          for (const ref of [file.path, file.realPath, file.identity, ...(file.aliases ?? [])]) if (ref) refs.add(ref)
        }
      }
      const lookup = profiles => entry.kind === 'main' ? [...new Set([...refs].flatMap(ref => profiles.get(ref) ?? []))] : []
      const profileIds = lookup(active)
      const archivedProfileIds = lookup(archived)
      return {profileIds, archivedProfileIds}
    }
    if (countOnly) {
      let count = 0
      for (const entry of library.entries) {
        if (distributed(entry)) continue
        const {profileIds,archivedProfileIds} = references(entry)
        const ids = [...profileIds,...archivedProfileIds]
        if (!ids.length || ids.some(id => !excluded.has(id))) count++
      }
      return count
    }
    const entries = library.entries.map(entry => {
      const backends = backendCandidatesFor(entry)
      const { compatibleBackends } = backends
      const {profileIds,archivedProfileIds} = references(entry)
      const recommendedBackend = compatibleBackends.find(id => runtimes.some(row => row.backendId === id)) ??
        compatibleBackends.find(id => defaults.has(id)) ?? compatibleBackends[0] ?? null
      const matching = runtimes.filter(row => row.backendId === recommendedBackend)
      const configuredPath = defaults.get(recommendedBackend)
      const runtime = configuredPath ? matching.find(row => row.path === configuredPath) : matching.length === 1 ? matching[0] : null
      const registrationStatus = entry.kind !== 'main' ? 'ignored' : profileIds.length ? 'existing'
        : archivedProfileIds.length ? 'archived' : entry.available && recommendedBackend ? 'registerable' : 'unavailable'
      return { ...entry, ...backends, profileIds, archivedProfileIds, recommendedBackend, recommendedRuntimeId: runtime?.id ?? null, registrationStatus }
    })
    return { ...library, entries }
  }
  // Scans and prunes replace the library object. A new file check can also
  // change aliases or recommended runtimes without a new config revision.
  // Share only a display revision, never a registration/launch decision.
  #librarySummary(files, inventory) {
    if (files.summary) return files.summary
    const {config,library} = files
    const evidence = library.entries.length ? {references:inventory.references, executables:inventory.executables,
      ready:inventory.runtimes.filter(row => row.status === 'ready').map(row => row.id)} : null
    const last = this.libraryBadge
    if (last?.library === library && last.config === config && last.revision === files.revision && isDeepStrictEqual(last.evidence,evidence)) {
      return files.summary = last.summary
    }
    const summary = Object.freeze({lazy:true,token:randomUUID(),count:this.librarySnapshot(library,config,inventory,true)})
    this.libraryBadge = {library,config,revision:files.revision,evidence,summary}
    return files.summary = summary
  }
  async libraryDetail() {
    while (!this.closed) {
      const cached = this.statusFiles
      const files = cached?.inventory && performance.now() < cached.expires && this.#currentFiles(cached) ? cached :
        {config:this.config,revision:this.config.revision,library:this.library}
      const inventory = files.inventory ?? (files.library.entries.length ? await libraryCatalog(this) : null)
      if (this.closed || files.library !== this.library || files.config !== this.config || files.revision !== this.config.revision) continue
      const {token} = this.#librarySummary(files,inventory)
      return {token,library:this.librarySnapshot(files.library,files.config,inventory),scanning:Boolean(this.scanPromise)}
    }
    throw new RuntimeError('LocalInfer 正在重新加载，请稍后重试','MANAGER_RELOADING',503)
  }
  pruneDeletedModelFiles(paths) {
    try {
      const library = pruneDeletedLibraryFiles(this.library, paths)
      if (library !== this.library) this.#saveLibrary(library)
    } catch (error) {
      this.log(null, '删除后更新模型库失败：' + error.message)
    }
    if (paths.length) this.emit('weights-removed', paths)
  }
  #saveLibrary(library) {
    this.library = library
    this.artifactCache.clear()
    try {
      const path = join(this.store.dataDir, 'library.json')
      const temp = path + '.tmp'
      writeFileSync(temp, JSON.stringify(library), { mode: 0o600 })
      renameSync(temp, path)
    } catch (error) {
      this.log(null, '模型库快照保存失败：' + error.message)
    }
  }
  entry(id){if(!this.runtime.has(id))this.runtime.set(id,{status:'stopped',child:null,startup:null,inflight:0,lastUsed:Date.now(),lastError:null,logs:[],metrics:null});return this.runtime.get(id)}
  log(id,text){
    let output = String(text).replace(ANSI, '')
    let appended = false
    const model = id ? this.runtime.get(id)?.loadedModel : null
    if (this.store.token) {
      const secrets = new Set([this.store.token])
      if (model && (isEndpoint(model) || !this.cluster?.isRemote(model))) secrets.add(apiKeyFor(model, this.store.token))
      for (const key of secrets) if (key) output = output.replaceAll(key, '[hidden]')
    }
    for(let line of output.split(/\r?\n/)){
      if(!line.trim())continue
      line=redact(line).slice(0,16000)
      const item=`${new Date().toISOString()} ${id?`[${id}] `:''}${line}`
      this.tail.push(item);if(this.tail.length>MAX_LOGS)this.tail.shift()
      if(id){const e=this.entry(id);e.logs.push(item);e.logCursor=(e.logCursor??0)+1;if(e.logs.length>MAX_LOGS)e.logs.shift();appended=true}
      try{const file=join(this.logDir,`${id??'studio'}.log`);if(existsSync(file)&&statSync(file).size>8*1024*1024){/* bounded in-memory tail remains authoritative */}else appendFileSync(file,item+'\n',{mode:0o600})}catch{}
    }
    if (appended) this.emit('model-log', id)
    this.emit('change')
  }
  serial(operation){const pending=this.queue.then(()=>{if(this.closed)throw new RuntimeError('本地推理插件已停止');return operation()});this.queue=pending.catch(()=>{});return pending}
  endpointVerificationFor(model) {
    if (!isEndpoint(model)) return null
    const state = this.runtime.get(model.id)
    if (sameEndpointConnection(model, state?.loadedModel) && state.endpointVerification) return state.endpointVerification
    const cached = this.endpointChecks.get(model.id)
    return sameEndpointConnection(model, cached?.model) ? cached.verification : null
  }
  // A delta, not a catalog or an authorization decision. Reading it must not
  // create runtime entries, touch files, refresh endpoints, or probe a node.
  liveStatus() {
    const {revision, models:configured} = this.config
    const available = model => {
      if (!isEndpoint(model)) return this.lastAvailability.get(model)
      const check = this.endpointVerificationFor(model)
      return Boolean(check?.verifiedAt && check.modelIds.includes(model.remoteModelId))
    }
    const models = configured.map(model => {
      const {id} = model, state = this.runtime.get(id) ?? {status:'stopped'}
      let status = this.conversions.has(id) ? 'converting' : state.status
      if (status === 'stopped') {
        const ready = available(model)
        // No availability for this revision yet: don't overwrite an existing
        // unavailable badge with a guessed stopped/ready one.
        status = ready === undefined ? undefined : ready ? 'stopped' : 'unavailable'
      }
      return {
        id, ...(status !== undefined && {status}), pid:state.child?.pid ?? null, remotePID:state.remotePID ?? null,
        startedAt:state.startedAt ?? null, lastUsed:state.lastUsed ?? null, inflight:state.inflight ?? 0, processOwned:Boolean(state.child),
        external:state.external === true || isEndpoint(model) || apiNodeModel(model),
        activeLaunchPreset:this.activeLaunchPreset(model,state),trialRun:this.trialRun(model,state),
        activeLaunchMode:!this.closed && ['starting','running'].includes(status) && this.automaticLaunches.has(state.loadedModel) ? 'auto' : null,
        availableToAgents:!this.closed && status === 'running' && available(state.loadedModel ?? model) === true,
      }
    })
    return {revision,models,...activity(models),residentImpact:this.residentImpact(),scanning:Boolean(this.scanPromise)}
  }
  residentImpact() {
    return [...this.runtime].filter(([,state]) => state.child || state.status === 'running')
      .sort((a,b) => b[1].lastUsed - a[1].lastUsed)
      .map(([id,state]) => ({id,startedAt:state.startedAt ?? null}))
  }
  artifact(model){
    if (isEndpoint(model)) {
      const check = this.endpointVerificationFor(model)
      const available = Boolean(check?.verifiedAt && check.modelIds.includes(model.remoteModelId))
      return { available, error: available ? undefined : check?.error ?? '现有服务尚未验证', bytes: null,
        components: ['text'], contextWindow: model.contextWindow ?? 32768, name: model.name, remote: true, format: 'endpoint' }
    }
    if (model.remoteBinding) {
      let available = false
      let error
      try { this.cluster.routeFor(model); available = true } catch (failure) { error = failure.message }
      const {format,bytes,components} = model.remoteBinding
      const options = model.options ?? {}
      const contextWindow = options['ctx-size'] ?? options['max-context'] ?? options.context ?? options['context-length'] ?? options['max-model-len'] ?? model.contextWindow
      return {available,error,bytes,components,contextWindow,name:model.name,remote:true,format}
    }
    if(this.cluster?.isRemote(model))return {available:true,bytes:null,components:['text'],contextWindow:model.contextWindow??262144,name:model.name,remote:true}
    return inspectLocalArtifact(artifactInput(model,this.library),this.artifactCache)
  }
  catalog({loadedOnly=false}={}) {
    return this.config.models.flatMap(configured => {
      const state=this.entry(configured.id),loaded=state.status==='running'
      if ((loadedOnly && !loaded) || this.conversions.has(configured.id)) return []
      const model=loaded && state.loadedModel ? state.loadedModel : configured,artifact=this.artifact(model)
      if (!artifact.available) return []
      return [{...structuredClone(model),artifact,status:state.status,loadedModel:loaded?structuredClone(state.loadedModel):null,
        backendName:backendFor(model.engineType).name,external:state.external===true||isEndpoint(model),processOwned:Boolean(state.child),availableToAgents:loaded}]
    })
  }
  loadedCatalog(){return this.catalog({loadedOnly:true})}
  #previewRows(id,patch) {
    return this.config.models.map(model => {
      if (model.id === id && (model.deviceBinding || patch?.deviceBinding != null)) validateDeviceBinding({...model,...patch})
      const state = this.entry(model.id)
      return {...model,...(model.id === id && patch),status:state.status,loadedModel:state.loadedModel,logs:state.logs,logCursor:state.logCursor}
    })
  }
  #resourceInput(models,hardware,nodes,inventory) {
    const rows = models.map(row => {
      if (this.automaticLaunches.has(row.loadedModel)) row = {...row,activeLaunchMode:'auto'}
      if (row.deviceBinding && row.options?.['tensor-split'] && row.engineType === 'llamacpp') {
        // Do not trust CLI support sent in an editor patch. Reuse the checked
        // catalog for status; project only numeric ratios into resource jobs.
        let resolvedRuntime
        try { resolvedRuntime = this.resolvedRuntimeFor(row,{inventory}) } catch {}
        row = {...row,resolvedRuntime}
      }
      return row
    })
    return resourceInput(rows,nodes ?? this.cluster?.list() ?? [{id:'local'}],hardware ?? this.hardware ?? {},this.config.settings)
  }
  resources(models,hardware){
    return planResources(this.#resourceInput(models ?? this.#previewRows(),hardware))
  }
  previewResources(id,patch={}) {
    return this.resources(this.#previewRows(id,patch))
  }
  async previewResourcesAsync(id,patch={},{signal}={}) {
    signal?.throwIfAborted()
    return this.resourcePool.estimate(this.#resourceInput(this.#previewRows(id,patch)),{signal})
  }
  async estimateLocalCandidate(model, {signal, fresh=false}={}) {
    signal?.throwIfAborted()
    const hardware = await this.hardwareInfo({fresh})
    signal?.throwIfAborted()
    if (fresh && hardware.identityCached) throw new RuntimeError('无法取得最新设备状态。','HARDWARE_STALE',409)
    return this.resourcePool.estimate(this.#resourceInput([model],hardware,[{id:'local'}]),{signal})
  }
  // Dashboard counters do not require re-discovering runtimes, NVCC, PCI
  // topology or CPU identity. These are never used for launch admission.
  async dashboardHardware() {
    if (!this.hardware) return this.hardwareInfo()
    const hardware = structuredClone(this.hardware)
    let total = totalmem(), available = freemem()
    if (process.platform === 'linux') {
      try {
        const parsed = parseMeminfo(await readFile('/proc/meminfo','utf8'))
        total = parsed.physicalTotalBytes ?? total
        available = parsed.availableBytes ?? available
      } catch { /* use OS counters */ }
    }
    return {...hardware,memoryTotalBytes:total,memoryAvailableBytes:available,systemAvailableBytes:available,systemUsedBytes:total-available}
  }
  async hardwareInfo({fresh=false}={}){
    if(!fresh&&this.hardware&&Date.now()-this.hardwareAt<5000)return structuredClone(this.hardware)
    if(fresh||!this.hardwareProfile||Date.now()-this.hardwareProfileAt>=60000){
      if(!this.hardwareProfilePromise)this.hardwareProfilePromise=(async()=>{
        const previous=this.hardwareProfile
        try{
          const next=await this.hardwareProbe({root:this.store.dataDir})
          if(previous){
            const lostGpu=!next.gpus?.length&&previous.gpus?.length
            const lostIdentity=next.memory?.kind==='unknown'&&['unified','discrete'].includes(previous.memory?.kind)
            if(lostGpu){next.gpus=previous.gpus.map(staleGpu);next.identityCached=true}
            if(lostIdentity){next.family=structuredClone(previous.family);next.memory={...next.memory,kind:previous.memory.kind,gpuBytesOverlapPhysical:previous.memory.kind==='unified'};next.identityCached=true}
            if(previous.cuda?.toolkitVersion&&!next.cuda?.toolkitVersion)next.cuda={...next.cuda,toolkitVersion:previous.cuda.toolkitVersion,toolkitVersionCached:true}
          }
          this.hardwareProfile=next;this.hardwareProfileAt=Date.now()
        }catch(error){
          if(previous)this.hardwareProfile={...previous,gpus:previous.gpus?.map(staleGpu)??[],identityCached:true,lastProbeError:error.message}
          else this.hardwareProfile={sampledAt:new Date().toISOString(),cpu:{architecture:arch()},gpus:[],family:{name:'Unknown hardware',memoryKind:'unknown'},memory:{kind:'unknown'},cuda:{toolkitVersion:null,driverApiVersion:null},errors:[{probe:'hardware',error:error.message}]}
          this.hardwareProfileAt=Date.now()
        }finally{this.hardwareProfilePromise=null}
      })()
      await this.hardwareProfilePromise
    }
    const profile=this.hardwareProfile,gpu=profile.gpus?.[0],memory=profile.memory??{}
    let physicalTotal=memory.physicalTotalBytes??totalmem(),available=freemem()
    try{const current=parseMeminfo(await readFile('/proc/meminfo','utf8'));physicalTotal=current.physicalTotalBytes??physicalTotal;available=current.availableBytes??available}catch{}
    const memoryKind=memory.kind??'unknown',unifiedMemory=memoryKind==='unified'?true:memoryKind==='discrete'?false:null
    this.hardware={name:gpu?.name??profile.family?.name??profile.cpu?.model??null,driver:gpu?.driverVersion??null,temperature:null,gpuUtilization:null,architecture:profile.cpu?.architecture??arch(),cpu:profile.cpu,system:profile.system,gpus:profile.gpus??[],cuda:profile.cuda?.toolkitVersion??null,cudaDriverApiVersion:profile.cuda?.driverApiVersion??null,cudaDetails:profile.cuda,rocm:profile.rocm,metal:profile.metal,family:profile.family,memoryKind,unifiedMemory,memoryTotalBytes:physicalTotal,memoryAvailableBytes:available,systemAvailableBytes:available,systemUsedBytes:physicalTotal-available,profileSampledAt:profile.sampledAt??null,identityCached:profile.identityCached===true,errors:profile.errors??[],platform:profile.os?.platform??process.platform}
    this.hardwareAt=Date.now();return structuredClone(this.hardware)
  }
  #currentFiles(files) {
    return files && files.config === this.config && files.revision === this.config.revision && files.library === this.library &&
      files.loaded.length === this.config.models.length &&
      files.loaded.every((loaded,index) => loaded === this.runtime.get(files.config.models[index].id)?.loadedModel)
  }
  #displayFiles() {
    const previous = this.statusFiles
    if (this.#currentFiles(previous) && performance.now() < previous.expires) return previous
    const loaded = this.config.models.map(model => this.entry(model.id).loadedModel)
    const files = {config:this.config,revision:this.config.revision,library:this.library,loaded,expires:Infinity}
    this.statusFiles = files
    files.pending = statusCatalog(this,loaded).then(inventory => {
      files.expires = performance.now() + 3000
      files.inventory = inventory
      return inventory
    }, error => {
      if (this.statusFiles === files) this.statusFiles = null
      throw error
    })
    return files
  }
  #statusModels(inventory, share) {
    const artifact = model => inventory.artifacts.get(model) ?? this.artifact(model)
    const runtimes = new Map(), schemas = new Map()
    const common = {}
    return this.config.models.map(model=>{
      const state=this.entry(model.id),info=artifact(model)
      const loaded = state.status === 'running' ? state.loadedModel ?? model : null
      const loadedInfo = loaded && (loaded === model ? info : artifact(loaded))
      this.lastAvailability.set(model, Boolean(info.available))
      if (loaded) this.lastAvailability.set(loaded, Boolean(loadedInfo.available))
      let runtime,resolvedRuntime,runtimeError=null
      if (model.remoteBinding) {
        resolvedRuntime = {id:model.remoteBinding.runtimeId, name:model.remoteBinding.runtimeName, backendId:model.engineType,
          path:model.enginePath, source:'remote', status:state.status === 'running' ? 'ready' : 'identified'}
      } else {
        try {
          runtime=this.cluster?.isRemote(model)?{source:'remote',path:null,status:'unverified'}:this.resolvedRuntimeFor(model,{inventory})
          const sharedId = share && runtime.source === 'registered' && model.engineRuntimeId
          resolvedRuntime = sharedId && runtimes.get(sharedId)
          if (!resolvedRuntime) {
            const {env,extraArgs,helpText,parameterExtras,...safe}=runtime
            resolvedRuntime=structuredClone(safe)
            if (sharedId) runtimes.set(sharedId,resolvedRuntime)
          }
        } catch(error) {
          runtimeError={code:error.code??'RUNTIME_UNAVAILABLE',message:error.message}
          resolvedRuntime={id:model.engineRuntimeId??null,path:model.enginePath||null,source:'registered',status:'unavailable'}
        }
      }
      const flags = resolvedRuntime.flags ?? []
      let schema
      if (model.engineType==='llamacpp' && flags.length) {
        schema = schemas.get(flags)
        if (!schema) {
          const supported = new Set(flags)
          schema = this.llamaSchema.filter(field=>supported.has(field.key))
          if (share) schemas.set(flags,schema)
        }
      }
      const unsupportedOptions = isLlamaBackend(model.engineType) && flags.length
        ? Object.entries(model.options)
          .filter(([key, value]) => isActiveOption(value) && !['model','alias','port','default-reasoning-effort'].includes(key))
          .filter(([key]) => !flags.includes(key) && !(key === 'n-gpu-layers' && flags.includes('gpu-layers')))
          .map(([key]) => key)
        : []
      let endpoint=endpointFor(model),route=null
      if(this.cluster?.isRemote(model)) {
        try {const remote=this.cluster.routeFor(state.loadedModel??model);endpoint=remote.baseURL??'';route=remote.metadata} catch {endpoint=''}
      }
      const launchScript=runtimeError ? null : this.defaultLaunchScript(model,runtime)
      const engramChoices=this.engramChoicesFor(model,inventory,common)
      const remoteManaged = Boolean(model.remoteBinding)
      return {
        ...publicModel(model), ...info, launchScript, engramChoices,
        engineType:model.engineType??'ninfer', name:model.name||info.name,
        available:info.available&&!this.conversions.has(model.id),
        sourceAvailable:remoteManaged ? info.available : inventory.existing.has(model.sourcePath),
        draftAvailable:remoteManaged ? Boolean(model.draftPath) && state.status==='running' : inventory.existing.has(model.draftPath),
        status:this.conversions.has(model.id)?'converting':state.status==='stopped'&&!info.available?'unavailable':state.status,
        connectionPresetsSupported:connectionModel(model),activeLaunchPreset:this.activeLaunchPreset(model,state),trialRun:this.trialRun(model,state),
        activeLaunchMode:!this.closed && ['starting','running'].includes(state.status) && this.automaticLaunches.has(state.loadedModel) ? 'auto' : null,
        lastError:state.lastError,pid:state.child?.pid??null,remotePID:state.remotePID??null,inflight:state.inflight,
        metrics:state.metrics,startedAt:state.startedAt??null,lastUsed:state.lastUsed??null,conversion:this.conversions.get(model.id)?.progress??null,
        endpoint,route,resolvedRuntime,resolvedEnginePath:resolvedRuntime.path,runtimeError,
        runtimeCompatibility:{status:runtimeError?'unavailable':unsupportedOptions.length?'unsupported-options':'unverified',unsupportedOptions},
        schema,
        actualEnginePath:state.loadedModel?.resolvedEnginePath??state.loadedModel?.enginePath??null,
        engineExists:remoteManaged ? info.available : isEndpoint(model)||this.cluster?.isRemote(model)?true:!runtimeError&&inventory.existing.has(resolvedRuntime.path),
        defaults:remoteManaged ? {} : modelDefaults(model.engineType??'ninfer'),loadedModel:publicModel(state.loadedModel),
        external:state.external===true||isEndpoint(model)||apiNodeModel(model),processOwned:Boolean(state.child),processBirth:state.processBirth??null,
        endpointVerification:this.endpointVerificationFor(state.status === 'running' && isEndpoint(state.loadedModel) ? state.loadedModel : model),
        availableToAgents:Boolean(loadedInfo?.available) && !this.conversions.has(model.id),
        backendName:backendFor(model.engineType).name,
      }
    })
  }
  async status({lazy = false} = {}) {
    // Only local file facts and the estimate derived from exactly the same
    // inputs may be reused. Endpoint health, routes, leases and authorization
    // remain live, including if they change while a worker is busy.
    while (!this.closed) {
      const files = this.#displayFiles()
      const [inventory,hardware] = await Promise.all([files.pending,this.hardwareInfo(),this.refreshEndpoints()])
      if (this.statusFiles !== files || !this.#currentFiles(files)) continue
      const {config,library} = files, {settings} = config
      const nodes = this.cluster?.list() ?? [{id:'local',kind:'local',name:'本机',enabled:true,status:'online',hardware}]
      const models = this.#statusModels(inventory, lazy)
      const resourceModels = models.map((model,i) => {
        const {logs,logCursor} = this.entry(model.id)
        return {...model,loadedModel:files.loaded[i],logs,logCursor}
      })
      const resources = await this.resourcePool.estimate(this.#resourceInput(resourceModels,hardware,nodes,inventory),{scope:inventory})
      if (this.statusFiles !== files || !this.#currentFiles(files)) continue
      let changed = false
      for (const [i,row] of models.entries()) {
        const state = this.entry(row.id)
        const status = this.conversions.has(row.id) ? 'converting' : state.status === 'stopped' && !row.available ? 'unavailable' : state.status
        const target = state.status === 'running' && isEndpoint(state.loadedModel) ? state.loadedModel : config.models[i]
        if (status !== row.status || row.endpointVerification !== this.endpointVerificationFor(target)) { changed = true; break }
        row.inflight = state.inflight
        row.lastUsed = state.lastUsed
        row.lastError = state.lastError
        row.metrics = state.metrics
        row.conversion = this.conversions.get(row.id)?.progress ?? null
      }
      if (changed) continue
      const engine = path => ({path,exists:inventory.existing.has(path)})
      return {
        version:1,revision:config.revision,hardware,engine:engine(settings.enginePath),
        engines:{ninfer:engine(settings.enginePath),llamacpp:engine(settings.llamaEnginePath||''),'llamacpp-rpc':engine(settings.rpcEnginePath)},
        models,archivedModels:(config.archivedModels??[]).map(publicModel),...activity(models),residentImpact:this.residentImpact(),
        runtimes:structuredClone(inventory.runtimes),library:lazy ? this.#librarySummary(files,inventory) : this.librarySnapshot(library,config,inventory),scanning:Boolean(this.scanPromise),
        cluster:this.cluster?.summary()??null,nodes,resources,logs:this.tail.slice(-120),schema:SCHEMA,
        schemas:{...backendSchemas(),llamacpp:this.llamaSchema??[]},backends:this.backendStatus(inventory),settings:structuredClone(settings),
        provider:{id:'localinfer',name:'LocalInfer · 本地模型',aliases:['ninfer'],modelCount:models.filter(row => row.availableToAgents).length},
        downloadPolicy:{modelDownloads:{default:'dual',choices:['dual','ipv4','ipv6']},conversion:{family:'IPv6',fallback:false,
          auditPath:settings.conversionScript ? resolve(dirname(settings.conversionScript),'../downloads-ipv6.jsonl') : null}},
      }
    }
    throw new RuntimeError('LocalInfer 正在重新加载，请稍后重试','MANAGER_RELOADING',503)
  }
  async discoverEndpoint({engineType,backendId,baseUrl,baseURL,apiKey='',remoteModelId,signal}={}){
    const backend = backendFor(engineType ?? backendId ?? OPENAI_ENDPOINT_BACKEND)
    const normalized=normalizeBaseUrl(baseUrl??baseURL)
    if(typeof apiKey!=='string'||/[\x00-\x1f\x7f]/.test(apiKey))throw new ConfigError('端点认证无效')
    let response,payload
    try{response=await this.fetch(normalized+'/v1/models',{headers:apiKey?{authorization:'Bearer '+apiKey}:{},redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(5000)]):AbortSignal.timeout(5000)});if(!response.ok)throw new Error(`HTTP ${response.status}`);payload=await endpointPayload(response)}catch(error){throw new RuntimeError(`无法验证端点 /v1/models：${error.message}`,'ENDPOINT_UNAVAILABLE',503)}
    if(!Array.isArray(payload?.data)||payload.data.some(row=>typeof row?.id!=='string'||!row.id||row.id.length>4096||/[\x00-\x1f\x7f]/.test(row.id)))throw new RuntimeError('端点未返回有效 OpenAI 模型列表','INVALID_ENDPOINT_CATALOG',502)
    const models = [...new Map(payload.data.map(row => [row.id, {
      id: row.id, name: typeof row.name === 'string' ? row.name : row.id,
      ...readEndpointModelDefaults(row),
    }])).values()]
    if(remoteModelId&&!models.some(row=>row.id===remoteModelId))throw new RuntimeError('端点未实际提供所选模型 '+remoteModelId,'ENDPOINT_MODEL_MISMATCH',409)
    return {ok:true,backendId:backend.id,baseUrl:normalized,models,modelIds:models.map(row=>row.id),verifiedAt:new Date().toISOString()}
  }
  async importEndpoint(input){
    if (input?.deviceBinding != null) throw new ConfigError('已有服务不接受本机设备绑定')
    const result=await this.discoverEndpoint(input),remoteModelId=input.remoteModelId||(result.models.length===1?result.models[0].id:'')
    if(!remoteModelId)throw new ConfigError('端点有多个模型，请选择实际模型标识 remoteModelId')
    if(!result.modelIds.includes(remoteModelId))throw new RuntimeError('端点未提供所选模型','ENDPOINT_MODEL_MISMATCH',409)
    return this.createModel({...input,engineType:result.backendId,connectMode:'endpoint',baseUrl:result.baseUrl,remoteModelId},{verification:result})
  }
  async allocateLocalModelPort(host, reserved, signal) {
    if (host !== '127.0.0.1' && host !== '::1') throw new ConfigError('托管服务 host 仅支持本机监听地址')
    for (let attempt = 0; attempt < 16; attempt++) {
      signal?.throwIfAborted()
      let port
      try {
        port = await probePort(host, 0)
      } catch {
        signal?.throwIfAborted()
        throw new RuntimeError(`无法在 ${host} 分配本机模型端口`, 'MODEL_PORT_UNAVAILABLE', 503)
      }
      signal?.throwIfAborted()
      if (this.closed) throw new RuntimeError('LocalInfer 正在重新加载，请稍后登记', 'MANAGER_RELOADING', 503)
      if (port >= 1024 && !reserved.has(port)) return port
    }
    throw new RuntimeError('无法分配空闲的本机模型端口', 'MODEL_PORT_UNAVAILABLE', 503)
  }
  async importLocalModel(input, { signal, onRegister } = {}) {
    if (!plainObject(input)) throw new ConfigError('需要模型配置对象')
    signal?.throwIfAborted()
    validateDeviceBinding(input)
    if (input.port != null || isEndpoint(input)) return this.createModel(input, {onRegister})

    const config = this.config
    const port = await this.allocateLocalModelPort(localHost(input.options?.host), configuredModelPorts(config), signal)
    signal?.throwIfAborted()
    if (this.closed) throw new RuntimeError('LocalInfer 正在重新加载，请稍后登记', 'MANAGER_RELOADING', 503)
    if (this.config !== config && configuredModelPorts(this.config).has(port)) {
      throw new RuntimeError('分配的模型端口已被其他配置使用，请重新导入', 'MODEL_PORT_UNAVAILABLE', 409)
    }
    return this.createModel({ ...input, port }, {onRegister})
  }
  async copyModel(input, { signal, onRegister, onPreview } = {}) {
    signal?.throwIfAborted()
    const config = this.config, draft = instanceDraft(this, input), { model } = draft
    const reserved = configuredModelPorts(config)
    for (const { loadedModel } of this.runtime.values()) if (loadedModel) reserved.add(loadedModel.port)
    for (const row of config.models) for (const preset of row.launchPresets ?? []) {
      if (preset.patch.port) reserved.add(preset.patch.port)
    }
    if (model.port === undefined) model.port = await this.allocateLocalModelPort(localHost(model.options.host), reserved, signal)
    else {
      if (reserved.has(model.port)) throw new RuntimeError('端口已由路由、模型或预设保留。', 'LAUNCH_PORT_IN_USE', 409)
      await requireFreePort(model)
    }
    // The port probe is the only await. Recheck the source revision and perform
    // all file, runtime and worker checks synchronously up to the store commit.
    signal?.throwIfAborted()
    if (this.closed) throw new RuntimeError('LocalInfer 正在重新加载。', 'MANAGER_RELOADING', 503)
    this.#checkConfig(config)
    if (this.runtime.has(model.id) || [...this.runtime.values()].some(state => state.loadedModel?.port === model.port)) {
      throw new RuntimeError('运行中的实例已变化，请重新预览。', 'MODEL_CONFIG_CHANGED', 409)
    }
    const result = preflightInstance(this, draft)
    if (draft.preview) {
      onPreview?.(structuredClone(model))
      return { ...result, revision: config.revision }
    }
    // Host-only synchronous precommit: attach the reviewed version lock in
    // the same atomic config write as the new instance, never from input.
    onRegister?.(model)
    let next
    try { next = this.store.update(value => value.models.push(model)) }
    catch { throw new RuntimeError('无法保存新实例，请检查配置和本机存储。', 'MODEL_COPY_SAVE_FAILED', 500) }
    this.artifactCache.clear()
    this.emit('catalog'); this.emit('change')
    return { ...result, revision: next.revision }
  }
  createModel(input,{verification,onRegister}={}){
    if(!input||typeof input!=='object'||Array.isArray(input))throw new ConfigError('需要模型配置对象')
    validateDeviceBinding(input)
    const backend=backendFor(input.engineType??input.backendId??'ninfer'),path=input.modelPath??input.artifactPath??input.sourcePath??''
    const endpoint = input.connectMode === 'endpoint'
    const managedGguf = !endpoint && isLlamaBackend(backend.id)
    const launchProfile = input.launchProfile
    if (launchProfile !== undefined && (!managedGguf || !backend.launchProfiles.includes(launchProfile))) {
      throw new ConfigError('此模型不支持所选启动配置')
    }
    if (backend.endpointOnly && !endpoint) throw new ConfigError('此后端仅连接已有服务，请验证并导入服务端点')
    if (endpoint && !verification) throw new ConfigError('现有服务请通过 import-endpoint 操作验证并导入')
    let base=String(input.id||input.name||basename(path)||backend.id).toLowerCase().replace(/[^a-z0-9_.-]+/g,'-').replace(/^[^a-z0-9]+/,'').slice(0,90)||backend.id,id=base,n=1
    if(input.id&&this.config.models.some(row=>row.id===id))throw new ConfigError('模型标识已存在',409)
    while(this.config.models.some(row=>row.id===id))id=base+'-'+n++
    let port=input.port??19000;while(!input.port&&(this.config.models.some(row=>row.port===port)||port===this.config.settings.routerPort))port++
    if (input.options !== undefined && !plainObject(input.options)) throw new ConfigError('options 必须是 JSON 对象')
    const defaults = modelDefaults(backend.id)
    if (backend.id === 'ninfer') {
      delete defaults.spec
      delete defaults['draft-tokens']
      defaults['ngram-draft-tokens'] = 0
    }
    if (isLlamaBackend(backend.id)) defaults['spec-type'] = 'none'
    const overrides = structuredClone(input.options ?? {})
    const useCpuProfile = managedGguf && (launchProfile === 'cpu' || (launchProfile === undefined && input.options === undefined && !input.deviceBinding))
    let options = overrides
    if (!managedGguf && (input.options === undefined || ['sglang', 'vllm', 'radiance', 'basalt'].includes(backend.id))) {
      options = { ...defaults, ...overrides }
    }
    const model = {
      id, name: input.name || basename(path) || input.remoteModelId || id, engineType: backend.id,
      connectMode: endpoint ? 'endpoint' : 'managed', engineRuntimeId: input.engineRuntimeId ?? '',
      enginePath: input.enginePath ?? input.pythonPath ?? '', nodeId: 'local',
      sourcePath: path, artifactPath: path, modelPath: path, draftPath: input.draftPath ?? '', engramPath: input.engramPath ?? '',
      port, enabled: input.enabled ?? true, options, env: input.env ?? {}, extraArgs: input.extraArgs ?? [],
      ...(input.deviceBinding !== undefined ? { deviceBinding: structuredClone(input.deviceBinding) } : {}),
      reasoningMode: input.reasoningMode ?? 'none', reasoningEfforts: input.reasoningEfforts ?? [{ id: 'none', name: '默认' }],
      defaultReasoningEffort: input.defaultReasoningEffort ?? '',
      ...(input.contextWindow ? { contextWindow: input.contextWindow } : {}),
      ...(input.laneContexts !== undefined ? { laneContexts: structuredClone(input.laneContexts) } : {}),
      ...(endpoint ? { baseUrl: verification.baseUrl, apiKey: input.apiKey ?? '', remoteModelId: input.remoteModelId } : {}),
    }
    let artifact, runtime
    if (!endpoint) {
      artifact = this.artifact(model)
      if (!artifact.available) throw new RuntimeError(artifact.error ?? '本地模型不完整', 'MODEL_NOT_READY', 409)
      useFirstGgufShard(model, artifact.firstShardPath)
    }
    if (!endpoint && !model.engineRuntimeId && !model.enginePath) {
      const readyIds = this.runtimes.list().filter(row => row.backendId === backend.id && row.status === 'ready').map(row => row.id)
      const choice = this.importRuntimeChoice(backend.id, readyIds)
      if (choice.runtimeSelectionRequired) {
        throw new RuntimeError(`请选择本次登记要使用的 ${backend.name} 运行时`, 'RUNTIME_SELECTION_REQUIRED', 409)
      }
      if (choice.defaultRuntimeId) model.engineRuntimeId = choice.defaultRuntimeId
    }
    if (model.engineRuntimeId) {
      runtime = this.runtimes.resolve(model.engineRuntimeId, { env: model.env })
      if (runtime.backendId !== backend.id) throw new ConfigError('运行时后端与模型后端不匹配')
      model.enginePath = ''
    }
    if (useCpuProfile) {
      const flags = (runtime ?? this.resolvedRuntimeFor(model)).flags
      const cpuOptions = initialGgufOptions(artifact.contextWindow, flags)
      if (launchProfile === 'cpu' && !Object.hasOwn(cpuOptions, 'n-gpu-layers') && !Object.hasOwn(cpuOptions, 'device')) {
        throw new ConfigError('所选运行时未报告 CPU 配置所需的设备或卸载参数。请选择引擎默认。')
      }
      if (Object.hasOwn(overrides, 'gpu-layers')) delete cpuOptions['n-gpu-layers']
      model.options = { ...cpuOptions, ...overrides }
    }
    if (model.deviceBinding) validateDeviceBinding(model, runtime ?? this.resolvedRuntimeFor(model))
    this.deployments?.catalog?.assertRegistration(model)
    onRegister?.(model)
    const next=this.store.update(value=>value.models.push(model))
    if (verification) this.endpointChecks.set(id, { model, verification: {
      verifiedAt: verification.verifiedAt, modelIds: [...verification.modelIds], baseUrl: verification.baseUrl,
    } })
    this.artifactCache.clear();this.emit('catalog');this.emit('change')
    return {ok:true,id,revision:next.revision,model:{...publicModel(model),launchScript:this.defaultLaunchScript(model)}}
  }
  applyDeploymentEndpointDefaults(model, advertised) {
    if (!model.deploymentId || !this.deployments) return
    let row
    try { row = this.deployments.plan().models.find(item => item.id === model.deploymentId) }
    catch { return } // A connected endpoint remains usable when its plan is unavailable.
    if (!row || !isDeploymentEndpoint(row, model)) return
    return applyDeploymentModelDefaults(model, row, deploymentRecipeDefaults(row), {
      advertised, reuseActive: true, keepPreferences: Boolean(model.deploymentReasoningCustomized),
    })
  }

  async verifyEndpoint(model, { refresh = false, signal } = {}) {
    const state = this.entry(model.id)
    const remember = verification => {
      // A reconnect creates a new snapshot even when the connection settings match.
      if (this.closed || (refresh && (state.loadedModel !== model || state.status !== 'running'))) return false
      const configured = this.config.models.find(row => row.id === model.id)
      const matchesConfiguration = sameEndpointConnection(model, configured)
      if (matchesConfiguration) this.endpointChecks.set(model.id, { model, verification })
      if (refresh) state.endpointVerification = verification
      return refresh || matchesConfiguration
    }
    try {
      const { verifiedAt, modelIds, baseUrl, models } = await this.discoverEndpoint({ ...model, signal })
      const advertised = model.deploymentId ? models.find(row => row.id === model.remoteModelId) : undefined
      const verification = { verifiedAt, modelIds, baseUrl, ...(advertised ? { modelDefaults: advertised } : {}) }
      remember(verification)
      return verification
    } catch (error) {
      if (remember({ verifiedAt: null, modelIds: [], baseUrl: model.baseUrl, error: error.message })) {
        state.lastError = error.message
        if (refresh) state.status = 'error'
        this.emit('catalog')
        this.emit('change')
      }
      throw error
    }
  }
  refreshLoadedEndpoint(model) {
    let pending = this.endpointRefreshes.get(model)
    if (!pending) {
      pending = this.verifyEndpoint(model, { refresh: true }).finally(() => this.endpointRefreshes.delete(model))
      this.endpointRefreshes.set(model, pending)
    }
    return pending
  }
  async readRemoteProcessStatus(model, timeoutMs = REMOTE_PROCESS_TIMEOUT_MS) {
    try {
      return await this.cluster.runtime(model, { signal: AbortSignal.timeout(timeoutMs), includeLogs: false })
    } catch {
      // An unsuccessful status query leaves the process state unknown.
      return null
    }
  }
  recordRemoteTunnelLoss(id, error) {
    const state = this.runtime.get(id)
    if (this.closed || state?.status !== 'running') return
    state.status = 'error'
    state.lastError = error?.message ?? 'SSH 推理隧道已断开，可重新启动模型'
    this.emit('catalog')
    this.emit('change')
  }
  async recordRemoteProcessExit(model, state, message) {
    Object.assign(state, { status: 'error', remotePID: null, startup: null, lastError: message })
    const cleanup = this.cluster.releaseStoppedTunnel(model)
    this.log(model.id, message)
    this.emit('catalog')
    try { await cleanup }
    catch (error) { this.log(model.id, 'SSH 隧道清理失败：' + error.message) }
  }
  async verifyLoadedRemoteProcess(model, state) {
    const observed = await this.readRemoteProcessStatus(model)
    if (this.closed || state.loadedModel !== model || state.status !== 'running' || observed?.status !== 'stopped') return
    await this.recordRemoteProcessExit(model, state, '远端模型进程已停止，可重新启动模型')
  }
  refreshLoadedRemoteProcess(model, state, force) {
    let check = this.remoteProcessChecks.get(model)
    if (!check) {
      check = { lastCheckAt: 0, pending: null }
      this.remoteProcessChecks.set(model, check)
    }
    if (check.pending) return check.pending
    const now = Date.now()
    if (!force && now - check.lastCheckAt < 10000) return
    check.lastCheckAt = now
    check.pending = this.verifyLoadedRemoteProcess(model, state).finally(() => { check.pending = null })
    return check.pending
  }
  async refreshEndpoints({ force = false } = {}) {
    if (this.closed) return
    const checks = []
    for (const state of this.runtime.values()) {
      if (state.status !== 'running') continue
      const model = state.loadedModel
      if (model?.remoteBinding && this.cluster?.runtime) {
        checks.push(this.refreshLoadedRemoteProcess(model, state, force))
      } else if (state.external && isEndpoint(model) && (force || Date.now() - Date.parse(state.endpointVerification?.verifiedAt ?? 0) >= 10000)) {
        checks.push(this.refreshLoadedEndpoint(model).catch(() => {}))
      }
    }
    await Promise.all(checks)
  }
  configure(id,patch,{localLaunch,expectedRevision}={}){
    const current = this.model(id)
    if (expectedRevision !== undefined && this.config.revision !== expectedRevision) {
      throw new RuntimeError('模型配置已变化，请刷新后重新确认。','MODEL_CONFIG_CHANGED',409)
    }
    const allowed=new Set([...LAUNCH_PATCH_FIELDS,'apiKey'])
    if(!patch||typeof patch!=='object'||Array.isArray(patch)||Object.keys(patch).some(k=>!allowed.has(k)))throw new ConfigError('配置包含不支持的字段')
    patch=structuredClone(patch)
    if(patch.modelPath!==undefined){patch.sourcePath=patch.modelPath;patch.artifactPath=patch.modelPath}
    if (patch.baseUrl) patch.baseUrl = normalizeBaseUrl(patch.baseUrl)
    if (patch.apiKey === undefined || patch.apiKey === '[hidden]' || patch.apiKey === '********') delete patch.apiKey
    if (patch.apiKey === null) patch.apiKey = ''
    const proposed = {...current, ...patch}
    // Revocation must still work after the runtime was removed or its
    // device settings became incompatible. Other edits still need validation.
    const revokeOnly = patch.enabled === false && Object.keys(patch).length === 1
    if (proposed.deviceBinding != null && !revokeOnly) {
      if (patch.engineRuntimeId) proposed.enginePath = ''
      else if (patch.enginePath) proposed.engineRuntimeId = ''
      validateDeviceBinding(proposed)
      this.resolvedRuntimeFor(proposed)
    }
    if (localLaunch) {
      // The shortcut approves a local registration only. A preset can change
      // placement independently of its parent. Check the stored version, not a
      // UI-supplied list of hosts. Normal explicit plan management is separate.
      const {mode,name,updatedAt}=localLaunch
      const preset=mode==='preset' ? selectedPreset(current,{name,updatedAt}) : null
      const local=row=>this.supportsLaunchScript(row) && !row.remoteBinding && !row.deploymentId &&
        !row.rpcNodeIds?.length && !row.options?.rpc && !row.nodeIds?.some(node=>node!=='local')
      if (expectedRevision==null || current.enabled!==false || patch.enabled!==true || !['manual','auto','preset'].includes(mode) ||
          !local(current) || !local(proposed) || (preset && !local({...current,...preset.patch}))) {
        throw new RuntimeError('仅可在这里启用并启动本机配置，请在详情中核对目标。','MODEL_CONFIG_CHANGED',409)
      }
    }
    const nodeId = proposed.nodeId ?? 'local'
    if (nodeId !== 'local' && !isEndpoint(proposed)) {
      if (proposed.engineRuntimeId || nodeId !== (current.nodeId ?? 'local') && this.cluster?.node?.(nodeId)?.kind === 'ssh') {
        throw new RuntimeError('请在部署节点扫描并登记同机的模型与运行时', 'REMOTE_NODE_BINDING_REQUIRED', 409)
      }
    }
    if ((isEndpoint(current) || isEndpoint(proposed)) && current.apiKey && !Object.hasOwn(patch, 'apiKey')) {
      const origin = model => isEndpoint(model) && model.baseUrl ? new URL(normalizeBaseUrl(model.baseUrl)).origin : null
      if (origin(current) !== origin(proposed)) {
        throw new RuntimeError('服务来源已变更，请填写新密钥或清除已保存的密钥', 'ENDPOINT_KEY_RECONFIRM_REQUIRED', 409)
      }
    }
    if (current.remoteBinding) {
      const fixed = ['nodeId','engineType','enginePath','engineRuntimeId','sourcePath','artifactPath','modelPath','connectMode','baseUrl','remoteModelId','engramPath','draftPath']
      if (fixed.some(key => (proposed[key] ?? '') !== (current[key] ?? ''))) {
        throw new ConfigError('远端模型和运行时路径由目录登记决定')
      }
    }
    if (current.deploymentId && (!isEndpoint(proposed) || proposed.engineType !== current.engineType)) {
      throw new ConfigError('已有部署的后端与连接方式由部署方案管理')
    }
    this.deployments?.catalog?.assertRegistration(proposed)
    if(patch.engineRuntimeId){const runtime=this.runtimes.resolve(patch.engineRuntimeId,{env:proposed.env});if(runtime.backendId!==(proposed.engineType??'ninfer'))throw new ConfigError('运行时后端与模型后端不匹配')}
    if (!isEndpoint(proposed) && (proposed.nodeId ?? 'local') === 'local' && patch.engineType && patch.engineType !== current.engineType) {
      const info = this.artifact(proposed)
      if (!info.available) throw new RuntimeError(info.error || '本机权重与所选后端不匹配', 'INCOMPATIBLE_MODEL_BINDING', 409)
    }
    const running=this.entry(id)
    if(['starting','stopping'].includes(running.status)||this.conversions.has(id)||this.presetCommits.has(id))throw new RuntimeError('请等当前操作完成后保存配置','MODEL_BUSY',409)
    const next = this.store.update(value => {
      const model = value.models.find(item => item.id === id)
      if (model.deploymentId && ['reasoningMode', 'reasoningEfforts', 'defaultReasoningEffort'].some(key =>
        Object.hasOwn(patch, key) && JSON.stringify(model[key]) !== JSON.stringify(patch[key]))) {
        model.deploymentReasoningCustomized = true
      }
      if (Object.hasOwn(model, 'rpcPlan') && Object.hasOwn(patch, 'rpcNodeIds') && !isDeepStrictEqual(model.rpcNodeIds, patch.rpcNodeIds)) {
        model.rpcPlan = bindRPCPlan(this.cluster, proposed, model.rpcPlan)
      }
      Object.assign(model, structuredClone(patch))
      if (patch.engineRuntimeId) model.enginePath = ''
      else if (patch.enginePath) model.engineRuntimeId = ''
      if (patch.defaultReasoningEffort !== undefined) {
        if (isLlamaBackend(model.engineType)) {
          if (patch.defaultReasoningEffort==='') delete model.options['reasoning-effort']
          else model.options['reasoning-effort'] = patch.defaultReasoningEffort
          delete model.options['default-reasoning-effort']
        } else if (model.engineType === 'ninfer' || !model.engineType) {
          if (patch.defaultReasoningEffort==='') delete model.options['default-reasoning-effort']
          else model.options['default-reasoning-effort'] = patch.defaultReasoningEffort
        }
      }
      if (model.options.port !== undefined) {
        model.port = model.options.port
        delete model.options.port
      }
    })
    if (isEndpoint(current) && !sameEndpointConnection(current, proposed)) this.endpointChecks.delete(id)
    this.artifactCache.clear();this.emit('catalog');this.log(id,'配置已保存；运行中的模型将在重新加载后采用新参数。')
    return {ok:true,revision:next.revision,restartRequired:running.status==='running'}
  }
  async updateSettings(patch,{expectedResidents}={}){
    const allowed=new Set(['enginePath','modelRoots','managedDirectory','pinnedModelIds','hiddenBackends','startupTimeoutMs','idleUnloadSeconds','routerPort','pythonPath','conversionScript','multiModel','maxLoadedModels','rpcEnginePath','llamaEnginePath'])
    if(!patch||typeof patch!=='object'||Array.isArray(patch)||Object.keys(patch).some(k=>!allowed.has(k)))throw new ConfigError('全局配置包含不支持的字段')
    if (Object.hasOwn(patch, 'managedDirectory')) patch = { ...patch, managedDirectory: resolveManagedDirectory(patch.managedDirectory) }
    if(patch.routerPort!==undefined&&patch.routerPort!==this.config.settings.routerPort)throw new ConfigError('路由端口在插件重新加载后配置；当前会话请保持此端口')
    if (patch.multiModel !== false) return this.#saveSettings(patch)
    // Capture the confirmation before queuing, but choose and verify actual
    // residents only inside the same serial section as stop and save.
    const expected = Array.isArray(expectedResidents) ? new Map(expectedResidents.map(row => [row?.id, row?.startedAt])) : null
    const keeper = expectedResidents?.[0]?.id, expectedCount = expectedResidents?.length
    patch = structuredClone(patch)
    return this.serial(async () => {
      validateSettings({...this.config.settings,...patch})
      const resident = this.residentImpact()
      if (resident.length > 1 && expectedResidents !== undefined && (!expected || expected.size !== expectedCount ||
          expected.size !== resident.length || resident[0].id !== keeper ||
          resident.some(({id,startedAt}) => expected.get(id) !== startedAt))) {
        throw new RuntimeError('驻留模型已经变化，请重新确认关闭共存', 'RESIDENTS_CHANGED', 409)
      }
      if(resident.slice(1).some(({id})=>this.entry(id).inflight))throw new RuntimeError('仍有模型正在生成，暂时不能关闭多模型共存','MODEL_BUSY',409)
      for (const {id} of resident.slice(1)) await this.stopInternal(id)
      return this.#saveSettings(patch)
    })
  }
  #saveSettings(patch){
    const next = this.store.update(value => {
      const previousDirectory = value.settings.managedDirectory
      if (Object.hasOwn(patch, 'managedDirectory') && previousDirectory && previousDirectory !== patch.managedDirectory) {
        value.settings.managedDirectoryHistory = [...new Set([
          ...(value.settings.managedDirectoryHistory ?? []), previousDirectory,
        ])].filter(path => path !== patch.managedDirectory)
      }
      Object.assign(value.settings, structuredClone(patch))
    })
    this.emit('catalog');this.log(null,'全局配置已保存。')
    return { ok: true, revision: next.revision,
      ...(Object.hasOwn(patch, 'managedDirectory') ? { managedStorage: { path: next.settings.managedDirectory } } : {}),
    }
  }
  supportsLaunchScript(model) {
    return !isEndpoint(model) && !backendFor(model.engineType).endpointOnly && (model.nodeId??'local')==='local'
  }
  launchTarget(id,patch={}) {
    const configured=this.model(id)
    if(!this.supportsLaunchScript(configured))throw launchError('此模型由远端或服务端点管理','LAUNCH_NOT_MANAGED',409)
    if(!plainObject(patch)||Object.keys(patch).some(key=>!LAUNCH_PATCH_FIELDS.includes(key)))throw new ConfigError('启动配置包含不支持的字段')
    patch=structuredClone(patch)
    for(const key of TRANSPORT_FIELDS) {
      if(!Object.hasOwn(patch,key))continue
      const fallback=key==='nodeId'?'local':key==='connectMode'?'managed':''
      const proposed=key==='connectMode'&&patch[key]==='local'?'managed':patch[key]
      if(proposed!==(configured[key]??fallback))throw launchError('启动脚本不能更改模型连接方式或远端节点','MANAGED_LAUNCH_ARGUMENT')
      delete patch[key]
    }
    const model={...structuredClone(configured),...patch,launchPresets:undefined}
    if(patch.modelPath&&patch.artifactPath===undefined){model.artifactPath=patch.modelPath;model.sourcePath=patch.sourcePath??patch.modelPath}
    if(patch.engineRuntimeId)model.enginePath=''
    else if(patch.enginePath&&patch.engineRuntimeId===undefined)model.engineRuntimeId=''
    if(!plainObject(model.options)||Object.hasOwn(patch.options??{},'api-key'))throw new ConfigError('请通过已保存的模型配置管理认证')
    if(patch.options&&Object.hasOwn(configured.options,'api-key'))model.options['api-key']=configured.options['api-key']
    validateModel(model)
    if(model.port===this.config.settings.routerPort||this.config.models.some(other=>other.id!==id&&other.port===model.port))throw launchError('启动端口已预留给本地路由或另一个模型','LAUNCH_PORT_IN_USE',409)
    return model
  }
  launchPatch(model) {
    const patch=structuredClone(Object.fromEntries(LAUNCH_PATCH_FIELDS.filter(key=>!TRANSPORT_FIELDS.includes(key)&&model[key]!==undefined).map(key=>[key,model[key]])))
    patch.engramPath??=''
    patch.deviceBinding??=null
    delete patch.options['api-key']
    return patch
  }
  launchBindings(model,runtime,{preflightRPC=false}={}) {
    const bindings={host:localHost(model.options.host),port:String(model.port),'api-key':MANAGED_KEY}
    if (model.engineType === 'tensorfold') {
      bindings.drafter = model.draftPath || 'none'
      bindings['no-update-check'] = true
      if (model.deviceBinding) bindings.backend = 'cuda'
    }
    if(isLlamaBackend(model.engineType)) {
      if(model.rpcNodeIds?.length) {
        if(model.options.rpc)throw new ConfigError('请选择 RPC 节点或手动 RPC 地址其中一种')
        if(!this.cluster)throw new ConfigError('当前没有 RPC 节点管理器')
        // The cached capability can describe a *different* executable after
        // reload. Check the saved addresses here, then probe the actual client
        // and require rpcArguments again when compiling the final command.
        bindings.rpc=preflightRPC && this.cluster.rpc?.clientSupported === false
          ? model.rpcNodeIds.map(id => validateRPCEndpoint(this.cluster.node(id).rpcEndpoint)).join(',')
          : this.cluster.rpcArguments(model.rpcNodeIds)[1]
      } else bindings.rpc=model.options.rpc||undefined
    }
    if(model.engineType==='basalt')bindings.python=runtime.launchPython||undefined
    return bindings
  }
  validateLaunchAssets(model,{draftPath, fresh=false}={}) {
    const selected = primaryModelPath(model)
    if(!selected||!isAbsolute(selected))throw new RuntimeError('主模型需要绝对本地路径','MODEL_NOT_READY',409)
    const info=fresh ? inspectLocalArtifact(artifactInput(model,this.library),new Map()) : this.artifact(model)
    if(!info.available)throw new RuntimeError(info.error||'本地模型不完整','MODEL_NOT_READY',409)
    const path = info.firstShardPath ?? selected
    if (model.engineType === 'tensorfold' && model.draftPath) {
      const draft = inspectHfDirectory(model.draftPath)
      if (!draft.available || draft.kind !== 'draft') {
        throw new RuntimeError('TensorFold 草稿需要完整的本机草稿权重目录', 'DRAFT_NOT_READY', 409)
      }
    }
    const llama=isLlamaBackend(model.engineType)
    if(llama) {
      const main=inspectResourceMetadata(path)
      const hasPle=main.metadata?.['general.architecture']==='qwen4exp'&&main.metadata?.['qwen4exp.ple.ngram_size']
      if(hasPle||model.engramPath) {
        const entry=this.library.entries.find(item=>item.path===path)
        const files = (info.files ?? entry?.files)?.map(file => file.path) ?? [path]
        const embedded=files.some(file=>inspectResourceMetadata(file).tensors?.some(tensor=>tensor.name===ENGRAM_TENSOR))
        if(hasPle&&!embedded&&!model.engramPath)throw new RuntimeError('此 Qwen4 GGUF 需要单独的 Engram GGUF','ENGRAM_REQUIRED',409)
        if(model.engramPath&&(!hasPle||embedded))throw new RuntimeError('请为需要独立 Engram 的 Qwen4 主模型选择配对文件','ENGRAM_INCOMPATIBLE',409)
      }
      if(model.engramPath?.includes(','))throw new RuntimeError('Engram 路径不能包含逗号','ENGRAM_INCOMPATIBLE',409)
      if(draftPath||usesExternalDraft(model.options)&&model.draftPath) {
        const draft=draftPath??model.draftPath
        const metadata=isAbsolute(draft)&&inspectResourceMetadata(draft)
        if(metadata?.format!=='gguf'||!metadata.available||!metadata.tensors?.some(tensor=>tensor.name!==ENGRAM_TENSOR))throw new RuntimeError('推测解码需要完整的本地草稿 GGUF','DRAFT_NOT_READY',409)
      }
    }
    if(model.engramPath) {
      const engram=inspectResourceMetadata(model.engramPath)
      const table=engram.tensors?.find(tensor=>tensor.name===ENGRAM_TENSOR)
      if(!engram.available||engram.format!=='gguf'||table?.shape.length!==2||engram.tensors.some(tensor=>![ENGRAM_TENSOR,'per_layer_token_embd.scale'].includes(tensor.name))||realpathSync(path)===realpathSync(model.engramPath))throw new RuntimeError('Engram 需要独立且完整的 GGUF 嵌入表','ENGRAM_NOT_READY',409)
      if(llama) {
        const width=inspectResourceMetadata(path).metadata?.['qwen4exp.embedding_length_per_layer_input']
        if(width&&table.shape[0]!==width)throw new RuntimeError('Engram 表的行宽与主模型不兼容','ENGRAM_INCOMPATIBLE',409)
      }
    }
    const spec=model.engineType==='ninfer'||!model.engineType?model.options.spec:undefined
    if(spec&&!info.components.includes(spec))throw new RuntimeError(`模型产物不含 ${spec} 组件，请重新转换或更改推测解码设置`,'MISSING_COMPONENT',400)
    if(model.options.vision&&!info.components.includes('vision')&&model.engineType==='ninfer')throw new RuntimeError('模型产物不含视觉组件','MISSING_COMPONENT',400)
    return info
  }
  checkLaunchOptions(backend,runtime,tuning) {
    if(!runtime.flags?.length||backend.id==='ninfer')return
    const supported=(key,spelling)=>runtime.flags.includes(key)||runtime.flags.includes(spelling?.replace(/^--/,''))||key==='ple'&&runtime.flags.includes('shard')||key==='spec-draft-model'&&runtime.flags.includes('model-draft')||key==='n-gpu-layers'&&runtime.flags.includes('gpu-layers')
    const unsupported=tuning.filter(row=>row.active!==false&&!supported(row.key,row.spelling)).map(row=>'--'+row.key)
    if(unsupported.length)throw new RuntimeError('所选运行时不支持参数：'+[...new Set(unsupported)].join(', '),'RUNTIME_OPTIONS_UNSUPPORTED',400)
  }
  command(model,{preview=false,runtime,automatic=false,scriptOnly=false}={}){
    const backend=backendFor(model.engineType)
    if(isEndpoint(model))throw new ConfigError('现有服务由连接验证管理，不创建本地进程')
    if(backend.endpointOnly)throw new RuntimeError('此后端通过当前部署方案启动，模型只连接验证后的服务端点','DEPLOYMENT_MANAGED_BACKEND',409)
    if(backend.launchKind==='unverified')throw new RuntimeError(backend.unavailableReason,'BACKEND_CLI_UNVERIFIED',409)
    runtime??=this.resolvedRuntimeFor(model,{launch:!preview})
    validateDeviceBinding(model,runtime)
    if(!runtime.path||!isAbsolute(runtime.path))throw new RuntimeError(`${backend.name} 需要所选运行时的绝对可执行路径`,'ENGINE_NOT_READY',409)
    if(!preview&&!['ninfer','llamacpp'].includes(backend.id)&&runtime.status!=='ready')throw new RuntimeError('后端必须先通过版本和服务 CLI 验证','RUNTIME_NOT_READY',409)
    const llama=isLlamaBackend(backend.id), options={...model.options}, bindings=this.launchBindings(model,runtime,{preflightRPC:automatic && preview})
    const strict=llama?runtime.source==='registered'||Boolean(model.engramPath):['sglang','vllm','radiance','basalt','tensorfold'].includes(backend.id)
    const args=backend.module?['-m',backend.module]:backend.launchSubcommand?[backend.launchSubcommand]:[]
    if(backend.modelFlag&&!backend.launchSubcommand)args.push('--'+backend.modelFlag)
    const modelIndex = args.length
    let keyIndex
    args.push(primaryModelPath(model), '--'+backend.modelIdFlag, servedModelId(model))
    for (const [key, value] of Object.entries(bindings)) {
      if (value === undefined) continue
      args.push('--' + key)
      if (key === 'api-key') keyIndex = args.length
      if (value !== true) args.push(value)
    }
    for(const key of ['model-id','alias','model','rpc',backend.modelIdFlag,...Object.keys(bindings)])delete options[key]
    if(backend.id!=='ninfer')delete options['default-reasoning-effort']
    const runtimeArgs=validateExtraArguments(runtime.extraArgs??[])
    if (backend.id === 'tensorfold' && (runtimeArgs.length || model.extraArgs?.length)) throw new ConfigError('单机 TensorFold 运行时不接受额外启动参数')
    if(llama) {
      for(const key of ['request-log-jsonl','request-log-max-mib','request-log-keep'])delete options[key]
      if(model.engramPath) {
        if(!preview&&!runtime.flags?.some(flag=>flag==='ple'||flag==='shard'))throw new RuntimeError('所选 llama.cpp 运行时不支持 --ple/--shard','ENGRAM_RUNTIME_UNSUPPORTED',409)
        args.push(runtime.flags?.includes('shard')&&!runtime.flags.includes('ple')?'--shard':'--ple',model.engramPath,'-ot',ENGRAM_CPU_OVERRIDE)
        if(options['override-tensor']===ENGRAM_CPU_OVERRIDE)delete options['override-tensor']
        if(!options['load-mode']&&!options['no-mmap']&&!options.mmap&&(!runtime.flags?.length||runtime.flags.includes('load-mode')))options['load-mode']='mmap'
      }
    }
    if(backend.id==='ninfer' && (!automatic || ['request-log-jsonl','request-log-max-mib','request-log-keep'].every(flag=>runtime.flags.includes(flag)))) {
      options['request-log-jsonl']??=join(this.logDir,model.id+'-requests.jsonl')
      options['request-log-max-mib']??=16
      options['request-log-keep']??=2
    }
    if(llama||backend.id==='ninfer')args.push(...runtimeArgs)
    const tuning=[]
    for(const [key,value] of Object.entries(options)) {
      if(!isActiveOption(value))continue
      const spelling=llama&&key==='n-gpu-layers'&&runtime.flags?.includes('gpu-layers')&&!runtime.flags.includes(key)?'--gpu-layers':'--'+key
      tuning.push({key,spelling})
      args.push(spelling)
      if(value!==true)args.push(String(value))
    }
    if(llama&&usesExternalDraft(model.options)&&model.draftPath)args.push(runtime.flags?.includes('model-draft')&&!runtime.flags.includes('spec-draft-model')?'--model-draft':'--spec-draft-model',model.draftPath)
    if(automatic||!preview&&strict)this.checkLaunchOptions(backend,runtime,tuning)
    if(!llama&&backend.id!=='ninfer')args.push(...runtimeArgs)
    args.push(...validateExtraArguments(model.extraArgs))
    if (preview && scriptOnly) return {file:runtime.path,args}
    const env = offlineEnvironment(mergeRuntimeEnvironment(runtime.env))
    applyDeviceBinding(env,model.deviceBinding)
    if (backend.id === 'tensorfold') Object.assign(env, {TENSORFOLD_NO_LIVE:'1', TENSORFOLD_NO_UPDATE_CHECK:'1'})
    return {file:runtime.path,args,modelIndex,keyIndex,cwd:runtime.directory??dirname(runtime.path),runtime:{id:runtime.id??null,name:runtime.name,backendId:backend.id,module:backend.module,path:runtime.path,version:runtime.version??'',source:runtime.source,status:runtime.status,capabilities:runtime.capabilities},env}
  }
  engramChoicesFor(model,inventory,common) {
    if(!this.supportsLaunchScript(model)||!isLlamaBackend(model.engineType)&&model.engineType!=='basalt')return []
    const choices=new Map(common?.choices)
    const add=(path,name)=>{if(typeof path==='string'&&isAbsolute(path)&&(inventory ? inventory.existing.has(path) : existsSync(path)))choices.set(path,{name:name||basename(path),path})}
    if (!common?.choices) {
      for(const entry of this.library.entries)if(entry.available&&entry.components?.includes('engram'))add(entry.path,entry.name)
      for(const configured of this.config.models)if(configured.engramPath&&!choices.has(configured.engramPath))add(configured.engramPath)
      if(common)common.choices=new Map(choices)
    }
    if(Array.isArray(model.engramChoices))for(const choice of model.engramChoices)add(choice?.path,choice?.name)
    return [...choices.values()]
  }
  defaultLaunchScript(model,runtime) {
    if(!this.supportsLaunchScript(model))return null
    try{const {file,args}=this.command(model,{preview:true,scriptOnly:true,runtime});return formatLaunchScript([file,...args])}catch{return null}
  }
  remoteLaunchTarget(configured, patch = {}) {
    const adjustable = ['name', 'port', 'enabled', 'options', 'laneContexts']
    if (!plainObject(patch) || Object.keys(patch).some(key => !adjustable.includes(key))) {
      throw launchError('远端模型和运行时由同一 SSH 节点的扫描登记决定', 'MANAGED_LAUNCH_ARGUMENT')
    }
    const model = { ...structuredClone(configured), ...structuredClone(patch), launchPresets: undefined }
    validateModel(model)
    if (model.port === this.config.settings.routerPort || this.config.models.some(row => row.id !== model.id && row.port === model.port)) {
      throw launchError('启动端口已预留给路由或另一个模型', 'LAUNCH_PORT_IN_USE', 409)
    }
    return model
  }
  async remoteLaunch(id, patch, { script, signal } = {}) {
    const configured = this.model(id)
    if (typeof this.cluster?.previewTunneled !== 'function') throw launchError('当前没有 SSH 节点管理器', 'SSH_AGENT_REQUIRED', 409)
    const target = this.remoteLaunchTarget(configured, patch)
    const planned = await this.cluster.previewTunneled(target, { script, signal })
    if (this.model(id) !== configured) throw launchError('远端配置已变化，请重新预览', 'REMOTE_BINDING_STALE', 409)
    const allowed = remoteTuningKeys(target.engineType)
    if (Object.keys(planned.options).some(key => !allowed.includes(key))) {
      throw launchError('Agent 返回了未受支持的调优参数', 'INVALID_AGENT_RESPONSE', 502)
    }
    const plan = { name: target.name, port: target.port, enabled: target.enabled, options: planned.options,
      ...(target.laneContexts !== undefined && { laneContexts: target.laneContexts }) }
    this.remoteLaunchTarget(configured, plan)
    return { script: planned.script, patch: plan, presets: presetSummaries(configured) }
  }
  launchPreview(id,patch={},options) {
    if (this.model(id).remoteBinding) return this.remoteLaunch(id, patch, options)
    const model=this.launchTarget(id,patch)
    const {file,args}=this.command(model,{preview:true})
    return {script:formatLaunchScript([file,...args]),patch:this.launchPatch(model),presets:presetSummaries(this.model(id)),...(model.engineType==='basalt'&&model.engramPath?{preparesEngram:true}:{})}
  }
  parseLaunchTarget(model,script,runtime=this.resolvedRuntimeFor(model),optionsForBindings) {
    const backend=backendFor(model.engineType)
    const parsed=parseLaunchArguments(script,{backend,model,runtime,bindings:this.launchBindings(model,runtime,optionsForBindings)})
    const path=parsed.modelPath
    const options=Object.fromEntries(Object.entries(model.options).filter(([key,value])=>!isActiveOption(value)||['host','rpc','api-key'].includes(key)||key==='default-reasoning-effort'&&backend.id!=='ninfer'))
    Object.assign(options,parsed.options)
    if (backend.id==='tensorfold' && model.deviceBinding && model.options.backend) options.backend=model.options.backend
    const next={...model,...parsed.fields,artifactPath:path,options,extraArgs:parsed.extraArgs}
    if(backend.id!=='ninfer'&&path!==primaryModelPath(model)){next.modelPath=path;next.sourcePath=path}
    if(isLlamaBackend(backend.id)&&usesExternalDraft(options)&&!parsed.fields.draftPath)next.draftPath=''
    const reasoningKey=backend.id==='ninfer'?'default-reasoning-effort':'reasoning-effort'
    if(next.reasoningEfforts?.some(item=>item.id===options[reasoningKey]))next.defaultReasoningEffort=options[reasoningKey]
    else if(isActiveOption(model.options[reasoningKey])&&!isActiveOption(options[reasoningKey]))next.defaultReasoningEffort=''
    validateModel(next)
    validateDeviceBinding(next,runtime)
    const { firstShardPath } = this.validateLaunchAssets(next, { draftPath: parsed.fields.draftPath })
    if (firstShardPath && firstShardPath !== path) {
      useFirstGgufShard(next, firstShardPath)
      parsed.args[parsed.modelIndex] = firstShardPath
      parsed.modelPath = firstShardPath
      parsed.script = formatLaunchScript([runtime.path, ...parsed.args])
    }
    this.checkLaunchOptions(backend,runtime,parsed.tuning)
    return {...parsed,model:next}
  }
  parseLaunch(id,script,patch={},options) {
    if (this.model(id).remoteBinding) return this.remoteLaunch(id, patch, { ...options, script })
    const parsed=this.parseLaunchTarget(this.launchTarget(id,patch),script)
    return {script:parsed.script,patch:this.launchPatch(parsed.model),presets:presetSummaries(this.model(id)),...(parsed.model.engineType==='basalt'&&parsed.model.engramPath?{preparesEngram:true}:{})}
  }
  saveLaunchPreset(id,{name,script,patch={},updatedAt}={},options) {
    name=presetName(name)
    if (this.model(id).remoteBinding) {
      return this.remoteLaunch(id, patch, { ...options, script }).then(launch => this.storeLaunchPreset(id, name, launch, updatedAt))
    }
    const launch=this.parseLaunch(id,script??this.launchPreview(id,patch).script,patch)
    return this.storeLaunchPreset(id, name, launch, updatedAt)
  }
  saveConnectionPreset(id, name, updatedAt) {
    const model = this.model(id)
    if (!connectionModel(model)) throw launchError('仅已有 API 服务支持保存连接参数预设', 'LAUNCH_NOT_MANAGED', 409)
    const { presets } = this.storeLaunchPreset(id, presetName(name), { kind: 'connection', patch: connectionPatch(model) }, updatedAt)
    return { ok: true, id, presets }
  }
  storeLaunchPreset(id, name, launch, updatedAt) {
    if (this.presetCommits.has(id)) throw new RuntimeError('模型正在切换预设', 'MODEL_BUSY', 409)
    // Absence means no lanes at save time, not inheritance from a later edit.
    launch.patch.laneContexts ??= []
    if (this.supportsLaunchScript(this.model(id))) launch.patch.rpcNodeIds ??= []
    this.store.update(value=>{
      const model=value.models.find(row=>row.id===id)
      const presets=model.launchPresets??=[]
      const index=presets.findIndex(preset=>preset.name===name)
      const previous=presets[index]
      checkPresetVersion(previous, updatedAt)
      // Two saves (or delete + recreate) in one clock tick must not share a CAS token.
      this.presetClock=Math.max(Date.now(),this.presetClock+1,previous ? Date.parse(previous.updatedAt)+1 : 0)
      const payload=launch.kind==='connection'?{kind:'connection'}:{script:launch.script}
      const preset={name,...payload,patch:structuredClone(launch.patch),updatedAt:new Date(this.presetClock).toISOString()}
      if (Object.hasOwn(model, 'rpcPlan') && launch.kind !== 'connection') {
        // Keep the preset's own target, even if the model is later re-bound.
        preset.rpcPlan = bindRPCPlan(this.cluster, preset.patch, model.rpcPlan)
      }
      if(index===-1) {
        if(presets.length>=MAX_PRESETS)throw new ConfigError(`每个模型最多保存 ${MAX_PRESETS} 个启动预设`)
        presets.push(preset)
      } else presets[index]=preset
    })
    this.emit('change')
    return {...launch,presets:presetSummaries(this.model(id))}
  }
  loadLaunchPreset(id,name,updatedAt) {
    name=presetName(name)
    const model=this.model(id)
    const preset=model.launchPresets?.find(row=>row.name===name)
    if(!preset)throw launchError('此模型没有该启动预设','UNKNOWN_LAUNCH_PRESET',404)
    if(updatedAt!==undefined)checkPresetVersion(preset,updatedAt)
    if (preset.kind === 'connection') return { kind: 'connection', patch: structuredClone(preset.patch), presets: presetSummaries(model) }
    const patch=structuredClone(preset.patch)
    if (this.supportsLaunchScript(model)) patch.deviceBinding??=null
    return {script:preset.script,patch,presets:presetSummaries(model),...(preset.patch.engineType==='basalt'&&preset.patch.engramPath?{preparesEngram:true}:{})}
  }
  deleteLaunchPreset(id,name,updatedAt) {
    if (this.presetCommits.has(id)) throw new RuntimeError('模型正在切换预设', 'MODEL_BUSY', 409)
    name=presetName(name)
    const preset=this.model(id).launchPresets?.find(row=>row.name===name)
    if (!preset) throw launchError('此模型没有该启动预设','UNKNOWN_LAUNCH_PRESET',404)
    if (updatedAt !== undefined) checkPresetVersion(preset, updatedAt)
    this.presetClock=Math.max(this.presetClock,Date.parse(preset.updatedAt))
    this.store.update(value=>{
      const model=value.models.find(row=>row.id===id)
      model.launchPresets=model.launchPresets.filter(preset=>preset.name!==name)
    })
    this.emit('change')
    const model=this.model(id)
    return {script:this.defaultLaunchScript(model),presets:presetSummaries(model)}
  }
  loadedSnapshot(model, {preset, auto} = {}) {
    const loaded = frozenSnapshot(model)
    // The managed launch validated its assets. A later catalog can revoke
    // this display hint, and it never authorizes a lease or a start.
    if (!isEndpoint(loaded)) this.lastAvailability.set(loaded,true)
    if (preset) this.loadedPresets.set(loaded, { name: preset.name, updatedAt: preset.updatedAt, trialRun: randomUUID() })
    if (auto) this.automaticLaunches.add(loaded)
    return loaded
  }
  activeLaunchPreset(model, state) {
    if (this.closed || !['starting','running'].includes(state.status) || this.conversions.has(model.id)) return null
    const active = this.loadedPresets.get(state.loadedModel)
    return active && model.launchPresets?.some(row => row.name === active.name && row.updatedAt === active.updatedAt)
      ? active.name : null
  }
  // Correlation only. This opaque ID belongs to one loaded snapshot, not
  // the saved preset, the last selection, a potentially reused PID or a URL.
  trialRun(model, state = this.runtime.get(model.id)) {
    if (state?.status !== 'running' || state.external || model.deploymentId || isEndpoint(model) || apiNodeModel(model) ||
        this.automaticLaunches.has(state.loadedModel) || !this.activeLaunchPreset(model,state)) return
    return this.loadedPresets.get(state.loadedModel).trialRun
  }
  checkPresetStart(activation) {
    const { configured, state, status, loadedModel, child, remotePID, preset, signal, restart, stopped } = activation
    const { id } = configured
    signal?.throwIfAborted()
    if (this.closed) throw new RuntimeError('LocalInfer 正在重新加载，请稍后启动', 'MANAGER_RELOADING', 503)
    // Store writes replace the configuration atomically. Never combine a plan
    // prepared for one revision with a newer runtime, route or model profile.
    const stale = () => activation.auto ? new RuntimeError('模型或启动条件已变化，请重新规划', 'AUTO_LAUNCH_STALE', 409) : stalePreset()
    if (this.model(id) !== configured || this.runtime.get(id) !== state ||
        !activation.auto && !isDeepStrictEqual(configured.launchPresets?.find(row => row.name === preset.name), preset)) throw stale()
    if (configured.enabled === false) throw new RuntimeError('请先启用模型', 'MODEL_DISABLED', 409)
    if (state.inflight || this.conversions.has(id) || !['running','stopped','error'].includes(state.status)) {
      throw new RuntimeError('模型正在加载、转换或生成，请稍后再试', 'MODEL_BUSY', 409)
    }
    if (activation.auto && !connectionModel(configured) && [...this.runtime.values()].some(other =>
      other !== state && other.status === 'starting' && (other.loadedModel?.nodeId ?? 'local') === (configured.nodeId ?? 'local'))) {
      throw new RuntimeError('同一节点还有模型正在加载，待内存用量稳定后再自动启动', 'MODEL_BUSY', 409)
    }
    if (stopped ? state.status !== 'stopped' : state.status !== status || state.loadedModel !== loadedModel ||
        state.child !== child || state.remotePID !== remotePID) throw stale()
    if (activation.verifyAssets && !activation.verifyAssets()) throw stale()
    const tunnel = this.cluster?.tunnels?.get(id)
    if (state.status !== 'running') {
      if (state.child || state.remotePID || tunnel) throw unownedProcess()
      return
    }
    if (activation.auto) throw new RuntimeError('模型正在运行，请先手动停止后再自动启动', 'MODEL_ALREADY_RUNNING', 409)
    if (!restart) throw new RuntimeError('模型正在运行，请先确认切换预设', 'MODEL_ALREADY_RUNNING', 409)
    if (loadedModel?.id !== id) throw unownedProcess()
    if (preset.kind === 'connection') {
      if (!connectionModel(loadedModel) || !state.external || child || remotePID || tunnel) throw unownedProcess()
      return // Re-verify and atomically swap the local snapshot, never stop the upstream.
    }
    if (state.external || isEndpoint(loadedModel)) throw unownedProcess()
    if (configured.remoteBinding) {
      const owned = this.ownedTunnels.get(loadedModel)
      if (!state.remote || child || !Number.isSafeInteger(remotePID) || remotePID < 2 || owned?.pid !== remotePID ||
          !tunnel?.started || tunnel.ended || tunnel.stopping || owned.tunnel !== tunnel ||
          configured.remoteBinding.connection !== loadedModel.remoteBinding?.connection) throw unownedProcess()
      return
    }
    const owned = this.ownedChildren.get(child)
    if (state.remote || remotePID || tunnel || !owned || !Number.isInteger(child.pid) || child.pid < 2 ||
        child.exitCode !== null || child.signalCode !== null || child.pid !== owned.pid ||
        !isDeepStrictEqual(owned, loadedModel.processIdentity) || owned.birth && processBirth(child.pid) !== owned.birth) {
      throw unownedProcess()
    }
  }
  async commitPresetStart(activation) {
    this.checkPresetStart(activation)
    const { configured: {id}, status } = activation
    activation.onCommit?.()
    this.presetCommits.add(id)
    if (status !== 'running') return
    await this.stopInternal(id)
    activation.stopped = true
    this.checkPresetStart(activation)
  }
  async startLaunchPreset(id, selection, {signal} = {}, {onCommit} = {}) {
    const configured = this.model(id), state = this.entry(id)
    const preset = structuredClone(selectedPreset(configured, selection))
    const {status, loadedModel, child, remotePID} = state
    const activation = { configured, preset, signal, onCommit, restart: selection.restart === true, state, status, loadedModel, child, remotePID }
    this.checkPresetStart(activation)
    return this.serial(async () => {
      try {
        this.checkPresetStart(activation)
        const result = await this.#start(id, preset, activation)
        return { ...result, ok: true, id, activeLaunchPreset: this.activeLaunchPreset(this.model(id), state) }
      } finally { this.presetCommits.delete(id) }
    })
  }
  async autoLaunchPlan(id, {signal} = {}) {
    const configured = this.model(id)
    rpcLaunchGuard(this, configured, configured, {signal})
    const {plan} = await prepareAutoLaunch(this, configured, {signal})
    signal?.throwIfAborted()
    if (this.closed || this.model(id) !== configured) throw new RuntimeError('模型配置已变化，请重新规划', 'AUTO_LAUNCH_STALE', 409)
    return plan
  }
  #checkBoundConfig(id,configured,signal) {
    signal?.throwIfAborted()
    if (this.closed || this.model(id) !== configured) throw new RuntimeError('设备探测期间配置已变化，请重新确认', 'MODEL_CONFIG_CHANGED', 409)
  }
  async #checkBoundDevices(model,configured,signal) {
    // No display cache, ordinals, guesses or remote lookups. This runs inside
    // the start queue, before runtime CLI probes, RPC, staging or any teardown.
    validateDeviceBinding(model)
    this.resolvedRuntimeFor(model)
    applyDeviceBinding({...process.env},model.deviceBinding)
    signal?.throwIfAborted()
    let hardware
    try { hardware = await this.hardwareProbe({root:this.store.dataDir,signal}) }
    catch {
      signal?.throwIfAborted()
      throw new RuntimeError('无法重新探测所绑定的 NVIDIA GPU，已取消启动', 'DEVICE_BINDING_UNAVAILABLE', 409)
    }
    this.#checkBoundConfig(model.id,configured,signal)
    assertBoundGpus(model.deviceBinding,hardware)
  }
  async startAuto(id, {signal, ...extra} = {}, {onCommit} = {}) {
    if (Object.keys(extra).length) throw new ConfigError('自动启动不接受参数覆盖或重启选项')
    const configured = this.model(id), state = this.entry(id)
    const {status, loadedModel, child, remotePID} = state
    const activation = {auto:true, configured, signal, onCommit, state, status, loadedModel, child, remotePID}
    this.checkPresetStart(activation)
    return this.serial(async () => {
      try {
        this.checkPresetStart(activation)
        // A preview is never a launch token. Sample and validate again inside
        // the same queue as manual and named starts, without storing a preset.
        rpcLaunchGuard(this, configured, configured, {signal})
        if (configured.deviceBinding != null) await this.#checkBoundDevices(configured,configured,signal)
        const launch = await prepareAutoLaunch(this, configured, {signal})
        activation.verifyAssets = launch.verifyAssets
        this.checkPresetStart(activation)
        if (launch.plan.blocked) throw new RuntimeError(launch.plan.blocked, 'AUTO_LAUNCH_BLOCKED', 409)
        const result = await this.#start(id, launch, activation)
        return {ok:true, id, status:result.status, plan:launch.plan}
      } finally { this.presetCommits.delete(id) }
    })
  }
  #checkConfig(expected) {
    if (expected !== undefined && expected !== this.config) {
      throw new RuntimeError('排队期间配置已变更，请重新确认操作', 'MODEL_CONFIG_CHANGED', 409)
    }
  }
  async start(id,{script,patch,implicit,signal}={},guard) {
    // Only internal callers can pass a guard; no launch payload can opt in
    // to evicting another model. Legacy direct starts keep their LRU policy.
    const allowed = guard ? new Set(guard.allowStopIds ?? []) : null
    const expected = guard?.expectedConfig
    const check = () => this.#checkConfig(expected)
    return this.serial(() => this.#start(id,{script,patch},undefined,{check,allowed,implicit,signal}))
  }
  async #start(id,{script,patch},activation,guard) {
      guard?.check()
      const preset = activation?.preset, signal = activation?.signal ?? guard?.signal
      signal?.throwIfAborted()
      const configured=this.model(id),state=this.entry(id)
      // enabled is a live permission, not a launch parameter. Preserve its
      // historical value in the editor without letting it grant or deny a run.
      if (preset && Object.hasOwn(patch, 'enabled')) patch = { ...patch, enabled: configured.enabled ?? true }
      if (preset && !configured.remoteBinding && preset.kind !== 'connection') patch = {deviceBinding:null, ...patch}
      if (!activation && (state.status === 'running' || state.status === 'starting')) {
        if (patch && Object.hasOwn(patch,'deviceBinding') && !isDeepStrictEqual(patch.deviceBinding ?? null, state.loadedModel?.deviceBinding ?? null)) {
          throw new RuntimeError('当前模型正在使用不同的设备配置，请先停止后再启动', 'MODEL_ALREADY_RUNNING', 409)
        }
        if (state.status === 'running' && isEndpoint(state.loadedModel) && Date.now() - Date.parse(state.endpointVerification?.verifiedAt ?? 0) >= 10000) {
          await this.refreshLoadedEndpoint(state.loadedModel)
        }
        return { ok: true, id, status: state.status }
      }
      let model = structuredClone(configured)
      if (preset?.kind === 'connection') {
        model = connectionTarget(model, preset)
        validateModel(model)
      } else if (configured.remoteBinding && script !== undefined) {
        const launch = await this.remoteLaunch(id, patch, { script, signal })
        if (preset) revalidatedPreset(preset, launch.script, launch.patch)
        if (activation?.auto && (script !== launch.script || !isDeepStrictEqual(patch.options, launch.patch.options))) {
          throw new RuntimeError('远端自动参数已变化，请重新规划', 'AUTO_LAUNCH_STALE', 409)
        }
        model = this.remoteLaunchTarget(configured, launch.patch)
        model.launchScript = launch.script
      } else if (patch !== undefined || script !== undefined) {
        model = configured.remoteBinding ? this.remoteLaunchTarget(configured, patch) : this.launchTarget(id, patch)
      }
      if (activation?.auto && !isDeepStrictEqual(model.deviceBinding ?? null, configured.deviceBinding ?? null)) {
        throw new RuntimeError('自动方案与已登记的设备绑定不一致，请重新规划', 'AUTO_LAUNCH_STALE', 409)
      }
      // Automatic starts have already admitted this exact binding inside this
      // queue, then priced a second fresh hardware sample in the planner.
      if (model.deviceBinding != null && !activation?.auto) {
        await this.#checkBoundDevices(model,configured,signal)
        guard?.check()
        if (activation) this.checkPresetStart(activation)
      }
      if (apiNodeModel(model)) {
        // An API import may use an SSH-capable node. Only ask its HTTP model
        // catalog; never dispatch a remote lifecycle or Agent operation.
        if (!this.cluster) throw new RuntimeError('当前没有节点管理器', 'NODE_ENDPOINT_REQUIRED', 409)
        const node = this.cluster.node(model.nodeId), route = this.cluster.routeFor(model)
        if (!route.baseURL || isEndpoint(model) && normalizeBaseUrl(model.baseUrl) !== route.baseURL) throw stalePreset()
        const models = await this.cluster.endpointModels(node, {signal})
        guard?.check()
        if (!models.some(item => item.id === route.remoteModelId)) throw new RuntimeError('远程服务没有公开所选模型', 'REMOTE_MODEL_NOT_FOUND', 409)
        if (activation) this.checkPresetStart(activation)
        if (this.closed || this.model(id) !== configured) throw stalePreset()
        const verification = { verifiedAt: new Date().toISOString(), modelIds: models.map(item => item.id), baseUrl: route.baseURL }
        activation?.onCommit?.()
        Object.assign(state, { status:'running', loadedModel:this.loadedSnapshot(model,activation), endpointVerification:verification,
          lastUsed:Date.now(), lastError:null, remote:true, external:true, child:null, remotePID:null, startedAt:verification.verifiedAt })
        this.emit('catalog'); this.emit('change')
        return { ok:true, id, nodeId:node.id, status:'running', external:true, processOwned:false, route:route.metadata }
      }
      if (isEndpoint(model)) {
        const servingPreset = model.deploymentId && this.deployments?.launchEditor?.applyServingPreset?.(model)
        const verification = await this.verifyEndpoint(model, {signal})
        guard?.check()
        if (activation) this.checkPresetStart(activation)
        if (this.closed) throw new RuntimeError('本地推理插件已停止')
        activation?.onCommit?.()
        if (this.applyDeploymentEndpointDefaults(model, verification.modelDefaults) || servingPreset) {
          validateModel(model)
          const fields = ['contextWindow', 'options', 'inputModalities', 'reasoningMode', 'reasoningEfforts',
            'defaultReasoningEffort', 'deploymentDefaultsVersion']
          const verifiedDefaults = Object.fromEntries(fields.filter(key => JSON.stringify(model[key]) !== JSON.stringify(configured[key]))
            .map(key => [key, model[key]]))
          if (!servingPreset && Object.keys(verifiedDefaults).length && this.model(id) === configured) {
            this.store.update(state => Object.assign(state.models.find(item => item.id === id), verifiedDefaults))
          }
        }
        Object.assign(state, {
          loadedModel: this.loadedSnapshot(model,activation), endpointVerification: verification, lastUsed: Date.now(), lastError: null,
          external: true, remote: false, child: null, startedAt: new Date().toISOString(), status: 'running',
        })
        this.log(id, '已验证并连接现有服务；插件不拥有此服务进程。')
        this.emit('catalog')
        return { ok: true, id, status: 'running', external: true, processOwned: false, remoteModelId: model.remoteModelId }
      }
      if(this.cluster?.isRemote(model)){
        guard?.check()
        if (model.remoteBinding && state.inflight) {
          throw new RuntimeError('远端模型仍有推理请求，请等请求完成后重新启动', 'MODEL_BUSY', 409)
        }
        if (activation) {
          if (!model.remoteBinding || !model.launchScript) throw unownedProcess()
          const running = activation.status === 'running'
          if (running && model.port !== state.loadedModel.port) {
            throw new RuntimeError('无法预检另一个 SSH 端口，请确认端口空闲并手动停止原模型后启动', 'REMOTE_PORT_UNVERIFIED', 409)
          }
          const observed = await this.cluster.runtime(running ? state.loadedModel : model, { signal, includeLogs: false })
          if (running ? observed.status !== 'running' || observed.pid !== state.remotePID : observed.status !== 'stopped') throw unownedProcess()
          await this.commitPresetStart(activation)
          this.checkPresetStart(activation)
        }
        let outcome
        try {
          outcome = await this.cluster.start(model, activation?.auto ? {signal} : undefined)
          if (activation && (outcome.external || outcome.processStatus !== 'starting' || !Number.isSafeInteger(outcome.pid) || outcome.pid < 2)) {
            // Another controller may have won the Agent lock after preflight.
            // Drop our forwarding channel, never stop its pre-existing process.
            await this.cluster.releaseStoppedTunnel(model)
            throw unownedProcess()
          }
        }
        catch (error) {
          if (model.remoteBinding) {
            state.status = 'error'
            state.lastError = error.message
            this.emit('catalog'); this.emit('change')
          }
          throw error
        }
        state.loadedModel=this.loadedSnapshot(model,activation);state.lastUsed=Date.now();state.lastError=null;state.remote=true;state.external=outcome.external===true;state.remotePID=outcome.pid??null;state.status=outcome.status==='starting'?'starting':'running'
        const tunnel = this.cluster.tunnels?.get(id)
        if (model.remoteBinding && tunnel?.started && outcome.processStatus === 'starting') this.ownedTunnels.set(state.loadedModel, { tunnel, pid: outcome.pid })
        state.startedAt = new Date().toISOString()
        if (state.status === 'starting') {
          const loaded = state.loadedModel
          const stillStarting = () => !this.closed && state.loadedModel === loaded && state.status === 'starting'
          state.startup = this.waitRemoteReady(loaded).catch(async error => {
            if (!stillStarting()) throw error
            if (loaded.remoteBinding && error.code === 'REMOTE_ENGINE_EXITED') {
              await this.recordRemoteProcessExit(loaded, state, error.message)
              throw error
            }
            if (loaded.remoteBinding) {
              try {
                if (this.cluster.stopOwned) await this.cluster.stopOwned(loaded)
                else await this.cluster.stop(loaded)
                if (stillStarting()) state.remotePID = null
              } catch (failure) {
                this.log(id, '远端启动清理失败：' + failure.message)
              }
            }
            if (stillStarting()) {
              state.status = 'error'
              state.lastError = error.message
              this.emit('catalog')
              this.emit('change')
            }
            throw error
          })
          state.startup.catch(() => {})
        }
        this.emit('catalog');this.emit('change');return {...outcome,status:state.status}
      }
      if(this.conversions.has(id))throw new RuntimeError('模型正在转换','MODEL_BUSY',409)
      // An unexpectedly exited leader can still have live model workers.
      if (state.reaping) await state.reaping
      const rpcGuard = rpcLaunchGuard(this, configured, model, activation ?? guard)
      const parsed=script===undefined?null:this.parseLaunchTarget(model,script,undefined,{preflightRPC:Boolean(preset)})
      if(parsed)model=parsed.model
      else useFirstGgufShard(model, this.validateLaunchAssets(model).firstShardPath)
      if (preset) revalidatedPreset(preset, parsed.script, this.launchPatch(model))
      const runtime=await this.prepareRuntime(model, { verify: Boolean(activation) })
      if (activation) this.checkPresetStart(activation)
      if(model.rpcNodeIds?.length||model.options.rpc){
        if(model.engineType!=='llamacpp'||!this.cluster)throw new ConfigError('跨节点 RPC 仅支持本机 llama.cpp 协调器')
        if (activation && model.options.rpc && (typeof model.options.rpc !== 'string' || model.options.rpc.split(',').some(address => !validateRPCEndpoint(address)))) {
          throw new ConfigError('RPC 地址需要 host:port 或 [IPv6]:port')
        }
        const rpc=await this.cluster.inspectRPC(this.enginePathFor(model))
        if(!rpc.clientSupported)throw new RuntimeError('所选引擎没有编译 RPC；请使用插件提供的 RPC 引擎','RPC_CLIENT_UNAVAILABLE',409)
        if (activation) this.checkPresetStart(activation)
      }
      const command=this.command(model,{runtime,automatic:activation?.auto})
      if(parsed){
        const backend=backendFor(model.engineType)
        const compiled=parseLaunchArguments(parsed.script,{backend,model,runtime,bindings:this.launchBindings(model,runtime)})
        this.checkLaunchOptions(backend,runtime,compiled.tuning)
        command.args = compiled.args
        command.modelIndex = compiled.modelIndex
        command.keyIndex = compiled.keyIndex
      }
      model.resolvedEnginePath=command.file;model.resolvedRuntime=command.runtime
      try{accessSync(command.file,constants.X_OK)}catch{throw new RuntimeError(`${backendFor(model.engineType).name} 引擎尚未构建，或所选路径不可执行`,'ENGINE_NOT_READY',409)}
      // Inspect the final parsed target once per real start, before replacing
      // a named preset or evicting any resident. A preview is not evidence.
      const checkBoundRuntime = model.deviceBinding && isLlamaBackend(model.engineType) ? () => {
        this.#checkBoundConfig(id,configured,signal)
        this.verifyPresetRuntime(model, runtime)
      } : null
      if (checkBoundRuntime) {
        checkBoundRuntime()
        await verifyLlamaDevices(model, runtime, command, this.llamaDeviceProbe, signal)
        checkBoundRuntime()
      }
      if(model.engineType==='basalt'&&runtime.launchPython){
        try{if(!isAbsolute(runtime.launchPython))throw new Error('relative');accessSync(runtime.launchPython,constants.X_OK)}catch{throw new RuntimeError('Basalt 服务需要有效的 BASALT_PYTHON 解释器','BASALT_PYTHON_NOT_READY',409)}
      }
      if(model.engineType==='basalt'&&model.engramPath){
        if(!this.prepareBasaltModel)throw new RuntimeError('Basalt Engram 准备器不可用','BASALT_ENGRAM_PREPARER_UNAVAILABLE',409)
        this.log(id, `正在准备 Basalt Engram 合包 ${basename(model.engramPath)}`)
        const prepared=await this.prepareBasaltModel({model:structuredClone(model),runtime,config:this.config})
        const staged=prepared?.artifactPath
        if(!staged||!isAbsolute(staged)||!inspectBasaltArtifact(staged).available)throw new RuntimeError('Basalt Engram 准备器未返回完整的模型包','BASALT_ENGRAM_NOT_READY',409)
        command.args[command.modelIndex]=staged
        model.preparedArtifactPath=staged
        this.log(id, 'Basalt Engram 模型包已准备完毕。')
      }
      model.launchScript = formatLaunchScript([command.file, ...command.args])
      if (rpcGuard) await rpcGuard.verify(command.args)
      guard?.check()
      const others=[...this.runtime.entries()].filter(([otherId,other])=>otherId!==id&&other.child)
      const limit = this.config.settings.multiModel === true ? this.config.settings.maxLoadedModels : 1
      if (activation) {
        if (limit > 0 && others.length >= limit) throw new RuntimeError('驻留模型上限已满，请先停止其他模型', 'MODEL_BUSY', 409)
        if (activation.status === 'running' && endpointFor(activation.loadedModel) !== endpointFor(model)) await requireFreePort(model)
        this.verifyPresetRuntime(model, runtime)
        this.validateLaunchAssets(model, {draftPath:parsed?.fields.draftPath})
        rpcGuard?.check()
        await this.commitPresetStart(activation)
      } else if (limit > 0 && others.length >= limit) {
        const needed = others.length - limit + 1
        const victims = others.filter(([,other]) => !other.inflight && other.status !== 'starting')
          .sort((a,b) => a[1].lastUsed - b[1].lastUsed).slice(0, needed)
        if (victims.length < needed) throw new RuntimeError('另一个模型正在生成或加载，请等操作完成后切换','MODEL_BUSY',409)
        if (guard.allowed && victims.some(([otherId]) => !guard.allowed.has(otherId))) {
          throw new RuntimeError('驻留模型上限已满，请先停止其他模型','MODEL_BUSY',409)
        }
        // Do not tear down a working service for an unusable endpoint. Still
        // repeat the port check immediately before spawning, after any stop.
        await requireFreePort(model)
        for (const [otherId] of victims) {
          guard.check()
          checkBoundRuntime?.()
          rpcGuard?.check()
          await this.stopInternal(otherId)
        }
      }
      await requireFreePort(model)
      guard?.check()
      rpcGuard?.check()
      if (activation) {
        this.checkPresetStart(activation)
        this.verifyPresetRuntime(model, runtime)
      } else checkBoundRuntime?.()
      if (this.closed) throw new RuntimeError('LocalInfer 正在重新加载，请稍后启动', 'MANAGER_RELOADING', 503)
      const child = spawnLocalEngine({
        file: command.file, args: command.args, keyIndex: command.keyIndex, apiKey: apiKeyFor(model, this.store.token),
        useKeyFile: isLlamaBackend(model.engineType) && runtime.flags?.includes('api-key-file'),
        options: { cwd: command.cwd ?? dirname(command.file), env: command.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' },
      })
      state.status='starting';state.external=false;state.remote=false;state.lastError=null;state.startedAt=new Date().toISOString();state.lastUsed=Date.now()
      state.child=child;state.processBirth=processBirth(child.pid);this.ownedChildren.set(child,{pid:child.pid,birth:state.processBirth});state.loadedModel=this.loadedSnapshot({...model,processIdentity:{pid:child.pid,birth:state.processBirth}},activation)
      this.log(id, `启动 ${basename(command.file)} ${command.args.join(' ')}`)
      for(const stream of [child.stdout,child.stderr]){let pending='';stream.setEncoding('utf8');stream.on('data',chunk=>{pending+=chunk;const lines=pending.split(/\r?\n/);pending=lines.pop();for(const line of lines)this.log(id,line)});stream.on('end',()=>{if(pending)this.log(id,pending)})}
      child.once('error',error=>{if(state.child!==child)return;state.status='error';state.lastError=error.message;state.child=null;this.emit('catalog');this.log(id,'启动失败：'+error.message)})
      child.once('exit',(code,signal)=>{
        if(state.child!==child)return
        state.reaping=this.stopChild(child)
        state.child=null
        const expected=state.status==='stopping'||this.closed
        state.status=expected?'stopped':'error'
        if(!expected)state.lastError??=`引擎已退出（${signal??code}）。请查看日志。`
        this.emit('catalog');this.log(id,expected?'引擎已停止':state.lastError)
      })
      state.startup=this.waitReady(id,child,model).catch(async error=>{
        if(state.child===child && state.status==='starting' && !this.closed){
          state.lastError=error.message;this.log(id,error.message);await this.stopChild(child)
        }
        throw error
      })
      state.startup.catch(()=>{})
      this.emit('change');return {ok:true,id,status:'starting'}
  }
  async waitReady(id, child, model) {
    const started = Date.now(), state = this.entry(id), endpoint = endpointFor(model)
    const identity = servedModelId(model)
    const requestOptions = () => ({
      headers: { authorization: 'Bearer ' + apiKeyFor(model, this.store.token) },
      redirect: 'error', signal: AbortSignal.timeout(1500),
    })
    while (Date.now() - started < this.config.settings.startupTimeoutMs) {
      if (this.closed || state.status !== 'starting' || state.child !== child || child.exitCode !== null || child.signalCode !== null) {
        throw new RuntimeError(state.lastError ?? '引擎在准备完成前退出', 'ENGINE_EXITED')
      }
      try {
        if (model.engineType === 'basalt') {
          const health = await this.fetch(endpoint + '/health', requestOptions())
          const status = health.ok ? await health.json() : null
          if (status?.service !== 'basalt' || status.loaded !== true || status.model !== identity) {
            await delay(500)
            continue
          }
        }
        if (model.engineType === 'tensorfold') {
          const health = await this.fetch(endpoint + '/health', requestOptions())
          const status = health.ok ? await health.json() : null
          if (!status || status.warming === true || (status.status !== 'ok' && status.ok !== true)) {
            await delay(500)
            continue
          }
        }
        const response = await this.fetch(endpoint + '/v1/models', requestOptions())
        const payload = response.ok ? await response.json() : null
        if (payload?.data?.some(row => row.id === identity) && !this.closed && state.status === 'starting' && state.child === child) {
          state.status = 'running'
          state.lastUsed = Date.now()
          if (!releaseEngineKey(child)) this.log(id, '引擎密钥文件暂时无法移除，进程退出后将再次清理。')
          if (model.launchScript && Buffer.byteLength(model.launchScript) <= 64 * 1024) {
            state.lastLaunchScript = model.launchScript
            try {
              const path = join(this.logDir, id + '-last-launch.json')
              writeFileSync(path, JSON.stringify({id, script:model.launchScript}), {mode:0o600})
            } catch { /* readiness is independent of the launch record */ }
          }
          this.log(id, '模型已就绪，已同步到 DSH 模型供应商。')
          this.emit('catalog')
          return
        }
      } catch {}
      await delay(500)
    }
    throw new RuntimeError('模型启动超时，请查看日志或增加启动超时设置', 'TIMEOUT')
  }
  async waitRemoteReady(model) {
    const started = Date.now()
    const state = this.entry(model.id)
    const stillStarting = () => !this.closed && state.status === 'starting' && state.loadedModel === model
    const remaining = () => this.config.settings.startupTimeoutMs - (Date.now() - started)
    let nextProcessCheckAt = started
    while (stillStarting() && remaining() > 0) {
      const route = this.cluster.routeFor(model)
      if (route.readinessFailure) throw route.readinessFailure
      if (!route.urlFor) throw new RuntimeError('SSH 推理隧道已断开', 'SSH_TUNNEL_CLOSED', 502)
      const probeTimeout = REMOTE_HTTP_PROBE_TIMEOUT_MS + (route.connectionSetupMs ?? 0)
      const request = () => ({
        headers: route.apiKey ? { authorization: 'Bearer ' + route.apiKey } : {},
        redirect: 'error', signal: AbortSignal.timeout(Math.max(1, Math.min(probeTimeout, remaining()))),
      })
      let ready = false
      try {
        let healthy = true
        if (model.remoteBinding && model.engineType === 'tensorfold') {
          const response = await this.fetch(route.urlFor('/health'), request())
          const health = response.ok ? await response.json() : null
          healthy = Boolean(health && health.warming !== true && (health.status === 'ok' || health.ok === true))
        }
        if (healthy && stillStarting() && remaining() > 0) {
          const response = await this.fetch(route.urlFor('/v1/models'), request())
          const payload = response.ok ? await response.json() : null
          ready = Array.isArray(payload?.data) && payload.data.some(item => item?.id === route.remoteModelId)
        }
      } catch { /* An engine that is still loading may not answer its HTTP probes. */ }
      if (!stillStarting()) break
      if (route.readinessFailure) throw route.readinessFailure
      if (ready && remaining() > 0) {
        state.status = 'running'
        state.lastUsed = Date.now()
        this.emit('catalog')
        this.emit('change')
        return
      }
      const processTimeout = Math.min(REMOTE_PROCESS_TIMEOUT_MS, remaining())
      if (model.remoteBinding && Date.now() >= nextProcessCheckAt && processTimeout > 0) {
        const observed = await this.readRemoteProcessStatus(model, processTimeout)
        if (!stillStarting()) break
        if (observed?.status === 'stopped') {
          throw new RuntimeError('远端引擎在就绪前退出，请查看远端引擎日志', 'REMOTE_ENGINE_EXITED')
        }
        nextProcessCheckAt = Date.now() + REMOTE_START_PROCESS_INTERVAL_MS
      }
      const waitMs = Math.min(500, remaining())
      if (waitMs > 0) await delay(waitMs)
    }
    throw new RuntimeError('远端模型尚未就绪', 'REMOTE_MODEL_UNAVAILABLE')
  }
  async ensureRunning(id,signal){
    signal?.throwIfAborted()
    await this.start(id,{implicit:true, signal})
    const state=this.entry(id)
    if(state.status==='starting'){
      if(signal){await new Promise((resolve,reject)=>{const abort=()=>reject(signal.reason??new RuntimeError('请求已取消','ABORTED',499));signal.addEventListener('abort',abort,{once:true});state.startup.then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort));if(signal.aborted)abort()})}else await state.startup
    }
    signal?.throwIfAborted()
    if(state.status!=='running')throw new RuntimeError(state.lastError??'模型尚未就绪')
    return state.loadedModel??this.model(id)
  }
  async stopChild(child){
    return stopLocalEngine(child, this.ownedChildren.get(child))
  }
  async stopInternal(id){
    const state=this.entry(id)
    if(state.inflight)throw new RuntimeError('模型正在生成，不能卸载','MODEL_BUSY',409)
    const loaded = state.loadedModel ?? this.model(id)
    if (isEndpoint(loaded) || apiNodeModel(loaded)) {
      this.loadedPresets.delete(loaded)
      state.status = 'stopped'
      state.startup = null
      state.loadedModel = null
      state.endpointVerification = null
      state.external = true
      this.emit('catalog')
      this.emit('change')
      return { ok: true, id, status: 'stopped', external: true, processOwned: false }
    }
    if (this.cluster?.isRemote(loaded)) {
      const previous = state.status
      state.status = 'stopping'
      try {
        const outcome = await this.cluster.stop(loaded)
        this.loadedPresets.delete(loaded)
        this.ownedTunnels.delete(loaded)
        state.status = 'stopped'; state.startup = null; state.remotePID = null; state.lastError = null
        this.emit('catalog'); this.emit('change')
        return outcome
      } catch (error) {
        state.status = previous === 'starting' ? 'error' : previous
        state.lastError = error.message
        this.emit('catalog'); this.emit('change')
        throw error
      }
    }
    if (state.reaping) await state.reaping
    if (state.child) {
      const child = state.child, previous = state.status
      state.status='stopping'; this.emit('catalog'); this.emit('change')
      await this.stopChild(child)
      if (child.exitCode === null && child.signalCode === null) {
        state.status = previous
        this.emit('catalog'); this.emit('change')
        throw new RuntimeError('原引擎尚未退出，请稍后重试', 'MODEL_BUSY', 409)
      }
    }
    this.loadedPresets.delete(loaded)
    state.child=null;state.status='stopped';state.startup=null;this.emit('catalog');this.emit('change')
  }
  stop(id,{expectedConfig,expectedConversion}={}) {
    this.model(id)
    return this.serial(async () => {
      this.#checkConfig(expectedConfig)
      const conversion=this.conversions.get(id)
      if (expectedConversion && expectedConversion !== conversion) throw new RuntimeError('转换任务已结束或变更，请刷新状态。','OPERATION_STALE',409)
      if(conversion){
        if (!conversion.stopRequested && !conversion.child.kill('SIGTERM')) throw new RuntimeError('无法终止转换任务，请检查状态。','CONVERSION_STOP_FAILED',409)
        conversion.stopRequested = true
        return {ok:true,id,status:'stopping'}
      }
      await this.stopInternal(id)
      return {ok:true,id,status:'stopped'}
    })
  }
  inferenceTarget(model) {
    const route = this.cluster?.isRemote(model) ? this.cluster.routeFor(model) : null
    if (route?.readinessFailure) throw route.readinessFailure
    if (model.remoteBinding && !route?.baseURL) throw new RuntimeError('SSH 推理隧道已断开', 'SSH_TUNNEL_CLOSED', 502)
    return {
      baseURL: route?.baseURL ?? endpointFor(model),
      apiKey: route ? route.apiKey : apiKeyFor(model, this.store.token),
      remoteModelId: route?.remoteModelId ?? servedModelId(model),
      ...(route ? { nodeId: route.nodeId, route: route.metadata } : {}),
    }
  }
  publicationIdentity(model, target) {
    const address = model.remoteBinding ? [model.remoteBinding.connection, model.port] : target.baseURL
    return createHmac('sha256', this.store.token).update(JSON.stringify([
      'published-model', model.id, model.engineType, model.connectMode, model.deploymentId,
      target.nodeId, target.route?.kind, target.route?.mode, address, target.remoteModelId, target.apiKey,
      primaryModelPath(model), model.sourcePath, model.preparedArtifactPath, model.draftPath, model.engramPath,
      model.engineRuntimeId, model.resolvedEnginePath ?? model.enginePath,
    ])).digest('hex')
  }
  publicationBinding(id) {
    const configured = this.config.models.find(model => model.id === id)
    const state = this.runtime.get(id)
    if (!configured || configured.enabled === false || state?.status !== 'running' || !state.loadedModel) return null
    try {
      return this.publicationIdentity(state.loadedModel, this.inferenceTarget(state.loadedModel))
    } catch {
      return null
    }
  }
  async lease(id, signal, { requireLoaded = false, publishedBinding } = {}) {
    const configuredModel = this.config.models.find(model => model.id === id)
    const verifyAvailable = model => {
      if (this.deployments?.launchEditor?.blocksInference?.(model)) {
        throw new RuntimeError('多机部署正在启停，请等待操作结束。', 'DEPLOYMENT_LAUNCH_BUSY', 503)
      }
    }
    verifyAvailable(this.runtime.get(id)?.loadedModel ?? configuredModel)
    let model, state
    if (requireLoaded || publishedBinding !== undefined) {
      signal?.throwIfAborted()
      const configured = this.model(id)
      state = this.entry(id)
      model = state.loadedModel
      if (configured.enabled === false || state.status !== 'running' || !model) {
        throw new RuntimeError('请先在 LocalInfer 中加载此模型', 'MODEL_NOT_LOADED', 409)
      }
    } else {
      model = await this.ensureRunning(id, signal)
      state = this.entry(id)
    }
    // A lifecycle operation may have started while ensureRunning waited for a model.
    verifyAvailable(model)
    // Check and pin the exact target before yielding to a model or node configuration update.
    const remote = this.cluster?.isRemote(model)
    if (state.status !== 'running' || (!remote && !isEndpoint(model) && !state.child)) {
      throw new RuntimeError('模型在请求提交前已停止')
    }
    const target = this.inferenceTarget(model)
    if (publishedBinding !== undefined && this.publicationIdentity(model, target) !== publishedBinding) {
      throw new RuntimeError('模型的发布绑定已变更，请重新发布', 'PUBLISHED_MODEL_CHANGED', 404)
    }
    state.inflight++
    state.lastUsed = Date.now()
    let released = false
    const engineDefaultMaxTokens = state.endpointVerification?.modelDefaults?.defaultMaxTokens
    return { model, ...target, engineDefaultMaxTokens, release: () => {
      if (released) return
      released = true
      state.inflight = Math.max(0, state.inflight - 1)
      state.lastUsed = Date.now()
      this.emit('change')
    } }
  }
  contextLaneReservations = new ContextLaneReservations()

  reserveLaneContext(lease, body, path, signal) {
    return reserveRequestContext(this.contextLaneReservations, this.fetch, lease, body, path, signal)
  }

  async test(id, prompt, maxTokens=256, signal, reasoningEffort){
    if(typeof prompt!=='string'||!prompt.trim()||prompt.length>1000000)throw new ConfigError('请输入有效的测试提示词')
    if(!Number.isInteger(maxTokens)||maxTokens<1||maxTokens>32768)throw new ConfigError('测试输出上限应在 1–32768 之间')
    const lease=await this.lease(id,signal),start=performance.now()
    let laneContext
    try{
      const body = {
        model: lease.remoteModelId ?? servedModelId(lease.model),
        messages: [{ role: 'user', content: prompt }],
        max_tokens: maxTokens,
        temperature: 0,
        stream: false,
      }
      if (lease.model.deploymentId && lease.model.engineType === 'tensorfold') {
        const effort = reasoningEffort ?? lease.model.defaultReasoningEffort
        if (lease.model.reasoningMode !== 'none' && effort) {
          if (!lease.model.reasoningEfforts?.some(item => item.id === effort)) {
            throw new ConfigError('此模型未启用所选思考档位')
          }
          body.reasoning_effort = effort
          body.chat_template_kwargs = { enable_thinking: effort !== 'none' }
        }
      } else {
        if (lease.model.engineType !== OPENAI_ENDPOINT_BACKEND) body.reasoning_effort = 'none'
        if (lease.model.engineType === 'llamacpp') body.chat_template_kwargs = { enable_thinking: false }
      }
      laneContext = await this.reserveLaneContext(lease, body, '/v1/chat/completions', signal)
      const response = await this.fetch(lease.baseURL + '/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(lease.apiKey ? { authorization: 'Bearer ' + lease.apiKey } : {}) },
        redirect: 'error',
        signal: signal ?? AbortSignal.timeout(600000),
        body: JSON.stringify(body),
      })
      const payload=await response.json();if(!response.ok)throw new RuntimeError(payload.error?.message??`HTTP ${response.status}`,'INFERENCE_ERROR',response.status)
      const message=payload.choices?.[0]?.message??{},elapsedMs=performance.now()-start
      const metrics={elapsedMs,promptTokens:payload.usage?.prompt_tokens??null,completionTokens:payload.usage?.completion_tokens??null,tokensPerSecond:payload.timings?.predicted_per_second??payload.timings?.decode_tokens_per_second??null,wallTokensPerSecond:payload.usage?.completion_tokens?payload.usage.completion_tokens/(elapsedMs/1000):null,timings:payload.timings??null,finishReason:payload.choices?.[0]?.finish_reason??null}
      this.entry(id).metrics=metrics;this.log(id,`试运行完成：${metrics.completionTokens??'?'} 输出 token，${Math.round(elapsedMs)} ms。`)
      return {ok:true,text:message.content??'',reasoning:message.reasoning_content??'',toolCalls:message.tool_calls??[],metrics,usage:payload.usage??{}}
    }finally{laneContext?.release();lease.release()}
  }
  convert(id,{expectedConfig}={}){return this.serial(async()=>{
    this.#checkConfig(expectedConfig)
    const model=structuredClone(this.model(id)),state=this.entry(id)
    if(state.child||this.conversions.has(id))throw new RuntimeError('请先停止此模型，等待当前操作完成','MODEL_BUSY',409)
    if([...this.conversions.keys()].length)throw new RuntimeError('另一个模型正在转换，请等待完成','CONVERSION_BUSY',409)
    const settings=this.config.settings
    if (!existsSync(settings.conversionScript) || !existsSync(settings.pythonPath)) {
      throw new RuntimeError('请先配置模型转换脚本及其 Python 解释器', 'CONVERTER_NOT_READY', 409)
    }
    if(!existsSync(model.draftPath))throw new RuntimeError('DFlash2 草稿文件不存在','DRAFT_NOT_READY',409)
    if(!existsSync(model.sourcePath))throw new RuntimeError('GGUF 源权重不存在，请扫描或选择源文件','SOURCE_NOT_READY',409)
    if(existsSync(model.artifactPath))throw new RuntimeError('目标产物路径已存在；请在界面中选择新的输出路径后转换','OUTPUT_EXISTS',409)
    const args=[settings.conversionScript,'--target',model.conversionTarget??id,'--source',model.sourcePath,'--draft',model.draftPath,'--out',model.artifactPath]
    const child=spawn(settings.pythonPath,args,{cwd:dirname(settings.conversionScript),env:{...process.env,...model.env,HF_HUB_OFFLINE:'1',TRANSFORMERS_OFFLINE:'1',NINFER_IPV6_ONLY:'1',OMP_NUM_THREADS:'4',MKL_NUM_THREADS:'4',OPENBLAS_NUM_THREADS:'4'},stdio:['ignore','pipe','pipe']})
    state.lastError=null;this.conversions.set(id,{child,progress:'正在准备转换'});this.log(id,'开始从 GGUF 准备含 DFlash2 的 NInfer 产物。')
    for(const stream of [child.stdout,child.stderr]){stream.setEncoding('utf8');stream.on('data',chunk=>{const job=this.conversions.get(id);if(job)job.progress=String(chunk).trim().split('\n').at(-1).slice(0,500);this.log(id,chunk)})}
    const finish=(error)=>{if(!this.conversions.has(id))return;this.conversions.delete(id);this.artifactCache.clear();this.statusFiles=null;if(error){state.lastError=error;state.status='error';this.log(id,error)}else{state.status='stopped';this.log(id,'转换完成，模型已加入 DSH 模型列表。')}this.emit('catalog')}
    child.once('error',error=>finish(error.message));child.once('exit',(code,signal)=>{
      if (this.conversions.get(id)?.stopRequested && (signal === 'SIGTERM' || code !== 0)) {
        this.conversions.delete(id); this.artifactCache.clear(); this.statusFiles=null
        state.status='stopped';this.log(id,'已停止转换。');this.emit('catalog');return
      }
      finish(code===0?null:`转换未完成（${signal??code}），请查看日志。`)
    })
    return {ok:true,id,status:'converting'}
  })}
  async scan({ roots = this.config.settings.modelRoots, signal, register = true } = {}) {
    if (typeof register !== 'boolean') throw new ConfigError('register 必须是布尔值')
    signal?.throwIfAborted()
    while (this.scanPromise) {
      await this.scanPromise.catch(() => {})
      signal?.throwIfAborted()
    }
    const work = (async () => {
      const library = await scanLibrary({roots, signal})
      signal?.throwIfAborted()
      const scanConfig = this.config
      const discovered = this.librarySnapshot(library, scanConfig).entries
      const pending = discovered.filter(entry => entry.registrationStatus === 'registerable')
      const counts = { detected: library.totals.main, registerable: pending.length, registered: 0, existing: 0, archived: 0, unavailable: 0 }
      for (const entry of discovered) {
        if (['existing', 'archived', 'unavailable'].includes(entry.registrationStatus)) counts[entry.registrationStatus]++
      }
      const assignedPorts = []
      if (register && pending.length) {
        const reserved = configuredModelPorts(scanConfig)
        for (let index = 0; index < pending.length; index++) {
          const port = await this.allocateLocalModelPort(localHost(), reserved, signal)
          signal?.throwIfAborted()
          if (this.closed) throw new RuntimeError('LocalInfer 正在重新加载，请稍后登记', 'MANAGER_RELOADING', 503)
          if (this.config !== scanConfig) {
            throw new RuntimeError('分配端口期间配置已更改，请重新扫描登记', 'LIBRARY_REGISTRATION_CONFLICT', 409)
          }
          reserved.add(port)
          assignedPorts.push(port)
        }
      }
      const added = []
      if (assignedPorts.length) this.store.update(config => {
        const reserved = [...config.models, ...(config.archivedModels ?? [])]
        const usedIds = new Set(reserved.map(model => model.id))
        for (const [index, entry] of pending.entries()) {
          const port = assignedPorts[index]
          let id = entry.id, suffix = 1
          while (usedIds.has(id)) id = `${entry.id}-${suffix++}`
          const engineType = entry.recommendedBackend
          const runtimeFlags = config.runtimes.find(runtime => runtime.id === entry.recommendedRuntimeId)?.flags
          const llama = isLlamaBackend(engineType)
          const options = llama ? initialGgufOptions(entry.nativeContext, runtimeFlags) : modelDefaults(engineType)
          if (engineType === 'ninfer' && !entry.components.includes('dflash2')) {
            if (entry.components.includes('mtp')) Object.assign(options, { spec: 'mtp', 'draft-tokens': 3 })
            else {
              delete options.spec
              delete options['draft-tokens']
              options['ngram-draft-tokens'] = 0
            }
          }
          if (!llama && engineType !== 'ninfer' && runtimeFlags?.length) {
            for (const key of Object.keys(options)) if (!runtimeFlags.includes(key)) delete options[key]
          }
          config.models.push({
            id, name: entry.name || basename(entry.path), engineType, enginePath: '', engineRuntimeId: entry.recommendedRuntimeId ?? '',
            nodeId: 'local', remoteModelId: '', libraryEntryId: entry.id, sourcePath: engineType === 'ninfer' ? '' : entry.path,
            draftPath: '', engramPath: '', artifactPath: entry.path, modelPath: entry.path, connectMode: 'managed',
            port, enabled: false, options, env: {}, extraArgs: [], reasoningMode: 'none',
            reasoningEfforts: [{id:'none', name:'默认'}], defaultReasoningEffort: '',
            ...(entry.nativeContext ? {contextWindow:entry.nativeContext} : {}),
          })
          usedIds.add(id)
          added.push(id)
        }
      })
      counts.registered = added.length
      let snapshot = { ...library, entries: discovered }
      if (register) {
        this.scanAt = Date.now()
        this.#saveLibrary(library)
        if (added.length) this.emit('catalog')
        this.emit('change')
        snapshot = this.librarySnapshot()
      }
      return {ok:true, library:snapshot, found:snapshot.entries, added, updated:[], counts, register, revision:this.config.revision}
    })()
    this.scanPromise = work
    try { return await work } finally { if (this.scanPromise === work) this.scanPromise = null }
  }
  async checkIdle(){if(this.closed)return;await this.refreshEndpoints();const seconds=this.config.settings.idleUnloadSeconds;if(!seconds)return;for(const [id,state] of this.runtime)if(state.status==='running'&&!state.inflight&&Date.now()-state.lastUsed>seconds*1000)await this.stop(id).catch(error=>this.log(id,error.message))}
  async close(){
    if (this.closing) return this.closing
    this.closed=true
    clearInterval(this.idleTimer)
    this.statusFiles=null
    for(const job of this.conversions.values())job.child.kill('SIGTERM')
    this.closing = Promise.all([this.resourcePool.close(), ...[...this.runtime.values()].map(e => e.child ? this.stopChild(e.child) : e.reaping)])
      .then(() => { this.removeAllListeners() })
    return this.closing
  }
}
