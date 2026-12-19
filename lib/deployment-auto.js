// Planning is an overlay on a pinned recipe, never a new source of executable
// arguments. Only the reviewed adapter may turn these typed values into argv.
import { capacityShortage } from './launch-progress.js'

const GiB = 2 ** 30, MiB = 2 ** 20
const positive = value => Number.isSafeInteger(value) && value > 0
const gate = value => Number.isFinite(value) && value > 0
const writable = field => field && !field.readOnly && !field.readonly
const fieldOf = (fields, key) => fields?.find(field => field.key === key)
const visionInputs = model => model?.inputModalities?.some(type => type === 'image' || type === 'video')
const gib = bytes => (bytes / GiB).toFixed(2)

// These messages are authored here. Controller stderr, commands, raw warnings
// (including Mia's sidecar command), hostnames and environment stay private.
export class AutoBlock extends Error {}
const requireFit = (ok, message) => { if (!ok) throw new AutoBlock(message) }

export function deploymentAutoMode(row, spec, dry = {}) {
  if (!spec?.rankCount || !spec.nodeIds || new Set(spec.nodeIds).size !== spec.rankCount) return null
  if (row.launchRecipe?.kind === 'mia-tensorfold-tp2') return 'mia'
  const tuning = dry.launchTuning
  if (dry.policy?.existingServicesStopped === true || !Array.isArray(tuning?.fields) || !gate(dry.requiredMemoryGiBPerNode) || !tuning.defaults ||
      !['CONTEXT', 'PARALLEL', 'MAX_TOKENS'].every(key => writable(fieldOf(tuning.fields, key)) &&
        positive(key === 'CONTEXT' && tuning.contextMode === 'auto' ? tuning.contextMax ?? tuning.context : tuning.defaults[key]))) return null
  if (tuning.contextMode === 'auto') return dry.policy?.automaticContextRefit === false ? null : 'native'
  return 'sized'
}

// Use the existing read-only node probe, not snapshot() or plan.topology's
// historical counters. Don't publish a catalog change, probe a serving API or
// query RPC worker state just to calculate a prospective launch.
async function measure({ manager, plan, spec, pair, signal, row, recipe }) {
  signal?.throwIfAborted()
  const { cluster } = manager
  const pinned = row.launchRecipe && plan.modelUpgradeTargets?.[row.id]?.rankPhysicalHosts
  const ranks = await Promise.all(spec.nodeIds.map(async (id, rank) => {
    const missing = `无法取得 Rank ${rank} 的实时可用内存，请检查节点连接和硬件探测。`
    let result
    try {
      const node = cluster.node(id)
      requireFit(node.id === id && node.enabled !== false && ['local', 'ssh'].includes(node.kind), missing)
      result = await cluster.probeNode(node.kind === 'local' ? node :
        { ...node, baseURL: '', apiKey: '', hardwareURL: '', rpcEndpoint: '' }, { signal })
    } catch { signal?.throwIfAborted(); throw new AutoBlock(missing) }
    signal?.throwIfAborted()
    const hw = result?.hardware, age = Date.now() - Date.parse(hw?.observedAt)
    requireFit(result?.health?.status === 'healthy' && Math.abs(age) <= 30000 &&
      positive(hw.memoryTotalBytes) && Number.isSafeInteger(hw.memoryAvailableBytes) && hw.memoryAvailableBytes >= 0 &&
      hw.memoryAvailableBytes <= hw.memoryTotalBytes, missing)
    requireFit(hw.memoryKind === 'unified', `Rank ${rank} 未确认使用统一内存，不能用主存代替显存估算；请手动配置。`)
    const placement = plan.topology?.nodes?.find(item => item.id === id)
    const aliases = [id, hw.hostname, ...(Array.isArray(placement?.aliases) ? placement.aliases : [])]
    const bound = row.launchRecipe && [recipe.defaults.HEAD_NODE, recipe.defaults.PEER_NODE][rank]
    requireFit(hw.hostname && (!placement?.hostname || placement.hostname === hw.hostname) && aliases.includes(pair.ranks[rank].host) &&
      (!bound || bound === hw.hostname) && (!pinned || pinned[rank] === hw.hostname) &&
      (!placement?.physicalNodeId || placement.physicalNodeId === hw.physicalNodeId),
      `Rank ${rank} 的实测主机与部署绑定不一致，请核对节点。`)
    return hw
  }))
  requireFit(new Set(ranks.map(hw => hw.physicalNodeId || hw.hostname)).size === ranks.length,
    '多个 Rank 指向同一物理节点，无法分别计算可用内存；请手动配置。')
  return { available: ranks.map(hw => hw.memoryAvailableBytes),
    observedAt: ranks.map(hw => new Date(Date.parse(hw.observedAt)).toISOString()) }
}

