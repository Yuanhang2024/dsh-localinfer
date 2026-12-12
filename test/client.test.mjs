import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const clientPath = new URL('../lib/client.js', import.meta.url);
const source = await readFile(clientPath, 'utf8');
const json = (value) => JSON.parse(JSON.stringify(value));
const flush = () => new Promise((resolve) => setImmediate(resolve));

function fixture() {
  return {
    hardware: { name: 'NVIDIA GB10', architecture: 'aarch64', memoryTotalBytes: 128 * 1024 ** 3, memoryAvailableBytes: 64 * 1024 ** 3 },
    engine: { path: '/opt/ninfer/ninfer', exists: true },
    activeModelId: 'qwen',
    models: [
      { id: 'qwen', name: 'Qwen3 30B', sourcePath: '/models/qwen/source', artifactPath: '/models/qwen/ninfer', draftPath: '', available: true, status: 'stopped', port: 8080, options: { threads: 8, 'flash-attn': true, future: 'kept' }, env: {}, extraArgs: [] },
      { id: 'draft/2', name: '草稿模型', sourcePath: '/models/draft/source', artifactPath: '/models/draft/ninfer', draftPath: '', available: false, status: 'unavailable', port: 8081, options: {}, env: {}, extraArgs: [] },
    ],
    schema: [
      { key: 'threads', type: 'number', label: '计算线程', description: 'CPU 线程数', group: '计算', default: 4, min: 1, max: 256, step: 1 },
      { key: 'flash-attn', type: 'boolean', label: 'Flash Attention', description: '启用快速注意力', group: '计算', default: false },
      { key: 'cache-type', type: 'string', label: 'KV 精度', group: '缓存', default: 'f16', choices: ['f16', 'q8_0'] },
      { key: 'new-option', type: 'number', label: '新增参数', description: '新 schema 自动展示', group: '新功能', default: 0, step: 0.25 },
    ],
    settings: { enginePath: '/opt/ninfer/ninfer', modelRoots: ['/models'], startupTimeoutMs: 300000, idleUnloadSeconds: 0 },
    logs: ['global log'],
  };
}

function catalogFixture() {
  const data = fixture();
  for (let index = 0; index < 42; index++) data.models.push({ ...fixture().models[0], id: 'gguf-' + index, name: 'GGUF ' + index, engineType: 'llamacpp', engineRuntimeId: '', enginePath: '', artifactPath: '/ggufs/model-' + index + '.gguf', sourcePath: '/ggufs/model-' + index + '.gguf', options: { 'spec-type': 'none' }, port: 9000 + index });
  data.runtimes = [{ id: 'run-a', name: '自定义 A', path: '/runtime-a/llama-server', status: 'ready', compatible: true, version: 'a1', boundModelIds: [], capabilities: { speculativeModes: ['draft-mtp'], cacheTypes: ['q8_0'], cuda: true, rpc: false } }, { id: 'run-b', name: '自定义 B', path: '/runtime-b/llama-server', status: 'ready', compatible: true, version: 'b1', boundModelIds: [] }];
  const entries = data.models.filter((model) => model.engineType === 'llamacpp').map((model, index) => ({ id: 'entry-' + index, name: model.name, path: model.artifactPath, kind: 'main', format: 'gguf', engineType: 'llamacpp', architecture: 'qwen-test', totalBytes: (index + 1) * 1024 ** 3, available: true, compatibility: 'unverified', errors: [], profileIds: [model.id] }));
  entries.push({ id: 'draft-file', name: 'DFlash 草稿', path: '/ggufs/DFlash-draft.gguf', kind: 'draft', format: 'gguf', available: true, profileIds: ['qwen'] }, { id: 'projector-file', name: 'mmproj', path: '/ggufs/mmproj.gguf', kind: 'projector', format: 'gguf', available: true }, { id: 'aux-file', name: '辅助权重', path: '/ggufs/aux.gguf', kind: 'auxiliary', format: 'gguf', available: true }, { id: 'json-file', name: 'config.json', path: '/ggufs/config.json', kind: 'unknown', format: 'unknown', available: false, errors: [] }, { id: 'broken-file', name: '下载未完成', path: '/ggufs/downloading.gguf.part', kind: 'unknown', format: 'unknown', available: false, errors: [{ path: '/ggufs/downloading.gguf.part', code: 'INVALID_CONTAINER', message: '未完整下载' }] }, { id: 'split-file', name: '缺片模型', path: '/ggufs/split-00001-of-00003.gguf', kind: 'main', format: 'gguf', available: false, profileIds: ['qwen'], shards: { expected: 3, present: 2, missing: [2], complete: false }, errors: [{ path: '/ggufs/split-00002-of-00003.gguf', code: 'MISSING_SHARD', message: '分片缺失' }] });
  data.library = { entries, files: [...entries.map((entry) => ({ path: entry.path, bytes: entry.totalBytes || 10 })), { path: '/ggufs/split-00003-of-00003.gguf', bytes: 10, shardIndex: 3 }], totals: { entries: entries.length, files: entries.length + 1 }, roots: [{ path: '/ggufs', status: 'scanned', files: entries.length + 1, directories: 3 }, { path: '/denied', status: 'error', files: 0, directories: 0, errors: [{ path: '/denied', code: 'EACCES', message: '无读取权限' }] }], errors: [{ path: '/denied', code: 'EACCES', message: '无读取权限' }], complete: false };
  return data;
}

function localinferFixture() {
  const data = fixture(), GiB = 1024 ** 3;
  data.backends = [
    { id: 'radiance', name: 'Radiance', launchKind: 'native', formats: ['rad', 'hf-directory'], officialSource: 'https://codeberg.org/StillDeadcode/radiance', availability: 'unavailable', unavailableReason: 'No verified runtime' },
    { id: 'avalon', name: 'Avalon', launchKind: 'native', formats: ['gguf'], availability: 'unavailable' },
    { id: 'ninfer', name: 'Ninfer', launchKind: 'native', formats: ['ninfer'], availability: 'ready' },
    { id: 'llamacpp', name: 'llama.cpp', launchKind: 'native', formats: ['gguf'], availability: 'ready' },
    { id: 'sglang', name: 'SGLang', launchKind: 'python', module: 'sglang.launch_server', formats: ['hf-directory'], availability: 'ready' },
    { id: 'vllm', name: 'vLLM', launchKind: 'python', module: 'vllm.entrypoints.openai.api_server', formats: ['hf-directory'], availability: 'ready' },
  ];
  data.schemas = { ninfer: data.schema, llamacpp: [{ key: 'ctx-size', type: 'number', label: '上下文窗口', min: 128, max: 1048576 }], avalon: [{ key: 'ctx-size', type: 'number', label: '上下文窗口', min: 128, max: 1048576 }], radiance: [{ key: 'tp', type: 'number', label: 'Tensor parallel', min: 1, max: 8 }], sglang: [{ key: 'tp-size', type: 'number', label: 'Tensor parallel', min: 1, max: 8 }, { key: 'dtype', type: 'string', label: '权重精度', choices: ['auto', 'float16', 'bfloat16'] }], vllm: [{ key: 'gpu-memory-utilization', type: 'number', label: 'GPU memory fraction', min: 0.01, max: 1 }, { key: 'dtype', type: 'string', label: '权重精度', choices: ['auto', 'float16', 'bfloat16'] }] };
  data.runtimes = [
    { id: 'llama', name: 'Native llama', backendId: 'llamacpp', path: '/isolated/llama-server', status: 'ready', boundModelIds: [] },
    { id: 'sg-python', name: 'SGLang Python', backendId: 'sglang', path: '/isolated/sglang/bin/python', module: 'sglang.launch_server', status: 'ready', boundModelIds: [] },
    { id: 'vllm-python', name: 'vLLM Python', backendId: 'vllm', path: '/isolated/vllm/bin/python', module: 'vllm.entrypoints.openai.api_server', status: 'ready', boundModelIds: [] },
  ];
  for (const type of ['llamacpp', 'sglang', 'vllm']) data.models.push({ id: type + '-profile', name: type + ' model', engineType: type, artifactPath: '/models/' + type, modelPath: '/models/' + type, sourcePath: '/models/' + type, engineRuntimeId: type === 'llamacpp' ? 'llama' : type === 'sglang' ? 'sg-python' : 'vllm-python', status: 'stopped', available: true, port: 8085, options: {}, env: {}, extraArgs: [] });
  data.hardwareProfile = { family: 'CPU fixture', cpu: { model: 'Fixture CPU', architecture: 'x64', logicalCores: 4 }, os: { platform: 'linux', release: 'fixture' }, memory: { kind: 'unified', physicalTotalBytes: 128 * GiB, availableBytes: 64 * GiB }, gpus: [{ name: 'Fixture shared GPU', vendor: 'nvidia', driverVersion: 'fixture-driver', computeCapability: '12.1' }], cuda: { toolkitVersion: 'fixture-toolkit', driverApiVersion: 'fixture-api' }, compatibility: Object.fromEntries(data.backends.map((row) => [row.id, { status: row.id === 'radiance' ? 'unsupported' : 'needs-build', reasons: [row.id === 'radiance' ? 'Requires AMD HIP or supported x86 kernels' : 'Runtime execution is not validated by hardware detection'] }])) };
  data.occupancy = { sampledAt: '2026-11-03T05:00:00Z', unified: true, pools: [{ id: 'shared', name: '统一物理内存', kind: 'unified', totalBytes: 128 * GiB, usedBytes: 64 * GiB, availableBytes: 64 * GiB, source: 'MemAvailable fixture' }], models: [], notes: ['RSS and GPU allocation views overlap on shared memory.'] };
  data.nativeDiscovery = { provider: { id: 'localinfer', registered: true }, models: [], subagentSelection: { enabled: true, allowedModels: [], requiresFreshSession: true, currentSessionPolicy: 'not-inspected' } };
  return data;
}

function attachSourceBuilds(api) {
  const profiles = localinferFixture().backends.map((backend) => ({ backendId: backend.id, name: backend.name, officialRepository: backend.officialSource || 'https://example.invalid/' + backend.id, sourceStatus: 'verified-repository', accelerators: ['cpu', 'cuda'], buildSystem: backend.launchKind === 'python' ? 'python' : 'cmake', notes: ['Fixture only; no compiler or GPU is started.'] }));
  const jobs = [], writes = [];
  const plan = { id: 'fixture-plan', backendId: 'ninfer', sourcePath: '/fixture/ninfer', revision: 'a'.repeat(40), isolationPrefix: '/fixture/isolated', buildDirectory: '/fixture/isolated/build', jobs: 1, dependencies: [{ id: 'cmake', available: true, reason: 'Fixture tool' }], steps: [{ id: 'compile', command: '/fixture/cmake', args: ['--build', '/fixture/isolated/build', '--parallel', '1'], cwd: '/fixture/ninfer', env: { HF_HUB_OFFLINE: '1' } }], blockers: [], warnings: [], canStart: true, expiresAt: '2099-01-01T00:00:00Z' };
  api.handlers.set('/hardware', () => reply({ hardware: api.data.hardware, hardwareProfile: localinferFixture().hardwareProfile }));
  api.handlers.set('/source-builds/profiles', () => reply({ profiles }));
  api.handlers.set('/source-builds/plan', (body) => { writes.push({ action: 'plan', ...body }); Object.assign(plan, body); return reply({ plan }); });
  api.handlers.set('/source-builds/start', (body) => { writes.push({ action: 'start', ...body }); const job = { id: plan.id, backendId: plan.backendId, type: 'build', status: 'running', step: 'compile', sourcePath: plan.sourcePath }; jobs.unshift(job); return reply({ job }); });
  api.handlers.set('/source-builds', (body) => {
    if (!body) return reply({ profiles, jobs });
    writes.push(body);
    if (body.action === 'fetch') { const job = { id: 'fetch-fixture', backendId: body.source.backendId, type: 'fetch', status: 'queued' }; jobs.unshift(job); return reply({ job }); }
    if (body.action === 'cancel') { const job = jobs.find((row) => row.id === body.id); job.status = 'cancelled'; return reply({ job }); }
    if (body.action === 'register-runtime') { const job = jobs.find((row) => row.id === body.id); api.data.runtimes.push({ ...job.runtimeImport, id: 'built-runtime', status: 'ready' }); return reply({ ok: true }); }
    return reply({ error: { message: 'Unsupported fixture action' } }, 400);
  });
  api.handlers.set('/source-builds?id=fixture-plan&after=0&limit=100', () => reply({ job: jobs.find((row) => row.id === 'fixture-plan'), logs: { entries: [{ sequence: 1, time: 'fixture time', step: 'compile', stream: 'stdout', text: '<script>literal build log</script>' }], nextCursor: 1, truncated: false } }));
  api.handlers.set('/source-builds?id=fixture-plan&after=1&limit=100', () => reply({ job: jobs.find((row) => row.id === 'fixture-plan'), logs: { entries: [], nextCursor: 1, truncated: false } }));
  return { profiles, jobs, writes, plan };
}

function resourceFixture(data = fixture()) {
  const GiB = 1024 ** 3;
  const byNode = {};
  for (const nodeId of ['local', 'spark-2']) {
    const rows = data.models.filter((model) => (model.nodeId || 'local') === nodeId).map((model) => {
      const breakdown = { weightsBytes: 12 * GiB, deviceKVBytes: 4 * GiB, gdnStateBytes: GiB, workspaceBytes: 2 * GiB, hostKVBytes: 8 * GiB, cudaGraphBytes: GiB, otherBytes: GiB };
      return { id: model.id, enabled: model.enabled !== false, active: model.status === 'running', breakdown, components: Object.entries(breakdown).map(([key, value]) => ({ key, bytes: value, deviceBytes: key === 'hostKVBytes' ? 0 : value, hostBytes: key === 'hostKVBytes' ? value : 0, fidelity: 'estimate', source: 'fixture' })), totals: { physicalBytes: 29 * GiB, deviceBytes: 21 * GiB, hostBytes: 8 * GiB, complete: true }, context: { logicalTokens: model.options?.['max-context'] || 262144, concurrency: model.options?.['max-concurrency'] || 1 }, warnings: [], assumptions: [] };
    });
    const aggregate = (subset) => ({ count: subset.length, physicalBytes: subset.length * 29 * GiB, deviceBytes: subset.length * 21 * GiB, hostBytes: subset.length * 8 * GiB, complete: true, breakdown: Object.fromEntries(Object.keys(rows[0]?.breakdown || {}).map((key) => [key, subset.reduce((sum, row) => sum + row.breakdown[key], 0)])), components: rows[0]?.components || [] });
    byNode[nodeId] = { hardware: { name: nodeId, unifiedMemory: true, physicalCapacityBytes: (nodeId === 'local' ? 128 : 64) * GiB, systemAvailableBytes: 48 * GiB, systemUsedBytes: 16 * GiB, cuda: { totalBytes: 120 * GiB, usedBytes: 80 * GiB } }, models: rows, planned: aggregate(rows.filter((row) => row.enabled)), active: aggregate(rows.filter((row) => row.active)), capacity: { projectedUsedBytes: 74 * GiB }, warnings: [] };
  }
  return { ...byNode.local, byNode };
}

function fakeReact() {
  const fibers = new Map();
  let active = null;
  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) { return { type, key: props?.key, props: { ...props, children: children.flat(Infinity) } }; },
    useSyncExternalStore(_subscribe, snapshot) { return snapshot(); },
    useState(initial) {
      const fiber = active;
      const index = fiber.index++;
      if (!(index in fiber.values)) fiber.values[index] = typeof initial === 'function' ? initial() : initial;
      return [fiber.values[index], (value) => { fiber.values[index] = typeof value === 'function' ? value(fiber.values[index]) : value; }];
    },
    useRef(initial) {
      const [value] = React.useState(() => ({ current: initial }));
      return value;
    },
    useEffect() {},
  };
  function render(node, path = 'root') {
    if (node == null || typeof node === 'boolean') return null;
    if (Array.isArray(node)) return node.map((child, index) => render(child, path + ':' + index));
    if (typeof node !== 'object') return node;
    if (!Object.hasOwn(node, 'type')) throw new TypeError('Objects are not valid as a React child');
    if (node.type === React.Fragment) return render(node.props.children, path + ':fragment');
    if (typeof node.type === 'function') {
      const key = path + ':' + node.type.name + ':' + (node.key ?? '');
      const previous = active;
      active = fibers.get(key) || { values: [], index: 0 };
      active.index = 0;
      fibers.set(key, active);
      const result = node.type(node.props);
      active = previous;
      return render(result, key);
    }
    return { ...node, props: { ...node.props, children: render(node.props.children, path + ':' + node.type) } };
  }
  return { React, render };
}

function load(overrides = {}) {
  let envelope;
  const react = fakeReact();
  const sandbox = {
    window: { __ModuleLoader__: { load(value) { envelope = value; } } },
    console, AbortController, setTimeout, clearTimeout, Intl, URL,
    fetch: async () => { throw new Error('unexpected request'); },
    ...overrides,
  };
  vm.runInNewContext(source, sandbox, { filename: clientPath.pathname });
  assert.equal(envelope.id, 'dsh-localinfer');
  const exports = envelope.factory((name) => { assert.equal(name, 'react'); return react.React; });
  return { ...react, exports, sandbox };
}

function backend(initial = fixture()) {
  const data = json(initial), calls = [], timers = new Map(), handlers = new Map();
  let timerId = 0;
  const runtime = {
    setTimeout(callback, delay) { const id = ++timerId; timers.set(id, { callback, delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
    now: () => 1700000000000,
    async fetch(url, options) {
      const path = url.replace('/plugins/dsh-localinfer', '');
      const body = options.body ? JSON.parse(options.body) : undefined;
      calls.push({ path, ...options, body });
      if (handlers.has(path)) return handlers.get(path)(body, options);
      const model = body?.id ? data.models.find((item) => item.id === body.id) : undefined;
      if (path === '/status') return reply(data);
      if (path === '/configure') { Object.assign(model, body.patch); return reply({ ok: true }); }
      if (path === '/start') { model.status = 'starting'; data.activeModelId = body.id; return reply({ ok: true }); }
      if (path === '/stop') { model.status = 'stopped'; return reply({ ok: true }); }
      if (path === '/convert') { model.status = 'converting'; return reply({ ok: true }); }
      if (path === '/scan') return reply({ ok: true });
      if (path === '/settings') { Object.assign(data.settings, body); data.engine.path = body.enginePath; return reply({ ok: true }); }
      if (path.startsWith('/logs?model=')) return reply({ logs: ['selected ' + decodeURIComponent(path.split('=')[1]), '<script>literal log</script>'] });
      if (path === '/resources') {
        const simulated = json(data);
        Object.assign(simulated.models.find((entry) => entry.id === body.id), body.patch || {});
        return reply({ resources: resourceFixture(simulated) });
      }
      if (path === '/nodes') return reply({ ok: true });
      if (path === '/test') return reply({ ok: true, text: '你好，来自本地模型。', reasoning: '本地推理过程', metrics: { tokensPerSecond: 42 } });
      return reply({ error: { message: 'not found' } }, 404);
    },
  };
  return { data, calls, timers, handlers, runtime };
}
function reply(payload, status = 200) { return { ok: status >= 200 && status < 300, status, async json() { return json(payload); } }; }
function advertiseManagedDirectory(api, path = '') {
  api.data.managedStorage = { path };
  const save = ({ managedDirectory }) => {
    api.data.managedStorage.path = managedDirectory;
    return reply({ ok: true });
  };
  api.handlers.set('/settings', save);
  return save;
}
function setup(initial) {
  const loaded = load(), api = backend(initial);
  const controller = loaded.exports.createController(api.runtime);
  return { ...loaded, api, controller };
}
function flatten(node) {
  if (node == null) return [];
  if (Array.isArray(node)) return node.flatMap(flatten);
  if (typeof node !== 'object') return [node];
  return [node, ...flatten(node.props?.children)];
}
function strings(node) { return flatten(node).filter((item) => typeof item === 'string' || typeof item === 'number').join(' '); }
function elements(node, predicate) { return flatten(node).filter((item) => item && typeof item === 'object' && predicate(item)); }
function element(node, predicate) { const result = elements(node, predicate)[0]; assert.ok(result, 'expected element in tree'); return result; }

function deploymentsFixture() {
  const GiB = 1024 ** 3;
  return {
    policy: { family: 'IPv6', fallback: false },
    topology: {
      nodes: [
        { id: 'spark-1', name: 'Spark 01', hostname: 'spark-01.local', status: 'online', memoryKind: 'unified', memoryTotalBytes: 121.69 * GiB, memoryAvailableBytes: 40 * GiB },
        { id: 'spark-2', name: 'Spark 02', hostname: 'spark-02.local', status: 'online', memoryKind: 'unified', memoryTotalBytes: 121.69 * GiB, memoryAvailableBytes: 100 * GiB, storageAvailableBytes: 3400 * GiB },
      ],
      links: [
        { id: 'cx7-1', name: 'CX7 01', speedGbps: 200, measuredGbps: 99.3, transport: 'IPv6 RoCE v2', status: 'up' },
        { id: 'cx7-2', name: 'CX7 02', speedGbps: 200, measuredGbps: 99.33, transport: 'IPv6 RoCE v2', status: 'up' },
      ],
    },
    models: [
      { id: 'glm/5.3', name: 'GLM-5.3 Flash', repo: 'example/GLM-5.3-Flash', revision: 'abcdef0123456789', format: 'EXL3', quantization: 'backend-selected', engine: 'TensorFold', placement: ['spark-1', 'spark-2'], status: 'downloading', stage: 'downloading', bytesDone: GiB, bytesTotal: 4 * GiB, filesDone: 1, filesTotal: 4, sha256Verified: false, actions: ['pause'], contextWindow: 65536, port: 19001, notes: ['由后端提供的部署说明'] },
      { id: 'qwen-next', name: 'Qwen3.8 Flash Next', repo: 'example/Qwen3.8-Flash-Next', revision: 'qwen-revision', format: 'NVFP4', engine: 'backend-engine', placement: '双机', status: 'downloaded', bytesDone: 8 * GiB, bytesTotal: 8 * GiB, filesDone: 8, filesTotal: 8, sha256Verified: true, actions: ['start'] },
      { id: 'deepseek-exp', name: 'DeepSeek V4.1 Flash1017', status: 'blocked', stage: 'blocked', bytesDone: 0, bytesTotal: 12 * GiB, filesDone: 0, filesTotal: 12, actions: [], error: { message: '双机适配尚未验收' }, notes: ['原始方案需要 4 机，双机量化与 Engram 分层为实验方案。'] },
    ],
    updatedAt: '2026-10-29T14:00:00+08:00',
  };
}

function effectiveDeploymentsFixture() {
  const data = deploymentsFixture();
  data.schemaVersion = 2; data.effectivePlan = { id: 'deployment-plan', source: '/fixture/current/deployment-plan.json', updatedAt: '2026-11-11T00:00:00Z', observedAt: '2026-11-16T04:00:00Z' };
  for (const model of data.models) Object.assign(model, { backendId: 'tensorfold', authority: { kind: 'production-bound', source: '/fixture/current/deployment-plan.json', updatedAt: '2026-11-11T00:00:00Z', controllerSource: '/fixture/controller.py' }, runtime: { selected: true, installed: true, version: '1.1.9', imageTag: 'tensorfold-glm:1104-current', imageId: 'fixture-image', bindingStatus: 'bound', installedAt: '2026-11-06T00:00:00Z', wholeModelInferencePassed: false }, artifacts: { localPresent: true, complete: true, missingCount: 0, checkedAt: '2026-11-16T04:00:00Z', verifiedAt: '2026-10-29T00:00:00Z', verificationSource: '/fixture/checksum-receipt.json' }, live: { status: 'offline', checkedAt: '2026-11-16T04:00:00Z', endpointHealthy: false, source: '/v1/models' }, benchmark: { status: 'not_run', checkedAt: null, source: null }, acceptance: null, history: [], actionBlockers: [] });
  const deep = data.models[2]; Object.assign(deep, { repo: 'Mia-AiLab/DeepSeek-V4.1-Flash-1017-EXL3-EAQ-v1-2.9-bpw', revision: '45ee-current', engine: 'TensorFold native1.0.2 / Mia TP2 EXL3', format: 'safetensors', quantization: 'EXL3 EAQ 2.9 bpw', contextWindow: 32768, port: 18326, status: 'blocked', stage: 'preparation_required', actions: ['start', 'test'], authority: { kind: 'benchmark-candidate', source: '/fixture/current/deployment-plan.json' }, runtime: { selected: false, installed: true, version: '1.0.2', imageTag: 'tensorfold-dsv41:mia-tp2', bindingStatus: 'pending', wholeModelInferencePassed: false }, benchmark: { status: 'passed', checkedAt: '2026-11-11T00:00:00Z', source: '/fixture/benchmark/RESULTS-SUMMARY.json', contextWindow: 32768, parallel: 1, physicalRanks: [{ logicalRank: 0, host: 'worker' }, { logicalRank: 1, host: 'head' }] }, actionBlockers: [{ action: 'start', code: 'MIA_PREPARATION_REQUIRED', message: 'Production worker-leader binding is pending' }, { action: 'test', code: 'MIA_PREPARATION_REQUIRED', message: 'Production worker-leader binding is pending' }], history: [{ kind: 'retired-model', source: '/fixture/deletion-result.json', repo: 'legacy/DeepSeek-1017-GGUF', revision: 'old', weightsDeletedAt: '2026-11-10T00:00:00Z', deletionReceipt: '/fixture/deletion-result.json' }] });
  data.topology.links = [{ id: 'rail0', name: 'RoCE rail 0', speedGbps: 200, status: 'historical', historicalMeasurement: { measuredGbps: 99.3, observedAt: '2026-10-29T00:00:00Z', source: '/fixture/old-link-test.json' } }];
  return data;
}

function attachDeployments(api, initial = deploymentsFixture()) {
  const data = json(initial), writes = [];
  api.handlers.set('/deployments', (body) => { if (body) writes.push(body); return reply(body ? { ok: true } : data); });
  return { data, writes };
}

test('structured node health errors stay renderable even while the nodes section is collapsed', async () => {
  const data = fixture();
  data.nodes = [{ id: 'spark-b', name: '远端 TensorFold Spark', kind: 'ssh', health: { status: 'offline', error: { code: 'SSH_AGENT_FAILURE', message: '远端状态读取失败' } }, models: [], capabilities: {} }];
  const { controller, exports, React, render } = setup(data);
  await controller.refresh();
  const tree = render(React.createElement(exports.Studio, { controller }));
  assert.ok(element(tree, (node) => node.props.className === 'ninfer-studio'));
  const error = element(tree, (node) => node.props.className === 'ninfer-node-error');
  assert.match(strings(error), /远端状态读取失败/);
  assert.equal(typeof error.props.title, 'string');
  const health = element(tree, (node) => String(node.props.className || '').includes('ninfer-node-health--offline'));
  assert.equal(health.props.title, '远端状态读取失败');
  assert.doesNotMatch(strings(error), /\[object Object\]/);
  controller.dispose();
});

test('long error messages collapse without losing structured details or legacy short messages', () => {
  const { exports, React, render } = load();
  const message = '远端服务异常 ' + 'checkpoint_revision_without_spaces_'.repeat(140);
  const tree = render(React.createElement(exports.ErrorMessage, { value: { code: 'STATUS_PROBE', message, details: { target: 'TensorFold' } } }));
  const details = element(tree, (node) => node.type === 'details');
  assert.ok(!details.props.open);
  const summary = element(tree, (node) => node.type === 'summary');
  assert.ok(strings(summary).length < 200);
  const full = strings(element(tree, (node) => node.type === 'pre'));
  assert.match(full, /STATUS_PROBE/); assert.match(full, /TensorFold/); assert.ok(full.includes(message));
  const short = render(React.createElement(exports.ErrorMessage, { value: '普通错误' }));
  assert.equal(short.type, 'span'); assert.equal(strings(short), '普通错误');
});

test('model catalogs and the model workspace keep two columns at every panel width', async () => {
  const css = await readFile(new URL('../lib/style.css', import.meta.url), 'utf8');
  const grids = [...css.matchAll(/\.ninfer-models\s*\{([^}]+)\}/g)];
  assert.equal(grids.length, 1, 'the narrow layout must not override the grid');
  assert.match(grids[0][1], /display:\s*grid/);
  assert.match(grids[0][1], /grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\)/);
  assert.match(css, /\.ninfer-models\.is-scrollable\s*\{[^}]+overflow-y:\s*auto/);
  const workspaceRules = [...css.matchAll(/\.localinfer-model-workspace\s*\{([^}]+)\}/g)].map(([, rule]) => rule);
  const workspaceColumns = workspaceRules.flatMap(rule => rule.match(/grid-template-columns:\s*[^;]+/g) ?? []);
  assert.deepEqual(workspaceColumns, ['grid-template-columns: repeat(2, minmax(0, 1fr))'], 'narrow panels must preserve the equal left and right columns');
  assert.match(workspaceRules[0], /align-items:\s*stretch/);
  assert.match(css, /\.localinfer-model-workspace > \.localinfer-launch\s*\{[^}]+grid-column:\s*1\s*\/\s*-1/);
});

// Behavioral coverage is deliberately independent of a browser or installed packages.
test('handwritten envelope uses native slots and layout services', () => {
  const { exports } = load();
  assert.deepEqual(json(exports.inject), ['slots', 'layout']);
  assert.equal(exports.PANEL_ID, 'dsh-localinfer');
});

test('all schema fields and unknown persisted flags are editable without losing defaults', () => {
  const { exports } = load();
  const data = fixture(), draft = exports.makeDraft(data.models[0]);
  const fields = exports.schemaFor(data.schema, draft.options);
  assert.equal(fields.length, 5);
  assert.equal(fields.find((field) => field.key === 'future').group, '其他参数');
  const patch = exports.buildPatch(draft, data.schema);
  assert.deepEqual(json(patch.options), { threads: 8, 'flash-attn': true, future: 'kept' });
  assert.ok(!Object.hasOwn(patch.options, 'new-option'));
  draft.options['cache-type'] = 'q8_0';
  draft.options['new-option'] = '0.25';
  draft.options['flash-attn'] = 'false';
  assert.deepEqual(json(exports.buildPatch(draft, data.schema).options), { threads: 8, 'flash-attn': false, 'cache-type': 'q8_0', 'new-option': 0.25, future: 'kept' });
});

test('validation rejects bad ports, numeric limits, choices and malformed advanced JSON', () => {
  const { exports } = load(), data = fixture();
  const draft = exports.makeDraft(data.models[0]);
  draft.port = '65536'; assert.throws(() => exports.buildPatch(draft, data.schema), /端口/);
  draft.port = '8080'; draft.options.threads = 'NaN'; assert.throws(() => exports.buildPatch(draft, data.schema), /有效数字/);
  draft.options.threads = '0'; assert.throws(() => exports.buildPatch(draft, data.schema), /不能小于/);
  draft.options.threads = '257'; assert.throws(() => exports.buildPatch(draft, data.schema), /不能大于/);
  draft.options.threads = '4'; draft.options['cache-type'] = 'bad'; assert.throws(() => exports.buildPatch(draft, data.schema), /可用选项/);
  delete draft.options['cache-type']; draft.envText = '{'; assert.throws(() => exports.buildPatch(draft, data.schema), /JSON/);
  draft.envText = '{"CUDA_VISIBLE_DEVICES":0}'; assert.throws(() => exports.buildPatch(draft, data.schema), /字符串/);
  draft.envText = '{"CUDA_VISIBLE_DEVICES":"0"}'; draft.extraArgsText = '[1]'; assert.throws(() => exports.buildPatch(draft, data.schema), /字符串数组/);
  draft.extraArgsText = '["--future-flag", "literal $(text)"]';
  assert.deepEqual(json(exports.buildPatch(draft, data.schema).extraArgs), ['--future-flag', 'literal $(text)']);
});

test('polling keeps per-model dirty drafts and detects external configuration changes', async () => {
  const { controller, api, exports } = setup();
  await controller.refresh();
  controller.edit('qwen', { port: '9000' });
  controller.select('draft/2'); controller.edit('draft/2', { draftPath: '/another/draft' });
  api.data.models[0].port = 8088;
  await controller.refresh();
  const state = controller.getSnapshot();
  assert.equal(state.selectedId, 'draft/2');
  assert.equal(state.drafts.qwen.value.port, '9000');
  assert.equal(state.drafts.qwen.conflict, true);
  assert.equal(state.drafts['draft/2'].value.draftPath, '/another/draft');
  assert.equal(exports.dirty(state.drafts.qwen), true);
  controller.discard('qwen'); assert.equal(controller.getSnapshot().drafts.qwen.value.port, '8088');
  controller.dispose();
});

test('save-and-start orders configure before async start and sends exact same-origin JSON', async () => {
  const { controller, api, exports } = setup();
  await controller.refresh();
  controller.edit('qwen', { artifactPath: ' /new/artifact ', port: '9000' });
  controller.editOption('qwen', 'threads', '16');
  assert.equal(await controller.startModel('qwen'), true);
  const actions = api.calls.filter((call) => call.method === 'POST');
  assert.deepEqual(actions.map((call) => call.path), ['/configure', '/start']);
  assert.equal(actions[0].body.patch.port, 9000);
  assert.equal(actions[0].body.patch.artifactPath, '/new/artifact');
  assert.equal(actions[0].body.patch.options.threads, 16);
  assert.deepEqual(actions[1].body, { id: 'qwen' });
  assert.equal(actions.every((call) => call.credentials === 'same-origin' && call.headers['Content-Type'] === 'application/json'), true);
  assert.equal(controller.getSnapshot().data.models[0].status, 'starting');
  assert.equal(exports.dirty(controller.getSnapshot().drafts.qwen), false);
  assert.equal(controller.getSnapshot().busy, null);
  controller.dispose();
});

test('resetting one option and all options preserves explicit false and actually clears saved overrides', async () => {
  const { controller, api } = setup();
  await controller.refresh();
  controller.editOption('qwen', 'flash-attn', false);
  controller.editOption('qwen', 'threads', '');
  await controller.save('qwen');
  assert.deepEqual(api.data.models[0].options, { 'flash-attn': false, future: 'kept' });
  controller.resetOptions('qwen'); await controller.save('qwen');
  assert.deepEqual(api.data.models[0].options, { 'ngram-draft-tokens': 0 });
  controller.dispose();
});

test('conversion saves modified source/draft paths before starting the asynchronous job', async () => {
  const { controller, api } = setup();
  await controller.refresh(); controller.select('draft/2');
  controller.edit('draft/2', { sourcePath: '/changed/source', draftPath: '/changed/draft' });
  assert.equal(await controller.convert('draft/2'), true);
  const actions = api.calls.filter((call) => call.method === 'POST');
  assert.deepEqual(actions.map((call) => call.path), ['/configure', '/convert']);
  assert.equal(api.data.models[1].sourcePath, '/changed/source');
  assert.equal(controller.getSnapshot().data.models[1].status, 'converting');
  controller.dispose();
});

