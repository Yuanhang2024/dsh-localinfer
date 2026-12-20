import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, ftruncateSync, mkdirSync, openSync, realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { spawn } from 'node:child_process'
import { formatLaunchScript } from './launch-script.js'
import { validateExtraArguments } from './backends.js'
import { laneContextProblem } from './context-lanes.js'
import { loadMiaRecipe } from './mia-deployment-recipe.js'
import { AutoBlock, deploymentAutoMode, planDeploymentAuto, planMiaLaunch } from './deployment-auto.js'
import { safeLaunchMessage, setLaunchPhase, watchLaunch } from './launch-progress.js'
import { applyDeploymentModelDefaults, deploymentEndpoint, deploymentRecipeDefaults, matchesDeploymentService } from './deployment-model-defaults.js'
import { changePreset, checkPresetRequest, presetCapacity, presetSummaries, publicRecipeField, selectedPreset, validatePresetDraft } from './deployment-presets.js'

const RECIPE_KIND = 'mia-tensorfold-tp2'
const RANK_STATES = new Set(['running', 'stopped', 'unknown'])
const PAIR_STATES = new Set(['running', 'partial', 'stopped', 'unknown'])
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const error = (message, code = 'DEPLOYMENT_LAUNCH', status = 409) => Object.assign(new Error(message), { code, status })
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const recipeIdentity = recipe => hash([recipe.controllerSource ?? recipe.protectedExecutable,
  recipe.sourceFingerprint, recipe.spec, recipe.fields, recipe.extraArgFlags])
const label = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value)
const invalidReport = () => error('控制器未提供完整、一致的 Rank 身份及启动命令。', 'DEPLOYMENT_PREVIEW_FAILED', 502)
const changed = () => error('部署配置或启动配方已更新，请重新读取。', 'DEPLOYMENT_LAUNCH_CHANGED')
const blocked = message => error(message, 'DEPLOYMENT_LAUNCH_BLOCKED')

// The same allowlist describes the reviewed preset and the actual compiled
// launch. The latter is submission evidence, not a claim of live capacity.
function launchCapacity(compiled) {
  const values = {}
  for (const [key, value] of Object.entries({ CONTEXT: compiled.context, POOL_TOKENS: compiled.poolTokens,
    PARALLEL: compiled.parallel, MAX_TOKENS: compiled.defaultMaxTokens })) {
    if (Number.isSafeInteger(value) && value > 0) values[key] = value
  }
  if (compiled.contextMode === 'auto') values.CONTEXT = 'auto'
  if (typeof compiled.vision === 'boolean') values.VISION = compiled.vision
  return values
}

function presetPlan(id, compiled) {
  return { id, mode: 'preset', values: launchCapacity(compiled), reasons: ['使用所选预设的启动参数，不修改已保存的配置。'], warnings: [] }
}

export function controllerBlocked(report, canProvision) {
  return report.productionBindingReady === false || (report.blockers != null && (!Array.isArray(report.blockers) ||
    report.blockers.some(item => !canProvision || (item?.code ?? item) !== 'NOT_PROVISIONED')))
}

function failedPreflight(row, report) {
  const failed = value => value === false || value?.ok === false || value?.passed === false || value?.error || value?.errors?.length ||
    value?.blocked === true || ['blocked', 'failed', 'error'].includes(value?.status ?? value?.readiness ?? value)
  if (report.dryRun === false || failed(report) || failed(report.preflight) || failed(report.memoryPreflight) || failed(report.sidecar) ||
      failed(report.assets) || report.preflightError || report.ranks?.some(failed)) return true
  // The pinned Mia helper returns a successful dry run even on admission
  // failure. In that case the diagnostic precedes its two informational
  // sidecar notices, including when vision is off and there is no sidecar.
  return row.launchRecipe?.kind === RECIPE_KIND && Array.isArray(report.warnings) && report.warnings.some(message =>
    typeof message !== 'string' || !/^(?:Vision sidecar on |This image routes video_url through the sidecar )/.test(message))
}

/** Only the installed plan and the trusted start dry-run can declare the size.
 * A status response reporting a subset must never redefine the expected group. */
export function managedRankSpec(row, dry = {}) {
  const localRecipe = row.launchRecipe?.kind === RECIPE_KIND
  if (row.lifecycleBackend === 'external-endpoint' && !localRecipe) return null
  const declarations = [row, row.launchRecipe, dry, dry.launchTuning].filter(isObject)
  const counts = declarations.map(item => item.rankCount).filter(value => value !== undefined)
  const explicit = declarations.some(item => item.managedRanks === true || item.lifecycleBackend === 'managed-ranks')
  // The original editable controller and local TP2 adapter predate rankCount.
  const legacy = localRecipe || Boolean(dry.launchTuning || row.modelCapabilities && !row.lifecycleBackend && /\bTP2\b/i.test(row.engine ?? ''))
  if (!explicit && !counts.length && !legacy) return null
  const placements = declarations.map(item => item.nodeIds).filter(value => value !== undefined)
  const nodeIds = placements[0]
  const declaredRanks = explicit && Array.isArray(dry.ranks) ? dry.ranks.length : undefined
  const count = counts.length ? counts[0] : nodeIds?.length ?? declaredRanks ?? (legacy && !explicit ? 2 : undefined)
  if (!Number.isSafeInteger(count) || count < 1 || counts.some(value => value !== count) || localRecipe && count !== 2 ||
      placements.some(ids => !Array.isArray(ids) || ids.length !== count || ids.some((id, rank) => !label(id) || id !== nodeIds[rank]))) {
    return { invalid: true }
  }
  return { rankCount: count, nodeIds, checkCommands: Boolean(explicit || counts.length || dry.launchTuning),
    legacyOrder: !explicit && count === 2 && Boolean(dry.launchTuning) }
}

function rankRows(row, report, spec, commands = false) {
  if (!spec?.rankCount || !Array.isArray(report?.ranks) || report.ranks.length !== spec.rankCount ||
      [report.rankCount, report.launchTuning?.rankCount].some(count => count !== undefined && count !== spec.rankCount) ||
      [report.nodeIds, report.launchTuning?.nodeIds].some(ids => ids !== undefined && (!Array.isArray(ids) || ids.length !== spec.rankCount ||
        ids.some((id, rank) => !label(id) || spec.nodeIds && id !== spec.nodeIds[rank]))) ||
      (report.modelId !== undefined && report.modelId !== row.id) || (report.repo !== undefined && report.repo !== row.repo) ||
      (report.revision !== undefined && report.revision !== row.revision)) throw invalidReport()
  let ranks = report.ranks
  // Legacy dry-runs enumerate the worker then the API node, without indexes.
  // Never infer an index for a status report, mixed formats or larger groups.
  if (commands && spec.legacyOrder && ranks.every(item => item?.rank === undefined && label(item?.node)) &&
      new Set(ranks.map(item => item.node)).size === ranks.length) {
    ranks = ranks.slice().reverse().map((item, rank) => ({ ...item, rank }))
  }
  const indexed = new Map()
  for (const item of ranks) {
    const rank = item?.rank
    if (!Number.isSafeInteger(rank) || rank < 0 || rank >= spec.rankCount || indexed.has(rank) ||
        item.nodeId !== undefined && (!label(item.nodeId) || spec.nodeIds && item.nodeId !== spec.nodeIds[rank])) throw invalidReport()
    indexed.set(rank, item)
  }
  return Array.from({ length: ranks.length }, (_, rank) => indexed.get(rank))
}

