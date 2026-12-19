import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { join } from 'node:path'

// Only these labels, never text from a runner, may reach a status or receipt.
const stages = new Map(Object.entries({
  preflight: '检查启动条件', verify: '校验模型和运行资产', aot: '准备两台主机的 AOT 和 RoPE',
  sync: '同步并校验各节点运行资产', ranks: '启动各 Rank', weights: '加载权重和 Engram',
  kv: '分配 KV 共享池并核验内存余量', health: '验证端点和各 Rank 的推理能力', ready: '部署已就绪',
  stopping: '停止并核验各 Rank', stopped: '已确认停止', failed: '部署操作失败',
}))
const order = [...stages.keys()]
export const launchPhase = stage => stages.get(stage)

const poolHint = '请释放内存，或缩小 KV 共享池及上下文后重新预检；不要降低安全下限。'
const noPool = `KV 共享池无法满足运行内存下限。${poolHint}`
const noAssets = 'AOT 和 RoPE 准备失败，请检查运行资产、磁盘空间和可用内存。'
const noHealth = '未能核验部署的端点和推理能力，请检查模型绑定与各 Rank 状态。'
const noBoot = '可用内存未通过启动检查，请释放内存后重新预检。'
const noRank = '有 Rank 在就绪前退出，请检查各节点的运行状态和可用内存。'
const known = new Set([noPool, noAssets, noHealth, noBoot, noRank,
  '停止部署失败，请核对各 Rank 的状态和归属。', '未确认所有 Rank 均已停止，请检查部署状态。',
  '部署启动失败，请检查控制器日志和模型绑定。', '无法执行部署进程。',
  '启动后未能核验所有 Rank 都在运行。', '启动后 LocalInfer 的端点绑定与配方不一致。',
  '部署控制器尚未确认当前配置的启动条件。', '部署配方预检未通过，请检查启动参数和各节点状态。',
  '请先核对部署的双机绑定，并登记、启用对应的端点模型和节点。', '请先确认所有 Rank 的状态和归属。',
  '双机 Rank、镜像或配方与已登记的部署不一致，请核对绑定。', '缺少与当前镜像及配方匹配的双 Rank 实测记录；请先手动验证部署。',
  '请先确认所有 Rank 均已停止，再应用新的配方配置。', '请先登记并启用此部署的 LocalInfer 模型。',
  '控制器未确认双机容量、镜像、Rank 或视觉服务的归属，请检查部署。',
])
const deficit = /^Rank \d{1,5} 可用 \d{1,8}\.\d{2} GiB，至少需要 \d{1,8}\.\d{2} GiB，缺口 \d{1,8}\.\d{2} GiB$/
const advice = '。请先释放内存或缩小 KV 共享池及上下文；不会自动停止服务。'
const poolNumbers = /^Rank [01] 的 KV 共享池（\d{1,10} tokens）预计仅剩 -?\d{1,5}\.\d{2} GiB，低于 \d{1,5}\.\d{2} GiB 安全下限。此次测量最多容纳 \d{1,10} tokens。$/

// A second boundary for consumers that also handle untrusted exceptions.
export function safeLaunchMessage(message) {
  if (typeof message !== 'string' || message.length > 4096) return
  if (known.has(message) || /^无法取得 Rank \d{1,5} 的实时可用内存，请检查节点连接和硬件探测。$/.test(message) ||
      /^Rank \d{1,5} 的实测主机与部署绑定不一致，请核对节点。$/.test(message) ||
      message.endsWith(poolHint) && poolNumbers.test(message.slice(0, -poolHint.length)) ||
      message.endsWith(advice) && message.slice(0, -advice.length).split('；').every(line => deficit.test(line))) return message
}

export function capacityShortage(available, required) {
  const gib = bytes => (bytes / 2 ** 30).toFixed(2)
  const failures = required.flatMap((bytes, rank) => bytes > available[rank] ? [
    `Rank ${rank} 可用 ${gib(available[rank])} GiB，至少需要 ${gib(bytes)} GiB，缺口 ${gib(bytes - available[rank])} GiB`,
  ] : [])
  return failures.length ? failures.join('；') + advice : null
}