test('workspace settings have independent dirty handling and are saved via the settings API', async () => {
  const { controller, api, exports } = setup();
  await controller.refresh();
  controller.editSettings({ enginePath: ' /opt/new/ninfer ', rootsText: '/one\n/two\n/one', startupTimeoutMs: '600000', idleUnloadSeconds: '300' });
  await controller.refresh();
  assert.equal(exports.dirty(controller.getSnapshot().settingsDraft), true);
  assert.equal(await controller.saveSettings(), true);
  const call = api.calls.find((entry) => entry.path === '/settings');
  assert.deepEqual(call.body, { enginePath: '/opt/new/ninfer', rpcEnginePath: '', llamaEnginePath: '', modelRoots: ['/one', '/two'], startupTimeoutMs: 600000, idleUnloadSeconds: 300, multiModel: true, maxLoadedModels: 0 });
  assert.equal(exports.dirty(controller.getSnapshot().settingsDraft), false);
  controller.editSettings({ idleUnloadSeconds: '-1' });
  assert.equal(await controller.saveSettings(), false);
  assert.match(controller.getSnapshot().error, /非负整数/);
  controller.dispose();
});

test('action errors retain edits, surface the API message, and release the busy state', async () => {
  const { controller, api, exports } = setup();
  await controller.refresh(); controller.edit('qwen', { port: '9000' });
  api.handlers.set('/configure', () => reply({ error: { message: '端口已被占用' } }, 409));
  assert.equal(await controller.startModel('qwen'), false);
  assert.equal(controller.getSnapshot().error, '端口已被占用');
  assert.equal(controller.getSnapshot().busy, null);
  assert.equal(exports.dirty(controller.getSnapshot().drafts.qwen), true);
  assert.ok(!api.calls.some((call) => call.path === '/start'));
  controller.dispose();
});

test('log requests URL-encode the selected model and preserve text literally', async () => {
  const { controller, api } = setup();
  await controller.refresh(); await controller.refreshLogs('draft/2');
  assert.ok(api.calls.some((call) => call.path === '/logs?model=draft%2F2'));
  assert.deepEqual(json(controller.getSnapshot().logs['draft/2']), ['selected draft/2', '<script>literal log</script>']);
  controller.dispose();
});

test('model logs display remote engine output and keep local records when the SSH query fails', async () => {
  const data = fixture();
  data.models[0].remoteBinding = { runtimeName: 'SSH runtime' };
  const { controller, api, exports, React, render } = setup(data);
  let result = { logs: ['本机启动记录'], remoteLogs: ['<engine> loading', ''], remoteProcess: { status: 'running', pid: 9876 } };
  api.handlers.set('/logs?model=qwen', () => reply(result));
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  element(view(), node => node.props.id === 'ninfer-tab-logs').props.onClick();
  await controller.refreshLogs('qwen');
  const status = () => element(view(), node => node.props['data-remote-process-status']);
  assert.match(strings(status()), /PID 9876/);
  assert.deepEqual(json(controller.getSnapshot().logs.qwen), ['本机启动记录', '[SSH] <engine> loading']);
  assert.equal(strings(element(view(), node => node.type === 'pre' && node.props['aria-label'] === '日志内容')), '本机启动记录\n[SSH] <engine> loading');
  result = { logs: result.logs, remoteLogs: ['engine startup failed'], remoteProcess: { status: 'stopped', pid: null } };
  await controller.refreshLogs('qwen');
  assert.equal(status().props['data-remote-process-status'], 'stopped');
  assert.match(strings(view()), /\[SSH\] engine startup failed/);
  result = { logs: result.logs, remoteProcessError: '读取 SSH 日志和进程状态超时' };
  await controller.refreshLogs('qwen');
  assert.equal(elements(view(), node => node.props['data-remote-process-status']).length, 0);
  assert.match(strings(view()), /读取 SSH 日志和进程状态超时/);
  assert.deepEqual(json(controller.getSnapshot().logs.qwen), ['本机启动记录']);
  controller.dispose();
});

test('test requests accept long-running responses, reasoning and metrics; stopping cancels the wait', async () => {
  const { controller, api } = setup();
  await controller.refresh();
  assert.equal(await controller.test('qwen', '  你好  ', '128'), true);
  const first = api.calls.find((call) => call.path === '/test');
  assert.deepEqual(first.body, { id: 'qwen', prompt: '你好', maxTokens: 128 });
  assert.equal(controller.getSnapshot().tests.qwen.result.metrics.tokensPerSecond, 42);
  assert.equal(controller.getSnapshot().tests.qwen.result.reasoning, '本地推理过程');
  api.handlers.set('/test', (_body, options) => new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted')))));
  const waiting = controller.test('qwen', 'slow', 32);
  assert.equal(controller.getSnapshot().tests.qwen.pending, true);
  assert.equal([...api.timers.values()].filter((timer) => timer.delay === 15000).length, 0, 'test request must not use the short API timeout');
  await controller.stopModel('qwen');
  assert.equal(await waiting, false);
  assert.match(controller.getSnapshot().tests.qwen.error, /取消等待/);
  controller.dispose();
});

test('a newer status response wins over an older aborted response', async () => {
  const { controller, api } = setup();
  let resolveOld;
  api.handlers.set('/status', () => new Promise((resolve) => { resolveOld = resolve; }));
  const oldRequest = controller.refresh();
  api.handlers.delete('/status'); api.data.models[0].port = 9001;
  await controller.refresh(true);
  const oldData = fixture(); oldData.models[0].port = 7777; resolveOld(reply(oldData));
  await oldRequest;
  assert.equal(controller.getSnapshot().data.models[0].port, 9001);
  controller.dispose();
});

test('native registrations are keyed correctly and disposal removes CSS, timers and requests', async () => {
  const api = backend(), links = [], effects = [], registrations = [];
  const document = { head: { appendChild(link) { links.push(link); } }, createElement(tag) { return { tag, setAttribute(name, value) { this[name] = value; }, remove() { links.splice(links.indexOf(this), 1); } }; } };
  const { exports } = load({ document, fetch: api.runtime.fetch, setTimeout: api.runtime.setTimeout, clearTimeout: api.runtime.clearTimeout });
  let selected;
  exports.apply({
    effect(callback) { const dispose = callback(); effects.push(dispose); },
    layout: { selectPanel(id) { selected = id; } },
    slots: { inject(name, callback) { const dispose = callback(); effects.push(dispose); }, register(options, Component) { registrations.push({ options, Component }); return () => {}; } },
  });
  await flush();
  assert.equal(links[0].href, '/plugins/dsh-localinfer/style.css');
  assert.equal(links[0]['data-plugin-css'], 'dsh-localinfer/style.css');
  assert.deepEqual(registrations.map((entry) => entry.options.name), ['main', 'main', 'sidebar.panellist', 'sidebar.footer.action']);
  assert.equal(registrations[0].options.key, 'dsh-localinfer');
  assert.equal(registrations[1].options.key, 'dsh-ninfer', 'legacy panel selection remains renderable without adding a second sidebar entry');
  assert.equal(registrations[0].options.key, registrations[2].options.id);
  assert.equal(registrations[2].options.label, 'LocalInfer');
  assert.ok(api.timers.size > 0);
  for (const dispose of effects.reverse()) if (typeof dispose === 'function') dispose();
  await flush();
  assert.equal(links.length, 0);
  assert.equal(api.timers.size, 0);
  assert.equal(selected, undefined);
});

test('DSH language changes repaint LocalInfer without dropping unsaved parameters', async () => {
  const api = backend();
  const english = JSON.parse(await readFile(new URL('../lib/locale-en.json', import.meta.url), 'utf8'));
  api.handlers.set('/locale/en', () => reply(english));
  let languageChanged;
  const document = {
    documentElement: { lang: 'zh-CN' },
    createElement() { return { setAttribute() {}, remove() {} }; },
    head: { appendChild() {} },
  };
  class LanguageObserver {
    constructor(listener) { languageChanged = listener; }
    observe(target, options) {
      assert.equal(target, document.documentElement);
      assert.deepEqual(json(options), { attributes: true, attributeFilter: ['lang'] });
    }
    disconnect() { languageChanged = undefined; }
  }
  const effects = [];
  const { exports, render } = load({ document, MutationObserver: LanguageObserver, fetch: api.runtime.fetch,
    setTimeout: api.runtime.setTimeout, clearTimeout: api.runtime.clearTimeout });
  let panel;
  exports.apply({
    effect(callback) { effects.push(callback()); },
    slots: {
      inject(_name, callback) { effects.push(callback()); },
      register(options, Component) { if (options.key === exports.PANEL_ID) panel = Component; return () => {}; },
    },
  });
  try {
    await flush();
    const view = () => render(panel());
    const field = (tree) => element(tree, (node) => node.props.id === 'ninfer-option-threads');
    const settings = (tree) => strings(element(tree, (node) => node.props.id === 'ninfer-tab-settings'));
    const chineseView = view();
    assert.equal(chineseView.props.lang, 'zh-CN');
    assert.equal(settings(chineseView), '设置');
    field(chineseView).props.onChange({ target: { value: '12' } });

    document.documentElement.lang = 'en-US';
    languageChanged();
    await flush();
    const englishView = view();
    assert.equal(englishView.props.lang, 'en');
    assert.equal(settings(englishView), 'Settings');
    assert.match(strings(englishView), /Compute threads/);
    assert.match(strings(englishView), /Resource usage/);
    assert.equal(field(englishView).props.value, '12');

    document.documentElement.lang = 'zh-CN';
    languageChanged();
    const reverted = view();
    assert.equal(reverted.props.lang, 'zh-CN');
    assert.equal(settings(reverted), '设置');
    assert.equal(field(reverted).props.value, '12');
    assert.equal(api.calls.filter(({ path }) => path === '/locale/en').length, 1);
  } finally {
    for (const dispose of effects.reverse()) dispose?.();
  }
  assert.equal(languageChanged, undefined);
});

test('native React view renders every schema flag, real hardware values, paths and editable advanced JSON', async () => {
  const { controller, render, React, exports } = setup();
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  let tree = view();
  assert.match(strings(tree), /NVIDIA GB10/);
  assert.match(strings(tree), /128 GiB/);
  assert.equal(strings(element(tree, (node) => node.props.id === 'ninfer-tab-settings')), '设置');
  assert.match(strings(tree), /--new-option/);
  assert.match(strings(tree), /--future/);
  assert.equal(element(tree, (node) => node.props.id === 'ninfer-path-sourcePath').props.value, '/models/qwen/source');
  assert.ok(element(tree, (node) => node.props.id === 'ninfer-json-env'));
  const search = element(tree, (node) => node.props['aria-label'] === '搜索引擎参数');
  search.props.onChange({ target: { value: '新增参数' } }); tree = view();
  assert.match(strings(tree), /--new-option/); assert.doesNotMatch(strings(tree), /--threads/);
  search.props.onChange({ target: { value: 'CPU 线程数' } }); tree = view();
  assert.match(strings(tree), /--threads/); assert.doesNotMatch(strings(tree), /--new-option/);
  search.props.onChange({ target: { value: '--cache-type' } }); tree = view();
  assert.ok(element(tree, (node) => node.props.id === 'ninfer-option-cache-type'));
  assert.doesNotMatch(strings(tree), /--threads/);
  const testTab = element(tree, (node) => node.props.role === 'tab' && strings(node) === '试运行');
  testTab.props.onClick(); tree = view();
  assert.ok(element(tree, (node) => node.props.id === 'ninfer-prompt'));
  assert.ok(element(tree, (node) => node.type === 'button' && strings(node).includes('发送测试')).props.disabled);
  assert.equal(elements(tree, (node) => 'dangerouslySetInnerHTML' in node.props).length, 0);
  controller.dispose();
});

test('sidebar quick action uses the selected model and collapsed native control has a useful accessible name', async () => {
  const { controller, render, React, exports, api } = setup();
  await controller.refresh(); controller.select('draft/2');
  let tree = render(React.createElement(exports.QuickAction, { controller, wide: false, open() {} }));
  assert.equal(element(tree, (node) => node.type === 'button').props['aria-label'], '加载 草稿模型');
  assert.equal(element(tree, (node) => node.type === 'button').props.disabled, true);
  controller.select('qwen');
  tree = render(React.createElement(exports.QuickAction, { controller, wide: false, open() {} }));
  element(tree, (node) => node.type === 'button').props.onClick(); await flush();
  assert.equal(api.calls.find((call) => call.path === '/start').body.id, 'qwen');
  controller.dispose();
});

test('context and KV have 128K/256K/1M/4M presets and concurrency has 1/2/4/8', async () => {
  const data = fixture();
  for (const key of ['max-context', 'kvmem-budget', 'kvmem-gen-reserve', 'kv-capacity']) data.schema.push({ key, type: 'number', label: key, group: '模型与上下文', min: 128, max: 4194304, step: 128 });
  data.schema.push({ key: 'max-concurrency', type: 'number', label: '并发请求', group: '模型与上下文', min: 1, max: 8, step: 1 });
  const { controller, exports, render, React } = setup(data);
  await controller.refresh();
  assert.deepEqual(json(exports.numericSpec(data.schema.at(-1), '1').presets), [1, 2, 4, 8]);
  assert.deepEqual(json(exports.numericSpec(data.schema.find((field) => field.key === 'max-context'), '262144').presets), [131072, 262144, 1048576, 4194304]);
  let tree = render(React.createElement(exports.Studio, { controller }));
  const option = element(tree, (node) => node.props.className === 'ninfer-parameter' && strings(node).includes('--max-context'));
  assert.equal(elements(option, (node) => node.type === 'input' && node.props.type === 'range').length, 1);
  assert.equal(elements(option, (node) => node.type === 'input' && node.props.type === 'number').length, 1);
  element(option, (node) => node.type === 'button' && strings(node) === '4M').props.onClick();
  assert.equal(exports.buildPatch(controller.getSnapshot().drafts.qwen.value, data.schema).options['max-context'], 4194304);
  tree = render(React.createElement(exports.Studio, { controller }));
  const group = element(tree, (node) => node.type === 'details' && node.props['aria-label'] === '上下文与 KV');
  assert.equal(group.props.open, true);
  controller.dispose();
});

test('engine groups collapse by category and dynamic model catalogs are not limited to three entries', async () => {
  const data = fixture();
  for (let index = 0; index < 210; index++) data.schema.push({ key: 'dynamic-' + index, type: index % 2 ? 'boolean' : 'number', label: '动态参数 ' + index, group: '扩展分类 ' + index % 8 });
  for (let index = 0; index < 5; index++) data.models.push({ ...data.models[0], id: 'extra-' + index, name: '派生模型 ' + index, options: {} });
  const { controller, exports, React, render } = setup(data);
  await controller.refresh();
  const tree = render(React.createElement(exports.Studio, { controller }));
  assert.equal(elements(tree, (node) => node.type === 'article' && String(node.props.className).includes('ninfer-model')).length, 7);
  const groups = elements(tree, (node) => node.type === 'details' && String(node.props.className).includes('ninfer-parameter-group'));
  assert.ok(groups.length >= 8);
  assert.ok(groups.every((group) => group.props.open === false));
  assert.match(strings(tree), /--dynamic-209/);
  controller.dispose();
});

test('reasoning presets remain model-specific, accept custom labels, and sync the native default', async () => {
  const { controller, exports } = setup();
  const qwen = exports.makeDraft({ ...fixture().models[0], id: 'qwen3.8-27b', name: 'Qwen3.8' });
  assert.deepEqual(json(exports.parseReasoning(qwen.reasoningEffortsText)).map((effort) => effort.id), ['none', 'low', 'medium', 'xhigh']);
  const kat = exports.makeDraft({ ...fixture().models[0], id: 'kat', name: 'KAT', reasoningEfforts: [{ id: 'none', name: '关闭' }, { id: 'medium', name: '开启' }], defaultReasoningEffort: 'medium' });
  assert.equal(exports.parseReasoning(kat.reasoningEffortsText).length, 2);
  assert.throws(() => exports.parseReasoning('[{"id":"invented"}]'), /不重复的/);
  assert.throws(() => exports.parseReasoning('[{"id":"low"},{"id":"low"}]'), /不重复的/);
  assert.throws(() => exports.parseReasoning('[]'), /至少包含一项/);
  await controller.refresh();
  controller.edit('qwen', { reasoningEffortsText: '[{"id":"none","name":"关闭"},{"id":"medium","name":"均衡"}]' });
  controller.editReasoningDefault('qwen', 'medium');
  const patch = exports.buildPatch(controller.getSnapshot().drafts.qwen.value, fixture().schema);
  assert.equal(patch.defaultReasoningEffort, 'medium');
  assert.equal(patch.options['default-reasoning-effort'], 'medium');
  assert.deepEqual(json(patch.reasoningEfforts), [{ id: 'none', name: '关闭' }, { id: 'medium', name: '均衡' }]);
  controller.dispose();
});

test('planned-model and coexistence switches save only their own fields and do not load models', async () => {
  const { controller, api } = setup();
  await controller.refresh(); controller.edit('qwen', { port: '9000' });
  assert.equal(await controller.setEnabled('qwen', false), true);
  assert.equal(await controller.setMultiModel(true), true);
  const writes = api.calls.filter((call) => call.method === 'POST');
  assert.deepEqual(writes.map((call) => [call.path, call.body]), [['/configure', { id: 'qwen', patch: { enabled: false } }], ['/settings', { multiModel: true }]]);
  assert.equal(controller.getSnapshot().drafts.qwen.value.port, '9000');
  assert.equal(api.data.models[0].port, 8080);
  assert.ok(!api.calls.some((call) => call.path === '/start'));
  controller.dispose();
});

test('resource preview simulates the full dirty patch without persisting it', async () => {
  const data = fixture(); data.schema.push({ key: 'max-context', type: 'number', group: '上下文', min: 128, max: 4194304 });
  const { controller, api } = setup(data);
  await controller.refresh(); controller.editOption('qwen', 'max-context', '1048576');
  const original = json(api.data.models[0]);
  assert.equal(await controller.estimate('qwen'), true);
  const request = api.calls.find((call) => call.path === '/resources');
  assert.equal(request.body.patch.options['max-context'], 1048576);
  assert.deepEqual(api.data.models[0], original);
  assert.equal(controller.getSnapshot().resourcePending.qwen, false);
  assert.equal(controller.getSnapshot().resourceEstimates.qwen.value.byNode.local.models[0].context.logicalTokens, 1048576);
  controller.dispose();
});

test('unified memory graph uses one physical pool and node capacities are never combined', async () => {
  const data = fixture(); data.models[0].nodeId = 'spark-2'; data.resources = resourceFixture(data);
  data.nodes = [{ id: 'local', kind: 'local', name: '本机', hardware: data.hardware }, { id: 'spark-2', kind: 'endpoint', name: 'Spark 02', hardware: { memoryTotalBytes: 64 * 1024 ** 3, memoryAvailableBytes: 48 * 1024 ** 3, memoryKind: 'unified' }, health: { status: 'healthy' }, capabilities: { managedLifecycle: false } }];
  const { controller, exports, React, render } = setup(data);
  await controller.refresh();
  const view = exports.memorySegments({ weightsBytes: 12, deviceKVBytes: 8, hostKVBytes: 4 }, 128);
  assert.equal(view.denominator, 128); assert.equal(view.known, 24);
  assert.equal(exports.nodeResources(data.resources, 'spark-2').hardware.physicalCapacityBytes, 64 * 1024 ** 3);
  assert.equal(exports.nodeResources({ hardware: data.hardware }, 'spark-2'), null);
  const tree = render(React.createElement(exports.Studio, { controller }));
  const plan = element(tree, (node) => node.props.className === 'ninfer-resource-plan');
  assert.match(strings(plan), /64 GiB 统一内存/);
  assert.doesNotMatch(strings(plan), /128 GiB 统一内存/);
  const ring = element(plan, (node) => node.props['data-resource-ring'] === 'estimate');
  assert.match(ring.props['aria-label'], /统一物理内存估算.*29 GiB \/ 64 GiB/);
  assert.match(strings(ring), /45%/);
  assert.match(strings(plan), /Host 缓存预算/);
  controller.dispose();
});

test('node edits preserve or explicitly clear secrets and never promote configured RPC to working capability', async () => {
  const { exports, controller, api, render, React } = setup();
  const draft = exports.makeNodeDraft({ id: 'spark-2', name: 'Spark 02', kind: 'ssh', hasApiKey: true, host: 'spark02', user: 'user', agentPath: '/opt/agent', remoteRoot: '/models', enginePath: '/opt/llama-server' });
  assert.ok(!Object.hasOwn(exports.nodePatch(draft), 'apiKey'));
  draft.clearApiKey = true; assert.equal(exports.nodePatch(draft).apiKey, null);
  draft.clearApiKey = false; draft.apiKey = 'a-key'; assert.equal(exports.nodePatch(draft).apiKey, 'a-key');
  assert.equal(exports.nodePatch(draft).enginePath, '/opt/llama-server');
  await controller.refresh();
  assert.equal(await controller.nodeAction('upsert', { node: exports.nodePatch(draft) }), true);
  const call = api.calls.find((call) => call.path === '/nodes');
  assert.equal(call.body.action, 'upsert'); assert.equal(call.body.node.id, 'spark-2');
  api.data.nodes = [{ id: 'spark-2', name: 'Spark 02', kind: 'endpoint', enabled: true, rpcEndpoint: 'spark02:50052', models: [{ id: 'remote' }], capabilities: { rpcConfigured: true, managedLifecycle: false }, health: { status: 'healthy' } }];
  api.data.cluster = { rpc: { clientSupported: false, workerAvailable: false } }; await controller.refresh();
  const tree = render(React.createElement(exports.Studio, { controller }));
  assert.match(strings(tree), /llama RPC 当前不可用/);
  const card = element(tree, (node) => node.props.className === 'ninfer-node-card');
  assert.ok(!elements(card, (node) => node.type === 'button').some((button) => strings(button) === '启动' || strings(button) === '停止'));
  controller.dispose();
});

test('remote placement can load without a local engine or local artifact and is sent in configure', async () => {
  const data = fixture(); data.engine.exists = false; data.models[0].available = false;
  const { controller, api, exports, React, render } = setup(data); await controller.refresh();
  controller.edit('qwen', { nodeId: 'spark-2', remoteModelId: 'remote/actual-id', engineType: 'llamacpp', enginePath: '/remote/llama-server' });
  const tree = render(React.createElement(exports.Studio, { controller }));
  const deployment = element(tree, (node) => node.props.className === 'ninfer-deployment');
  const start = element(deployment, (node) => node.type === 'button' && strings(node) === '保存并加载');
  assert.equal(start.props.disabled, false);
  await controller.startModel('qwen');
  const patch = api.calls.find((call) => call.path === '/configure').body.patch;
  assert.equal(patch.nodeId, 'spark-2'); assert.equal(patch.remoteModelId, 'remote/actual-id');
  assert.equal(patch.engineType, 'llamacpp'); assert.equal(patch.enginePath, '/remote/llama-server');
  controller.dispose();
});

test('RPC selection requires the verified native capability and selects the dedicated runtime', async () => {
  const data = fixture(); data.models[0].engineType = 'llamacpp'; data.models[0].enginePath = '/benchmarked/llama-server';
  data.cluster = { rpc: { clientSupported: false, workerAvailable: false, serverPath: '/rpc/llama-server' } };
  data.nodes = [{ id: 'local', name: '本机', kind: 'local', hardware: { ...data.hardware, memoryKind: 'unified' } }, { id: 'spark-2', name: 'Spark 02', kind: 'ssh', rpcEndpoint: '[fd00::2]:50052', rpcWorker: { status: 'running' }, hardware: { memoryKind: 'unified', memoryTotalBytes: 64 * 1024 ** 3, memoryAvailableBytes: 40 * 1024 ** 3 } }];
  const { controller, api, exports, render, React } = setup(data); await controller.refresh();
  assert.equal(controller.setRpcNode('qwen', 'spark-2', true), false);
  api.data.cluster.rpc.clientSupported = true; api.data.cluster.rpc.workerAvailable = true; await controller.refresh();
  assert.equal(controller.setRpcNode('qwen', 'spark-2', true), true);
  const draft = controller.getSnapshot().drafts.qwen.value;
  assert.equal(draft.enginePath, '/rpc/llama-server');
  assert.deepEqual(json(draft.rpcNodeIds), ['spark-2']);
  assert.equal(api.data.models[0].enginePath, '/benchmarked/llama-server', 'runtime selection remains a draft until save');
  const tree = render(React.createElement(exports.Studio, { controller }));
  const resource = element(tree, (node) => node.props['aria-label'] === 'RPC 节点独立容量');
  assert.match(strings(resource), /分片用量待测/);
  assert.equal(elements(resource, (node) => node.props.className === 'ninfer-node-memory-bar').length, 2);
  assert.equal(elements(resource, (node) => node.props['data-resource-ring'] === 'estimate').length, 0, 'do not display unsplit model budget as local allocation');
  assert.doesNotMatch(strings(resource), /192 GiB/);
  assert.equal(exports.buildPatch(draft, data.schema).rpcNodeIds[0], 'spark-2');
  assert.throws(() => exports.buildPatch({ ...draft, engineType: 'ninfer' }, data.schema), /本机 llama.cpp/);
  assert.throws(() => exports.buildPatch({ ...draft, nodeId: 'spark-2' }, data.schema), /本机 llama.cpp/);
  controller.dispose();
});

test('SSH RPC-only worker controls do not require or imply an HTTP model server', async () => {
  const data = fixture(); data.nodes = [{ id: 'spark-2', name: 'RPC Worker', kind: 'ssh', enabled: true, baseURL: '', rpcEndpoint: '[fd00::2]:50052', rpcServerPath: '/opt/ggml-rpc-server', capabilities: { managedLifecycle: false, rpcManagedLifecycle: true }, rpcWorker: { status: 'stopped' }, health: { status: 'healthy' } }];
  const { controller, api, exports, render, React } = setup(data); await controller.refresh();
  const tree = render(React.createElement(exports.Studio, { controller }));
  const card = element(tree, (node) => node.props.className === 'ninfer-node-card');
  const start = element(card, (node) => node.type === 'button' && strings(node) === '启动 RPC');
  assert.equal(start.props.disabled, false);
  assert.equal(element(card, (node) => node.type === 'button' && strings(node) === '停止 RPC').props.disabled, true);
  assert.ok(!elements(card, (node) => node.type === 'button').some((button) => strings(button) === '启动'));
  start.props.onClick(); await flush();
  assert.deepEqual(api.calls.find((call) => call.path === '/nodes').body, { action: 'rpc-start', id: 'spark-2' });
  controller.dispose();
});

test('action errors survive status polling until dismissed and reasoning modes are sent explicitly', async () => {
  const { controller, api, exports } = setup(); await controller.refresh();
  controller.edit('qwen', { reasoningMode: 'toggle' });
  assert.equal(exports.buildPatch(controller.getSnapshot().drafts.qwen.value, fixture().schema).reasoningMode, 'toggle');
  api.handlers.set('/configure', () => reply({ error: { message: '保留错误' } }, 409));
  await controller.save('qwen'); await controller.refresh();
  assert.equal(controller.getSnapshot().error, '保留错误');
  controller.dismiss(); await controller.refresh(); assert.equal(controller.getSnapshot().error, '');
  controller.dispose();
});

test('backend config validators accept UI patches for local fixture models and settings', async () => {
  const { SCHEMA, LLAMA_SCHEMA, validateModel, validateSettings } = await import('../lib/config.js');
  const { exports } = load();
  const base = { id: 'fixture-local', name: 'Local fixture', sourcePath: '/fixture/source', artifactPath: '/fixture/model', draftPath: '', port: 19200, env: {}, extraArgs: [] };
  const variants = [
    { model: { ...base, engineType: 'ninfer', options: { 'max-context': 4096 } }, schema: SCHEMA },
    { model: { ...base, engineType: 'llamacpp', options: { 'ctx-size': 4096 } }, schema: LLAMA_SCHEMA },
  ];
  for (const { model, schema } of variants) {
    const patch = exports.buildPatch(exports.makeDraft(model), schema);
    assert.doesNotThrow(() => validateModel({ ...model, ...json(patch) }));
  }
  const settings = { ...fixture().settings, pythonPath: '/fixture/python', conversionScript: '/fixture/convert.py', routerPort: 18280 };
  const patch = exports.buildSettingsPatch(exports.makeSettingsDraft({ settings }));
  assert.doesNotThrow(() => validateSettings({ ...settings, ...json(patch) }));
});

test('speculation summaries distinguish DFlash2, DFlash, MTP, N-gram and explicit zero widths', () => {
  const { exports: { speculationMode: mode } } = load();
  assert.equal(mode({ options: { spec: 'dflash2', 'draft-tokens': 4, 'ngram-draft-tokens': 0 } }).label, 'DFlash2 · 4');
  assert.match(mode({ options: { spec: 'dflash2', 'draft-tokens': 4 } }).label, /默认 N-gram/);
  assert.equal(mode({ options: { 'ngram-draft-tokens': 0 } }).enabled, false);
  assert.equal(mode({ options: { 'ngram-draft-tokens': 8 } }).neural, false);
  assert.equal(mode({ engineType: 'llamacpp', options: { 'spec-type': 'draft-dflash', 'spec-draft-n-max': 4 } }).label, 'DFlash · 4');
  assert.equal(mode({ engineType: 'llamacpp', options: { 'spec-type': 'draft-mtp', 'spec-draft-n-max': 3 } }).label, 'MTP · 3');
  const zero = mode({ engineType: 'llamacpp', options: { 'spec-type': 'draft-mtp', 'spec-draft-n-max': 0, 'draft-max': 8 } });
  assert.equal(zero.enabled, false); assert.equal(zero.count, 0);
  assert.equal(mode({ engineType: 'llamacpp', options: { 'spec-type': 'draft-mtp' } }).label, 'MTP · 默认');
  assert.equal(mode({ engineType: 'llamacpp', options: { 'spec-type': 'none', 'spec-draft-n-max': 3 } }).enabled, false);
  const ngram = mode({ engineType: 'llamacpp', options: { 'spec-type': 'ngram-simple' } });
  assert.equal(ngram.enabled, true); assert.equal(ngram.neural, false); assert.match(ngram.label, /文本匹配/);
});

test('actual speculation comes from loaded options, never saved options or unverified external services', () => {
  const { exports: { speculationState: state } } = load();
  const model = { status: 'running', engineType: 'llamacpp', options: { 'spec-type': 'draft-dflash', 'spec-draft-n-max': 4 }, loadedModel: { options: { 'spec-type': 'draft-mtp', 'spec-draft-n-max': 1 } } };
  assert.equal(state(model).mode.label, 'MTP · 1'); assert.equal(state(model).pending, true); assert.equal(state(model).source, '实际');
  assert.equal(state({ ...model, status: 'stopped' }).mode.label, 'DFlash · 4');
  assert.equal(state({ ...model, status: 'stopped' }).source, '启动时');
  assert.equal(state({ ...model, loadedModel: null }).mode.enabled, null);
  assert.equal(state({ ...model, external: true }).mode.enabled, null);
  assert.equal(state({ ...model, external: true }).source, '远端未核验');
});

test('speculation defaults select only the supported neural modes or non-neural N-gram', () => {
  const { exports: { speculationOptions: options } } = load();
  const base = { engineType: 'ninfer', components: ['text', 'mtp', 'dflash2'] }, draft = { options: { threads: 4, 'ngram-draft-tokens': 0 } };
  assert.equal(options(base, draft, true).spec, 'dflash2');
  assert.equal(options({ ...base, components: ['text', 'mtp'] }, draft, true).spec, 'mtp');
  assert.equal(options({ ...base, components: ['text'] }, draft, true).spec, undefined);
  const kat = { id: 'kat', name: 'KAT', engineType: 'llamacpp', components: ['text', 'mtp'] };
  assert.equal(options(kat, { engineType: 'llamacpp', options: {} }, true)['spec-type'], 'draft-mtp');
  const balanced = options({ ...kat, components: ['text'] }, { engineType: 'llamacpp', options: {} }, true);
  assert.equal(balanced['spec-type'], 'ngram-simple'); assert.equal(balanced['spec-ngram-simple-size-m'], 48);
  const tiel = { ...kat, id: 'tiel-coder-35b-mtp', name: 'Tiel Coder 35B', draftPath: '/models/drafts/Ornith-1.5-35B-A3B-DFlash-Q8_0.gguf' };
  const dflash = options(tiel, { engineType: 'llamacpp', options: {}, draftPath: tiel.draftPath }, true);
  assert.equal(dflash['spec-type'], 'draft-dflash'); assert.equal(dflash['spec-draft-n-max'], 4);
  assert.equal(options(tiel, { engineType: 'llamacpp', options: {}, draftPath: '/unknown/DFlash.gguf' }, true)['spec-type'], 'draft-mtp');
});

test('toggle edits remain local, explicit off survives save and polling, and never restarts the model', async () => {
  const data = fixture(); Object.assign(data.models[0], { status: 'running', components: ['text', 'dflash2'], options: { spec: 'dflash2', 'draft-tokens': 4, 'ngram-draft-tokens': 0 }, loadedModel: { options: { spec: 'dflash2', 'draft-tokens': 4, 'ngram-draft-tokens': 0 } } });
  const { controller, api, exports, render, React } = setup(data); await controller.refresh();
  const tree = render(React.createElement(exports.Studio, { controller }));
  assert.match(strings(tree), /实际 · DFlash2 · 4/);
  const toggle = element(tree, (node) => node.props['aria-label'] === '启动时启用投机解码');
  assert.equal(toggle.props.checked, true); toggle.props.onChange({ target: { checked: false } });
  assert.equal(api.calls.filter((call) => call.method === 'POST').length, 0);
  await controller.save('qwen'); await controller.refresh();
  assert.deepEqual(api.data.models[0].options, { 'ngram-draft-tokens': 0 });
  assert.equal(exports.speculationState(controller.getSnapshot().data.models[0]).actual.enabled, true);
  assert.equal(exports.speculationState(controller.getSnapshot().data.models[0]).configured.enabled, false);
  assert.deepEqual(api.calls.filter((call) => call.method === 'POST').map((call) => call.path), ['/configure']);
  controller.dispose();
});

test('backend categories remember selection and drafts while the full GGUF catalog remains visible', async () => {
  const { controller, api, exports, React, render } = setup(catalogFixture()); await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  controller.edit('qwen', { port: '9555' }); let tree = view();
  assert.equal(elements(tree, (node) => node.type === 'article' && String(node.props.className).split(' ').includes('ninfer-model')).length, 2);
  element(tree, (node) => node.props['data-model-category'] === 'llamacpp').props.onClick(); tree = view();
  assert.equal(elements(tree, (node) => node.type === 'article' && node.props['data-model-backend'] === 'llamacpp').length, 42);
  assert.match(strings(tree), /GGUF 41/);
  element(tree, (node) => node.type === 'button' && node.props.className === 'ninfer-model-select' && strings(node).includes('GGUF 41')).props.onClick();
  controller.edit('gguf-41', { port: '9666' }); tree = view();
  element(tree, (node) => node.props['data-model-category'] === 'ninfer').props.onClick();
  assert.equal(controller.getSnapshot().selectedId, 'qwen'); assert.equal(controller.getSnapshot().drafts.qwen.value.port, '9555');
  tree = view(); element(tree, (node) => node.props['data-model-category'] === 'llamacpp').props.onClick();
  assert.equal(controller.getSnapshot().selectedId, 'gguf-41'); assert.equal(controller.getSnapshot().drafts['gguf-41'].value.port, '9666');
  tree = view(); element(tree, (node) => node.props['aria-label'] === '搜索模型库').props.onChange({ target: { value: 'model-41.gguf' } }); tree = view();
  assert.equal(elements(tree, (node) => node.type === 'article' && node.props['data-model-backend'] === 'llamacpp').length, 1);
  assert.ok(!api.calls.some((call) => call.method === 'POST')); controller.dispose();
});

test('full library separates drafts, projectors, unknown sidecars and incomplete shard groups', async () => {
  const data = catalogFixture(); const { controller, exports, React, render } = setup(data); await controller.refresh();
  assert.equal(exports.libraryEntries(data.library, 'all', '').length, 48);
  assert.equal(exports.libraryEntries(data.library, 'incomplete', '').length, 2, 'unknown JSON sidecars are not missing shard errors');
  assert.equal(exports.libraryEntries(data.library, 'draft', '').length, 1);
  const view = () => render(React.createElement(exports.Studio, { controller }));
  let tree = view(); element(tree, (node) => node.props['data-model-category'] === 'library').props.onClick(); tree = view();
  assert.equal(elements(tree, (node) => node.props.className === 'ninfer-library-entry').length, 48);
  assert.match(strings(tree), /扫描未完整/); assert.match(strings(tree), /无读取权限/); assert.match(strings(tree), /分片 2 \/ 3 · 缺少 2/);
  const draft = element(tree, (node) => node.props.className === 'ninfer-library-entry' && strings(node).includes('DFlash 草稿'));
  assert.equal(elements(draft, (node) => node.type === 'button').length, 0);
  const broken = element(tree, (node) => node.props.className === 'ninfer-library-entry' && strings(node).includes('缺片模型'));
  assert.equal(elements(broken, (node) => node.type === 'button').length, 0);
  element(tree, (node) => node.type === 'details' && strings(node.props.children[0]).startsWith('原始文件明细')).props.onToggle({ currentTarget: { open: true } }); tree = view();
  assert.match(strings(tree), /split-00003-of-00003.gguf/);
  element(tree, (node) => node.props['aria-label'] === '筛选模型库文件类型').props.onChange({ target: { value: 'projector' } }); tree = view();
  assert.equal(elements(tree, (node) => node.props.className === 'ninfer-library-entry').length, 1);
  assert.match(strings(tree), /mmproj/); controller.dispose();
});

test('runtime binding follows registered > manual > default without changing a loaded snapshot', () => {
  const { exports } = load(), data = catalogFixture();
  const model = { id: 'test', engineType: 'llamacpp', status: 'running', engineRuntimeId: 'run-a', enginePath: '/ignored/manual', actualEnginePath: '/old/llama-server', loadedModel: { engineRuntimeId: 'run-a', resolvedRuntime: { id: 'run-a', name: '旧 A', path: '/old/llama-server', version: 'old' } } };
  assert.equal(exports.runtimeChoice(model, data).path, '/runtime-a/llama-server');
  assert.equal(exports.runtimeChoice({ ...model, engineRuntimeId: '' }, data).path, '/ignored/manual');
  assert.equal(exports.runtimeChoice({ ...model, engineRuntimeId: '', enginePath: '' }, { settings: { llamaEnginePath: '/default/llama-server' } }).path, '/default/llama-server');
  const binding = exports.runtimeBindingState(model, data, { ...model, engineRuntimeId: 'run-b', enginePath: '' });
  assert.equal(binding.actual.path, '/old/llama-server'); assert.equal(binding.configured.path, '/runtime-a/llama-server'); assert.equal(binding.edited.path, '/runtime-b/llama-server');
  assert.equal(binding.pending, true); assert.equal(binding.dirty, true);
  data.runtimes[0].path = '/new/llama-server';
  assert.equal(exports.runtimeBindingState(model, data).actual.path, '/old/llama-server');
});

test('binding a runtime clears manual override, preserves explicit speculation OFF and only configures on save', async () => {
  const data = catalogFixture(), { controller, api, exports } = setup(data); await controller.refresh();
  controller.edit('gguf-0', { enginePath: '/old/manual' }); controller.bindRuntime('gguf-0', 'run-b');
  let value = controller.getSnapshot().drafts['gguf-0'].value;
  assert.equal(value.enginePath, ''); assert.equal(value.engineRuntimeId, 'run-b'); assert.equal(value.options['spec-type'], 'none');
  assert.equal(api.calls.filter((call) => call.method === 'POST').length, 0);
  await controller.save('gguf-0');
  const patch = api.calls.find((call) => call.path === '/configure').body.patch;
  assert.equal(patch.engineRuntimeId, 'run-b'); assert.equal(patch.enginePath, ''); assert.equal(patch.options['spec-type'], 'none');
  controller.bindRuntime('gguf-0', ''); controller.edit('gguf-0', { enginePath: '/custom/path' });
  value = controller.getSnapshot().drafts['gguf-0'].value;
  assert.equal(exports.buildPatch(value, data.schema).engineRuntimeId, '');
  assert.ok(!api.calls.some((call) => call.path === '/start' || call.path === '/stop')); controller.dispose();
});

test('runtime import/probe/update support empty environment, libraries and arguments with no model operations', async () => {
  const { controller, api, exports } = setup(catalogFixture()); await controller.refresh();
  const input = exports.runtimeInput(exports.makeRuntimeDraft({ path: '/new-runtime', env: {}, libDirs: [], extraArgs: [] }));
  assert.deepEqual(json(input), { path: '/new-runtime', env: {}, libDirs: [], extraArgs: [] });
  api.handlers.set('/runtimes', (body) => { const runtime = { id: 'new-runtime', name: 'New', path: '/new-runtime/llama-server', status: 'ready', capabilities: { cuda: false, cudaEvidence: 'not-reported', rpc: true, rpcVerified: false } }; if (body.action === 'import') api.data.runtimes.push(runtime); return reply({ ok: true, runtime }); });
  await controller.runtimeAction('probe', input); assert.equal(controller.getSnapshot().runtimePreview.status, 'ready');
  assert.equal(api.data.runtimes.length, 2, 'path probe must not register a runtime');
  await controller.runtimeAction('import', input); await controller.runtimeAction('update', { id: 'new-runtime', patch: { env: {}, libDirs: [], extraArgs: [] } });
  assert.deepEqual(api.calls.filter((call) => call.path === '/runtimes').map((call) => call.body.action), ['probe', 'import', 'update']);
  assert.ok(!api.calls.some((call) => call.path === '/start' || call.path === '/stop')); controller.dispose();
});

test('runtime PATH discovery fills the selected path without probing or importing by itself', async () => {
  const { controller, api, exports, React, render } = setup(localinferFixture());
  const path = '/Users/fixture/.lmstudio/extensions/backends/llama.cpp-mac-arm64-metal-2.86.1/llama-server';
  api.handlers.set('/runtimes', body => reply(body.action === 'discover-path' ? {
    ok: true, candidates: [{ path, realPath: path, source: 'lm-studio', runtimeId: null },
      { path: '/opt/homebrew/bin/llama-server', source: 'homebrew', runtimeId: 'known' }],
  } : { ok: true, runtime: { path, status: 'ready' } }));
  await controller.refresh();
  const view = () => render(React.createElement(exports.RuntimeEditor, { runtime: {}, controller, state: controller.getSnapshot(), close() {} }));
  const button = (id) => element(view(), node => node.props.id === id);
  assert.equal(elements(view(), node => node.props.id === 'localinfer-runtime-discover-path').length, 0);
  api.data.backends.find(backend => backend.id === 'llamacpp').canDiscoverOnPath = true;
  await controller.refresh(true);
  await button('localinfer-runtime-discover-path').props.onClick();
  assert.match(strings(view()), /LM Studio/);
  assert.match(strings(view()), /Homebrew/);
  assert.match(strings(view()), /已登记/);
  const pick = element(view(), node => node.props['data-runtime-path-candidate']);
  pick.props.onClick();
  assert.equal(button('ninfer-path-runtimeBinary').props.value, path);
  const runtimeCalls = () => api.calls.filter(call => call.path === '/runtimes').map(call => call.body);
  assert.deepEqual(runtimeCalls(), [{ action: 'discover-path' }]);
  await element(view(), node => node.type === 'button' && strings(node) === '探测路径').props.onClick();
  assert.equal(runtimeCalls().at(-1).action, 'probe');
  assert.equal(runtimeCalls().at(-1).path, path);
  controller.dispose();
});

test('runtime import errors keep the validation preview and bound-runtime deletion errors are visible', async () => {
  const { controller, api } = setup(catalogFixture()); await controller.refresh();
  api.handlers.set('/runtimes', (body) => body.action === 'import' ? reply({ error: { message: 'CLI 不兼容', details: { path: '/bad/server', status: 'incompatible', validationError: { code: 'MISSING_FLAG', message: '缺少服务参数' } } } }, 400) : reply({ error: { message: '仍有模型绑定', details: { modelIds: ['gguf-0'] } } }, 409));
  assert.equal(await controller.runtimeAction('import', { path: '/bad/server' }), false);
  assert.equal(controller.getSnapshot().runtimePreview.status, 'incompatible'); assert.match(controller.getSnapshot().error, /CLI 不兼容/);
  assert.equal(await controller.runtimeAction('remove', { id: 'run-a' }), false); assert.match(controller.getSnapshot().error, /仍有模型绑定/);
  controller.dispose();
});

test('runtime editor and selector use distinct JSON fields and never label unverified CUDA as CPU-only', async () => {
  const data = catalogFixture(); data.runtimes[0].capabilities = { cuda: false, cudaEvidence: 'not-reported', rpc: true, rpcVerified: false }; data.runtimes[0].boundModelIds = ['gguf-0'];
  const { controller, exports, React, render } = setup(data); await controller.refresh(); controller.select('gguf-0');
  const view = () => render(React.createElement(exports.Studio, { controller })); let tree = view();
  assert.match(strings(tree), /CUDA 未报告/); assert.doesNotMatch(strings(tree), /仅CPU|GPU 已验证/);
  const registered = element(tree, (node) => node.props.className === 'ninfer-runtime-item' && strings(node).includes('自定义 A'));
  assert.equal(element(registered, (node) => node.type === 'button' && strings(node) === '移除登记').props.disabled, true);
  element(tree, (node) => node.type === 'button' && strings(node) === '导入运行时').props.onClick(); tree = view();
  assert.ok(element(tree, (node) => node.props.id === 'ninfer-runtime-json-env'));
  assert.ok(element(tree, (node) => node.props.id === 'ninfer-json-env'));
  assert.ok(element(tree, (node) => node.props.id === 'ninfer-model-runtime'));
  const ids = elements(tree, (node) => typeof node.props.id === 'string').map((node) => node.props.id);
  assert.equal(new Set(ids).size, ids.length, 'runtime and model editors must not duplicate control IDs');
  controller.dispose();
});

test('remote node models cannot bind a local registry runtime or claim its actual version', async () => {
  const data = catalogFixture(); Object.assign(data.models.find((model) => model.id === 'gguf-0'), { nodeId: 'remote', engineRuntimeId: 'run-a' });
  const { controller, exports, React, render } = setup(data); await controller.refresh(); controller.select('gguf-0');
  const tree = render(React.createElement(exports.Studio, { controller }));
  assert.equal(element(tree, (node) => node.props.id === 'ninfer-model-runtime').props.disabled, true);
  const profile = element(tree, (node) => node.type === 'article' && String(node.props.className).split(' ').includes('ninfer-model') && strings(node).includes('GGUF 0'));
  assert.match(strings(profile), /GGUF 0 未加载 llama.cpp/);
  assert.equal(element(profile, (node) => node.props.className === 'localinfer-remote-icon').props.title, '远端 · remote');
  assert.doesNotMatch(strings(profile), /远端运行时|自定义 A/);
  assert.match(strings(tree), /本机登记不代表远端实际版本/);
  controller.dispose();
});

test('application reset restores speculation ON even when backend defaults are stale OFF; ordinary save keeps explicit OFF', async () => {
  const data = fixture(); Object.assign(data.models[0], { engineType: 'llamacpp', components: ['text'], options: { 'spec-type': 'none' }, defaults: { 'spec-type': 'none', threads: 4 } });
  const { controller, api } = setup(data); await controller.refresh();
  await controller.save('qwen'); assert.equal(api.data.models[0].options['spec-type'], 'none');
  controller.resetOptions('qwen'); assert.equal(controller.getSnapshot().drafts.qwen.value.options['spec-type'], 'ngram-simple');
  controller.setSpeculation('qwen', false); await controller.save('qwen'); await controller.refresh();
  assert.equal(api.data.models[0].options['spec-type'], 'none');
  assert.ok(!api.calls.some((call) => call.path === '/start' || call.path === '/stop'));
  controller.dispose();
});

test('SSH node editors preserve an optional absolute Node.js path and endpoint nodes omit it', async () => {
  const data = fixture();
  data.nodes = [{ id: 'spark-2', name: 'Spark 02', kind: 'ssh', host: 'spark-peer.example.invalid', nodePath: '/opt/localinfer/bin/node', enabled: true, health: { status: 'healthy' } }];
  const { controller, api, exports, React, render } = setup(data); await controller.refresh();
  const draft = exports.makeNodeDraft(data.nodes[0]); assert.equal(draft.nodePath, data.nodes[0].nodePath);
  draft.nodePath = ' /opt/remote/node '; assert.equal(exports.nodePatch(draft).nodePath, '/opt/remote/node');
  assert.equal(Object.hasOwn(exports.nodePatch({ ...draft, kind: 'endpoint' }), 'nodePath'), false);
  const view = () => render(React.createElement(exports.Studio, { controller })); let tree = view();
  const card = element(tree, (node) => node.props.className === 'ninfer-node-card');
  element(card, (node) => node.type === 'button' && strings(node) === '编辑').props.onClick(); tree = view();
  const field = element(tree, (node) => node.props.id === 'ninfer-node-nodePath');
  assert.equal(field.props.value, data.nodes[0].nodePath); field.props.onChange({ target: { value: '/opt/remote/node' } }); tree = view();
  const editor = element(tree, (node) => node.props.className === 'ninfer-fieldset ninfer-node-editor');
  element(editor, (node) => node.type === 'button' && strings(node) === '保存节点').props.onClick(); await flush();
  assert.equal(api.calls.find((call) => call.path === '/nodes').body.node.nodePath, '/opt/remote/node');
  controller.dispose();
});

test('deployment snapshots have an independent schema and preserve selected runtime, dirty drafts and existing errors', async () => {
  const { controller, api, exports } = setup(); const deployment = attachDeployments(api);
  await controller.refresh(); controller.edit('qwen', { port: '9555' });
  api.handlers.set('/configure', () => reply({ error: { message: '原配置错误' } }, 409));
  await controller.save('qwen'); const original = controller.getSnapshot().data;
  assert.equal(await controller.refreshDeployments(), true);
  const state = controller.getSnapshot();
  assert.equal(state.data, original); assert.equal(state.error, '原配置错误');
  assert.equal(state.selectedId, 'qwen'); assert.equal(state.drafts.qwen.value.port, '9555');
  assert.equal(exports.dirty(state.drafts.qwen), true); assert.equal(state.deploymentsSupported, true);
  assert.deepEqual(json(state.deployments), deployment.data);
  assert.equal(api.calls.find((call) => call.path === '/deployments').credentials, 'same-origin');
  controller.dispose();
});

test('missing optional deployment APIs are probed once, including non-JSON 404, without polluting normal status', async () => {
  const { controller, api } = setup(); await controller.refresh();
  const original = controller.getSnapshot().data;
  api.handlers.set('/deployments', () => ({ ok: false, status: 404, async json() { throw new Error('HTML not JSON'); } }));
  assert.equal(await controller.refreshDeployments(), false);
  assert.equal(controller.getSnapshot().deploymentsSupported, false);
  assert.equal(controller.getSnapshot().deploymentsError, ''); assert.equal(controller.getSnapshot().error, '');
  assert.equal(controller.getSnapshot().data, original);
  await controller.refreshDeployments(); await controller.refreshDeployments();
  assert.equal(api.calls.filter((call) => call.path === '/deployments').length, 1);
  attachDeployments(api); assert.equal(await controller.refreshDeployments(true), true);
  assert.equal(controller.getSnapshot().deploymentsSupported, true);
  controller.dispose();
});

test('deployment polling only runs while watched and disposal aborts its independent requests', async () => {
  const { controller, api } = setup(); attachDeployments(api); controller.start(); await flush();
  assert.equal(api.calls.filter((call) => call.path === '/deployments').length, 0);
  const unwatch = controller.watchDeployments(); await flush();
  const poll = async () => { const [id, timer] = [...api.timers].find(([, timer]) => timer.delay === 2500); api.timers.delete(id); await timer.callback(); };
  await poll(); await flush();
  assert.equal(api.calls.filter((call) => call.path === '/deployments').length, 2);
  unwatch(); unwatch(); await poll();
  assert.equal(api.calls.filter((call) => call.path === '/deployments').length, 2);
  api.handlers.set('/deployments', (_body, options) => new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted')))));
  const pending = controller.refreshDeployments(true); const call = api.calls.at(-1);
  controller.dispose(); assert.equal(call.signal.aborted, true); assert.equal(await pending, false);
  assert.equal(api.timers.size, 0);
});

test('new deployment responses win over older responses and transient failures retain a stale read-only snapshot', async () => {
  const { controller, api, exports, React, render } = setup(); const deployment = attachDeployments(api);
  await controller.refresh(); await controller.refreshDeployments();
  let resolveOld; api.handlers.set('/deployments', () => new Promise((resolve) => { resolveOld = resolve; }));
  const old = controller.refreshDeployments();
  deployment.data.models[0].bytesDone = 2 * 1024 ** 3;
  api.handlers.set('/deployments', () => reply(deployment.data)); await controller.refreshDeployments(true);
  resolveOld(reply(deploymentsFixture())); await old;
  assert.equal(controller.getSnapshot().deployments.models[0].bytesDone, 2 * 1024 ** 3);
  api.handlers.set('/deployments', () => reply({ error: { message: 'IPv6 远端不可达' } }, 503));
  await controller.refreshDeployments(); const state = controller.getSnapshot();
  assert.equal(state.error, ''); assert.equal(state.deploymentsError, 'IPv6 远端不可达');
  const tree = render(React.createElement(exports.DeploymentsView, { controller, state }));
  assert.match(strings(tree), /上次读取的状态/); assert.match(strings(tree), /IPv6 远端不可达/);
  assert.equal(element(tree, (node) => node.props['data-deployment-action'] === 'pause').props.disabled, true);
  assert.equal(element(tree, (node) => node.props.className?.startsWith('ninfer-ipv6-badge')).props['data-confirmed'], false);
  controller.dispose();
});

test('deployment actions obey each snapshot allowlist and only send the restricted same-origin endpoint body', async () => {
  const { controller, api } = setup(); const { writes } = attachDeployments(api);
  await controller.refresh(); await controller.refreshDeployments(); controller.edit('qwen', { port: '9555' });
  assert.equal(await controller.deploymentAction('start', 'glm/5.3'), false);
  assert.equal(await controller.deploymentAction('delete', 'glm/5.3'), false);
  assert.equal(await controller.deploymentAction('download', 'absent'), false);
  assert.equal(writes.length, 0);
  assert.equal(await controller.deploymentAction('pause', 'glm/5.3'), true);
  const call = api.calls.find((call) => call.path === '/deployments' && call.method === 'POST');
  assert.deepEqual(call.body, { action: 'pause', id: 'glm/5.3' });
  assert.equal(call.credentials, 'same-origin'); assert.equal(call.headers['Content-Type'], 'application/json');
  assert.equal(controller.getSnapshot().drafts.qwen.value.port, '9555'); assert.equal(api.data.models[0].status, 'stopped');
  assert.equal(api.calls.filter((call) => call.method === 'POST').every((call) => call.path === '/deployments'), true);
  controller.dispose();
});

test('deployment POST failures show the true model error across polling and serialize with existing runtime controls', async () => {
  const { controller, api } = setup(); const deployment = deploymentsFixture(); await controller.refresh();
  api.handlers.set('/deployments', (body) => body ? reply({ error: { message: '仅 IPv6 下载：源站无 AAAA 记录' } }, 409) : reply(deployment));
  await controller.refreshDeployments(); assert.equal(await controller.deploymentAction('pause', 'glm/5.3'), false);
  await controller.refreshDeployments(); await controller.refresh();
  assert.equal(controller.getSnapshot().deploymentActionErrors['glm/5.3'], '仅 IPv6 下载：源站无 AAAA 记录');
  assert.equal(controller.getSnapshot().error, ''); assert.equal(controller.getSnapshot().busy, null);
  let resolveAction;
  api.handlers.set('/deployments', (body) => body ? new Promise((resolve) => { resolveAction = resolve; }) : reply(deployment));
  const pending = controller.deploymentAction('pause', 'glm/5.3');
  assert.equal(await controller.stopModel('qwen'), false);
  assert.equal(await controller.deploymentAction('pause', 'glm/5.3'), false);
  assert.equal(api.calls.some((call) => call.path === '/stop'), false);
  assert.equal([...api.timers.values()].some((timer) => timer.delay === 15000), false, 'long deployment operations do not time out at 15 seconds');
  resolveAction(reply({ ok: true })); assert.equal(await pending, true); assert.equal(controller.getSnapshot().busy, null);
  controller.dismissDeployments(); assert.equal(controller.getSnapshot().deploymentNotice, '');
  controller.dispose();
});

test('byte progress is weighted by actual totals, preserves zero and stays indeterminate when any size is unknown', () => {
  const { exports: { deploymentProgress: progress } } = load();
  assert.ok(Math.abs(progress([{ bytesDone: 50, bytesTotal: 100 }, { bytesDone: 90, bytesTotal: 900 }]).percent - 14) < 1e-9);
  assert.equal(progress([{ bytesDone: 0, bytesTotal: 100 }]).percent, 0);
  const partial = progress([{ bytesDone: 50, bytesTotal: 100 }, { bytesDone: null, bytesTotal: null }]);
  assert.equal(partial.percent, null); assert.equal(partial.bytesDone, 50); assert.equal(partial.bytesTotal, null); assert.equal(partial.partialDone, true);
  assert.equal(progress([{ bytesDone: -1, bytesTotal: 100 }]).percent, null);
  assert.equal(progress([{ bytesDone: '50', bytesTotal: 100 }]).percent, null);
  assert.equal(progress([{ bytesDone: 0, bytesTotal: 0 }]).percent, null);
  assert.equal(progress([{ bytesDone: 120, bytesTotal: 100 }]).percent, 100);
});

test('the deployment tab remains available without runtime models and missing APIs do not invent fixed targets', async () => {
  const data = fixture(); data.models = []; const { controller, exports, React, render, api } = setup(data);
  await controller.refresh(); const view = () => render(React.createElement(exports.Studio, { controller })); let tree = view();
  assert.equal(element(tree, (node) => node.props.id === 'ninfer-tab-parameters').props['aria-selected'], true);
  element(tree, (node) => node.props.id === 'ninfer-tab-deployments').props.onClick(); await flush(); tree = view();
  assert.equal(element(tree, (node) => node.props.role === 'tabpanel').props.id, 'ninfer-pane-deployments');
  const cards = elements(tree, (node) => node.props.className === 'ninfer-deploy-model'); assert.equal(cards.length, 0);
  assert.doesNotMatch(strings(tree), /GLM-5.3 Flash|Qwen3.8 Flash Next|DeepSeek V4.1 Flash1017/);
  assert.match(strings(tree), /尚无已读取的部署目标/);
  assert.match(strings(tree), /尚未提供双机部署 API/);
  assert.equal(elements(tree, (node) => node.props['data-deployment-action']).length, 0);
  assert.equal(elements(tree, (node) => node.type === 'progress' || node.props['data-deployment-plan'] || node.props['data-deployment-topology']).length, 0);
  assert.equal(api.calls.some((call) => call.method === 'POST'), false); assert.equal(controller.getSnapshot().error, '');
  controller.dispose();
});

test('the new tab follows native keyboard navigation and leaves the ordinary tab as the initial selection', async () => {
  const { controller, exports, React, render, api } = setup(); attachDeployments(api); await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller })); let tree = view();
  const tabs = elements(tree, (node) => node.props.role === 'tab'); let focused = -1, prevented = false;
  tabs[0].props.onKeyDown({ key: 'End', preventDefault() { prevented = true; }, currentTarget: { parentElement: { children: tabs.map((_tab, index) => ({ focus() { focused = index; } })) } } });
  await flush(); tree = view(); assert.equal(prevented, true); assert.equal(focused, tabs.length - 1);
  assert.equal(element(tree, (node) => node.props.id === 'ninfer-tab-settings').props['aria-selected'], true);
  assert.equal(element(tree, (node) => node.props.id === 'ninfer-pane-settings').props['aria-labelledby'], 'ninfer-tab-settings');
  assert.equal(elements(tree, (node) => node.props.role === 'tab' && node.props.tabIndex === 0).length, 1);
  controller.dispose();
});