/** Returned commands are display data. Execution always goes through the fixed adapter. */
export function rankCommands(row, report, spec) {
  const ranks = spec ? rankRows(row, report, spec, true) : report.ranks
  if (!Array.isArray(ranks) || !ranks.length) throw invalidReport()
  return ranks.map((item, index) => {
    if (!isObject(item)) throw invalidReport()
    const rank = item.rank ?? index, nodeId = spec?.nodeIds?.[rank] ?? item.nodeId
    const host = item.host ?? item.node ?? nodeId
    let command = item.command
    if (item.argv !== undefined) {
      if (!Array.isArray(item.argv) || !label(item.argv[0])) throw invalidReport()
      try { command = formatLaunchScript(item.argv) } catch { throw invalidReport() }
    }
    if (typeof command !== 'string' || !command.trim() || /[\x00\r\n]/.test(command)) throw invalidReport()
    return { rank, ...(nodeId ? { nodeId } : {}), ...(label(host) ? { host } : {}),
      name: label(item.name) ? item.name : `Rank ${rank}${label(host) ? ` · ${host}` : ''}`, command }
  })
}

function sortedObject(value) {
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)))
}

function validateRequest(body) {
  const selection = ['action', 'id', 'name', 'updatedAt']
  const fields = {
    options: ['action', 'id'],
    preview: ['action', 'id', 'revision', 'values', 'extraArgs', 'laneContexts'],
    save: ['action', 'id', 'revision', 'values', 'extraArgs', 'laneContexts'],
    start: ['action', 'id', 'fingerprint'],
    'preview-auto': ['action', 'id'],
    'start-auto': ['action', 'id'],
    'save-preset': [...selection, 'revision', 'values', 'extraArgs', 'laneContexts'],
    'preview-preset': selection,
    'load-preset': selection,
    'delete-preset': selection,
    'start-preset': [...selection, 'restart'],
  }
  const keys = isObject(body) && typeof body.action === 'string' ? fields[body.action] : null
  if (!Array.isArray(keys) || typeof body.id !== 'string' || Object.keys(body).some(key => !keys.includes(key))) {
    throw error('无效的部署启动配置操作。', 'INVALID_DEPLOYMENT_LAUNCH', 400)
  }
  return body.action.endsWith('-preset') ? checkPresetRequest(body) : body
}

function normalizeFields(fields) {
  return fields.map(({ readOnly, readonly, description, hint, advanced, ...field }) => ({
    ...field,
    readonly: Boolean(readOnly ?? readonly),
    group: field.group ?? (advanced ? '进阶参数' : '启动配置'),
    hint: hint ?? description,
    type: ({ int: 'integer', float: 'number', text: 'string', enum: 'select', bool: 'boolean' })[field.type] ?? field.type,
  }))
}

/** A deployment recipe is an operator-installed adapter, with literal argv for both preview and execution. */
export class DeploymentLaunchEditor {
  constructor(deployments, { spawnImpl = spawn, recipeLoader = loadMiaRecipe } = {}) {
    this.deployments = deployments
    this.store = deployments.manager?.store
    this.spawn = spawnImpl
    this.recipeLoader = recipeLoader
    this.previews = new Map()
    this.jobs = new Map()
    this.rankChecks = new Map()
    this.recipeIdentities = new WeakMap()
  }

  managesPair(row, tuning) {
    return Boolean(managedRankSpec(row, { launchTuning: tuning }))
  }

  supports(row) {
    return row.launchRecipe ? row.launchRecipe.kind === RECIPE_KIND : row.lifecycleBackend !== 'external-endpoint'
  }

  status(id) {
    const job = this.jobs.get(id)
    if (!job) return null
    const { operation, status, modelId, startedAt, completedAt, fingerprint, phase, lastActivityAt, progress } = job
    const elapsedMs = Math.max(0, (Date.parse(job.completedAt) || Date.now()) - Date.parse(job.startedAt))
    return { id, operation, status, modelId, startedAt, completedAt, fingerprint, elapsedMs, phase, lastActivityAt,
      ...(job.capacity && { capacity: { ...job.capacity } }),
      ...(progress && { progress: { ...progress } }), ...(job.error && { error: safeLaunchMessage(job.error) }) }
  }

  busy(id) { return ['starting', 'stopping'].includes(this.jobs.get(id)?.status) }

  blocksInference(model) {
    if (!model) return false
    return this.busy(model.deploymentId) || [...this.jobs.values()].some(job => this.busy(job.id) &&
      matchesDeploymentService({ endpoint: job.endpoint, remoteModelId: job.served }, model))
  }

  async pairCommands(row) {
    if (row.launchRecipe?.kind === RECIPE_KIND) {
      const recipe = await this.recipe(row)
      if (!recipe?.lifecycle) throw error('配方未提供 Rank 生命周期。', 'DEPLOYMENT_RECIPE_UNAVAILABLE', 503)
      return { ...recipe.lifecycle, identity: recipeIdentity(recipe) }
    }
    if (!this.supports(row)) throw error('此部署没有托管控制器。', 'DEPLOYMENT_RECIPE_UNAVAILABLE', 503)
    const source = this.deployments.controllerScriptFor(row)
    const argv = action => this.controllerArgv(row, source, action)
    return { cwd: this.deployments.clusterRoot, env: this.deployments.controllerEnv(),
      statusArgv: argv('rank-status'), stopArgv: argv('stop') }
  }

  pairStatus(row, { force = false, spec = managedRankSpec(row) } = {}) {
    const key = hash([row, spec])
    const cached = this.rankChecks.get(row.id)
    if (!force && cached?.key === key && (!cached.at || Date.now() - cached.at < 8000)) return cached.promise
    const check = { key, at: 0 }, job = this.jobs.get(row.id)
    check.promise = this.probePair(row, spec).then(pair => {
      // A controller can also be stopped outside LocalInfer. A later service
      // on that endpoint must not inherit an old preset's serving limits.
      if (this.rankChecks.get(row.id) === check) {
        check.value = pair
        if (pair.status === 'stopped' && job?.status === 'running') delete job.selection
      }
      return pair
    }).finally(() => { check.at = Date.now() })
    this.rankChecks.set(row.id, check)
    return check.promise
  }

  async probePair(row, spec) {
    const unknown = { status: 'unknown', ranks: [] }
    try {
      spec ??= managedRankSpec(row, (await this.deployments.controllerPlan(row)).data)
      if (!spec?.rankCount) return unknown
      const { statusArgv: [program, ...args], cwd, env, identity } = await this.pairCommands(row)
      if (identity) this.recipeIdentities.set(unknown, identity)
      const { stdout } = await this.deployments.exec(program, args, { cwd, env, timeout: 9000, maxBuffer: 512 * 1024 })
      const report = JSON.parse(stdout)
      if (!PAIR_STATES.has(report.status)) return unknown
      const ranks = rankRows(row, report, spec).map(item => {
        const { rank, status } = item, host = item.host ?? item.node ?? item.nodeId
        const nodeId = spec.nodeIds?.[rank] ?? item.nodeId
        if (!RANK_STATES.has(status) || !label(host)) throw invalidReport()
        return { rank, status, host, ...(nodeId ? { nodeId } : {}) }
      })
      const sidecar = report.sidecar
      if (sidecar != null && (!RANK_STATES.has(sidecar.status) || !label(sidecar.host))) return unknown
      const states = new Set(ranks.map(item => item.status))
      if (sidecar) states.add(sidecar.status)
      const actual = states.has('unknown') ? 'unknown' : states.size > 1 ? 'partial' : ranks[0].status
      const pair = { status: report.status === actual ? actual : 'unknown', ranks,
        ...(sidecar ? { sidecar: { host: sidecar.host, status: sidecar.status } } : {}) }
      if (identity) this.recipeIdentities.set(pair, identity)
      return pair
    } catch { return unknown }
  }