// Only publish measurements after every rank passed identity, freshness and
// unified-memory checks. Preserve precision for tiny shortfalls; never infer a
// number from a translated diagnostic or copy any controller/hardware object.
function recordMemory(result, { available, observedAt }, required, parts) {
  if (!required?.every(gate)) return
  result.memory = { kind: 'unified', source: parts ? 'mia' : 'controller', ranks: required.map((need, rank) => ({
    rank, observedAt: observedAt[rank], availableGiB: available[rank] / GiB, requiredGiB: need / GiB,
    shortfallGiB: Math.max(0, need - available[rank]) / GiB,
    ...(parts && { weightsGiB: parts.weightsGiB, reserveGiB: parts.reserveGiB, kvGiB: parts.kvGiB,
      prefillGiB: parts.prefillGiB, visionGiB: rank === 0 ? parts.visionGiB : 0 }),
  })) }
}

// Memory protections are the only saved overrides allowed to constrain Auto.
// They may tighten, but never weaken, a default or the adapter's own minimum.
function protections(recipe, saved) {
  const guards = {}
  for (const key of ['TENSORFOLD_MEMORY_RESERVE_GIB', 'MIN_AVAIL_GIB', 'FLOOR_GIB', 'FLOOR_HARD_GIB',
    'SERVE_DIP_GIB', 'MEMGUARD_GIB', 'MEMGUARD_HARD_GIB', 'POST_BOOT_GIB']) {
    const field = fieldOf(recipe.fields, key)
    if (!writable(field)) continue
    const original = recipe.defaults[key], override = saved.values?.[key]
    if (original === '' && (override === undefined || override === '')) continue
    const base = original === '' ? 0 : original
    requireFit(Number.isFinite(base) && (override === undefined || Number.isFinite(override)), '内存保护参数无效，请检查配方及已保存的保护阈值。')
    guards[key] = Math.max(base, field.min ?? 0, override ?? 0)
  }
  return guards
}

function candidates({ mode, row, recipe, profile, saved, dry }, available, result) {
  const d = recipe.defaults, native = mode === 'native', caps = row.modelCapabilities
  const guards = protections(recipe, saved)
  // An explicit controller reserve also changes its load-time watchdog. Keep
  // the installed watchdog unless a stricter threshold was actually requested.
  if (guards.TENSORFOLD_MEMORY_RESERVE_GIB === d.TENSORFOLD_MEMORY_RESERVE_GIB) delete guards.TENSORFOLD_MEMORY_RESERVE_GIB
  const limit = Math.min(native ? recipe.contextMax ?? dry.launchTuning.context : d.CONTEXT,
    caps?.contextWindow ?? Infinity, fieldOf(recipe.fields, 'CONTEXT')?.max ?? Infinity)
  const slots = Math.min(d.PARALLEL, caps?.parallel ?? Infinity, 4)
  const output = Math.min(d.MAX_TOKENS, caps?.defaultMaxTokens ?? Infinity, 131072)
  requireFit([limit, slots, output].every(positive), '当前配方缺少有效的上下文、并发或输出上限，请手动配置。')
  const vision = visionInputs(profile) || d.VISION === true
  const common = { ...guards, ...(writable(fieldOf(recipe.fields, 'VISION')) && { VISION: vision }) }
  requireFit(!vision || common.VISION || d.VISION === true, '当前配方无法满足已登记的图像或视频输入要求。')
  if (native) {
    requireFit(limit === (recipe.contextMax ?? dry.launchTuning.context), '原生自动窗口上限超出模型或配方范围，请手动指定较小的窗口。')
    const spare = Math.min(...available) / GiB - dry.requiredMemoryGiBPerNode
    result.reasons.push(`控制器原生自动适配：从 ${limit} token 上限起按各 Rank 内存调小窗口，最终容量以启动结果为准。`)
    return [{ values: { ...common, CONTEXT: 'auto', PARALLEL: Math.min(slots, spare < 2 ? 1 : spare < 4 ? 2 : 4),
      MAX_TOKENS: Math.min(output, Math.floor(limit / 2)) } }]
  }
  // A non-refitting controller must price every candidate itself. Do not use
  // the extended/YaRN ceiling when the plan declares a smaller native window.
  const ceiling = Math.min(limit, row.contextWindow ?? limit, 1048576)
  const floor = Math.min(ceiling, Math.max(32768, fieldOf(recipe.fields, 'CONTEXT').min ?? 1))
  result.reasons.push('按清单窗口和控制器逐档预检结果选择容量；只在所有节点均有足够内存时使用该档。')
  const options = []
  for (let context = ceiling; context >= floor && options.length < 6; context = Math.floor(context / 2)) {
    options.push({ values: { ...common, CONTEXT: context, PARALLEL: Math.min(slots, Math.max(1, Math.floor(context / 65536))),
      MAX_TOKENS: Math.min(output, Math.floor(context / 2)), ...(writable(fieldOf(recipe.fields, 'POOL_TOKENS')) && { POOL_TOKENS: context }) } })
  }
  return options
}