test('deployment cards render real versions, node capacities, separate measured link speeds and backend-only capabilities', async () => {
  const { controller, api, exports, React, render } = setup(); attachDeployments(api);
  await controller.refreshDeployments(); const tree = render(React.createElement(exports.DeploymentsView, { controller, state: controller.getSnapshot() }));
  assert.match(strings(tree), /abcdef0123456789/); assert.match(strings(tree), /backend-selected/); assert.match(strings(tree), /65,536 tokens/);
  assert.match(strings(tree), /121.69 GiB/); assert.match(strings(tree), /100 GiB/); assert.match(strings(tree), /3,400 GiB/);
  assert.match(strings(tree), /99.3 Gb\/s/); assert.match(strings(tree), /99.33 Gb\/s/); assert.match(strings(tree), /200 Gb\/s/);
  assert.doesNotMatch(strings(tree), /400 Gb\/s|243.38 GiB|已部署/); assert.match(strings(tree), /0 \/ 3 运行中/);
  assert.match(strings(tree), /仅 IPv6 · 禁止回退/); assert.match(strings(tree), /已下载 · 待验收/); assert.match(strings(tree), /部署受阻/);
  assert.match(strings(tree), /双机适配尚未验收/); assert.match(strings(tree), /Engram 分层为实验方案/);
  assert.equal(element(tree, (node) => node.type === 'a' && strings(node).includes('GLM')).props.href, 'https://huggingface.co/example/GLM-5.3-Flash');
  const cards = element(tree, (node) => node.props.className === 'ninfer-deploy-models');
  const topology = element(tree, (node) => node.props['data-deployment-topology']);
  const plan = element(tree, (node) => node.props['data-deployment-plan']);
  for (const detail of [topology, plan]) {
    assert.equal(detail.type, 'details'); assert.ok(!detail.props.open);
    assert.ok(flatten(tree).indexOf(cards) < flatten(tree).indexOf(detail));
  }
  const glm = element(cards, (node) => node.props['data-deployment-id'] === 'glm/5.3');
  const details = element(glm, (node) => node.props['data-deployment-details']);
  assert.equal(details.type, 'details'); assert.ok(!details.props.open);
  assert.match(strings(details), /abcdef0123456789/);
  const actions = element(glm, (node) => node.props.className === 'ninfer-deploy-actions');
  assert.deepEqual(elements(actions, (node) => node.props['data-deployment-action']).map((node) => node.props['data-deployment-action']), ['pause']);
  assert.equal(element(actions, (node) => node.props['data-deployment-action'] === 'pause').props.disabled, false);
  assert.equal(element(details, (node) => node.props['data-deployment-action'] === 'start').props.disabled, true);
  element(glm, (node) => node.props['data-deployment-action'] === 'pause').props.onClick(); await flush();
  assert.deepEqual(api.calls.find((call) => call.method === 'POST').body, { action: 'pause', id: 'glm/5.3' });
  assert.equal(elements(tree, (node) => 'dangerouslySetInnerHTML' in node.props).length, 0);
  controller.dispose();
});

test('download completion, readiness, checksum and runtime acceptance remain independent', async () => {
  const { controller, api, exports, React, render } = setup(); const { data } = attachDeployments(api);
  Object.assign(data.models[0], { status: 'ready', bytesDone: data.models[0].bytesTotal, sha256Verified: true, actions: ['test'] });
  await controller.refreshDeployments(); const view = () => render(React.createElement(exports.DeploymentsView, { controller, state: controller.getSnapshot() })); let tree = view();
  const card = () => element(tree, (node) => node.props['data-deployment-id'] === 'glm/5.3');
  assert.match(strings(card()), /可启动 · 待验收/); assert.match(strings(card()), /SHA-256 已校验/); assert.match(strings(card()), /未提供独立的实时端点探测/);
  assert.equal(element(card(), (node) => node.type === 'progress').props.value, 100); assert.match(strings(tree), /0 \/ 3 运行中/);
  api.handlers.set('/deployments', (body) => body ? reply({ ok: true, result: { text: '<script>literal response</script>', metrics: { tokensPerSecond: 7 } } }) : reply(data));
  await controller.deploymentAction('test', 'glm/5.3'); tree = view();
  assert.match(strings(card()), /literal response/); assert.match(strings(card()), /未提供独立的实时端点探测/);
  data.models[0].status = 'running'; data.models[0].acceptance = { status: 'passed', metrics: { tokensPerSecond: 7 } };
  await controller.refreshDeployments(); tree = view(); assert.match(strings(card()), /历史验收通过/); assert.match(strings(tree), /1 \/ 3 运行中/);
  controller.dispose();
});

test('unknown totals, incomplete policy and absent action arrays never invent progress, IPv6 enforcement or runnable controls', async () => {
  const { controller, api, exports, React, render } = setup(); const { data } = attachDeployments(api);
  delete data.policy.fallback; delete data.models[0].bytesTotal; delete data.models[0].actions;
  data.models[2].error = { message: '<img src=x onerror=alert(1)>真实错误' };
  await controller.refreshDeployments(); let tree = render(React.createElement(exports.DeploymentsView, { controller, state: controller.getSnapshot() }));
  assert.match(strings(tree), /IPv6 策略待确认/); assert.match(strings(tree), /总量未知/); assert.match(strings(tree), /真实错误/);
  assert.equal(element(tree, (node) => node.type === 'progress' && node.props['aria-label'] === '整体下载进度').props.value, undefined);
  const glm = element(tree, (node) => node.props['data-deployment-id'] === 'glm/5.3');
  assert.equal(elements(glm, (node) => node.props['data-deployment-action']).every((button) => button.props.disabled), true);
  assert.equal(await controller.deploymentAction('download', 'glm/5.3'), false);
  assert.equal(api.calls.some((call) => call.method === 'POST'), false);
  assert.equal(elements(tree, (node) => node.type === 'img').length, 0);
  api.handlers.set('/deployments', () => reply({ models: 'invalid' })); await controller.refreshDeployments();
  assert.match(controller.getSnapshot().deploymentsError, /models 数组/); assert.equal(controller.getSnapshot().error, '');
  controller.dispose();
});

test('backend catalogs include Basalt and empty categories do not show another backend deployment', async () => {
  const { controller, exports, render, React, api } = setup(localinferFixture()); await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller })); let tree = view();
  const tabs = elements(tree, (node) => node.props['data-model-category']);
  assert.deepEqual(tabs.map((node) => node.props['data-model-category']), ['radiance', 'avalon', 'ninfer', 'llamacpp', 'basalt', 'sglang', 'vllm', 'library']);
  assert.match(strings(tabs.find((node) => node.props['data-model-category'] === 'ninfer')), /2/);
  controller.edit('qwen', { port: '9555' });
  element(tree, (node) => node.props['data-model-category'] === 'radiance').props.onClick(); tree = view();
  assert.equal(controller.getSnapshot().selectedId, null);
  assert.equal(elements(tree, (node) => node.props.className === 'ninfer-deployment').length, 0);
  await controller.refresh(); assert.equal(controller.getSnapshot().selectedId, null, 'polling must keep an empty category selected');
  element(tree, (node) => node.props['data-model-category'] === 'sglang').props.onClick(); tree = view();
  assert.equal(controller.getSnapshot().selectedId, 'sglang-profile');
  assert.equal(elements(tree, (node) => node.props['data-model-backend'] === 'sglang').length, 1);
  assert.ok(element(tree, (node) => node.props.id === 'ninfer-option-tp-size'));
  assert.equal(elements(tree, (node) => node.props['aria-label'] === '启动时启用投机解码').length, 0);
  assert.equal(elements(tree, (node) => node.type === 'button' && strings(node).includes('准备推理产物')).length, 0);
  element(tree, (node) => node.props['data-model-category'] === 'ninfer').props.onClick();
  assert.equal(controller.getSnapshot().drafts.qwen.value.port, '9555');
  assert.equal(api.calls.some((call) => call.method === 'POST'), false); controller.dispose();
});

test('runtime forms use official Python modules and filter bindings by backend', async () => {
  const { controller, exports, React, render } = setup(localinferFixture()); await controller.refresh(); controller.select('sglang-profile');
  const view = () => render(React.createElement(exports.Studio, { controller })); let tree = view();
  const selector = element(tree, (node) => node.props.id === 'ninfer-model-runtime');
  assert.match(strings(selector), /SGLang Python/); assert.doesNotMatch(strings(selector), /Native llama|vLLM Python/);
  controller.edit('sglang-profile', { engineRuntimeId: 'llama' });
  assert.equal(exports.engineReady(controller.getSnapshot().data, controller.getSnapshot().data.models.find((row) => row.id === 'sglang-profile'), controller.getSnapshot().drafts['sglang-profile'].value), false);
  const input = exports.runtimeInput(exports.makeRuntimeDraft({ backendId: 'sglang', path: '/fixture/venv/bin/python', module: 'untrusted.module' }));
  assert.equal(input.backendId, 'sglang'); assert.equal(input.module, 'sglang.launch_server');
  element(tree, (node) => node.type === 'button' && strings(node) === '导入运行时').props.onClick(); tree = view();
  element(tree, (node) => node.props.id === 'localinfer-runtime-backend').props.onChange({ target: { value: 'vllm' } }); tree = view();
  const module = element(tree, (node) => node.props.id === 'localinfer-runtime-module');
  assert.equal(module.props.value, 'vllm.entrypoints.openai.api_server'); assert.equal(module.props.readOnly, true);
  controller.dispose();
});

