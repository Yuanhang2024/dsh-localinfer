import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { deploymentData, maintenanceData } from '../lib/handoff-data.js'

const privateValue = 'never-export-this'
const path = resolve('模型 fixtures', 'Qwen3.5-Q4.gguf') // Deliberately does not exist.
const deploy = { engineType: 'llamacpp', modelPath: path }
const tune = { temp: 0.6, 'top-k': 0, 'top-p': 0.95, 'ctx-size': 8192, parallel: 2,
  'kv-unified': false, 'flash-attn': 'auto', 'cache-type-k': 'q8_0' }
function fixture() {
  const model = { id: 'qwen3.5', engineType: 'llamacpp', name: privateValue, port: 19000,
    nodeId: 'local', connectMode: 'managed', modelPath: path, apiKey: privateValue, env: { SECRET: privateValue },
    extraArgs: ['--hidden', privateValue], contextWindow: 32768, laneContexts: [4096, 4096],
    options: { ...tune, 'api-key': privateValue, 'chat-template': privateValue, 'spec-type': privateValue,
      'cache-type-v': privateValue, log: privateValue, 'api-key-file': path, 'device': privateValue, threads: '4' } }
  const runtime = { id: 'llama-linux', backendId: 'llamacpp', status: 'ready', name: privateValue,
    path, env: { CREDENTIAL: privateValue }, helpText: privateValue, validationError: { message: privateValue } }
  const config = { models: [model], runtimes: [runtime], settings: { routerPort: 19001 } }
  return { config, runtime: new Map(), status() { assert.fail('status probe') }, entry() { assert.fail('entry mutation') },
    get runtimes() { assert.fail('runtime registry probe') }, get store() { assert.fail('store read') } }
}
function rejected(fn) {
  assert.throws(fn, error => error.code === 'INVALID_HANDOFF' && error.status === 400 &&
    error.message === 'Invalid LocalInfer handoff.' && !error.cause && !JSON.stringify(error).includes(privateValue))
}

test('deployment projects only registered runtime metadata and builds a detached, local review draft', () => {
  const m = fixture(), before = structuredClone(m.config)
  assert.deepEqual(deploymentData(m, {}), { runtimes: [{ id: 'llama-linux', backendId: 'llamacpp', status: 'ready' }], truncated: false })
  assert.deepEqual(deploymentData(m, deploy), { draft: { ...deploy, options: {}, engineRuntimeId: '', name: '' } })
  const modelPath = resolve('.dsh', 'localinfer', 'models', 'model.gguf')
  assert.equal(deploymentData(m, { ...deploy, modelPath }).draft.modelPath, modelPath)
  const args = { ...deploy, engineRuntimeId: 'llama-linux', name: '本机 Qwen 3.5', options: { ...tune }, port: 65535 }
  const { draft } = deploymentData(m, args)
  assert.deepEqual(draft, args)
  draft.options.temp = 1
  assert.equal(args.options.temp, 0.6)
  assert.deepEqual(m.config, before)
  assert.equal(m.runtime.size, 0)
})

test('deployment rejects non-literal paths, executable/settings fields and bad runtime or port selection', () => {
  const m = fixture()
  for (const modelPath of [null, 10, ['file'], '', '/', 'model.gguf', '~/file', 'file:///tmp/file', 'https://site/model',
    '//host/share/model', '\\\\host\\share\\model', `${path}/../file`, `${path}/$HOME`, `${path}/%VAR%`,
    `${path}/.env`, `${path}.sh`, `${path}.exe`, `${path}.log`, `${path}/sk-test`, `${path}?key=abc`,
    `${path}\0`, `${path}\narg`, `${path};echo`, `${path} --exec`, `${path}/$(echo)`, `${path}/a|echo`]) {
    rejected(() => deploymentData(m, { ...deploy, modelPath }))
  }
  for (const key of ['script','command','enginePath','args','env','logs','extraArgs','apiKey','id','connectMode','baseUrl','rpcNodeIds']) {
    rejected(() => deploymentData(m, { ...deploy, [key]: privateValue }))
  }
  for (const patch of [{ engineType: 'openai-compatible' }, { engineType: privateValue }, { engineRuntimeId: 'missing' },
    { engineRuntimeId: 'llama-linux', engineType: 'ninfer' }, { name: 'Bearer fake' }, { name: path }, { name: 'a'.repeat(121) },
    ...[0,1023,65536,19000,19001,19010.5,'20000',null].map(port => ({ port }))]) {
    rejected(() => deploymentData(m, { ...deploy, ...patch }))
  }
  m.config.runtimes[0].status = 'invalid'
  rejected(() => deploymentData(m, { ...deploy, engineRuntimeId: 'llama-linux' }))
})