// Mirror the installed TP2 adapter's capacity_bytes calculation. The shared KV
// pool is counted once *per rank*, not once per lane or per pair. Engram is a
// separate NVMe dependency, not another resident copy of the body checkpoint.
function miaCapacity({ CONTEXT, POOL_TOKENS, PARALLEL, SESSIONS, SESSION_RAM_MIB, KV_SPLIT, PF_4K, PF_WS_SHARE }) {
  const ring = 43 * 256 * 584 + 3 * 1024 * 4 + 3 * 4 + 3 * 5120 * 2 * 128
  const kv = KV_SPLIT ? POOL_TOKENS * 1060 + 192 * MiB : POOL_TOKENS * 1790
  // The 4096-row prefill uses a workspace separate from the 2048-row
  // forward. TensorFold reports 2686 MiB, 2364 MiB when roles are shared.
  const prefill = PF_4K ? (PF_WS_SHARE ? 2364 : 2686) * MiB : 0
  const total = kv + (CONTEXT + 2048) * 512 + PARALLEL * ring + (SESSIONS ? (SESSION_RAM_MIB + 128) * MiB : 0) + prefill
  return { total, kv, prefill }
}

function miaBudget({ row, recipe, installation, plan, pair, compiled }, guards, result) {
  const d = recipe.defaults, proof = installation?.verification, tested = proof?.verifiedProfile
  const target = plan.modelUpgradeTargets?.[row.id]
  requireFit((target?.TP ?? 2) === 2 && (target?.imageId ?? d.IMAGE_ID) === d.IMAGE_ID &&
    (target?.recipeCommit ?? d.RECIPE_REVISION) === d.RECIPE_REVISION && (!target?.rankPhysicalHosts ||
      Array.isArray(target.rankPhysicalHosts) && target.rankPhysicalHosts.length === 2 &&
      target.rankPhysicalHosts.every((host, i) => host === pair.ranks[i]?.host)) &&
    [d.HEAD_NODE, d.PEER_NODE].every((host, i) => !host || host === pair.ranks[i]?.host),
    '双机 Rank、镜像或配方与已登记的部署不一致，请核对绑定。')
  // A first manually selected run may not have an inference baseline yet.
  // Require the same verified installation; never let Auto use an estimate
  // in place of proof or accept a contradictory/incomplete measured profile.
  const firstRun = compiled && tested == null && proof?.wholeModelInferencePassed !== true
  requireFit(proof?.bothNodesImageVerified === true && d.IMAGE_ID && d.RECIPE_REVISION &&
    installation.image?.id === d.IMAGE_ID && installation.recipeRevision === d.RECIPE_REVISION &&
    (firstRun || proof.wholeModelInferencePassed === true &&
      [tested?.context, tested?.parallel, tested?.poolTokens, tested?.defaultMaxTokens].every(positive) &&
      tested.poolTokens >= tested.context && tested.defaultMaxTokens <= tested.context &&
      typeof tested.vision === 'boolean' && typeof tested.sessions === 'boolean'),
    '缺少与当前镜像及配方匹配的双 Rank 实测记录；请先手动验证部署。')
  const reserve = Math.max(guards.FLOOR_GIB, guards.MEMGUARD_GIB, guards.MEMGUARD_HARD_GIB ?? 0,
    guards.FLOOR_HARD_GIB + guards.SERVE_DIP_GIB + (guards.POST_BOOT_GIB ?? 0))
  const size = row.files?.reduce((sum, file) => sum + (Number.isSafeInteger(file.size) && file.size >= 0 ? file.size : NaN), 0)
  requireFit(positive(size) && gate(reserve) && gate(guards.MIN_AVAIL_GIB) && typeof d.KV_SPLIT === 'boolean' &&
    typeof d.SESSIONS === 'boolean' && Number.isSafeInteger(d.SESSION_RAM_MIB) && d.SESSION_RAM_MIB >= 0,
    '无法核实双机权重大小、KV 布局或保护阈值，请检查安装记录。')
  // Round each weight shard up to half a GiB. Keep the observed boot-growth
  // allowance (~3.7 GiB), plus 1 GiB for launch variation on untested shapes.
  const body = Math.ceil(size / GiB) * GiB / 2
  const base = tested && { CONTEXT: tested.context, POOL_TOKENS: tested.poolTokens, PARALLEL: tested.parallel, SESSIONS: tested.sessions,
    SESSION_RAM_MIB: tested.sessionRamMiB ?? d.SESSION_RAM_MIB, KV_SPLIT: tested.kvSplit ?? d.KV_SPLIT,
    PF_4K: tested.pf4k ?? d.PF_4K, PF_WS_SHARE: tested.pfWsShare ?? d.PF_WS_SHARE }
  const baseline = base ? miaCapacity(base).total : 0
  const budget = Math.max(d.MIN_AVAIL_GIB * GiB, body + (4 + reserve) * GiB + baseline)
  const source = base ? `按同一镜像实测的 ${tested.context} token、${tested.parallel} 路共享池估算` : '尚无推理基线，按完整配方估算'
  result.reasons.push(`${source}；每 Rank 权重预算 ${gib(body)} GiB，保留 ${reserve} GiB 运行余量。`)
  const price = (values, automatic) => {
    const shape = { ...d, ...values }
    const { total, kv, prefill } = miaCapacity(shape)
    const delta = total - baseline
    const attested = base && Object.entries(base).every(([key, value]) => key === 'SESSION_RAM_MIB' && !tested.sessions ||
      key === 'PF_WS_SHARE' && !base.PF_4K || shape[key] === value) && shape.VISION === tested.vision &&
      shape.MAX_TOKENS === tested.defaultMaxTokens
    // Auto has always required an extra GiB of launch variability when
    // choosing a new shape. A user-selected shape need only meet its budget.
    const minimum = guards.MIN_AVAIL_GIB * GiB
    const need = (automatic ? Math.max(minimum, budget) : budget) + Math.max(0, delta) + (automatic && !attested ? GiB : 0)
    requireFit(gate(need), '无法核实当前参数的内存预算。')
    const visionGiB = shape.VISION ? 6 : 0
    return { required: [Math.max(minimum, need + visionGiB * GiB), Math.max(minimum, need)], attested,
      parts: { weightsGiB: body / GiB, reserveGiB: reserve, kvGiB: kv / GiB, prefillGiB: prefill / GiB, visionGiB } }
  }
  return { tested, price }
}

