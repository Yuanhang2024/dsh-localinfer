import z from '@deepseek-ai/schemastery'
import { readFileSync, realpathSync } from 'node:fs'
import { ConfigStore, DEFAULT_DATA_DIR, ConfigError } from './config.js'
import { NinferManager, RuntimeError } from './manager.js'
import { InferenceGateway, readJSON } from './gateway.js'
import { inspectPublicationTLS, PublishedInferenceGateway } from './published-api.js'
import { ClusterManager } from './cluster.js'
import { registerProvider } from './provider.js'
import { nativeModelDiscovery, registerModelDiscovery, syncLoadedSubagentModels } from './discovery.js'
import { SourceBuildManager } from './source-builds.js'
import { OccupancyMonitor } from './occupancy.js'
import { DashboardTelemetry } from './telemetry.js'
import { isAbsolute, join } from 'node:path'
import { runNativeTest, runNativeSubagentTest } from './native-test.js'
import { DeploymentManager } from './deployments.js'
import { managedRankSpec } from './deployment-launch.js'
import { NetworkTopology } from './network-topology.js'
import { backendFor, normalizeBaseUrl } from './backends.js'
import { recordManagerEndpoint } from './manager-endpoint.js'
import { launchPreference, editLaunchPreference } from './launch-preferences.js'
import { StudioEvents, compactCatalog, logDelta, installLiveChannels, recipeBinding, studioActivities } from './studio-live.js'
import { OperationQueue } from './operation-queue.js'
import { ProbeWorker } from './probe-worker.js'
import { submitStudioOperation } from './studio-operations.js'
import { createBasaltEngramPreparer } from './basalt-engram.js'
import { LocalInferAssets } from './asset-management.js'
import { ModelDownloadManager } from './model-downloads.js'
import { ManagedStorage } from './managed-storage.js'
import { discoverLibraryRoots } from './library.js'
import { LocalInferEngineRemoval } from './engine-removal.js'
import { EngineSetupManager } from './engine-setup.js'
import { RecommendationSources } from './recommendations.js'
import { hostService } from './host-compat.js'
import { createHandoff } from './handoff.js'
import { createRecipeStudio } from './recipe-studio.js'
import { registerRecipeTool } from './skill-recipes.js'
import { authorizeRequest } from './operator-auth.js'
import { applyDeploymentModelDefaults, deploymentRecipeDefaults, isDeploymentEndpoint, needsDeploymentDefaults } from './deployment-model-defaults.js'

export { authorizeRequest }

