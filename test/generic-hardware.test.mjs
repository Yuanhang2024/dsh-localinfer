import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, basename } from 'node:path'
import { classifyHardware, displayAdapters, hardwareCompatibility, memoryKindFor } from '../lib/hardware.js'
import { OccupancyMonitor, occupancySnapshot } from '../lib/occupancy.js'
import { estimateResources } from '../lib/resources.js'
import { getBuildProfile, inspectBuildSource, selectBuildAccelerator } from '../lib/build-profiles.js'
import { EngineSetupManager } from '../lib/engine-setup.js'
import { RuntimeManager } from '../lib/runtimes.js'

const GiB = 1024 ** 3
const memory = { physicalTotalBytes: 16 * GiB, availableBytes: 4 * GiB }
const gguf = { id: 'gguf', engineType: 'llamacpp', options: { 'ctx-size': 4096 }, resourceMetadata: {
  available: true, format: 'gguf', tensors: [{ name: 'blk.0.weight', bytes: GiB }],
  config: { num_hidden_layers: 1, hidden_size: 128, num_key_value_heads: 2, head_dim: 64 },
} }

function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), 'localinfer-host-'))
  t.after(() => {
    assert.equal(dirname(root), tmpdir())
    assert.match(basename(root), /^localinfer-host-/)
    rmSync(root, { recursive: true, force: true })
  })
  return root
}

test('display probes distinguish mixed devices and leave unreported capacities unknown', () => {
  const gpus = displayAdapters([{ Name: 'Intel(R) Iris(R) Xe Graphics' }, { Name: 'AMD Radeon RX 7800 XT', AdapterRAM: 4294967295 }], 'win32')
  assert.deepEqual(gpus.map(gpu => gpu.vendor), ['intel', 'amd'])
  assert.equal(gpus[1].memoryTotalBytes, undefined)
  assert.equal(memoryKindFor({ gpus: [gpus[0]] }), 'unified')
  assert.equal(memoryKindFor({ gpus: [gpus[1]] }), 'discrete')
  assert.equal(classifyHardware({ gpus }).memoryKind, 'unknown')
  assert.equal(memoryKindFor({ gpus: [{ name: 'NVIDIA GB10' }], architecture: 'x64' }), 'unknown')
  assert.equal(memoryKindFor({ machineModel: 'DGX Sparkler', architecture: 'arm64' }), 'unknown')
  assert.equal(memoryKindFor({ platform: 'darwin', cpu: { architecture: 'arm64', model: 'Apple M4 Pro' } }), 'unified')
  assert.equal(memoryKindFor({ memoryKind: 'system', gpus: [{ vendor: 'intel', name: 'PCI adapter' }] }), 'unknown')
})

test('CPU profiles place GGUF weights, cache and workspace in host RAM exactly once', () => {
  for (const [hardware, extraArgs] of [[{ memory, gpus: [] }, []], [{ memory, gpus: [], unifiedMemory: false }, []], [{ memory, gpus: [{ vendor: 'nvidia' }] }, ['--gpu-layers', '0']], [{ memory }, ['--device', 'none']]]) {
    const report = estimateResources({ models: [{ ...gguf, extraArgs }], hardware })
    const plan = report.planned
    assert.equal(plan.breakdown.weightsBytes, GiB)
    assert.equal(plan.breakdown.cudaGraphBytes, 0)
    assert.equal(plan.breakdown.hostKVBytes, 4096 * 2 * 64 * 4)
    assert.equal(plan.deviceBytes, 0)
    assert.equal(plan.hostBytes, GiB + plan.breakdown.workspaceBytes + plan.breakdown.hostKVBytes + plan.breakdown.otherBytes)
    assert.equal(report.capacity.projectedUsedBytes, 12 * GiB + plan.hostBytes)
    assert.doesNotMatch(report.hardware.name, /GB10|Spark/)
  }
})

test('device pressure is independent on a discrete GPU and shares one pool on Apple silicon', () => {
  const gpu = { vendor: 'amd', integrated: false, memoryTotalBytes: 8 * GiB, memoryUsedBytes: 7 * GiB }
  const split = estimateResources({ models: [gguf], hardware: { memory, gpus: [gpu] } })
  assert.equal(split.hardware.cuda.totalBytes, null)
  assert.equal(split.hardware.device.freeBytes, GiB)
  assert.equal(split.capacity.projectedUsedBytes, 12 * GiB + split.planned.hostBytes)
  assert.equal(split.capacity.projectedDeviceUsedBytes, 7 * GiB + split.planned.deviceBytes)
  assert(split.capacity.deviceOverCapacityBytes > 0)
  const apple = estimateResources({ models: [gguf], hardware: { memory, platform: 'darwin', architecture: 'arm64', gpus: [{ name: 'Apple M3', vendor: 'apple' }] } })
  assert.equal(apple.capacity.projectedUsedBytes, 12 * GiB + apple.planned.physicalBytes)
  assert.equal(apple.capacity.projectedDeviceUsedBytes, null)
  assert.equal(apple.planned.breakdown.cudaGraphBytes, 0)
  const remote = estimateResources({ models: [gguf], hardware: { hostname: 'unmeasured', gpus: [gpu, { vendor: 'intel', integrated: true }] } })
  assert.equal(remote.hardware.unifiedMemory, null)
  assert.equal(remote.hardware.device.totalBytes, null)
  assert.equal(remote.hardware.physicalCapacityBytes, null)
  assert.equal(remote.capacity.projectedUsedBytes, null)
  assert.equal(remote.capacity.projectionComplete, false)
  assert.equal(estimateResources({ hardware: {} }).hardware.physicalCapacityBytes, null)
})

