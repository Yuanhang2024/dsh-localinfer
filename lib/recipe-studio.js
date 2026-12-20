import { randomUUID } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { createWeightRegistry } from './weight-registry.js'
import { createDeploymentPlanner } from './deployment-planner.js'
import { createMarketProvider } from './market-provider.js'
import { attachRecipeLock, exportRecipe, migrateRecipe } from './recipe-lock.js'
import { createRecipeIndex } from './recipe-index.js'
import { createPreviewTasks } from './preview-tasks.js'
import { createCuratedProvider } from './curated-provider.js'
import { curatedSummary, curatedView } from './curated-view.js'

const issue = (message, code = 'RECIPE_REQUEST', status = 400) => Object.assign(new Error(message), {code, status})
const invalid = () => issue('请核对所选权重、配方和预设。')
const stale = () => issue('配方、资产或配置已变化，请刷新后重新预览。', 'RECIPE_STALE', 409)
const unavailable = () => issue('请先启用 LocalInfer 的配方组件。', 'RECIPES_UNAVAILABLE', 409)
const object = value => value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype
const keys = (value, allowed) => {
  if (!object(value) || Object.keys(value).some(key => !allowed.includes(key))) throw invalid()
}
const text = value => typeof value === 'string' && value.length > 0 && value.length < 512
const lookup = (rows, id, field = 'id') => {
  if (!text(id)) throw invalid()
  const row = rows.find(row => row[field] === id)
  if (!row) throw stale()
  return row
}

// Advisory, never a reservation. The normal guarded queue still checks the
// revision, executable, files, devices, ports and non-eviction at launch.
function full(manager) {
  const settings = manager.config.settings
  const limit = settings.multiModel === true ? settings.maxLoadedModels : 1
  return limit > 0 && [...manager.runtime.values()].filter(row => row.child).length >= limit
}
async function assess(manager, candidate, warnings, signal, fresh=false) {
  let estimate
  if (candidate) {
    try { estimate = await manager.estimateLocalCandidate(candidate, {signal,fresh}) }
    catch { signal.throwIfAborted() }
  }
  if (!estimate?.models?.[0]) {
    warnings.push('暂时无法估算资源，请创建后在模型详情中核对。 / Resource estimate unavailable. Review the saved instance before starting.')
    return {blocked:true}
  }
  const {capacity, hardware, models:[model]} = estimate
  const {deviceBudget:budget, totals} = model
  const unified = hardware.unifiedMemory, cards = candidate.deviceBinding?.uuids?.length ?? 0
  const systemBytes = unified ? totals.physicalBytes : totals.hostBytes
  const device = unified === false && (cards === 1 ? budget?.devices?.[0]?.availableBytes :
    !cards && hardware.device.count === 1 ? hardware.device.freeBytes : null)
  const resources = {systemBytes,availableBytes:capacity.systemAvailableBytes,deviceBytes:unified ? null : totals.deviceBytes,
    deviceAvailableBytes:Number.isFinite(device) ? device : null, unified, cards, complete:capacity.projectionComplete === true}
  const over = capacity.overCapacityBytes > 0 || capacity.deviceOverCapacityBytes > 0 ||
    Number.isFinite(device) && device < totals.deviceBytes || budget?.devices.some(row =>
      Number.isFinite(row.availableBytes) && (row.requiredBytes ?? row.weightsBytes) > row.availableBytes)
  const blocked = over || budget?.distribution === 'unavailable'
  if (blocked) warnings.push('所选设备不可用或预计内存不足，只能创建。 / Device unavailable or estimated demand exceeds available memory. Save only.')
  else if (!resources.complete) warnings.push('估算仅为已知下限，不能保证能加载。 / The estimate is a lower bound, not a guarantee that the model will fit.')
  return {resources, blocked}
}