  async recipe(row, { force = false, control } = {}) {
    if (row.launchRecipe?.kind === RECIPE_KIND) {
      const upgrade = this.deployments.plan().modelUpgradeTargets?.[row.id]
      return this.recipeLoader({ clusterRoot: this.deployments.clusterRoot, row, upgrade, readDefaultsImpl:this.deployments.probeDefaults })
    }
    if (!this.supports(row)) return null
    control ??= await this.deployments.controllerPlan(row, { force })
    if (!control.ok) return null
    const spec = managedRankSpec(row, control.data)
    const tuning = control.data.launchTuning ?? {}, fixed = control.data.launchTuning == null
    if (fixed && !spec) return null
    if (spec?.invalid || !fixed && (!Array.isArray(tuning.fields) || !isObject(tuning.defaults))) throw invalidReport()
    if (spec) rankCommands(row, control.data, spec)
    const source = await readFile(control.source)
    const start = this.controllerArgv(row, control.source)
    const defaults = { ...tuning.defaults }
    const fields = (tuning.fields ?? []).map(field => ({ ...field }))
    if (tuning.contextMode === 'auto') {
      defaults.CONTEXT = 'auto'
      const contextField = fields.find(field => field.key === 'CONTEXT')
      if (contextField) contextField.allowAuto = true
    }
    const recipe = {
      fields, defaults, fixed, spec, extraArgFlags: tuning.extraArgFlags, controllerSource: control.source,
      blocked: failedPreflight(row, control.data) || controllerBlocked(control.data, start.includes('--provision-if-needed')) ||
        control.data.cleanupRequired === true || control.data.downloadComplete === false,
      autoAdmission: hash([control.data.requiredMemoryGiBPerNode, control.data.policy?.automaticContextRefit,
        control.data.policy?.existingServicesStopped]),
      contextMode: tuning.contextMode, contextMax: tuning.contextMax, reasoningEffort: tuning.reasoningEffort,
      sourceFingerprint: hash([source.toString('utf8'), tuning]),
      compile: (values, extraArgs, auto) => {
        if (!isObject(values) || Object.entries(values).some(([key, value]) =>
          !fields.some(field => field.key === key && !field.readOnly && !field.readonly) ||
          !['string', 'boolean', 'number'].includes(typeof value) || /[\x00-\x1f\x7f]/.test(String(value)))) {
          throw error('仅允许当前控制器定义的可编辑参数。', 'INVALID_DEPLOYMENT_LAUNCH', 400)
        }
        if (!Array.isArray(extraArgs) || extraArgs.length > 64 || extraArgs.some(arg =>
          typeof arg !== 'string' || Buffer.byteLength(arg) > 4096 || /[\x00-\x1f\x7f]/.test(arg))) {
          throw error('附加参数需要单行的字面量 argv。', 'INVALID_DEPLOYMENT_LAUNCH', 400)
        }
        validateExtraArguments(extraArgs)
        if (extraArgs.some(arg => arg.startsWith('-') && !/^-\d/.test(arg) && !tuning.extraArgFlags?.includes(arg.split('=')[0]))) {
          throw error('附加参数未被当前控制器允许。', 'INVALID_DEPLOYMENT_LAUNCH', 400)
        }
        const effective = { ...defaults, ...values }
        const contextMode = effective.CONTEXT === 'auto' ? 'auto' : 'fixed'
        const context = (contextMode === 'auto' ? tuning.contextMax ?? tuning.context : effective.CONTEXT ?? tuning.context) ?? row.contextWindow
        const profile = fixed ? [] : ['--launch-config', JSON.stringify({ values, extraArgs })]
        // Auto requires a previously registered endpoint. --register would
        // upsert/enable the node and persist the fitted settings on import.
        const launch = auto ? start.filter(arg => arg !== '--register') : start
        return {
          kind: 'controller', argv: [...launch, ...profile], previewArgv: [...launch, '--dry-run', ...profile],
          cwd: this.deployments.clusterRoot, env: this.deployments.controllerEnv(),
          context: Number(context) || undefined, parallel: Number(effective.PARALLEL ?? tuning.parallel ?? row.modelCapabilities?.parallel) || undefined,
          poolTokens: effective.POOL_TOKENS === undefined ? tuning.poolTokens : Number(effective.POOL_TOKENS),
          defaultMaxTokens: effective.MAX_TOKENS === undefined ? undefined : Number(effective.MAX_TOKENS),
          thinking: effective.THINKING, vision: effective.VISION,
          reasoningEffort: effective.REASONING_EFFORT ?? tuning.reasoningEffort,
          contextMode,
        }
      },
    }
    this.recipeIdentities.set(control, recipeIdentity(recipe))
    return recipe
  }

  controllerArgv(row, source, action = 'start') {
    return this.deployments.controllerArgv(row, source, action)
  }

  saved(row, state = this.store?.value) {
    const profiles = state?.deploymentLaunchProfiles
    return Object.hasOwn(profiles ?? {}, row.id) ? profiles[row.id] : {}
  }

  presetBinding(row, identity) {
    return hash([this.deployments.planPath, row, identity])
  }

  presets(row, recipe) {
    return presetSummaries(this.saved(row), recipe && this.presetBinding(row, recipeIdentity(recipe)))
  }

  // Reuse the very same status/dry-run cache entries as the card. No extra
  // controller or helper invocation is needed to check preset compatibility.
  async cardPresets(row, { pair, control, superseded }) {
    if (!this.saved(row).presets?.length) return []
    const source = row.launchRecipe ? pair : control
    if (!superseded && !row.launchRecipe && control.data?.launchTuning && !this.recipeIdentities.has(control)) {
      try { await this.recipe(row, { control }) } catch { /* Unverifiable recipes cannot start. */ }
    }
    const identity = !superseded && this.recipeIdentities.get(source)
    return presetSummaries(this.saved(row), identity ? this.presetBinding(row, identity) : 'unavailable')
  }

  activeSelection(row, pair) {
    const job = this.jobs.get(row.id)
    if (!job?.selection || job.selection.row !== hash(row) ||
        !(job.status === 'starting' || job.status === 'running' && pair?.status === 'running')) return null
    return job.selection
  }

  activePreset(row, pair, summaries) {
    const selected = this.activeSelection(row, pair)
    if (!selected?.name) return null
    return summaries.find(item => !item.stale && item.name === selected.name && item.updatedAt === selected.updatedAt)?.name ?? null
  }

  // NinferManager calls this on its per-start clone, including on a later
  // reconnect. Named and automatic launches must not change saved defaults.
  applyServingPreset(model) {
    const job = this.jobs.get(model.deploymentId)
    if (job?.status === 'starting' && job.selection && !job.selection.serving) throw error('部署正在启动。', 'DEPLOYMENT_LAUNCH_BUSY')
    if (!job?.selection?.serving || !['starting', 'running'].includes(job.status)) return false
    if (job.modelId !== model.id || !matchesDeploymentService({ endpoint: job.endpoint, remoteModelId: job.served }, model) ||
        hash(this.deployments.plan().models.find(row => row.id === model.deploymentId) ?? null) !== job.selection.row) throw changed()
    const { options, ...metadata } = structuredClone(job.selection.serving)
    Object.assign(model, metadata, { options: job.selection.auto ? options : { ...model.options, ...options } })
    return true
  }

  revision(row, saved, recipe) {
    return hash({
      row, rankSpec: recipe?.spec,
      values: sortedObject(saved.values ?? {}), extraArgs: saved.extraArgs ?? [], laneContexts: saved.laneContexts ?? [],
      defaults: sortedObject(recipe?.defaults ?? {}), source: recipe?.sourceFingerprint,
    })
  }

