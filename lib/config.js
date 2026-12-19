import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, chmodSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { validateNodes } from './cluster.js'
import { validateRuntimeRecords, validateRuntimeSetupReceipts } from './runtimes.js'
import { BACKEND_IDS, backendFor, isLlamaBackend, normalizeBaseUrl, validateExtraArguments, managedArgument, NINFER_DEFAULT_OPTIONS, LLAMACPP_DEFAULT_OPTIONS, LLAMACPP_PARAMETERS } from './backends.js'
import { LAUNCH_PATCH_FIELDS, MAX_PRESETS, presetName, tokenizeLaunchScript } from './launch-script.js'
import { connectionTarget } from './model-presets.js'
import { remotePath, validateRemoteBinding } from './remote-bindings.js'
import { normalizeManagedDirectory } from './managed-storage.js'
import { validateModelLaneContexts } from './context-lanes.js'
import { validateDeviceBinding } from './device-binding.js'

export const DEFAULT_DATA_DIR = join(homedir(), '.dsh/localinfer')
export const LEGACY_DATA_DIR = join(homedir(), '.dsh/ninfer')
export const SCHEMA = JSON.parse(readFileSync(new URL('./schema.json', import.meta.url), 'utf8'))
export const LLAMA_SCHEMA = LLAMACPP_PARAMETERS
export const SCHEMA_MAP = new Map(SCHEMA.map(row => [row.key, row]))
export const LLAMA_DEFAULT_OPTIONS = LLAMACPP_DEFAULT_OPTIONS
export const DEFAULT_OPTIONS = NINFER_DEFAULT_OPTIONS

export function defaults() {
  return {
    version: 1,
    revision: 1,
    models: [],
    runtimes: [],
    nodes: [{id: 'local', name: '本机', kind: 'local', enabled: true}],
    settings: {
      enginePath: '', llamaEnginePath: '', rpcEnginePath: '', pythonPath: '', conversionScript: '',
      modelRoots: [], managedDirectory: '', pinnedModelIds: [], hiddenBackends: [], recommendationSources: [],
      startupTimeoutMs: 600000, idleUnloadSeconds: 0, multiModel: true, maxLoadedModels: 0, routerPort: 0,
    },
  }
}

export class ConfigError extends Error {
  constructor(message,status=400){super(message);this.status=status;this.code='NINFER_CONFIG'}
}
const object=v=>v!==null && typeof v==='object' && !Array.isArray(v)
const SETTING_ID = /^[a-z0-9][a-z0-9_.-]{0,159}$/
const RECOMMENDATION_FIELDS = new Set(['id', 'name', 'url', 'ref', 'manifestPath'])
const SAFE_COMPONENT = /^[A-Za-z0-9_.-]+$/
export const MAX_RECOMMENDATION_SOURCES = 16

export function normalizeRecommendationSource(source) {
  if (!object(source) || Object.keys(source).some(key => !RECOMMENDATION_FIELDS.has(key)) || typeof source.id !== 'string' || !SETTING_ID.test(source.id)) {
    throw new ConfigError('推荐配置源标识或字段无效')
  }
  if (typeof source.name !== 'string' || !source.name.trim() || source.name.length > 100 || /[\u0000-\u001f\u007f]/.test(source.name)) {
    throw new ConfigError('推荐配置源名称需要 1–100 个可显示字符')
  }
  const repo = typeof source.url === 'string' && source.url.trim().match(/^https:\/\/github\.com\/([A-Za-z0-9-]{1,39})\/([A-Za-z0-9_.-]{1,100})\/?$/i)
  const name = repo?.[2].replace(/\.git$/i, '')
  if (!name || name === '.' || name === '..') throw new ConfigError('请输入公开 GitHub 仓库的 HTTPS 地址')
  const ref = source.ref ?? ''
  if (typeof ref !== 'string' || ref.length > 180 || ref.startsWith('-') || ref && ref.split('/').some(part => !SAFE_COMPONENT.test(part) || part === '.' || part === '..')) {
    throw new ConfigError('推荐配置源的分支、标签或提交标识无效')
  }
  const manifestPath = source.manifestPath || 'localinfer-recommendations.json'
  if (typeof manifestPath !== 'string' || manifestPath.length > 240 || !manifestPath.endsWith('.json') || manifestPath.split('/').some(part => !SAFE_COMPONENT.test(part) || part === '.' || part === '..')) {
    throw new ConfigError('推荐配置需要仓库内的相对 JSON 路径')
  }
  return { id: source.id, name: source.name.trim(), url: `https://github.com/${repo[1]}/${name}`, ref, manifestPath }
}

