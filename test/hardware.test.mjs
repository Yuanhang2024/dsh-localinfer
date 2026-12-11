import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyHardware, hardwareCompatibility, parseMeminfo, parseNvidiaCsv, probeCommand } from '../lib/hardware.js'

const GiB = 1024 ** 3

test('GB10 is a unified pool even when NVML reports no device memory', () => {
  const gpus = parseNvidiaCsv('NVIDIA GB10, 580.178.04, [N/A], [N/A], 12.1\n')
  assert.equal(gpus[0].computeCapability, '12.1')
  assert.equal(gpus[0].memoryTotalBytes, null); assert.equal(gpus[0].memoryUsedBytes, null)
  const family = classifyHardware({ platform: 'linux', architecture: 'arm64', gpus })
  assert.equal(family.id, 'nvidia-gb10'); assert.equal(family.memoryKind, 'unified')
  const compatibility = hardwareCompatibility({ gpus, cuda: { toolkitVersion: '13.0' } })
  assert.equal(compatibility.ninfer.status, 'unknown'); assert.equal(compatibility.radiance.status, 'unsupported')
  assert.equal(compatibility.vllm.runtimeVerified, false)
})

test('GPU allocator measurements are parsed as evidence, not physical RAM totals', () => {
  const gpu = parseNvidiaCsv('"NVIDIA sample, discrete", 580.1, 24576, 22000, 8.6')[0]
  assert.equal(gpu.name, 'NVIDIA sample, discrete'); assert.equal(gpu.memoryTotalBytes, 24 * GiB)
  assert.match(gpu.memoryEvidence, /overlap/)
  assert.equal(classifyHardware({ platform: 'linux', architecture: 'x64', gpus: [gpu] }).memoryKind, 'unknown')
})

test('Apple silicon evidence establishes unified memory, bare ARM alone does not', () => {
  assert.equal(classifyHardware({ platform: 'darwin', architecture: 'arm64', cpu: { model: 'Apple M4 Max' } }).memoryKind, 'unified')
  assert.equal(classifyHardware({ platform: 'linux', architecture: 'arm64', cpu: { model: 'ARMv8 processor' } }).memoryKind, 'unknown')
  assert.deepEqual(parseMeminfo('MemTotal: 1024 kB\nMemFree: 100 kB\nMemAvailable: 500 kB\n'), { physicalTotalBytes: 1048576, availableBytes: 512000 })
})

test('read-only probes terminate stalled and flooding processes', async () => {
  const stalled = await probeCommand(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { timeoutMs: 100 })
  assert.equal(stalled.available, false); assert.equal(stalled.error, 'timeout')
  const flood = await probeCommand(process.execPath, ['-e', 'process.stdout.write("x".repeat(100000))'], { maxBytes: 1000 })
  assert.equal(flood.available, false); assert.equal(flood.error, 'output-limit')
})