  editableOptions(row, recipe, saved = this.saved(row)) {
    const fields = normalizeFields(recipe.fields).filter(field => publicRecipeField(field.key))
    const publicValues = values => Object.fromEntries(fields.filter(field => Object.hasOwn(values, field.key))
      .map(field => [field.key, values[field.key]]))
    return {
      id: row.id, editable: true, fields, extraArgFlags: (recipe.extraArgFlags ?? []).filter(publicRecipeField),
      defaults: publicValues(recipe.defaults), modelDefaults: deploymentRecipeDefaults(row, recipe),
      values: publicValues({ ...recipe.defaults, ...saved.values }), extraArgs: saved.extraArgs ?? [], laneContexts: saved.laneContexts ?? [],
      revision: this.revision(row, saved, recipe), job: this.status(row.id), presets: this.presets(row, recipe),
    }
  }

  async controllerOptions(row, signal) {
    signal?.throwIfAborted()
    const control = await this.deployments.controllerPlan(row)
    signal?.throwIfAborted()
    if (!control.ok) throw error(control.error ?? '部署控制器未提供命令预览。', 'CONTROLLER_BINDING_UNAVAILABLE')
    const values = control.data.recipeEnvironment ?? {}
    const fields = Object.entries(values).map(([key]) => ({ key, label: key, type: 'string', group: '控制器配方', readonly: true }))
    const ranks = rankCommands(row, control.data, managedRankSpec(row, control.data))
    const argv = this.controllerArgv(row, control.source)
    return {
      id: row.id, editable: false, fields, values, extraArgs: [], laneContexts: [], revision: this.revision(row, {}), presets: [],
      command: formatLaunchScript(argv), ranks,
      warnings: control.data.requiresLiveFabricProbe ? ['网卡、GID 与链路参数由控制器在启动时探测。'] : [],
    }
  }

  draft(row, recipe, body, saved) {
    if (typeof body.revision !== 'string' || body.revision !== this.revision(row, saved, recipe)) {
      throw error('部署配置已更新，请重新读取后再编辑。', 'DEPLOYMENT_LAUNCH_CHANGED')
    }
    if (!isObject(body.values) || !Array.isArray(body.extraArgs) || !Array.isArray(body.laneContexts)) {
      throw error('需要有效的参数表、附加参数与逐路上下文。', 'INVALID_DEPLOYMENT_LAUNCH', 400)
    }
    const fields = new Map(recipe.fields.map(field => [field.key, field]))
    const values = {}
    for (const [key, value] of Object.entries(body.values)) {
      const field = fields.get(key)
      if (!field) throw error(`配方未定义参数 ${key}。`, 'INVALID_DEPLOYMENT_LAUNCH', 400)
      if (field.readOnly || field.readonly) {
        if (!Object.is(value, recipe.defaults[key])) throw error(`${key} 由当前部署绑定。`, 'INVALID_DEPLOYMENT_LAUNCH', 400)
        continue
      }
      if (!Object.is(value, recipe.defaults[key])) values[key] = value
    }
    const config = { values: sortedObject(values), extraArgs: [...body.extraArgs], laneContexts: [...body.laneContexts] }
    const compiled = this.compile(recipe, config)
    return { config, compiled }
  }

  compile(recipe, config = {}, auto = false) {
    const compiled = recipe.compile(config.values ?? {}, config.extraArgs ?? [], auto)
    if (recipe.spec) compiled.rankSpec = recipe.spec
    // Adapters differ only in the switch that selects a dry run. Do not allow
    // the preview to substitute a different program, profile or argument list.
    const preview = [...compiled.previewArgv]
    const mode = preview.findIndex((arg, index) => arg !== compiled.argv[index])
    if (compiled.kind === 'controller' && preview[mode] === '--dry-run') preview.splice(mode, 1)
    else if (preview[mode] === '--preview') preview[mode] = '--start'
    else if (preview[mode] === 'preview') preview[mode] = 'start'
    else throw invalidReport()
    if (hash(preview) !== hash(compiled.argv)) throw invalidReport()
    const lanes = config.laneContexts ?? []
    const problem = laneContextProblem(lanes, { context: compiled.context, parallel: compiled.parallel, poolTokens: compiled.poolTokens })
    if (problem) throw error(problem, 'DEPLOYMENT_LANE_CONTEXT', 400)
    if (lanes.length && lanes.length !== compiled.parallel) {
      throw error(`此配方启动 ${compiled.parallel} 路并发，请为每一路配置上下文，或清空以使用引擎默认。`, 'DEPLOYMENT_LANE_CONTEXT', 400)
    }
    return compiled
  }

  fingerprint(row, compiled, config) {
    return hash({ row, argv: compiled.argv, cwd: compiled.cwd, rankSpec: compiled.rankSpec, laneContexts: config.laneContexts ?? [] })
  }

  async preview(row, compiled, config, revision, signal, { remember = true, forStart = false, named = false, inspect } = {}) {
    if (remember) this.previews.delete(row.id)
    signal?.throwIfAborted()
    const [program, ...args] = compiled.previewArgv
    let output
    try {
      output = await this.deployments.exec(program, args, {
        cwd: compiled.cwd, env: compiled.env, signal, timeout: 45000, maxBuffer: 768 * 1024,
      })
    } catch {
      signal?.throwIfAborted()
      throw error('部署配方预检未通过，请检查启动参数和各节点状态。', 'DEPLOYMENT_PREVIEW_FAILED', 400)
    }
    signal?.throwIfAborted()
    let plan
    try { plan = JSON.parse(output.stdout) }
    catch { throw invalidReport() }
    if (!isObject(plan) || compiled.kind === 'controller' && (plan.dryRun !== true || plan.modelId !== row.id ||
      plan.repo !== row.repo || plan.revision !== row.revision)) throw invalidReport()
    const spec = compiled.rankSpec ?? managedRankSpec(row)
    const ranks = rankCommands(row, plan, spec)
    const warnings = Array.isArray(plan.warnings) ? plan.warnings.filter(message => typeof message === 'string') : []
    if ((named || forStart || row.launchRecipe?.kind === RECIPE_KIND) && failedPreflight(row, plan) ||
        controllerBlocked(plan, compiled.kind === 'controller' && compiled.argv.includes('--provision-if-needed')) ||
        plan.cleanupRequired === true || plan.downloadComplete === false) {
      const message = '部署控制器尚未确认当前配置的启动条件。'
      if (forStart) throw error(message, 'DEPLOYMENT_LAUNCH_BLOCKED')
      warnings.push(message)
    }
    if (plan.requiresLiveFabricProbe) warnings.push('网卡、GID 与链路参数由控制器在启动时探测。')
    if (plan.assets?.mode === 'prepare-before-stop') warnings.push('应用此容量和参数组合时，会先准备并校验各节点运行资产。')
    const intent = this.fingerprint(row, compiled, config)
    const fingerprint = hash({ intent, revision, ranks })
    inspect?.(plan)
    if (remember) this.previews.set(row.id, { fingerprint, revision, intent })
    return {
      id: row.id, revision, command: formatLaunchScript(compiled.argv), fingerprint, ranks, warnings,
    }
  }