function validatePreferenceIds(values, limit, valid, message) {
  if (values === undefined) return
  if (!Array.isArray(values) || values.length > limit || values.some(id => typeof id !== 'string' || !valid(id)) || new Set(values).size !== values.length) {
    throw new ConfigError(message)
  }
}

export function validateOptions(options, engineType = 'ninfer') {
  if(!object(options))throw new ConfigError('options 必须是 JSON 对象')
  const schema = engineType === 'ninfer' ? SCHEMA_MAP : new Map(backendFor(engineType).parameters.map(row => [row.key, row]))
  for(const [key,value] of Object.entries(options)) {
    if(!/^[a-z][a-z0-9_-]*$/.test(key))throw new ConfigError(`无效参数名 ${key}`)
    if(managedArgument('--'+key)&&!['host','port','api-key','alias','model-id','rpc'].includes(key))throw new ConfigError(`--${key} 请通过模型路径或端点对应字段设置；不允许自动下载`)
    const row=schema.get(key)
    if(value===null||value===undefined)continue
    if(row && typeof value!==row.type)throw new ConfigError(`--${key} 需要 ${row.type} 类型`)
    if(!['string','number','boolean'].includes(typeof value)||typeof value==='number'&&!Number.isFinite(value))throw new ConfigError(`--${key} 必须是有限数字、文字或布尔值`)
    if(typeof value==='string'&&value.includes('\0'))throw new ConfigError(`--${key} 含有无效字符`)
    if(row?.choices && !row.choices.includes(value))throw new ConfigError(`--${key} 不支持 ${value}`)
    if(engineType==='tensorfold' && row?.integer && !Number.isSafeInteger(value))throw new ConfigError(`--${key} 需要整数`)
    if(engineType==='tensorfold' && key==='compact-at' && value!=='auto' &&
      (!/^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value) || !(Number(value)>0 && Number(value)<=1)))throw new ConfigError('--compact-at: auto / 0 < x ≤ 1')
    if(typeof value==='number' && ((row?.min!==undefined&&value<row.min)||(row?.max!==undefined&&value>row.max)))throw new ConfigError(`--${key} 超出支持范围`)
  }
}
export function validateModel(model) {
  if(!object(model)||typeof model.id!=='string'||!/^[a-z0-9][a-z0-9_.-]*$/.test(model.id))throw new ConfigError('无效模型标识')
  for(const key of ['sourcePath','artifactPath','draftPath'])if(typeof model[key]!=='string'||model[key].includes('\0'))throw new ConfigError(`${key} 必须是文件路径`)
  if(!Number.isInteger(model.port)||model.port<1024||model.port>65535)throw new ConfigError('端口必须在 1024–65535 之间')
  if(model.nodeId!==undefined&&(typeof model.nodeId!=='string'||!/^[a-z0-9][a-z0-9_.-]*$/.test(model.nodeId)))throw new ConfigError('无效节点标识')
  if(model.remoteModelId!==undefined&&(typeof model.remoteModelId!=='string'||model.remoteModelId.length>4096||/[\x00-\x1f\x7f]/.test(model.remoteModelId)))throw new ConfigError('远端模型标识无效')
  if(model.rpcNodeIds!==undefined&&(!Array.isArray(model.rpcNodeIds)||model.rpcNodeIds.some(id=>typeof id!=='string'||!/^[a-z0-9][a-z0-9_.-]*$/.test(id))||new Set(model.rpcNodeIds).size!==model.rpcNodeIds.length))throw new ConfigError('RPC 节点必须是有效的不重复节点标识数组')
  if(model.rpcNodeIds?.length&&(model.engineType!=='llamacpp'||(model.nodeId??'local')!=='local'))throw new ConfigError('RPC 节点分片需要本机 llama.cpp 协调器')
  if(model.reasoningMode!==undefined&&!['engine','toggle','template','none'].includes(model.reasoningMode))throw new ConfigError('无效的思考控制模式')
  if(model.engineType!==undefined&&!BACKEND_IDS.includes(model.engineType))throw new ConfigError('不支持的后端类型')
  if(model.engramPath!==undefined&&(typeof model.engramPath!=='string'||model.engramPath.length>4096||/[\x00-\x1f\x7f]/.test(model.engramPath)||model.engramPath&&!(model.remoteBinding ? remotePath(model.engramPath) : isAbsolute(model.engramPath))))throw new ConfigError('Engram 需要绝对文件路径')
  if(model.engramPath&&(model.connectMode==='endpoint'||((model.nodeId??'local')!=='local'&&!model.remoteBinding)||!isLlamaBackend(model.engineType)&&model.engineType!=='basalt'))throw new ConfigError('Engram 仅支持已托管的 llama.cpp、Avalon 或 Basalt 模型')
  const backend = backendFor(model.engineType ?? 'ninfer')
  if (model.remoteBinding !== undefined) {
    if (!validateRemoteBinding(model.remoteBinding) || !model.nodeId || model.nodeId === 'local' || model.connectMode !== 'managed' ||
        model.deploymentId || model.remoteModelId || model.baseUrl || model.apiKey || model.engineRuntimeId || model.rpcNodeIds?.length ||
        !remotePath(model.artifactPath) || model.sourcePath !== model.artifactPath || model.modelPath !== model.artifactPath ||
        !remotePath(model.enginePath) || (model.draftPath && !remotePath(model.draftPath))) {
      throw new ConfigError('远端托管配置需要扫描登记的模型、运行时和 SSH 节点')
    }
    if (Object.keys(model.env ?? {}).length || model.extraArgs?.length || Object.keys(model.options ?? {}).some(key => managedArgument('--'+key))) {
      throw new ConfigError('远端托管模型的连接参数由 SSH 代理管理')
    }
  }
  if (backend.endpointOnly && model.connectMode !== 'endpoint') throw new ConfigError('该后端由部署方案管理，只能绑定已验证的服务端点')
  if (backend.localOnly && model.connectMode !== 'endpoint') {
    if (model.deploymentId) throw new ConfigError('已有 TensorFold 部署请连接其服务端点')
    if ((model.nodeId ?? 'local') !== 'local' && !model.remoteBinding) throw new ConfigError('单机 TensorFold 托管需要本机或已登记的 SSH 节点')
    const settings = new Set([...backend.parameters.filter(row => !model.remoteBinding || !row.localOnly).map(row => row.key), 'host', 'port', 'api-key'])
    if (Object.keys(model.options ?? {}).some(key => !settings.has(key)) || model.extraArgs?.length) {
      throw new ConfigError('单机 TensorFold 仅接受本地参数表与单独设置的模型、草稿路径')
    }
  }
  if(model.connectMode!==undefined&&!['managed','endpoint'].includes(model.connectMode))throw new ConfigError('connectMode 必须是 managed 或 endpoint')
  if(model.baseUrl!==undefined&&model.baseUrl!=='')normalizeBaseUrl(model.baseUrl)
  if(model.connectMode==='endpoint'&&(!model.baseUrl||!model.remoteModelId))throw new ConfigError('现有服务需要 baseUrl 与实际 remoteModelId')
  if(model.apiKey!==undefined&&(typeof model.apiKey!=='string'||/[\x00-\x1f\x7f]/.test(model.apiKey)||model.apiKey.length>32768))throw new ConfigError('端点认证无效')
  if(model.modelPath!==undefined&&(typeof model.modelPath!=='string'||model.modelPath.includes('\0')))throw new ConfigError('modelPath 无效')
  if(model.enginePath!==undefined&&(typeof model.enginePath!=='string'||model.enginePath.includes('\0')))throw new ConfigError('引擎路径无效')
  if(model.engineRuntimeId!==undefined&&(typeof model.engineRuntimeId!=='string'||model.engineRuntimeId&&!/^[a-z0-9][a-z0-9_.-]*$/.test(model.engineRuntimeId)))throw new ConfigError('运行时标识无效')
  if(model.enabled!==undefined&&typeof model.enabled!=='boolean')throw new ConfigError('enabled 必须是布尔值')
  const laneProblem = validateModelLaneContexts(model)
  if (laneProblem) throw new ConfigError(laneProblem)
  const nativeEfforts=new Set(['none','minimal','low','medium','high','xhigh','max'])
  if(model.reasoningEfforts!==undefined){
    if(!Array.isArray(model.reasoningEfforts)||!model.reasoningEfforts.length||model.reasoningEfforts.some(e=>!object(e)||!nativeEfforts.has(e.id)||(e.name!==undefined&&typeof e.name!=='string'))||new Set(model.reasoningEfforts.map(e=>e.id)).size!==model.reasoningEfforts.length)throw new ConfigError('思考档位需要不重复的受支持 id 与可选名称')
    if(model.defaultReasoningEffort&&!model.reasoningEfforts.some(e=>e.id===model.defaultReasoningEffort))throw new ConfigError('默认思考档位必须位于已选档位中')
  }
  validateOptions(model.options, model.engineType ?? 'ninfer')
  if(!object(model.env)||Object.entries(model.env).some(([k,v])=>!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)||typeof v!=='string'||v.includes('\0')))throw new ConfigError('环境变量必须是变量名到字符串的 JSON 对象')
  if(!Array.isArray(model.extraArgs)||model.extraArgs.some(v=>typeof v!=='string'||v.includes('\0')))throw new ConfigError('extraArgs 必须是字符串数组')
  validateExtraArguments(model.extraArgs)
  validateDeviceBinding(model)
  if(model.options.host!==undefined&&!['127.0.0.1','::1','0.0.0.0','::'].includes(model.options.host))throw new ConfigError('托管服务 host 仅支持本机监听地址')
  if(model.launchPresets!==undefined)validateLaunchPresets(model)
}