// Only the authenticated owner can change trusts, confirm a plan or start a
// job. An optional agent sees a bounded projection and no tokens/plan handles.
export function createRecipeStudio({ manager, directory, downloads, inventory = downloads, bindings = () => [], notify = () => {}, enqueue,
  now = Date.now, registry = createWeightRegistry({directory}), planner = createDeploymentPlanner({manager}),
  provider = createMarketProvider({directory}), templates = () => [], curated = createCuratedProvider({directory}) }) {
  const plans = new Map()
  const tasks = createPreviewTasks({discard:plan => plans.delete(plan.planId)})
  const read = createRecipeIndex({registry,provider})
  let generation = randomUUID(), lifetime = new AbortController(), enabled = false, closed = false, writing = false
  function reset(next) {
    lifetime.abort()
    lifetime = new AbortController()
    generation = randomUUID()
    plans.clear()
    enabled = !closed && next === true
    return tasks.clear()
  }
  const invalidPaths = new Map()
  const input = (active = bindings()) => ({models:manager.config.models, library:manager.library, bindings:active,
    downloads:[...inventory().jobs.values()].filter(row => row.status === 'completed').map(row => invalidPaths.has(row.id)
      ? {...row, importPaths:row.importPaths.filter(path => !invalidPaths.get(row.id).has(path))} : row)})
  const views = active => {
    const result = read({input:input(active),enabled,generation,revision:manager.config.revision,downloadWarning:Boolean(inventory().warning)})
    // A new completed download or an outside catalog writer can change the
    // token without changing the manager revision. Do not leave their old
    // checks occupying the only read slot, even if another tab paused them.
    // Projection callers can supply their own earlier snapshot of bindings.
    // Only a current, authoritative read may revoke another tab's preview.
    if (active === undefined) tasks.invalidate(result.summary.token)
    return result
  }
  const snapshot = active => views(active).snapshot
  function check(token, signal, field='snapshot') {
    signal?.throwIfAborted()
    if (closed || manager.closed) throw stale()
    const state = views()[field]
    if (!text(token) || state.token !== token) throw stale()
    return state
  }
  function retire() {
    for (const [id, row] of plans) if (row.expiresAt <= now()) plans.delete(id)
    while (plans.size >= 32) plans.delete(plans.keys().next().value)
  }
  function consume(body, state, type) {
    const entry = plans.get(body.planId)
    if (!entry || entry.type !== type || entry.token !== state.token || entry.expiresAt <= now()) throw stale()
    plans.delete(body.planId)
    return entry
  }
  function origin(weight, body) {
    const {modelId, entryId, downloadId, runtimeId} = body
    if ([modelId,entryId,downloadId].filter(id => id !== undefined).length !== 1) throw invalid()
    if (modelId !== undefined) {
      if (runtimeId !== undefined || !weight.modelIds.includes(modelId)) throw invalid()
      const model = lookup(manager.config.models, modelId)
      if (model.nodeId && model.nodeId !== 'local' || model.deploymentId || model.remoteBinding || model.connectMode === 'endpoint' ||
          model.rpcNodeIds?.length || model.options?.rpc) throw invalid()
      return {modelId}
    }
    if (!text(runtimeId)) throw invalid()
    const key = entryId !== undefined ? 'entryId' : 'downloadId'
    const selected = lookup(weight.locations, body[key], key)
    if (selected.nodeId !== 'local' || !selected.path || selected.complete === false) throw invalid()
    if (entryId !== undefined) return {entry:lookup(manager.library.entries, entryId), runtimeId}
    const jobs = inventory(), job = jobs.jobs.get(downloadId)
    if (!job || job.status !== 'completed' || !Array.isArray(job.importPaths) || !job.importPaths.includes(selected.path) ||
        !isAbsolute(selected.path) || !job.files.some(row => join(job.path, ...row.path.split('/')) === selected.path)) throw stale()
    if (!jobs.hasImport(job,selected.path)) {
      if (!invalidPaths.has(downloadId)) invalidPaths.set(downloadId,new Set())
      invalidPaths.get(downloadId).add(selected.path)
      notify()
      throw stale()
    }
    return {downloadEntry:{path:selected.path}, runtimeId}
  }
  async function preview(body, state, signal, verifier) {
    const weight = lookup(state.weights, body.weightId)
    if (!weight.recipeKeys.includes(body.recipeKey) || weight.complete === false) throw invalid()
    const {key, sourceId, ...recipe} = lookup(state.recipes, body.recipeKey, 'key')
    const preset = lookup(recipe.presets, body.presetId), source = origin(weight, body)
    const model = source.modelId && lookup(manager.config.models, source.modelId)
    const {previous, overrides, migration} = migrateRecipe(model, sourceId, recipe, preset)
    let candidate
    const result = await planner.preview({...source, weight, recipe:{...recipe,sourceId}, presetId:preset.id, overrides, signal, verifier,
      onCandidate:model => { candidate = model }})
    const warnings = [...(result.warnings ?? [])]
    const {resources,blocked} = await assess(manager, candidate, warnings, signal)
    check(state.token, signal)
    const {name, port, options, backendId, runtimeId, draft} = result
    if (!draft || backendId !== recipe.backendId) throw invalid()
    const planId = randomUUID(), expiresAt = now() + 5 * 60_000
    const busy = full(manager)
    if (busy) warnings.push('驻留名额已满，不会自动停止现有模型。 / All resident slots are occupied. No existing instance will be stopped.')
    const canStart = Boolean(enqueue && result.enabled === true && !busy && !blocked)
    retire()
    plans.set(planId, {type:'model', token:state.token, expiresAt, draft, canStart,
      selection:{sourceId, recipe, presetId:preset.id, previous}})
    return {plan:{planId, expiresAt, name, port, options, backendId, runtimeId, modelId:source.modelId,
      recipeId:recipe.id, presetId:preset.id, canStart, enabled:result.enabled, warnings, resources,
      ...(migration ? {migration} : {})}}
  }
  async function apply(body, state, signal) {
    keys(body, ['action','planId','start'])
    if (typeof body.start !== 'boolean') throw invalid()
    const row = consume(body, state, 'model')
    if (body.start && !row.canStart) throw invalid()
    // This guard also runs inside the manager after the last asynchronous
    // probe, immediately before the synchronous config write.
    let committed
    const onRegister = model => {
      check(state.token, signal)
      if (row.expiresAt <= now()) throw stale()
      attachRecipeLock(model, row.selection)
      committed = model
    }
    const {id, revision} = await planner.apply(row.draft, {signal, onRegister})
    if (!committed || id !== committed.id) throw stale()
    notify()
    const result = {ok:true, id, revision}
    if (body.start) {
      try {
        // A preview is not a reservation. Sample again now, after the file,
        // runtime and port checks; a deficit never undoes a successful save.
        if (full(manager) || (await assess(manager, committed, [], signal, true)).blocked) throw stale()
        if (closed || !enabled || manager.closed || signal.aborted || full(manager) || manager.config.revision !== revision ||
            manager.config.models.find(item => item.id === id) !== committed) throw stale()
        result.job = enqueue({scope:'model', id, operation:'start', expectedRevision:revision, requestId:randomUUID()})
      } catch {
        // A failed queue admission must not look like a failed save. Never
        // stop another model, retry an admission, or overwrite the old profile.
        result.warning = '已创建独立实例，未加入启动队列。请在模型详情中检查运行条件后再启动。'
      }
    }
    return result
  }
  async function previewDownload(body, state, signal) {
    keys(body, ['action','recipeKey'])
    const {match} = lookup(state.recipes, body.recipeKey, 'key')
    if (!match?.repo || !match.revision || !match.filename) throw invalid()
    const url = `https://huggingface.co/${match.repo}/resolve/${match.revision}/${encodeURIComponent(match.filename)}`
    const plan = await downloads().preview({url, network:'dual', expectedRevision:match.revision, expectedSha256:match.sha256, signal})
    check(state.token, signal)
    if (plan.repo !== match.repo || plan.revision !== match.revision || !plan.files.some(row => row.path === match.filename) ||
        !Number.isSafeInteger(plan.expiresAt)) throw stale()
    retire()
    // Do not let the older general download endpoint accept a market token.
    const id = randomUUID()
    plans.set(id, {type:'download', token:state.token, expiresAt:plan.expiresAt, nativeId:plan.id})
    return {plan:{...plan,id}}
  }
  function share(body) {
    keys(body, ['action','modelId','presetName'])
    if (body.presetName !== undefined && !text(body.presetName)) throw invalid()
    return {catalog:exportRecipe(lookup(manager.config.models, body.modelId), body.presetName)}
  }
  // Independent data-only directory. Not part of the interactive v2 weight
  // index or plan token: checking for updates must not discard a preview.
  const directoryView = data => curatedView(data, templates(bindings()))
  async function action(request, externalSignal) {
    if (!object(request)) throw invalid()
    const {token,...body} = request
    const signal = externalSignal ? AbortSignal.any([externalSignal,lifetime.signal]) : lifetime.signal
    if (body.action === 'detail') {
      keys(body,['action'])
      return {studio:check(token,signal,'detail')}
    }
    if (body.action === 'preview-task') {
      signal.throwIfAborted()
      keys(body,['action','taskId','command'])
      if (!text(token) || !text(body.taskId) || !['status','pause','resume','cancel'].includes(body.command)) throw invalid()
      if (body.command === 'resume') check(token,signal)
      // Do not open a deployment plan or rebuild the market on a 1 s poll.
      // Authorization is still checked for every HTTP request. Check the
      // generation at issuance, pickup and the final synchronous save.
      const result = tasks.control(token,body.taskId,body.command)
      if (result.plan) {
        check(token,signal)
        if (!plans.has(result.plan.planId) || result.plan.expiresAt <= now()) throw stale()
      }
      return result
    }
    const state = check(token, signal)
    const relation = ['associate','separate'].includes(body.action)
    if (!relation && !enabled) throw unavailable()
    if (body.action === 'curated' || body.action === 'curated-refresh') {
      keys(body,['action'])
      if (body.action === 'curated') return {curated:directoryView(curated.read())}
      const result = await curated.refresh({signal, beforeCommit:() => check(token,signal)})
      check(token,signal)
      return {curated:directoryView(result)}
    }
    if (body.action === 'export') return share(body)
    if (body.action === 'preview' || body.action === 'preview-start') {
      keys(body, ['action','weightId','recipeKey','presetId','modelId','entryId','downloadId','runtimeId'])
      if (body.action === 'preview') return preview(body, state, signal)
      const library = manager.library, epoch = generation
      return tasks.start(token, () => enabled && !closed && !manager.closed && epoch === generation &&
        manager.config.revision === state.revision && manager.library === library,
      (verifier,jobSignal) => preview(body, state, jobSignal, verifier))
    }
    if (body.action === 'download') return previewDownload(body, state, signal)
    if (writing) throw issue('配方操作正在进行，请稍后重试。','RECIPE_BUSY',409)
    writing = true
    try {
      if (relation) {
        keys(body, body.action === 'associate' ? ['action','weightId','targetModelId'] : ['action','weightId'])
        registry.relate(body, input())
      } else if (['import','subscribe','refresh','remove'].includes(body.action)) {
        if (body.action === 'import' && !text(body.label)) throw invalid()
        await provider.change(body, {signal})
      } else if (body.action === 'apply') return await apply(body, state, signal)
      else if (body.action === 'download-start') {
        keys(body, ['action','planId'])
        const {nativeId} = consume(body, state, 'download')
        const job = await downloads().start(nativeId)
        notify()
        return {ok:true,job}
      } else throw invalid()
      plans.clear()
      void tasks.clear()
      notify()
      return {ok:true}
    } finally { writing = false }
  }
  function review(body = {}) {
    if (!enabled || closed || manager.closed) throw unavailable()
    if (body?.action === 'curated') {
      keys(body,['action'])
      return curatedSummary(directoryView(curated.read()))
    }
    if (body?.action === 'export') return share(body)
    keys(body, ['action','modelId'])
    if (body.action !== undefined && body.action !== 'list') throw invalid()
    const state = snapshot()
    let rows = state.recipes
    if (body.modelId !== undefined) {
      const model = lookup(manager.config.models, body.modelId)
      const weight = state.weights.find(item => item.modelIds.includes(model.id))
      rows = rows.filter(row => weight?.recipeKeys.includes(row.key) && model.engineType === row.backendId)
    }
    return {total:rows.length, recipes:rows.slice(0, 32).map(({id,sourceId,version,backendId,format,presets}) => ({
      id, sourceId, version, backendId, format, presets:presets.map(row => row.id),
    }))}
  }
  return {snapshot, views, summary:active => views(active).summary, detail:active => views(active).detail,
    action, review, enable:reset, close() { closed = true; return reset(false) }}
}