  // Only a pinned, priced TP2 adapter can give us a cold-start budget. Older
  // unpriced recipes still have to pass their own strict dry-run and lifecycle.
  async miaAdmission(row, recipe, saved, compiled, signal, result) {
    if (row.launchRecipe?.kind !== RECIPE_KIND || recipe.defaults.MIN_AVAIL_GIB === undefined) return
    signal?.throwIfAborted()
    const { deployments } = this, { manager, catalog } = deployments, spec = managedRankSpec(row)
    const plan = deployments.plan(), binding = catalog?.binding(plan, row)
    if (!spec?.nodeIds || new Set(spec.nodeIds).size !== 2 || binding?.problem || !binding?.profile?.enabled || binding.node?.enabled === false) {
      throw blocked('请先核对部署的双机绑定，并登记、启用对应的端点模型和节点。')
    }
    const path = plan.modelUpgradeTargets?.[row.id]?.runtimeInstallRecord
    const installation = deployments.record(path)
    const key = (manifest, receipt) => hash([manifest, receipt, manager.config.nodes ?? [],
      deployments.activityKey(row.id), catalog.binding(manifest, row).catalogRevision])
    const original = key(plan, installation)
    const assertCurrent = () => {
      signal?.throwIfAborted()
      if (original !== key(deployments.plan(), deployments.record(path))) throw changed()
    }
    const pair = await this.pairStatus(row, { force: true, spec })
    assertCurrent()
    if (!['stopped', 'running'].includes(pair.status)) throw error('请先确认所有 Rank 的状态和归属。', 'DEPLOYMENT_RECIPE_STOP_REQUIRED')
    const budget = await planMiaLaunch({ manager, plan, row, recipe, spec, pair, saved, compiled, installation, signal }, result)
    assertCurrent()
    return { ...budget, assertCurrent, pair: hash(pair) }
  }

  async reviewStart(row, recipe, saved, compiled, revision, signal, { named = false, result = { reasons: [], warnings: [] } } = {}) {
    if (recipe.blocked) throw blocked('部署控制器尚未确认当前配置的启动条件。')
    try {
      const admission = await this.miaAdmission(row, recipe, saved, compiled, signal, result)
      const review = await this.preview(row, compiled, saved, revision, signal, { remember: false, forStart: true, named,
        inspect: report => {
          admission?.inspect(report)
          if (report.assets?.mode === 'prepare-before-stop') result.warnings.push('首次启动需准备并校验运行资产，可能耗时较长。')
          if (report.requiresLiveFabricProbe) result.warnings.push('控制器会在启动时核验各节点的网络链路。')
        } })
      admission?.assertCurrent()
      return { review, admission }
    } catch (failure) {
      signal?.throwIfAborted()
      if (failure instanceof AutoBlock) throw blocked(failure.message)
      throw failure
    }
  }

  async action(body, signal, { onCommit } = {}) {
    body = validateRequest(body)
    const catalog = this.deployments.catalog
    const edit = () => this.edit(body, signal, onCommit)
    return catalog ? catalog.run(body.id, 'launch', edit) : edit()
  }

  async edit(body, signal, onCommit) {
    signal?.throwIfAborted()
    const plan = this.deployments.plan(), row = plan.models.find(model => model.id === body.id)
    if (row && body.action.endsWith('-auto')) return this.autoAction(plan, row, body.action === 'start-auto', signal, onCommit)
    if (!row || !this.supports(row)) throw error('该部署没有可用的启动配方。', 'DEPLOYMENT_RECIPE_NOT_FOUND', 404)
    const named = body.action.endsWith('-preset')
    if (named) { signal?.throwIfAborted(); this.assertIdle(row) }
    const recipe = await this.recipe(row, { force: named || body.action === 'start' })
    if (!recipe || recipe.fixed) {
      if (body.action === 'options') return this.controllerOptions(row, signal)
      throw error('此控制器使用固定的已验证启动配置。', 'DEPLOYMENT_RECIPE_READ_ONLY')
    }
    const saved = this.saved(row)
    if (body.action === 'options') return this.editableOptions(row, recipe, saved)
    this.assertIdle(row)
    if (named) return this.presetAction(plan, row, recipe, saved, body, signal, onCommit)
    if (body.action === 'start') return this.start(row, recipe, saved, body.fingerprint, signal, { onCommit })
    const { config, compiled } = this.draft(row, recipe, body, saved)
    if (body.action === 'preview') return this.preview(row, compiled, config, body.revision, signal)
    if (compiled.kind === 'controller') await this.preview(row, compiled, config, body.revision, signal)
    if (body.revision !== this.revision(row, this.saved(row), recipe) || this.busy(row.id)) {
      throw error('部署配置已更新，请重新读取后再编辑。', 'DEPLOYMENT_LAUNCH_CHANGED')
    }
    this.store.update(state => {
      state.deploymentLaunchProfiles = { ...state.deploymentLaunchProfiles, [row.id]: { ...this.saved(row, state), ...config } }
    })
    this.previews.delete(row.id)
    return this.editableOptions(row, recipe, config)
  }

  async autoAction(plan, row, start, signal, onCommit) {
    const { id } = row, { manager, catalog } = this.deployments
    const result = { id, mode: 'auto', supported: true, backend: row.backendId === 'tensorfold' || row.launchRecipe ? 'tensorfold' : 'controller',
      values: {}, reasons: [], warnings: [] }
    const unsupported = () => {
      result.supported = false
      throw new AutoBlock('控制器没有可核验的逐节点容量计划，请选择手动配置或已保存的预设。')
    }
    try {
      signal?.throwIfAborted()
      this.assertIdle(row)
      if (!this.supports(row)) unsupported()
      const saved = this.saved(row), binding = catalog.binding(plan, row)
      const installPath = plan.modelUpgradeTargets?.[id]?.runtimeInstallRecord
      const installation = this.deployments.record(installPath)
      const before = { plan: hash(plan), original: hash(saved), catalogRevision: binding.catalogRevision,
        activity: this.deployments.activityKey(id), nodes: hash(manager.config.nodes ?? []), installation: hash(installation) }
      const current = await this.deployments.model(row, plan, { force: true })
      signal?.throwIfAborted()
      const control = row.launchRecipe ? null : await this.deployments.controllerPlan(row, { plan })
      if (control && !control.ok) throw new AutoBlock('无法读取当前部署控制器的预检结果，请检查安装及配方绑定。')
      const dry = control?.data ?? {}, spec = managedRankSpec(row, dry)
      const mode = deploymentAutoMode(row, spec, dry)
      if (!mode) unsupported()
      const { profile } = binding
      if (binding.problem || !profile?.enabled || binding.node?.enabled === false) {
        throw new AutoBlock('请先核对部署绑定，并登记、启用对应的端点模型和节点。')
      }
      if (current.pair?.status !== 'stopped' || current.live.endpointHealthy) {
        throw error('请先确认服务、全部 Rank 和视觉服务均已停止；自动模式不会重启它们。', 'DEPLOYMENT_RECIPE_STOP_REQUIRED')
      }
      before.ranks = hash(current.pair)
      if (!current.actions.includes('start')) {
        const blocker = current.actionBlockers.find(item => item.action === 'start')
        throw new AutoBlock(blocker?.code === 'CONTROLLER_BINDING_UNAVAILABLE' ? '部署控制器未确认配方和镜像绑定。' :
          blocker?.message ?? '当前部署尚不可启动。')
      }
      const runtime = manager.runtime?.get(profile.id)
      if (runtime && (runtime.inflight || runtime.startup || runtime.child || runtime.remotePID || !['stopped', 'error'].includes(runtime.status))) {
        throw new AutoBlock('已登记模型仍在运行或处理请求，请先停止模型。')
      }
      const recipe = await this.recipe(row, { control })
      if (!recipe || recipe.fixed || recipe.blocked) throw new AutoBlock('当前控制器未通过启动条件检查，请检查配方与节点状态。')
      before.binding = this.presetBinding(row, recipeIdentity(recipe))
      const revision = this.revision(row, saved, recipe)
      const selected = await planDeploymentAuto({ manager, plan, row, profile, recipe, saved, spec, pair: current.pair, image: current.runtime.imageId,
        mode, dry, installation, signal }, result, async values => {
        const config = { values, extraArgs: [], laneContexts: [] }
        validatePresetDraft(normalizeFields(recipe.fields), config)
        const compiled = this.compile(recipe, config, true)
        let report
        const review = await this.preview(row, compiled, config, revision, signal,
          { remember: false, forStart: true, named: true, inspect: data => { report = data } })
        return { config, compiled, review, report }
      })
      signal?.throwIfAborted()
      if (hash(this.deployments.plan()) !== before.plan || catalog.binding(plan, row).catalogRevision !== before.catalogRevision ||
          this.deployments.activityKey(id) !== before.activity || hash(manager.config.nodes ?? []) !== before.nodes ||
          hash(this.deployments.record(installPath)) !== before.installation) throw changed()
      if (!start) return result
      // Never consume a client preview, a stored script or another selection.
      // The normal launch path will freshly check ownership and recipe identity.
      const selection = { auto: true, row: hash(row), model: hash(profile) }
      const status = await this.launchReviewed(row, recipe, selected.config, selected.compiled, selected.review, signal,
        { selection, before, admission: { recheck: selected.recheck }, onCommit })
      return { ...status, plan: result }
    } catch (failure) {
      signal?.throwIfAborted()
      const known = ['DEPLOYMENT_LAUNCH_CHANGED', 'DEPLOYMENT_LAUNCH_BUSY', 'DEPLOYMENT_RECIPE_STOP_REQUIRED',
        'DEPLOYMENT_MODEL_NOT_REGISTERED', 'MODEL_BUSY', 'DEPLOYMENT_RECIPE_SPAWN_FAILED'].includes(failure?.code)
      const message = failure instanceof AutoBlock || known ? failure.message : '自动启动预检未通过，请核对配方、运行资产与各节点内存。'
      if (start) throw error(message, known ? failure.code : 'DEPLOYMENT_LAUNCH_BLOCKED', known ? failure.status : 409)
      return { ...result, blocked: message }
    }
  }