export const name='localinfer-studio'
export const inject=[]
export const provide=['localinferHandoff']
export const Config = z.object({
  dataDir: z.string().default(''),
  deploymentRoot: z.string().default(''),
  runtimeImportsPath: z.string().default(''),
  allowLoadedSubagents: z.boolean().default(false),
})
const BASES=['/plugins/dsh-localinfer','/plugins/dsh-ninfer']
function send(response,status,value,type='application/json'){
  if(response.headersSent){response.destroy();return}
  const payload=type==='application/json'?JSON.stringify(value):value
  response.writeHead(status,{'content-type':type+'; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'})
  response.end(payload)
}
export function apply(ctx, config = {}) {
  const profileDir = hostService(ctx, 'profileContext')?.dir
  const dataDir = config.dataDir || (typeof profileDir === 'string' && isAbsolute(profileDir)
    ? join(profileDir, 'localinfer') : DEFAULT_DATA_DIR)
  const store = new ConfigStore({ dataDir })
  const stateDir = realpathSync(store.dataDir)
  const storage = new ManagedStorage(store)
  const probes = new ProbeWorker()
  const manager = new NinferManager({ store, hardwareProbe: probes.hardware, prepareBasaltModel: createBasaltEngramPreparer(store.dataDir) })
  const cluster = new ClusterManager({ store, probes, hardwareInfo: () => manager.hardwareInfo() })
  manager.cluster = cluster
  const deployments = config.deploymentRoot ? new DeploymentManager({ root: config.deploymentRoot, manager, execImpl:probes.query }) : null
  if (deployments) deployments.probeDefaults = probes.query
  manager.deployments = deployments
  const topology = new NetworkTopology(manager, deployments)
  if (deployments) {
    try {
      const rows = deployments.plan().models.filter(row => !deployments.catalog.removed(row.id))
      if (store.value.models.some(model => needsDeploymentDefaults(model, rows))) {
        store.update(next => {
          for (const model of next.models) {
            if (!needsDeploymentDefaults(model, rows)) continue
            const row = rows.find(deployment => isDeploymentEndpoint(deployment, model))
            applyDeploymentModelDefaults(model, row, deploymentRecipeDefaults(row))
          }
        })
      }
    } catch (error) { manager.log(null, `无法同步多机模型的默认能力：${error.message}`) }
  }
  const assets = new LocalInferAssets({ store, manager, storage, runtimeImportsPath: config.runtimeImportsPath })
  let modelDownloads, history
  const downloadOptions = {root:join(stateDir,'model-downloads'),stateDir,storage}
  const downloads = () => {
    history = undefined
    return modelDownloads ??= new ModelDownloadManager({...downloadOptions, onCompleted:() => events.notify('catalog')})
  }
  // Merely opening the library (including read-only tools) must not recover
  // or rewrite malformed task history. Defer that to the download service.
  const inventory = () => modelDownloads ?? (history ??= new ModelDownloadManager({...downloadOptions,readOnly:true}))
  const removed = paths => {
    try { downloads().pruneImports(paths) }
    catch { manager.log(null, '未能保存下载记录中的权重变更。') }
    events.notify('catalog')
  }
  manager.on('weights-removed',removed)
  ctx.effect(() => () => manager.off('weights-removed',removed), 'localinfer: download index invalidation')
  const gateway = new InferenceGateway(manager)
  const publishedApi = new PublishedInferenceGateway({ manager })
  if (deployments) deployments.catalog.isPublished = id => publishedApi.snapshot().modelIds.includes(id)
  const sourceBuilds = new SourceBuildManager({ root: join(stateDir, 'source-builds'), stateDir, storage, hardware:()=>probes.hardware({root:stateDir}) })
  const engineSetup = new EngineSetupManager({
    root: join(stateDir, 'runtime-packages'), stateDir, storage,
    localManifestPath: config.runtimeImportsPath || undefined,
    sourceBuilds, runtimeManager: manager.runtimes,
  })
  for (const worker of [sourceBuilds, engineSetup]) {
    if (worker.historyWarning) manager.log(null, worker.historyWarning)
  }
  const recommendations = new RecommendationSources({ store, manager })
  const registrations = new Map()
  let registrationReady = false, shuttingDown = false
  const registeredBySetup = id => store.value.runtimeSetupReceipts?.[id]
  const engineRemoval = new LocalInferEngineRemoval({ store, manager, assets,
    pendingActivities: backendId => engineSetup.pendingActivities(backendId).some(job =>
      job.status !== 'succeeded' || registrations.has(job.id) || !registeredBySetup(job.id)) || sourceBuilds.list().some(job =>
        job.backendId === backendId && ['queued', 'running', 'starting', 'cancelling'].includes(job.status)),
  })
  const setupJob = job => {
    const committedId = registeredBySetup(job.id)
    const runtimeId = committedId ?? job.registeredRuntimeId
    if (!runtimeId) return job
    if (store.value.runtimes.some(row => row.id === runtimeId && row.backendId === job.backendId)) {
      return committedId ? { ...job, registeredRuntimeId: runtimeId, registration: { status: 'ready', runtimeId } } : job
    }
    if (job.registration?.status === 'error' || (!committedId && job.registration?.status === 'pending')) {
      return { ...job, registeredRuntimeId: null }
    }
    return { ...job, registeredRuntimeId: null, registration: { status: 'removed' } }
  }
  const saveTaskRegistration = (id, registration) => {
    try { engineSetup.recordRegistration(id, registration) }
    catch (error) {
      if (error.code !== 'ENGINE_SETUP_HISTORY_WRITE_FAILED') throw error
      manager.log(null, '引擎任务回执写入失败：' + error.message)
    }
  }
  async function registerSetupRuntime(id) {
    if (shuttingDown) throw new ConfigError('LocalInfer 正在关闭，请稍后登记', 503)
    if (registrations.has(id)) return registrations.get(id)
    const job = engineSetup.get(id)
    if (job.status !== 'succeeded') throw new ConfigError('引擎任务尚未成功完成')
    const spec = job.runtimeImport
    if (!spec && !job.registeredRuntimeId) throw new ConfigError('引擎任务缺少可登记的运行时')
    const task = Promise.resolve().then(async () => {
      if (job.registration?.status !== 'pending') engineSetup.recordRegistration(id, { status: 'pending' })
      const saveReceipt = (value, runtime) => {
        const retained = new Set(engineSetup.list().map(job => job.id))
        const receipts = Object.entries(value.runtimeSetupReceipts ?? {}).filter(([jobId]) => retained.has(jobId))
        value.runtimeSetupReceipts = { ...Object.fromEntries(receipts), [id]: runtime.id }
      }
      let result
      try {
        const recordedId = registeredBySetup(id) ?? job.registeredRuntimeId
        const existing = manager.runtimes.list().find(row => row.status === 'ready' && row.backendId === job.backendId &&
          (row.id === recordedId || spec && row.path === (spec.path ?? spec.executable ?? spec.pythonPath)))
        if (existing) {
          if (registeredBySetup(id) !== existing.id) store.update(value => saveReceipt(value, existing))
          result = { runtime: existing }
        } else {
          if (!spec) throw new ConfigError('引擎登记已移除，请重新安装')
          result = await manager.runtimes.import(spec, { onCommit: saveReceipt })
        }
      } catch (error) {
        saveTaskRegistration(id, { status: 'error', message: error.message })
        throw error
      }
      saveTaskRegistration(id, { status: 'ready', runtimeId: result.runtime.id })
      manager.emit('catalog')
      return { ok: true, ...result }
    }).finally(() => { registrations.delete(id) })
    registrations.set(id, task)
    return task
  }
  const processSetupChanges = changed => {
    if (!registrationReady || shuttingDown) return
    for (const job of changed ? [changed] : engineSetup.list()) {
      if (job.status !== 'succeeded' || job.registration?.status !== 'pending' || registrations.has(job.id)) continue
      const runtimeId = registeredBySetup(job.id)
      if (runtimeId) {
        saveTaskRegistration(job.id, { status: 'ready', runtimeId })
        continue
      }
      registerSetupRuntime(job.id).catch(error => manager.log(null, '运行时登记失败：' + error.message))
    }
  }
  engineSetup.on('change', processSetupChanges)
  const occupancy=new OccupancyMonitor({query:probes.query,sampleMs:1500})
  const events = new StudioEvents()
  const handoff = createHandoff(manager, () => events.notify('catalog'))
  ctx.effect(() => () => handoff.close(), 'localinfer: in-memory proposals')
  ctx.provide('localinferHandoff', handoff.service)
  // A dynamic child, not an injection on Studio itself: disabling this row
  // must never dispose the manager, the build queues or their running models.
  // The same registered-node filter feeds the catalog and stale-plan guard.
  // Reading it never probes a peer or authorizes a deployment action.
  function planLinks() {
    const placements = [], bindings = []
    if (deployments) {
      try {
        const registered = new Set(manager.config.nodes.map(node=>node.id))
        registered.add('local')
        const plan = deployments.plan()
        for (const row of plan.models) {
          if (deployments.catalog.removed(row.id)) continue
          const spec = managedRankSpec(row), ids = spec?.nodeIds ?? row.nodeIds
          if (!spec?.invalid && Array.isArray(ids) && ids.length && ids.every(id=>registered.has(id))) {
            placements.push({id:row.id,nodeIds:[...new Set(ids)]})
            const binding = recipeBinding(plan, row, spec)
            if (binding) bindings.push(binding)
          }
        }
      } catch { /* unknown placement */ }
    }
    return {placements, bindings}
  }
  let recipes
  const studio = createRecipeStudio({manager, directory:stateDir, downloads, inventory,
    templates:active => recipes?.snapshot(active).deployments ?? [],
    bindings:() => planLinks().bindings, notify:() => events.notify('catalog'),
    enqueue:body => submitStudioOperation({manager,deployments,cluster,queue:operations,ready},body)})
  ctx.inject(['localinferRecipes'], child => {
    const book = child.localinferRecipes
    child.effect(() => {
      recipes = book
      studio.enable(true)
      events.notify('catalog')
      return () => {
        if (recipes === book) { recipes = undefined; studio.enable(false); events.notify('catalog') }
      }
    }, 'localinfer: optional bundled recipes')
    registerRecipeTool(child, studio)
  })
  const detachEvents = installLiveChannels({ manager, cluster, events, sourceBuilds, engineSetup })
  const operations = new OperationQueue({ manager, deployments, onChange: job => {
    events.notify('jobs')
    if (['queued', 'running'].includes(job.status)) return
    if (job.scope === 'deployment') {
      deployments?.invalidateSnapshot()
      events.notify('deployments')
    }
    events.notify('catalog')
  } })
  const performanceFeatures = { compact: true, events: true, jobs: true, incrementalLogs: true, deployments: true, peerTelemetry: true, activities: true,
    deploymentExitPolicy: true, recipeChecks:true, curatedCatalog:true }
  const catalogReads = new Map()
  const telemetry = new DashboardTelemetry({manager,cluster,probes,occupancy})
  const catalog = async lazy => {
    const watermark = events.status()
    const value = await manager.status({lazy})
    topology.attachProfiles(value.models)
    for (const model of value.models) {
      if (!model.deploymentId) {
        model.launchPreference = launchPreference(manager, deployments, 'model', model.id)
        model.launchAuto = true
      }
    }
    value.provider.registered = providerReady
    value.gateway = gateway.port ? { baseURL: gateway.baseURL, host: gateway.host, port: gateway.port } : null
    value.publishedApi = publishedApi.snapshot()
    value.nativeDiscovery = nativeModelDiscovery(ctx, manager)
    value.canDiscoverModelRoots = true
    value.canDiscoverLocalApps = true
    value.managedStorage = { path: storage.path, weightRoots: storage.weightRoots() }
    ;[value.hardwareProfile, value.occupancy] = await Promise.all([sourceBuilds.hardware({}), occupancy.snapshot(value)])
    value.sourceBuilds = { profiles: sourceBuilds.listProfiles(), jobs: sourceBuilds.list() }
    value.handoff = handoff.snapshot()
    const { placements, bindings } = planLinks()
    if (deployments) value.deploymentPlacements = placements
    if (recipes) value.recipes = recipes.snapshot(bindings)
    try {
      const {snapshot:state,summary} = studio.views(bindings)
      value.recipeStudio = lazy ? summary : state
      const installed = new Set(state.installed.map(row => row.modelId))
      for (const model of value.models) if (installed.has(model.id)) model.recipeManualDefault = true
    }
    catch { value.recipeStudioError = '无法读取本地权重索引；仍可管理原有模型。' }
    value.studioLive = { ...watermark, features: performanceFeatures }
    return value
  }
  let providerReady=false
  const ready=gateway.listen().catch(error=>{manager.log(null,'模型路由启动失败：'+error.message);throw error})
  ready.catch(()=>{})
  ctx.inject(['llm'], child => {
    ready.then(async () => {
      if (manager.closed) return
      const adapter = await registerProvider(child, manager, gateway, {legacyModelIds:store.value.migrations?.legacyProviderModelIds})
      if (adapter) {
        providerReady = true
        manager.log(null, 'DSH 本地模型供应商已注册。')
      }
    }).catch(error => ctx.logger?.error?.(error))
  })
  ctx.inject(['tools'], child => { void registerModelDiscovery(child, manager).catch(error => ctx.logger?.warn?.(error)) })
  ctx.inject(['settings'],child=>{ready.then(()=>{if(!manager.closed)syncLoadedSubagentModels(child,manager,{enabled:config.allowLoadedSubagents===true})}).catch(error=>manager.log(null,'子代理模型目录同步：'+error.message))})
  const onCluster=()=>manager.emit('catalog')
  const onTunnelLost = (id, error) => manager.recordRemoteTunnelLoss(id, error)
  cluster.on('catalog',onCluster)
  cluster.on('tunnel-lost',onTunnelLost)
  cluster.probe('local').catch(error=>manager.log(null,error.message))
  cluster.inspectRPC(store.value.settings.rpcEnginePath).catch(error=>manager.log(null,error.message))
  manager.runtimes.bootstrap().catch(error => manager.log(null, '运行时登记：' + error.message)).then(() => {
    if (shuttingDown) return
    registrationReady = true
    processSetupChanges()
    manager.emit('change')
  })
  ctx.effect(() => async () => {
    shuttingDown = true
    const checks = studio.close()
    detachEvents()
    operations.close()
    cluster.off('catalog', onCluster)
    cluster.off('tunnel-lost', onTunnelLost)
    engineSetup.off('change', processSetupChanges)
    // Issue all stop requests before the first await. A slow probe, download
    // or build cannot consume the Host's shutdown window or skip GPU cleanup.
    const services = [manager,deployments,cluster,publishedApi,gateway,telemetry,probes,engineSetup,modelDownloads,sourceBuilds]
    const closed = await Promise.allSettled([checks,...services.map(async service => service?.close())])
    for (const result of closed) if (result.status === 'rejected') ctx.logger?.warn?.(result.reason)
    await Promise.allSettled(registrations.values())
    cluster.removeAllListeners()
  }, 'ninfer: managed engine lifecycle')
  const errorReply=(response,error)=>send(response,error.status??error.statusCode??500,{error:{code:error.code??'NINFER_ERROR',message:error.message??String(error),...(error.details?{details:error.details}:{})}})
  const route=(webCtx,path,methods,handler)=>BASES.forEach(base=>ctx.effect(()=>webCtx.webServer.register({kind:'exact',path:base+path,auth:'required',handler:async(request,response,peer)=>{
    try{
      if(!methods.includes(request.method))return send(response,405,{error:{message:'不支持此请求方法'}})
      const connection = hostService(webCtx, 'connection')
      const auth = await authorizeRequest(request, undefined, connection, peer)
      if(!auth.ok)return send(response,auth.status,{error:{code:'OPERATOR_AUTH',message:auth.message}})
      if (shuttingDown) throw new RuntimeError('LocalInfer 正在关闭，请重新检查运行状态。', 'OPERATION_CLOSED', 503)
      const controller=new AbortController()
      const aborted=()=>{if(!response.writableEnded)controller.abort()}
      if (peer?.signal && path==='/events') {
        const end=()=>{ if(!response.writableEnded)response.end() }
        if(peer.signal.aborted) return end()
        peer.signal.addEventListener('abort',end,{once:true})
        response.once('close',()=>peer.signal.removeEventListener('abort',end))
      }
      response.once('close',aborted)
      const previousRevision = store.value.revision
      try{await handler(request,response,controller.signal)}finally{
        response.off('close',aborted)
        if (request.method === 'POST' && store.value.revision !== previousRevision) events.notify('catalog')
      }
    }catch(error){errorReply(response,error)}
  }}),'localinfer: '+base+path))
  async function nodeAction(body,signal){
    if(body.action==='upsert')return cluster.upsert(body.node)
    if(body.action==='remove')return cluster.remove(body.id)
    if(body.action==='probe')return cluster.probe(body.id,{signal})
    if(body.action==='discover')return cluster.discover(body.id,{signal})
    if(body.action==='save-remote-roots')return cluster.saveRemoteRoots(body.id,body.roots)
    if(body.action==='scan-remote')return cluster.scanRemote(body.id,{modelRoots:body.modelRoots,runtimeRoots:body.runtimeRoots,signal})
    if(body.action==='register-remote')return cluster.registerRemote(body.id,body)
    if(body.action==='import'){
      const deploymentId = deployments && body.id?.startsWith('deployment-') ? body.id.slice('deployment-'.length) : null
      if (deploymentId) deployments.catalog.assertActive(deploymentId)
      const result=await cluster.discover(body.id,{signal}),added=[]
      let deployment = null, binding
      if (deploymentId) {
        const plan = deployments.plan(), row = plan.models.find(item => item.id === deploymentId)
        if (!row) throw new RuntimeError('部署清单中没有此模型，请核对节点。', 'DEPLOYMENT_NOT_FOUND', 409)
        deployment = await deployments.model(row, plan)
        deployments.catalog.assertActive(deploymentId)
        const latest = deployments.plan(), current = latest.models.find(item => item.id === deploymentId)
        binding = current && deployments.catalog.binding(latest, current)
        if (!binding || binding.problem || binding.catalogRevision !== deployment.catalogRevision ||
          !result.models.some(remote => remote.id === binding.served)) {
          throw new RuntimeError(binding?.problem ?? '部署与已发现的模型不一致，请核对端点。', 'DEPLOYMENT_ENDPOINT_MISMATCH', 409)
        }
      }
      store.update(value => {
        let deploymentConnection
        if (deployment) {
          const node = value.nodes.find(row => row.id === body.id)
          if (!node?.baseURL || node.baseURL !== result.node.baseURL) {
            throw new RuntimeError('节点地址已变更，请重新发现服务', 'NODE_DISCOVERY_STALE', 409)
          }
          const baseUrl = normalizeBaseUrl(node.baseURL)
          if (baseUrl !== binding.url) {
            throw new RuntimeError('部署地址与已发现的节点不一致，请更新节点连接', 'DEPLOYMENT_ENDPOINT_MISMATCH', 409)
          }
          deploymentConnection = {connectMode:'endpoint', baseUrl, apiKey:node.apiKey ?? '', deploymentId:deployment.id}
        }
        for (const remote of result.models) {
          if (binding && remote.id !== binding.served) continue
          const existing = value.models.find(model => model.nodeId === body.id && (model.remoteModelId || model.id) === remote.id)
          if (existing) {
            if (deploymentConnection) {
              Object.assign(existing, deploymentConnection, {
                engineType: backendFor(deployment.backendId ?? 'tensorfold').id, enginePath: '', engineRuntimeId: '',
              })
              applyDeploymentModelDefaults(existing, deployment, deployment.recipeDefaults, {
                advertised: remote.nativeDefaults, reuseActive: true,
                keepPreferences: Boolean(existing.deploymentReasoningCustomized),
              })
            }
            continue
          }
          const base = (body.id+'-'+remote.id).toLowerCase().replace(/[^a-z0-9_.-]/g, '-').slice(0,90)
          let id = base, suffix = 1
          while (value.models.some(model => model.id === id)) id = base+'-'+suffix++
          let port = 19000
          while (value.models.some(model => model.port === port)) port++
          const imported = {
            id, name:deployment ? deployment.name+' · '+deployment.engine : remote.name || remote.id,
            nodeId:body.id, remoteModelId:remote.id, engineType:backendFor(deployment?.backendId ?? remote.engineType ?? 'ninfer').id,
            ...deploymentConnection, enginePath:'', sourcePath:'', artifactPath:'', draftPath:'', port, enabled:true,
            contextWindow:deployment?.contextWindow ?? remote.contextWindow ?? 262144, inputModalities:remote.inputModalities ?? ['text'],
            reasoningMode:'none', reasoningEfforts:[{id:'none', name:'默认'}], defaultReasoningEffort:'', options:{}, env:{}, extraArgs:[],
          }
          deployments?.catalog.assertRegistration({ ...imported, connectMode: 'endpoint', baseUrl: result.node.baseURL })
          if (deployment) {
            applyDeploymentModelDefaults(imported, deployment, deployment.recipeDefaults, { advertised: remote.nativeDefaults ?? remote })
            if (binding.pinned) deployments.catalog.setPinned(value, binding, true, imported)
          }
          value.models.push(imported)
          added.push(id)
        }
      })
      manager.emit('catalog');return {...result,added}
    }
    if(body.action==='start'||body.action==='stop'){
      const model=store.value.models.find(m=>m.nodeId===body.id&&(m.remoteModelId||m.id)===body.modelId)
      if(!model)throw new ConfigError('请先发现并导入此节点的模型')
      operations.assertAvailable({scope:'model',id:model.id,operation:body.action})
      return body.action==='start'?manager.start(model.id):manager.stop(model.id)
    }
    if(body.action==='rpc-start'||body.action==='rpc-stop') operations.assertAvailable({scope:'node',id:body.id,operation:body.action})
    if(body.action==='rpc-start')return cluster.startRPC(body.id,{device:body.device,signal})
    if(body.action==='rpc-stop')return cluster.stopRPC(body.id,{signal})
    if(body.action==='rpc-inspect')return {ok:true,rpc:await cluster.inspectRPC(body.enginePath||store.value.settings.rpcEnginePath)}
    throw new ConfigError('不支持的节点操作')
  }
  ctx.inject(['webServer'],webCtx=>{
    route(webCtx,'/style.css',['GET'],async(_request,response)=>send(response,200,readFileSync(new URL('./style.css',import.meta.url),'utf8'),'text/css'))
    route(webCtx, '/locale/en', ['GET'], async (_request, response) => {
      const messages = JSON.parse(readFileSync(new URL('./locale-en.json', import.meta.url), 'utf8'))
      send(response, 200, messages)
    })
    route(webCtx, '/status', ['GET'], async (request, response) => {
      const compact = request.headers['x-localinfer-view'] === 'compact' || new URL(request.url,'http://localhost').searchParams.get('compact') === '1'
      const lazy = compact && request.headers['x-localinfer-lazy'] === '1'
      // Coalesce only simultaneous reads for the same configuration generation.
      // Never reuse a cached catalog for a start, mutation or authorization check.
      const key = `${store.value.revision}:${events.versions.preferences}:${events.versions.catalog}`
      let pending = catalogReads.get(lazy)
      if (pending?.key !== key) {
        pending = {key, read:catalog(lazy).finally(() => {
          if (catalogReads.get(lazy) === pending) catalogReads.delete(lazy)
        })}
        catalogReads.set(lazy,pending)
      }
      const value = await pending.read
      send(response, 200, compact ? compactCatalog(value,{lazy}) : value)
    })
    route(webCtx, '/events', ['GET'], (_request, response) => events.subscribe(response))
    route(webCtx, '/status/live', ['GET'], (request, response) => {
      const params = new URL(request.url,'http://localhost').searchParams
      const snapshot = manager.liveStatus()
      const jobs = params.get('jobs') === String(events.versions.jobs) && params.get('instance') === events.instance ? undefined : operations.list({limit:12})
      const activities = params.get('activities') === '1' ? studioActivities({sourceBuilds,engineSetup,modelDownloads,setupJob}) : undefined
      send(response, 200, { ...snapshot, ...events.status(), jobs, activities })
    })
    route(webCtx, '/status/telemetry', ['GET'], (request, response) => {
      const params = new URL(request.url,'http://localhost').searchParams
      send(response,200,telemetry.read(params))
    })
    route(webCtx, '/status/nodes', ['GET'], (_request, response) => {
      send(response,200,{nodes:cluster.list(),cluster:cluster.summary()})
    })
    route(webCtx, '/operations', ['GET','POST'], async (request,response) => {
      if (request.method === 'GET') return send(response, 200, {jobs:operations.list(), ...events.status()})
      const body = await readJSON(request, 256 * 1024)
      if (body?.action === 'cancel') {
        if (typeof body.jobId !== 'string' || Object.keys(body).length !== 2) throw new ConfigError('请指定要取消的任务。')
        return send(response, 200, {ok:true, job: operations.cancel(body.jobId)})
      }
      const job = submitStudioOperation({manager,deployments,cluster,queue:operations,ready,port:request.socket.localPort},body)
      send(response, 202, {ok:true,job})
    })
    route(webCtx, '/published-api', ['GET', 'POST'], async (request, response) => {
      if (request.method === 'GET') return send(response, 200, { publishedApi: publishedApi.snapshot() })
      const body = await readJSON(request, 96 * 1024)
      if (body?.action === 'start') {
        const { action, ...publication } = body
        const receipt = await publishedApi.start(publication)
        return send(response, 200, { ok: true, ...receipt })
      }
      if (body?.action === 'check-tls') {
        return send(response, 200, { ok: true, certificate: await inspectPublicationTLS(body) })
      }
      if (body?.action === 'stop' && (Object.keys(body).length === 1 ||
        (Object.keys(body).length === 2 && typeof body.sessionId === 'string'))) {
        return send(response, 200, { ok: true, ...await publishedApi.stop(body.sessionId) })
      }
      if (body?.action === 'drain-stop' && Object.keys(body).length === 2 && typeof body.sessionId === 'string') {
        return send(response, 200, { ok: true, ...await publishedApi.stop(body.sessionId, { drain: true }) })
      }
      if (['rotate-key', 'reload-tls'].includes(body?.action) && Object.keys(body).length === 2 && typeof body.sessionId === 'string') {
        const receipt = body.action === 'rotate-key' ? await publishedApi.rotateKey(body.sessionId) : await publishedApi.reloadTLS(body.sessionId)
        return send(response, 200, { ok: true, ...receipt })
      }
      if (body?.action === 'update-models' && Object.keys(body).length === 4 && typeof body.sessionId === 'string' &&
          Number.isSafeInteger(body.modelRevision) && body.modelRevision >= 1) {
        const receipt = await publishedApi.updateModels(body.sessionId, body.modelRevision, body.modelIds)
        return send(response, 200, { ok: true, ...receipt })
      }
      throw new ConfigError('不支持的对外推理 API 操作')
    })
    route(webCtx,'/hardware',['GET'],async(_request,response)=>send(response,200,{hardware:await manager.hardwareInfo(),hardwareProfile:await sourceBuilds.hardware({})}))
    route(webCtx,'/discovery',['GET'],async(_request,response)=>send(response,200,nativeModelDiscovery(ctx,manager)))
    route(webCtx,'/backends',['GET','POST'],async(request,response,signal)=>{if(request.method==='GET')return send(response,200,{backends:manager.backendStatus()});const body=await readJSON(request);if(body.action!=='discover-endpoint')throw new ConfigError('不支持的后端操作');send(response,200,await manager.discoverEndpoint({...body,signal}))})
    route(webCtx, '/handoffs', ['POST'], async (request, response) => {
      send(response, 200, handoff.decide(await readJSON(request)))
    })
    route(webCtx, '/recipe-studio', ['POST'], async (request, response, signal) => {
      const body = await readJSON(request, 1280 * 1024)
      send(response, 200, await studio.action(body, signal))
    })
    route(webCtx, '/models', ['POST'], async (request, response, signal) => {
      const body = await readJSON(request)
      if (body.action === 'preview-copy' || body.action === 'copy') return send(response, 200, await manager.copyModel(body, { signal }))
      if (body.action === 'create') return send(response, 200, await manager.importLocalModel(body.model, { signal }))
      if (body.action === 'import-endpoint') return send(response, 200, await manager.importEndpoint({ ...body.model, signal }))
      if (body.action === 'update') return send(response, 200, manager.configure(body.id, body.patch))
      if (body.action === 'archive') return send(response, 200, manager.archiveModel(body.id, { reason: body.reason, evidence: body.evidence }))
      if (body.action === 'restore') return send(response, 200, manager.restoreArchivedModel(body.id, body.patch ?? {}))
      if (body.action === 'delete-archived') return send(response, 200, await manager.deleteArchivedModel(body.id, body.archivedAt))
      if (body.action === 'delete-archived-batch') return send(response, 200, await manager.deleteArchivedModels(body.items))
      throw new ConfigError('不支持的模型操作')
    })
    route(webCtx, '/model-downloads', ['GET', 'POST'], async (request, response, signal) => {
      if (request.method === 'GET') return send(response, 200, downloads().list())
      const body = await readJSON(request, 8192)
      if (body?.action === 'preview') return send(response, 200, { plan: await downloads().preview({ url: body.url, network: body.network, signal }) })
      if (body?.action === 'start') return send(response, 200, { job: downloads().start(body.planId) })
      if (body?.action === 'pause') return send(response, 200, { job: await downloads().pause(body.id) })
      if (body?.action === 'resume') return send(response, 200, { job: downloads().resume(body.id) })
      throw new ConfigError('不支持的模型下载操作')
    })
    route(webCtx,'/source-builds/profiles',['GET'],async(_request,response)=>send(response,200,{profiles:sourceBuilds.listProfiles(),hardware:await sourceBuilds.hardware({})}))
    route(webCtx,'/source-builds',['GET','POST'],async(request,response)=>{
      if(request.method==='GET'){const params=new URL(request.url,'http://localhost').searchParams,id=params.get('id');if(id)return send(response,200,{job:sourceBuilds.get(id),logs:sourceBuilds.logs(id,{after:Number(params.get('after')??0),limit:500})});return send(response,200,{jobs:sourceBuilds.list(),profiles:sourceBuilds.listProfiles()})}
      const body=await readJSON(request)
      if(body.action==='plan')return send(response,200,{plan:await sourceBuilds.plan(body.plan??body)})
      if(body.action==='start')return send(response,200,{job:await sourceBuilds.start({planId:body.planId})})
      if(body.action==='cancel')return send(response,200,{job:await sourceBuilds.cancel(body.id)})
      if(body.action==='fetch')return send(response,200,await sourceBuilds.fetchSource(body.source??body))
      if(body.action==='register-runtime'){const job=sourceBuilds.get(body.id);if(job.status!=='succeeded'||!job.runtimeImport)throw new ConfigError('该构建尚未产生可导入运行时');return send(response,200,{ok:true,...await manager.runtimes.import({...job.runtimeImport,...(body.name?{name:body.name}:{})})})}
      throw new ConfigError('不支持的源码构建操作')
    })
    route(webCtx,'/source-builds/plan',['POST'],async(request,response)=>send(response,200,{plan:await sourceBuilds.plan(await readJSON(request))}))
    route(webCtx,'/source-builds/start',['POST'],async(request,response)=>send(response,200,{job:await sourceBuilds.start(await readJSON(request))}))
    route(webCtx,'/source-builds/cancel',['POST'],async(request,response)=>{const body=await readJSON(request);send(response,200,{job:await sourceBuilds.cancel(body.id)})})
    route(webCtx,'/source-builds/fetch',['POST'],async(request,response)=>send(response,200,await sourceBuilds.fetchSource(await readJSON(request))))
    route(webCtx, '/topology', ['POST'], async (request, response) => {
      send(response, 200, topology.update(await readJSON(request, 1024 * 1024)))
    })
    route(webCtx, '/deployments/live', ['GET'], async (request, response, signal) => {
      if (!deployments) return send(response,200,topology.describe({configured:false,models:[],removedModels:[]}))
      const fresh = new URL(request.url, 'http://localhost').searchParams.get('fresh') === '1'
      const snapshot = await deployments.readSnapshot({fresh,signal})
      const plan = deployments.snapshotPlan
      if (plan) {
        const source = {manager,catalog:deployments.catalog,plan:()=>plan}
        for (const row of snapshot.models) row.launchPreference = launchPreference(manager,source,'deployment',row.id)
      }
      const result = !plan || !snapshot.lastUpdatedAt ? snapshot : new NetworkTopology(manager,{plan:()=>plan}).describe(snapshot)
      send(response,200,{...result,configured:true})
    })
    route(webCtx, '/deployments', ['GET', 'POST'], async (request, response, signal) => {
      if (request.method === 'GET') {
        const snapshot = deployments ? await deployments.snapshot() : { models: [], removedModels: [] }
        for (const row of snapshot.models) row.launchPreference = launchPreference(manager, deployments, 'deployment', row.id)
        return send(response, 200, topology.describe({ configured: Boolean(deployments), ...snapshot }))
      }
      if (!deployments) throw new RuntimeError('请先在 DSH 插件配置中设置部署目录', 'DEPLOYMENT_NOT_CONFIGURED', 409)
      const body = await readJSON(request)
      if (['start', 'stop', 'test'].includes(body?.action)) {
        operations.assertAvailable({scope:'deployment',id:body.id,operation:body.action,payload:body})
        deployments.catalog.assertActive(body.id)
        recordManagerEndpoint(deployments.stateRoot, request.socket.localPort)
      }
      const result = await deployments.action(body, signal)
      deployments.invalidateSnapshot(); events.notify('deployments')
      send(response, 200, result)
    })
    route(webCtx, '/deployments/launch', ['POST'], async (request, response, signal) => {
      if (!deployments) throw new RuntimeError('请先配置多机部署目录。', 'DEPLOYMENT_NOT_CONFIGURED', 409)
      const body = await readJSON(request, 128 * 1024)
      if (body?.action === 'start' || body?.action === 'start-preset' || body?.action === 'start-auto') {
        operations.assertAvailable({scope:'deployment',id:body.id,operation:body.action,payload:body})
        deployments.catalog.assertActive(body.id)
        recordManagerEndpoint(deployments.stateRoot, request.socket.localPort)
      }
      const result = await deployments.launchEditor.action(body, signal)
      if (['start','start-preset','start-auto','save','save-preset','delete-preset'].includes(body.action)) {
        deployments.invalidateSnapshot(); events.notify('deployments')
      }
      send(response, 200, result)
    })
    route(webCtx, '/logs', ['GET'], async (request, response, signal) => {
      const params = new URL(request.url, 'http://localhost').searchParams
      const id = params.get('model'), incremental = params.get('delta') === '1'
      if (!id) return send(response, 200, { logs: manager.tail })
      const model = manager.model(id)
      const state = manager.entry(model.id)
      const delta = remote => logDelta(state,params.get('after'),remote,params.get('remote'))
      if (!model.remoteBinding) return send(response, 200, incremental ? delta() : { logs: state.logs })
      const timeout = AbortSignal.timeout(5000)
      const target = state.loadedModel?.remoteBinding ? state.loadedModel : model
      let remoteLogs, remoteProcess, remoteProcessError
      try {
        const { status, pid, logs } = await cluster.runtime(target, { signal: AbortSignal.any([timeout, signal]) })
        if (Array.isArray(logs)) remoteLogs = logs
        remoteProcess = { status, pid: status === 'running' && Number.isSafeInteger(pid) && pid > 0 ? pid : null }
      } catch (error) {
        signal.throwIfAborted()
        remoteProcessError = timeout.aborted ? '读取 SSH 日志和进程状态超时' : error.message
      }
      send(response, 200, incremental ? { ...delta(remoteLogs), remoteProcess, remoteProcessError } : { logs: state.logs, remoteLogs, remoteProcess, remoteProcessError })
    })
    route(webCtx,'/resources',['POST'],async(request,response,signal)=>{const body=await readJSON(request);if(body.id)manager.model(body.id);send(response,200,{resources:await manager.previewResourcesAsync(body.id,body.patch??{},{signal})})})
    route(webCtx, '/bindings', ['POST'], async (request, response, signal) => {
      const body = await readJSON(request)
      if (body.action === 'inspect') return send(response, 200, await manager.inspectBinding({id:body.id, path:body.path, signal}))
      if (body.action === 'history') return send(response, 200, await manager.inspectLaunchHistory({id:body.id, path:body.path, script:body.script, signal}))
      throw new ConfigError('不支持的模型绑定操作')
    })
    route(webCtx,'/configure',['POST'],async(request,response)=>{
      const body=await readJSON(request)
      send(response,200,manager.configure(body.id,body.patch,{expectedRevision:body.expectedRevision,localLaunch:body.localLaunch}))
    })
    route(webCtx,'/settings',['POST'],async(request,response)=>{
      const {expectedResidents,...patch}=await readJSON(request)
      if (patch.multiModel === false && !Array.isArray(expectedResidents) && manager.residentImpact().length > 1) {
        throw new RuntimeError('请先确认要保留和停止的模型。','RESIDENTS_CHANGED',409)
      }
      send(response,200,await manager.updateSettings(patch,{expectedResidents:patch.multiModel === false ? expectedResidents ?? manager.residentImpact() : undefined}))
    })
    route(webCtx, '/engine-setup', ['GET', 'POST'], async (request, response) => {
      if (request.method === 'GET') {
        const id = new URL(request.url, 'http://localhost').searchParams.get('id')
        if (id) return send(response, 200, { job: setupJob(engineSetup.get(id)) })
        return send(response, 200, { catalog: await engineSetup.catalog(), jobs: engineSetup.list().map(setupJob) })
      }
      const { action, ...input } = await readJSON(request)
      if (action === 'plan') return send(response, 200, { plan: await engineSetup.plan(input.plan ?? input) })
      if (action === 'start') {
        if (input.register !== undefined && typeof input.register !== 'boolean') throw new ConfigError('自动登记选项无效')
        const job = engineSetup.start({ planId: input.planId ?? input.id, register: input.register === true })
        return send(response, 200, { job: setupJob(job) })
      }
      if (action === 'cancel') return send(response, 200, { job: setupJob(await engineSetup.cancel(input.id)) })
      if (action === 'register-runtime') return send(response, 200, await registerSetupRuntime(input.id))
      throw new ConfigError('不支持的引擎安装操作')
    })
    route(webCtx, '/engine-management', ['POST'], async (request, response) => {
      const { action, ...input } = await readJSON(request)
      if (action === 'inspect') return send(response, 200, await engineRemoval.inspect(input))
      if (action === 'remove') return send(response, 200, await engineRemoval.remove(input))
      throw new ConfigError('不支持的引擎管理操作')
    })
    route(webCtx, '/recommendations', ['GET', 'POST'], async (request, response, signal) => {
      if (request.method === 'GET') return send(response, 200, recommendations.list())
      const body = await readJSON(request)
      if (body.action === 'upsert') return send(response, 200, recommendations.upsert(body.source))
      if (body.action === 'remove') return send(response, 200, recommendations.remove(body.id))
      if (body.action === 'check') return send(response, 200, await recommendations.check(body.id, body.modelId, signal))
      if (body.action === 'apply') return send(response, 200, recommendations.apply(body))
      throw new ConfigError('不支持的推荐配置操作')
    })
    // Only schema-checked references go here. Choosing/pinning is deliberately
    // independent from model commands, endpoint verification and rank startup.
    route(webCtx, '/launch/preferences', ['POST','GET'], async (request, response) => {
      if (request.method === 'GET') {
        const models = Object.fromEntries(store.value.models.filter(row => !row.deploymentId).map(row =>
          [row.id,launchPreference(manager,deployments,'model',row.id)]))
        return send(response,200,{revision:store.value.revision,models})
      }
      const body = await readJSON(request, 8192)
      const result = await editLaunchPreference(manager, deployments, body)
      events.notify('preferences')
      if (body.scope === 'deployment') events.notify('deployments')
      send(response, 200, result)
    })
    route(webCtx, '/launch', ['POST'], async (request, response, signal) => {
      const body = await readJSON(request)
      const expectedRevision = body?.expectedRevision
      if (expectedRevision !== undefined && ['start-auto','start-preset'].includes(body.action)) delete body.expectedRevision
      const checkRevision = () => {
        if (expectedRevision !== undefined && manager.config.revision !== expectedRevision) {
          throw new RuntimeError('模型配置已变化，请刷新后重新确认。','MODEL_CONFIG_CHANGED',409)
        }
      }
      if (['start-auto','start-preset'].includes(body?.action)) operations.assertAvailable({scope:'model',id:body.id,operation:body.action,payload:body})
      let result
      switch (body.action) {
        case 'preview-auto':
        case 'start-auto': {
          if (typeof body.id !== 'string' || !body.id || Object.keys(body).some(key => !['id', 'action'].includes(key))) {
            throw new ConfigError('自动托管只接受已登记的模型标识。')
          }
          if (body.action === 'preview-auto') result = await manager.autoLaunchPlan(body.id, { signal })
          else {
            await ready
            checkRevision()
            result = await manager.startAuto(body.id, { signal })
          }
          break
        }
        case 'start-preset': {
          if (typeof body.name !== 'string' || typeof body.updatedAt !== 'string' || !body.updatedAt ||
            (body.restart !== undefined && typeof body.restart !== 'boolean') ||
            Object.keys(body).some(key => !['id', 'action', 'name', 'updatedAt', 'restart'].includes(key))) {
            throw new ConfigError('请选择此模型已保存的启动预设。')
          }
          await ready
          checkRevision()
          result = await manager.startLaunchPreset(body.id, { name: body.name, updatedAt: body.updatedAt, restart: body.restart === true }, { signal })
          break
        }
        case 'save-connection-preset': {
          if (Object.keys(body).some(key => !['id', 'action', 'name', 'updatedAt'].includes(key))) throw new ConfigError('连接预设只能使用已登记的服务配置。')
          result = await manager.saveConnectionPreset(body.id, body.name, body.updatedAt)
          break
        }
        case 'preview': result = await manager.launchPreview(body.id, body.patch, { signal }); break
        case 'parse': result = await manager.parseLaunch(body.id, body.script, body.patch, { signal }); break
        case 'save-preset': result = await manager.saveLaunchPreset(body.id, { name: body.name, script: body.script, patch: body.patch, updatedAt: body.updatedAt }, { signal }); break
        case 'load-preset': result = await manager.loadLaunchPreset(body.id, body.name, body.updatedAt); break
        case 'delete-preset': result = await manager.deleteLaunchPreset(body.id, body.name, body.updatedAt); break
        default: throw new ConfigError('不支持的启动配置操作')
      }
      send(response, 200, result)
    })
    route(webCtx, '/assets', ['POST'], async (request, response) => {
      const { action, kind, id, assetIds, includeShared, configAction, confirmation } = await readJSON(request)
      const selection = { kind, id, assetIds }
      if (action === 'inspect') return send(response, 200, await assets.inspect({ ...selection, includeShared, configAction }))
      if (action !== 'delete') throw new ConfigError('不支持的本地文件操作')
      const result = await assets.delete({ ...selection, confirmation })
      manager.emit('change')
      send(response, 200, result)
    })
    route(webCtx, '/start', ['POST'], async (request, response) => {
      const { id, script, patch, expectedRevision } = await readJSON(request)
      operations.assertAvailable({scope:'model',id,operation:'start',payload:{patch}})
      await ready
      if (expectedRevision!==undefined && manager.config.revision!==expectedRevision) throw new RuntimeError('模型配置已变化，请刷新后重新确认。','MODEL_CONFIG_CHANGED',409)
      send(response, 200, await manager.start(id, { script, patch }, expectedRevision===undefined ? undefined : {expectedConfig:manager.config,allowStopIds:[]}))
    })
    for (const operation of ['stop','convert']) route(webCtx,'/'+operation,['POST'],async(request,response)=>{
      const {id}=await readJSON(request)
      operations.assertAvailable({scope:'model',id,operation})
      send(response,200,operation==='stop' ? await manager.stop(id,{expectedConversion:manager.conversions.get(id)}) : await manager.convert(id))
    })
    route(webCtx, '/scan', ['POST'], async (request, response, signal) => {
      const { roots, register } = await readJSON(request)
      if (register !== undefined && typeof register !== 'boolean') throw new ConfigError('模型登记选项无效')
      const scanRoots = roots === undefined ? [...new Set([...store.value.settings.modelRoots, ...storage.weightRoots()])] : roots
      send(response, 200, await manager.scan({ roots: scanRoots, register, signal }))
    })
    route(webCtx,'/library',['GET'],async(_request,response)=>send(response,200,await manager.libraryDetail()))
    route(webCtx, '/library/roots', ['GET'], async (_request, response, signal) => {
      const managed = storage.weightRoots().map(path => ({ source: 'localinfer', path }))
      const candidates = [...managed, ...await discoverLibraryRoots({ signal })]
      send(response, 200, { candidates: [...new Map(candidates.map(row => [row.path, row])).values()] })
    })
    route(webCtx, '/local-apps', ['GET', 'POST'], async (request, response, signal) => {
      if (request.method === 'GET') return send(response, 200, { apps: await manager.runtimes.discoverLocalApps({ signal }) })
      const body = await readJSON(request, 16 * 1024)
      if (body?.action !== 'import-runtime' || Object.keys(body).some(key => !['action', 'source', 'path'].includes(key))) {
        throw new ConfigError('不支持的本机应用操作。')
      }
      const result = await manager.runtimes.importLocalAppRuntime(body, { signal })
      if (result.importStatus === 'imported') manager.emit('catalog')
      send(response, 200, { ok: true, ...result })
    })
    route(webCtx,'/runtimes',['GET','POST'],async(request,response,signal)=>{
      if(request.method==='GET')return send(response,200,{runtimes:manager.runtimes.list()})
      const body=await readJSON(request);let result
      if (body.action === 'discover-path') {
        const candidates = await manager.runtimes.discoverOnPath({ signal })
        return send(response, 200, { ok: true, candidates })
      }
      if(body.action==='import'){const {action,...input}=body;result=await manager.runtimes.import(input)}
      else if(body.action==='update')result=await manager.runtimes.update(body.id,body.patch)
      else if(body.action==='probe')result=body.id?await manager.runtimes.probe(body.id):{runtime:await manager.runtimes.inspect(Object.fromEntries(Object.entries(body).filter(([key])=>key!=='action')))}
      else if(body.action==='remove')result=manager.runtimes.remove(body.id)
      else if(body.action==='get')result={runtime:manager.runtimes.get(body.id)}
      else throw new ConfigError('不支持的运行时操作')
      manager.emit('catalog');send(response,200,{ok:true,...result})
    })
    route(webCtx, '/test', ['POST'], async (request, response, signal) => {
      const body = await readJSON(request)
      if (body.mode !== undefined && !['chat', 'subagent'].includes(body.mode)) throw new ConfigError('无效的试运行模式')
      if (body.mode === 'subagent') return send(response, 200, await runNativeSubagentTest(ctx,manager,body,signal))
      const llm = providerReady ? hostService(ctx, 'llm', ['prepareCall']) : null
      return send(response, 200, await runNativeTest(llm,manager,body,signal))
    })
    route(webCtx,'/nodes',['POST'],async(request,response,signal)=>send(response,200,await nodeAction(await readJSON(request),signal)))
  })
  return {manager,cluster,gateway,deployments}
}