test('SGLang import is a usable typed form and saves exactly one model without loading or losing drafts', async () => {
  const { controller, exports, React, render, api } = setup(localinferFixture()); await controller.refresh(); controller.edit('qwen', { port: '9555' });
  api.handlers.set('/models', (body) => { const model = { ...body.model, id: 'new-sg', artifactPath: body.model.modelPath, sourcePath: body.model.modelPath, status: 'stopped', available: true }; api.data.models.push(model); return reply({ ok: true, model }); });
  const view = () => render(React.createElement(exports.Studio, { controller })); let tree = view();
  element(tree, (node) => node.props['data-model-category'] === 'sglang').props.onClick(); tree = view();
  element(tree, (node) => node.type === 'button' && strings(node) === '导入模型').props.onClick(); tree = view();
  const change = (id, value) => { element(tree, (node) => node.props.id === id).props.onChange({ target: { value } }); tree = view(); };
  change('ninfer-path-importName', 'Local SGLang'); change('ninfer-path-importModelPath', '/fixture/local-HF');
  change('localinfer-import-runtime', 'sg-python'); change('localinfer-import-option-dtype', 'bfloat16'); change('localinfer-import-option-tp-size', '2'); change('ninfer-path-importDevice', '0,1');
  await element(tree, (node) => node.type === 'form' && node.props['aria-label'] === '导入本地推理模型').props.onSubmit({ preventDefault() {} });
  const request = api.calls.find((call) => call.path === '/models');
  assert.equal(request.body.action, 'create'); assert.equal(request.body.model.engineType, 'sglang');
  assert.equal(request.body.model.modelPath, '/fixture/local-HF'); assert.equal(request.body.model.engineRuntimeId, 'sg-python');
  assert.deepEqual(request.body.model.options, { dtype: 'bfloat16', 'tp-size': 2 });
  assert.deepEqual(request.body.model.env, { CUDA_VISIBLE_DEVICES: '0,1' });
  assert.equal(controller.getSnapshot().selectedId, 'new-sg'); assert.equal(controller.getSnapshot().drafts.qwen.value.port, '9555');
  assert.deepEqual(api.calls.filter((call) => call.method === 'POST').map((call) => call.path), ['/models']); controller.dispose();
});

test('model import rejects mismatched runtimes, missing paths and schema-invalid values before any request', async () => {
  const data = localinferFixture(), { controller, exports, api } = setup(data); await controller.refresh();
  const draft = exports.makeModelImportDraft(data, 'sglang'); draft.name = 'Model';
  assert.equal(await controller.importModel(draft), false); assert.match(controller.getSnapshot().error, /模型路径/);
  draft.modelPath = '/fixture/model'; draft.engineRuntimeId = 'llama';
  assert.equal(await controller.importModel(draft), false); assert.match(controller.getSnapshot().error, /后端不匹配/);
  draft.engineRuntimeId = 'sg-python'; draft.options.dtype = 'invented';
  assert.equal(await controller.importModel(draft), false); assert.match(controller.getSnapshot().error, /可用选项/);
  assert.equal(api.calls.filter((call) => call.method === 'POST').length, 0); controller.dispose();
});

test('endpoint discovery ignores stale responses and import requires current verified model identity', async () => {
  const { controller, exports, api } = setup(localinferFixture()); await controller.refresh();
  let resolveOld;
  api.handlers.set('/backends', () => new Promise((resolve) => { resolveOld = resolve; }));
  const draft = { ...exports.makeModelImportDraft(api.data, 'vllm'), name: 'Endpoint', connectMode: 'endpoint', baseUrl: 'http://[::1]:8000/v1', remoteModelId: 'served', apiKey: 'fixture-secret' };
  const old = controller.discoverEndpoint(draft);
  const next = { ...draft, baseUrl: 'http://[::1]:8001/v1' };
  api.handlers.set('/backends', () => reply({ ok: true, baseUrl: 'http://[::1]:8001', models: [{ id: 'served' }], verifiedAt: 'fixture' }));
  await controller.discoverEndpoint(next); resolveOld(reply({ models: [{ id: 'stale' }] })); await old;
  assert.equal(controller.getSnapshot().endpointDiscovery.result.models[0].id, 'served');
  assert.equal(controller.getSnapshot().endpointDiscovery.fingerprint, exports.endpointFingerprint(next));
  assert.equal(await controller.importModel(draft), false, 'old URL cannot reuse another endpoint discovery');
  assert.equal(await controller.importModel({ ...next, remoteModelId: 'not-returned' }), false);
  api.handlers.set('/models', (body) => reply({ ok: true, model: { id: body.model.id || 'endpoint-model' } }));
  assert.equal(await controller.importModel(next), true);
  const request = api.calls.find((call) => call.path === '/models');
  assert.equal(request.body.action, 'import-endpoint'); assert.equal(request.body.model.baseUrl, next.baseUrl); assert.equal(request.body.model.remoteModelId, 'served');
  assert.equal(Object.hasOwn(request.body.model, 'engineRuntimeId'), false);
  assert.equal(api.calls.some((call) => ['/start', '/stop', '/convert'].includes(call.path)), false); controller.dispose();
});

test('external service controls say connect and disconnect without artifact preparation or managed-runtime claims', async () => {
  const data = localinferFixture(); data.models = [{ id: 'external', name: 'External vLLM', engineType: 'vllm', connectMode: 'endpoint', baseUrl: 'http://[::1]:8000', remoteModelId: 'served', available: false, status: 'stopped', processOwned: false, env: {}, options: {}, extraArgs: [] }];
  const { controller, exports, render, React, api } = setup(data); await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller })); let tree = view();
  const deployment = element(tree, (node) => node.props.className === 'ninfer-deployment');
  assert.equal(element(deployment, (node) => node.type === 'button' && strings(node) === '连接 / 验证').props.disabled, false);
  assert.equal(elements(deployment, (node) => node.type === 'button' && strings(node).includes('准备推理产物')).length, 0);
  api.data.models[0].status = 'running'; api.data.models[0].endpointVerification = { verifiedAt: 'fixture' }; await controller.refresh(); tree = view();
  assert.match(strings(tree), /已有服务已验证/); assert.match(strings(tree), /服务进程由外部管理/);
  assert.ok(element(tree, (node) => node.type === 'button' && strings(node) === '断开'));
  assert.equal(elements(tree, (node) => node.props.id === 'ninfer-model-runtime').length, 0); controller.dispose();
});

test('native discovery distinguishes loaded main visibility from fresh and current subagent permissions', () => {
  const { exports } = load(), data = localinferFixture(), model = data.models[0];
  assert.equal(exports.modelDiscoveryState({ ...model, availableToAgents: true }, data).main, false, 'provider registered alone does not advertise a model');
  data.nativeDiscovery.models.push({ id: model.id, mainPicker: true, subagentPicker: true, allowedForNewSubagents: false, allowedForCurrentSubagents: null });
  let state = exports.modelDiscoveryState(model, data); assert.equal(state.main, true); assert.match(state.subagentLabel, /允许列表/); assert.equal(state.currentSessionKnown, false);
  data.nativeDiscovery.models[0].allowedForNewSubagents = true; state = exports.modelDiscoveryState(model, data); assert.equal(state.subagentLabel, '新子代理可用');
  data.nativeDiscovery.subagentSelection.enabled = false; assert.equal(exports.modelDiscoveryState(model, data).subagentLabel, '子代理模型选择未启用');
});

test('observed resources use one shared physical pool independently of plans, RSS and GPU views', async () => {
  const GiB = 1024 ** 3, data = localinferFixture(); data.resources = resourceFixture(data); data.resources.planned.physicalBytes = 220 * GiB;
  data.models[0].status = 'running'; data.occupancy.models = [{ id: 'qwen', backendId: 'ninfer', status: 'running', pid: 123, rssBytes: 12 * GiB, gpuAllocationBytes: 20 * GiB, source: 'fixture-process', additive: false }];
  data.resources.models.find((row) => row.id === 'llamacpp-profile').totals.physicalBytes = 18 * GiB;
  const unsupported = data.resources.models.find((row) => row.id === 'sglang-profile');
  unsupported.totals = { physicalBytes: 0, complete: false };
  const { controller, exports, React, render } = setup(data); await controller.refresh();
  const view = () => render(React.createElement(exports.ResourceOverview, { state: controller.getSnapshot(), controller }));
  const tree = view();
  const pools = elements(tree, (node) => node.props['data-physical-pool']); assert.equal(pools.length, 1);
  assert.match(strings(pools[0]), /已用\s+64 GiB/); assert.match(strings(pools[0]), /可用\s+64 GiB/);
  const ring = element(pools[0], (node) => node.props['data-resource-ring'] === 'observed');
  assert.equal(strings(ring), '50%');
  assert.match(ring.props['aria-label'], /已用 64 GiB · 可用 64 GiB · 总量 128 GiB/);
  assert.match(element(ring, (node) => node.props.className === 'localinfer-memory-ring-track').props.style.backgroundImage,
    /0% 50%, var\(--localinfer-ring-empty\) 50% 100%/);
  const budget = () => element(view(), (node) => node.props.className === 'localinfer-budget-total');
  assert.equal(strings(budget()), '29 GiB');
  const notes = element(tree, (node) => node.props.className === 'ninfer-estimate-notes');
  assert.equal(notes.type, 'details'); assert.ok(!notes.props.open);
  assert.match(strings(notes), /同时加载全部.*220 GiB/);
  controller.select('llamacpp-profile'); assert.equal(strings(budget()), '18 GiB');
  controller.edit('llamacpp-profile', { port: '9555' }); assert.equal(strings(budget()), '草稿待估算');
  await controller.estimate('llamacpp-profile'); assert.equal(strings(budget()), '29 GiB');
  controller.select('sglang-profile'); assert.equal(strings(budget()), '用量待估算');
  assert.match(strings(tree), /12 GiB/); assert.match(strings(tree), /20 GiB/); assert.doesNotMatch(strings(tree), /284 GiB|96 GiB/);
  assert.match(strings(tree), /可能重叠/); assert.equal(elements(tree, (node) => node.type === 'tbody').length, 1); controller.dispose();
});

test('discrete hardware gets independent memory rings and missing measurements stay unknown', async () => {
  const GiB = 1024 ** 3, data = localinferFixture(); data.occupancy.pools = [{ id: 'ram', name: 'CPU RAM', kind: 'system', totalBytes: 64 * GiB, usedBytes: 16 * GiB, availableBytes: 48 * GiB }, { id: 'gpu0', name: 'GPU 0', kind: 'gpu', totalBytes: 24 * GiB, usedBytes: 8 * GiB, availableBytes: 16 * GiB }]; data.models[0].status = 'running';
  const { controller, api, exports, React, render } = setup(data); await controller.refresh();
  const view = () => render(React.createElement(exports.ResourceOverview, { state: controller.getSnapshot(), controller }));
  const rings = (tree) => elements(tree, (node) => node.props['data-resource-ring'] === 'observed');
  const tree = view();
  assert.deepEqual(rings(tree).map(strings), ['25%', '33%']);
  assert.match(strings(tree), /CPU 内存与各 GPU 显存分别计量/);
  const row = element(tree, (node) => node.type === 'tbody'); assert.match(strings(row), /未知 未知 未提供进程采样/);
  assert.doesNotMatch(strings(tree), /88 GiB/);
  api.data.occupancy.pools[0].usedBytes = 0;
  api.data.occupancy.pools[1].usedBytes = null;
  await controller.refresh();
  const [idle, unknown] = rings(view());
  assert.equal(strings(idle), '0%');
  assert.equal(strings(unknown), '未知');
  assert.match(unknown.props['aria-label'], /占用率未知/);
  controller.dispose();
});

test('source form reviews exact commands and prevents starting changed or blocked plans', async () => {
  const { controller, api, exports, React, render } = setup(localinferFixture()), source = attachSourceBuilds(api); await controller.refresh(); await controller.refreshSources();
  const view = () => render(React.createElement(exports.SourceBuilds, { state: controller.getSnapshot(), controller })); let tree = view();
  assert.match(strings(tree), /Fixture CPU/); assert.match(strings(tree), /运行未验证/); assert.equal(elements(tree, (node) => node.props['data-source-start']).length, 0);
  element(tree, (node) => node.props.id === 'ninfer-path-buildSource').props.onChange({ target: { value: '/fixture/ninfer' } }); tree = view();
  await element(tree, (node) => node.type === 'form').props.onSubmit({ preventDefault() {} }); tree = view();
  assert.match(strings(tree), /\/fixture\/cmake --build \/fixture\/isolated\/build --parallel 1/);
  assert.match(strings(tree), /隔离前缀/); assert.equal(element(tree, (node) => node.props['data-source-start']).props.disabled, false);
  assert.deepEqual(source.writes.map((row) => row.action), ['plan']);
  element(tree, (node) => node.props.id === 'ninfer-path-buildSource').props.onChange({ target: { value: '/fixture/changed' } }); tree = view();
  assert.equal(element(tree, (node) => node.props['data-source-start']).props.disabled, true);
  assert.equal(await controller.startSourceBuild('stale fingerprint'), false); assert.deepEqual(source.writes.map((row) => row.action), ['plan']);
  element(tree, (node) => node.props.id === 'ninfer-path-buildSource').props.onChange({ target: { value: '/fixture/ninfer' } });
  await element(view(), (node) => node.type === 'form').props.onSubmit({ preventDefault() {} });
  const start = () => element(view(), (node) => node.props['data-source-start']);
  const accept = api.handlers.get('/source-builds/start');
  api.handlers.set('/source-builds/start', () => reply({ error: { code: 'BUILD_HISTORY_WRITE_FAILED', message: '无法保存源码任务' } }, 503));
  await start().props.onClick();
  assert.equal(controller.getSnapshot().sourcePlan.value.id, source.plan.id);
  assert.deepEqual(source.jobs, []);
  assert.match(strings(view()), /无法保存源码任务/);
  assert.equal(start().props.disabled, false);
  assert.equal(strings(start()), '重试提交');
  api.handlers.set('/source-builds/start', accept);
  await start().props.onClick();
  assert.equal(controller.getSnapshot().sourcePlan, null);
  assert.equal(source.jobs.length, 1);
  assert.deepEqual(api.calls.filter((call) => call.path === '/source-builds/start').map((call) => call.body),
    [{ planId: source.plan.id }, { planId: source.plan.id }]);
  assert.equal(controller.getSnapshot().drafts.qwen.value.port, '8080'); controller.dispose();
});

test('source fetch requires pinned revision and expected hash while successful builds register only on explicit action', async () => {
  const { controller, api, exports } = setup(localinferFixture()), source = attachSourceBuilds(api); await controller.refresh(); await controller.refreshSources();
  assert.equal(await controller.fetchSource({ backendId: 'ninfer', revision: 'main', sha256: 'x' }), false); assert.equal(source.writes.length, 0);
  assert.equal(await controller.fetchSource({ backendId: 'ninfer', revision: 'a'.repeat(40), sha256: 'b'.repeat(64) }), true);
  assert.equal(source.writes[0].action, 'fetch'); assert.equal(api.calls.some((call) => call.path === '/source-builds/start'), false);
  const input = exports.sourceBuildInput({ backendId: 'ninfer', sourcePath: '/fixture/ninfer', revision: '', accelerator: 'cpu', jobs: '1', dependencyDirectory: '' });
  await controller.planSourceBuild(input); const fingerprint = controller.getSnapshot().sourcePlan.fingerprint;
  assert.equal(await controller.startSourceBuild(fingerprint), true); assert.equal(controller.getSnapshot().sourceLogs['fixture-plan'].entries[0].text, '<script>literal build log</script>');
  const job = source.jobs.find((row) => row.id === 'fixture-plan'); job.status = 'succeeded'; job.runtimeImport = { backendId: 'ninfer', path: '/fixture/isolated/ninfer-serve' }; await controller.refreshSources();
  assert.equal(api.data.runtimes.some((row) => row.id === 'built-runtime'), false);
  assert.equal(await controller.registerSourceRuntime(job.id), true); assert.equal(api.data.runtimes.some((row) => row.id === 'built-runtime'), true);
  assert.equal(api.calls.some((call) => ['/start', '/stop', '/convert'].includes(call.path)), false); controller.dispose();
});

test('source jobs cancel through combined API and preserve model errors and source drafts across polls', async () => {
  const { controller, api, exports } = setup(localinferFixture()), source = attachSourceBuilds(api); await controller.refresh(); await controller.refreshSources();
  controller.edit('qwen', { port: '9555' }); controller.editSourceDraft({ backendId: 'vllm', sourcePath: '/fixture/vllm', revision: '', jobs: '1', accelerator: 'cpu', dependencyDirectory: '/fixture/wheels' }); controller.editSourceFetchDraft({ revision: 'a'.repeat(40), sha256: 'b'.repeat(64) });
  api.handlers.set('/configure', () => reply({ error: { message: 'Keep model failure' } }, 409)); await controller.save('qwen');
  const input = exports.sourceBuildInput(controller.getSnapshot().sourceDraft); await controller.planSourceBuild(input); await controller.startSourceBuild(controller.getSnapshot().sourcePlan.fingerprint);
  assert.equal(await controller.cancelSourceBuild('fixture-plan'), true);
  assert.equal(source.writes.at(-1).action, 'cancel'); assert.equal(controller.getSnapshot().error, 'Keep model failure');
  assert.equal(controller.getSnapshot().drafts.qwen.value.port, '9555'); assert.equal(controller.getSnapshot().sourceDraft.sourcePath, '/fixture/vllm'); assert.equal(controller.getSnapshot().sourceFetchDraft.sha256, 'b'.repeat(64));
  assert.equal(await controller.cancelSourceBuild('fixture-plan'), false); assert.equal(source.writes.filter((row) => row.action === 'cancel').length, 1); controller.dispose();
});

test('source state ignores stale polls and the source tab preserves drafts while returning to model controls', async () => {
  const { controller, api, exports, React, render } = setup(localinferFixture()); attachSourceBuilds(api); await controller.refresh();
  let resolveOld; api.handlers.set('/source-builds', () => new Promise((resolve) => { resolveOld = resolve; })); const old = controller.refreshSources();
  api.handlers.set('/source-builds', () => reply({ jobs: [{ id: 'new', backendId: 'ninfer', status: 'queued' }] })); await controller.refreshSources(true); resolveOld(reply({ jobs: [{ id: 'old' }] })); await old;
  assert.equal(controller.getSnapshot().sourceJobs[0].id, 'new');
  const view = () => render(React.createElement(exports.Studio, { controller })); let tree = view();
  element(tree, (node) => node.props.id === 'ninfer-tab-sources').props.onClick(); await flush(); tree = view();
  element(tree, (node) => node.props.id === 'ninfer-path-buildSource').props.onChange({ target: { value: '/fixture/preserved' } }); tree = view();
  element(tree, (node) => node.props.id === 'ninfer-tab-parameters').props.onClick(); tree = view();
  element(tree, (node) => node.props.id === 'ninfer-tab-sources').props.onClick(); tree = view();
  assert.equal(element(tree, (node) => node.props.id === 'ninfer-path-buildSource').props.value, '/fixture/preserved'); controller.dispose();
});

test('effective deployment targets follow returned ids without synthesizing old fixed rows', async () => {
  const data = effectiveDeploymentsFixture(); data.models = [data.models[2], { ...data.models[0], id: 'new-future-model', name: 'Future production target' }];
  const { controller, api, exports, React, render } = setup(); attachDeployments(api, data); await controller.refreshDeployments();
  assert.deepEqual(json(exports.deploymentCards(data)).map(row => row.id), ['deepseek-exp', 'new-future-model']);
  assert.deepEqual(json(exports.deploymentCards(null)), []);
  const tree = render(React.createElement(exports.DeploymentsView, { controller, state: controller.getSnapshot() }));
  assert.equal(elements(tree, node => node.props.className === 'ninfer-deploy-model').length, 2);
  assert.match(strings(tree), /Future production target/); assert.doesNotMatch(strings(tree), /Qwen3.8 Flash Next/);
  assert.match(strings(tree), /当前有效计划/); assert.match(strings(tree), /\/fixture\/current\/deployment-plan.json/); controller.dispose();
});

test('installed engine, historical benchmark and live endpoint state stay independent', async () => {
  const { controller, api, exports, React, render } = setup(), { data } = attachDeployments(api, effectiveDeploymentsFixture()); await controller.refreshDeployments();
  const view = () => render(React.createElement(exports.DeploymentsView, { controller, state: controller.getSnapshot() })); let tree = view();
  const deep = () => element(tree, node => node.props['data-deployment-id'] === 'deepseek-exp');
  assert.match(strings(deep()), /EXL3 EAQ 2.9 bpw/); assert.match(strings(deep()), /32,768 tokens/); assert.match(strings(deep()), /18326/);
  assert.match(strings(deep()), /引擎已安装/); assert.match(strings(deep()), /生产绑定待完成/); assert.match(strings(deep()), /历史基准已通过/); assert.match(strings(deep()), /2 物理 ranks/); assert.doesNotMatch(strings(deep()), /\[object Object\]/);
  assert.match(strings(deep()), /当前端点未在线/); assert.match(strings(tree), /0 \/ 3 运行中/);
  assert.equal(element(deep(), node => node.props['data-deployment-action'] === 'start').props.disabled, true);
  assert.equal(element(deep(), node => node.props['data-deployment-action'] === 'test').props.disabled, true);
  assert.equal(await controller.deploymentAction('start', 'deepseek-exp'), false);
  assert.equal(api.calls.some(call => call.method === 'POST'), false);
  data.models[2].live = { status: 'running', checkedAt: '2026-11-16T05:00:00Z', endpointHealthy: false }; await controller.refreshDeployments(); tree = view(); assert.match(strings(tree), /0 \/ 3 运行中/);
  data.models[2].live.endpointHealthy = true; await controller.refreshDeployments(); tree = view(); assert.match(strings(tree), /1 \/ 3 运行中/);
  assert.match(strings(deep()), /当前运行 · 端点已核验/); controller.dispose();
});

test('current GLM runtime does not inherit whole-model acceptance from its rollback image', async () => {
  const initial = effectiveDeploymentsFixture(); initial.models = [initial.models[0]]; Object.assign(initial.models[0], { status: 'ready', actions: ['start'], history: [{ kind: 'legacy-runtime', engine: 'TensorFold native0.6 rollback', source: '/fixture/legacy-runtime.json', acceptance: { status: 'passed', checkedAt: '2026-10-30T00:00:00Z' } }] });
  const { controller, api, exports, React, render } = setup(); attachDeployments(api, initial); await controller.refreshDeployments();
  const tree = render(React.createElement(exports.DeploymentsView, { controller, state: controller.getSnapshot() }));
  const runtime = element(tree, node => node.props['data-runtime-evidence']); assert.match(strings(runtime), /1.1.9/); assert.match(strings(runtime), /整模型验收尚未通过或未报告/); assert.doesNotMatch(strings(runtime), /验收通过|native0\.6/);
  const history = element(tree, node => node.props['data-deployment-history']); assert.match(strings(history), /历史验收通过/); assert.match(strings(history), /native0.6 rollback/); assert.match(strings(history), /2026\/10\/30/);
  assert.equal(element(tree, node => node.props['data-deployment-action'] === 'start').props.disabled, false, 'selected and bound current runtime may be explicitly started for acceptance'); controller.dispose();
});

test('production binding can become ready without relabeling historical benchmark as live', async () => {
  const { controller, api, exports, React, render } = setup(), { data } = attachDeployments(api, effectiveDeploymentsFixture()); await controller.refreshDeployments();
  Object.assign(data.models[2], { authority: { kind: 'production-bound', source: '/fixture/binding.json' }, runtime: { installed: true, selected: true, bindingStatus: 'bound', version: '1.0.2', wholeModelInferencePassed: false }, actionBlockers: [], actions: ['start'], live: { status: 'offline', checkedAt: '2026-11-16T05:00:00Z', endpointHealthy: false } }); await controller.refreshDeployments();
  const tree = render(React.createElement(exports.DeploymentsView, { controller, state: controller.getSnapshot() })), deep = element(tree, node => node.props['data-deployment-id'] === 'deepseek-exp');
  assert.equal(element(deep, node => node.props['data-deployment-action'] === 'start').props.disabled, false);
  assert.match(strings(deep), /生产绑定已就绪/); assert.match(strings(deep), /当前端点未在线/); assert.match(strings(deep), /历史基准已通过/); assert.match(strings(tree), /0 \/ 3 运行中/); controller.dispose();
});

test('qualified Mia serving inputs stay separate from an inaccessible raw download volume', async () => {
  const initial = effectiveDeploymentsFixture(); initial.models = [initial.models[2]]; const model = initial.models[0];
  Object.assign(model, { authority: { kind: 'production-bound', source: '/fixture/production-binding.json' }, runtime: { installed: true, selected: true, bindingStatus: 'bound', wholeModelInferencePassed: false }, actions: ['start'], actionBlockers: [], servingArtifacts: { localPresent: true, complete: true, missingCount: 0, checkedAt: '2026-11-16T05:00:00Z', rawSourceRequiredForServing: false, remoteVerification: 'required-at-start', source: '/fixture/prepared.json', verificationScope: 'accepted-record-digests-current-rank-index-kit-metadata-vision-engram' }, rawSourceArtifacts: { localPresent: false, complete: false, missingCount: 64, checkedAt: '2026-11-16T05:00:00Z', verifiedAt: '2026-11-10T00:00:00Z', verificationSource: '/fixture/raw-receipt.json' } });
  model.artifacts = model.servingArtifacts;
  const { controller, api, exports, React, render } = setup(); attachDeployments(api, initial); await controller.refreshDeployments();
  const tree = render(React.createElement(exports.DeploymentsView, { controller, state: controller.getSnapshot() })); const card = element(tree, node => node.props['data-deployment-id'] === 'deepseek-exp');
  assert.match(strings(card), /当前服务输入完整/); const raw = element(card, node => node.props['data-raw-source-artifacts']); assert.match(strings(raw), /原始下载目录当前不可访问/); assert.match(strings(raw), /不可访问不表示文件已删除/); assert.match(strings(raw), /原始下载记录/); assert.match(strings(raw), /raw-receipt.json/);
  assert.equal(element(card, node => node.props['data-deployment-action'] === 'start').props.disabled, false);
  assert.match(strings(tree), /0 \/ 1 运行中/); assert.equal(api.calls.some(call => call.method === 'POST'), false); controller.dispose();
});

test('historical link measurements and small-file network exceptions carry their true scope', async () => {
  const initial = effectiveDeploymentsFixture(); initial.policy.smallFileIPv4Exception = { maxExclusiveOriginalFileBytes: 1000000000, normalTLSRequired: true };
  const { controller, api, exports, React, render } = setup(); attachDeployments(api, initial); await controller.refreshDeployments();
  const tree = render(React.createElement(exports.DeploymentsView, { controller, state: controller.getSnapshot() }));
  assert.match(strings(tree), /历史测量/); assert.match(strings(tree), /2026\/10\/29/); assert.match(strings(tree), /99.3 Gb\/s/); assert.match(strings(tree), /\/fixture\/old-link-test.json/);
  assert.match(strings(tree), /权重 IPv6 · 小文件依授权/); assert.doesNotMatch(strings(tree), /仅 IPv6 · 禁止回退/); controller.dispose();
});

test('TensorFold endpoint profiles have their own category and never inherit Ninfer controls', async () => {
  const data = localinferFixture(); data.backends.push({ id: 'tensorfold', name: 'TensorFold', endpointOnly: true, supportedManagement: 'deployment', launchKind: 'unverified', parameters: [] });
  data.models.push({ id: 'tf-glm', name: 'GLM TensorFold TP2', backendId: 'tensorfold', engineType: 'ninfer', nodeId: 'tf-node', status: 'stopped', available: true, options: {}, env: {}, extraArgs: [] });
  const { controller, api, exports, React, render } = setup(data); await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller })); let tree = view();
  assert.equal(elements(tree, node => node.props['data-model-backend'] === 'ninfer').length, 2);
  element(tree, node => node.props['data-model-category'] === 'tensorfold').props.onClick(); tree = view();
  const card = element(tree, node => node.props['data-model-backend'] === 'tensorfold'); assert.match(strings(card), /TensorFold/); assert.doesNotMatch(strings(card), /启动时 ·|Ninfer/);
  assert.equal(elements(tree, node => node.props['aria-label'] === '启动时启用投机解码').length, 0);
  const draft = exports.makeModelImportDraft(data, 'tensorfold'); assert.equal(draft.connectMode, 'endpoint'); draft.name = 'TF endpoint'; draft.connectMode = 'local'; draft.modelPath = '/fixture/model';
  assert.throws(() => exports.modelImportInput(draft, data), /仅支持连接已有服务/);
  element(tree, node => node.props.id === 'ninfer-tab-sources').props.onClick(); await flush(); tree = view();
  const buildBackends = elements(element(tree, node => node.props.id === 'localinfer-build-backend'), node => node.type === 'option').map(option => option.props.value);
  assert.ok(buildBackends.includes('basalt'));
  assert.ok(!buildBackends.includes('tensorfold'));
  assert.equal(api.calls.some(call => call.method === 'POST'), false); controller.dispose();
});

test('orphaned deployment resources allow only explicit backend cleanup and never a replacement start', async () => {
  const initial = effectiveDeploymentsFixture(); initial.models = [initial.models[2]]; Object.assign(initial.models[0], { status: 'orphaned', stage: 'cleanup_required', authority: { kind: 'production-bound', source: '/fixture/binding.json' }, runtime: { installed: true, selected: true, bindingStatus: 'bound', wholeModelInferencePassed: false }, live: { status: 'running', endpointHealthy: true, checkedAt: '2026-11-16T05:00:00Z' }, actions: ['stop', 'start', 'test'], actionBlockers: [] });
  const { controller, api, exports, React, render } = setup(); attachDeployments(api, initial); await controller.refreshDeployments();
  const tree = render(React.createElement(exports.DeploymentsView, { controller, state: controller.getSnapshot() }));
  const card = element(tree, node => node.props['data-deployment-id'] === 'deepseek-exp');
  assert.equal(card.props['data-deployment-status'], 'orphaned'); assert.match(strings(card), /遗留资源 · 需要清理/); assert.match(strings(card), /需先停止并清理/); assert.match(strings(tree), /0 \/ 1 运行中/);
  const operations = elements(card, node => node.props['data-deployment-action']); assert.deepEqual(operations.map(node => node.props['data-deployment-action']), ['stop']); assert.equal(operations[0].props.disabled, false); assert.equal(strings(operations[0]), '停止并清理');
  assert.equal(await controller.deploymentAction('start', 'deepseek-exp'), false); assert.equal(await controller.deploymentAction('test', 'deepseek-exp'), false); assert.equal(api.calls.some(call => call.method === 'POST'), false); controller.dispose();
});

test('archived profiles show evidence and remove one explicitly confirmed configuration from the history', async () => {
  const data = localinferFixture(); data.archivedModels = [{ id: 'old-missing', name: 'Old missing GGUF', engineType: 'llamacpp', artifactPath: '/old/missing.gguf', archivedAt: '2026-11-16T00:00:00Z', archiveReason: 'path-missing-cause-unconfirmed', archiveEvidence: '/fixture/checked-path.json', restorable: true }];
  data.settings.hiddenBackends = ['llamacpp'];
  data.models.push({ ...data.models[0], id: 'old-flagged', name: 'Explicitly archived', archived: true, archiveReason: { code: 'DELETION_RECEIPT', message: 'Explicit historic deletion receipt' } });
  const { controller, api, exports, React, render } = setup(data); await controller.refresh();
  const requests = { action: 'delete-archived', id: 'old-missing', archivedAt: '2026-11-16T00:00:00Z' };
  api.handlers.set('/models', body => {
    assert.deepEqual(body, requests);
    api.data.archivedModels = api.data.archivedModels.filter(model => model.id !== body.id);
    return reply({ ok: true, id: body.id, deleted: true });
  });
  const history = () => element(render(React.createElement(exports.Studio, { controller })), node => node.props['data-archived-models']);
  const button = label => element(history(), node => node.type === 'button' && (node.props['aria-label'] === label || strings(node) === label));
  const posts = () => api.calls.filter(call => call.method === 'POST');
  assert.equal(controller.getSnapshot().data.models.some(row => row.archived), false);
  assert.match(strings(history()), /Old missing GGUF/);
  assert.match(strings(history()), /path-missing-cause-unconfirmed/);
  assert.match(strings(history()), /Explicit historic deletion receipt/);
  const trash = button('删除归档配置 Old missing GGUF');
  assert.ok(element(trash, node => node.type === 'path' && node.props.d === 'M3 6h18'));
  trash.props.onClick();
  assert.equal(posts().length, 0);
  assert.match(strings(history()), /永久删除「Old missing GGUF」的归档配置/);
  button('取消').props.onClick();
  assert.equal(posts().length, 0);
  button('删除归档配置 Old missing GGUF').props.onClick();
  assert.ok(element(button('确认删除配置'), node => node.type === 'path' && node.props.d === 'M3 6h18'));
  await button('确认删除配置').props.onClick();
  assert.deepEqual(posts().map(call => call.body), [requests]);
  assert.doesNotMatch(strings(history()), /Old missing GGUF/);
  assert.match(strings(history()), /Explicit historic deletion receipt/);
  controller.dispose();
});