  async presetAction(plan, row, recipe, saved, body, signal, onCommit) {
    signal?.throwIfAborted()
    const { id, action } = body
    const binding = this.presetBinding(row, recipeIdentity(recipe))
    const revision = this.revision(row, saved, recipe)
    const selected = selectedPreset(saved, body)
    const original = hash(saved)
    if (hash(plan) !== hash(this.deployments.plan())) throw changed()
    let next
    if (action !== 'delete-preset') {
      const saving = action === 'save-preset'
      if (!saving && selected.binding !== binding) throw changed()
      const input = saving ? body : { ...selected, revision }
      validatePresetDraft(normalizeFields(recipe.fields), input)
      const { config, compiled } = this.draft(row, recipe, input, saved)
      if (action === 'load-preset') {
        const { defaults, presets } = this.editableOptions(row, recipe, saved)
        return { id, ...config, values: { ...defaults, ...config.values }, presets, revision }
      }
      if (action === 'start-preset' || action === 'preview-preset') {
        const previewOnly = action === 'preview-preset', result = presetPlan(id, compiled)
        const preset = { name: body.name, updatedAt: body.updatedAt, restart: body.restart, row: hash(row) }
        const before = { binding, original, plan: hash(plan), activity: this.deployments.activityKey?.(id),
          catalogRevision: this.deployments.catalog?.binding(plan, row).catalogRevision }
        try {
          const { review, admission } = await this.reviewStart(row, recipe, config, compiled, revision, signal, { named: true, result })
          return await this.launchReviewed(row, recipe, config, compiled, review, signal,
            { selection: preset, before, admission, onCommit, preview: previewOnly ? result : undefined })
        } catch (failure) {
          signal?.throwIfAborted()
          if (!previewOnly || !['DEPLOYMENT_LAUNCH_BLOCKED', 'DEPLOYMENT_PREVIEW_FAILED', 'DEPLOYMENT_RECIPE_STOP_REQUIRED',
            'DEPLOYMENT_MODEL_NOT_REGISTERED', 'MODEL_BUSY', 'DEPLOYMENT_LAUNCH_BUSY'].includes(failure?.code)) throw failure
          return { ...result, blocked: safeLaunchMessage(failure.message) ?? '预设未通过启动条件检查，请核对配方、各节点状态和模型登记。' }
        }
      }
      if (compiled.kind === 'controller') {
        await this.preview(row, compiled, config, revision, signal, { remember: false, named: true })
        const current = await this.recipe(row, { force: true })
        if (!current || this.revision(row, saved, current) !== revision || this.presetBinding(row, recipeIdentity(current)) !== binding) throw changed()
      }
      next = { ...config, capacity: presetCapacity(compiled) }
    }
    signal?.throwIfAborted()
    this.assertIdle(row)
    if (hash(plan) !== hash(this.deployments.plan())) throw changed()
    this.store.update(state => {
      const profile = this.saved(row, state)
      if (hash(profile) !== original) throw changed()
      changePreset(profile, body, binding, next)
      state.deploymentLaunchProfiles = { ...state.deploymentLaunchProfiles, [id]: profile }
    })
    this.deployments.manager.emit?.('change')
    return { id, presets: this.presets(row, recipe), ok: true }
  }

  assertIdle(row) {
    this.deployments.catalog?.assertActive(row.id)
    if (this.busy(row.id)) throw error('部署正在启停。', 'DEPLOYMENT_LAUNCH_BUSY')
  }

  boundModels(row) {
    return this.deployments.manager.config.models.filter(model => matchesDeploymentService(row, model))
  }

  assertNoInference(row) {
    const manager = this.deployments.manager
    if (this.boundModels(row).some(model => manager.entry(model.id).inflight)) {
      throw error('此部署仍在处理请求，请等请求完成后再启停。', 'MODEL_BUSY')
    }
  }

  async startSaved(row, signal, { onCommit } = {}) {
    signal?.throwIfAborted()
    this.assertIdle(row)
    const recipe = await this.recipe(row)
    if (!recipe) throw error('部署启动配方不可用。', 'DEPLOYMENT_RECIPE_UNAVAILABLE', 503)
    const saved = this.saved(row)
    const compiled = this.compile(recipe, saved)
    const { review, admission } = await this.reviewStart(row, recipe, saved, compiled, this.revision(row, saved, recipe), signal)
    return this.launchReviewed(row, recipe, saved, compiled, review, signal, { admission, onCommit })
  }

  async start(row, recipe, saved, fingerprint, signal, { onCommit } = {}) {
    this.assertIdle(row)
    const compiled = this.compile(recipe, saved)
    const reviewed = this.previews.get(row.id)
    if (!reviewed || reviewed.revision !== this.revision(row, this.saved(row), recipe) ||
      fingerprint !== reviewed.fingerprint || reviewed.intent !== this.fingerprint(row, compiled, saved)) {
      throw error('请先保存并预览将要启动的配置。', 'DEPLOYMENT_PREVIEW_REQUIRED')
    }
    // An interactive review can outlive changes in a controller's generated commands.
    const { review, admission } = await this.reviewStart(row, recipe, saved, compiled, reviewed.revision, signal)
    if (review.fingerprint !== fingerprint) throw error('各 Rank 启动命令已变化，请重新预览。', 'DEPLOYMENT_PREVIEW_REQUIRED')
    return this.launchReviewed(row, recipe, saved, compiled, reviewed, signal, { admission, onCommit })
  }