test('both directions reject unknown or private keys, coercions, alias conflicts and invalid flags', () => {
  const m = fixture(), { id } = m.config.models[0]
  const unsafe = ['host','port','api-key','hf-token','alias','rpc','model','model-url','trust-remote-code','agent',
    'chat-template','device','metrics','log-jsonl','cors-credentials','ui-mcp-proxy','tools','server','exec','env',
    'list-devices','constructor','prototype','__proto__'].map(key => ({ [key]: true }))
  for (const options of [...unsafe, null, [], 'none', { temp: null }, { temp: '0.4' }, { temp: Infinity }, { temp: NaN },
    { temp: -1 }, { temp: 0.5, temperature: 0.6 }, { 'top-k': 0.1 }, { 'top-p': 1.1 }, { 'ctx-size': 127 },
    { parallel: 2.3 }, { parallel: 10 }, { 'kv-unified': 1 }, { 'cache-type-v': privateValue },
    { 'kv-dtype': 'int8' }, { 'flash-attn': true }, { 'top-k': 1e20 }, { 'n-gpu-layers': 10000 },
    { temp: undefined }, { temp: 1, [Symbol()]: true }, Object.create({ temp: 1 })]) {
    rejected(() => deploymentData(m, { ...deploy, options }))
    rejected(() => maintenanceData(m, { id, options }))
  }
  for (const args of [null, [], 1, true, { get id() { throw new Error(privateValue) } }, { options: tune }]) {
    rejected(() => deploymentData(m, args))
    rejected(() => maintenanceData(m, args))
  }
  for (const [engineType, options] of [['ninfer', { temperature: 0.7, 'max-context': 8192, 'kv-dtype': 'int8', 'kvmem-lrfu': true }],
    ['tensorfold', { context: 4096, 'kv-cache': 'bf16', 'top-k': 40 }], ['vllm', { dtype: 'float16', 'gpu-memory-utilization': 0.5 }]]) {
    assert.deepEqual(deploymentData(m, { ...deploy, engineType, options }).draft.options, options)
  }
})

test('maintenance separates saved and actually loaded options, never discloses arbitrary values or creates entries', () => {
  const m = fixture(), model = m.config.models[0], { id, engineType } = model
  assert.deepEqual(maintenanceData(m, {}), { models: [{ id, engineType, status: 'stopped' }], truncated: false })
  assert.equal(maintenanceData(m, { id }).current, null)
  assert.equal(m.runtime.size, 0)
  m.runtime.set(id, { status: 'running', lastError: privateValue, logs: [privateValue],
    loadedModel: { ...model, options: { ...model.options, temp: 1 } } })
  const before = structuredClone(m.config), result = maintenanceData(m, { id })
  const saved = { placement: 'local', enabled: true, contextWindow: 32768, laneContexts: [4096,4096], options: tune }
  assert.deepEqual(result, { id, engineType, status: 'running', canTune: true, saved,
    current: { ...saved, options: { ...tune, temp: 1 } } })
  result.saved.laneContexts[0] = 1
  assert.deepEqual(maintenanceData(m, { id, options: { temp: 0.1 } }), { draft: { id, engineType, options: { temp: 0.1 } } })
  rejected(() => maintenanceData(m, { id, options: { parallel: 1 } })) // saved lane count is two
  assert.deepEqual(m.config, before)
  m.runtime.get(id).status = 'error'
  assert.equal(maintenanceData(m, { id }).current, null)
})

