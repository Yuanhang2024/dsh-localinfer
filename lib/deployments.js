import { readFileSync, readlinkSync, realpathSync, existsSync, statSync, mkdirSync, openSync, closeSync, constants } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join, resolve, isAbsolute } from 'node:path'
import { spawn, execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { DeploymentLaunchEditor, controllerBlocked, managedRankSpec, rankCommands } from './deployment-launch.js'
import { deploymentAutoMode } from './deployment-auto.js'
import { DeploymentCatalog } from './deployment-catalog.js'
import { DeploymentExit } from './deployment-exit.js'
import { deploymentEndpoint, deploymentRecipeDefaults } from './deployment-model-defaults.js'
import { DeploymentSnapshots } from './deployment-snapshot.js'
import { deploymentFile, DeploymentReceipts } from './deployment-worker.js'
const exec = promisify(execFile)

const ACTIONS = new Set(['download', 'pause', 'resume', 'start', 'stop', 'test'])
const CATALOG_ACTIONS = new Set(['pin', 'unpin', 'delete', 'restore', 'set-exit-policy'])
const ACTIVE = new Set(['downloading', 'verifying', 'syncing', 'starting', 'testing'])
const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}$/
const BRIDGE = 'mia_serving_control.py'
const PYTHON = process.platform === 'win32' ? 'python.exe' : existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3'
const readJSON = path => { try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null } }
const error = (message, status = 409) => Object.assign(new Error(message), { status, code: 'CLUSTER_DEPLOYMENT' })
const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null
const statKey = path => { try { const s = statSync(path, { bigint: true }); return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}` } catch { return 'missing' } }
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
  constructor({ root, manager, execImpl = exec, spawnImpl = spawn } = {}) {
    this.root = resolve(root); this.manager = manager; this.exec = execImpl; this.spawn = spawnImpl
    this.clusterRoot = join(this.root, 'cluster'); this.stateRoot = join(this.clusterRoot, 'deployment-state')
    this.planPath = join(this.clusterRoot, 'deployment-plan.json')
    this.legacyDownloadScript = join(this.clusterRoot, 'ipv6_weights.py')
    this.controlScript = join(this.clusterRoot, 'deployment_control.py')
    this.bridgeScript = join(this.clusterRoot, BRIDGE)
    this.controlCache = new Map()
    this.children = new Map()
    this.controllers = new Map()
    this.receipts = new DeploymentReceipts(this.clusterRoot)
    this.catalog = new DeploymentCatalog(this)
    this.exit = new DeploymentExit(this)
    this.launchEditor = new DeploymentLaunchEditor(this)
    this.snapshots = new DeploymentSnapshots(this)
  }
  // Hints for topology/queue display only. Mutations always call plan().
  get snapshotPlan() { return this.snapshots.plan }
  readSnapshot(options) { return this.snapshots.read(options) }
  snapshot() { return this.snapshots.legacy() }
  invalidateSnapshot() { this.snapshots.invalidate() }
  closeSnapshots() { this.snapshots.close(); this.receipts.close() }
  close() { this.closeSnapshots(); return this.exit.close() }
  get downloadScript() {
    const current = join(this.clusterRoot, 'deployment_weights.py')
    return existsSync(current) ? current : this.legacyDownloadScript
  }
  trustedFile(path) { return Boolean(deploymentFile(this.clusterRoot, path)) }
  plan() {
    const value = this.record(this.planPath)
    if (!value || value.version !== 1 || !Array.isArray(value.models) || value.models.some(row => typeof row?.id !== 'string' || !ID.test(row.id)) || new Set(value.models.map(row => row.id)).size !== value.models.length) throw error('部署清单尚未准备完成或模型身份无效', 503)
    return value
  }
  record(path) {
    return this.trustedFile(path) ? readJSON(path) : null
  }
  activityKey(id) {
    return ['.json', '-runtime.json', '-production-binding.json'].map(suffix => statKey(join(this.stateRoot, id + suffix))).join('|')
  }
  controllerLaunchSettings(row, startedAt) {
    const state = this.record(join(this.stateRoot, `${row.id}-runtime.json`))
    if (state?.id !== row.id || state.status !== 'running' || state.planFingerprint !== deploymentFingerprint(row) ||
      !(Date.parse(state.startedAt) >= Date.parse(startedAt) - 1000)) return undefined
    return state.launchTuning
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
  async artifacts(row, progress, source) {
    const files = Array.isArray(row.files) ? row.files : [], missing = [], mismatched = []
    let localPresent = false
    try { localPresent = Boolean(row.downloadRoot && (await stat(row.downloadRoot)).isDirectory()) } catch {}
    // Slow/missing mounts must not block other Host requests. Keep both the
    // outstanding work and the error examples bounded, in manifest order.
    for (let start = 0; start < files.length; start += 32) {
      const batch = files.slice(start, start + 32)
      const stats = await Promise.all(batch.map(file => row.downloadRoot && safeFile(file.path)
        ? stat(join(row.downloadRoot, file.path)).catch(() => null) : null))
      for (const [i, file] of batch.entries()) {
        if (!stats[i]?.isFile()) missing.push(file.path)
        else if (stats[i].size !== file.size) mismatched.push(file.path)
      }
    }
    const bytes = files.reduce((sum, file) => sum + (Number(file.size) || 0), 0)
    const receiptMatches = files.length > 0 && progress.sha256Verified === true && progress.filesDone === files.length && (progress.filesTotal ?? files.length) === files.length && progress.bytesDone === bytes && (progress.bytesTotal ?? bytes) === bytes && (!progress.repo || progress.repo === row.repo) && (!progress.revision || progress.revision === row.revision)
    return { localPresent, complete: localPresent && files.length > 0 && !missing.length && !mismatched.length, fileCount: files.length, missingCount: missing.length, sizeMismatchCount: mismatched.length, missingExamples: missing.slice(0, 5), sizeMismatchExamples: mismatched.slice(0, 5), checkedAt: new Date().toISOString(), receiptMatches, verifiedAt: receiptMatches ? timestamp(progress.completedAt ?? progress.updatedAt) : null, verificationSource: receiptMatches ? source : null, verificationScope: 'historical-digest-receipt-and-current-local-file-sizes' }
  }
  controllerScriptFor(row) {
    const selection = this.record(join(this.stateRoot, row.id + '-production-binding.json'))
    const selected = selection?.selected === true && selection.controller === BRIDGE && selection.modelId === row.id &&
      selection.repo === row.repo && selection.revision === row.revision
    // An older plan can still own resources created by the fixed bridge. Never
    // interpret an arbitrary path or argv found in state as a controller.
    const previous = this.record(join(this.stateRoot, row.id + '-runtime.json'))
    const cleanup = previous?.controllerScript === this.bridgeScript && previous.cleanupComplete !== true && previous.status !== 'stopped'
    return selected || cleanup || ['mia-dsv41-preparation-required', 'mia-serving'].includes(row.lifecycleBackend)
      ? this.bridgeScript : this.controlScript
  }
  controllerArgv(row, source, action = 'start') {
    if (source !== this.controllerScriptFor(row) || !this.trustedFile(source)) throw error('部署控制器不存在或不在受信目录内', 503)
    const args = [PYTHON, '-B', source, action, row.id, '--plan', this.planPath, '--state-dir', this.stateRoot]
    if (action === 'start') args.push(...(source === this.controlScript ? ['--provision-if-needed', '--register'] : ['--register']))
    return args
  }
  controllerEnv(script, { policy } = this.plan()) {
    const ipv6Only = script === this.legacyDownloadScript || policy?.family === 'IPv6' && policy.fallback === false
    return { ...process.env, PYTHONDONTWRITEBYTECODE: '1', HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1',
      ...(ipv6Only ? { NINFER_IPV6_ONLY: '1' } : {}) }
  }
  async controllerPlan(row, { force = false, plan = this.plan() } = {}) {
    const script = this.controllerScriptFor(row)
    if (!this.trustedFile(script)) return { ok: false, error: '部署控制器不存在或不在受信目录内', source: script }
    const upgrade = plan.modelUpgradeTargets?.[row.id]
    const sources = [this.planPath, script, upgrade?.file, upgrade?.runtimeInstallRecord, upgrade?.runtimePreparedRecord,
      upgrade?.benchmarkResult, upgrade?.downloadPlan].filter(file => this.trustedFile(file))
    const signature = JSON.stringify([script, row.repo, row.revision, this.activityKey(row.id), sources.map(statKey)])
    const cached = this.controlCache.get(row.id)
    if (!force && cached?.signature === signature && (cached.pending || Date.now() - cached.at < 30000)) return cached.pending ?? cached.value
    // A forced action never joins a display probe. Its newer result must also
    // not be overwritten by a slower, older dry-run completing afterwards.
    const entry = { signature }
    this.controlCache.set(row.id, entry)
    entry.pending = this.checkController(row, plan, script)
    entry.value = await entry.pending
    entry.at = Date.now()
    delete entry.pending
    return entry.value
  }
  async checkController(row, plan, script) {
    let value
    try {
      // The controller documents --dry-run as no network, keys, writes, Docker,
      // SSH or inference. Never call its status command, which persists state.
      const [program, ...args] = this.controllerArgv(row, script)
      const result = await this.exec(program, [...args, '--dry-run'], { cwd: this.clusterRoot, timeout: 6000,
        maxBuffer: 768 * 1024, env: this.controllerEnv(script, plan) })
      const data = JSON.parse(result.stdout)
      if (data.dryRun !== true || data.modelId !== row.id || data.repo !== row.repo || data.revision !== row.revision) throw new Error('控制器仍绑定不同的模型仓库或修订')
      value = { ok: true, data, source: script, checkedAt: new Date().toISOString() }
    } catch (failure) {
      let reported; try { reported = JSON.parse(failure.stdout ?? '{}').error } catch {}
      value = { ok: false, error: '部署控制器无法核验当前模型、修订或环境。', errorCode: reported?.code ?? null, source: script, checkedAt: new Date().toISOString() }
    }
    return value
  }
  live(row, runtime, nodes = this.manager?.cluster?.list?.() ?? []) {
    const nodeId = 'deployment-' + row.id, node = nodes.find(node => node.id === nodeId)
    const remoteModelId = row.remoteModelId ?? (runtime.registration?.repo === row.repo && runtime.registration?.revision === row.revision ? runtime.registration.remoteModelId : null) ?? row.id
    const checkedAt = timestamp(node?.health?.checkedAt), fresh = checkedAt && Date.now() - Date.parse(checkedAt) < 60000
    const endpointMatches = !row.endpoint && row.lifecycleBackend !== 'external-endpoint' ||
      Boolean(node?.baseURL && deploymentEndpoint(row) && deploymentEndpoint({ endpoint: node.baseURL }) === deploymentEndpoint(row))
    const healthy = endpointMatches && fresh && node?.health?.status === 'healthy' && node.models?.some(model => model.id === remoteModelId)
    return { status: healthy ? 'running' : fresh && node.health.status === 'offline' ? 'offline' : node?.enabled === false ? 'disabled' : 'unknown', checkedAt: fresh ? checkedAt : null, endpointHealthy: Boolean(healthy), source: node ? 'cluster-endpoint-model-discovery' : 'no-registered-endpoint', nodeId, remoteModelId }
  }
  async model(input, plan = this.plan(), { force = false, allowRecipeRestart = false, scan } = {}) {
    const effective = this.effectiveRow(plan, input), { row, upgrade, target } = effective
    const progressPath = join(this.stateRoot, row.id + '.json'), runtimePath = join(this.stateRoot, row.id + '-runtime.json')
    const progress = this.record(progressPath) ?? {}, previous = this.record(runtimePath) ?? {}
    const external = row.lifecycleBackend === 'external-endpoint'
    const installSource = upgrade.runtimeInstallRecord ?? target.engine?.availableRecord ?? previous.runtimeInstallation?.availableRecord ?? previous.runtimeInstallation?.record
    const imagesPath = join(this.clusterRoot, 'images/validation-summary.json')
    const [rawSourceArtifacts, control] = await Promise.all([
      this.artifacts(row, progress, progressPath),
      external ? { ok: true, source: this.planPath } : this.controllerPlan(row, { force, plan }),
    ])
    scan?.signal.throwIfAborted()
    const dry = control.data ?? {}, spec = managedRankSpec(row, dry)
    const dryRanks = Array.isArray(dry.ranks) ? dry.ranks : []
    const digests = dryRanks.map(rank => Array.isArray(rank?.argv) ? rank.argv.find(arg => typeof arg === 'string' && /^sha256:[a-f0-9]{64}$/.test(arg)) : null)
    const digest = digests.find(Boolean)
    const pairTask = spec ? this.launchEditor.pairStatus(row, { force, spec }) : null
    const check = this.launchEditor.rankChecks.get(row.id)
    if (scan && check?.promise === pairTask) scan.checks.set(row.id, check)
    const [pair] = await Promise.all([pairTask, scan?.probes])
    scan?.signal.throwIfAborted()
    // Only a read-only scan may use the stat-bound receipt summaries. Direct
    // model() calls (including endpoint imports) also read the evidence anew.
    const reread = force || !scan
    const [installation, images] = await Promise.all([
      this.receipts.read(installSource, 'installation', reread), this.receipts.read(imagesPath, 'images', reread),
    ])
    const benchmarkSource = upgrade.benchmarkResult ?? installation?.nativeBenchmarkRecord ?? previous.nativeBenchmark?.validation
    const benchmarkRecord = await this.receipts.read(benchmarkSource, 'benchmark', reread)
    scan?.signal.throwIfAborted()
    let commandError
    if (spec?.checkCommands && !external) {
      try { rankCommands(row, dry, spec) } catch (failure) { commandError = failure.message }
    }
    const servingArtifacts = dry.productionBindingReady === true && dry.servingArtifacts?.complete === true ? { ...dry.servingArtifacts, receiptMatches: rawSourceArtifacts.receiptMatches, verifiedAt: dry.servingArtifacts.checkedAt, verificationSource: control.source } : null
    const artifacts = servingArtifacts ?? rawSourceArtifacts
    const legacyImage = images?.images?.find(image => image.Id === digest)
    const image = installation?.image ?? (legacyImage ? { id: legacyImage.Id, tag: legacyImage.tag } : null)
    const installed = Boolean(installation ? installation.verification?.allRanksImageVerified === true ||
      installation.installed === true || (!spec || spec.rankCount === 2) &&
        (installation.installedOnBoth === true || installation.verification?.bothNodesImageVerified === true) : legacyImage && images.completed)
    const expectedImage = upgrade.imageId ?? image?.id
    const blocked = controllerBlocked(dry, control.source === this.controlScript) || dry.productionBindingReady !== true &&
      (/preparation-required/.test(row.lifecycleBackend ?? '') || installation?.selectionEnabled === false || control.errorCode === 'PRODUCTION_BINDING_REQUIRED')
    const matches = control.ok && !spec?.invalid && !commandError && (external
      ? Boolean(row.endpoint && row.remoteModelId && installed && image?.id === expectedImage)
      : !expectedImage || digest === expectedImage && digests.every(id => id === expectedImage))
    const bindingStatus = blocked ? 'pending' : !control.ok ? (effective.superseded ? 'mismatch' : 'unavailable') : !matches ? 'mismatch' : 'bound'
    const runtime = { selected: bindingStatus === 'bound', installed, version: installation?.engineVersion ?? upgrade.engineVersion ?? target.engine?.versionVerified ?? target.installedRuntime?.tensorfoldVersion ?? legacyImage?.kernel_set?.engine_version ?? legacyImage?.kernel_set?.tensorfold_version ?? null, imageTag: image?.tag ?? upgrade.imageTag ?? null, imageId: image?.id ?? upgrade.imageId ?? digest ?? null, bindingStatus, source: installation ? installSource : legacyImage ? imagesPath : control.source, installedAt: timestamp(installation?.installedAt ?? images?.time), wholeModelInferencePassed: installation?.verification?.wholeModelInferencePassed === true, qualification: installed ? 'recorded-installation' : 'unverified', controllerCheckedAt: control.checkedAt, controllerSource: control.source }
    const benchmarkPassed = benchmarkRecord?.qualityGatePassed === true || installation?.nativeBenchmarkPassed === true && Boolean(benchmarkRecord) || benchmarkRecord?.all18MatchedRequestTokenIDsEqual === true
    const benchmark = { status: benchmarkPassed ? 'passed' : 'not_run', checkedAt: timestamp(benchmarkRecord?.checkedAt ?? previous.nativeBenchmarkBasicAcceptance?.checkedAt), source: benchmarkRecord ? benchmarkSource : null, contextWindow: benchmarkRecord?.context ?? previous.nativeBenchmarkBasicAcceptance?.context ?? null, parallel: benchmarkRecord?.parallelLimit ?? previous.nativeBenchmarkBasicAcceptance?.parallel ?? null, physicalRanks: upgrade.rankPhysicalHosts ?? installation?.currentPhysicalRankHosts ?? [] }
    // ClusterManager.list() validates and clones the full inventory. Share the
    // same post-probe observation across cards, never across scans or actions.
    const nodes = scan?.nodes ?? this.manager?.cluster?.list?.() ?? []
    if (scan) scan.nodes = nodes
    const live = this.live(row, previous, nodes), active = this.owned(progress, row.id), controllerAlive = this.owned(previous, row.id, this.controllerScriptFor(row))
    const fingerprint = deploymentFingerprint(row), stateMatches = previous.planFingerprint === fingerprint
    const resourceImages = Object.values(previous.resources?.containers ?? {}).map(container => container.imageId).filter(Boolean)
    const resourceMatches = stateMatches && (!runtime.imageId || resourceImages.length >= (spec?.rankCount ?? 1) && resourceImages.every(image => image === runtime.imageId))
    const acceptedAt = timestamp(previous.acceptance?.checkedAt), runStartedAt = timestamp(previous.startedAt)
    const ready = live.endpointHealthy && (!pair || pair.status === 'running')
    if (ready && resourceMatches && previous.acceptance?.status === 'passed' && acceptedAt && runStartedAt && Date.parse(acceptedAt) >= Date.parse(runStartedAt)) {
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
      if (declaredCurrent && this.trustedFile(this.downloadScript) && row.files?.length &&
        (this.downloadScript !== this.legacyDownloadScript || !plan.policy?.family || plan.policy.family === 'IPv6')) actions.push('download', 'resume')
      else for (const action of ['download', 'resume']) block(action, 'DOWNLOAD_BINDING_UNAVAILABLE', '当前精确清单尚未接入固定下载器')
    }
    const cleanupRequired = dry.cleanupRequired === true || previous.controllerScript === this.controllerScriptFor(row) && previous.cleanupComplete !== true && previous.status !== 'stopped' && !controllerAlive && Boolean(previous.runRoot || Object.keys(previous.resources ?? {}).length)
    const externalFailure = ['EXTERNAL_ENDPOINT', '此部署由外部服务启动，可在模型面板连接和试运行']
    const lifecycleFailure = external && !pair ? externalFailure
      : !this.launchEditor.supports(row) ? ['CONTROLLER_BINDING_UNAVAILABLE', '部署没有受支持的启动配方。']
      : cleanupRequired ? ['CLEANUP_REQUIRED', '上次所属进程已失效；请先清理精确所属资源，不能覆盖历史身份']
      : !declaredCurrent ? ['PLAN_BINDING_MISMATCH', '控制器清单尚未绑定当前模型；禁止使用被替代的路径']
      : blocked ? ['PRODUCTION_BINDING_PENDING', '部署控制器尚未确认生产环境的启动条件。']
      : bindingStatus !== 'bound' ? ['CONTROLLER_BINDING_UNAVAILABLE', commandError ?? control.error ?? '控制器未选择当前精确引擎镜像']
      : !artifacts.complete ? ['LOCAL_ARTIFACTS_MISSING', '当前权重路径缺失或文件大小不符；请先核对存储挂载']
      : !artifacts.receiptMatches || dry.downloadComplete === false ? ['WEIGHTS_UNVERIFIED', '当前精确权重没有匹配的完整校验记录'] : null
    const launchJob = this.launchEditor.status(row.id)
    if (pair) {
      const busy = active || controllerAlive || this.launchEditor.busy(row.id) || this.children.has(row.id)
      const unavailable = busy ? ['DEPLOYMENT_LAUNCH_BUSY', '部署正在启停。']
        : pair.status === 'unknown' ? ['DEPLOYMENT_RANKS_UNKNOWN', '尚未核验全部 Rank 的状态或归属。'] : null
      const needsStop = ['running', 'partial'].includes(pair.status)
      const canRestart = allowRecipeRestart && row.launchRecipe && this.launchEditor.supports(row) && pair.status === 'running'
      if (unavailable) {
        block('start', ...unavailable)
        block('stop', ...unavailable)
      } else {
        if (!canRestart && (needsStop || live.endpointHealthy)) block('start', 'DEPLOYMENT_STOP_FIRST', '请先停止部署，再启动已保存的配置。')
        else if (lifecycleFailure) block('start', ...lifecycleFailure)
        else actions.push('start')
        if (needsStop) actions.push('stop')
        else block('stop', 'DEPLOYMENT_ALREADY_STOPPED', '所有 Rank 已停止。')
      }
    } else {
      if (!lifecycleFailure && !active && !controllerAlive && !live.endpointHealthy) actions.push('start')
      else if (lifecycleFailure && !row.launchRecipe) block('start', ...lifecycleFailure)
      const hasResources = Object.keys(previous.resources ?? {}).length > 0
      if (external) block('stop', ...externalFailure)
      else if (cleanupRequired || controllerAlive || live.endpointHealthy && hasResources && stateMatches) actions.push('stop')
    }
    if (!external && !lifecycleFailure && !this.launchEditor.busy(row.id) && ready && resourceMatches) actions.push('test')
    else block('test', ...(external ? externalFailure : lifecycleFailure ?? ['NO_CURRENT_OWNED_RUNTIME', '当前端点或资源身份未通过实时核验']))
    let status = live.endpointHealthy ? 'running' : controllerAlive ? previous.status ?? 'starting' : active ? progress.status : !artifacts.complete && artifacts.receiptMatches ? 'unavailable' : bindingStatus === 'pending' || bindingStatus === 'mismatch' ? 'blocked' : artifacts.complete && artifacts.receiptMatches ? 'downloaded' : progress.status ?? 'planned'
    let stage = live.endpointHealthy ? 'serving' : bindingStatus === 'pending' ? 'production_binding_pending' : bindingStatus === 'mismatch' ? 'plan_binding_mismatch' : !artifacts.complete && artifacts.receiptMatches ? 'local_artifacts_missing' : artifacts.receiptMatches ? 'verified' : progress.stage ?? 'planned'
    if (ACTIVE.has(progress.status) && !active && !controllerAlive && !live.endpointHealthy) { status = 'paused'; stage = 'interrupted' }
    if (cleanupRequired) { status = 'orphaned'; stage = 'cleanup_required' }
    const catalog = this.catalog.describe(plan, input, { pair, live, active, controllerAlive, cleanupRequired, previous, stateMatches, progress })
    if (pair) {
      if (pair.status === 'partial') { status = 'partial'; stage = 'cleanup_required' }
      if (pair.status === 'stopped' && (launchJob?.status === 'stopped' || previous.status === 'stopped')) {
        status = 'stopped'; stage = 'stopped'
      }
      if (pair.status !== 'running' && live.endpointHealthy) {
        live.status = 'unknown'
        live.endpointHealthy = false
        if (status === 'running') { status = 'unknown'; stage = 'rank_verification_required' }
      }
    }
    if (launchJob?.status === 'starting') { status = 'starting'; stage = 'launch' }
    if (launchJob?.status === 'stopping') { status = 'stopping'; stage = 'stopping' }
    const { files, launchRecipe, apiKey, argv, executable, controller, managedRanks, rankCount, pair: ignored,
      stopWithPlugin: ignoredPolicy, exitManaged: ignoredLease, exitPolicyEditable: ignoredEditability,
      launchJob: ignoredJob, controllerJob: ignoredController, ...publicRow } = row
    Object.assign(publicRow, catalog)
    if (pair) {
      // Keep `pair` for old clients. The list now covers every declared rank.
      Object.assign(publicRow, { pair, managedRanks: true, rankCount: spec.rankCount })
      if (spec.nodeIds) publicRow.nodeIds = spec.nodeIds
    }
    publicRow.launchEditor = this.launchEditor.supports(row)
    publicRow.launchEditorEditable = publicRow.launchEditor && Boolean(launchRecipe || control.data?.launchTuning)
    publicRow.launchNamedPreview = publicRow.launchEditorEditable
    publicRow.launchAuto = publicRow.launchEditorEditable && declaredCurrent && Boolean(deploymentAutoMode(row, spec, dry))
    publicRow.launchPresets = await this.launchEditor.cardPresets(input, { pair, control, superseded: effective.superseded })
    publicRow.activeLaunchPreset = this.launchEditor.activePreset(input, pair, publicRow.launchPresets)
    publicRow.activeLaunchMode = this.launchEditor.activeSelection(input, pair)?.auto ? 'auto' : null
    if (control.data?.launchTuning) publicRow.launchRequiresStop = true
    if (launchJob) publicRow.launchJob = launchJob
    const recipeDefaults = deploymentRecipeDefaults(row, control.data?.launchTuning)
    if (recipeDefaults) publicRow.recipeDefaults = recipeDefaults
    if (launchRecipe || recipeDefaults) {
      const model = this.manager?.config?.models?.find(item => item.id === catalog.profileId)
      const current = model && this.manager?.runtime?.get(model.id)?.loadedModel
      if (model?.contextWindow) publicRow.contextWindow = model.contextWindow
      if (model?.options?.['pool-tokens']) publicRow.poolTokens = model.options['pool-tokens']
      if (current && live.endpointHealthy) {
        live.contextWindow = current.contextWindow
        live.poolTokens = current.options?.['pool-tokens']
        live.defaultMaxTokens = current.options?.['default-max-tokens']
        if ((publicRow.activeLaunchPreset || publicRow.activeLaunchMode === 'auto') && launchJob?.status === 'running') {
          publicRow.contextWindow = current.contextWindow ?? publicRow.contextWindow
          publicRow.poolTokens = current.options?.['pool-tokens'] ?? (publicRow.activeLaunchPreset ? publicRow.poolTokens : undefined)
        }
      }
    }
    const deploymentError = lifecycleFailure && !external ? { code: lifecycleFailure[0], message: lifecycleFailure[1] } : null
    const backendId = row.backendId ?? row.engineType ?? installation?.backendId ?? (/TensorFold/i.test(row.engine ?? '') ? 'tensorfold' : null)
    const parallelism = upgrade.TP ?? target.recipe?.TP
    const engine = backendId === 'tensorfold' && runtime.version ? `TensorFold ${runtime.version}${parallelism ? ` / TP${parallelism}` : ''}` : row.engine
    const authority = { kind: bindingStatus === 'bound' ? 'production-bound' : benchmarkPassed ? 'benchmark-candidate' : installed && upgrade.file ? 'installed-candidate' : 'legacy', source: upgrade.file ?? effective.checkpointSource, updatedAt: timestamp(target.updatedAt ?? plan.updatedAt), checkpointSource: effective.checkpointSource, controllerSource: control.source }
    return { ...publicRow, placement: row.placement ?? publicRow.nodeIds ?? null,
      backendId, engine, bytesDone: artifacts.receiptMatches ? progress.bytesDone : 0, bytesTotal: row.bytesTotal ?? row.files?.reduce((n, file) => n + file.size, 0) ?? null,
      filesDone: artifacts.receiptMatches ? progress.filesDone : 0, filesTotal: row.files?.length ?? 0, startedAt: timestamp(progress.startedAt),
      completedAt: timestamp(progress.completedAt), updatedAt: timestamp(previous.updatedAt ?? progress.updatedAt ?? plan.updatedAt),
      sha256Verified: artifacts.receiptMatches && artifacts.complete, status, stage, error: deploymentError, actions, actionBlockers, authority, runtime,
      artifacts, rawSourceArtifacts, servingArtifacts, live, benchmark, history, acceptance: null, engineReady: runtime.selected && runtime.installed,
      endpoint: live.endpointHealthy ? nodes.find(node => node.id === live.nodeId)?.baseURL ?? previous.endpoint : null,
      plannedEndpoint: row.endpoint ?? previous.endpoint ?? (row.port ? `http://127.0.0.1:${row.port}/v1` : null), repoUrl: 'https://huggingface.co/' + row.repo }
  }
  async collectSnapshot(signal) {
    const planStamp = statKey(this.planPath), plan = this.plan(), topology = structuredClone(plan.topology ?? {}), cluster = this.manager?.cluster
    if (cluster && Date.now() - (this.probeAt ?? 0) > 30000) {
      this.probeAt = Date.now()
      const known = new Set(cluster.list().map(node => node.id))
      const ids = [...(topology.nodes ?? []).map(node => node.id), ...plan.models.filter(row => !this.catalog.removed(row.id)).map(row => 'deployment-' + row.id)].filter(id => known.has(id))
      this.probePromise = Promise.all([...new Set(ids)].map(async id => {
        // Offline/degraded is an observation. A rejected probe, unlike an
        // observed offline endpoint, must not make prior health actionable.
        try { await cluster.probe(id); return false } catch (failure) { return failure?.code !== 'NODE_DISABLED' }
      }))
    }
    // Kick off rank checks and local evidence alongside slow cluster probes.
    // model() still waits for those probes before evaluating endpoint health.
    const scan = { checks: new Map(), probes: this.probePromise, signal }
    const active = plan.models.filter(row => !this.catalog.removed(row.id))
    const activity = active.map(row => this.activityKey(row.id))
    const [hardware, rows, probeErrors] = await Promise.all([this.manager?.hardwareInfo?.(),
      Promise.all(active.map(row => this.model(row, plan, { scan }))), scan.probes])
    signal.throwIfAborted()
    // A slow node should not cause another node's earlier process receipt to
    // be published as current. Re-read changed rows once, not in a busy loop.
    await Promise.all(active.map(async (row, index) => {
      if (this.catalog.removed(row.id) || activity[index] === this.activityKey(row.id)) return
      scan.checks.delete(row.id)
      rows[index] = await this.model(row, plan, { scan })
    }))
    if (planStamp !== statKey(this.planPath) || !this.trustedFile(this.planPath)) throw error('部署清单已更新，请重新检查。')
    const nodes = scan.nodes ?? cluster?.list() ?? []
    for (const node of topology.nodes ?? []) {
      const current = nodes.find(item => item.id === node.id)
      if (current) { node.health = current.health; if (current.hardware) Object.assign(node, { hostname: current.hardware.hostname, memoryKind: current.hardware.memoryKind, memoryTotalBytes: current.hardware.memoryTotalBytes, memoryAvailableBytes: current.hardware.memoryAvailableBytes, storageTotalBytes: current.hardware.storageTotalBytes, storageAvailableBytes: current.hardware.storageAvailableBytes, observedAt: current.hardware.observedAt }) }
    }
    if (hardware && topology.nodes) { const local = topology.nodes.find(node => node.id === 'local'); if (local) Object.assign(local, { memoryTotalBytes: hardware.memoryTotalBytes, memoryAvailableBytes: hardware.memoryAvailableBytes, observedAt: new Date().toISOString() }) }
    for (const link of topology.links ?? []) if (link.measuredGbps !== undefined) { link.historicalMeasurement = { measuredGbps: link.measuredGbps, observedAt: timestamp(link.observedAt ?? plan.topology?.nodes?.[0]?.observedAt), source: this.planPath }; delete link.measuredGbps; link.status = 'historical' }
    const models = rows.filter(row => !this.catalog.removed(row.id))
    const removedModels = plan.models.filter(row => this.catalog.removed(row.id)).map(row => this.catalog.removedSummary(plan, row))
    const snapshot = { schemaVersion: 2, effectivePlan: { id: 'deployment-plan', source: this.planPath, updatedAt: timestamp(plan.updatedAt), observedAt: new Date().toISOString() }, policy: plan.policy, topology, models, removedModels, updatedAt: new Date().toISOString() }
    return { snapshot, plan, checks: scan.checks, probeFailed: probeErrors?.some(Boolean) }
  }
  ensureStateRoot() {
    mkdirSync(this.stateRoot, { recursive: true, mode: 0o700 })
    if (realpathSync(this.stateRoot) !== join(realpathSync(this.clusterRoot), 'deployment-state')) throw error('部署状态目录无效')
  }
  // Receipt for a detached controller only. A zero exit is not proof of an
  // owned or healthy endpoint; live() and the rank probes remain authoritative.
  controllerStatus(id) {
    const job = this.controllers.get(id)
    if (!job) return null
    return { ...job, elapsedMs: Math.max(0, (job.completedAt ? Date.parse(job.completedAt) : Date.now()) - Date.parse(job.startedAt)) }
  }
  launch(script, args, id, row) {
    if (this.exit.closed || this.manager?.closed) throw error('LocalInfer 正在关闭，请重新检查运行状态。', 503)
    if (![this.controlScript, this.bridgeScript, this.downloadScript].includes(script) || !this.trustedFile(script)) {
      throw error('部署控制器不存在或不在受信目录内', 503)
    }
    this.ensureStateRoot()
    const log = openSync(join(this.stateRoot, id + '-task.log'), constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND |
      (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK, 0o600)
    let child
    try {
      const options = { cwd: this.clusterRoot, detached: true, stdio: ['ignore', log, log], env: this.controllerEnv(script) }
      child = row && args[0] === 'start' && this.spawn === spawn && this.exit.supports(row)
        ? this.exit.start(row, [PYTHON, '-B', script, ...args], options)
        : this.spawn(PYTHON, ['-B', script, ...args], options)
      child.unref()
    } finally { closeSync(log) }
    const operation = script === this.controlScript || script === this.bridgeScript ? args[0] : 'download'
    const status = { start: 'starting', stop: 'stopping', test: 'testing', download: 'downloading' }[operation]
    const job = { id, pid: child.pid, operation, status, startedAt: new Date().toISOString() }
    this.controllers.set(id, job)
    this.children.set(id, (this.children.get(id) ?? 0) + 1)
    child.once('close', code => {
      const count = this.children.get(id) - 1
      if (count) this.children.set(id, count)
      else this.children.delete(id)
      job.status = code === 0 ? 'completed' : 'error'
      job.completedAt = new Date().toISOString()
      if (job.status === 'error') job.error = '部署控制器未正常完成，请核对部署状态。'
      this.invalidateSnapshot()
    })
    return new Promise((done, fail) => {
      child.once('spawn', () => { job.pid = child.pid; done({ ok: true, id, pid: child.pid, status: 'accepted' }) })
      child.once('error', fail)
    })
  }
  async action(body, signal, { onCommit } = {}) {
    const policy = body?.action === 'set-exit-policy'
    const revisionRequired = policy || ['delete', 'restore'].includes(body?.action)
    const fields = revisionRequired ? ['id', 'action', 'revision'] : ['id', 'action']
    if (policy) fields.push('stopWithPlugin')
    if (!body || Object.keys(body).some(key => !fields.includes(key)) || typeof body.id !== 'string' || !ID.test(body.id) ||
      policy && typeof body.stopWithPlugin !== 'boolean' ||
      !ACTIONS.has(body.action) && !CATALOG_ACTIONS.has(body.action) || revisionRequired && typeof body.revision !== 'string') throw error('无效部署操作', 400)
    const plan = this.plan(), row = plan.models.find(model => model.id === body.id)
    if (!row) throw error('未知部署模型', 404)
    return this.catalog.run(row.id, body.action, () => CATALOG_ACTIONS.has(body.action)
      ? this.catalog.change(plan, row, body, signal) : this.lifecycle(plan, row, body, signal, onCommit))
  }
  async lifecycle(plan, row, body, signal, onCommit) {
    const current = await this.model(row, plan, { force: true })
    if (!current.actions.includes(body.action)) throw error('此阶段暂不可执行该操作：' + (current.actionBlockers.find(item => item.action === body.action)?.message ?? '当前状态不允许'))
    signal?.throwIfAborted()
    if (JSON.stringify(plan) !== JSON.stringify(this.plan())) throw error('部署清单已更新，请重新检查。')
    if (current.pair && body.action === 'start') return this.launchEditor.startSaved(row, signal, { onCommit })
    if (current.pair && body.action === 'stop') return this.launchEditor.stop(row, signal, { rankCount: current.rankCount, nodeIds: current.nodeIds }, { onCommit })
    if (body.action === 'pause') {
      const state = this.record(join(this.stateRoot, row.id + '.json'))
      if (!this.owned(state, row.id)) throw error('下载任务已经结束')
      onCommit?.()
      process.kill((state.controllerIdentity ?? state).pid, 'SIGTERM')
      return { ok: true, id: row.id, status: 'pausing' }
    }
    if (body.action === 'download' || body.action === 'resume') {
      onCommit?.()
      return this.launch(this.downloadScript, [row.id, '--workers', '8'], row.id)
    }
    const script = this.controllerScriptFor(row)
    if (script !== current.runtime.controllerSource) throw error('部署控制器已变化，请重新检查。')
    const args = this.controllerArgv(row, script, body.action).slice(3)
    onCommit?.()
    return this.launch(script, args, row.id, row)
  }
}
