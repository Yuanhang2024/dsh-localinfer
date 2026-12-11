import { readFileSync, readlinkSync, existsSync, statSync, mkdirSync, openSync, closeSync } from 'node:fs'
import { join, resolve, relative, isAbsolute } from 'node:path'
import { spawn, execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
const exec = promisify(execFile)

const ACTIONS = new Set(['download', 'pause', 'resume', 'start', 'stop', 'test'])
const ACTIVE = new Set(['downloading', 'verifying', 'syncing', 'starting', 'testing'])
const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}$/
const readJSON = path => { try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null } }
const error = (message, status = 409) => Object.assign(new Error(message), { status, code: 'CLUSTER_DEPLOYMENT' })
const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null
const statKey = path => { try { const s = statSync(path); return `${s.ino}:${s.size}:${s.mtimeMs}` } catch { return 'missing' } }
const ordered = value => Array.isArray(value) ? value.map(ordered) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])])) : value
export function deploymentFingerprint(model) {
  const data = Object.fromEntries(['id', 'repo', 'revision', 'port', 'contextWindow', 'downloadRoot', 'remoteRoot'].map(key => [key, model[key]]))
  data.files = (model.files ?? []).map(file => Object.fromEntries(['path', 'size', 'sha256', 'gitBlobId'].map(key => [key, file[key] ?? null])))
  return createHash('sha256').update(JSON.stringify(ordered(data))).digest('hex')
}
const safeFile = path => typeof path === 'string' && path && !isAbsolute(path) && !path.split(/[\\/]/).some(part => part === '..' || part === '.')
const briefAcceptance = value => value && typeof value === 'object' ? { status: value.status ?? 'unknown', checkedAt: timestamp(value.checkedAt), historical: true } : null