test('non-NVIDIA occupancy uses reported counters and excludes remote process IDs', async () => {
  let polls = 0
  const monitor = new OccupancyMonitor({ query: async () => { polls++; return { stdout: '' } } })
  const hardware = { memory, gpus: [{ vendor: 'intel', sharesSystemMemory: true, memoryTotalBytes: GiB }, { vendor: 'amd', sharesSystemMemory: false, memoryTotalBytes: 4 * GiB, memoryUsedBytes: GiB }] }
  const snapshot = await monitor.snapshot({ hardware, models: [{ id: 'remote', nodeId: 'other', status: 'running', pid: process.pid }] })
  assert.equal(polls, 0)
  assert.deepEqual(snapshot.pools.map(pool => pool.availableBytes), [4 * GiB, 3 * GiB])
  assert.equal(snapshot.models[0].rssBytes, null)
  const unknown = occupancySnapshot({ hardware: { memory, gpus: [{ vendor: 'unknown', memoryTotalBytes: GiB }] } })
  assert.equal(unknown.unified, null)
  assert.equal(unknown.pools[1].sharesSystemMemory, null)
})

test('source selection requires a credible toolchain and respects per-engine platform constraints', async t => {
  const profile = getBuildProfile('llamacpp')
  const host = { os: { platform: 'linux' }, cpu: { architecture: 'x64', features: ['avx2'] }, gpus: [{ vendor: 'amd' }, { vendor: 'nvidia' }], rocm: { gpuTargets: ['gfx1100'] }, cuda: { toolkitVersion: '13.0' } }
  assert.equal(selectBuildAccelerator(profile, host), 'cpu')
  assert.equal(selectBuildAccelerator(getBuildProfile('radiance'), host), 'cpu')
  host.rocm.compilerVersion = 'HIP 7'
  assert.equal(selectBuildAccelerator(profile, host), 'rocm')
  assert.equal(selectBuildAccelerator(profile, { ...host, os: { platform: 'darwin' }, metal: { available: true } }), 'metal')
  assert.equal(selectBuildAccelerator(profile, { ...host, os: { platform: 'win32' } }), 'cpu')
  assert.equal(hardwareCompatibility({ ...host, gpus: [], rocm: {} }).vllm.status, 'unknown')
  const setup = new EngineSetupManager({ root: temporary(t), hardware: host, env: {}, runtimeManager: { inspect() {} }, sourceBuilds: {} })
  t.after(() => setup.close())
  const catalog = await setup.catalog()
  assert.equal(catalog.backends.find(item => item.id === 'llamacpp').options.find(option => option.method === 'compile').accelerator, 'rocm')
  const plan = await setup.plan({ backendId: 'llamacpp', method: 'compile', accelerator: 'metal' })
  assert.equal(plan.canStart, false)
  assert.match(plan.blockers.join(' '), /requires macOS/)
})

test('runtime bootstrap keeps legacy IDs and records unverified GGML accelerator evidence', { skip: process.platform === 'win32' }, async t => {
  const root = temporary(t), path = join(root, 'llama-server'), rpc = join(root, 'rpc-server')
  writeFileSync(path, '#!/bin/sh\nif [ "$1" = --version ]; then echo "llama.cpp GGML_METAL=ON GGML_CUDA=OFF"; else echo "llama.cpp --model --port --host --n-gpu-layers --ctx-size --jinja"; fi\n', { mode: 0o755 })
  writeFileSync(join(root, 'libggml-hip.so'), '')
  const store = { value: { settings: { llamaEnginePath: path, rpcEnginePath: rpc }, runtimes: [{ id: 'spark-rpc-llamacpp', path: rpc }] }, update(fn) { fn(this.value) } }
  const registry = new RuntimeManager({ store })
  const first = await registry.bootstrap()
  assert.deepEqual(first.imported.map(row => row.id), ['default-llamacpp'])
  assert.equal(first.skipped[0].id, 'spark-rpc-llamacpp')
  const caps = registry.get('default-llamacpp').capabilities
  assert.deepEqual(caps.acceleratorEvidence, { metal: 'cli', rocm: 'library' })
  assert.equal(caps.cuda, false)
  assert.equal(caps.modelCompatibility, 'unverified')
  assert.equal((await registry.bootstrap()).imported.length, 0)
})

test('a custom Ninfer checkout accepts a separately selected KVMem source and keeps its exact SM target', async t => {
  const root = temporary(t), dependencyDirectory = join(root, 'external source')
  mkdirSync(join(dependencyDirectory, 'include', 'kvmem'), { recursive: true })
  writeFileSync(join(dependencyDirectory, 'include', 'kvmem', 'memory_contract.hpp'), '')
  writeFileSync(join(root, 'CMakeLists.txt'), 'project(ninfer)\nset(NINFER_KVMEM_SOURCE_DIR "")\nset(CMAKE_CUDA_ARCHITECTURES 121a)')
  const recipe = await inspectBuildSource(getBuildProfile('ninfer'), root, { accelerator: 'cuda', architecture: '121a', dependencyDirectory })
  assert.deepEqual(recipe.blockers, [])
  assert(recipe.flags.includes(`-DNINFER_KVMEM_SOURCE_DIR=${dependencyDirectory}`))
  assert(recipe.flags.includes('-DCMAKE_CUDA_ARCHITECTURES=121a'))
})