export function setLaunchPhase(job, stage, updatedAt = new Date().toISOString()) {
  job.phase = launchPhase(stage)
  job.lastActivityAt = updatedAt
  job.progress = { stage, label: job.phase, updatedAt, ...(['ready', 'stopped'].includes(stage) && { percent: 100 }) }
}

const markers = [
  ['verify', /^(?:Mia \d+ launch records: |\[1\/5\] Setup: |\[2\/5\] Checks: )/],
  ['aot', /^(?:Preparing both ranks[’'] AOT and RoPE with |aot-needs: |\/assets\/rope\.bin: )/],
  ['ranks', /^(?:Starting both verified \d+ ranks\.|\[3\/5\] Launch: )/],
  ['weights', /^(?:\[4\/5\] Loading: |info: dsv41 load: weights )/],
  ['kv', /^(?:info|error): kv: (?:before the pool: |rank [01]: )/],
  ['health', /^(?:\[5\/5\] Smoke test: |Verified the authenticated \d+ model and two-rank smoke response\.)/],
]

function failure(line, poolTokens) {
  if (line.startsWith('error: kv: rank ')) {
    const fit = /^error: kv: rank ([01]): a [\d.]+ GiB pool leaves (-?\d{1,5}(?:\.\d{1,3})?) GiB at the worst measured serving point .{1,220}under the (\d{1,5}(?:\.\d{1,3})?) GiB hard floor .{1,100}the largest pool that fits: [\d,]{1,14} tokens \(([\d,]{1,14}) in whole pages[;)]/.exec(line) ??
      /^error: kv: rank ([01]): boot growth .{1,200}worst serving point (-?\d{1,5}(?:\.\d{1,3})?) GiB .{1,200}hard floor (\d{1,5}(?:\.\d{1,3})?)\): the pool does not fit; the largest that does: TF_DSV41_POOL_TOKENS=(\d{1,10})$/.exec(line)
    if (fit) {
      const left = Number(fit[2]), floor = Number(fit[3]), max = Number(fit[4].replaceAll(',', ''))
      if (Number.isSafeInteger(poolTokens) && Number.isSafeInteger(max) && max >= 0 && max < poolTokens && left < floor) {
        return `Rank ${fit[1]} 的 KV 共享池（${poolTokens} tokens）预计仅剩 ${left.toFixed(2)} GiB，低于 ${floor.toFixed(2)} GiB 安全下限。此次测量最多容纳 ${max} tokens。${poolHint}`
      }
    }
    if (/pool leaves |the pool does not fit/.test(line)) return noPool
  }
  if (/^warning: \[tensorfold\] tp fail-fast: rank [01]: rank [01] failed in boot: PoolDoesNotFit;/.test(line)) return noPool
  if (/^\[start\.sh\] ERROR: rank [01] exited \(code \d+\) before it was ready/.test(line)) return noRank
  if (/^Mia \d+: Offline AOT\/RoPE preparation failed/.test(line)) return noAssets
  const cold = /^Mia \d+: Cold boot requires (\d{1,5}) GiB available on both hosts; \S+ has (\d{1,5}(?:\.\d+)?) GiB, \S+ has (\d{1,5}(?:\.\d+)?) GiB\.$/.exec(line)
  if (cold) {
    const [, need, head, peer] = cold.map(value => Number(value) * 2 ** 30)
    return capacityShortage([head, peer], [need, need]) ?? noBoot
  }
  if (/^Mia \d+: (?:Cold boot requires |Memory admission failed |\S+ has [\d.]+ GiB available before boot\.)/.test(line)) return noBoot
  if (/^Mia \d+: The (?:authenticated endpoint did not report|two-rank arithmetic smoke response did not match)/.test(line)) return noHealth
}

const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK
const sameFile = (a, b) => a.ino === b.ino && a.dev === b.dev
const current = (file, start) => file.birthtimeMs >= start && file.birthtimeMs <= Date.now() && file.mtimeMs >= start

// Bound the read, never follow links, and match the open descriptor to the
// pinned file before reading. A pipe, device or replaced log is not a source.
async function tail(path, start, pinned, prefix = false) {
  let handle
  try {
    const file = await lstat(path)
    if (!file.isFile() || file.nlink !== 1 || (pinned ? !sameFile(file, pinned) : !current(file, start)) ||
        file.mtimeMs < start || file.mtimeMs > Date.now() + 1 || await realpath(path) !== path) return
    handle = await open(path, flags)
    const stat = await handle.stat()
    if (!stat.isFile() || stat.nlink !== 1 || !sameFile(file, stat)) return
    const buffer = Buffer.alloc(Math.min(stat.size, 16384)), offset = stat.size - buffer.length
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset)
    let text = buffer.toString('utf8', 0, bytesRead)
    if (offset) {
      const newline = text.indexOf('\n')
      text = newline < 0 ? '' : text.slice(newline + 1)
      if (prefix) {
        const first = await handle.read(buffer, 0, 2048, 0)
        const head = buffer.toString('utf8', 0, first.bytesRead)
        text = head.slice(0, head.lastIndexOf('\n') + 1) + text
      }
    }
    return { text, at: Math.floor(stat.mtimeMs) }
  } catch { /* optional telemetry cannot change admission or ownership */ }
  finally { await handle?.close().catch(() => {}) }
}

/** A single non-overlapping sampler per active launch. Only a basename under
 * the pinned adapter's run root is accepted; never open a path from stdout. */
export function watchLaunch(job, { log, pinned, root, poolTokens, active = () => true }) {
  const start = Date.parse(job.startedAt)
  let run, timer, reading, stopped = false
  async function sample(final) {
    const primary = await tail(log, start, pinned, !run && Boolean(root))
    if (!primary) return
    if (root && !run) {
      const record = /^Mia \d+ launch records: ([^\r\n]+)[\\/](start\.[A-Za-z0-9]{8})$/m.exec(primary.text)
      if (record?.[1] === root) {
        const path = join(root, record[2]), directory = await lstat(path).catch(() => null)
        if (directory?.isDirectory() && current(directory, start) && await realpath(path) === path) run = { path, directory }
      }
    }
    const sources = [primary]
    if (run && sameFile(run.directory, await lstat(run.path).catch(() => ({})))) {
      const names = final ? ['startup.log', 'rank0-failure.log', 'rank1-failure.log'] : ['aot-build.log', 'peer-assets.log']
      const found = await Promise.all(names.map(name => tail(join(run.path, name), start)))
      if (!final && found[1]) found[1].stage = 'sync'
      sources.push(...found.filter(Boolean))
    }
    if (stopped && !final) return
    let stage = job.progress.stage, at = Date.parse(job.lastActivityAt), issue
    const advance = next => { if (order.indexOf(next) > order.indexOf(stage)) stage = next }
    for (const source of sources) {
      at = Math.max(at, source.at)
      if (source.stage) advance(source.stage)
      for (const raw of source.text.split('\n')) {
        if (!raw || raw.length > 1024) continue
        const line = raw.replace(/^(?:\s*│ |\d{4}-\d\d-\d\dT[\d:.]+Z )/, '')
        if (final) {
          const message = failure(line, poolTokens)
          if (message && (!issue || issue === noRank || message.endsWith(poolHint) && message !== noPool)) issue = message
        } else for (const [next, pattern] of markers) if (pattern.test(line)) advance(next)
      }
    }
    if (!final) setLaunchPhase(job, stage, new Date(at).toISOString())
    return safeLaunchMessage(issue)
  }
  const tick = () => {
    if (!active()) return clearInterval(timer)
    if (!reading) reading = sample(false).catch(() => {}).finally(() => { reading = null })
  }
  timer = setInterval(tick, 1000)
  timer.unref()
  tick()
  return failed => {
    stopped = true
    clearInterval(timer)
    if (failed) return Promise.resolve(reading).then(() => sample(true)).catch(() => undefined)
  }
}