function miaCandidates(input, result) {
  const { row, recipe, profile, saved } = input, d = recipe.defaults
  const guards = protections(recipe, saved)
  const { tested, price } = miaBudget(input, guards, result)
  const text = !tested.vision && profile.inputModalities?.length === 1 && profile.inputModalities[0] === 'text'
  const vision = !text && (visionInputs(profile) || visionInputs(row.modelCapabilities) || d.VISION === true)
  if (text) result.reasons.push('登记模型和已验证配置均为纯文本；本次按纯文本启动，不启用视觉服务。')
  if (vision) result.reasons.push('保留图像和视频输入，另为 Rank 0 的视觉服务预留 6 GiB。')
  const ceiling = Math.min(d.CONTEXT, d.POOL_TOKENS, row.modelCapabilities?.contextWindow ?? Infinity,
    row.modelCapabilities?.poolTokens ?? Infinity, 1048576)
  const options = []
  for (const context of new Set([1048576, 524288, 262144, 131072, 65536, tested.context])) {
    if (context > ceiling || context < tested.context || context === tested.context &&
        tested.poolTokens > Math.min(d.POOL_TOKENS, row.modelCapabilities?.poolTokens ?? Infinity)) continue
    const baseline = context === tested.context
    const values = { ...guards, CONTEXT: context, POOL_TOKENS: baseline ? tested.poolTokens : context,
      PARALLEL: Math.min(tested.parallel, d.PARALLEL, row.modelCapabilities?.parallel ?? Infinity),
      MAX_TOKENS: Math.min(baseline ? tested.defaultMaxTokens : d.MAX_TOKENS, row.modelCapabilities?.defaultMaxTokens ?? Infinity, context / 2, 131072),
      VISION: vision, SESSIONS: baseline && vision === tested.vision ? tested.sessions : d.SESSIONS }
    options.push({ values, ...price(values, true) })
  }
  return options
}