test('batch archive deletion reviews only selected versions and submits them once', async () => {
  const archivedAt = '2026-12-11T00:00:00Z';
  const data = localinferFixture();
  data.archivedModels = ['A', 'B', 'C'].map((name) => ({ id: `archive-${name}`, name: `归档 ${name}`, engineType: 'llamacpp', archivedAt }));
  const { controller, api, exports, React, render } = setup(data);
  await controller.refresh();
  const history = () => element(render(React.createElement(exports.Studio, { controller })), node => node.props['data-archived-models']);
  const button = label => element(history(), node => node.type === 'button' && strings(node) === label);
  const checkbox = name => element(history(), node => node.props['aria-label'] === '选择归档配置 归档 ' + name);
  const posts = () => api.calls.filter(call => call.method === 'POST');
  assert.equal(button('批量删除').props.disabled, true);
  button('全选').props.onClick();
  assert.match(strings(history()), /已选 3 项/);
  checkbox('C').props.onChange({ target: { checked: false } });
  button('批量删除').props.onClick();
  const review = () => element(history(), node => node.props['aria-label'] === '确认批量删除归档配置');
  assert.match(strings(review()), /永久删除所选 2 项.*归档 A.*归档 B/);
  assert.doesNotMatch(strings(review()), /归档 C/);
  assert.deepEqual(posts(), []);

  const newer = '2026-12-11T01:00:00Z';
  api.data.archivedModels[1].archivedAt = newer;
  await controller.refresh(true);
  assert.equal(button('确认批量删除').props.disabled, true);
  button('返回选择').props.onClick();
  assert.equal(checkbox('B').props.checked, false);
  checkbox('B').props.onChange({ target: { checked: true } });
  button('批量删除').props.onClick();
  const items = [{ id: 'archive-A', archivedAt }, { id: 'archive-B', archivedAt: newer }];
  api.handlers.set('/models', body => {
    assert.deepEqual(body, { action: 'delete-archived-batch', items });
    api.data.archivedModels = api.data.archivedModels.filter(model => model.id === 'archive-C');
    return reply({ ok: true, deletedIds: items.map(item => item.id) });
  });
  await button('确认批量删除').props.onClick();
  assert.equal(posts().length, 1);
  assert.doesNotMatch(strings(history()), /归档 [AB]/);
  assert.match(strings(history()), /归档 C/);
  assert.match(strings(history()), /已选 0 项/);
  controller.dispose();
});

test('compact cards keep the model name and summary, with planning in the details and inspection on model and runtime cards', async () => {
  const data = catalogFixture();
  data.models[0].architecture = 'qwen-fixture';
  const { controller, api, exports, React, render } = setup(data);
  const assets = [
    { id: 'main', kind: 'weight', path: '/models/qwen/main.gguf', bytes: 2 * 1024 ** 3, exists: true, eligible: true },
    { id: 'shared', kind: 'shard', path: '/models/qwen/shared.gguf', bytes: 50, exists: true, eligible: false, reason: '仍被另一模型使用' },
  ];
  api.handlers.set('/assets', (body) => {
    if (body.kind === 'runtime') return reply({
      kind: 'runtime', id: 'run-a', assets: [{ id: 'pkg', kind: 'runtime-package', path: '/runtime-a', bytes: 800, exists: true, eligible: true }],
      confirmation: body.assetIds ? { token: 'runtime-token', assetIds: ['pkg'] } : null,
    });
    if (body.action === 'delete') {
      assert.deepEqual(body, { kind: 'model', id: 'qwen', action: 'delete', assetIds: ['main'], confirmation: 'current-token' });
      api.data.models[0].available = false;
      return reply({ receipt: { status: 'deleted', items: [{ id: 'main', path: assets[0].path, status: 'deleted' }] } });
    }
    const confirmation = body.assetIds ? { token: 'current-token', expiresAt: '2099-01-01T00:00:00Z', assetIds: ['main'] } : null;
    return reply({ kind: 'model', id: 'qwen', assets, confirmation });
  });
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const card = element(view(), (node) => node.props['data-model-backend'] === 'ninfer' && strings(node).includes('Qwen3 30B'));
  assert.equal(strings(card), 'Qwen3 30B 未加载 qwen-fixture');
  assert.equal(element(card, (node) => node.props.className === 'ninfer-model-select').props['aria-label'], 'Qwen3 30B');
  const actions = element(card, (node) => node.props.className === 'localinfer-card-actions');
  const buttons = elements(actions, (node) => node.type === 'button');
  assert.deepEqual(buttons.map((button) => button.props.title), ['管理', '置顶']);
  assert.equal(buttons[1].props['aria-pressed'], false);
  for (const button of buttons) {
    assert.equal(element(button, (node) => node.type === 'svg').props['aria-hidden'], true);
  }
  assert.equal(elements(card, (node) => node.type === 'input').length, 0);
  assert.match(strings(element(view(), (node) => node.props.className === 'ninfer-deployment')), /纳入计划/);
  await element(card, (node) => node.props['aria-label'] === '管理 Qwen3 30B 的模型权重文件').props.onClick();
  const dialog = () => element(view(), (node) => node.type === 'dialog');
  assert.match(strings(dialog()), /\/models\/qwen\/main\.gguf 2 GiB|\/models\/qwen\/main\.gguf 权重 · 2 GiB/);
  assert.match(strings(dialog()), /仍被另一模型使用/);
  assert.equal(element(dialog(), (node) => node.props['aria-label'] === '选择 ' + assets[1].path).props.disabled, true);
  controller.selectAsset('shared', true);
  assert.equal(await controller.deleteAssets(), false);
  element(dialog(), (node) => node.props['aria-label'] === '选择 ' + assets[0].path).props.onChange({ target: { checked: true } });
  await element(dialog(), (node) => node.type === 'button' && strings(node) === '核对删除项').props.onClick();
  assert.deepEqual(api.calls.filter((call) => call.path === '/assets').map((call) => call.body), [
    { kind: 'model', id: 'qwen', action: 'inspect' }, { kind: 'model', id: 'qwen', action: 'inspect', assetIds: ['main'] },
  ]);
  assert.match(strings(dialog()), /确认永久删除 1 项.*\/models\/qwen\/main\.gguf/);
  assert.match(strings(dialog()), /此次确认的范围为所选文件/);
  assert.doesNotMatch(strings(dialog()), /shared\.gguf/);
  await element(dialog(), (node) => node.type === 'button' && strings(node) === '确认删除文件').props.onClick();
  assert.match(strings(dialog()), /删除完成.*main\.gguf/);
  assert.equal(controller.getSnapshot().data.models[0].available, false);
  controller.closeAssets();
  await element(view(), (node) => node.props['aria-label'] === '管理 自定义 A 的运行时包').props.onClick();
  assert.match(strings(dialog()), /运行时包管理.*\/runtime-a/);
  assert.deepEqual(api.calls.filter((call) => call.path === '/assets').at(-1).body, { kind: 'runtime', id: 'run-a', action: 'inspect' });
  element(dialog(), (node) => node.props['aria-label'] === '选择 /runtime-a').props.onChange({ target: { checked: true } });
  assert.equal(elements(dialog(), (node) => node.props.type === 'radio').length, 0);
  assert.equal(await element(dialog(), (node) => node.type === 'button' && strings(node) === '核对删除项').props.onClick(), true);
  assert.deepEqual(api.calls.filter((call) => call.path === '/assets').at(-1).body, { kind: 'runtime', id: 'run-a', action: 'inspect', assetIds: ['pkg'] });
  controller.dispose();
});

test('shared model files can be selected for review while busy files stay blocked', async () => {
  const { controller, api, exports, React, render } = setup();
  const regular = { id: 'regular', kind: 'weight', path: '/models/qwen/main.gguf', bytes: 200, exists: true, eligible: true };
  const shared = { id: 'shared', kind: 'shard', path: '/models/qwen/shared.gguf', bytes: 50, exists: true, eligible: false,
    canConfirmShared: true, reason: '权重文件被多个配置引用', sharedReferences: [
      { type: 'model', id: 'qwen-llama', name: 'Qwen llama profile', engineType: 'llamacpp' },
      { type: 'archive', id: 'qwen-archived', name: 'Qwen archive copy', engineType: 'avalon' },
      { type: 'preset', name: 'Long context preset' },
    ] };
  const busy = { id: 'busy', kind: 'weight', path: '/models/qwen/busy.gguf', bytes: 50, exists: true, eligible: false,
    canConfirmShared: false, reason: '运行中的模型正在使用此文件' };
  const assets = [regular, shared, busy];
  const primaryProfile = { id: 'qwen', name: 'Qwen3 30B', engineType: 'ninfer' };
  const inspect = { kind: 'model', id: 'qwen', action: 'inspect' };
  api.handlers.set('/assets', (body) => {
    if (body.action === 'delete') {
      return reply({ receipt: { status: 'deleted', items: body.assetIds.map((id) => ({ id, path: assets.find((asset) => asset.id === id).path, status: 'deleted' })) } });
    }
    const confirmation = body.assetIds ? {
      token: body.includeShared ? 'shared-review-token' : 'regular-review-token', expiresAt: '2099-01-01T00:00:00Z', assetIds: body.assetIds,
      configAction: body.configAction ?? 'archive', affectedModels: body.includeShared ? [primaryProfile, shared.sharedReferences[0]] : [primaryProfile],
    } : null;
    return reply({ kind: 'model', id: 'qwen', assets, confirmation });
  });
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  await element(view(), (node) => node.props['aria-label'] === '管理 Qwen3 30B 的模型权重文件').props.onClick();
  const dialog = () => element(view(), (node) => node.type === 'dialog');
  const button = (label) => element(dialog(), (node) => node.type === 'button' && strings(node) === label);
  const checkbox = ({ path }) => element(dialog(), (node) => node.props['aria-label'] === '选择 ' + path);
  const assetRequests = () => api.calls.filter((call) => call.path === '/assets').map((call) => call.body);
  const checkReferences = (content) => {
    assert.match(content, /模型 · Qwen llama profile · llama\.cpp/);
    assert.match(content, /归档模型 · Qwen archive copy · Avalon/);
    assert.match(content, /启动预设 · Long context preset/);
  };
  assert.equal(checkbox(shared).props.disabled, false);
  assert.equal(checkbox(busy).props.disabled, true);
  checkbox(busy).props.onChange({ target: { checked: true } });
  assert.equal(checkbox(busy).props.checked, false);
  checkReferences(strings(dialog()));

  const regularReview = { ...inspect, assetIds: [regular.id] };
  checkbox(regular).props.onChange({ target: { checked: true } });
  await button('核对删除项').props.onClick();
  assert.deepEqual(assetRequests(), [inspect, regularReview]);
  assert.equal(button('确认删除文件').props.disabled, false);
  button('返回清单').props.onClick();
  checkbox(shared).props.onChange({ target: { checked: true } });
  assert.equal(checkbox(shared).props.checked, true);
  element(dialog(), (node) => node.props.type === 'radio' && node.props.value === 'delete').props.onChange();
  const sharedReview = { ...inspect, assetIds: [regular.id, shared.id], includeShared: true, configAction: 'delete' };
  const review = button('核对删除项').props.onClick();
  assert.equal(checkbox(shared).props.disabled, true);
  assert.equal(await review, true);
  assert.deepEqual(assetRequests(), [inspect, regularReview, sharedReview]);
  assert.match(strings(dialog()), /永久删除.*同一物理文件/);
  assert.doesNotMatch(strings(dialog()), /路径会保留/);
  checkReferences(strings(dialog()));
  assert.match(strings(dialog()), /模型配置 · 永久删除配置/);
  const affected = element(dialog(), (node) => node.props['aria-label'] === '受影响的模型配置');
  assert.deepEqual(elements(affected, (node) => node.type === 'strong').map(strings), [primaryProfile.name, shared.sharedReferences[0].name]);
  assert.equal(await button('确认删除共享文件').props.onClick(), true);
  assert.deepEqual(assetRequests().at(-1), { kind: 'model', id: 'qwen', action: 'delete', assetIds: sharedReview.assetIds, confirmation: 'shared-review-token' });
  assert.match(strings(dialog()), /删除完成/);
  controller.dispose();
});

test('model cards follow the refreshed status after a confirmed weight deletion', async (t) => {
  for (const configAction of ['archive', 'delete']) {
    await t.test(configAction, async () => {
      const { controller, api, exports, React, render } = setup();
      const profile = { id: 'qwen', name: 'Qwen3 30B', engineType: 'ninfer' };
      const weight = { id: 'weight', kind: 'weight', path: '/models/qwen/main.gguf', exists: true, eligible: true };
      const action = configAction === 'archive' ? 'archived' : 'deleted';
      api.data.settings.pinnedModelIds = [profile.id];
      api.handlers.set('/assets', (body) => {
        if (body.action === 'delete') return reply({ receipt: { status: 'deleted', items: [{ ...weight, status: 'deleted' }], profiles: [{ ...profile, action }] } });
        return reply({ kind: 'model', id: profile.id, assets: [weight], confirmation: body.assetIds ? {
          token: 'confirmed-' + configAction, assetIds: [weight.id], configAction, affectedModels: [profile],
        } : null });
      });
      await controller.refresh();
      const view = () => render(React.createElement(exports.Studio, { controller }));
      const dialog = () => element(view(), (node) => node.type === 'dialog');
      const button = (label) => element(dialog(), (node) => node.type === 'button' && strings(node) === label);
      const radios = () => elements(dialog(), (node) => node.props.type === 'radio');
      const modelCards = () => elements(view(), (node) => node.props['data-model-id']).map((node) => node.props['data-model-id']);
      const assetRequests = () => api.calls.filter((call) => call.path === '/assets').map((call) => call.body);
      const inspect = { kind: 'model', id: profile.id, action: 'inspect' };
      await controller.openAssets('model', profile.id);
      assert.equal(radios().length, 0);
      element(dialog(), (node) => node.props['aria-label'] === '选择 ' + weight.path).props.onChange({ target: { checked: true } });
      assert.deepEqual(radios().map(({ props }) => [props.value, props.checked]), [['archive', true], ['delete', false]]);
      if (configAction === 'delete') radios()[1].props.onChange();
      assert.equal(await button('核对删除项').props.onClick(), true);
      assert.deepEqual(assetRequests(), [inspect, { ...inspect, assetIds: [weight.id], ...(configAction === 'delete' ? { configAction } : {}) }]);
      assert.equal(radios().length, 0);
      assert.match(strings(dialog()), configAction === 'archive' ? /模型配置 · 归档配置/ : /模型配置 · 永久删除配置/);
      assert.match(strings(element(dialog(), (node) => node.props['aria-label'] === '受影响的模型配置')), /Qwen3 30B/);
      assert.ok(modelCards().includes(profile.id));

      const status = Promise.withResolvers();
      api.handlers.set('/status', () => status.promise);
      let finished = false;
      const deletion = button('确认删除文件').props.onClick().then((result) => { finished = true; return result; });
      await flush();
      assert.deepEqual(assetRequests().at(-1), { kind: 'model', id: profile.id, action: 'delete', assetIds: [weight.id], confirmation: 'confirmed-' + configAction });
      assert.equal(api.calls.at(-1).path, '/status');
      assert.equal(finished, false);
      assert.ok(modelCards().includes(profile.id));
      const profiles = element(dialog(), (node) => node.props['aria-label'] === '模型配置处理结果');
      assert.match(strings(profiles), action === 'archived' ? /Qwen3 30B.*已归档配置/ : /Qwen3 30B.*已删除配置/);

      const [removed] = api.data.models.splice(0, 1);
      if (configAction === 'archive') api.data.archivedModels = [{ ...removed, archived: true }];
      status.resolve(reply(api.data));
      assert.equal(await deletion, true);
      assert.deepEqual(modelCards(), ['draft/2']);
      assert.equal(controller.getSnapshot().data.archivedModels.some(({ id }) => id === profile.id), configAction === 'archive');
      controller.dispose();
    });
  }
});

test('permanent config deletion requires a matching review and shows configuration write failures', async () => {
  const { controller, api, exports, React, render } = setup();
  const profile = { id: 'qwen', name: 'Qwen3 30B', engineType: 'ninfer' };
  const weight = { id: 'weight', kind: 'shard', path: '/models/qwen/required.gguf', exists: true, eligible: true };
  let configReview;
  api.handlers.set('/assets', (body) => {
    if (body.action === 'delete') {
      api.data.models[0].available = false;
      return reply({ receipt: { status: 'partial', items: [{ ...weight, status: 'deleted' }], configError: '文件删除后无法保存配置变更。' } });
    }
    return reply({ kind: 'model', id: profile.id, assets: [weight], confirmation: body.assetIds ? {
      token: 'review-token', assetIds: [weight.id], ...configReview,
    } : null });
  });
  await controller.refresh();
  await controller.openAssets('model', profile.id);
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const dialog = () => element(view(), (node) => node.type === 'dialog');
  controller.selectAsset(weight.id, true);
  element(dialog(), (node) => node.props.type === 'radio' && node.props.value === 'delete').props.onChange();
  for (const invalidReview of [
    {},
    { affectedModels: [profile] },
    { configAction: 'archive', affectedModels: [profile] },
    { configAction: 'delete' },
    { configAction: 'delete', affectedModels: [null] },
    { configAction: 'delete', affectedModels: [{ ...profile, engineType: ' ' }] },
    { configAction: 'delete', affectedModels: [profile, profile] },
  ]) {
    configReview = invalidReview;
    assert.equal(await controller.reviewAssets(), false);
    assert.equal(await controller.deleteAssets(), false);
    assert.match(strings(element(dialog(), (node) => node.props.role === 'alert')), /无法确认删除/);
    assert.equal(elements(dialog(), (node) => (node.props.className || '').includes('ninfer-button--danger')).length, 0);
  }
  assert.equal(api.calls.some((call) => call.body?.action === 'delete'), false);

  configReview = { configAction: 'delete', affectedModels: [] };
  assert.equal(await controller.reviewAssets(), true);
  assert.match(strings(dialog()), /受影响的模型配置为 0 项/);
  controller.cancelAssetReview();
  configReview = { configAction: 'delete', affectedModels: [profile] };
  assert.equal(await controller.reviewAssets(), true);
  assert.equal(await element(dialog(), (node) => node.type === 'button' && strings(node) === '确认删除文件').props.onClick(), false);
  const receipt = element(dialog(), (node) => node.props.className === 'localinfer-asset-receipt');
  assert.match(strings(receipt), /文件删除完成.*required\.gguf/);
  assert.match(strings(element(receipt, (node) => node.props.role === 'alert')), /模型配置处理失败.*无法保存配置变更/);
  assert.ok(element(view(), (node) => node.props['data-model-id'] === profile.id));
  controller.dispose();
});

test('the collapsed launch editor round-trips canonical argv, visual parameters, and a named preset', async () => {
  const data = localinferFixture(), id = 'llamacpp-profile';
  const model = data.models.find((model) => model.id === id), example = '/models/engram bundled.gguf', custom = '/models/engram custom.gguf';
  const command = (context, path, extras = []) => `/isolated/llama-server -m /models/llamacpp --ctx-size ${context}${path ? ` --ple '${path}'` : ''}${extras.length ? ' ' + extras.join(' ') : ''}`;
  const original = command(8192, ''), typed = command(16384, custom, ['--experimental', '1']);
  Object.assign(model, { name: 'Qwen4 Flash 35B', architecture: 'qwen4exp', engramChoices: [{ name: '检测到的 Engram', path: example }], engramPath: '', launchScript: original, launchPresets: [], options: { 'ctx-size': 8192, temporary: true } });
  const { controller, api, exports, React, render } = setup(data);
  let saved;
  api.handlers.set('/launch', (body) => {
    const { action, patch, script, name } = body;
    const stored = api.data.models.find((model) => model.id === id);
    if (action === 'parse') {
      if (script !== typed) return reply({ error: { message: '启动脚本参数无效' } }, 400);
      return reply({ script: typed, presets: stored.launchPresets, patch: { ...patch, options: { 'ctx-size': 16384 }, engramPath: custom, extraArgs: ['--experimental', '1'] } });
    }
    if (action === 'preview') return reply({ script: command(patch.options['ctx-size'], patch.engramPath, patch.extraArgs), presets: stored.launchPresets, patch });
    if (action === 'save-preset') {
      assert.equal(name, '长上下文');
      stored.launchPresets = [{ name, updatedAt: '2026-12-08T11:00:00Z' }];
      saved = { script, patch };
      return reply({ ...saved, presets: stored.launchPresets });
    }
    if (action === 'load-preset') return reply({ ...saved, presets: stored.launchPresets });
    if (action === 'delete-preset') { stored.launchPresets = []; return reply({ script: original, presets: [] }); }
    throw new Error('unexpected launch action');
  });
  await controller.refresh(); controller.select(id);
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const launch = () => element(view(), (node) => node.props.className === 'localinfer-launch');
  const field = (id) => element(view(), (node) => node.props.id === id);
  const button = (label) => element(launch(), (node) => node.type === 'button' && strings(node) === label);
  const workspace = element(view(), (node) => node.props.className === 'localinfer-model-workspace');
  assert.deepEqual(workspace.props.children.map((node) => node.props.className), ['ninfer-deployment', 'localinfer-resources', 'localinfer-launch']);
  const [, resources] = workspace.props.children;
  assert.equal(element(resources, (node) => node.props.className === 'localinfer-budget-details').type, 'details');
  assert.equal(strings(element(launch(), (node) => node.props.className === 'localinfer-launch-preview')), original);
  assert.equal(launch().props.open, false);
  assert.equal(elements(launch(), (node) => node.type === 'textarea').length, 0);
  await launch().props.onToggle({ currentTarget: { open: true } });
  assert.equal(field('localinfer-launch-argv').props.value, original);
  const engram = element(view(), (node) => node.props['aria-label'] === 'Engram 权重');
  const choices = element(engram, (node) => node.type === 'select');
  assert.match(strings(choices), /检测到的 Engram/);
  choices.props.onChange({ target: { value: example } });
  assert.equal(field('ninfer-path-engramPath').props.value, example);
  const flushPreview = async () => {
    const timer = [...api.timers].find(([, timer]) => timer.delay === 250);
    assert.ok(timer, 'visual edits schedule a debounced preview');
    api.timers.delete(timer[0]); timer[1].callback(); await flush();
  };
  await flushPreview();
  assert.equal(field('localinfer-launch-argv').props.value, command(8192, example));
  field('localinfer-launch-argv').props.onChange({ target: { value: 'invalid draft' } });
  assert.equal(await button('解析并同步参数').props.onClick(), false);
  assert.match(strings(launch()), /启动脚本参数无效/);
  assert.equal(field('localinfer-launch-argv').props.value, 'invalid draft');
  assert.equal(field('ninfer-option-ctx-size').props.value, '8192');
  field('localinfer-launch-argv').props.onChange({ target: { value: typed } });
  assert.equal(await button('解析并同步参数').props.onClick(), true);
  assert.equal(field('ninfer-option-ctx-size').props.value, '16384');
  assert.equal(field('ninfer-path-engramPath').props.value, custom);
  assert.equal(Reflect.has(controller.getSnapshot().drafts[id].value.options, 'temporary'), false);
  field('ninfer-option-ctx-size').props.onChange({ target: { value: '32768' } });
  await flushPreview();
  const updated = command(32768, custom, ['--experimental', '1']);
  assert.equal(field('localinfer-launch-argv').props.value, updated);
  field('localinfer-preset-name').props.onChange({ target: { value: '长上下文' } });
  await button('保存预设').props.onClick();
  assert.equal(saved.script, updated);
  assert.deepEqual(saved.patch.extraArgs, ['--experimental', '1']);
  assert.equal(field('localinfer-preset-select').props.value, '长上下文');
  controller.discard(id);
  assert.equal(field('ninfer-option-ctx-size').props.value, '8192');
  assert.equal(await button('恢复预设').props.onClick(), true);
  assert.equal(field('localinfer-launch-argv').props.value, updated);
  assert.equal(field('ninfer-option-ctx-size').props.value, '32768');
  assert.equal(field('ninfer-path-engramPath').props.value, custom);
  assert.equal(await controller.startModel(id), true);
  const start = api.calls.find((call) => call.path === '/start');
  assert.equal(start.body.script, updated);
  assert.equal(start.body.patch.engramPath, custom);
  assert.equal(start.body.patch.options['ctx-size'], 32768);
  assert.equal(api.calls.some((call) => call.path === '/configure'), false);
  assert.equal(await button('删除预设').props.onClick(), true);
  assert.equal(field('localinfer-preset-select').props.value, '');
  controller.dispose();
});

test('managed Basalt uses its registered runtime and reports external Engram preparation and actual argv', async () => {
  const data = localinferFixture();
  const id = 'qwen4-basalt', artifactPath = '/models/qwen4-basalt.pack', engram = '/models/separate Engram.gguf';
  const source = `/opt/basalt serve ${artifactPath}`, actual = '/opt/basalt serve /private/prepared.pack';
  data.models.push({ id, name: 'Qwen4 35B', artifactPath, modelPath: artifactPath, sourcePath: artifactPath, engineType: 'basalt', engineRuntimeId: 'basalt-a', available: true, status: 'stopped', port: 9900, options: { 'ple-io': 'ram' }, launchScript: source, launchPresets: [] });
  data.runtimes.push({ id: 'basalt-a', backendId: 'basalt', name: 'Basalt CLI', path: '/opt/basalt', status: 'ready' });
  const { controller, api, exports, React, render } = setup(data);
  api.handlers.set('/launch', () => reply({ script: source, presets: [], preparesEngram: true }));
  let finishStart;
  api.handlers.set('/start', (body) => new Promise((resolve) => {
    assert.deepEqual(body, { id });
    finishStart = () => {
      Object.assign(api.data.models.find((model) => model.id === id), { status: 'running', loadedModel: { launchScript: actual } });
      resolve(reply({ ok: true }));
    };
  }));
  await controller.refresh(); controller.select(id);
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const runtime = element(view(), (node) => node.props.id === 'ninfer-model-runtime');
  assert.match(strings(runtime), /Basalt CLI/);
  assert.doesNotMatch(strings(runtime), /Native llama/);
  element(view(), (node) => node.props.id === 'ninfer-path-engramPath').props.onChange({ target: { value: engram } });
  await controller.setLaunchOpen(id, true);
  assert.match(strings(view()), /Basalt 加载时会把 Engram 合入模型包/);
  const launch = controller.startModel(id);
  await flush();
  assert.equal([...api.timers.values()].some((timer) => timer.delay === 15000), false, 'Basalt preparation can exceed the ordinary API timeout');
  assert.ok(element(view(), (node) => node.type === 'button' && strings(node) === '正在准备 Engram…').props.disabled);
  const configure = api.calls.find((call) => call.path === '/configure');
  assert.equal(configure.body.patch.engineRuntimeId, 'basalt-a');
  assert.equal(configure.body.patch.modelPath, artifactPath);
  assert.equal(configure.body.patch.engramPath, engram);
  finishStart();
  assert.equal(await launch, true);
  assert.equal(strings(element(view(), (node) => node.props['aria-label'] === '实际启动命令')), actual);
  controller.dispose();
});

test('the deployment overview precedes the pinned model cards and library', async () => {
  const data = catalogFixture();
  data.settings.pinnedModelIds = ['qwen'];
  const { controller, api, exports, React, render } = setup(data);
  await controller.refresh(); controller.selectCatalogCategory('llamacpp');
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const pinned = () => element(view(), (node) => node.props.id === 'localinfer-pinned-grid');
  assert.match(strings(pinned()), /Qwen3 30B.*Ninfer/);
  const tree = view(), sequence = flatten(tree);
  const overview = element(tree, (node) => node.props.className === 'localinfer-model-workspace');
  const pinSection = element(tree, (node) => node.props.className === 'localinfer-pinned-models');
  const library = element(tree, (node) => node.props.className === 'ninfer-model-section');
  assert.ok(sequence.indexOf(overview) < sequence.indexOf(pinSection));
  assert.ok(sequence.indexOf(pinSection) < sequence.indexOf(library));
  assert.equal(elements(tree, (node) => node.props.id === 'localinfer-pinned-grid').length, 1);
  const button = element(element(tree, (node) => node.props['data-model-id'] === 'gguf-0'), (node) => node.props['aria-label'] === '置顶 GGUF 0');
  await button.props.onClick();
  assert.deepEqual(api.calls.find((call) => call.path === '/settings').body, { pinnedModelIds: ['qwen', 'gguf-0'] });
  await controller.refresh();
  assert.match(strings(pinned()), /GGUF 0.*llama\.cpp/);
  const pinnedCard = element(pinned(), (node) => node.props['data-model-id'] === 'gguf-0');
  const actions = element(pinnedCard, (node) => node.props.className === 'localinfer-card-actions');
  const buttons = elements(actions, (node) => node.type === 'button');
  assert.equal(buttons.length, 3);
  const [manage, pin, run] = buttons;
  assert.equal(manage.props.title, '管理');
  assert.equal(manage.props['aria-haspopup'], 'dialog');
  assert.equal(pin.props['aria-label'], '取消置顶 GGUF 0');
  assert.equal(pin.props['aria-pressed'], true);
  assert.equal(run.props['data-model-quick-action'], 'start');
  for (const iconButton of [manage, pin]) {
    assert.equal(strings(iconButton), '');
    assert.equal(element(iconButton, (node) => node.type === 'svg').props['aria-hidden'], true);
  }
  element(view(), (node) => node.props.id === 'ninfer-tab-settings').props.onClick();
  const engine = () => element(view(), (node) => node.props['data-settings-backend'] === 'llamacpp');
  await element(engine(), (node) => node.props.role === 'switch').props.onChange({ target: { checked: false } });
  assert.match(strings(engine()), /已隐藏/);
  assert.deepEqual(api.data.settings.pinnedModelIds, ['qwen', 'gguf-0']);
  element(view(), (node) => node.props.id === 'ninfer-tab-parameters').props.onClick();
  assert.equal(elements(view(), (node) => node.props['data-model-category'] === 'llamacpp').length, 0);
  assert.doesNotMatch(strings(pinned()), /GGUF 0/);
  assert.notEqual(controller.getSnapshot().selectedId, 'gguf-0');
  assert.equal(elements(view(), (node) => node.props.className === 'ninfer-runtime-item').length, 0);
  controller.dispose();
});

test('cache directory discovery can append a draft root without saving or scanning', async () => {
  const { controller, api, exports, React, render } = setup();
  api.data.canDiscoverModelRoots = true;
  const cachedPath = 'C:\\Users\\Fixture User\\AppData\\Local\\nomic.ai\\GPT4All';
  api.handlers.set('/library/roots', () => reply({ candidates: [
    { source: 'huggingface', path: '/cache/huggingface/hub' }, { source: 'gpt4all', path: cachedPath },
  ] }));
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  element(view(), node => node.props.id === 'ninfer-tab-settings').props.onClick();
  const group = () => element(view(), node => node.props.id === 'localinfer-directory-settings');
  await element(group(), node => node.props['data-directory-action'] === 'discover').props.onClick();
  assert.match(strings(group()), /Hugging Face/);
  assert.match(strings(group()), /GPT4All/);
  const add = () => element(group(), node => node.props['data-model-root-path'] === cachedPath);
  add().props.onClick();
  assert.equal(element(group(), node => node.props.id === 'ninfer-model-roots').props.value, `/models\n${cachedPath}`);
  assert.equal(add().props.disabled, true);
  assert.deepEqual(api.data.settings.modelRoots, ['/models']);
  assert.equal(api.calls.filter(call => call.path === '/library/roots').length, 1);
  assert.ok(!api.calls.some(call => call.method === 'POST'));
  controller.dispose();
});

test('the directory group can preview, persist, and register an explicit list of search paths', async () => {
  const { controller, api, exports, React, render } = setup();
  const roots = ['/one', '/two'];
  const detection = { id: 'new', kind: 'main', name: 'Detected GGUF', path: '/one/new.gguf', registrationStatus: 'registerable', recommendedBackend: 'llamacpp' };
  api.handlers.set('/scan', (body) => reply({ register: body.register, found: [detection], library: { entries: [detection], roots: roots.map((path) => ({ path, status: 'scanned', files: 1 })) }, counts: { detected: 2, registerable: 1, registered: body.register ? 1 : 0 } }));
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  element(view(), (node) => node.props.id === 'ninfer-tab-settings').props.onClick();
  const group = () => element(view(), (node) => node.props.id === 'localinfer-directory-settings');
  element(group(), (node) => node.props.id === 'ninfer-model-roots').props.onChange({ target: { value: ' /one \n /two \n/one' } });
  const trigger = (mode) => element(group(), (node) => node.props['data-directory-action'] === mode).props.onClick();
  await trigger('preview');
  assert.match(strings(group()), /扫描预览.*检测到 2.*可登记 1.*已登记 0/);
  assert.match(strings(element(group(), (node) => node.props.id === 'localinfer-scan-detections')), /Detected GGUF.*llama\.cpp · 可登记.*\/one\/new\.gguf/);
  assert.equal(controller.getSnapshot().data.library, undefined);
  assert.deepEqual(api.data.settings.modelRoots, ['/models']);
  await trigger('save');
  assert.deepEqual(api.data.settings.modelRoots, roots);
  await trigger('scan');
  assert.match(strings(group()), /登记扫描结果.*已登记 1/);
  assert.deepEqual(api.calls.filter((call) => call.method === 'POST').map(({ path, body }) => [path, body]), [
    ['/scan', { roots, register: false }], ['/settings', { modelRoots: roots }], ['/scan', { roots, register: true }],
  ]);
  controller.dispose();
});

test('engine removal requires selecting a registered package, reviewing associated files, and confirming the server token', async () => {
  const { controller, api, exports, React, render } = setup(catalogFixture());
  const modelPath = '/models/local-qwen.gguf', runtimePath = '/runtime-a';
  api.handlers.set('/engine-management', (body) => {
    const confirm = body.action === 'inspect' && body.runtimeIds?.length;
    const inventory = {
      backendId: 'llamacpp', runtimes: [{ id: 'run-a', name: 'Runtime A', path: runtimePath, eligible: true, boundModelIds: ['gguf-0'], assets: [{ id: 'pkg', path: runtimePath, selected: Boolean(confirm), bytes: 2048 }] }],
      models: [{ id: 'gguf-0', name: 'GGUF 0', affected: Boolean(confirm), profileAction: 'archive-if-missing', assets: [{ id: 'weight', path: modelPath, selected: body.includeModels, bytes: 4096 }] }], blockers: [],
    };
    if (body.action === 'remove') return reply({ ...inventory, runtimes: [], receipt: { status: 'removed', items: [{ id: 'weight', path: modelPath, status: 'deleted' }], profiles: [{ id: 'gguf-0', action: 'archived' }], hiddenBackend: true } });
    return reply({ ...inventory, ...(confirm ? { confirmation: { token: 'engine-token', runtimeIds: ['run-a'], includeModels: body.includeModels, expiresAt: '2099-01-01T00:00:00Z' } } : {}) });
  });
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  element(view(), (node) => node.props.id === 'ninfer-tab-settings').props.onClick();
  await element(view(), (node) => node.props['aria-label'] === '移除 llama.cpp 运行时').props.onClick();
  const panel = () => element(view(), (node) => node.props.id === 'localinfer-engine-removal');
  assert.equal(element(panel(), (node) => node.props.name === 'localinfer-engine-models').props.checked, true);
  assert.equal(await controller.removeEngine(), false);
  element(panel(), (node) => node.type === 'input' && node.props.type === 'checkbox').props.onChange({ target: { checked: true } });
  elements(panel(), (node) => node.props.name === 'localinfer-engine-models')[1].props.onChange();
  await element(panel(), (node) => node.props['data-engine-removal'] === 'review').props.onClick();
  assert.match(strings(panel()), /将移除运行时和下列可删除权重.*runtime-a.*local-qwen\.gguf 将删除/);
  await element(panel(), (node) => node.props['data-engine-removal'] === 'remove').props.onClick();
  assert.match(strings(panel()), /移除完成.*local-qwen\.gguf.*已归档/);
  assert.deepEqual(api.calls.filter((call) => call.path === '/engine-management').map((call) => call.body), [
    { action: 'inspect', backendId: 'llamacpp' }, { action: 'inspect', backendId: 'llamacpp', runtimeIds: ['run-a'], includeModels: true },
    { action: 'remove', backendId: 'llamacpp', runtimeIds: ['run-a'], includeModels: true, confirmation: 'engine-token' },
  ]);
  controller.dispose();
});

