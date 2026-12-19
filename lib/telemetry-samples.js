import { readFile } from 'node:fs/promises'
import { freemem, totalmem } from 'node:os'
import { parseMeminfo } from './hardware.js'

// Strictly pull-driven: there is no refresh timer. Cache failures too, so a
// missing utility or disconnected peer doesn't turn quick reads into retries.
export class DisplaySample {
  constructor(ttl, now = Date.now) {
    this.ttl = ttl; this.now = now
    this.value = null; this.sampledAt = null; this.checkedAt = null
    this.failed = false; this.pending = null
  }
  refresh(load) {
    const age = this.checkedAt === null ? Infinity : this.now() - this.checkedAt
    if (this.closed || this.pending || age >= 0 && age < this.ttl) return this.pending
    this.controller = new AbortController()
    const { signal } = this.controller
    this.pending = Promise.resolve().then(() => {
      signal.throwIfAborted()
      return load(signal)
    }).then(value => {
      if (!signal.aborted) {
        this.value = value; this.sampledAt = this.now(); this.failed = false
      }
    }, () => { this.failed = true }).finally(() => {
      this.checkedAt = this.now(); this.pending = null
    })
    return this.pending
  }
  current() {
    const age = this.sampledAt === null ? Infinity : this.now() - this.sampledAt
    return this.failed || age < 0 || age > 3 * this.ttl ? null : this.value
  }
  close() { this.closed = true; this.controller?.abort() }
}

// Also serialized with the fixed, read-only SSH probe. Measure a short window
// of host CPU ticks, not load average, process CPU, or a since-boot percentage.
export async function sampleCpu(read, pause) {
  try {
    read ??= (await import('node:os')).cpus
    const before = read()
    await (pause ? pause() : new Promise(resolve => setTimeout(resolve, 200)))
    const after = read()
    if (!before.length || before.length !== after.length) return null
    let busy = 0, idle = 0
    for (let i = 0; i < before.length; i++) {
      for (const key of ['idle', 'user', 'nice', 'sys', 'irq']) {
        const delta = after[i].times[key] - before[i].times[key]
        if (!Number.isFinite(delta) || delta < 0) return null
        if (key === 'idle') idle += delta
        else busy += delta
      }
    }
    return busy + idle > 0 ? Math.round(busy * 1000 / (busy + idle)) / 10 : null
  } catch { return null }
}

export async function systemCounters() {
  const cpuUtilization = await sampleCpu()
  const memory = process.platform === 'linux'
    ? parseMeminfo(await readFile('/proc/meminfo', 'utf8').catch(() => '')) : {}
  return { cpuUtilization, memoryTotalBytes: memory.physicalTotalBytes ?? totalmem(),
    memoryAvailableBytes: memory.availableBytes ?? freemem() }
}