function checkMiaReport({ recipe, pair }, report, values) {
  requireFit(report.dryRun === true && report.context === values.CONTEXT && report.poolTokens === values.POOL_TOKENS &&
    report.parallel === values.PARALLEL && report.defaultMaxTokens === values.MAX_TOKENS && report.vision === values.VISION &&
    report.ranks.every(item => item.host === pair.ranks[item.rank].host && item.imageId === recipe.defaults.IMAGE_ID) &&
    (values.VISION ? report.sidecar?.host === pair.ranks[0].host && report.sidecar.imageId === recipe.defaults.IMAGE_ID : !report.sidecar),
    '控制器未确认双机容量、镜像、Rank 或视觉服务的归属，请检查部署。')
}

function describeMemory(result, available, required) {
  result.reasons.push(`实时可用统一内存（GiB）：${available.map((bytes, i) => `Rank ${i} ${gib(bytes)}`).join('，')}。`)
  if (required) result.reasons.push(`预计启动至少需 Rank 0 ${gib(required[0])} GiB、Rank 1 ${gib(required[1])} GiB 可用内存。`)
}

// The short profile can change sessions and the RAM limit without a saved
// override. Read only the fixed compiler's typed startup assignments, never
// recipe paths, free-form extras, or display commands from the dry run.
function miaShape({ recipe, saved, compiled }) {
  const shape = { ...recipe.defaults, ...saved.values, CONTEXT: compiled.context, POOL_TOKENS: compiled.poolTokens,
    PARALLEL: compiled.parallel, VISION: compiled.vision, MAX_TOKENS: compiled.defaultMaxTokens }
  const keys = ['SESSIONS', 'SESSION_RAM_MIB', 'KV_SPLIT', 'PF_4K', 'PF_WS_SHARE']
  const args = compiled.argv
  for (let i = 0; i < args.length && args[i] !== '--'; i++) {
    if (args[i] !== '--set') continue
    const [key, value] = args[++i].split('=')
    if (keys.includes(key)) shape[key] = value
  }
  shape.SESSION_RAM_MIB = Number(shape.SESSION_RAM_MIB)
  for (const key of keys) if (key !== 'SESSION_RAM_MIB') shape[key] = [true, 1, '1', 'true'].includes(shape[key])
  requireFit([shape.CONTEXT, shape.POOL_TOKENS, shape.PARALLEL, shape.MAX_TOKENS].every(positive) &&
    shape.CONTEXT <= shape.POOL_TOKENS && shape.MAX_TOKENS <= shape.CONTEXT && typeof shape.VISION === 'boolean' &&
    Number.isSafeInteger(shape.SESSION_RAM_MIB) && shape.SESSION_RAM_MIB >= 0, '无法核实本次启动的容量配置。')
  return shape
}

/** Price a literal, already-compiled selection. This never edits a preset or
 * substitutes an automatic shape. The adapter remains the admission authority. */