test('engine setup checks the chosen source and discards mismatched plans before submitting auto-registration', async () => {
  const { controller, api, exports, React, render } = setup();
  const options = [{ id: 'release', label: 'Fixture release', method: 'install', source: 'mirror', available: true }];
  const jobs = [];
  api.handlers.set('/engine-setup', (body) => {
    if (!body) return reply({ catalog: { backends: [{ id: 'llamacpp', name: 'llama.cpp', options }], mirrors: [{ id: 'fixture-mirror', name: '测试镜像' }] }, jobs });
    if (body.action === 'plan') return reply({ plan: { id: 'setup-fixture', canStart: true, steps: [{ id: 'verify', label: '校验文件' }] } });
    if (body.action === 'start') { const job = { id: 'setup-fixture', backendId: 'llamacpp', method: 'install', status: 'succeeded', registration: { status: 'ready', runtimeId: 'registered' } }; jobs.push(job); return reply({ job }); }
    throw new Error('unexpected engine setup operation');
  });
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const field = (id) => element(view(), (node) => node.props.id === id);
  field('ninfer-tab-settings').props.onClick(); await flush();
  field('localinfer-setup-source').props.onChange({ target: { value: 'mirror' } });
  await field('localinfer-setup-plan').props.onClick();
  assert.equal(field('localinfer-setup-start').props.disabled, false);
  field('localinfer-setup-method').props.onChange({ target: { value: 'compile' } });
  assert.equal(field('localinfer-setup-start').props.disabled, true);
  field('localinfer-setup-method').props.onChange({ target: { value: 'install' } });
  await field('localinfer-setup-start').props.onClick();
  assert.match(strings(view()), /运行时已登记.*registered/);
  assert.deepEqual(api.calls.filter((call) => call.path === '/engine-setup' && call.body).map((call) => call.body), [
    { action: 'plan', plan: { backendId: 'llamacpp', method: 'install', source: 'mirror', candidateId: 'release', mirrorId: 'fixture-mirror' } },
    { action: 'start', planId: 'setup-fixture', register: true },
  ]);
  controller.dispose();
});

test('GitHub recommendations are checked against the selected model and applied to its launch preset', async () => {
  const { controller, api, exports, React, render } = setup();
  const sources = [], revision = 'b'.repeat(40);
  api.handlers.set('/recommendations', (body) => {
    if (!body) return reply({ sources });
    if (body.action === 'upsert') { const source = { id: 'fixture-source', ...body.source }; sources.push(source); return reply({ source, sources }); }
    if (body.action === 'check') return reply({ source: sources[0], revision, profiles: [{ id: 'low-memory', name: '低内存配置', backendId: 'ninfer', compatible: body.modelId === 'qwen', differences: [{ key: 'threads', before: 8, after: 4 }] }] });
    if (body.action === 'apply') {
      api.data.models[0].launchPresets = [{ name: '低内存配置' }];
      return reply({ ok: true, presetName: '低内存配置' });
    }
    throw new Error('unexpected recommendation operation');
  });
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const field = (id) => element(view(), (node) => node.props.id === id);
  field('ninfer-tab-settings').props.onClick(); await flush();
  element(field('localinfer-recommendations'), (node) => node.type === 'button' && strings(node) === '添加来源').props.onClick();
  field('ninfer-path-recommendationName').props.onChange({ target: { value: 'Fixture recommended settings' } });
  field('ninfer-path-recommendationUrl').props.onChange({ target: { value: 'https://github.com/example/localinfer-test' } });
  await element(view(), (node) => node.type === 'form' && node.props['aria-label'] === '编辑 GitHub 配置来源').props.onSubmit({ preventDefault() {} });
  field('localinfer-recommendation-model').props.onChange({ target: { value: 'qwen' } });
  await field('localinfer-recommendation-check').props.onClick();
  assert.match(strings(field('localinfer-recommendations')), /低内存配置.*threads 8  →  4/);
  await element(view(), (node) => node.props['data-apply-recommendation'] === 'low-memory').props.onClick();
  assert.match(strings(field('localinfer-recommendations')), /启动预设已保存.*低内存配置/);
  assert.deepEqual(api.calls.find((call) => call.body?.action === 'apply').body, { action: 'apply', id: 'fixture-source', modelId: 'qwen', entryId: 'low-memory', revision });
  assert.equal(api.calls.some((call) => ['/start', '/configure'].includes(call.path)), false);
  controller.dispose();
});

test('pinned quick controls use the pinned model draft and match deployment readiness', async () => {
  const data = fixture();
  data.settings.pinnedModelIds = ['draft/2'];
  const { controller, api, exports, React, render } = setup(data);
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const quick = () => element(element(view(), (node) => node.props.id === 'localinfer-pinned-grid'), (node) => node.props['data-model-quick-action']);
  assert.equal(quick().props.disabled, true);
  controller.edit('draft/2', { artifactPath: '/models/usable.ninfer' });
  assert.equal(quick().props.disabled, false);
  assert.equal(quick().props['aria-label'], '保存并加载 草稿模型');
  await quick().props.onClick();
  assert.equal(controller.getSnapshot().selectedId, 'qwen');
  assert.equal(api.calls.find((call) => call.path === '/configure').body.id, 'draft/2');
  assert.equal(api.calls.find((call) => call.path === '/start').body.id, 'draft/2');
  assert.equal(quick().props['data-model-quick-action'], 'stop');
  await quick().props.onClick();
  assert.equal(api.calls.find((call) => call.path === '/stop').body.id, 'draft/2');
  assert.equal(controller.getSnapshot().selectedId, 'qwen');
  controller.dispose();
});

test('directory detections open a format-aware import for the verified native TensorFold runtime', async () => {
  const data = localinferFixture();
  data.backends.push({ id: 'tensorfold', name: 'TensorFold', launchKind: 'native', formats: ['mlx', 'exl3'], localOnly: true });
  const good = { id: 'tf-good', backendId: 'tensorfold', name: 'TensorFold 1.3.1', path: '/engine/tensorfold', status: 'ready' };
  const bad = { ...good, id: 'tf-bad', status: 'unavailable', reason: '缺少 CUDA 库' };
  data.runtimes.push(good, bad);
  const entry = { id: 'tf-model', kind: 'main', name: 'Example EXL3', path: '/weights/example', available: true, recommendedBackend: 'tensorfold', recommendedRuntimeId: good.id, registrationStatus: 'registerable' };
  const { controller, api, exports, React, render } = setup(data);
  api.handlers.set('/scan', () => reply({ found: [entry], register: false }));
  api.handlers.set('/bindings', (body) => {
    assert.deepEqual(body, { action: 'inspect', path: entry.path });
    return reply({ path: entry.path, format: 'exl3', suggestedBackend: 'tensorfold', recommendedRuntimeId: good.id, backends: [
      { id: 'ninfer', name: 'Ninfer', compatible: false, reason: '此后端不接受 exl3', runtimes: [] },
      { id: 'tensorfold', name: 'TensorFold', launchKind: 'native', compatible: true, runtimes: [good, bad] },
    ] });
  });
  api.handlers.set('/models', ({ action, model }) => { assert.equal(action, 'create'); return reply({ model }); });
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const field = (id) => element(view(), (node) => node.props.id === id);
  field('ninfer-tab-settings').props.onClick();
  await element(view(), (node) => node.props['data-directory-action'] === 'preview').props.onClick();
  element(view(), (node) => node.props['data-bind-model-entry'] === entry.id).props.onClick();
  assert.equal(field('ninfer-path-importModelPath').props.value, entry.path);
  assert.equal(field('localinfer-import-backend').props.value, 'tensorfold');
  assert.equal(field('localinfer-import-runtime').props.value, good.id);
  await field('localinfer-binding-import-inspect').props.onClick();
  assert.equal(element(view(), (node) => node.props['data-binding-format']).props['data-binding-format'], 'exl3');
  assert.equal(element(field('localinfer-import-backend'), (node) => node.type === 'option' && node.props.value === 'ninfer').props.disabled, true);
  assert.equal(element(field('localinfer-import-runtime'), (node) => node.type === 'option' && node.props.value === bad.id).props.disabled, true);
  assert.match(strings(field('localinfer-import-runtime')), /缺少 CUDA 库/);
  assert.match(strings(field('localinfer-import-backend')), /mlx \/ exl3/);
  await element(view(), (node) => node.type === 'form' && node.props['aria-label'] === '导入本地推理模型').props.onSubmit({ preventDefault() {} });
  const model = api.calls.find((call) => call.path === '/models').body.model;
  assert.equal(model.engineType, 'tensorfold');
  assert.equal(model.modelPath, entry.path);
  assert.equal(model.engineRuntimeId, good.id);
  controller.dispose();
});

test('historical argv preview applies sanitized binding fields to the selected draft until explicitly saved', async () => {
  const { controller, api, exports, React, render } = setup(localinferFixture());
  const script = '["/engine/llama-server","-m","/models/rebound.gguf"]';
  api.handlers.set('/bindings', (body) => {
    assert.deepEqual(body, { action: 'history', id: 'qwen', path: '/models/qwen/ninfer', script });
    return reply({ backendId: 'llamacpp', engineRuntimeId: 'llama', enginePath: '', modelPath: '/models/rebound.gguf', options: { 'ctx-size': 4096 }, warnings: ['已省略历史环境'], source: 'command', canApply: true, apiKey: 'ignored', nodeId: 'ignored' });
  });
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const field = (id) => element(view(), (node) => node.props.id === id);
  field('localinfer-binding-model-history-input').props.onChange({ target: { value: script } });
  await field('localinfer-binding-model-history-preview').props.onClick();
  assert.match(strings(field('localinfer-binding-model')), /已省略历史环境/);
  assert.equal(controller.getSnapshot().drafts.qwen.value.engineType, 'ninfer');
  field('localinfer-binding-model-history-apply').props.onClick();
  const draft = controller.getSnapshot().drafts.qwen.value;
  assert.equal(draft.engineType, 'llamacpp');
  assert.equal(draft.engineRuntimeId, 'llama');
  assert.equal(draft.artifactPath, '/models/rebound.gguf');
  assert.equal(draft.port, '8080');
  assert.equal(draft.nodeId, 'local');
  assert.equal(api.calls.some((call) => ['/configure', '/start'].includes(call.path)), false);
  assert.equal(await controller.save('qwen'), true);
  const patch = api.calls.find((call) => call.path === '/configure').body.patch;
  assert.equal(patch.options['ctx-size'], 4096);
  assert.equal(Object.hasOwn(patch, 'apiKey'), false);
  controller.dispose();
});

test('SSH inventory previews exact remote roots and registers a compatible model into gateway lifecycle controls', async () => {
  const data = localinferFixture();
  const nodeId = 'spark-2', profileId = 'spark-2-qwen4';
  data.nodes = [{ id: nodeId, name: 'Spark 02', kind: 'ssh', host: 'fd42::20', enabled: true, capabilities: { remoteInventory: true }, health: { status: 'healthy' } }];
  const model = { id: 'model-1', name: '远端 Qwen4', format: 'gguf', path: '/srv/models/qwen4.gguf', compatibleBackends: ['llamacpp'], available: true, requiresEngram: true, contextWindow: 65536, components: ['engram'], bytes: 18 * 1024 ** 3 };
  const runtime = { id: 'runtime-1', name: 'Remote llama runtime', path: '/opt/llama/llama-server', backendId: 'llamacpp', available: true };
  const { controller, api, exports, React, render } = setup(data);
  api.handlers.set('/nodes', (body) => {
    if (body.action === 'scan-remote') return reply({ ok: true, nodeId, scanId: 'scan-1', models: [model, { ...model, id: 'bad-model', available: false, reason: '缺少分片' }], runtimes: [runtime, { ...runtime, id: 'wrong-type', name: 'Ninfer', backendId: 'ninfer' }, { ...runtime, id: 'bad-runtime', available: false, reason: '缺少动态库' }], issues: [{ path: '/srv/missing', code: 'ENOENT', message: '目录不存在' }], truncated: true });
    if (body.action === 'register-remote') {
      const existing = api.data.models.find(row => row.id === profileId);
      if (existing) {
        existing.contextWindow = body.contextWindow;
        existing.options['ctx-size'] = body.contextWindow;
        return reply({ ok: true, id: profileId, nodeId, created: false, updated: true });
      }
      api.data.models.push({ id: profileId, name: model.name, nodeId, engineType: 'llamacpp', remoteManaged: true, route: { mode: 'ssh-tunnel' }, available: true, status: 'stopped', artifactPath: model.path, enginePath: runtime.path, resolvedRuntime: { ...runtime, source: 'remote', status: 'ready' }, engramPath: body.engramPath, draftPath: body.draftPath, contextWindow: body.contextWindow, options: { 'ctx-size': body.contextWindow }, port: 8088 });
      return reply({ ok: true, id: profileId, nodeId, created: true });
    }
    throw new Error('unexpected node call');
  });
  api.handlers.set('/start', (body) => {
    const profile = api.data.models.find((row) => row.id === body.id);
    if (profile.port === 8088) {
      profile.status = 'error';
      return reply({ error: { code: 'REMOTE_PORT_UNAVAILABLE', message: '远端 [::1]:8088 已占用或不可用。请在「远端模型与服务」设置可用端口后重试。' } }, 502);
    }
    profile.status = 'running';
    return reply({ ok: true });
  });
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const inventory = () => element(view(), (node) => node.props['data-remote-inventory'] === nodeId);
  const roots = (type) => element(inventory(), (node) => node.props['data-remote-roots'] === type);
  const asset = (kind) => element(inventory(), (node) => node.props['data-remote-asset'] === kind);
  const action = (kind) => element(inventory(), (node) => node.props['data-remote-inventory-action'] === kind);
  assert.equal(action('scan').props.disabled, true);
  roots('model').props.onChange({ target: { value: 'relative/model' } });
  roots('runtime').props.onChange({ target: { value: '/opt/llama\n/opt/engines' } });
  assert.equal(action('scan').props.disabled, true);
  assert.equal(await controller.scanRemoteNode(nodeId, 'relative/model', '/opt/llama'), false);
  const tooManyRoots = Array.from({ length: 17 }, (_, index) => '/opt/runtime-' + index).join('\n');
  assert.equal(await controller.scanRemoteNode(nodeId, '/srv/models', tooManyRoots), false);
  assert.equal(api.calls.some((call) => call.path === '/nodes'), false);
  roots('model').props.onChange({ target: { value: ' /srv/models\n/srv/with spaces\n/srv/models ' } });
  await action('scan').props.onClick();
  assert.deepEqual(api.calls.find((call) => call.path === '/nodes').body, { action: 'scan-remote', id: nodeId, modelRoots: ['/srv/models', '/srv/with spaces'], runtimeRoots: ['/opt/llama', '/opt/engines'] });
  assert.match(strings(inventory()), /扫描结果已截断/);
  assert.match(strings(inventory()), /目录不存在/);
  const option = (kind, value) => element(asset(kind), (node) => node.type === 'option' && node.props.value === value);
  assert.equal(option('model', 'bad-model').props.disabled, true);
  assert.match(strings(option('model', 'bad-model')), /缺少分片/);
  asset('model').props.onChange({ target: { value: model.id } });
  assert.equal(option('runtime', 'wrong-type').props.disabled, true);
  assert.match(strings(option('runtime', 'wrong-type')), /与所选模型不兼容/);
  assert.match(strings(option('runtime', 'bad-runtime')), /缺少动态库/);
  assert.equal(await controller.registerRemoteModel(nodeId, 'scan-1', model.id, 'wrong-type', { engramPath: '', draftPath: '', contextWindow: '' }), false);
  asset('runtime').props.onChange({ target: { value: runtime.id } });
  assert.equal(action('register').props.disabled, true);
  asset('engram').props.onChange({ target: { value: '/srv/models/engram.gguf' } });
  asset('draft').props.onChange({ target: { value: '/srv/models/draft.gguf' } });
  asset('context').props.onChange({ target: { value: '32768' } });
  assert.equal(action('register').props.disabled, false);
  await action('register').props.onClick();
  assert.deepEqual(api.calls.filter((call) => call.path === '/nodes').map((call) => call.body).at(-1), { action: 'register-remote', id: nodeId, scanId: 'scan-1', modelId: model.id, runtimeId: runtime.id, engramPath: '/srv/models/engram.gguf', draftPath: '/srv/models/draft.gguf', contextWindow: 32768 });
  assert.equal(controller.getSnapshot().selectedId, profileId);
  assert.equal(controller.getSnapshot().selectedBackend, 'llamacpp');
  const card = element(view(), (node) => node.props['data-model-id'] === profileId);
  const remoteIcon = element(card, (node) => node.props.role === 'img' && node.props.className === 'localinfer-remote-icon');
  assert.equal(remoteIcon.props.title, '远端 · Spark 02 · fd42::20');
  assert.equal(elements(card, (node) => node.props['aria-haspopup'] === 'dialog').length, 1);
  const filter = element(view(), (node) => node.props['aria-label'] === '按部署节点筛选模型');
  assert.match(strings(filter), /Spark 02 · fd42::20/);
  filter.props.onChange({ target: { value: nodeId } });
  assert.deepEqual(elements(view(), (node) => node.props['data-model-id']).map((node) => node.props['data-model-id']), [profileId]);
  await element(card, (node) => node.props['aria-label'] === '置顶 ' + model.name).props.onClick();
  const pinned = element(view(), (node) => node.props.id === 'localinfer-pinned-grid');
  assert.equal(element(pinned, (node) => node.props['data-model-id'] === profileId).props['data-model-backend'], 'llamacpp');
  assert.equal(element(pinned, (node) => node.props.className === 'localinfer-remote-icon').props.title, remoteIcon.props.title);
  assert.equal(element(pinned, (node) => node.props['data-model-quick-action'] === 'start').props.disabled, false);
  assert.equal(elements(view(), (node) => ['ninfer-path-artifactPath', 'ninfer-model-runtime', 'ninfer-path-modelEnginePath', 'localinfer-binding-model'].includes(node.props.id)).length, 0);
  assert.match(strings(element(view(), (node) => node.props.className?.includes('localinfer-remote-profile'))), /远端模型路径.*\/srv\/models\/qwen4\.gguf.*Remote llama runtime/);
  const button = (name) => element(view(), (node) => node.type === 'button' && strings(node) === name);
  element(view(), (node) => node.props.id === 'ninfer-path-remoteProfileName').props.onChange({ target: { value: '远端 Qwen4 新名称' } });
  await button('保存配置').props.onClick();
  assert.deepEqual(api.calls.find((call) => call.path === '/configure').body, { id: profileId, patch: { name: '远端 Qwen4 新名称', options: { 'ctx-size': 32768 } } });
  await button('启动远端模型').props.onClick();
  assert.deepEqual(api.calls.find((call) => call.path === '/start').body, { id: profileId });
  assert.match(controller.getSnapshot().error, /\[::1\]:8088.*远端模型与服务/);
  const port = () => element(view(), (node) => node.props.id === 'ninfer-path-remoteProfilePort');
  const configures = () => api.calls.filter((call) => call.path === '/configure');
  assert.equal(port().props.value, '8088');
  port().props.onChange({ target: { value: '65536' } });
  await button('保存配置').props.onClick();
  assert.equal(configures().length, 1);
  assert.match(controller.getSnapshot().error, /端口须为/);
  port().props.onChange({ target: { value: '19088' } });
  await button('保存并启动远端模型').props.onClick();
  assert.deepEqual(configures().at(-1).body, { id: profileId, patch: { name: '远端 Qwen4 新名称', port: 19088, options: { 'ctx-size': 32768 } } });
  assert.equal(controller.getSnapshot().data.models.find(row => row.id === profileId).status, 'running');
  assert.equal(port().props.value, '19088');
  asset('context').props.onChange({ target: { value: '16384' } });
  await action('register').props.onClick();
  assert.equal(controller.getSnapshot().data.models.find(row => row.id === profileId).options['ctx-size'], 16384);
  assert.match(strings(inventory()), /已更新上下文窗口.*下次加载生效/);
  element(view(), (node) => node.props.id === 'ninfer-tab-test').props.onClick();
  await button('发送测试').props.onClick();
  assert.deepEqual(api.calls.find((call) => call.path === '/test').body, { id: profileId, prompt: '请用一句话介绍你自己。', maxTokens: 128 });
  assert.match(strings(view()), /你好，来自本地模型/);
  const failed = api.data.models.find(row => row.id === profileId);
  Object.assign(failed, { status: 'error', lastError: 'SSH 节点拒绝 TCP 转发', remotePID: 9876, inflight: 1 });
  await controller.refresh(true);
  assert.equal(button('重新启动远端模型').props.disabled, true);
  assert.equal(button('停止远端模型').props.disabled, true);
  failed.inflight = 0;
  await controller.refresh(true);
  assert.equal(button('重新启动远端模型').props.disabled, false);
  assert.equal(button('停止远端模型').props.disabled, false);
  api.handlers.set('/stop', ({ id }) => {
    assert.equal(id, profileId);
    Object.assign(failed, { status: 'stopped', remotePID: null, lastError: null });
    return reply({ ok: true });
  });
  await button('停止远端模型').props.onClick();
  assert.deepEqual(api.calls.find((call) => call.path === '/stop').body, { id: profileId });
  const argv = `/opt/llama/llama-server --model /srv/models/qwen4.gguf --alias ${profileId} --host ::1 --port 19088 --api-key '<managed>' --offline --ctx-size 16384`;
  const edited = argv.replace('16384', '8192');
  api.handlers.set('/launch', (body) => {
    assert.equal(body.id, profileId);
    assert.equal(body.patch.port, 19088);
    assert.equal(body.patch.enginePath, undefined);
    return body.action === 'parse' ? reply({ script: edited, patch: { ...body.patch, options: { 'ctx-size': 8192 } } }) : reply({ script: argv });
  });
  const launch = () => element(view(), (node) => node.props.className === 'localinfer-launch');
  await launch().props.onToggle({ currentTarget: { open: true } });
  const editor = () => element(view(), (node) => node.props.id === 'localinfer-launch-argv');
  assert.equal(editor().props.value, argv);
  editor().props.onChange({ target: { value: edited } });
  assert.equal(await controller.parseLaunch(profileId), true);
  assert.equal(editor().props.value, edited);
  const pinnedGrid = element(view(), (node) => node.props.id === 'localinfer-pinned-grid');
  await element(pinnedGrid, (node) => node.props['data-model-quick-action'] === 'start').props.onClick();
  const start = api.calls.filter((call) => call.path === '/start').at(-1).body;
  assert.equal(start.script, edited);
  assert.deepEqual(start.patch, { name: '远端 Qwen4 新名称', port: 19088, options: { 'ctx-size': 8192 } });
  controller.dispose();
});

test('SSH directory drafts survive remounts and stay scoped to the current connection', async () => {
  const data = localinferFixture();
  const id = 'spark-2';
  const remoteScanRoots = { modelRoots: ['/saved/model library'], runtimeRoots: ['/saved/engines'] };
  data.nodes = [{ id, kind: 'ssh', host: 'fixture-peer', enabled: true, capabilities: { remoteInventory: true }, remoteScanRoots }];
  const { controller, api, exports, React, render } = setup(data);
  const models = [{ id: 'remote-model', available: true, compatibleBackends: ['llamacpp'] }];
  const runtimes = [{ id: 'remote-engine', available: true, backendId: 'llamacpp' }];
  api.handlers.set('/nodes', (body) => {
    if (body.action === 'save-remote-roots') {
      assert.deepEqual(body.roots, { modelRoots: ['/draft/models'], runtimeRoots: ['/saved/engines'] });
      api.data.nodes[0].remoteScanRoots = body.roots;
      return reply({ ok: true, nodeId: id, remoteScanRoots: body.roots });
    }
    assert.deepEqual(body, { action: 'scan-remote', id, modelRoots: ['/draft/models'], runtimeRoots: ['/saved/engines'] });
    return reply({ nodeId: id, scanId: 'first-scan', models, runtimes, issues: [] });
  });
  await controller.refresh();
  let mount = 0;
  const view = () => render(React.createElement(exports.Studio, { controller, key: mount }));
  const roots = (kind) => element(view(), (node) => node.props['data-remote-roots'] === kind);
  const scan = () => element(view(), (node) => node.props['data-remote-inventory-action'] === 'scan');
  const nodeCalls = () => api.calls.filter((call) => call.path === '/nodes');
  assert.equal(roots('model').props.value, remoteScanRoots.modelRoots[0]);
  assert.equal(roots('runtime').props.value, remoteScanRoots.runtimeRoots[0]);
  assert.deepEqual(nodeCalls(), []);
  roots('model').props.onChange({ target: { value: '/draft/models' } });
  mount++;
  assert.equal(roots('model').props.value, '/draft/models');
  assert.equal(roots('runtime').props.value, remoteScanRoots.runtimeRoots[0]);
  await scan().props.onClick();
  assert.equal(nodeCalls().length, 1);
  assert.match(strings(view()), /1 个模型 · 1 个运行时/);

  const registerOriginal = () => controller.registerRemoteModel(id, 'first-scan', 'remote-model', 'remote-engine', {
    engramPath: '', draftPath: '', contextWindow: '',
  });
  roots('model').props.onChange({ target: { value: '/another/model-root' } });
  assert.equal(await registerOriginal(), false);
  assert.equal(nodeCalls().length, 1);
  roots('model').props.onChange({ target: { value: '/draft/models' } });
  const save = element(view(), (node) => node.props['data-remote-inventory-action'] === 'save-roots');
  assert.equal(save.props.disabled, false);
  assert.equal(await save.props.onClick(), true);
  assert.match(strings(view()), /已保存此节点的目录/);
  Object.assign(api.data.nodes[0], { host: 'replacement-peer', remoteScanRoots: undefined });
  await controller.refresh();
  assert.equal(roots('model').props.value, '');
  assert.equal(roots('runtime').props.value, '');
  assert.equal(scan().props.disabled, true);
  assert.equal(await registerOriginal(), false);
  assert.equal(nodeCalls().length, 2);
  controller.dispose();
});

test('older SSH agents show the upgrade hint and endpoint-only nodes have no remote inventory form', async () => {
  const data = fixture();
  data.nodes = [
    { id: 'old-ssh', kind: 'ssh', name: 'Old agent', capabilities: { remoteInventory: false } },
    { id: 'endpoint', kind: 'endpoint', name: 'External service' },
  ];
  const { controller, api, exports, React, render } = setup(data);
  await controller.refresh();
  const tree = render(React.createElement(exports.Studio, { controller }));
  const inventories = elements(tree, (node) => node.props['data-remote-inventory']);
  assert.deepEqual(inventories.map((node) => node.props['data-remote-inventory']), ['old-ssh']);
  assert.match(strings(inventories[0]), /更新远端代理并重新探测/);
  assert.equal(elements(inventories[0], (node) => node.props['data-remote-roots']).length, 0);
  assert.equal(await controller.scanRemoteNode('old-ssh', '/models', '/opt'), false);
  assert.equal(api.calls.some((call) => call.path === '/nodes'), false);
  controller.dispose();
});

test('an empty installation directs users to model import and optional scan settings', async () => {
  const data = fixture();
  Object.assign(data, { models: [], runtimes: [], activeModelId: null, engine: { path: '', exists: false }, nodes: [{ id: 'local', name: '本机', kind: 'local' }] });
  Object.assign(data.settings, { modelRoots: [], enginePath: '', llamaEnginePath: '', rpcEnginePath: '', pythonPath: '', conversionScript: '' });
  const { controller, api, exports, React, render } = setup(data);
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const empty = () => element(view(), (node) => node.props['data-localinfer-empty'] === 'workspace');
  const button = (tree, label) => element(tree, (node) => node.type === 'button' && strings(node) === label);
  assert.match(strings(empty()), /添加第一个模型/);
  button(empty(), '导入模型').props.onClick();
  const form = element(view(), (node) => node.type === 'form' && node.props['aria-label'] === '导入本地推理模型');
  element(form, (node) => node.props['aria-label'] === '关闭模型导入').props.onClick();
  button(empty(), '设置与扫描').props.onClick();
  assert.equal(element(view(), (node) => node.props.id === 'ninfer-pane-settings').props.role, 'tabpanel');
  const action = (kind) => element(view(), (node) => node.props['data-directory-action'] === kind);
  const roots = (value) => element(view(), (node) => node.props.id === 'ninfer-model-roots').props.onChange({ target: { value } });
  assert.equal(action('preview').props.disabled, true);
  controller.editSettings({ idleUnloadSeconds: '300' });
  await button(view(), '保存设置').props.onClick();
  const general = api.calls.find((call) => call.path === '/settings').body;
  assert.deepEqual([general.enginePath, general.llamaEnginePath, general.rpcEnginePath, general.modelRoots], ['', '', '', []]);
  roots('/fixture/models');
  await action('save').props.onClick();
  roots('');
  assert.equal(action('save').props.disabled, false);
  await action('save').props.onClick();
  assert.deepEqual(api.calls.filter((call) => call.path === '/settings').at(-1).body, { modelRoots: [] });
  assert.equal(action('scan').props.disabled, true);
  assert.equal(api.calls.some((call) => call.path === '/scan'), false);
  controller.dispose();
});

test('link downloads preview before starting, discard closed-panel polls, and only import a chosen output', async (t) => {
  const { controller, api, exports, React, render } = setup();
  t.after(() => controller.dispose());
  const url = 'https://huggingface.co/fixture/model';
  const model = { provider: 'huggingface', repo: 'fixture/model', revision: 'a'.repeat(40), network: 'ipv6', sourceUrl: url, filesTotal: 2, bytesTotal: 12500000 };
  const plan = { ...model, id: 'plan', files: [{ path: 'a.gguf', size: 5000000 }, { path: 'b.gguf', size: 7500000 }] };
  const job = { ...model, id: 'job', status: 'downloading', filesDone: 0, bytesDone: 3125000 };
  let jobs = [], readJobs = () => reply({ jobs }), refusePause = true;
  api.handlers.set('/model-downloads', (body, options) => {
    if (!body) return readJobs(options);
    if (body.action === 'preview') return reply({ plan });
    if (body.action === 'pause' && refusePause) {
      refusePause = false;
      return reply({ error: { code: 'BUSY', message: '此时无法暂停' } }, 409);
    }
    jobs = [{ ...job, status: body.action === 'pause' ? 'paused' : 'downloading' }];
    return reply({ job: jobs[0] });
  });
  let downloadEffect, unwatch;
  React.useEffect = (effect, deps) => { if (deps?.length === 1 && deps[0] === controller) downloadEffect = effect; };
  const view = () => {
    downloadEffect = null;
    const tree = render(React.createElement(exports.Studio, { controller }));
    if (downloadEffect && !unwatch) unwatch = downloadEffect();
    if (!downloadEffect && unwatch) { unwatch(); unwatch = null; }
    return tree;
  };
  const button = (tree, label) => element(tree, (node) => node.type === 'button' && strings(node) === label);
  const disclosure = () => button(view(), '链接下载');
  const row = () => element(view(), (node) => node.props['data-model-download-job'] === 'job');
  const polls = () => [...api.timers].filter(([, timer]) => timer.delay < 3000);
  const writes = () => api.calls.filter((call) => call.path === '/model-downloads' && call.body).map((call) => call.body);
  await controller.refresh();
  assert.equal(disclosure().props['aria-expanded'], false);
  api.data.models = [];
  await controller.refresh();
  button(element(view(), (node) => node.props['data-localinfer-empty'] === 'workspace'), '链接下载').props.onClick();
  const panelId = disclosure().props['aria-controls'];
  const panel = () => element(view(), (node) => node.props.id === panelId);
  const field = (name) => element(panel(), (node) => node.props.name === name);
  await flush();
  assert.equal(field('network').props.value, 'dual');
  assert.equal(polls().length, 0);
  field('url').props.onChange({ target: { value: url } });
  field('network').props.onChange({ target: { value: 'ipv6' } });
  await element(panel(), (node) => node.type === 'form').props.onSubmit({ preventDefault() {} });
  assert.deepEqual(writes(), [{ action: 'preview', url, network: 'ipv6' }]);
  assert.match(strings(panel()), /2 个文件.*12,500,000 B/);
  element(panel(), (node) => node.type === 'details').props.onToggle({ currentTarget: { open: true } });
  assert.match(strings(panel()), /a\.gguf.*b\.gguf/);
  await button(panel(), '开始下载').props.onClick();
  await flush();
  assert.deepEqual(writes().at(-1), { action: 'start', planId: 'plan' });
  assert.equal(element(row(), (node) => node.type === 'progress').props.value, 25);
  await button(row(), '暂停下载').props.onClick();
  await flush();
  assert.match(strings(row()), /此时无法暂停/);
  await button(row(), '暂停下载').props.onClick();
  await flush();
  assert.equal(polls().length, 0);
  await button(row(), '继续下载').props.onClick();
  await flush();
  assert.deepEqual(writes().slice(-2), [{ action: 'pause', id: 'job' }, { action: 'resume', id: 'job' }]);
  let finishOldPoll, signal;
  readJobs = (options) => new Promise((resolve) => { finishOldPoll = resolve; signal = options.signal; });
  const [[timerId, timer]] = polls();
  api.timers.delete(timerId);
  timer.callback();
  disclosure().props.onClick();
  assert.equal(disclosure().props['aria-expanded'], false);
  assert.equal(signal.aborted, true);
  jobs = [{ ...job, status: 'completed', filesDone: 2, bytesDone: plan.bytesTotal, importPaths: ['/models/a.gguf', '/models/b.gguf'] }];
  readJobs = () => reply({ jobs });
  disclosure().props.onClick();
  view();
  await flush();
  finishOldPoll(reply({ jobs: [job] }));
  await flush();
  assert.equal(polls().length, 0);
  assert.equal(button(row(), '导入模型').props.disabled, true);
  element(row(), (node) => node.type === 'select').props.onChange({ target: { value: '/models/b.gguf' } });
  button(row(), '导入模型').props.onClick();
  assert.equal(element(view(), (node) => node.props.name === 'importModelPath').props.value, '/models/b.gguf');
  assert.equal(api.calls.some((call) => call.path === '/models'), false);
});