  async launchReviewed(row, recipe, saved, compiled, reviewed, signal, { selection, before, onCommit, admission, preview } = {}) {
    signal?.throwIfAborted()
    const spec = compiled.rankSpec ?? managedRankSpec(row)
    const plan = this.deployments.plan()
    const allowRecipeRestart = !selection || selection.restart === true || Boolean(preview)
    const current = this.deployments.model ? await this.deployments.model(row, plan, { force: true, allowRecipeRestart }) : null
    const pair = current ? current.pair : await this.pairStatus(row, { force: true, spec })
    signal?.throwIfAborted()
    // The installed TP2 adapter can safely prepare assets before restarting a fully running group.
    const restart = row.launchRecipe?.kind === RECIPE_KIND && pair?.status === 'running'
    if (!spec?.rankCount || current && current.rankCount !== spec.rankCount || !restart && pair?.status !== 'stopped' ||
        selection && !preview && restart !== allowRecipeRestart) {
      throw error('请先确认所有 Rank 均已停止，再应用新的配方配置。', 'DEPLOYMENT_RECIPE_STOP_REQUIRED')
    }
    if (current && !current.actions.includes('start')) {
      const blocker = current.actionBlockers.find(item => item.action === 'start')
      const message = selection && blocker?.code === 'CONTROLLER_BINDING_UNAVAILABLE' ? '部署控制器未确认当前配方绑定。' : blocker?.message
      throw error(message ?? '当前部署尚不可启动。', 'DEPLOYMENT_LAUNCH_BLOCKED')
    }
    if (admission?.pair && admission.pair !== hash(pair)) throw changed()
    if (admission && !preview) {
      try { await admission.recheck() }
      catch (failure) {
        signal?.throwIfAborted()
        if (failure instanceof AutoBlock && !selection?.auto) throw blocked(failure.message)
        throw failure
      }
    }
    signal?.throwIfAborted()
    if (selection || admission) {
      // Re-read the operator binding after asynchronous dry-run and ownership
      // checks. Never use a changed file, registration or replacement snapshot.
      const fresh = await this.recipe(row, { force: true })
      admission?.assertCurrent?.()
      const profile = this.saved(row), selected = !selection || selection.auto ? saved : selectedPreset(profile, selection)
      const binding = this.deployments.catalog?.binding(plan, row)
      if (selection?.auto && (hash(pair) !== before.ranks || recipe.autoAdmission !== fresh?.autoAdmission ||
          hash(this.deployments.manager.config.nodes ?? []) !== before.nodes ||
          hash(this.deployments.record(plan.modelUpgradeTargets?.[row.id]?.runtimeInstallRecord)) !== before.installation)) throw changed()
      if (!fresh || fresh.fixed || fresh.blocked || binding?.problem || selection && (binding?.catalogRevision !== before.catalogRevision ||
          this.deployments.activityKey?.(row.id) !== before.activity || hash(plan) !== before.plan || hash(profile) !== before.original ||
          this.presetBinding(row, recipeIdentity(fresh)) !== before.binding) || this.revision(row, profile, fresh) !== reviewed.revision ||
          this.fingerprint(row, this.compile(fresh, selected, selection?.auto), selected) !== this.fingerprint(row, compiled, saved)) throw changed()
      if (compiled.kind === 'controller') this.controllerArgv(row, fresh.controllerSource)
    }
    signal?.throwIfAborted()
    this.assertIdle(row)
    const latest = this.deployments.plan()
    if (hash(plan) !== hash(latest) || hash(latest.models.find(model => model.id === row.id) ?? null) !== hash(row) ||
        reviewed.revision !== this.revision(row, this.saved(row), recipe) ||
        current && compiled.kind === 'controller' && current.runtime.controllerSource !== compiled.argv[2]) {
      throw error('部署配置已更新，请重新预览。', 'DEPLOYMENT_LAUNCH_CHANGED')
    }
    const model = this.boundModels(row).find(item => item.deploymentId === row.id)
    if ((compiled.kind !== 'controller' || selection?.auto) && !model?.enabled || selection && model?.enabled === false) {
      throw error('请先登记并启用此部署的 LocalInfer 模型。', 'DEPLOYMENT_MODEL_NOT_REGISTERED')
    }
    if ((selection || admission) && (this.deployments.manager.closed || this.deployments.children?.has(row.id) || this.boundModels(row).some(item => {
      const state = preview ? this.deployments.manager.runtime?.get(item.id) ?? {} : this.deployments.manager.entry(item.id)
      return state.startup || state.child || state.remotePID || this.deployments.manager.conversions?.has(item.id) ||
        state.status && !['stopped', 'error'].includes(state.status) && (selection?.auto || state.status !== 'running')
    }))) throw error('部署或模型仍有操作正在进行。', 'DEPLOYMENT_LAUNCH_BUSY')
    if (preview) {
      if (this.boundModels(row).some(item => this.deployments.manager.runtime?.get(item.id)?.inflight)) throw error('此部署仍在处理请求。', 'MODEL_BUSY')
      return preview
    }
    this.assertNoInference(row)
    const job = { modelId: model?.id ?? null, operation: 'start', status: 'starting', fingerprint: reviewed.fingerprint,
      capacity: launchCapacity(compiled), selection }
    const root = row.launchRecipe?.kind === RECIPE_KIND && recipe.protectedExecutable &&
      recipe.protectedExecutable === join(compiled.cwd, 'launch_localinfer.sh') && compiled.argv[1] === recipe.protectedExecutable
      ? join(compiled.cwd, 'runtime', 'localinfer-launches') : undefined
    return this.spawnJob(row, compiled, job, () => this.finish(row, job.modelId, saved, compiled, job), { root, signal, onCommit })
  }

  async stop(row, signal, spec = managedRankSpec(row), { onCommit } = {}) {
    this.assertIdle(row)
    const { stopArgv: argv, cwd, env } = await this.pairCommands(row)
    signal?.throwIfAborted()
    this.assertIdle(row)
    this.assertNoInference(row)
    const job = { operation: 'stop', status: 'stopping' }
    return this.spawnJob(row, { argv, cwd, env }, job, async code => {
      const pair = await this.pairStatus(row, { force: true, spec })
      if (code !== 0) throw error('停止部署失败，请核对各 Rank 的状态和归属。')
      if (pair.status !== 'stopped') throw error('未确认所有 Rank 均已停止，请检查部署状态。')
      this.deployments.exit?.release(row.id)
      const manager = this.deployments.manager
      if (manager.closed) return
      for (const model of this.boundModels(row)) await manager.stop(model.id)
      await manager.cluster?.probe('deployment-' + row.id).catch(() => {})
      job.status = 'stopped'
    }, { signal, onCommit })
  }