export async function planMiaLaunch(input, result) {
  const { recipe, pair } = input, shape = miaShape(input)
  const guards = protections(recipe, input.saved)
  const { price, tested } = miaBudget(input, guards, result)
  const { required, attested, parts } = price(shape, false)
  if (shape.PF_4K) result.reasons.push('已单独计入每个 Rank 的 4K 预填充工作区。')
  if (shape.VISION) result.reasons.push('仅为 Rank 0 的视觉服务额外预留 6 GiB。')
  if (!attested) result.warnings.push(`${tested ? '本次配置与实测基线不同；' : ''}最终容量仍由引擎按启动时的实测余量核验。`)
  const cold = pair.status === 'stopped'
  // Never charge resident weights twice or assume a live rank can be reclaimed.
  // Only the pinned adapter knows the exact live layout and owns that check.
  if (!cold) result.warnings.push('当前服务仍在运行，重启时的内存增量由配方按已加载的各 Rank 计算。')
  const check = async initial => {
    if (!cold) return
    const sample = await measure(input)
    if (initial) {
      describeMemory(result, sample.available, required)
      recordMemory(result, sample, required, parts)
    }
    const issue = capacityShortage(sample.available, required)
    if (issue) throw new AutoBlock(issue)
  }
  await check(true)
  return { inspect: report => checkMiaReport(input, report, shape), recheck: () => check(false) }
}

// The callback performs the normal, strict recipe preview; the returned public
// object is deliberately independent of the controller's report and argv.
export async function planDeploymentAuto(input, result, preview) {
  const { mode, pair } = input
  const sample = await measure(input), { available } = sample
  describeMemory(result, available)
  const options = mode === 'mia' ? miaCandidates(input, result) : candidates(input, available, result)
  let problem
  for (const { values, required: estimate, attested, parts } of options) {
    let required = estimate
    // Keep the last priced candidate even when every shape is rejected. Do
    // not attribute an earlier candidate to a later unpriced dry run.
    if (required) recordMemory(result, sample, required, parts)
    else delete result.memory
    if (required && (problem = capacityShortage(available, required))) continue
    if (required) result.reasons.push(`预计启动至少需 Rank 0 ${gib(required[0])} GiB、Rank 1 ${gib(required[1])} GiB 可用内存。`)
    const { report, ...selected } = await preview(values)
    const tuning = mode === 'mia' ? report : report.launchTuning
    requireFit(report.dryRun === true && tuning && report.policy?.existingServicesStopped !== true &&
      (mode === 'native' ? tuning.contextMode === 'auto' && tuning.context === selected.compiled.context &&
        report.policy?.automaticContextRefit !== false : tuning.context === values.CONTEXT) &&
      tuning.parallel === values.PARALLEL && tuning.defaultMaxTokens === values.MAX_TOKENS &&
      (values.POOL_TOKENS === undefined || tuning.poolTokens === values.POOL_TOKENS) &&
      (values.VISION === undefined || tuning.vision === values.VISION), '控制器未确认自动参数或不停止现有服务的条件，请检查配方。')
    if (mode === 'mia') {
      checkMiaReport(input, report, values)
      if (!attested) result.warnings.push('所选容量或输入方式与实测配置不同；启动时仍须通过引擎和内存保护检查。')
      if (report.assets?.mode === 'prepare-before-stop') result.warnings.push('本次容量需要准备并校验两台机器的运行资产，首次启动会较慢。')
    } else {
      requireFit(selected.review.ranks.every(item => !item.host || item.host === item.nodeId || item.host === pair.ranks[item.rank].host) &&
        (!input.image || report.ranks.every(item => item.argv?.includes(input.image))), '自动预检的节点或镜像与当前部署不一致。')
      requireFit(gate(report.requiredMemoryGiBPerNode), '控制器未给出当前参数的逐节点内存要求。')
      required = available.map(() => report.requiredMemoryGiBPerNode * GiB)
      recordMemory(result, sample, required)
      if ((problem = capacityShortage(available, required))) continue
      result.reasons.push(`控制器要求每节点至少 ${report.requiredMemoryGiBPerNode} GiB 可用内存。`)
    }
    result.values = values
    return { ...selected, async recheck() {
      const issue = capacityShortage((await measure(input)).available, required)
      if (issue) throw new AutoBlock(issue)
    } }
  }
  throw new AutoBlock(problem ?? '没有符合模型和配方限制的自动容量，请手动配置。')
}