test('review follows the memory-only Studio availability and conversion indicators, never their private details', () => {
  const m=fixture(), id=m.config.models[0].id
  for (const status of ['converting','unavailable',undefined]) {
    m.liveStatus=()=>({models:[{id,status,activeLaunchPreset:privateValue}]})
    assert.equal(maintenanceData(m,{}).models[0].status,status ?? 'unknown')
    const result=maintenanceData(m,{id})
    assert.equal(result.status,status ?? 'unknown')
    assert(!JSON.stringify(result).includes(privateValue))
    if (status==='converting') rejected(()=>maintenanceData(m,{id,options:{temp:0.1}}))
  }
})

test('only exact, unique, local, non-RPC models can receive a delta', () => {
  const m = fixture(), source = m.config.models[0], { id } = source, options = { temp: 1 }
  for (const patch of [{ deploymentId: 'd' }, { nodeId: 'remote' }, { nodeIds: ['local','remote'] }, { remoteBinding: {} },
    { connectMode: 'endpoint' }, { baseUrl: privateValue }, { remoteModelId: privateValue }, { rpcNodeIds: ['a'] },
    { rpcPlan: [{}] }, { options: { rpc: privateValue } }, { options: { port: 19002 } }]) {
    m.config.models[0] = { ...source, ...patch }
    const summary = maintenanceData(m, { id })
    assert.equal(summary.canTune, false)
    assert.ok(!JSON.stringify(summary).includes(privateValue))
    rejected(() => maintenanceData(m, { id, options }))
  }
  m.config.models = [source]
  for (const args of [{ id: 'qwen' }, { id: 'QWEN3.5' }, { id, extra: true }, { id, options: {} }]) rejected(() => maintenanceData(m, args))
  for (const patch of [{ id: 'other' }, { nodeId: 'external' }, { options: { rpc: privateValue } }]) {
    m.runtime.set(id, { status: 'running', loadedModel: { ...source, ...patch } })
    rejected(() => maintenanceData(m, { id, options }))
  }
  m.runtime.clear()
  m.config.models.push({ ...source })
  rejected(() => maintenanceData(m, { id, options }))
})

test('discovery is bounded, skips unsafe IDs and never echoes a free-form status', () => {
  const m = fixture()
  const ids = ['../path', '192.168.0.1', 'sk-test', 'hf_key', 'secret-key', 'a'.repeat(161), ...Array.from({ length: 101 }, (_, i) => `m-${i}`)]
  m.config.models = ids.map(id => ({ id, engineType: 'llamacpp' }))
  m.config.runtimes = ids.map(id => ({ id, backendId: 'llamacpp', status: privateValue }))
  m.runtime.set('m-0', { status: privateValue })
  for (const [key, result] of [['models', maintenanceData(m, {})], ['runtimes', deploymentData(m, {})]]) {
    assert.equal(result.truncated, true)
    assert.equal(result[key].length, 100)
    assert.equal(result[key][0].id, 'm-0')
    assert.equal(result[key][0].status, 'unknown')
    assert.ok(!JSON.stringify(result).includes(privateValue))
  }
})

test('IDs, names and paths cannot double as previously saved credentials', () => {
  const m = fixture()
  m.config.nodes = [{ apiKey: 'opaque-dummy-value' }]
  m.config.models[0].id = privateValue
  m.config.runtimes[0].id = 'copy-opaque-dummy-value'
  assert.deepEqual(deploymentData(m, {}).runtimes, [])
  assert.deepEqual(maintenanceData(m, {}).models, [])
  rejected(() => maintenanceData(m, { id: privateValue }))
  rejected(() => deploymentData(m, { ...deploy, name: `My ${privateValue}` }))
  rejected(() => deploymentData(m, { ...deploy, modelPath: resolve('opaque-dummy-value', 'model.gguf') }))
})