  spawnJob(row, command, job, finish, { root, signal, onCommit } = {}) {
    signal?.throwIfAborted()
    if (this.deployments.exit?.closed || this.deployments.manager.closed) throw changed()
    const status = job.status
    const logKind = job.operation === 'stop' ? 'stop' : 'launch'
    const log = join(this.deployments.stateRoot, `${row.id}-recipe-${logKind}.log`)
    if (this.deployments.ensureStateRoot) this.deployments.ensureStateRoot()
    else mkdirSync(dirname(log), { recursive: true, mode: 0o700 })
    const descriptor = openSync(log, constants.O_WRONLY | constants.O_CREAT |
      (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK, 0o600)
    const [program, ...args] = command.argv
    let child, pinned, path
    try {
      pinned = fstatSync(descriptor)
      path = join(realpathSync(dirname(log)), `${row.id}-recipe-${logKind}.log`)
      if (!pinned.isFile() || pinned.nlink !== 1 || realpathSync(log) !== path) throw error('部署日志不是受信的独立文件。')
      ftruncateSync(descriptor)
      signal?.throwIfAborted()
      onCommit?.()
      Object.assign(job, { id: row.id, startedAt: new Date().toISOString(),
        endpoint: deploymentEndpoint(row), served: row.remoteModelId ?? row.id })
      setLaunchPhase(job, job.operation === 'stop' ? 'stopping' : 'preflight', job.startedAt)
      this.jobs.set(row.id, job)
      this.rankChecks.delete(row.id)
      const options = { cwd: command.cwd, env: command.env, stdio: ['ignore', descriptor, descriptor], detached: true }
      child = job.operation === 'start' && this.spawn === spawn && this.deployments.exit?.supports(row)
        ? this.deployments.exit.start(row, command.argv, options)
        : this.spawn(program, args, options)
    } catch (failure) {
      if (!job.id) throw failure
      const problem = error('无法执行部署进程。', 'DEPLOYMENT_RECIPE_SPAWN_FAILED', 502)
      this.failJob(job, problem)
      throw problem
    } finally { closeSync(descriptor) }
    child.unref()
    const end = watchLaunch(job, { log: path, pinned, root, poolTokens: command.poolTokens,
      active: () => !this.deployments.manager.closed && this.jobs.get(row.id) === job })
    child.once('exit', code => {
      this.rankChecks.delete(row.id)
      const failed = code !== 0 && job.operation === 'start'
      const diagnostic = end(failed)
      if (failed) {
        delete job.selection
        diagnostic.then(message => this.failJob(job, error(message)))
        return
      }
      if (job.operation === 'start') setLaunchPhase(job, 'health')
      Promise.resolve(finish(code)).then(() => {
        job.completedAt = new Date().toISOString()
        if (job.status === 'running' || job.status === 'stopped') setLaunchPhase(job, job.status === 'running' ? 'ready' : 'stopped', job.completedAt)
      }).catch(failure => this.failJob(job, failure))
    })
    return new Promise((resolve, reject) => {
      child.once('spawn', () => {
        this.previews.delete(row.id)
        resolve({ ok: true, id: row.id, status })
      })
      child.once('error', () => {
        end(false)
        const problem = error('无法执行部署进程。', 'DEPLOYMENT_RECIPE_SPAWN_FAILED', 502)
        this.failJob(job, problem)
        reject(problem)
      })
    })
  }

  failJob(job, failure) {
    job.status = 'error'
    job.error = safeLaunchMessage(failure?.message) ?? (job.operation === 'stop'
      ? '停止部署失败，请核对各 Rank 的状态和归属。' : '部署启动失败，请检查控制器日志和模型绑定。')
    job.completedAt = new Date().toISOString()
    setLaunchPhase(job, 'failed', job.completedAt)
    this.deployments.manager.log(job.modelId ?? null, job.error)
  }

  async finish(row, modelId, saved, compiled, job) {
    const manager = this.deployments.manager
    if (manager.closed) return
    const model = modelId ? manager.model(modelId) : manager.config.models.find(item => item.deploymentId === row.id)
    const expectedModel = row.remoteModelId ?? row.id
    if (!model || model.deploymentId !== row.id || !matchesDeploymentService(row, model) ||
        job.selection?.auto && hash(model) !== job.selection.model) {
      throw error('启动后 LocalInfer 的端点绑定与配方不一致。', 'DEPLOYMENT_LAUNCH_CHANGED')
    }
    const launchSettings = compiled.kind === 'controller' ? this.deployments.controllerLaunchSettings(row, job.startedAt) : undefined
    const launched = { ...compiled, ...launchSettings }
    const verified = await manager.discoverEndpoint(model)
    const pair = await this.pairStatus(row, { force: true, spec: compiled.rankSpec ?? managedRankSpec(row) })
    if (pair.status !== 'running') throw error('启动后未能核验所有 Rank 都在运行。')
    const advertised = verified?.models?.find(item => item.id === expectedModel)
    if (job.selection?.auto) {
      if (!advertised || hash(manager.model(model.id)) !== job.selection.model ||
          compiled.kind !== 'controller' && compiled.vision && pair.sidecar?.status !== 'running') throw changed()
      if (compiled.contextMode === 'auto') {
        const fitted = launchSettings?.context ?? advertised.contextWindow
        if (!Number.isSafeInteger(fitted) || fitted < 1 || fitted > compiled.context || advertised.contextWindow > fitted) throw changed()
        launched.context = Math.min(fitted, advertised.contextWindow ?? Infinity)
        launched.defaultMaxTokens = Math.min(launched.context, compiled.defaultMaxTokens)
      }
    }
    const apply = registered => {
      if (!registered || registered.deploymentId !== row.id || !matchesDeploymentService(row, registered)) {
        throw error('启动期间模型的端点绑定已更新。', 'DEPLOYMENT_LAUNCH_CHANGED')
      }
      registered.enabled = true
      const applied = applyDeploymentModelDefaults(registered, row, deploymentRecipeDefaults(row), {
        advertised, launched, keepPreferences: Boolean(registered.deploymentReasoningCustomized),
      })
      if (!applied) {
        registered.options ??= {}
        if (launched.context) registered.options.context = registered.contextWindow = launched.context
        if (launched.parallel) registered.options.parallel = launched.parallel
        if (launched.poolTokens !== undefined) registered.options['pool-tokens'] = launched.poolTokens
        if (launched.defaultMaxTokens !== undefined) registered.options['default-max-tokens'] = launched.defaultMaxTokens
      }
      const lanes = saved.laneContexts ?? []
      // Auto may have fitted a smaller per-request window than the preview's ceiling.
      registered.laneContexts = launched.contextMode === 'auto' && registered.contextWindow
        ? lanes.map(limit => Math.min(limit, registered.contextWindow)) : [...lanes]
    }
    if (job.selection) {
      const registered = manager.model(model.id)
      if (registered.enabled === false || hash(this.deployments.plan().models.find(item => item.id === row.id) ?? null) !== job.selection.row) throw changed()
      const runtime = structuredClone(registered)
      if (job.selection.auto) runtime.options = {}
      apply(runtime)
      const pick = (source, keys) => Object.fromEntries(keys.filter(key => Object.hasOwn(source, key)).map(key => [key, source[key]]))
      // Do not cache the full model, controller environment or argv on the job.
      job.modelId = model.id
      job.selection.serving = {
        ...pick(runtime, ['contextWindow', 'laneContexts', 'inputModalities', 'reasoningMode', 'reasoningEfforts',
          'defaultReasoningEffort', 'deploymentDefaultsVersion']),
        options: pick(runtime.options, ['context', 'parallel', 'pool-tokens', 'default-max-tokens']),
      }
      if (Number.isSafeInteger(compiled.defaultMaxTokens) && compiled.defaultMaxTokens > 0) {
        job.selection.serving.presetMaxOutputTokens = job.selection.auto
          ? Math.min(compiled.defaultMaxTokens, launched.context, runtime.contextWindow, runtime.options['default-max-tokens'])
          : compiled.defaultMaxTokens
      }
    } else manager.store.update(state => apply(state.models.find(item => item.id === model.id)))
    if (!job.selection?.auto) await manager.stop(model.id)
    else if (!['stopped', 'error'].includes(manager.entry(model.id).status)) throw changed()
    await manager.start(model.id)
    await manager.cluster?.probe(model.nodeId).catch(() => {})
    job.modelId = model.id
    job.status = 'running'
  }
}