function validateLaunchPresets(model) {
  const presets = model.launchPresets
  if (!Array.isArray(presets) || presets.length > MAX_PRESETS) throw new ConfigError(`每个模型最多保存 ${MAX_PRESETS} 个启动预设`)
  const names = new Set()
  for (const preset of presets) {
    if (!object(preset) || !object(preset.patch) || Object.keys(preset.patch).some(key => !LAUNCH_PATCH_FIELDS.includes(key)) || Object.hasOwn(preset.patch.options ?? {}, 'api-key')) throw new ConfigError('启动预设配置无效')
    const name = presetName(preset.name)
    if (name !== preset.name || names.has(name)) throw new ConfigError('启动预设名称不能重复')
    if (typeof preset.updatedAt !== 'string' || !Number.isFinite(Date.parse(preset.updatedAt))) throw new ConfigError('启动预设时间无效')
    if (preset.kind === 'connection') {
      validateModel(connectionTarget(model, preset))
    } else {
      tokenizeLaunchScript(preset.script)
      // A preset saved before device binding existed must retain its original
      // engine default or raw env, not inherit a later change to its parent.
      validateModel({ ...model, deviceBinding: null, ...preset.patch, launchPresets: undefined })
    }
    names.add(name)
  }
}
export function validateArchivedModels(archived,active=[]) {
  if(!Array.isArray(archived))throw new ConfigError('模型归档必须是数组')
  const seen=new Set(active.map(model=>model.id))
  for(const model of archived){validateModel(model);if(seen.has(model.id))throw new ConfigError('归档模型与活动模型标识不能重复');seen.add(model.id);if(typeof model.archivedAt!=='string'||!Number.isFinite(Date.parse(model.archivedAt))||typeof model.archiveReason!=='string'||!model.archiveReason)throw new ConfigError('模型归档需要时间与原因')}
  return archived
}
export function validateSettings(settings) {
  for (const key of ['enginePath', 'llamaEnginePath', 'rpcEnginePath', 'pythonPath', 'conversionScript']) {
    if (settings[key] !== undefined && (typeof settings[key] !== 'string' || settings[key].includes('\0'))) throw new ConfigError(`${key} 路径无效`)
  }
  if(!Array.isArray(settings.modelRoots)||settings.modelRoots.length>128||settings.modelRoots.some(p=>typeof p!=='string'||!p||p.length>4096||p.includes('\0')))throw new ConfigError('模型目录必须是路径数组，最多 128 个')
  if (settings.managedDirectory !== undefined) normalizeManagedDirectory(settings.managedDirectory)
  if (settings.managedDirectoryHistory !== undefined && (!Array.isArray(settings.managedDirectoryHistory) ||
      settings.managedDirectoryHistory.some(path => !normalizeManagedDirectory(path)))) {
    throw new ConfigError('管理目录历史无效。')
  }
  validatePreferenceIds(settings.pinnedModelIds, 2000, id => SETTING_ID.test(id), '置顶模型需要不重复的模型标识')
  validatePreferenceIds(settings.hiddenBackends, BACKEND_IDS.length, id => BACKEND_IDS.includes(id), '隐藏引擎需要不重复的引擎标识')
  if (settings.recommendationSources !== undefined) {
    if (!Array.isArray(settings.recommendationSources) || settings.recommendationSources.length > MAX_RECOMMENDATION_SOURCES) {
      throw new ConfigError(`最多配置 ${MAX_RECOMMENDATION_SOURCES} 个推荐源`)
    }
    const sources = settings.recommendationSources.map(normalizeRecommendationSource)
    if (new Set(sources.map(source => source.id)).size !== sources.length) throw new ConfigError('推荐配置源标识重复')
    settings.recommendationSources = sources
  }
  if(!Number.isInteger(settings.startupTimeoutMs)||settings.startupTimeoutMs<1000||settings.startupTimeoutMs>3600000)throw new ConfigError('启动超时应在 1 秒到 60 分钟之间')
  if(!Number.isInteger(settings.idleUnloadSeconds)||settings.idleUnloadSeconds<0)throw new ConfigError('空闲卸载秒数必须是非负整数')
  if (settings.routerPort !== 0 && (!Number.isInteger(settings.routerPort) || settings.routerPort < 1024 || settings.routerPort > 65535)) {
    throw new ConfigError('路由端口需要为 0（自动选择）或 1024–65535')
  }
  if(settings.multiModel!==undefined&&typeof settings.multiModel!=='boolean')throw new ConfigError('多模型共存必须是布尔值')
  if(settings.maxLoadedModels!==undefined&&(!Number.isInteger(settings.maxLoadedModels)||settings.maxLoadedModels<0||settings.maxLoadedModels>32))throw new ConfigError('驻留模型上限应为 0–32；0 不设数量上限')
}
export class ConfigStore {
  constructor({dataDir=DEFAULT_DATA_DIR}={}) {
    if(dataDir===DEFAULT_DATA_DIR&&!existsSync(join(dataDir,'config.json'))&&existsSync(join(LEGACY_DATA_DIR,'config.json')))dataDir=LEGACY_DATA_DIR
    this.dataDir=dataDir;this.path=join(dataDir,'config.json')
    mkdirSync(dataDir,{recursive:true,mode:0o700})
    if(existsSync(this.path))this.value=JSON.parse(readFileSync(this.path,'utf8'))
    else {this.value=defaults();this.persist()}
    if(this.value.version!==1)throw new ConfigError('不支持的本地推理配置版本')
    validateSettings(this.value.settings)
    this.value.runtimes=validateRuntimeRecords(this.value.runtimes??[])
    if (this.value.runtimeSetupReceipts !== undefined) validateRuntimeSetupReceipts(this.value.runtimeSetupReceipts)
    for(const model of this.value.models)validateModel(model)
    this.value.archivedModels=validateArchivedModels(this.value.archivedModels??[],this.value.models)
    this.tokenPath=join(dataDir,'gateway.key')
    if(!existsSync(this.tokenPath))writeFileSync(this.tokenPath,randomBytes(32).toString('hex')+'\n',{mode:0o600,flag:'wx'})
    chmodSync(this.tokenPath,0o600)
    this.token=readFileSync(this.tokenPath,'utf8').trim()
    if(!/^[a-f0-9]{64}$/.test(this.token))throw new ConfigError('本地推理认证文件无效')
  }
  persist() {
    const tmp=this.path+'.tmp'
    writeFileSync(tmp,JSON.stringify(this.value,null,2)+'\n',{mode:0o600})
    renameSync(tmp,this.path)
  }
  update(fn) {
    const next=structuredClone(this.value)
    fn(next)
    validateSettings(next.settings)
    next.runtimes=validateRuntimeRecords(next.runtimes??[])
    if (next.runtimeSetupReceipts !== undefined) validateRuntimeSetupReceipts(next.runtimeSetupReceipts)
    next.nodes=validateNodes(next.nodes??[])
    for(const model of next.models)validateModel(model)
    next.archivedModels=validateArchivedModels(next.archivedModels??[],next.models)
    if(new Set(next.models.map(m=>m.id)).size!==next.models.length||new Set(next.models.map(m=>m.port)).size!==next.models.length)throw new ConfigError('模型标识与端口不能重复')
    next.revision=(this.value.revision??0)+1
    const previous=this.value;this.value=next
    try{this.persist()}catch(error){this.value=previous;throw error}
    return structuredClone(next)
  }
}