test('an unconfigured optional deployment controller has a neutral opt-in view', async () => {
  const { controller, api, exports, React, render } = setup();
  api.handlers.set('/deployments', () => reply({ configured: false, models: [] }));
  assert.equal(await controller.refreshDeployments(), true);
  const view = () => render(React.createElement(exports.DeploymentsView, { controller, state: controller.getSnapshot() }));
  const empty = element(view(), (node) => node.props['data-localinfer-empty'] === 'deployments');
  assert.match(strings(empty), /双机部署尚未配置.*启用外部部署控制器/);
  assert.equal(elements(view(), (node) => node.props['data-deployment-plan'] || node.props['data-deployment-topology'] || node.props['data-deployment-action']).length, 0);
  assert.equal(elements(view(), (node) => node.props.role === 'alert').length, 0);
  attachDeployments(api);
  await controller.refreshDeployments(true);
  assert.equal(elements(view(), (node) => node.props['data-localinfer-empty'] === 'deployments').length, 0);
  assert.ok(elements(view(), (node) => node.props.className === 'ninfer-deploy-model').length > 0);
  controller.dispose();
});

test('stored endpoint keys use write-only drafts, normalized origins, and explicit configure updates', async () => {
  const data = localinferFixture();
  const id = 'stored-endpoint';
  data.activeModelId = id;
  data.models = [{ id, name: 'Existing endpoint', engineType: 'vllm', connectMode: 'endpoint', baseUrl: 'https://service.example/v1', available: true, status: 'stopped', remoteModelId: 'test', hasApiKey: true, options: {} }];
  const { controller, api, exports, React, render } = setup(data);
  const secret = 'fixture-endpoint-replacement';
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const field = (name) => element(view(), (node) => node.props.id === name);
  const input = (name, value) => field(name).props.onChange({ target: { value } });
  const button = (name) => element(view(), (node) => node.type === 'button' && strings(node) === name);
  const keyField = 'localinfer-model-api-key';
  const baseField = 'ninfer-path-modelBaseUrl';
  assert.equal(field(keyField).props.type, 'password');
  assert.equal(field(keyField).props.value, '');
  input(baseField, 'https://SERVICE.EXAMPLE:443/api/v1');
  assert.equal(button('保存配置').props.disabled, false);
  await button('保存配置').props.onClick();
  const configures = () => api.calls.filter((call) => call.path === '/configure');
  assert.equal(Object.hasOwn(configures()[0].body.patch, 'apiKey'), false);
  input(baseField, 'https://new.example/v1');
  assert.equal(button('保存配置').props.disabled, true);
  assert.equal(button('保存并连接').props.disabled, true);
  assert.match(strings(field(keyField + '-warning')), /请填写新密钥或清除/);
  assert.equal(await controller.save(id), false);
  assert.equal(configures().length, 1);
  input(keyField, '[hidden]');
  assert.equal(button('保存配置').props.disabled, true);
  input(keyField, secret);
  input(baseField, 'https://new.example/another/v1');
  await controller.refresh();
  assert.equal(field(keyField).props.value, secret);
  assert.equal(Object.hasOwn(controller.getSnapshot().drafts[id].value, 'apiKey'), false);
  await controller.estimate(id);
  assert.doesNotMatch(JSON.stringify(api.calls.find((call) => call.path === '/resources').body), /fixture-endpoint-replacement/);
  assert.doesNotMatch(JSON.stringify(controller.getSnapshot().resourceEstimates), /fixture-endpoint-replacement/);
  await button('保存配置').props.onClick();
  assert.equal(configures().at(-1).body.patch.apiKey, secret);
  assert.equal(field(keyField).props.value, '');
  assert.equal(controller.getSnapshot().drafts[id].credential, undefined);
  assert.equal(api.calls.some((call) => call.path === '/start'), false);
  field(keyField + '-clear').props.onChange({ target: { checked: true } });
  await button('保存配置').props.onClick();
  assert.equal(configures().at(-1).body.patch.apiKey, null);
  assert.equal(field(keyField + '-clear').props.checked, false);
  controller.dispose();
});

test('node credentials survive polling, require an edit after SSH scope changes, and clear through the node route', async () => {
  const data = fixture();
  const id = 'stored-node';
  data.nodes = [{ id, name: 'Stored SSH node', kind: 'ssh', baseURL: 'https://node.example/v1', host: '2001:db8::1', port: 22, user: 'operator', identityFile: '/opt/keys/id', hasApiKey: true }];
  const { controller, api, exports, React, render } = setup(data);
  const secret = 'fixture-node-replacement';
  api.handlers.set('/nodes', (body) => body.node.apiKey === secret
    ? reply({ error: { code: 'NODE_KEY_RECONFIRM_REQUIRED', message: 'rejected ' + secret } }, 409)
    : reply({ ok: true }));
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const button = (name) => element(view(), (node) => node.type === 'button' && strings(node) === name);
  const field = (name) => element(view(), (node) => node.props.id === 'ninfer-node-' + name);
  const input = (name, value) => field(name).props.onChange({ target: { value } });
  button('编辑').props.onClick();
  assert.equal(field('apiKey').props.value, '');
  input('baseURL', 'https://NODE.EXAMPLE:443/custom/v1');
  input('host', '[2001:0db8:0:0::1]');
  input('identityFile', '/opt/keys/./id');
  assert.equal(button('保存节点').props.disabled, false);
  input('apiKey', 'fixture-key-for-old-identity');
  input('user', 'another-user');
  assert.equal(field('apiKey').props.value, '');
  assert.match(strings(field('apiKey-warning')), /请填写不同的新密钥或清除/);
  input('apiKey', '********');
  assert.equal(button('保存节点').props.disabled, true);
  await button('保存节点').props.onClick();
  assert.equal(api.calls.some((call) => call.path === '/nodes'), false);
  input('apiKey', secret);
  await controller.refresh();
  assert.equal(field('apiKey').props.value, secret);
  await button('保存节点').props.onClick();
  assert.match(controller.getSnapshot().actionError, /节点连接已变化/);
  assert.doesNotMatch(controller.getSnapshot().actionError, /fixture-node-replacement/);
  field('apiKey-clear').props.onChange({ target: { checked: true } });
  assert.equal(field('apiKey').props.value, '');
  await button('保存节点').props.onClick();
  assert.equal(api.calls.filter((call) => call.path === '/nodes').at(-1).body.node.apiKey, null);
  assert.equal(elements(view(), (node) => node.props.id === 'ninfer-node-apiKey').length, 0);
  controller.dispose();
});

test('imported endpoint credentials stay with their origin and are cleared from discovery state after import', async () => {
  const { controller, api, exports, React, render } = setup(localinferFixture());
  const secret = 'fixture-import-key';
  api.handlers.set('/backends', () => reply({ models: [{ id: 'serving' }] }));
  api.handlers.set('/models', () => reply({ model: { id: 'new-endpoint' } }));
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const field = (id) => element(view(), (node) => node.props.id === id);
  const change = (id, value) => field(id).props.onChange({ target: { value } });
  const button = (name) => element(view(), (node) => node.type === 'button' && strings(node) === name);
  button('导入模型').props.onClick();
  change('localinfer-import-mode', 'endpoint');
  change('ninfer-path-importName', 'Test endpoint');
  change('ninfer-path-importBaseUrl', 'https://old.example/v1');
  change('localinfer-import-api-key', secret);
  change('ninfer-path-importBaseUrl', 'https://OLD.EXAMPLE:443/custom/v1');
  assert.equal(field('localinfer-import-api-key').props.value, secret);
  await button('发现服务模型').props.onClick();
  assert.doesNotMatch(JSON.stringify(controller.getSnapshot().endpointDiscovery), /fixture-import-key/);
  change('ninfer-path-importBaseUrl', 'https://new.example/v1');
  assert.equal(field('localinfer-import-api-key').props.value, '');
  await button('发现服务模型').props.onClick();
  assert.equal(Object.hasOwn(api.calls.filter((call) => call.path === '/backends').at(-1).body, 'apiKey'), false);
  const form = element(view(), (node) => node.type === 'form' && node.props['aria-label'] === '导入本地推理模型');
  await form.props.onSubmit({ preventDefault() {} });
  assert.equal(controller.getSnapshot().endpointDiscovery, null);
  controller.dispose();
});

test('first-run service connection selects an advertised endpoint backend and registers the discovered model', async () => {
  const endpoint = { id: 'openai-compatible', name: 'OpenAI 兼容端点', launchKind: 'endpoint', endpointOnly: true, management: 'endpoint', endpointSupported: true };
  const data = { ...fixture(), backends: [endpoint], models: [], runtimes: [], activeModelId: null, engine: { exists: false } };
  const { controller, api, exports, React, render } = setup(data);
  const baseUrl = 'http://[::1]:8011/v1';
  api.handlers.set('/backends', () => reply({ models: [{ id: 'first' }, { id: 'service/second', name: 'Second model' }] }));
  api.handlers.set('/models', (body) => {
    const model = { ...body.model, id: 'second-model', available: true, status: 'stopped' };
    api.data.models.push(model);
    return reply({ model });
  });
  api.handlers.set('/engine-setup', () => reply({ catalog: { backends: [endpoint, { id: 'llamacpp', name: 'llama.cpp', options: [] }], mirrors: [] }, jobs: [] }));
  api.handlers.set('/recommendations', () => reply({ sources: [] }));
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const field = (id) => element(view(), (node) => node.props.id === id);
  const firstRun = element(view(), (node) => node.props['data-localinfer-empty'] === 'workspace');
  const connect = element(firstRun, (node) => node.props['data-connect-existing-service']);
  assert.equal(strings(connect), '连接已有服务');
  assert.equal(connect.props.disabled, false);
  connect.props.onClick();
  const form = () => element(view(), (node) => node.type === 'form' && node.props['data-endpoint-connection-form']);
  assert.equal(form().props['aria-label'], '连接已有服务');
  assert.equal(field('ninfer-path-importBaseUrl').props.autoFocus, true);
  const nativeFields = ['localinfer-import-backend', 'localinfer-import-mode', 'localinfer-import-runtime', 'ninfer-path-importModelPath'];
  assert.equal(elements(form(), (node) => nativeFields.includes(node.props.id)).length, 0);
  assert.equal(element(form(), (node) => node.props['data-model-import-submit']).props.disabled, true);
  field('ninfer-path-importBaseUrl').props.onChange({ target: { value: baseUrl } });
  await element(form(), (node) => node.type === 'button' && strings(node) === '发现服务模型').props.onClick();
  field('localinfer-import-remote-model').props.onChange({ target: { value: 'service/second' } });
  await form().props.onSubmit({ preventDefault() {} });
  assert.deepEqual(api.calls.filter((call) => call.method === 'POST').map((call) => call.body), [
    { action: 'discover-endpoint', engineType: endpoint.id, baseUrl },
    { action: 'import-endpoint', model: { name: 'Second model', engineType: endpoint.id, connectMode: 'endpoint', baseUrl, remoteModelId: 'service/second' } },
  ]);
  assert.equal(controller.getSnapshot().selectedId, 'second-model');
  const category = element(view(), (node) => node.props['data-model-category'] === endpoint.id);
  assert.equal(category.props['aria-pressed'], true);
  assert.match(strings(category), /OpenAI 兼容端点/);
  const runtimeFilter = element(view(), (node) => node.props['aria-label'] === '筛选运行时后端');
  assert.equal(elements(runtimeFilter, (node) => node.props.value === endpoint.id).length, 0);
  field('ninfer-tab-settings').props.onClick();
  await flush();
  assert.equal(elements(field('localinfer-setup-backend'), (node) => node.type === 'option' && node.props.value === endpoint.id).length, 0);
  controller.dispose();
});

test('populated legacy workspaces offer a direct endpoint connection alongside native import', async () => {
  const { controller, api, exports, React, render } = setup(localinferFixture());
  api.handlers.set('/backends', () => reply({ models: [{ id: 'legacy/model' }] }));
  api.handlers.set('/models', () => reply({ model: { id: 'legacy-import' } }));
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const field = (id) => element(view(), (node) => node.props.id === id);
  const connect = () => element(view(), (node) => node.props['data-connect-existing-service']);
  assert.equal(connect().props['aria-expanded'], false);
  assert.ok(element(view(), (node) => node.type === 'button' && strings(node) === '导入模型'));
  connect().props.onClick();
  assert.equal(connect().props['aria-expanded'], true);
  const form = () => field(connect().props['aria-controls']);
  const baseUrl = 'https://legacy.example/v1';
  field('ninfer-path-importBaseUrl').props.onChange({ target: { value: baseUrl } });
  await element(form(), (node) => node.type === 'button' && strings(node) === '发现服务模型').props.onClick();
  await form().props.onSubmit({ preventDefault() {} });
  assert.deepEqual(api.calls.filter((call) => call.method === 'POST').map((call) => call.body), [
    { action: 'discover-endpoint', engineType: 'ninfer', baseUrl },
    { action: 'import-endpoint', model: { name: 'legacy/model', engineType: 'ninfer', connectMode: 'endpoint', baseUrl, remoteModelId: 'legacy/model' } },
  ]);
  assert.equal(connect().props['aria-expanded'], false);
  controller.dispose();
});

test('published inference API sends an explicit HTTPS configuration and shows the start receipt for its session', async () => {
  const stopped = { status: 'stopped', baseURL: null, host: null, port: null, modelIds: [], sessionId: null };
  const data = localinferFixture();
  data.publishedApi = stopped;
  data.models = [
    { ...data.models[0], id: 'running-api-model', name: 'Running model for publication', status: 'running' },
    { ...data.models[0], id: 'disabled-api-model', status: 'running', enabled: false },
    { ...data.models[0], id: 'stopped-api-model', status: 'stopped' },
  ];
  const { controller, api, exports, React, render, sandbox } = setup(data);
  const token = 'fixture-api-token-once';
  const copied = [];
  sandbox.navigator = { clipboard: { async writeText(value) { copied.push(value); } } };
  const allowedOrigins = ['https://browser.example', 'http://[::1]:9000'];
  const publicHostname = 'api.example.com';
  const concurrencyLimits = { min: 1, max: 64, default: 4 };
  const running = { status: 'running', baseURL: `https://${publicHostname}:42123/v1`, host: '::1', port: 42123, modelIds: ['running-api-model'],
    sessionId: 'publication-1', supportsCors: true, supportsPublicHostname: true, allowedOrigins, publicHostname, concurrencyLimits,
    requestStats: { active: 0, succeeded: 0, failed: 0, rateLimited: 0, concurrencyLimit: 2 } };
  let releaseStart;
  api.handlers.set('/published-api', async (body) => {
    if (body.action === 'start') {
      api.data.publishedApi = { ...running, status: 'starting', baseURL: null };
      await new Promise((resolve) => { releaseStart = resolve; });
      api.data.publishedApi = running;
      return reply({ ok: true, publishedApi: running, apiKey: token });
    }
    api.data.publishedApi = stopped;
    return reply({ ok: true, publishedApi: stopped });
  });
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const field = (id) => element(view(), (node) => node.props.id === id);
  field('ninfer-tab-settings').props.onClick();
  const panel = () => field('localinfer-published-api');
  const button = (name) => element(panel(), (node) => node.props[`data-published-api-${name}`]);
  const change = (name, value) => field('localinfer-published-' + name).props.onChange({ target: { value } });
  assert.equal(field('localinfer-published-host').props.value, '');
  assert.equal(elements(panel(), (node) => node.props.id === 'localinfer-published-allowed-origins').length, 0);
  assert.equal(elements(panel(), (node) => node.props.id === 'localinfer-published-public-hostname').length, 0);
  assert.equal(elements(panel(), (node) => node.props.id === 'localinfer-published-concurrency-limit').length, 0);
  assert.equal(elements(panel(), (node) => node.props.id === 'localinfer-published-bind-address').length, 0);
  const bindAddresses = [
    { address: 'fd12::1', family: 6, interfaceName: 'fixture NIC' },
    { address: '::1', family: 6, interfaceName: 'lo', internal: true },
    { address: '127.0.0.1', family: 4, interfaceName: 'lo', internal: true },
    { address: '::', family: 6, interfaceName: 'invalid' },
  ];
  api.data.publishedApi = { ...stopped, supportsCors: true, supportsPublicHostname: true, concurrencyLimits, bindAddresses };
  await controller.refresh(true);
  const addressChoice = () => field('localinfer-published-bind-address');
  assert.deepEqual(elements(addressChoice(), node => node.type === 'option' && node.props.value).map(node => node.props.value), ['fd12::1', '::1', '127.0.0.1']);
  assert.match(strings(addressChoice()), /fixture NIC.*环回网卡/);
  assert.equal(addressChoice().props.value, '');
  assert.equal(field('localinfer-published-host').props.value, '');
  assert.equal(field('localinfer-published-allowed-origins').props.value, '');
  assert.equal(field('localinfer-published-public-hostname').props.value, '');
  assert.equal(button('start').props.disabled, true);
  const choices = elements(panel(), (node) => node.type === 'input' && node.props['data-published-model']);
  assert.deepEqual(choices.map((node) => node.props['data-published-model']), ['running-api-model']);
  assert.match(strings(panel()), /Running model for publication/);
  choices[0].props.onChange({ target: { checked: true } });
  change('cert-path', '/server/tls/cert.pem');
  change('key-path', '/server/tls/key.pem');
  change('port', '1023');
  change('host', '0.0.0.0');
  assert.equal(button('start').props.disabled, true);
  change('host', '::');
  assert.equal(button('start').props.disabled, true);
  addressChoice().props.onChange({ target: { value: '::1' } });
  assert.equal(field('localinfer-published-host').props.value, '::1');
  assert.equal(addressChoice().props.value, '::1');
  assert.equal(button('start').props.disabled, true);
  change('port', '0');
  change('key-path', 'relative/key.pem');
  assert.equal(button('start').props.disabled, true);
  change('key-path', '/server/tls/key.pem');
  assert.equal(button('start').props.disabled, false);
  change('allowed-origins', 'https://browser.example/app');
  assert.equal(button('start').props.disabled, true);
  change('allowed-origins', ' HTTPS://Browser.example:443/\nhttps://browser.example\nhttp://[0:0:0:0:0:0:0:1]:9000/ ');
  assert.equal(button('start').props.disabled, false);
  change('public-hostname', 'https://api.example.com:8443');
  assert.equal(button('start').props.disabled, true);
  change('public-hostname', ' API.Example.COM. ');
  assert.equal(button('start').props.disabled, false);
  change('concurrency-limit', '65');
  assert.equal(button('start').props.disabled, true);
  change('concurrency-limit', '2.5');
  assert.equal(button('start').props.disabled, true);
  change('concurrency-limit', '2');
  assert.equal(button('start').props.disabled, false);
  const submit = element(panel(), (node) => node.type === 'form').props.onSubmit;
  const startRequest = submit({ preventDefault() {} });
  await controller.refresh(true);
  assert.match(strings(panel()), /正在启动/);
  assert.equal(button('start').props.disabled, true);
  releaseStart();
  await startRequest;
  assert.equal(strings(button('url')), running.baseURL);
  assert.equal(strings(button('bind-ip')), '::1');
  assert.match(strings(button('request-stats')), /处理中 0 \/ 2/);
  assert.equal(strings(button('key')), token);
  assert.deepEqual(elements(button('allowed-origins'), node => node.type === 'code').map(node => strings(node)), allowedOrigins);
  assert.doesNotMatch(JSON.stringify(controller.getSnapshot()), /fixture-api-token-once/);
  await button('copy-key').props.onClick();
  assert.deepEqual(copied, [token]);
  await controller.refresh(true);
  assert.equal(strings(button('key')), token);
  await button('stop').props.onClick();
  assert.equal(elements(panel(), (node) => node.props['data-published-api-key']).length, 0);
  const calls = api.calls.filter((call) => call.path === '/published-api');
  assert.deepEqual(calls.map((call) => call.body), [
    { action: 'start', host: '::1', port: 0, modelIds: ['running-api-model'], certPath: '/server/tls/cert.pem', keyPath: '/server/tls/key.pem', allowedOrigins, publicHostname, concurrencyLimit: 2 },
    { action: 'stop' },
  ]);
  controller.dispose();
});

test('API status polling drops a stale key when a new session reuses the address', async () => {
  const data = fixture();
  Object.assign(data.models[0], { status: 'running' });
  const { controller, api, exports, React, render } = setup(data);
  const running = { status: 'running', baseURL: 'https://[::1]:44443/v1', host: '::1', port: 44443, modelIds: ['qwen'], sessionId: 'original' };
  const token = 'fixture-key-for-original-session';
  api.handlers.set('/published-api', () => {
    api.data.publishedApi = running;
    return reply({ ok: true, publishedApi: running, apiKey: token });
  });
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const field = (id) => element(view(), (node) => node.props.id === id);
  field('ninfer-tab-settings').props.onClick();
  assert.equal(elements(view(), (node) => node.props.id === 'localinfer-published-api').length, 0);
  api.data.publishedApi = { status: 'stopped' };
  await controller.refresh();
  const panel = () => field('localinfer-published-api');
  for (const [name, value] of [['host', '::1'], ['cert-path', '/server/cert.pem'], ['key-path', '/server/key.pem']]) {
    field(`localinfer-published-${name}`).props.onChange({ target: { value } });
  }
  element(panel(), (node) => node.props['data-published-model'] === 'qwen').props.onChange({ target: { checked: true } });
  await element(panel(), (node) => node.type === 'form').props.onSubmit({ preventDefault() {} });
  assert.match(strings(panel()), /fixture-key-for-original-session/);
  api.data.publishedApi = { ...running, sessionId: 'new-publication', apiKey: 'unexpected-status-field' };
  await controller.refresh();
  assert.equal(strings(element(panel(), (node) => node.props['data-published-api-url'])), running.baseURL);
  assert.equal(elements(panel(), (node) => node.props['data-published-api-key']).length, 0);
  assert.doesNotMatch(JSON.stringify(controller.getSnapshot()), /unexpected-status-field|fixture-key-for-original-session/);
  controller.dispose();
});

test('published API rotates a key only after confirming the advertised session', async () => {
  const data = fixture();
  const running = { status: 'running', baseURL: 'https://[::1]:44443/v1', host: '::1', port: 44443, modelIds: ['qwen'], sessionId: 'publication-1' };
  data.publishedApi = running;
  const { controller, api, exports, React, render } = setup(data);
  let generation = 1;
  api.handlers.set('/published-api', () => {
    const publishedApi = { ...running, sessionId: `publication-${++generation}`, canRotateKey: true };
    api.data.publishedApi = publishedApi;
    return reply({ ok: true, publishedApi, apiKey: `fixture-rotated-key-${generation}` });
  });
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  element(view(), (node) => node.props.id === 'ninfer-tab-settings').props.onClick();
  const panel = () => element(view(), (node) => node.props.id === 'localinfer-published-api');
  const control = (name) => element(panel(), (node) => node.props[`data-published-api-${name}`]);
  const mutations = () => api.calls.filter((call) => call.path === '/published-api').map((call) => call.body);
  assert.equal(elements(panel(), (node) => node.props['data-published-api-rotate-key']).length, 0);
  api.data.publishedApi = { ...running, canRotateKey: true };
  await controller.refresh();
  control('rotate-key').props.onClick();
  assert.match(strings(control('rotate-confirmation')), /旧密钥立即停止接受新请求.*已接收的流式请求会继续完成/);
  assert.deepEqual(mutations(), []);
  control('rotate-cancel').props.onClick();
  assert.equal(elements(panel(), (node) => node.props['data-published-api-rotate-confirmation']).length, 0);
  assert.deepEqual(mutations(), []);
  control('rotate-key').props.onClick();
  await control('rotate-confirm').props.onClick();
  assert.equal(strings(control('key')), 'fixture-rotated-key-2');
  control('rotate-key').props.onClick();
  await control('rotate-confirm').props.onClick();
  assert.equal(strings(control('key')), 'fixture-rotated-key-3');
  assert.doesNotMatch(strings(panel()), /fixture-rotated-key-2/);
  assert.equal(strings(control('url')), running.baseURL);
  assert.deepEqual(json(controller.getSnapshot().data.publishedApi.modelIds), running.modelIds);
  assert.equal(controller.getSnapshot().data.publishedApi.sessionId, 'publication-3');
  assert.doesNotMatch(JSON.stringify(controller.getSnapshot()), /fixture-rotated-key/);
  assert.deepEqual(mutations(), [
    { action: 'rotate-key', sessionId: 'publication-1' },
    { action: 'rotate-key', sessionId: 'publication-2' },
  ]);
  controller.dispose();
});

test('a rotation session conflict refreshes API status and clears the previous receipt', async () => {
  const data = fixture();
  const running = { status: 'running', baseURL: 'https://[::1]:44443/v1', host: '::1', port: 44443, modelIds: ['qwen'], sessionId: 'publication-1', canRotateKey: true };
  data.publishedApi = running;
  const { controller, api, exports, React, render } = setup(data);
  api.handlers.set('/published-api', (body) => {
    if (body.sessionId !== api.data.publishedApi.sessionId) return reply({ error: { code: 'PUBLISHED_API_SESSION_CHANGED', message: 'Stale session' } }, 409);
    const publishedApi = { ...running, sessionId: 'publication-2' };
    api.data.publishedApi = publishedApi;
    return reply({ ok: true, publishedApi, apiKey: 'fixture-previous-receipt' });
  });
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  element(view(), (node) => node.props.id === 'ninfer-tab-settings').props.onClick();
  const panel = () => element(view(), (node) => node.props.id === 'localinfer-published-api');
  const control = (name) => element(panel(), (node) => node.props[`data-published-api-${name}`]);
  control('rotate-key').props.onClick();
  await control('rotate-confirm').props.onClick();
  assert.equal(strings(control('key')), 'fixture-previous-receipt');
  control('rotate-key').props.onClick();
  const staleConfirm = control('rotate-confirm').props.onClick;
  api.data.publishedApi = { ...running, sessionId: 'external-publication' };
  const before = api.calls.length;
  await staleConfirm();
  assert.deepEqual(api.calls.slice(before).map(({ path, body }) => [path, body]), [
    ['/published-api', { action: 'rotate-key', sessionId: 'publication-2' }],
    ['/status', undefined],
  ]);
  assert.equal(controller.getSnapshot().data.publishedApi.sessionId, 'external-publication');
  assert.equal(elements(panel(), (node) => node.props['data-published-api-key'] || node.props['data-published-api-rotate-confirmation']).length, 0);
  assert.match(strings(element(panel(), (node) => node.props.role === 'alert')), /发布会话已变化/);
  await staleConfirm();
  assert.equal(api.calls.filter((call) => call.path === '/published-api').length, 2);
  controller.dispose();
});

test('published API certificate inspection works before choosing a model and follows the TLS draft', async () => {
  const data = fixture();
  data.publishedApi = { status: 'stopped', modelIds: [], supportsPublicHostname: true, supportsTLSCheck: true };
  const { controller, api, exports, React, render } = setup(data);
  const name = 'publish.example.com';
  const tlsExpiresAt = '2030-04-03T01:02:03.000Z';
  api.handlers.set('/published-api', () => reply({ ok: true, certificate: { name, tlsExpiresAt } }));
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  element(view(), node => node.props.id === 'ninfer-tab-settings').props.onClick();
  const panel = () => element(view(), node => node.props.id === 'localinfer-published-api');
  const control = key => element(panel(), node => node.props[`data-published-api-${key}`]);
  const change = (field, value) => element(panel(), node => node.props.id === `localinfer-published-${field}`).props.onChange({ target: { value } });
  assert.equal(control('check-tls').props.disabled, true);
  change('cert-path', '/fixture/cert.pem');
  change('key-path', '/fixture/key.pem');
  change('public-hostname', 'PUBLISH.Example.COM.');
  assert.equal(control('check-tls').props.disabled, false);
  assert.equal(control('start').props.disabled, true);
  await control('check-tls').props.onClick();
  assert.deepEqual(api.calls.filter(call => call.path === '/published-api').map(call => call.body), [
    { action: 'check-tls', publicHostname: name, certPath: '/fixture/cert.pem', keyPath: '/fixture/key.pem' },
  ]);
  const result = control('tls-check-result');
  assert.match(strings(result), /证书匹配.*publish\.example\.com/);
  assert.equal(element(result, node => node.type === 'time').props.dateTime, tlsExpiresAt);
  assert.equal(controller.getSnapshot().data.publishedApi.status, 'stopped');
  change('key-path', '/fixture/replacement.pem');
  assert.equal(elements(panel(), node => node.props['data-published-api-tls-check-result']).length, 0);
  controller.dispose();
});

test('published API certificate reload updates the expiration and retains the one-time key', async () => {
  const data = fixture();
  const running = { status: 'running', baseURL: 'https://[::1]:44443/v1', host: '::1', port: 44443, modelIds: ['qwen'], sessionId: 'original', canRotateKey: true };
  data.publishedApi = running;
  const { controller, api, exports, React, render } = setup(data);
  const initialExpiry = '2030-04-03T01:02:03.000Z';
  const reloadedExpiry = '2031-05-04T05:06:07.000Z';
  let releaseReload, failReload = false;
  api.handlers.set('/published-api', (body) => {
    if (body.action === 'rotate-key') {
      const publishedApi = { ...running, sessionId: 'active', canReloadTLS: true, tlsExpiresAt: initialExpiry };
      api.data.publishedApi = publishedApi;
      return reply({ ok: true, publishedApi, apiKey: 'fixture-key-to-retain' });
    }
    if (failReload) return reply({ error: { code: 'PUBLISHED_API_TLS_OUTSIDE_VALIDITY', message: '新证书当前不在有效期内' } }, 400);
    return new Promise((resolve) => {
      releaseReload = () => {
        const publishedApi = { ...api.data.publishedApi, tlsExpiresAt: reloadedExpiry };
        api.data.publishedApi = publishedApi;
        resolve(reply({ ok: true, publishedApi }));
      };
    });
  });
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  element(view(), (node) => node.props.id === 'ninfer-tab-settings').props.onClick();
  const panel = () => element(view(), (node) => node.props.id === 'localinfer-published-api');
  const control = (name) => element(panel(), (node) => node.props[`data-published-api-${name}`]);
  const mutations = () => api.calls.filter((call) => call.path === '/published-api').map((call) => call.body);
  assert.equal(elements(panel(), (node) => node.props['data-published-api-reload-tls'] || node.props['data-published-api-tls-expires-at']).length, 0);
  control('rotate-key').props.onClick();
  await control('rotate-confirm').props.onClick();
  assert.equal(strings(control('key')), 'fixture-key-to-retain');
  assert.equal(control('tls-expires-at').props.dateTime, initialExpiry);
  const reload = control('reload-tls').props.onClick();
  assert.deepEqual(mutations().at(-1), { action: 'reload-tls', sessionId: 'active' });
  assert.equal(control('reload-tls').props.disabled, true);
  releaseReload();
  await reload;
  assert.equal(control('tls-expires-at').props.dateTime, reloadedExpiry);
  assert.match(strings(control('reload-tls-status')), /证书已重新加载/);
  assert.equal(strings(control('key')), 'fixture-key-to-retain');
  assert.equal(strings(control('url')), running.baseURL);
  assert.equal(controller.getSnapshot().data.publishedApi.sessionId, 'active');
  assert.doesNotMatch(JSON.stringify(controller.getSnapshot()), /fixture-key-to-retain/);
  failReload = true;
  await control('reload-tls').props.onClick();
  assert.match(strings(element(panel(), (node) => node.props.role === 'alert')), /新证书当前不在有效期内/);
  assert.equal(elements(panel(), (node) => node.props['data-published-api-reload-tls-status']).length, 0);
  assert.equal(control('tls-expires-at').props.dateTime, reloadedExpiry);
  assert.equal(strings(control('key')), 'fixture-key-to-retain');
  controller.dispose();
});

test('published API certificate reload refreshes a conflicting session', async () => {
  const data = fixture();
  const running = { status: 'running', baseURL: 'https://[::1]:44443/v1', host: '::1', port: 44443, modelIds: ['qwen'],
    sessionId: 'original', canReloadTLS: true, tlsExpiresAt: '2030-04-03T01:02:03.000Z' };
  data.publishedApi = running;
  const { controller, api, exports, React, render } = setup(data);
  api.handlers.set('/published-api', () => reply({ error: { code: 'PUBLISHED_API_SESSION_CHANGED', message: 'Stale session' } }, 409));
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  element(view(), (node) => node.props.id === 'ninfer-tab-settings').props.onClick();
  const panel = () => element(view(), (node) => node.props.id === 'localinfer-published-api');
  const control = (name) => element(panel(), (node) => node.props[`data-published-api-${name}`]);
  const external = { ...running, sessionId: 'external', tlsExpiresAt: '2032-06-05T09:10:11.000Z' };
  const reload = control('reload-tls').props.onClick;
  api.data.publishedApi = external;
  const before = api.calls.length;
  await reload();
  assert.deepEqual(api.calls.slice(before).map(({ path, body }) => [path, body]), [
    ['/published-api', { action: 'reload-tls', sessionId: 'original' }],
    ['/status', undefined],
  ]);
  assert.equal(controller.getSnapshot().data.publishedApi.sessionId, 'external');
  assert.equal(control('tls-expires-at').props.dateTime, external.tlsExpiresAt);
  assert.match(strings(element(panel(), (node) => node.props.role === 'alert')), /发布会话已变化/);
  assert.equal(elements(panel(), (node) => node.props['data-published-api-reload-tls-status']).length, 0);
  await reload();
  assert.equal(api.calls.filter((call) => call.path === '/published-api').length, 1);
  controller.dispose();
});

test('published API stop refreshes a stale session and waits for a new click', async () => {
  const data = fixture();
  const running = { status: 'running', baseURL: 'https://[::1]:44443/v1', host: '::1', port: 44443, modelIds: ['qwen'],
    sessionId: 'original', canStopBySession: true };
  data.publishedApi = running;
  const { controller, api, exports, React, render } = setup(data);
  const replacement = { ...running, sessionId: 'replacement', modelIds: ['replacement-model'] };
  const stopped = { status: 'stopped', baseURL: null, host: null, port: null, modelIds: [], sessionId: null };
  api.handlers.set('/published-api', body => {
    assert.equal(body.action, 'stop');
    if (body.sessionId !== replacement.sessionId) {
      return reply({ error: { code: 'PUBLISHED_API_SESSION_CHANGED', message: 'Stale session' } }, 409);
    }
    api.data.publishedApi = stopped;
    return reply({ ok: true, publishedApi: stopped });
  });
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  element(view(), node => node.props.id === 'ninfer-tab-settings').props.onClick();
  const panel = () => element(view(), node => node.props.id === 'localinfer-published-api');
  const stop = () => element(panel(), node => node.props['data-published-api-stop']).props.onClick;
  const priorStop = stop();
  const before = api.calls.length;
  api.data.publishedApi = replacement;
  await priorStop();
  assert.deepEqual(api.calls.slice(before).map(({ path, body }) => [path, body]), [
    ['/published-api', { action: 'stop', sessionId: 'original' }], ['/status', undefined],
  ]);
  assert.equal(controller.getSnapshot().data.publishedApi.sessionId, replacement.sessionId);
  assert.match(strings(element(panel(), node => node.props.role === 'alert')), /发布会话已变化/);
  assert.match(strings(panel()), /replacement-model/);
  await priorStop();
  assert.equal(api.calls.filter(call => call.path === '/published-api').length, 1);
  await stop()();
  assert.deepEqual(api.calls.filter(call => call.path === '/published-api').at(-1).body, { action: 'stop', sessionId: 'replacement' });
  assert.equal(controller.getSnapshot().data.publishedApi.status, 'stopped');
  controller.dispose();
});