/** Resolve current checkpoint authority without promoting installed/benchmarked candidates. */
export class DeploymentManager {
  constructor({ root, manager, execImpl = exec } = {}) {
    this.root = resolve(root); this.manager = manager; this.exec = execImpl
    this.clusterRoot = join(this.root, 'cluster'); this.stateRoot = join(this.clusterRoot, 'deployment-state')
    this.planPath = join(this.clusterRoot, 'deployment-plan.json')
    this.downloadScript = join(this.clusterRoot, 'ipv6_weights.py')
    this.controlScript = join(this.clusterRoot, 'deployment_control.py')
    this.controlCache = new Map()
  }
  plan() {
    const value = readJSON(this.planPath)
    if (!value || value.version !== 1 || !Array.isArray(value.models) || value.models.some(row => !ID.test(row.id)) || new Set(value.models.map(row => row.id)).size !== value.models.length) throw error('双机部署清单尚未准备完成或模型身份无效', 503)
    return value
  }
  record(path) {
    if (typeof path !== 'string' || !isAbsolute(path)) return null
    const inside = relative(this.clusterRoot, resolve(path))
    if (inside.startsWith('..') || isAbsolute(inside)) return null
    return readJSON(path)
  }
  effectiveRow(plan, row) {
    const upgrade = plan.modelUpgradeTargets?.[row.id] ?? {}
    const target = this.record(upgrade.file) ?? {}
    const repo = upgrade.currentCheckpointRepo ?? target.newWeights?.bodyRepo
    const revision = upgrade.currentCheckpointRevision ?? target.newWeights?.bodyRevision
    let current = row, checkpointSource = this.planPath, superseded = false
    if (repo && revision && (row.repo !== repo || row.revision !== revision)) {
      const downloadPlan = this.record(upgrade.downloadPlan ?? target.newWeights?.downloadPlan)
      const replacement = downloadPlan?.models?.find(candidate => candidate.id === row.id && candidate.repo === repo && candidate.revision === revision)
      current = replacement ? { ...replacement } : { ...row, repo, revision, files: [], downloadRoot: null, remoteRoot: null }
      checkpointSource = replacement ? (upgrade.downloadPlan ?? target.newWeights.downloadPlan) : upgrade.file ?? this.planPath
      superseded = true
    }
    const files = current.files ?? []
    const format = current.format ?? (files.some(file => /\.gguf$/i.test(file.path)) ? 'gguf' : /EXL3/i.test(current.repo ?? '') ? 'EXL3' : 'safetensors')
    const quantization = current.quantization ?? (/EXL3.*?([\d.]+)-bpw/i.exec(current.repo ?? '')?.[1] ? `EXL3 EAQ ${/EXL3.*?([\d.]+)-bpw/i.exec(current.repo)[1]} bpw` : /EXL3/i.test(current.repo ?? '') ? 'EXL3' : null)
    return { row: { ...current, format, quantization }, upgrade, target, checkpointSource, superseded, original: row }
  }
  owned(state, id, script = this.downloadScript) {
    const identity = state?.controllerIdentity ?? state
    if (!Number.isInteger(identity?.pid) || identity.pid < 2) return false
    try {
      const before = readFileSync(`/proc/${identity.pid}/stat`, 'utf8').split(') ').at(-1).split(' ')
      if (['Z', 'X'].includes(before[0]) || String(before[19]) !== String(identity.startTicks ?? identity.processStartTicks)) return false
      const raw = readFileSync(`/proc/${identity.pid}/cmdline`)
      if (identity.commandHash && createHash('sha256').update(raw).digest('hex') !== identity.commandHash) return false
      if (identity.bootId && readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() !== identity.bootId) return false
      const argv = raw.toString().split('\0'), cwd = readlinkSync(`/proc/${identity.pid}/cwd`)
      const index = argv.findIndex(arg => arg && resolve(cwd, arg) === script)
      const after = readFileSync(`/proc/${identity.pid}/stat`, 'utf8').split(') ').at(-1).split(' ')
      return index > 0 && argv.slice(index + 1).includes(id) && before[19] === after[19] && !['Z', 'X'].includes(after[0])
    } catch { return false }
  }
  artifacts(row, progress, source) {
    const files = Array.isArray(row.files) ? row.files : [], missing = [], mismatched = []
    let localPresent = false
    try { localPresent = Boolean(row.downloadRoot && statSync(row.downloadRoot).isDirectory()) } catch {}
    for (const file of files) {
      if (!row.downloadRoot || !safeFile(file.path)) { missing.push(file.path); continue }
      try { const stat = statSync(join(row.downloadRoot, file.path)); if (!stat.isFile()) missing.push(file.path); else if (stat.size !== file.size) mismatched.push(file.path) } catch { missing.push(file.path) }
    }
    const bytes = files.reduce((sum, file) => sum + (Number(file.size) || 0), 0)
    const receiptMatches = files.length > 0 && progress.sha256Verified === true && progress.filesDone === files.length && (progress.filesTotal ?? files.length) === files.length && progress.bytesDone === bytes && (progress.bytesTotal ?? bytes) === bytes && (!progress.repo || progress.repo === row.repo) && (!progress.revision || progress.revision === row.revision)
    return { localPresent, complete: localPresent && files.length > 0 && !missing.length && !mismatched.length, fileCount: files.length, missingCount: missing.length, sizeMismatchCount: mismatched.length, missingExamples: missing.slice(0, 5), sizeMismatchExamples: mismatched.slice(0, 5), checkedAt: new Date().toISOString(), receiptMatches, verifiedAt: receiptMatches ? timestamp(progress.completedAt ?? progress.updatedAt) : null, verificationSource: receiptMatches ? source : null, verificationScope: 'historical-digest-receipt-and-current-local-file-sizes' }
  }
  controllerScriptFor(row) {
    const bridge = join(this.clusterRoot, 'mia_serving_control.py')
    return row.id === 'deepseek41-flash-1017' && /Mia-AiLab\/DeepSeek-V4\.1-Flash-1017-EXL3/.test(row.repo ?? '') && existsSync(bridge) ? bridge : this.controlScript
  }
  async controllerPlan(row, { force = false } = {}) {
    const script = this.controllerScriptFor(row)
    if (!existsSync(script)) return { ok: false, error: '部署控制器不存在', source: script }
    const signature = [this.planPath, script, join(this.clusterRoot, 'glm1104_runtime.py'), join(this.clusterRoot, 'images/glm1104-installed.json'), join(this.stateRoot, row.id + '.json'), join(this.stateRoot, row.id + '-production-binding.json')].map(statKey).join('|')
    const cached = this.controlCache.get(row.id)
    if (!force && cached?.signature === signature && Date.now() - cached.at < 30000) return cached.value
    let value
    try {
      // The controller documents --dry-run as no network, keys, writes, Docker,
      // SSH or inference. Never call its status command, which persists state.
      const result = await this.exec('/usr/bin/python3', ['-B', script, 'start', row.id, '--dry-run', '--plan', this.planPath, '--state-dir', this.stateRoot], { timeout: 6000, maxBuffer: 512 * 1024, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' } })
      const data = JSON.parse(result.stdout)
      if (data.dryRun !== true || data.modelId !== row.id || data.repo !== row.repo || data.revision !== row.revision) throw new Error('控制器仍绑定不同的模型仓库或修订')
      value = { ok: true, data, source: script, checkedAt: new Date().toISOString() }
    } catch (failure) {
      let reported; try { reported = JSON.parse(failure.stdout ?? '{}').error } catch {}
      value = { ok: false, error: reported?.message ?? failure.message, errorCode: reported?.code ?? null, source: script, checkedAt: new Date().toISOString() }
    }
    this.controlCache.set(row.id, { signature, at: Date.now(), value })
    return value
  }
  live(row, runtime) {
    const nodeId = 'deployment-' + row.id, node = this.manager?.cluster?.list?.().find(node => node.id === nodeId)
    const remoteModelId = row.remoteModelId ?? (runtime.registration?.repo === row.repo && runtime.registration?.revision === row.revision ? runtime.registration.remoteModelId : null) ?? row.id
    const checkedAt = timestamp(node?.health?.checkedAt), fresh = checkedAt && Date.now() - Date.parse(checkedAt) < 60000
    const healthy = fresh && node?.health?.status === 'healthy' && node.models?.some(model => model.id === remoteModelId)
    return { status: healthy ? 'running' : fresh && node.health.status === 'offline' ? 'offline' : node?.enabled === false ? 'disabled' : 'unknown', checkedAt: fresh ? checkedAt : null, endpointHealthy: Boolean(healthy), source: node ? 'cluster-endpoint-model-discovery' : 'no-registered-endpoint', nodeId, remoteModelId }
  }
  async model(input, plan = this.plan(), { force = false } = {}) {
    const effective = this.effectiveRow(plan, input), { row, upgrade, target } = effective
    const progressPath = join(this.stateRoot, row.id + '.json'), runtimePath = join(this.stateRoot, row.id + '-runtime.json')
    const progress = readJSON(progressPath) ?? {}, previous = readJSON(runtimePath) ?? {}
    const rawSourceArtifacts = this.artifacts(row, progress, progressPath), control = await this.controllerPlan(row, { force })
    const dry = control.data ?? {}, digest = dry.ranks?.flatMap(rank => rank.argv ?? []).find(arg => /^sha256:[a-f0-9]{64}$/.test(arg))
    const servingArtifacts = dry.productionBindingReady === true && dry.servingArtifacts?.complete === true ? { ...dry.servingArtifacts, receiptMatches: rawSourceArtifacts.receiptMatches, verifiedAt: dry.servingArtifacts.checkedAt, verificationSource: control.source } : null
    const artifacts = servingArtifacts ?? rawSourceArtifacts
    const installSource = upgrade.runtimeInstallRecord ?? target.engine?.availableRecord ?? previous.runtimeInstallation?.availableRecord ?? previous.runtimeInstallation?.record
    const installation = this.record(installSource), imagesPath = join(this.clusterRoot, 'images/validation-summary.json'), images = readJSON(imagesPath)
    const legacyImage = images?.images?.find(image => image.Id === digest)
    const image = installation?.image ?? (legacyImage ? { id: legacyImage.Id, tag: legacyImage.tag } : null)
    const installed = Boolean(installation ? installation.installedOnBoth === true || installation.verification?.bothNodesImageVerified === true : legacyImage && images.completed)
    const expectedImage = upgrade.imageId ?? image?.id
    const productionSelection = readJSON(join(this.stateRoot, row.id + '-production-binding.json'))
    const bridgeSelected = productionSelection?.selected === true && productionSelection?.controller === 'mia_serving_control.py' && productionSelection.repo === row.repo && productionSelection.revision === row.revision
    const controllerBlocked = !bridgeSelected && dry.productionBindingReady !== true && (dry.blockers?.includes('MIA_PREPARATION_REQUIRED') || /preparation-required/.test(row.lifecycleBackend ?? '') || installation?.selectionEnabled === false || control.errorCode === 'PRODUCTION_BINDING_REQUIRED')
    const matches = control.ok && (!expectedImage || digest === expectedImage)
    const bindingStatus = controllerBlocked ? 'pending' : !control.ok ? (effective.superseded ? 'mismatch' : 'unavailable') : !matches ? 'mismatch' : 'bound'
    const runtime = { selected: bindingStatus === 'bound', installed, version: installation?.engineVersion ?? upgrade.engineVersion ?? target.engine?.versionVerified ?? target.installedRuntime?.tensorfoldVersion ?? legacyImage?.kernel_set?.engine_version ?? legacyImage?.kernel_set?.tensorfold_version ?? null, imageTag: image?.tag ?? upgrade.imageTag ?? null, imageId: image?.id ?? upgrade.imageId ?? digest ?? null, bindingStatus, source: installation ? installSource : legacyImage ? imagesPath : control.source, installedAt: timestamp(installation?.installedAt ?? images?.time), wholeModelInferencePassed: installation?.verification?.wholeModelInferencePassed === true, qualification: installed ? 'recorded-installation' : 'unverified', controllerCheckedAt: control.checkedAt, controllerSource: control.source }
    const benchmarkSource = upgrade.benchmarkResult ?? installation?.nativeBenchmarkRecord ?? previous.nativeBenchmark?.validation
    const benchmarkRecord = this.record(benchmarkSource)
    const benchmarkPassed = benchmarkRecord?.qualityGatePassed === true || installation?.nativeBenchmarkPassed === true && Boolean(benchmarkRecord) || benchmarkRecord?.all18MatchedRequestTokenIDsEqual === true
    const benchmark = { status: benchmarkPassed ? 'passed' : 'not_run', checkedAt: timestamp(benchmarkRecord?.checkedAt ?? previous.nativeBenchmarkBasicAcceptance?.checkedAt), source: benchmarkRecord ? benchmarkSource : null, contextWindow: benchmarkRecord?.context ?? previous.nativeBenchmarkBasicAcceptance?.context ?? null, parallel: benchmarkRecord?.parallelLimit ?? previous.nativeBenchmarkBasicAcceptance?.parallel ?? null, physicalRanks: upgrade.rankPhysicalHosts ?? installation?.currentPhysicalRankHosts ?? [] }
    const live = this.live(row, previous), active = this.owned(progress, row.id), controllerAlive = this.owned(previous, row.id, this.controllerScriptFor(row))
    const fingerprint = deploymentFingerprint(row), stateMatches = previous.planFingerprint === fingerprint
    const resourceImages = Object.values(previous.resources?.containers ?? {}).map(container => container.imageId).filter(Boolean)
    const resourceMatches = stateMatches && (!runtime.imageId || resourceImages.length > 0 && resourceImages.every(image => image === runtime.imageId))
    const acceptedAt = timestamp(previous.acceptance?.checkedAt), runStartedAt = timestamp(previous.startedAt)
    if (live.endpointHealthy && resourceMatches && previous.acceptance?.status === 'passed' && acceptedAt && runStartedAt && Date.parse(acceptedAt) >= Date.parse(runStartedAt)) {
      runtime.wholeModelInferencePassed = true
      runtime.currentAcceptance = { status: 'passed', checkedAt: acceptedAt, source: runtimePath }
    }
    const history = []
    const addHistory = (kind, source, data) => { if (data) history.push({ kind, source, ...data, historical: true }) }
    addHistory('runtime-state', runtimePath, Object.keys(previous).length ? { status: previous.status, stage: previous.stage, updatedAt: timestamp(previous.updatedAt), acceptance: briefAcceptance(previous.acceptance), imageIds: [...new Set(resourceImages)] } : null)
    for (const item of [...previous.history ?? [], ...previous.acceptanceHistory ?? []]) addHistory('previous-runtime', runtimePath, { updatedAt: timestamp(item.archivedAt ?? item.updatedAt), acceptance: briefAcceptance(item.acceptance ?? item.state?.acceptance), status: item.status ?? item.state?.status ?? null })
    for (const retired of plan.retiredModels ?? []) if (retired.id === row.id) addHistory('retired-checkpoint', retired.originalPlanSnapshot ?? this.planPath, { repo: retired.repo, revision: retired.revision, weightsDeletedAt: timestamp(retired.weightsDeletedAt), deletionReceipt: retired.deletionReceipt ?? null })
    if (effective.superseded) addHistory('superseded-plan-row', this.planPath, { repo: input.repo, revision: input.revision, engine: input.engine })
    const actionBlockers = [], actions = [], block = (action, code, message) => actionBlockers.push({ action, code, message })
    const declaredCurrent = !effective.superseded && !plan.retiredModels?.some(retired => retired.id === row.id && retired.repo === row.repo && retired.revision === row.revision)
    if (active) actions.push('pause')
    else if (!artifacts.receiptMatches) {
      if (declaredCurrent && existsSync(this.downloadScript) && row.files?.length) actions.push('download', 'resume')
      else for (const action of ['download', 'resume']) block(action, 'DOWNLOAD_BINDING_UNAVAILABLE', '当前精确清单尚未接入固定下载器')
    }
    const cleanupRequired = dry.cleanupRequired === true || previous.controllerScript === this.controllerScriptFor(row) && previous.cleanupComplete !== true && previous.status !== 'stopped' && !controllerAlive && Boolean(previous.runRoot || Object.keys(previous.resources ?? {}).length)
    const lifecycleFailure = cleanupRequired ? ['CLEANUP_REQUIRED', '上次所属进程已失效；请先清理精确所属资源，不能覆盖历史身份'] : !declaredCurrent ? ['PLAN_BINDING_MISMATCH', '控制器清单尚未绑定当前模型；禁止使用被替代的路径'] : bindingStatus !== 'bound' ? [controllerBlocked ? 'PRODUCTION_BINDING_PENDING' : 'CONTROLLER_BINDING_UNAVAILABLE', controllerBlocked ? '原生基准或引擎安装已记录；生产 worker-leader 生命周期绑定尚未完成' : control.error ?? '控制器未选择当前精确引擎镜像'] : !artifacts.complete ? ['LOCAL_ARTIFACTS_MISSING', '当前权重路径缺失或文件大小不符；请先核对存储挂载'] : !artifacts.receiptMatches || dry.downloadComplete === false ? ['WEIGHTS_UNVERIFIED', '当前精确权重没有匹配的完整校验记录'] : null
    if (!lifecycleFailure && !active && !controllerAlive && !live.endpointHealthy) actions.push('start')
    else if (lifecycleFailure) block('start', ...lifecycleFailure)
    const hasResources = Object.keys(previous.resources ?? {}).length > 0
    if (cleanupRequired || controllerAlive || live.endpointHealthy && hasResources && stateMatches) actions.push('stop')
    if (!lifecycleFailure && live.endpointHealthy && resourceMatches) actions.push('test')
    else block('test', ...(lifecycleFailure ?? ['NO_CURRENT_OWNED_RUNTIME', '当前端点或资源身份未通过实时核验']))
    let status = live.endpointHealthy ? 'running' : controllerAlive ? previous.status ?? 'starting' : active ? progress.status : !artifacts.complete && artifacts.receiptMatches ? 'unavailable' : bindingStatus === 'pending' || bindingStatus === 'mismatch' ? 'blocked' : artifacts.complete && artifacts.receiptMatches ? 'downloaded' : progress.status ?? 'planned'
    let stage = live.endpointHealthy ? 'serving' : bindingStatus === 'pending' ? 'production_binding_pending' : bindingStatus === 'mismatch' ? 'plan_binding_mismatch' : !artifacts.complete && artifacts.receiptMatches ? 'local_artifacts_missing' : artifacts.receiptMatches ? 'verified' : progress.stage ?? 'planned'
    if (ACTIVE.has(progress.status) && !active && !controllerAlive && !live.endpointHealthy) { status = 'paused'; stage = 'interrupted' }
    if (cleanupRequired) { status = 'orphaned'; stage = 'cleanup_required' }
    const { files, ...publicRow } = row
    const backendId = row.backendId ?? (/TensorFold/i.test(row.engine ?? '') || installation ? 'tensorfold' : row.engineType ?? null)
    const authority = { kind: bindingStatus === 'bound' ? 'production-bound' : benchmarkPassed ? 'benchmark-candidate' : installed && upgrade.file ? 'installed-candidate' : 'legacy', source: upgrade.file ?? effective.checkpointSource, updatedAt: timestamp(target.updatedAt ?? plan.updatedAt), checkpointSource: effective.checkpointSource, controllerSource: control.source }
    return { ...publicRow, placement: row.placement ?? (benchmark.physicalRanks.length ? benchmark.physicalRanks.map((host, rank) => `${host}（rank ${rank}${rank === 0 ? ' / API' : ''}）`).join(' + ') : null), backendId, engine: backendId === 'tensorfold' && runtime.version ? `TensorFold ${runtime.version} / TP${upgrade.TP ?? target.recipe?.TP ?? 2}` : row.engine, bytesDone: artifacts.receiptMatches ? progress.bytesDone : 0, bytesTotal: row.bytesTotal ?? row.files?.reduce((n, file) => n + file.size, 0) ?? null, filesDone: artifacts.receiptMatches ? progress.filesDone : 0, filesTotal: row.files?.length ?? 0, startedAt: timestamp(progress.startedAt), completedAt: timestamp(progress.completedAt), updatedAt: timestamp(previous.updatedAt ?? progress.updatedAt ?? plan.updatedAt), sha256Verified: artifacts.receiptMatches && artifacts.complete, status, stage, error: lifecycleFailure ? { code: lifecycleFailure[0], message: lifecycleFailure[1] } : null, actions, actionBlockers, authority, runtime, artifacts, rawSourceArtifacts, servingArtifacts, live, benchmark, history, acceptance: null, engineReady: runtime.selected && runtime.installed, endpoint: live.endpointHealthy ? this.manager?.cluster?.list?.().find(node => node.id === live.nodeId)?.baseURL ?? previous.endpoint : null, plannedEndpoint: previous.endpoint ?? (row.port ? `http://127.0.0.1:${row.port}/v1` : null), repoUrl: 'https://huggingface.co/' + row.repo }
  }
  async snapshot() {
    const plan = this.plan(), hardware = await this.manager?.hardwareInfo?.(), topology = structuredClone(plan.topology ?? {}), cluster = this.manager?.cluster
    if (cluster && Date.now() - (this.probeAt ?? 0) > 30000) {
      this.probeAt = Date.now()
      const known = new Set(cluster.list().map(node => node.id))
      const ids = [...(topology.nodes ?? []).map(node => node.id), ...plan.models.map(row => 'deployment-' + row.id)].filter(id => known.has(id))
      this.probePromise = Promise.all([...new Set(ids)].map(id => cluster.probe(id).catch(() => null)))
    }
    if (this.probePromise) await this.probePromise
    const nodes = cluster?.list() ?? []
    for (const node of topology.nodes ?? []) {
      const current = nodes.find(item => item.id === node.id)
      if (current) { node.health = current.health; if (current.hardware) Object.assign(node, { hostname: current.hardware.hostname, memoryKind: current.hardware.memoryKind, memoryTotalBytes: current.hardware.memoryTotalBytes, memoryAvailableBytes: current.hardware.memoryAvailableBytes, storageTotalBytes: current.hardware.storageTotalBytes, storageAvailableBytes: current.hardware.storageAvailableBytes, observedAt: current.hardware.observedAt }) }
    }
    if (hardware && topology.nodes) { const local = topology.nodes.find(node => node.id === 'local'); if (local) Object.assign(local, { memoryTotalBytes: hardware.memoryTotalBytes, memoryAvailableBytes: hardware.memoryAvailableBytes, observedAt: new Date().toISOString() }) }
    for (const link of topology.links ?? []) if (link.measuredGbps !== undefined) { link.historicalMeasurement = { measuredGbps: link.measuredGbps, observedAt: timestamp(link.observedAt ?? plan.topology?.nodes?.[0]?.observedAt), source: this.planPath }; delete link.measuredGbps; link.status = 'historical' }
    const models = await Promise.all(plan.models.map(row => this.model(row, plan)))
    return { schemaVersion: 2, effectivePlan: { id: 'deployment-plan', source: this.planPath, updatedAt: timestamp(plan.updatedAt), observedAt: new Date().toISOString() }, policy: plan.policy, topology, models, updatedAt: new Date().toISOString() }
  }
  launch(script, args, id) {
    mkdirSync(this.stateRoot, { recursive: true, mode: 0o700 })
    const log = openSync(join(this.stateRoot, id + '-task.log'), 'a', 0o600)
    let child
    try { child = spawn('/usr/bin/python3', [script, ...args], { cwd: this.clusterRoot, detached: true, stdio: ['ignore', log, log], env: { ...process.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', NINFER_IPV6_ONLY: '1' } }); child.unref() } finally { closeSync(log) }
    return new Promise((done, fail) => { child.once('spawn', () => done({ ok: true, id, pid: child.pid, status: 'accepted' })); child.once('error', fail) })
  }
  async action(body) {
    if (!body || Object.keys(body).some(key => !['id', 'action'].includes(key)) || typeof body.id !== 'string' || !ACTIONS.has(body.action)) throw error('无效部署操作', 400)
    const plan = this.plan(), row = plan.models.find(model => model.id === body.id)
    if (!row) throw error('未知部署模型', 404)
    const current = await this.model(row, plan, { force: true })
    if (!current.actions.includes(body.action)) throw error('此阶段暂不可执行该操作：' + (current.actionBlockers.find(item => item.action === body.action)?.message ?? '当前状态不允许'))
    if (body.action === 'pause') {
      const state = readJSON(join(this.stateRoot, row.id + '.json'))
      if (!this.owned(state, row.id)) throw error('下载任务已经结束')
      process.kill(state.pid, 'SIGTERM')
      return { ok: true, id: row.id, status: 'pausing' }
    }
    if (body.action === 'download' || body.action === 'resume') return this.launch(this.downloadScript, [row.id, '--workers', '8'], row.id)
    const script = this.controllerScriptFor(row), bridge = script !== this.controlScript
    return this.launch(script, [body.action, row.id, '--plan', this.planPath, '--state-dir', this.stateRoot, ...(body.action === 'start' ? bridge ? ['--register'] : ['--provision-if-needed', '--register'] : [])], row.id)
  }
}