test('published API waits for a bounded stop using the current session', async () => {
  const data = fixture();
  data.publishedApi = { status: 'running', baseURL: 'https://[::1]:44443/v1', host: '::1', port: 44443,
    modelIds: ['qwen'], sessionId: 'active-session', canStopBySession: true, drainStopSeconds: 10 };
  const { controller, api, exports, React, render } = setup(data);
  const gate = Promise.withResolvers();
  api.handlers.set('/published-api', async body => {
    assert.deepEqual(body, { action: 'drain-stop', sessionId: 'active-session' });
    await gate.promise;
    const stopped = { status: 'stopped', modelIds: [] };
    api.data.publishedApi = stopped;
    return reply({ ok: true, publishedApi: stopped });
  });
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  element(view(), node => node.props.id === 'ninfer-tab-settings').props.onClick();
  const panel = () => element(view(), node => node.props.id === 'localinfer-published-api');
  const waitingStop = () => element(panel(), node => node.props['data-published-api-drain-stop']);
  assert.match(waitingStop().props.title, /10 秒/);
  const pending = waitingStop().props.onClick();
  assert.equal(waitingStop().props.disabled, true);
  assert.match(strings(panel()), /正在等待请求完成/);
  gate.resolve();
  await pending;
  assert.equal(controller.getSnapshot().data.publishedApi.status, 'stopped');
  controller.dispose();
});

test('published API marks approved models from the reported availability subset', async () => {
  const data = fixture();
  data.models = [
    { ...data.models[0], id: 'approved-a', name: '模型甲', status: 'running' },
    { ...data.models[0], id: 'approved-b', name: '模型乙', status: 'running' },
  ];
  const approved = ['approved-a', 'approved-b', 'removed-model'];
  const running = { status: 'running', baseURL: 'https://[::1]:44443/v1', host: '::1', port: 44443, modelIds: approved,
    sessionId: 'original', canRotateKey: true, canReloadTLS: true, tlsExpiresAt: '2030-04-03T01:02:03.000Z' };
  data.publishedApi = running;
  const { controller, api, exports, React, render } = setup(data);
  api.handlers.set('/published-api', () => {
    api.data.publishedApi = { ...running, sessionId: 'active' };
    return reply({ ok: true, publishedApi: api.data.publishedApi, apiKey: 'fixture-availability-receipt' });
  });
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  element(view(), (node) => node.props.id === 'ninfer-tab-settings').props.onClick();
  const panel = () => element(view(), (node) => node.props.id === 'localinfer-published-api');
  const control = (name) => element(panel(), (node) => node.props[`data-published-api-${name}`]);
  const modelRows = () => elements(panel(), (node) => node.props['data-published-api-model']);
  const statuses = () => modelRows().map((node) => [node.props['data-published-api-model'], node.props['data-published-api-model-status']]);
  assert.match(strings(panel()), /模型甲、模型乙、removed-model/);
  assert.deepEqual(statuses(), []);
  assert.equal(elements(panel(), (node) => node.props['data-published-api-model-recovery']).length, 0);
  assert.equal(elements(panel(), (node) => node.props['data-published-api-request-stats']).length, 0);
  control('rotate-key').props.onClick();
  await control('rotate-confirm').props.onClick();
  api.data.publishedApi.availableModelIds = ['approved-b', 'approved-b', 'extra-model'];
  const requestStats = { active: 2, succeeded: 8, failed: 3, rateLimited: 1, concurrencyLimit: 4 };
  api.data.publishedApi.requestStats = requestStats;
  await controller.refresh(true);
  assert.deepEqual(json(controller.getSnapshot().data.publishedApi.requestStats), requestStats);
  assert.deepEqual(elements(control('request-stats'), node => node.type === 'dd').map(strings), ['2 / 4', '8', '3', '1']);
  assert.deepEqual(statuses(), [['approved-a', 'unavailable'], ['approved-b', 'available'], ['removed-model', 'unavailable']]);
  const rows = modelRows();
  assert.match(strings(rows[0]), /模型甲.*不可用/);
  assert.match(strings(rows[1]), /模型乙.*可用/);
  assert.match(strings(rows[2]), /removed-model.*不可用/);
  assert.match(strings(control('model-recovery')), /沿用已批准的上游.*重新加载该模型.*更换上游.*停止 API 并重新发布/);
  assert.deepEqual(json(controller.getSnapshot().data.publishedApi.modelIds), approved);
  assert.deepEqual(json(controller.getSnapshot().data.publishedApi.availableModelIds), ['approved-b']);
  assert.equal(strings(control('key')), 'fixture-availability-receipt');
  assert.equal(control('tls-expires-at').props.dateTime, running.tlsExpiresAt);
  assert.equal(control('reload-tls').props.disabled, false);
  api.data.publishedApi.availableModelIds = [];
  await controller.refresh(true);
  assert.deepEqual(statuses(), approved.map((id) => [id, 'unavailable']));
  api.data.publishedApi.availableModelIds = approved;
  await controller.refresh(true);
  assert.deepEqual(statuses(), approved.map((id) => [id, 'available']));
  assert.equal(elements(panel(), (node) => node.props['data-published-api-model-recovery']).length, 0);

  assert.equal(elements(panel(), (node) => node.props['data-published-api-edit-models']).length, 0);
  Object.assign(api.data.publishedApi, { canUpdateModels: true, modelRevision: 1, availableModelIds: ['approved-a', 'approved-b'] });
  const updates = [];
  api.handlers.set('/published-api', (body) => {
    updates.push(body);
    const previous = api.data.publishedApi;
    if (body.modelRevision === 1) {
      api.data.publishedApi = { ...previous, modelRevision: 2, modelIds: ['approved-a'] };
      return reply({ error: { code: 'PUBLISHED_API_MODELS_CHANGED', message: '已发布的模型名单发生变化' } }, 409);
    }
    api.data.publishedApi = { ...previous, modelRevision: body.modelRevision + 1, modelIds: body.modelIds, availableModelIds: body.modelIds };
    return reply({ ok: true, publishedApi: api.data.publishedApi });
  });
  await controller.refresh(true);
  const editor = () => element(panel(), (node) => node.props.id === 'localinfer-published-model-editor');
  const choose = (id, checked) => element(editor(), (node) => node.props['data-published-model'] === id).props.onChange({ target: { checked } });
  const apply = () => editor().props.onSubmit({ preventDefault() {} });
  control('edit-models').props.onClick();
  assert.equal(control('update-models').props.disabled, true);
  choose('removed-model', false);
  choose('approved-a', false);
  await apply();
  assert.match(strings(panel()), /已发布的模型名单发生变化/);
  assert.equal(elements(panel(), (node) => node.props.id === 'localinfer-published-model-editor').length, 0);
  assert.equal(strings(control('key')), 'fixture-availability-receipt');
  control('edit-models').props.onClick();
  choose('approved-a', false);
  choose('approved-b', true);
  await apply();
  assert.deepEqual(updates, [1, 2].map(modelRevision => ({ action: 'update-models', sessionId: 'active', modelRevision, modelIds: ['approved-b'] })));
  assert.deepEqual(statuses(), [['approved-b', 'available']]);
  assert.equal(strings(control('key')), 'fixture-availability-receipt');
  assert.equal(strings(control('url')), running.baseURL);
  controller.dispose();
});

const ggufFixture = () => {
  const data = localinferFixture();
  for (const backend of data.backends.filter(({ id }) => ['llamacpp', 'avalon'].includes(id))) {
    backend.launchProfiles = ['cpu', 'engine-default'];
  }
  return data;
};

const launchProfileField = 'localinfer-import-launch-profile';

test('local imports select the sole verified runtime and require a choice when there are several', async () => {
  const data = ggufFixture();
  data.runtimes = [{ id: 'single', backendId: 'llamacpp', name: 'CPU engine', status: 'ready' }];
  const backend = data.backends.find(row => row.id === 'llamacpp');
  Object.assign(backend, { defaultRuntimeId: 'single', runtimeSelectionRequired: false });
  const { controller, api, exports, React, render } = setup(data);
  api.handlers.set('/models', () => reply({ ok: true, id: 'bound-model' }));
  await controller.refresh();
  const entry = { path: '/models/binding.gguf', name: 'Binding fixture' };
  const view = () => render(React.createElement(exports.ModelImport, { controller, state: controller.getSnapshot(), initialBackend: 'llamacpp', initialEntry: entry, close() {} }));
  const selector = () => element(view(), node => node.props.id === 'localinfer-import-runtime');
  const submit = () => view().props.onSubmit({ preventDefault() {} });
  const creates = () => api.calls.filter(call => call.path === '/models');
  assert.equal(selector().props.value, 'single');
  await submit();
  assert.equal(creates().at(-1).body.model.engineRuntimeId, 'single');

  api.data.runtimes.push({ id: 'second', backendId: 'llamacpp', name: 'CUDA engine', status: 'ready' });
  Object.assign(api.data.backends.find(row => row.id === 'llamacpp'), { defaultRuntimeId: null, runtimeSelectionRequired: true });
  await controller.refresh();
  assert.equal(selector().props.value, '');
  assert.equal(element(view(), node => node.props['data-model-import-submit']).props.disabled, true);
  await submit();
  assert.equal(creates().length, 1);
  selector().props.onChange({ target: { value: 'second' } });
  await submit();
  assert.equal(creates().at(-1).body.model.engineRuntimeId, 'second');
  controller.dispose();
});

test('first GGUF import opens engine setup and resumes the original draft with the ready runtime', async () => {
  const data = ggufFixture();
  data.models = [];
  data.runtimes = [];
  Object.assign(data.backends.find(({ id }) => id === 'llamacpp'), {
    availability: 'unavailable', hasConfiguredRuntime: false, defaultRuntimeId: null,
  });
  const { controller, api, exports, React, render } = setup(data);
  const jobs = [];
  const archive = { filename: 'llama-cpu.tar.gz', sha256: 'a'.repeat(64) };
  const candidate = { id: 'pinned-cpu', method: 'install', source: 'archive', available: true, archiveNames: [archive.filename] };
  const backends = [{ id: 'ninfer', name: 'Ninfer', options: [] }, { id: 'llamacpp', name: 'llama.cpp', options: [candidate] }];
  api.handlers.set('/engine-setup', (body) => {
    if (!body) return reply({ catalog: { backends, mirrors: [] }, jobs });
    if (body.action === 'plan') return reply({ plan: { id: 'reviewed', canStart: true, assets: [archive], steps: [] } });
    assert.deepEqual(body, { action: 'start', planId: 'reviewed', register: true });
    const job = { id: 'reviewed', backendId: 'llamacpp', status: 'running' };
    jobs.push(job);
    return reply({ job });
  });
  api.handlers.set('/bindings', ({ path }) => reply({ path, format: 'gguf', backends: [{ id: 'llamacpp', compatible: true, runtimes: [] }] }));
  api.handlers.set('/models', ({ model }) => reply({ model }));
  await controller.refresh();
  controller.prepareEngineSetup('ninfer');

  const view = () => render(React.createElement(exports.Studio, { controller }));
  const field = (id) => element(view(), (node) => node.props.id === id);
  const action = (attribute) => element(view(), (node) => node.props[attribute]);
  const change = (id, value) => field(id).props.onChange({ target: { value } });
  const writes = (path) => api.calls.filter((call) => call.path === path && call.body).map((call) => call.body);
  const form = () => element(view(), (node) => node.type === 'form' && node.props['aria-label'] === '导入本地推理模型');
  element(view(), (node) => node.type === 'button' && strings(node) === '导入模型').props.onClick();
  assert.equal(field('localinfer-import-backend').props.value, 'llamacpp');
  const inputs = {
    'ninfer-path-importName': '离线 GGUF', 'ninfer-path-importId': 'offline-gguf',
    'ninfer-path-importModelPath': '/weights/model.gguf', 'ninfer-path-importPort': '20480',
    'localinfer-import-option-ctx-size': '2048', [launchProfileField]: 'engine-default',
  };
  for (const [id, value] of Object.entries(inputs)) change(id, value);
  await field('localinfer-binding-import-inspect').props.onClick();
  assert.equal(action('data-import-engine-setup').props.type, 'button');
  action('data-import-engine-setup').props.onClick();
  await flush();
  assert.equal(field('ninfer-pane-settings').props.role, 'tabpanel');
  assert.equal(field('localinfer-setup-backend').props.value, 'llamacpp');
  assert.deepEqual(writes('/engine-setup'), []);
  change('localinfer-setup-source', 'archive');
  change('localinfer-setup-archive-dir', '/release');
  await field('localinfer-setup-plan').props.onClick();
  assert.equal(strings(action('data-archive-sha256')), archive.sha256);
  await field('localinfer-setup-start').props.onClick();

  await action('data-resume-model-import').props.onClick();
  assert.deepEqual(writes('/models'), []);
  for (const [id, value] of Object.entries(inputs)) assert.equal(field(id).props.value, value, id);
  assert.equal(field('localinfer-import-runtime').props.value, '');
  await field('localinfer-binding-import-inspect').props.onClick();
  assert.equal(action('data-binding-format').props['data-binding-format'], 'gguf');

  const runtime = { id: 'new-cpu', name: 'Pinned CPU', backendId: 'llamacpp', status: 'ready' };
  jobs[0] = { ...jobs[0], status: 'succeeded', registration: { status: 'ready', runtimeId: runtime.id } };
  api.data.runtimes.push(runtime);
  Object.assign(api.data.backends.find(({ id }) => id === 'llamacpp'), { availability: 'ready', defaultRuntimeId: runtime.id });
  await controller.refresh();
  assert.equal(field('localinfer-import-runtime').props.value, runtime.id);
  assert.equal(elements(view(), (node) => node.props['data-import-engine-setup']).length, 0);
  assert.equal(action('data-model-import-submit').props.disabled, false);
  await form().props.onSubmit({ preventDefault() {} });
  assert.deepEqual(writes('/models'), [{ action: 'create', model: {
    id: 'offline-gguf', name: '离线 GGUF', engineType: 'llamacpp', modelPath: '/weights/model.gguf',
    engineRuntimeId: runtime.id, launchProfile: 'engine-default', port: 20480, options: { 'ctx-size': 2048 }, env: {}, extraArgs: [],
  } }]);
  controller.dispose();
});

test('managed GGUF imports default to the advertised CPU profile and submit only entered overrides', async () => {
  const { controller, api, exports, React, render } = setup(ggufFixture());
  api.handlers.set('/models', () => reply({ ok: true, id: 'imported' }));
  await controller.refresh();
  const entry = { path: '/models/fixture.gguf', name: 'Fixture model' };
  const view = () => render(React.createElement(exports.ModelImport, { controller, state: controller.getSnapshot(), initialBackend: 'llamacpp', initialEntry: entry, close() {} }));
  const field = (id) => element(view(), (node) => node.props.id === id);
  const change = (id, value) => field(id).props.onChange({ target: { value } });
  const model = () => api.calls.filter((call) => call.path === '/models').at(-1).body.model;
  const submit = () => view().props.onSubmit({ preventDefault() {} });
  assert.equal(field(launchProfileField).props.value, 'cpu');
  assert.deepEqual(elements(field(launchProfileField), (node) => node.type === 'option').map((node) => strings(node)), ['CPU 起步', '引擎默认']);
  const option = 'localinfer-import-option-ctx-size';
  assert.equal(field(option).props.placeholder, '沿用启动配置');
  const portField = 'ninfer-path-importPort';
  assert.equal(field(portField).props.value, '');
  assert.equal(field(portField).props.placeholder, '留空自动分配');
  await submit();
  assert.equal(model().launchProfile, 'cpu');
  assert.equal(Object.hasOwn(model(), 'port'), false);
  assert.deepEqual(model().options, {});
  change(option, '6144');
  change(portField, '20480');
  change(launchProfileField, 'engine-default');
  await submit();
  assert.equal(model().launchProfile, 'engine-default');
  assert.equal(model().port, 20480);
  assert.deepEqual(model().options, { 'ctx-size': 6144 });
  change('localinfer-import-backend', 'avalon');
  assert.equal(field(launchProfileField).props.value, 'cpu');
  await submit();
  assert.equal(model().engineType, 'avalon');
  assert.equal(model().launchProfile, 'cpu');
  delete api.data.backends.find(({ id }) => id === 'avalon').launchProfiles;
  await controller.refresh();
  assert.equal(elements(view(), (node) => node.props.id === launchProfileField).length, 0);
  await submit();
  assert.equal(Object.hasOwn(model(), 'launchProfile'), false);
  const endpoint = { ...exports.makeModelImportDraft(ggufFixture(), 'llamacpp'), name: 'Existing service', connectMode: 'endpoint', baseUrl: 'https://example.test/v1', remoteModelId: 'fixture', launchProfile: 'cpu' };
  assert.equal(Object.hasOwn(exports.modelImportInput(endpoint, ggufFixture()), 'launchProfile'), false);
  controller.dispose();
});

test('applying GGUF launch history selects engine defaults and keeps its options exact', async () => {
  const { controller, api, exports, React, render } = setup(ggufFixture());
  const entry = { path: '/models/history.gguf', name: 'Historical model' };
  const options = { 'ctx-size': 16384, 'n-gpu-layers': 24, 'kv-unified': false };
  api.handlers.set('/bindings', () => reply({ backendId: 'llamacpp', modelPath: entry.path, engineRuntimeId: 'llama', options, source: 'command', canApply: true }));
  api.handlers.set('/models', () => reply({ ok: true, id: 'history-import' }));
  await controller.refresh();
  const view = () => render(React.createElement(exports.ModelImport, { controller, state: controller.getSnapshot(), initialBackend: 'llamacpp', initialEntry: entry, close() {} }));
  const field = (id) => element(view(), (node) => node.props.id === id);
  assert.equal(field(launchProfileField).props.value, 'cpu');
  field('localinfer-binding-import-history-input').props.onChange({ target: { value: '["llama-server", "-c", "16384", "-ngl", "24"]' } });
  await field('localinfer-binding-import-history-preview').props.onClick();
  field('localinfer-binding-import-history-apply').props.onClick();
  assert.equal(field(launchProfileField).props.value, 'engine-default');
  await view().props.onSubmit({ preventDefault() {} });
  const model = api.calls.find((call) => call.path === '/models').body.model;
  assert.equal(model.launchProfile, 'engine-default');
  assert.deepEqual(model.options, options);
  controller.dispose();
});

test('binding inspection schedules POSIX, Windows drive, and UNC paths', async () => {
  const { controller, api, exports, React, render, sandbox } = setup(ggufFixture());
  let effects = [], pending = [];
  React.useEffect = (effect) => { effects.push(effect); };
  sandbox.setTimeout = (run) => { pending.push(run); };
  sandbox.clearTimeout = () => {};
  api.handlers.set('/bindings', ({ path }) => reply({ path, backends: [], format: 'gguf' }));
  await controller.refresh();
  const paths = ['/models/demo.gguf', 'C:\\Models\\demo.gguf', 'D:/Models/demo.gguf', '\\\\server\\share\\demo.gguf'];
  for (const path of [...paths, 'C:relative.gguf', 'relative/demo.gguf']) {
    effects = [];
    pending = [];
    render(React.createElement(exports.ModelImport, { controller, state: controller.getSnapshot(), initialBackend: 'llamacpp', initialEntry: { path, name: 'Fixture model' }, close() {} }), path);
    for (const effect of effects) effect();
    for (const run of pending) await run();
  }
  assert.deepEqual(api.calls.filter((call) => call.path === '/bindings').map((call) => call.body.path), paths);
  controller.dispose();
});

test('offline archive installs review filenames and hashes and reject a stale start', async () => {
  const { controller, api, exports, React, render } = setup();
  const archiveNames = ['llama-linux.tar.gz', 'llama-runtime.tar.gz'];
  const assets = archiveNames.map((filename, index) => ({ filename, sha256: (index ? 'b' : 'a').repeat(64) }));
  const backends = [
    { id: 'llamacpp', name: 'llama.cpp', options: [{ id: 'llama-cpu', label: 'Pinned CPU release', method: 'install', source: 'archive', available: true, archiveNames }] },
    { id: 'ninfer', name: 'Ninfer', options: [] },
  ];
  api.handlers.set('/engine-setup', (body) => {
    if (!body) return reply({ catalog: { backends, mirrors: [] }, jobs: [] });
    if (body.action === 'plan') {
      const blocked = body.plan.archiveDir === '/archives/blocked';
      const reviewedAssets = body.plan.archiveDir ? assets : assets.map(asset => ({ ...asset, reuse: true }));
      return reply({ plan: { id: blocked ? 'blocked-archives' : 'reviewed-archives', canStart: !blocked, assets: reviewedAssets,
        steps: [{ id: 'verify', label: '校验本机归档' }], blockers: blocked ? ['缺少一个归档文件'] : [] } });
    }
    return reply({ job: { id: 'install-job', backendId: 'llamacpp', method: 'install', status: 'queued' } });
  });
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const field = (name) => element(view(), (node) => node.props.id === 'localinfer-setup-' + name);
  const change = (name, value) => field(name).props.onChange({ target: { value } });
  const plans = () => api.calls.filter((call) => call.path === '/engine-setup' && call.body).map((call) => call.body);
  element(view(), (node) => node.props.id === 'ninfer-tab-settings').props.onClick();
  await flush();
  assert.equal(strings(element(field('source'), (node) => node.props.value === 'archive')), '本机归档');
  change('source', 'archive');
  assert.deepEqual(elements(view(), (node) => node.props['data-archive-name']).map(strings), archiveNames);
  assert.equal(field('archive-dir').props.value, '');
  assert.equal(field('plan').props.disabled, true);
  change('archive-dir', 'relative/path');
  assert.equal(field('plan').props.disabled, true);
  await field('plan').props.onClick();
  assert.deepEqual(plans(), []);
  change('archive-dir', ' /archives/verified ');
  await field('plan').props.onClick();
  const expected = { backendId: 'llamacpp', method: 'install', source: 'archive', candidateId: 'llama-cpu', archiveDir: '/archives/verified' };
  assert.deepEqual(plans(), [{ action: 'plan', plan: expected }]);
  assert.deepEqual(elements(view(), (node) => node.props['data-archive-sha256']).map(strings), assets.map(({ sha256 }) => sha256));
  assert.match(strings(view()), /校验本机归档/);
  assert.equal(field('start').props.disabled, false);
  const staleStart = field('start').props.onClick;
  change('archive-dir', '');
  assert.equal(field('start').props.disabled, true);
  await staleStart();
  change('archive-dir', '/archives/blocked');
  assert.equal(field('start').props.disabled, true);
  assert.deepEqual(plans(), [{ action: 'plan', plan: expected }]);
  await field('plan').props.onClick();
  assert.match(strings(view()), /缺少一个归档文件/);
  assert.equal(field('start').props.disabled, true);
  change('archive-dir', '/archives/verified');
  await field('plan').props.onClick();
  await field('start').props.onClick();
  assert.deepEqual(plans(), [
    { action: 'plan', plan: expected },
    { action: 'plan', plan: { ...expected, archiveDir: '/archives/blocked' } },
    { action: 'plan', plan: expected },
    { action: 'start', planId: 'reviewed-archives', register: true },
  ]);
  change('method', 'compile');
  assert.equal(field('source').props.value, 'official');
  assert.equal(elements(field('source'), (node) => node.type === 'option' && node.props.value === 'archive').length, 0);
  change('method', 'install');
  change('source', 'archive');
  assert.equal(field('archive-dir').props.value, '');

  const option = backends[0].options[0];
  option.cachedArchiveNames = [archiveNames[0]];
  await controller.refreshEngineSetup(true);
  assert.equal(field('plan').props.disabled, true);
  assert.match(strings(view()), /llama-linux\.tar\.gz\s+· 已校验可复用.*llama-runtime\.tar\.gz\s+· 从本机目录补齐/);
  option.cachedArchiveNames = [...archiveNames];
  await controller.refreshEngineSetup(true);
  assert.equal(field('archive-dir').props.required, false);
  assert.equal(field('plan').props.disabled, false);
  await field('plan').props.onClick();
  const cachedInput = { ...expected };
  delete cachedInput.archiveDir;
  assert.deepEqual(plans().at(-1), { action: 'plan', plan: cachedInput });
  assert.equal(field('start').props.disabled, false);
  const cachedStart = field('start').props.onClick;
  const reviewedCount = plans().length;
  option.cachedArchiveNames = [archiveNames[0]];
  await controller.refreshEngineSetup(true);
  assert.equal(field('start').props.disabled, true);
  await cachedStart();
  assert.equal(plans().length, reviewedCount);
  change('backend', 'ninfer');
  assert.equal(field('source').props.value, 'official');
  assert.equal(elements(field('source'), (node) => node.type === 'option' && node.props.value === 'archive').length, 0);
  controller.dispose();
});

test('link download and workspace settings share the directory and discard stale download previews', async (t) => {
  const { controller, api, exports, React, render } = setup();
  const save = advertiseManagedDirectory(api);
  const url = 'https://huggingface.co/fixture/model';
  const firstPath = '/Volumes/Inference Library/LocalInfer';
  const nextPath = '\\\\fixture-server\\share\\LocalInfer';
  const sourcePlan = { id: 'download-review', files: [{ path: 'model.gguf', size: 100 }], filesTotal: 1, bytesTotal: 100 };
  let holdPreview = false, release, previewSignal;
  api.handlers.set('/model-downloads', (body, { signal }) => {
    if (!body) return reply({ jobs: [] });
    assert.equal(body.action, 'preview');
    const response = reply({ plan: { ...sourcePlan, destination: api.data.managedStorage.path + '/weights/snapshots' } });
    if (!holdPreview) return response;
    previewSignal = signal;
    return new Promise((resolve) => { release = () => resolve(response); });
  });
  await controller.refresh();
  const unwatch = controller.watchModelDownloads();
  t.after(() => { unwatch(); controller.dispose(); });
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const tab = (name) => element(view(), (node) => node.props.id === 'ninfer-tab-' + name).props.onClick();
  const folder = (context = 'model-download') => element(view(), (node) => node.props['data-managed-directory'] === context);
  const field = () => element(folder(), (node) => node.props.name === 'managedDirectory');
  const edit = (value) => field().props.onChange({ target: { value } });
  const submit = (form) => form.props.onSubmit({ preventDefault() {} });
  const preview = () => submit(element(view(), (node) => node.props['aria-label'] === '预览模型链接'));
  const downloadWrites = () => api.calls.filter((call) => call.path === '/model-downloads' && call.body);
  const button = (label) => element(view(), (node) => node.type === 'button' && strings(node) === label);
  button('链接下载').props.onClick();
  element(view(), (node) => node.props.name === 'url').props.onChange({ target: { value: url } });
  assert.match(strings(folder()), /请先填写并保存托管目录/);
  assert.equal(button('预览下载').props.disabled, true);
  await preview();
  assert.equal(downloadWrites().length, 0);

  edit('relative/folder');
  assert.equal(field().props['aria-invalid'], true);
  await submit(folder());
  assert.equal(api.calls.some((call) => call.path === '/settings'), false);
  edit(' ' + firstPath + ' ');
  api.handlers.set('/settings', () => reply({ error: { message: '目标目录没有写入权限' } }, 400));
  assert.equal(await submit(folder()), false);
  assert.match(strings(folder()), /目标目录没有写入权限/);
  assert.equal(button('预览下载').props.disabled, true);
  api.handlers.set('/settings', save);
  assert.equal(await submit(folder()), true);
  assert.deepEqual(api.calls.filter((call) => call.path === '/settings').at(-1).body, { managedDirectory: firstPath });
  assert.equal(downloadWrites().length, 0);
  await preview();
  assert.ok(strings(view()).includes(firstPath + '/weights/snapshots'));
  const staleStart = button('开始下载').props.onClick;

  tab('settings');
  const settingsField = () => element(folder('workspace-settings'), (node) => node.props.name === 'managedDirectory');
  assert.equal(settingsField().props.value, firstPath);
  settingsField().props.onChange({ target: { value: nextPath } });
  await submit(folder('workspace-settings'));
  assert.equal(settingsField().props.value, nextPath);
  assert.equal(controller.getSnapshot().modelDownloads.plan, null);
  assert.equal(await staleStart(), false);
  assert.equal(downloadWrites().length, 1);

  tab('parameters');
  if (!button('链接下载').props['aria-expanded']) button('链接下载').props.onClick();
  assert.equal(field().props.value, nextPath);
  holdPreview = true;
  const review = preview();
  edit(firstPath);
  await submit(folder());
  assert.equal(previewSignal.aborted, true);
  release();
  assert.equal(await review, false);
  assert.equal(controller.getSnapshot().modelDownloads.plan, null);
});

test('engine setup requires the managed directory for archives and local compilation, and allows verified local runtime import', async (t) => {
  const { controller, api, exports, React, render } = setup();
  advertiseManagedDirectory(api);
  t.after(() => controller.dispose());
  const local = { id: 'verified', method: 'install', source: 'local', available: true };
  const archive = { id: 'archive', method: 'install', source: 'archive', available: true, archiveNames: ['reviewed.tar.gz'] };
  const catalog = { mirrors: [], backends: [{ id: 'llamacpp', name: 'llama.cpp', options: [local, archive] }] };
  api.handlers.set('/engine-setup', (body) => {
    if (!body) return reply({ catalog, jobs: [] });
    if (body.action === 'plan') return reply({ plan: { id: `${body.plan.method}-${body.plan.source}`, canStart: true,
      packageRoot: body.plan.method === 'install' && body.plan.source === 'local' ? '/verified/runtime' : api.data.managedStorage.path + '/runtimes/reviewed' } });
    return reply({ job: { id: body.planId, status: 'queued' } });
  });
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const field = (id) => element(view(), (node) => node.props.id === id);
  const change = (id, value) => field(id).props.onChange({ target: { value } });
  const writes = () => api.calls.filter((call) => call.path === '/engine-setup' && call.body).map((call) => call.body);
  const plan = () => field('localinfer-setup-plan');
  const start = () => field('localinfer-setup-start');
  field('ninfer-tab-settings').props.onClick();
  await flush();
  assert.equal(plan().props.disabled, true);
  change('localinfer-setup-source', 'local');
  assert.equal(elements(view(), (node) => node.props['data-managed-directory'] === 'engine-setup').length, 0);
  await plan().props.onClick();
  await start().props.onClick();
  assert.deepEqual(writes().map((body) => body.action), ['plan', 'start']);

  change('localinfer-setup-source', 'archive');
  change('localinfer-setup-archive-dir', '/verified/archives');
  assert.equal(plan().props.disabled, true);
  const folder = () => element(view(), (node) => node.props['data-managed-directory'] === 'engine-setup');
  change('localinfer-managed-directory-engine-setup', 'D:/LocalInfer');
  await folder().props.onSubmit({ preventDefault() {} });
  await plan().props.onClick();
  assert.equal(writes().at(-1).plan.archiveDir, '/verified/archives');
  assert.ok(strings(view()).includes('D:/LocalInfer/runtimes/reviewed'));
  const staleStart = start().props.onClick;
  change('localinfer-managed-directory-engine-setup', '/new/LocalInfer');
  await folder().props.onSubmit({ preventDefault() {} });
  await staleStart();
  assert.equal(controller.getSnapshot().engineSetup.plan, null);
  assert.deepEqual(writes().map((body) => body.action), ['plan', 'start', 'plan']);

  change('localinfer-setup-method', 'compile');
  change('localinfer-setup-source', 'local');
  change('ninfer-path-sourcePath', '/checkout/llama');
  assert.equal(plan().props.disabled, false);
  api.data.managedStorage.path = '';
  await controller.refresh(true);
  assert.equal(plan().props.disabled, true);
});

test('source fetch and build use the saved directory and ignore a late plan after a path change', async (t) => {
  const { controller, api, exports, React, render } = setup(localinferFixture());
  advertiseManagedDirectory(api);
  const source = attachSourceBuilds(api);
  t.after(() => controller.dispose());
  await controller.refresh();
  await controller.refreshSources();
  const view = () => render(React.createElement(exports.SourceBuilds, { state: controller.getSnapshot(), controller }));
  const control = (name) => element(view(), (node) => node.props[name]);
  const draft = { backendId: 'ninfer', sourcePath: '/checkout/ninfer', revision: '', jobs: '1', accelerator: 'cpu', dependencyDirectory: '' };
  controller.editSourceDraft(draft);
  controller.editSourceFetchDraft({ revision: 'a'.repeat(40), sha256: 'b'.repeat(64) });
  assert.equal(control('data-source-plan').props.disabled, true);
  assert.equal(control('data-source-fetch').props.disabled, true);
  const submit = (form) => form.props.onSubmit({ preventDefault() {} });
  const plan = () => submit(element(view(), (node) => node.props['aria-label'] === '生成源码构建计划'));
  element(view(), (node) => node.props.name === 'managedDirectory').props.onChange({ target: { value: '/srv/managed' } });
  await submit(control('data-managed-directory'));
  assert.equal(source.writes.length, 0);
  await control('data-source-fetch').props.onClick();
  assert.deepEqual(source.writes.map((row) => row.action), ['fetch']);

  const handle = api.handlers.get('/source-builds/plan');
  let release;
  api.handlers.set('/source-builds/plan', (body) => new Promise((resolve) => { release = () => resolve(handle(body)); }));
  const review = plan();
  api.data.managedStorage.path = '/srv/other';
  await controller.refresh(true);
  release();
  await review;
  assert.equal(controller.getSnapshot().sourcePlan, null);
  assert.match(strings(view()), /托管目录已变更/);
  api.handlers.set('/source-builds/plan', handle);
  source.plan.isolationPrefix = '/srv/other/builds/fixture-plan';
  await plan();
  assert.ok(strings(view()).includes(source.plan.isolationPrefix));
  await control('data-source-start').props.onClick();
  assert.deepEqual(source.writes.map((row) => row.action), ['fetch', 'plan', 'plan', 'start']);
});
