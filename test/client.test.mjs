import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { createRecipeBook } from '../lib/recipes.js';
import { compactCatalog } from '../lib/studio-live.js';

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
    get componentName() { return active?.componentName; },
    createElement(type, props, ...children) { return { type, key: props?.key, props: { ...props, children: children.flat(Infinity) } }; },
    useSyncExternalStore(_subscribe, snapshot) { return snapshot(); },
    useMemo(compute) { return compute(); },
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
      active = fibers.get(key) || { values: [], index: 0, componentName: node.type.name };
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
function liveClient(t) {
  const data=fixture(), versions={jobs:0,preferences:0,catalog:0,nodes:0,runtime:0};
  data.revision=7;
  data.studioLive={instance:'host-1',features:{compact:true,events:true,jobs:true,incrementalLogs:true,deployments:true},versions};
  data.residentImpact=[];
  data.sharedModelSchemas=[data.schema];for(const row of data.models)row.schemaIndex=0;
  const api=backend(data), loaded=load();let stream;
  const controller=loaded.exports.createController({...api.runtime,randomUUID:()=> '11111111-1111-1111-1111-111111111111',
    EventSource:class {constructor(url){this.url=url;stream=this}close(){this.closed=true}}});
  t.after(()=>controller.dispose());
  const live={instance:'host-1',versions,revision:7,models:data.models.map(({id,status})=>({id,status})),jobs:[],runningCount:0,residentImpact:[]};
  for(const version of [-1,0,1,2,3])api.handlers.set('/status/live?instance=host-1&jobs='+version,()=>reply(live));
  api.handlers.set('/status/telemetry',()=>reply({hardware:{systemAvailableBytes:64},occupancy:{sampledAt:'now'}}));
  api.handlers.set('/status/nodes',()=>reply({nodes:[],cluster:{}}));
  return {api,controller,live,loaded,stream:()=>stream};
}

test('opening hardware during startup cannot publish a partial model catalog',async t=>{
  const {controller,api}=liveClient(t);
  const leave=controller.watchStudio();
  controller.navigate('hardware'); await flush();
  assert.equal(controller.getSnapshot().data,null);
  assert.equal(api.calls.length,0);
  controller.navigate('parameters');await controller.refresh();await flush();
  assert.equal(controller.getSnapshot().data.models.length,api.data.models.length);
  assert(!api.calls.some(call=>call.path==='/status/nodes'));
  leave();
});

test('dashboard opt-in pins the exact SSH registration, aliases are collapsed, hardware updates never repaint the whole studio',async t=>{
  const {api,controller,loaded}=liveClient(t);
  const oldKey='b'.repeat(24), newKey='a'.repeat(24);
  const node={id:'peer',kind:'ssh',enabled:true,name:'Second',resource:{telemetryId:oldKey}};
  const local={id:'local',kind:'local',name:'First',resource:{physicalNodeId:'machine-a'}};
  api.data.nodes=[local,node,{id:'url',kind:'endpoint',resource:{telemetryId:oldKey}}];
  api.data.studioLive.features.peerTelemetry=true;
  api.handlers.set('/status/nodes',()=>reply({nodes:api.data.nodes,cluster:api.data.cluster}));
  let alias=false;
  api.handlers.set('/status/telemetry?peer=peer%3A'+oldKey,()=>reply({occupancy:{},hardware:{physicalNodeId:'machine-a'},
    peers:alias?[]:[{nodeId:'peer',physicalNodeId:'machine-b',telemetryId:oldKey,hardware:{cpuUtilization:10}}],
    aliases:alias?[{nodeId:'peer',telemetryId:oldKey,aliasOf:'local'}]:[]}));
  await controller.refresh();const leave=controller.watchStudio();await flush();
  assert(!api.calls.some(call=>call.path.includes('peer=')));
  assert.equal(controller.setTelemetryPeers(['url']),false);
  assert.equal(controller.setTelemetryPeers(['peer','peer']),false);
  const snapshot=controller.getSnapshot();
  const visible=[{id:'peer',telemetryId:oldKey}];
  assert.equal(controller.setTelemetryPeers(['peer'],visible),true);await flush();
  assert.deepEqual(json(controller.getTelemetry().peerIds),['peer']);
  assert.strictEqual(controller.getSnapshot(),snapshot);
  assert.equal(controller.getTelemetry().peers[0].hardware.cpuUtilization,10);
  alias=true;await controller.refreshTelemetry();
  assert.deepEqual(json(controller.getTelemetry().peerIds),[]);
  const view=()=>loaded.render(loaded.React.createElement(loaded.exports.Studio,{controller}));
  assert.equal(elements(view(),el=>el.props['data-resource-host']).length,1);
  node.resource.telemetryId=newKey;await controller.refresh();await controller.refreshTelemetry();
  assert.equal(elements(view(),el=>el.props['data-resource-host']).length,2);
  assert.equal(controller.setTelemetryPeers(['peer'],visible),false,'a delayed click does not opt in to a replacement host');
  assert(!api.calls.some(call=>call.path.includes(newKey)));
  const calls=api.calls.length;leave();await controller.refreshTelemetry();assert.equal(api.calls.length,calls);
});

test('global task bar links to the correct target without launching, reconfiguring or replaying anything',async t=>{
  const {api,controller,loaded,live}=liveClient(t);
  api.data.studioLive.features.activities=true;
  live.activities=[{scope:'build',id:'own-1',backendId:'llamacpp',status:'running'},
    {scope:'download',id:'dl-1',repo:'owner/model',bytesDone:12,bytesTotal:120,status:'downloading'}];
  live.jobs=[{jobId:'model-1',id:'draft/2',scope:'model',operation:'start',status:'failed',label:'failed'}];
  for(const version of [-1,0])api.handlers.set('/status/live?instance=host-1&jobs='+version+'&activities=1',()=>reply(live));
  await controller.refresh();const leave=controller.watchStudio();await flush();controller.showTasks();
  const view=()=>loaded.render(loaded.React.createElement(loaded.exports.Studio,{controller}));
  const link=id=>element(view(),e=>e.props['data-task-link']===id).props.onClick();
  assert.match(strings(view()),/10%/);
  link('model-1'); assert.equal(controller.getSnapshot().view.id,'draft/2');
  assert.equal(controller.getSnapshot().view.section,'logs');assert.equal(controller.getSnapshot().tasksOpen,false);
  controller.showTasks(); link('download:dl-1');assert.equal(controller.getSnapshot().view.section,'downloads');
  controller.showTasks();link('build:own-1');assert.equal(controller.getSnapshot().view.section,'jobs');
  assert.equal(controller.getSnapshot().sourceSelectedId,'own-1');
  await flush();assert(!api.calls.some(x=>x.method==='POST'));leave();
});

test('live counters preserve dirty drafts and unrelated identities; hidden Studio drops the stream and background telemetry',async t=>{
  const {api,controller,live,stream}=liveClient(t);
  controller.start();await flush();
  assert.equal(stream(),undefined);
  const leave=controller.watchStudio();await flush();
  assert.match(stream().url,/\/events$/);
  assert.equal(controller.getTelemetry().hardware.systemAvailableBytes,64);
  assert.notEqual(controller.getSnapshot().data.hardware?.systemAvailableBytes,64);
  const data=controller.getSnapshot().data;
  assert.strictEqual(data.models[0].schema,data.models[1].schema);
  controller.edit('qwen',{port:'9411'});const before=controller.getSnapshot();
  live.models[0].inflight=1;await controller.refreshLive();
  const after=controller.getSnapshot();assert.equal(after.data.models[0].inflight,1);
  assert.strictEqual(after.drafts,before.drafts);assert.equal(after.drafts.qwen.value.port,'9411');
  assert.strictEqual(after.data.models[1],before.data.models[1]);
  assert.equal(api.calls.filter(r=>r.path==='/status').length,1);
  leave();assert(stream().closed);controller.dispose();assert.equal(api.timers.size,0);
});

test('async task receipt only reserves the requested model, never blocks another editor and never reports readiness on submit',async t=>{
  const {api,controller,live}=liveClient(t);await controller.refresh();
  let release;
  api.handlers.set('/operations',body=>new Promise(resolve=>{release=()=>{
    const job={...body,status:'queued',jobId:'job-1',label:'等待执行',startedAt:new Date().toISOString(),updatedAt:new Date().toISOString()};
    live.versions.jobs++;live.jobs=[job];resolve(reply({ok:true,job},202));
  }}));
  const submitted=controller.startModel('qwen');await flush();
  assert.equal(controller.getSnapshot().busy,null);assert(controller.busyFor('qwen'));assert.equal(controller.busyFor('draft/2'),null);
  assert.equal(await controller.startModel('qwen'),false);controller.select('draft/2');controller.edit('draft/2',{port:'9810'});release();
  assert.equal(await submitted,true);assert(controller.busyFor('qwen'));
  assert.equal(controller.getSnapshot().selectedId,'draft/2');
  assert.equal(controller.getSnapshot().data.models[0].status,'stopped');assert.equal(api.calls.filter(r=>r.path==='/operations').length,1);
  live.versions.jobs++;Object.assign(live.jobs[0],{status:'failed',error:{message:'预检失败'}});await controller.refreshLive();
  assert(!controller.busyFor('qwen'));assert.equal(controller.getSnapshot().jobs[0].status,'failed');
  assert.equal(controller.getSnapshot().drafts['draft/2'].value.port,'9810');
});

test('sidebar still adopts a changed default while the full Studio is hidden, without initiating a launch',async t=>{
  const {api,controller,live}=liveClient(t);
  const row=api.data.models[0];row.launchAuto=true;
  row.launchPreference={identity:'qwen',revision:'old',last:{mode:'manual'}};
  api.handlers.set('/launch/preferences',()=>reply({revision:7,models:{qwen:{identity:'qwen',revision:'new',default:{mode:'auto'}}}}));
  await controller.refresh();live.versions.preferences++;live.models[0].inflight=1;await controller.refreshLive();
  const current=controller.getSnapshot().data.models[0];
  assert.equal(current.inflight,1);assert.equal(current.launchPreference.default.mode,'auto');assert.equal(api.calls.some(c=>c.method==='POST'),false);
});

test('live log deltas append and reset, and a stable cursor does not rerender an unchanged log',async t=>{
  const {api,controller}=liveClient(t);await controller.refresh();
  const path='/logs?model=qwen&delta=1&after=';
  const get=(before,after,logs,reset=false)=>api.handlers.set(path+before+'&remote=',()=>reply({reset,cursor:after,logs}));
  get('','first',['hello'],true);await controller.refreshLogs('qwen');get('first','second',['again']);await controller.refreshLogs('qwen');
  const logs=controller.getSnapshot().logs.qwen;assert.deepEqual(json(logs),['hello','again']);
  get('second','second',[]);await controller.refreshLogs('qwen');assert.strictEqual(controller.getSnapshot().logs.qwen,logs);
  get('second','third',['only'],true);await controller.refreshLogs('qwen');assert.deepEqual(json(controller.getSnapshot().logs.qwen),['only']);
});

test('single model mode requires explicit confirmation of the actual survivor, and rejects changed residents',async t=>{
  const {api,controller,live}=liveClient(t);
  const residents=[{id:'qwen',startedAt:'first'},{id:'other',startedAt:'second'}];
  api.data.residentImpact=residents;await controller.refresh();
  assert.equal(controller.setMultiModel(false),false);const review=controller.getSnapshot().modeReview;
  assert.deepEqual(json(review.residents),residents);assert.equal(api.calls.filter(c=>c.path==='/settings').length,0);
  live.residentImpact=[...residents].reverse();await controller.refreshLive();assert.equal(controller.confirmModeChange(review),false);
  assert.equal(api.calls.filter(c=>c.path==='/settings').length,0);controller.setMultiModel(false);
  await controller.confirmModeChange(controller.getSnapshot().modeReview);
  assert.deepEqual(api.calls.find(c=>c.path==='/settings').body,{multiModel:false,expectedResidents:live.residentImpact});
});
function flatten(node) {
  if (node == null) return [];
  if (Array.isArray(node)) return node.flatMap(flatten);
  if (typeof node !== 'object') return [node];
  return [node, ...flatten(node.props?.children)];
}
function strings(node) { return flatten(node).filter((item) => typeof item === 'string' || typeof item === 'number').join(' '); }
function elements(node, predicate) { return flatten(node).filter((item) => item && typeof item === 'object' && predicate(item)); }
function element(node, predicate) { const result = elements(node, predicate)[0]; assert.ok(result, 'expected element in tree'); return result; }

function unique(tree, key, value) {
  const matches = elements(tree, node => node.props[key] === value);
  assert.equal(matches.length, 1, `expected one ${key}=${value}`);
  return matches[0];
}

// Follow the same navigation controls as the Studio. Switching pages must mount
// the advertised panel; an unrelated widget with the right label isn't enough.
function tab(view, id) {
  const button = unique(view(), 'id', id);
  assert.equal(button.props.role, 'tab');
  assert.ok(!button.props.disabled, `${id} should be enabled`);
  button.props.onClick();
  const tree = view();
  const active = unique(tree, 'id', id);
  assert.equal(active.props['aria-selected'], true);
  assert.ok(active.props['aria-controls'], `${id} should name its active panel`);
  const pane = unique(tree, 'id', active.props['aria-controls']);
  assert.equal(pane.props.role, 'tabpanel');
  assert.equal(pane.props['aria-labelledby'], id);
  return pane;
}

function settingsPage(view, section) {
  tab(view, 'ninfer-tab-settings');
  return tab(view, 'li-settings-' + section);
}

function enginePage(view, section) {
  tab(view, 'ninfer-tab-engines');
  return tab(view, 'li-engine-' + section);
}

function openCard(view, id) {
  const card = unique(view(), 'data-model-id', id);
  const button = unique(card, 'className', 'ninfer-model-select');
  assert.equal(button.type, 'button');
  assert.ok(!button.props.disabled);
  assert.equal(button.props['aria-label'], strings(button));
  button.props.onClick();
  const detail = view();
  assert.ok(unique(detail, 'data-model-detail', id));
  assert.equal(unique(detail, 'id', 'li-detail-parameters').props['aria-selected'], true);
  assert.equal(elements(detail, node => node.props['data-model-id']).length, 0);
  return detail;
}

function backToLibrary(view) {
  unique(view(), 'data-back-library', true).props.onClick();
  const tree = view();
  assert.equal(unique(tree, 'id', 'ninfer-tab-parameters').props['aria-selected'], true);
  assert.equal(elements(tree, node => node.props.className === 'localinfer-model-workspace').length, 0);
  return tree;
}

function deploymentRecords(view, id) {
  unique(view(), 'data-open-deployment', id).props.onClick();
  unique(view(), 'data-multi-detail', 'records').props.onClick();
  const tree = view();
  unique(tree, 'data-deployment-id', id);
  return tree;
}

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

test('structured node health errors are confined to the nodes section and stay renderable', async () => {
  const data = fixture();
  data.nodes = [{ id: 'spark-b', name: '远端 TensorFold Spark', kind: 'ssh', health: { status: 'offline', error: { code: 'SSH_AGENT_FAILURE', message: '远端状态读取失败' } }, models: [], capabilities: {} }];
  const { controller, exports, React, render } = setup(data);
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  assert.equal(elements(view(), node => node.props.className === 'ninfer-node-error').length, 0);
  tab(view, 'ninfer-tab-deployments');
  unique(view(), 'data-multi-section', 'nodes').props.onClick();
  const tree = view();
  assert.ok(element(tree, (node) => node.props.className === 'ninfer-studio'));
  const error = element(unique(tree, 'data-multi-node', 'spark-b'), node => node.props.className === 'ninfer-node-error');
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

test('model catalogs and the model workspace use two columns until the panel narrows to 680px', async () => {
  const css = await readFile(new URL('../lib/style.css', import.meta.url), 'utf8');
  const grids = [...css.matchAll(/\.ninfer-models\s*\{([^}]+)\}/g)];
  assert.equal(grids.length, 1, 'there should be one base catalog grid');
  assert.match(grids[0][1], /display:\s*grid/);
  assert.match(grids[0][1], /grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\)/);
  assert.match(css, /\.ninfer-models\.is-scrollable\s*\{[^}]+overflow-y:\s*auto/);
  const workspaceRules = [...css.matchAll(/\.localinfer-model-workspace\s*\{([^}]+)\}/g)].map(([, rule]) => rule);
  const workspaceColumns = workspaceRules.flatMap(rule => rule.match(/grid-template-columns:\s*[^;]+/g) ?? []);
  assert.deepEqual(workspaceColumns, ['grid-template-columns: repeat(2, minmax(0, 1fr))', 'grid-template-columns: minmax(0, 1fr)']);
  assert.match(css, /@container\s*\(max-width:\s*680px\)\s*\{\s*\.ninfer-models,\s*\.localinfer-model-workspace\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)/);
  assert.match(workspaceRules[0], /align-items:\s*stretch/);
  assert.match(css, /\.localinfer-launch\s*\{[^}]*min-width:\s*0;/);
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
  openCard(view, 'qwen');
  tab(view, 'li-detail-logs');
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

test('test and log panes mount only the task, share a host-aware picker, and never launch on selection', async t => {
  const data = catalogFixture();
  data.nodes = [{ id: 'worker', kind: 'ssh', name: 'Worker', host: 'compute.example' }];
  Object.assign(data.models[1], { nodeId: 'worker', remoteManaged: true, available: true, status: 'stopped' });
  data.models.push({ ...data.models[0], id: 'cluster', deploymentId: 'cluster' });
  data.settings.hiddenBackends = ['llamacpp'];
  const { controller, api, React, render, exports } = setup(data);
  t.after(() => controller.dispose());
  await controller.refresh();
  const guarded = { ...controller, busyFor: id => id === 'draft/2' };
  const view = () => render(React.createElement(exports.Studio, { controller: guarded }));
  const field = id => element(view(), node => node.props.id === id);
  const choose = value => field('ninfer-task-model').props.onChange({ target: { value } });
  controller.edit('qwen', { port: '9080' });
  openCard(view, 'qwen');
  for (const task of ['test', 'logs']) {
    const pane = tab(view, 'li-detail-' + task);
    assert.equal(pane.props.id, 'li-detail-pane-' + task);
    assert.equal(elements(pane, node => node.props['data-model-id'] || node.props.id === 'localinfer-catalog-grid' ||
      /^(localinfer-model-workspace|ninfer-nodes|ninfer-hardware|ninfer-model-section|localinfer-launch|localinfer-resources)$/.test(node.props.className)).length, 0);
    assert.doesNotMatch(strings(pane), /扫描模型库|--threads|NVIDIA GB10/);
    assert.equal(elements(view(), node => node.props.className === 'localinfer-model-workspace').length, 1);
    const picker = field('ninfer-task-model');
    assert.deepEqual(elements(picker, node => node.type === 'option').map(row => row.props.value), ['qwen', 'draft/2']);
    assert.match(strings(picker), /本机.*Worker.*compute\.example/);
    choose('draft/2');
    assert.equal(field('ninfer-task-model').props.value, 'draft/2');
    assert.equal(controller.getSnapshot().selectedId, 'draft/2');
    assert.equal(unique(view(), 'data-task-action', 'start').props.disabled, true);
    choose('qwen');
    const start = unique(view(), 'data-task-action', 'start');
    assert.equal(start.props.disabled, false);
    assert.equal(strings(start), '保存并加载');
  }
  backToLibrary(view);
  assert.equal(controller.getSnapshot().drafts.qwen.value.port, '9080');
  assert.equal(api.calls.some(call => call.method === 'POST'), false);
});

test('task actions distinguish the pending host from the registered service and surface SSH readiness failures', async t => {
  const data = fixture();
  Object.assign(data.models[0], { connectMode: 'endpoint', baseUrl: 'https://first.example/v1', remoteModelId: 'first' });
  Object.assign(data.models[1], { remoteManaged: true, nodeId: 'worker', error: { message: 'SSH fixture offline' } });
  const { controller, api, React, render, exports } = setup(data);
  t.after(() => controller.dispose());
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const field = id => element(view(), node => node.props.id === id);
  controller.edit('qwen', { baseUrl: 'https://second.example/v1', remoteModelId: 'second' });
  openCard(view, 'qwen');
  tab(view, 'li-detail-logs');
  assert.match(strings(field('ninfer-task-model')), /first\.example/);
  const start = element(view(), node => node.props['data-task-action'] === 'start');
  assert.match(strings(field(start.props['aria-describedby'])), /手动启动将使用.*second\.example.*second/);
  field('ninfer-task-model').props.onChange({ target: { value: 'draft/2' } });
  assert.match(strings(element(view(), node => node.props.role === 'alert')), /SSH fixture offline/);
  assert.equal(api.calls.some(call => call.method === 'POST'), false);
});

test('a task preset only launches after explicit Start and required draft confirmation', async t => {
  const data = localinferFixture(), id = 'llamacpp-profile';
  const preset = { name: 'Fast', updatedAt: '2026-12-18T08:00:00.000Z' };
  data.models.find(model => model.id === id).launchPresets = [preset];
  const { controller, api, React, render, exports } = setup(data);
  t.after(() => controller.dispose());
  api.handlers.set('/launch', () => reply({ ok: true, id, status: 'starting' }));
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const field = (key, value) => element(view(), node => node.props[key] === value);
  openCard(view, 'qwen');
  tab(view, 'li-detail-test');
  field('id', 'ninfer-task-model').props.onChange({ target: { value: id } });
  controller.edit(id, { port: '9054' });
  field('data-preset-switch', id).props.onChange({ target: { value: preset.name } });
  tab(view, 'li-detail-logs');
  assert.equal(field('data-preset-switch', id).props.value, preset.name);
  assert.equal(api.calls.some(call => call.method === 'POST'), false);
  await field('data-task-action', 'start').props.onClick();
  assert.equal(api.calls.some(call => call.method === 'POST'), false);
  await field('data-preset-start-confirm', id).props.onClick();
  assert.deepEqual(api.calls.filter(call => call.method === 'POST').map(call => call.body), [{ id, action: 'start-preset', ...preset }]);
  assert.equal(controller.getSnapshot().drafts[id].value.port, '9054');
});

test('Studio and the active log pane each own their watcher and release it on unmount', async t => {
  const { controller, React, render, exports } = setup();
  t.after(() => controller.dispose());
  await controller.refresh();
  const active = new Set();
  const watch = key => { active.add(key); return () => active.delete(key); };
  const observed = { ...controller, watchStudio: () => watch('studio'), watchLogs: id => watch('logs:' + id) };
  const hooks = { Studio: new Set() };
  React.useEffect = (effect, deps) => {
    if (deps?.[0] === observed && React.componentName === 'Studio' && deps.length === 1) hooks.Studio.add(effect);
    if (deps?.[0] === observed && React.componentName === 'Logs') hooks.Logs = effect;
  };
  const view = () => render(React.createElement(exports.Studio, { controller: observed }));
  controller.openModel('qwen');
  unique(view(), 'id', 'li-detail-logs').props.onClick();
  assert.equal(hooks.Logs, undefined);
  const cleanup = [...hooks.Studio].map(effect => effect());
  assert.deepEqual([...active], ['studio']);
  view();
  const closeLogs = hooks.Logs(); assert.deepEqual([...active], ['studio', 'logs:qwen']);
  closeLogs(); assert.deepEqual([...active], ['studio']);
  for (const leave of cleanup.reverse()) leave();
  assert.equal(active.size, 0);
});

test('an import remount restores editable local inputs without credentials or an endpoint approval', async t => {
  const { controller, React, render, exports, api } = setup();
  t.after(() => controller.dispose());
  await controller.refresh();
  const importDraft = { current: null };
  const draft = { ...exports.makeModelImportDraft(api.data, 'ninfer'), name: 'safe name', modelPath: '/fixture/model',
    apiKey: 'secret-fixture', baseUrl: 'https://secret-fixture@example.invalid', remoteModelId: 'private-model',
    options: { threads: '24', 'api-key': 'secret-fixture', 'hf-token': 'secret-fixture' } };
  let save;
  React.useEffect = (effect, deps) => { if (deps?.includes(importDraft)) save = effect; };
  const form = savedDraft => React.createElement(exports.ModelImport, { controller, state: controller.getSnapshot(), initialBackend: 'ninfer', importDraft, savedDraft });
  render(form(draft), 'first'); save();
  assert.doesNotMatch(JSON.stringify(importDraft.current), /secret-fixture|private-model/);
  assert.deepEqual(json(importDraft.current.options), { threads: '24' });
  const reopened = render(form(), 'reopened');
  assert.equal(element(reopened, node => node.props.name === 'importName').props.value, draft.name);
  assert.equal(element(reopened, node => node.props.name === 'importModelPath').props.value, draft.modelPath);
  assert.equal(api.calls.some(call => call.method === 'POST'), false);
});

test('empty and stale model routes cannot run a task on a missing or different model and recover via the library', async t => {
  const data = fixture(); data.models = [];
  const { controller, api, React, render, exports } = setup(data);
  t.after(() => controller.dispose());
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const field = id => element(view(), node => node.props.id === id);
  for (const task of ['test', 'logs']) {
    assert.equal(controller.openModel('qwen', task), false);
    assert.equal(field('ninfer-tab-parameters').props['aria-selected'], true);
    assert.match(strings(unique(view(), 'data-localinfer-empty', 'workspace')), /导入模型/);
    assert.match(strings(field('ninfer-tab-deployments')), /多机部署/);
    assert.equal(elements(view(), node => node.props.id === 'ninfer-task-model' || node.props['data-task-action']).length, 0);
  }
  api.data.models = [{ ...fixture().models[0], id: 'cluster', deploymentId: 'cluster' }];
  await controller.refresh(true);
  const empty = unique(view(), 'data-localinfer-empty', 'workspace');
  assert.match(strings(empty), /导入模型.*多机部署/);
  element(empty, node => node.type === 'button' && strings(node) === '多机部署').props.onClick();
  assert.equal(field('ninfer-tab-deployments').props['aria-selected'], true);
  tab(view, 'ninfer-tab-parameters');
  for (const task of ['test', 'logs']) {
    api.data.models = fixture().models;
    await controller.refresh(true);
    openCard(view, 'draft/2');
    tab(view, 'li-detail-' + task);
    assert.equal(field('ninfer-task-model').props.value, 'draft/2');
    api.data.models.pop();
    await controller.refresh(true);
    assert.match(strings(view()), /该配置已移除或已隐藏/);
    assert.equal(elements(view(), node => node.props.id === 'ninfer-prompt' || node.props.id === 'ninfer-task-model' || node.props['data-task-action']).length, 0);
    backToLibrary(view);
  }
  openCard(view, 'qwen');
  tab(view, 'li-detail-test');
  assert.equal(field('ninfer-task-model').props.value, 'qwen');
  assert.equal(element(view(), node => node.type === 'button' && strings(node) === '发送测试').props.disabled, true);
  assert.equal(api.calls.some(call => call.method === 'POST'), false);
});

test('test requests enforce 1–32768 and retain the submitted prompt and result only for their binding', async t => {
  const data = fixture();
  Object.assign(data.models[0], { status: 'running', launchPreference: { identity: 'original', revision: 'r1' } });
  const { controller, api, React, render, exports } = setup(data);
  t.after(() => controller.dispose());
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const field = id => element(view(), node => node.props.id === id);
  const change = (id, value) => field(id).props.onChange({ target: { value } });
  const send = () => element(view(), node => node.type === 'button' && strings(node) === '发送测试');
  const responses = () => elements(view(), node => node.props['data-test-result']);
  openCard(view, 'qwen');
  tab(view, 'li-detail-test');
  const tokens = 'ninfer-test-max-tokens';
  assert.equal(field(tokens).props.min, 1); assert.equal(field(tokens).props.max, 32768);
  change('ninfer-prompt', '  checked request  ');
  for (const value of ['0', '0.5', '32769', '']) {
    change(tokens, value);
    assert.equal(send().props.disabled, true);
    assert.match(strings(field('ninfer-test-hint')), /1–32768/);
    assert.equal(await controller.test('qwen', 'bad request', value), false);
  }
  assert.equal(api.calls.some(call => call.path === '/test'), false);
  change(tokens, '32768'); assert.equal(send().props.disabled, false);
  await send().props.onClick();
  assert.deepEqual(api.calls.find(call => call.path === '/test').body, { id: 'qwen', prompt: 'checked request', maxTokens: 32768 });
  assert.match(strings(responses()), /模型输出.*Qwen3 30B.*你好，来自本地模型/);
  change('ninfer-prompt', 'unsent draft'); change(tokens, '1');
  tab(view, 'li-detail-logs'); tab(view, 'li-detail-test');
  assert.equal(field('ninfer-prompt').props.value, 'unsent draft'); assert.equal(field(tokens).props.value, '1');
  assert.match(strings(responses()), /上次成功的结果.*32768.*checked request/);
  change('ninfer-task-model', 'draft/2');
  assert.equal(responses().length, 0); assert.notEqual(field('ninfer-prompt').props.value, 'unsent draft');
  change('ninfer-task-model', 'qwen');
  assert.equal(field('ninfer-prompt').props.value, 'unsent draft'); assert.equal(responses().length, 1);
  api.data.models[0].launchPreference.identity = 'different-target';
  await controller.refresh(true);
  assert.equal(responses().length, 0); assert.notEqual(field('ninfer-prompt').props.value, 'unsent draft');
  assert.equal(api.calls.filter(call => call.method === 'POST').length, 1);
});

test('logs stop following when scrolled back and copy matches separately from the complete buffer', async t => {
  const { controller, api, React, render, exports, sandbox } = setup();
  t.after(() => controller.dispose());
  const copied = [], logs = ['First MATCH', 'other', 'last match'];
  sandbox.navigator = { clipboard: { writeText(value) { copied.push(value); } } };
  api.handlers.set('/logs?model=qwen', () => reply({ logs }));
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  openCard(view, 'qwen');
  const filter = () => element(view(), node => node.props['aria-label'] === '筛选日志');
  const content = () => element(view(), node => node.props['aria-label'] === '日志内容');
  const copy = scope => element(view(), node => node.props['data-log-copy'] === scope);
  const toggle = title => element(element(view(), node => node.type === 'label' && strings(node) === title), node => node.props.type === 'checkbox');
  tab(view, 'li-detail-logs'); await controller.refreshLogs('qwen');
  filter().props.onChange({ target: { value: ' mAtch ' } });
  toggle('自动换行').props.onChange({ target: { checked: true } });
  content().props.onScroll({ currentTarget: { scrollHeight: 800, clientHeight: 300, scrollTop: 499 } });
  assert.equal(toggle('跟随最新').props.checked, true);
  content().props.onScroll({ currentTarget: { scrollHeight: 800, clientHeight: 300, scrollTop: 50 } });
  logs.push('new'); await controller.refreshLogs('qwen'); tab(view, 'li-detail-test'); tab(view, 'li-detail-logs');
  assert.equal(toggle('跟随最新').props.checked, false);
  assert.equal(toggle('自动换行').props.checked, true);
  assert.equal(filter().props.value, ' mAtch ');
  assert.equal(strings(content()), 'First MATCH\nlast match');
  await copy('filtered').props.onClick(); await copy('all').props.onClick();
  assert.deepEqual(copied, ['First MATCH\nlast match', logs.join('\n')]);
  filter().props.onChange({ target: { value: 'missing' } });
  assert.equal(copy('filtered').props.disabled, true); assert.equal(copy('all').props.disabled, false);
  element(view(), node => node.type === 'button' && strings(node) === '回到最新并跟随').props.onClick();
  assert.equal(toggle('跟随最新').props.checked, true);
  assert.equal(api.calls.some(call => call.method === 'POST'), false);
});

test('sidebar announces manual saves, honors selected locks and keeps Refresh status distinct from retrying a mutation', async t => {
  const data = fixture();
  Object.assign(data.models[1], { connectMode: 'endpoint', baseUrl: 'https://example.invalid', remoteModelId: 'visible', status: 'stopped' });
  const { controller, api, React, render, exports } = setup(data);
  t.after(() => controller.dispose());
  await controller.refresh();
  const guarded = { ...controller, busyFor: id => id === 'qwen' };
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const opened = [];
  const quick = wide => element(render(React.createElement(exports.QuickAction, { controller: guarded, wide,
    open() { opened.push(controller.getSnapshot().view.id); } })),
    node => node.props.className === 'ninfer-quick-button');
  const review = async id => {
    const collapsed = quick(false);
    assert.equal(collapsed.props['aria-label'], '打开本地推理面板');
    assert.equal(collapsed.props.title, '打开本地推理面板');
    assert.ok(!collapsed.props.disabled);
    await collapsed.props.onClick();
    assert.ok(unique(view(), 'data-model-detail', id));
    assert.equal(api.calls.some(call => call.method === 'POST'), false);
    backToLibrary(view);
  };
  controller.edit('qwen', { port: '9000' });
  assert.equal(quick(true).props['aria-label'], '保存并加载 Qwen3 30B');
  assert.equal(quick(true).props.disabled, true);
  await review('qwen');
  assert.equal(controller.getSnapshot().drafts.qwen.value.port, '9000');
  controller.select('draft/2');
  assert.equal(quick(true).props['aria-label'], '连接服务 草稿模型');
  await review('draft/2');
  controller.edit('draft/2', { remoteModelId: 'new-id' });
  assert.equal(quick(true).props['aria-label'], '保存并连接 草稿模型');
  assert.equal(strings(quick(true)), '保存并连接'); assert.equal(quick(true).props.disabled, false);
  await review('draft/2');
  assert.equal(controller.getSnapshot().drafts['draft/2'].value.remoteModelId, 'new-id');
  assert.deepEqual(opened, ['qwen', 'draft/2', 'draft/2']);
  assert.equal(api.calls.some(call => call.method === 'POST'), false);
  controller.select('qwen');
  api.handlers.set('/configure', () => reply({ error: { message: '配置错误' } }, 409));
  assert.equal(await controller.save('qwen'), false);
  const alert = element(view(), node => node.props.className === 'ninfer-notice ninfer-notice--error');
  assert.match(strings(alert), /配置错误.*刷新状态/); assert.doesNotMatch(strings(alert), /重试/);
  await element(alert, node => node.type === 'button' && strings(node) === '刷新状态').props.onClick();
  assert.equal(api.calls.filter(call => call.method === 'POST').length, 1);
  assert.match(strings(element(view(), node => node.type === 'footer')), /状态更新于/);
});

test('collapsed footer opens preset and script reviews without launching or silently saving', async t => {
  const data = localinferFixture(), id = 'llamacpp-profile';
  const preset = { name: 'Fixture', updatedAt: '2026-12-18T06:01:00.000Z' };
  const script = '/isolated/llama-server -m /models/llamacpp';
  Object.assign(data.models.find(model => model.id === id), { launchPresets: [preset], launchScript: script });
  const { controller, api, React, render, exports } = setup(data);
  t.after(() => controller.dispose());
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  let opens = 0;
  const review = async () => {
    const footer = render(React.createElement(exports.QuickAction, { controller, wide: false, open() { opens++; } }));
    const button = unique(footer, 'className', 'ninfer-quick-button');
    assert.equal(button.props['aria-label'], '打开本地推理面板');
    assert.ok(!button.props.disabled);
    await button.props.onClick();
    assert.ok(unique(view(), 'data-model-detail', id));
    assert.equal(api.calls.some(call => call.method === 'POST'), false);
  };
  controller.select(id);
  await controller.selectCardPreset(id, false, preset);
  await review();
  assert.equal(unique(view(), 'data-preset-switch', id).props.value, preset.name);
  await controller.selectCardPreset(id, false, { mode: 'manual' });
  assert.equal(unique(view(), 'data-preset-switch', id).props.value, '');
  tab(view, 'li-detail-script');
  const edited = script + ' --threads 12';
  unique(view(), 'id', 'localinfer-launch-argv').props.onChange({ target: { value: edited } });
  backToLibrary(view);
  await review();
  assert.equal(unique(tab(view, 'li-detail-script'), 'id', 'localinfer-launch-argv').props.value, edited);
  assert.equal(opens, 2);
  assert.equal(api.calls.some(call => call.method === 'POST'), false);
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
    const chineseView = openCard(view, 'qwen');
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
    assert.equal(unique(englishView, 'className', 'li-global-resources').props['aria-label'], 'Resource overview');
    assert.match(strings(englishView), /Model resource budget/);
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
  let tree = tab(view, 'ninfer-tab-hardware');
  assert.match(strings(tree), /NVIDIA GB10/);
  assert.match(strings(tree), /128 GiB/);
  tab(view, 'ninfer-tab-parameters');
  tree = openCard(view, 'qwen');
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
  controller.openModel('qwen');
  let tree = render(React.createElement(exports.Studio, { controller }));
  const option = element(tree, (node) => node.props.className === 'ninfer-parameter' && strings(node).includes('--max-context'));
  assert.equal(elements(option, (node) => node.type === 'input' && node.props.type === 'range').length, 1);
  assert.equal(elements(option, (node) => node.type === 'input' && node.props.type === 'number').length, 1);
  element(option, (node) => node.type === 'button' && strings(node) === '4M').props.onClick();
  assert.equal(exports.buildPatch(controller.getSnapshot().drafts.qwen.value, data.schema).options['max-context'], 4194304);
  tree = render(React.createElement(exports.Studio, { controller }));
  const group = element(tree, (node) => node.type === 'details' && node.props['aria-label'] === '常用参数');
  assert.equal(group.props.open, true);
  assert.ok(unique(group,'id','ninfer-option-max-context'));
  assert.ok(unique(group,'id','ninfer-option-max-concurrency'));
  assert.equal(unique(tree,'data-parameter-group','模型与上下文').props.open,false);
  controller.dispose();
});

test('every backend parameter is reachable once: only common opens initially and expanding all does not edit the draft',async t=>{
  const {backendSchemas}=await import('../lib/backends.js');
  const schemas=backendSchemas();
  for (const [type,catalog] of Object.entries(schemas)) {
    if(type==='openai-compatible')continue;
    const data=fixture(), target=data.models[0];
    Object.assign(target,{engineType:type,options:{},engineExists:true});
    data.schemas=schemas;
    const {controller,api,exports,React,render}=setup(data);t.after(()=>controller.dispose());
    await controller.refresh();controller.openModel(target.id);
    const view=()=>render(React.createElement(exports.Studio,{controller}));
    const before=controller.getSnapshot().drafts.qwen;
    const groups=tree=>elements(tree,n=>n.props['data-parameter-group']);
    const visual=tree=>elements(tree,n=>n.props['data-option-key']);
    const page=view();const initial=groups(page).filter(item=>item.props.open);
    assert.deepEqual(initial.map(n=>n.props['data-parameter-group']),['常用参数'],type);
    const frequent=visual(initial[0]).map(n=>n.props['data-option-key']);
    assert(frequent.length>0 && frequent.length<=8,type);
    if (type==='llamacpp')assert.deepEqual(frequent,['ctx-size','parallel','n-predict','temp','top-p','top-k','min-p','n-gpu-layers']);
    assert.equal(groups(page).some(item=>item.props.open && item.props['data-parameter-group']!=='常用参数'),false);
    unique(page,'data-parameter-display','all').props.onClick();
    const all=view(); assert.ok(groups(all).every(n=>n.props.open));
    const rows=visual(all);
    assert.deepEqual(rows.map(n=>n.props['data-option-key']).sort(),catalog.map(row=>row.key).sort(),type);
    for (const row of rows) {
      const key=row.props['data-option-key'];
      const input=unique(row,'id','ninfer-option-'+encodeURIComponent(key));
      assert(['input','select','textarea'].includes(input.type),`${type}: ${key}`);
      if (!row.props['data-managed']) assert.ok(!input.props.readOnly,`${type}: ${key}`);
    }
    unique(all,'data-parameter-display','none').props.onClick();assert(groups(view()).every(n=>!n.props.open));
    unique(view(),'data-parameter-display','common').props.onClick();assert.deepEqual(groups(view()).filter(n=>n.props.open).map(n=>n.props['data-parameter-group']),['常用参数']);
    assert.strictEqual(controller.getSnapshot().drafts.qwen,before);
    assert(!api.calls.some(r=>r.method==='POST'));
  }
});

test('filtered schema, default runtime extras and unsaved resets share a lossless editor through selection and collapse',async t=>{
  const {backendSchemas}=await import('../lib/backends.js');
  const data=fixture();data.schemas=backendSchemas();
  const fields=data.schemas.llamacpp;
  const excluded=new Set(['mmap','mlock','no-mmap','direct-io','no-direct-io','defrag-thold','fit-unified-limit','fit-device-limit','fim-qwen-1']);
  const supported=fields.filter(field=>!excluded.has(field.key));
  const model=data.models[0];
  Object.assign(model,{engineType:'llamacpp',engineExists:true,schema:supported,resolvedRuntime:{id:'default-gguf'},
    options:{temp:0.6,'top-k':20,'memory-limit':'0020','future-count':3,'future-switch':false}});
  data.runtimes=[{id:'default-gguf',backendId:'llamacpp',status:'ready',flags:[...supported.map(row=>row.key),'memory-limit','extra-scale','extra-optional'],parameterExtras:[
    {key:'memory-limit',type:'number'},{key:'extra-scale',type:'number',step:0.1},{key:'extra-optional',type:'string',flexible:true},{key:'temp',type:'string'}]}];
  const {controller,api,React,render,exports}=setup(data);t.after(()=>controller.dispose());
  await controller.refresh();controller.openModel(model.id);
  const view=()=>render(React.createElement(exports.Studio,{controller}));
  const by=(attr,key)=>unique(view(),attr,key);
  const edit=(key,value)=>by('id','ninfer-option-'+key).props.onChange({target:{value}});
  const find=value=>by('aria-label','搜索引擎参数').props.onChange({target:{value}});
  const group=name=>by('data-parameter-group',name);
  assert.equal(group('当前运行时未报告').props.open,false);
  find('--no_mmap');assert.ok(group('当前运行时未报告').props.open);assert.equal(by('id','ninfer-option-no-mmap').type,'select');
  find('温度');assert.ok(by('id','ninfer-option-temp'));find('');
  assert.equal(group('当前运行时未报告').props.open,false);
  find('extra-scale');edit('extra-scale','0.25');find('future-count');edit('future-count','8');
  assert.equal(by('id','ninfer-option-future-count').props.type,'number');
  find('extra-optional');element(by('data-option-key','extra-optional'),n=>n.props.type==='checkbox').props.onChange({target:{checked:true}});
  find('future-switch');unique(by('data-option-key','future-switch'),'className','ninfer-field-reset').props.onClick();
  find('');edit('temp','0.6');edit('top-k','0');
  const only=element(view(),n=>n.type==='button'&&strings(n)==='仅看修改（5）');only.props.onClick();
  assert.deepEqual(elements(view(),n=>n.props['data-option-key']).map(n=>n.props['data-option-key']).sort(),['extra-optional','extra-scale','future-count','future-switch','top-k'].sort());
  by('data-parameter-display','common').props.onClick();
  assert.ok(await controller.save('qwen'));
  const posts=api.calls.filter(row=>row.method==='POST');assert.deepEqual(posts.map(r=>r.path),['/configure']);
  assert.deepEqual(posts[0].body.patch.options,{temp:0.6,'top-k':0,'memory-limit':'0020','extra-scale':0.25,'extra-optional':true,'future-count':8});
});

test('CLI spelling aliases share the same numeric value and reset without creating duplicate arguments',async t=>{
  const data=fixture();data.schemas=(await import('../lib/backends.js')).backendSchemas();
  Object.assign(data.models[0],{engineType:'llamacpp',engineRuntimeId:'r',options:{'n-gpu-layers':0,temp:0.5,'n-predict':256,'optional-mode':true}});
  data.runtimes=[{id:'r',status:'ready',backendId:'llamacpp',parameterExtras:[{key:'optional-mode',type:'string',flexible:true}]}];
  const {controller,api,exports,React,render}=setup(data);t.after(()=>controller.dispose());
  await controller.refresh();controller.openModel('qwen');
  const view=()=>render(React.createElement(exports.Studio,{controller}));
  const field=k=>unique(view(),'id','ninfer-option-'+k);
  unique(view(),'data-parameter-display','all').props.onClick();
  for(const [alias,key,value] of [['gpu-layers','n-gpu-layers','32'],['predict','n-predict','8192'],['temperature','temp','0.75']]) {
    field(alias).props.onChange({target:{value}});
    assert.equal(field(key).props.value,value);assert.equal(field(alias).props.value,value);
    assert(!Object.hasOwn(controller.getSnapshot().drafts.qwen.value.options,alias));
  }
  const row=unique(view(),'data-option-key','optional-mode');
  const bare=element(row,n=>n.props.type==='checkbox');assert.equal(bare.props.checked,true);
  bare.props.onChange({target:{checked:false}});field('optional-mode').props.onChange({target:{value:'0.125'}});
  assert.equal(await controller.save('qwen'),true);
  assert.deepEqual(api.calls.find(r=>r.path==='/configure').body.patch.options,{'n-gpu-layers':32,temp:0.75,'n-predict':8192,'optional-mode':'0.125'});
});

test('SSH editors expose the remote allowlist without binding local runtime extras or credentials',async t=>{
  const data=fixture();data.schemas=(await import('../lib/backends.js')).backendSchemas();
  Object.assign(data.models[0],{remoteManaged:true,nodeId:'peer',engineType:'llamacpp',options:{'ctx-size':8192},remoteTuningKeys:['ctx-size','top-p','temp','remote-feature']});
  const {controller,api,exports,React,render}=setup(data);t.after(()=>controller.dispose());
  await controller.refresh();controller.openModel('qwen');
  const view=()=>render(React.createElement(exports.Studio,{controller}));
  unique(view(),'data-parameter-display','all').props.onClick();
  assert.deepEqual(elements(view(),n=>n.props['data-option-key']).map(n=>n.props['data-option-key']).sort(),data.models[0].remoteTuningKeys.slice().sort());
  assert(!api.calls.some(row=>row.method==='POST'));
});

test('engine groups collapse by category and dynamic model catalogs are not limited to three entries', async () => {
  const data = fixture();
  for (let index = 0; index < 210; index++) data.schema.push({ key: 'dynamic-' + index, type: index % 2 ? 'boolean' : 'number', label: '动态参数 ' + index, group: '扩展分类 ' + index % 8 });
  for (let index = 0; index < 5; index++) data.models.push({ ...data.models[0], id: 'extra-' + index, name: '派生模型 ' + index, options: {} });
  const { controller, exports, React, render } = setup(data);
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  let tree = view();
  assert.equal(elements(tree, (node) => node.type === 'article' && String(node.props.className).includes('ninfer-model')).length, 7);
  tree = openCard(view, 'qwen');
  const groups = elements(tree, (node) => node.type === 'details' && String(node.props.className).includes('ninfer-parameter-group'));
  assert.ok(groups.length >= 8);
  assert.ok(groups.every((group) => group.props.open === false));
  assert.doesNotMatch(strings(tree), /--dynamic-209/);
  const group = () => element(view(), node => node.type === 'details' && node.props['aria-label'] === '扩展分类 1');
  group().props.onToggle({ currentTarget: { open: true } });
  assert.match(strings(view()), /--dynamic-209/);
  group().props.onToggle({ currentTarget: { open: false } });
  assert.doesNotMatch(strings(view()), /--dynamic-209/);
  element(view(), node => node.props['aria-label'] === '搜索引擎参数').props.onChange({ target: { value: '--dynamic-209' } });
  const result = view();
  assert.match(strings(result), /--dynamic-209/);
  assert.doesNotMatch(strings(result), /--dynamic-201/);
  assert.equal(element(result, node => node.props.id === 'ninfer-option-dynamic-209').type, 'select');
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
  controller.openModel('qwen');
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
  controller.navigate('deployments', 'nodes');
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
  controller.openModel('qwen');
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
  api.data.cluster.rpc.clientSupported = true; api.data.cluster.rpc.workerAvailable = false; await controller.refresh();
  assert.equal(controller.setRpcNode('qwen', 'missing-worker', true), false);
  assert.equal(controller.setRpcNode('qwen', 'spark-2', true), true);
  const draft = controller.getSnapshot().drafts.qwen.value;
  assert.equal(draft.enginePath, '/rpc/llama-server');
  assert.deepEqual(json(draft.rpcNodeIds), ['spark-2']);
  assert.equal(api.data.models[0].enginePath, '/benchmarked/llama-server', 'runtime selection remains a draft until save');
  controller.openModel('qwen');
  const tree = render(React.createElement(exports.Studio, { controller }));
  const resource = element(tree, (node) => node.props['aria-label'] === 'RPC 节点独立容量');
  assert.match(strings(resource), /分片用量待测/);
  assert.equal(elements(resource, node => node.props['data-budget-node']).length, 2);
  assert.match(strings(unique(resource, 'data-budget-node', 'local')), /128 GiB/);
  assert.match(strings(unique(resource, 'data-budget-node', 'spark-2')), /64 GiB/);
  assert.equal(elements(resource, node => node.props['data-resource-ring'] === 'observed').length, 0);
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
  controller.navigate('deployments', 'nodes');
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
  controller.openModel('qwen');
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

test('backend filters never change selection and model detail restores both drafts across the full GGUF catalog', async () => {
  const { controller, api, exports, React, render } = setup(catalogFixture()); await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  controller.edit('qwen', { port: '9555' }); let tree = view();
  assert.equal(elements(tree, (node) => node.type === 'article' && String(node.props.className).split(' ').includes('ninfer-model')).length, 44);
  assert.equal(elements(tree, node => node.props['data-model-backend'] === 'ninfer').length, 2);
  element(tree, (node) => node.props['data-model-category'] === 'llamacpp').props.onClick(); tree = view();
  assert.equal(elements(tree, (node) => node.type === 'article' && node.props['data-model-backend'] === 'llamacpp').length, 42);
  assert.match(strings(tree), /GGUF 41/);
  assert.equal(controller.getSnapshot().selectedId, 'qwen');
  openCard(view, 'gguf-41');
  controller.edit('gguf-41', { port: '9666' }); tree = backToLibrary(view);
  element(tree, (node) => node.props['data-model-category'] === 'ninfer').props.onClick();
  assert.equal(controller.getSnapshot().selectedId, 'gguf-41');
  openCard(view, 'qwen');
  assert.equal(controller.getSnapshot().selectedId, 'qwen'); assert.equal(controller.getSnapshot().drafts.qwen.value.port, '9555');
  tree = backToLibrary(view); element(tree, (node) => node.props['data-model-category'] === 'llamacpp').props.onClick();
  assert.equal(controller.getSnapshot().selectedId, 'qwen');
  openCard(view, 'gguf-41');
  assert.equal(controller.getSnapshot().selectedId, 'gguf-41'); assert.equal(controller.getSnapshot().drafts['gguf-41'].value.port, '9666');
  tree = backToLibrary(view); element(tree, (node) => node.props['aria-label'] === '搜索模型库').props.onChange({ target: { value: 'model-41.gguf' } }); tree = view();
  assert.equal(elements(tree, (node) => node.type === 'article' && node.props['data-model-backend'] === 'llamacpp').length, 1);
  assert.ok(!api.calls.some((call) => call.method === 'POST')); controller.dispose();
});

test('full library separates drafts, projectors, unknown sidecars and incomplete shard groups', async () => {
  const data = catalogFixture(); const { controller, exports, React, render } = setup(data); await controller.refresh();
  assert.equal(exports.libraryEntries(data.library, 'all', '').length, 48);
  assert.equal(exports.libraryEntries(data.library, 'incomplete', '').length, 2, 'unknown JSON sidecars are not missing shard errors');
  assert.equal(exports.libraryEntries(data.library, 'draft', '').length, 1);
  const view = () => render(React.createElement(exports.Studio, { controller }));
  let tree = view(); unique(tree, 'data-library-open', 'files').props.onClick(); tree = view();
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
  const { controller, exports, React, render } = setup(data); await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  let tree = enginePage(view, 'runtimes');
  assert.match(strings(tree), /CUDA 未报告/); assert.doesNotMatch(strings(tree), /仅CPU|GPU 已验证/);
  const registered = element(tree, (node) => node.props.className === 'ninfer-runtime-item' && strings(node).includes('自定义 A'));
  assert.equal(element(registered, (node) => node.type === 'button' && strings(node) === '移除登记').props.disabled, true);
  element(tree, (node) => node.type === 'button' && strings(node) === '导入运行时').props.onClick(); tree = view();
  assert.ok(element(tree, (node) => node.props.id === 'ninfer-runtime-json-env'));
  assert.equal(elements(tree, node => node.props.id === 'ninfer-json-env').length, 0);
  const ids = tree => elements(tree, node => typeof node.props.id === 'string').map(node => node.props.id);
  assert.equal(new Set(ids(tree)).size, ids(tree).length, 'runtime control IDs must be unique');
  tab(view, 'ninfer-tab-parameters');
  tree = openCard(view, 'gguf-0');
  assert.equal(elements(tree, node => node.props.id === 'ninfer-runtime-json-env').length, 0);
  assert.ok(element(tree, (node) => node.props.id === 'ninfer-json-env'));
  assert.ok(element(tree, (node) => node.props.id === 'ninfer-model-runtime'));
  assert.equal(new Set(ids(tree)).size, ids(tree).length, 'model control IDs must be unique');
  controller.dispose();
});

test('remote node models cannot bind a local registry runtime or claim its actual version', async () => {
  const data = catalogFixture(); Object.assign(data.models.find((model) => model.id === 'gguf-0'), { nodeId: 'remote', engineRuntimeId: 'run-a' });
  const { controller, exports, React, render } = setup(data); await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const profile = unique(view(), 'data-model-id', 'gguf-0');
  assert.match(strings(profile), /GGUF 0 llama\.cpp · remote 未加载/);
  assert.equal(element(profile, (node) => node.props.className === 'localinfer-remote-icon').props.title, '远端 · remote');
  assert.doesNotMatch(strings(profile), /远端运行时|自定义 A/);
  const tree = openCard(view, 'gguf-0');
  assert.equal(unique(tree, 'id', 'ninfer-model-runtime').props.disabled, true);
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
  controller.navigate('deployments', 'nodes');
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

test('deployment cards save an exit policy per recipe, refresh its revision and distinguish existing processes', async t => {
  const { controller, api, loaded: { exports, React, render } } = liveClient(t);
  const recipe = { id: 'recipe/1', name: 'Apricot', status: 'running', actions: ['stop'], stopWithPlugin: true, exitManaged: true, catalogRevision: 'r1' };
  const external = { ...recipe, id: 'external', name: 'Pear', exitManaged: false, stopWithPlugin: false };
  const data = { models: [recipe, external, { id: 'legacy', catalogRevision: 'r1' }] };
  api.handlers.set('/deployments/live', () => reply(data));
  api.handlers.set('/deployments/live?fresh=1', () => reply(data));
  let finish;
  api.handlers.set('/deployments', body => new Promise(resolve => {
    finish = revision => {
      Object.assign(recipe, { stopWithPlugin: body.stopWithPlugin, catalogRevision: revision });
      resolve(reply({ ok: true, id: recipe.id, stopWithPlugin: body.stopWithPlugin }));
    };
  }));
  await controller.refresh(); await controller.refreshDeployments();
  const view = () => render(React.createElement(exports.DeploymentsView, { controller, state: controller.getSnapshot() }));
  const card = id => unique(view(), 'data-deployment-id', id);
  const toggle = id => unique(card(id), 'data-deployment-exit-policy', id).props;
  const posts = () => api.calls.filter(call => call.method === 'POST').map(({ path, body }) => ({ path, body }));
  const first = toggle(recipe.id);
  assert.equal(first.role, 'switch'); assert.equal(first.checked, true); assert.equal(first.disabled, false);
  assert.equal(first['aria-checked'], true);
  assert.match(first['aria-label'], /随 DSH 或插件停止.*Apricot/);
  assert.match(strings(card(recipe.id)), /仅限本插件启动且身份匹配的实例.*GPU.*手动停止/);
  assert.equal(toggle(external.id).checked, false); assert.equal(toggle(external.id).disabled, false);
  assert.match(strings(card(external.id)), /从下次启动起.*不接管已有进程.*GPU/);
  assert.equal(elements(card('legacy'), node => node.props['data-deployment-exit-policy']).length, 0);
  const pending = first.onChange({ target: { checked: false } });
  assert.equal(toggle(recipe.id).disabled, true); assert.match(strings(card(recipe.id)), /保存中/);
  assert.equal(toggle(external.id).disabled, false);
  assert.equal(await first.onChange({ target: { checked: false } }), false);
  finish('r2'); assert.equal(await pending, true);
  assert.equal(toggle(recipe.id).checked, false); assert.equal(toggle(recipe.id).disabled, false);
  assert.equal(toggle(recipe.id)['aria-checked'], false);
  assert.match(strings(view()), /已保存.*Apricot/);
  assert.equal(await first.onChange({ target: { checked: false } }), false);
  assert.match(strings(card(recipe.id)), /部署配置已更新/);
  const next = toggle(recipe.id).onChange({ target: { checked: true } });
  finish('r3'); assert.equal(await next, true);
  assert.doesNotMatch(strings(card(recipe.id)), /部署配置已更新/);
  assert.deepEqual(posts(), [
    { path: '/deployments', body: { action: 'set-exit-policy', id: recipe.id, revision: 'r1', stopWithPlugin: false } },
    { path: '/deployments', body: { action: 'set-exit-policy', id: recipe.id, revision: 'r2', stopWithPlugin: true } },
  ]);
  unique(view(), 'data-open-deployment', recipe.id).props.onClick();
  const en = JSON.parse(await readFile(new URL('../lib/locale-en.json', import.meta.url), 'utf8'));
  api.handlers.set('/locale/en', () => reply(en)); await controller.setLanguage('en');
  assert.match(strings(card(recipe.id)), /Stop when DSH.*Only matching instances.*GPU.*saved immediately.*crash/);
  assert.equal(toggle(recipe.id).checked, true);
});

test('deployment exit controls reject unsupported or locked rows, mismatched receipts and revision conflicts', async t => {
  const { controller, api, exports, React, render } = setup();
  t.after(() => controller.dispose());
  const row = { id: 'recipe', status: 'running', stopWithPlugin: true, catalogRevision: 'r1' };
  const { data, writes } = attachDeployments(api, { models: [row] });
  const view = () => render(React.createElement(exports.DeploymentsView, { controller, state: controller.getSnapshot() }));
  const toggle = () => unique(view(), 'data-deployment-exit-policy', row.id).props;
  const change = () => controller.setDeploymentExitPolicy(row.id, 'r1', false);
  for (const patch of [{ actionsDisabled: true }, { catalogRevision: '' }, { launchJob: { status: 'starting' } }, { actionBlockers: [{ action: '*' }] }]) {
    data.models = [{ ...row, ...patch }]; await controller.refreshDeployments();
    assert.equal(toggle().disabled, true); assert.equal(await change(), false);
  }
  data.models = [{ ...row, stopWithPlugin: 'true' }]; await controller.refreshDeployments();
  assert.equal(elements(view(), node => node.props['data-deployment-exit-policy']).length, 0);
  assert.equal(await change(), false);
  data.models = [row]; data.stale = true; await controller.refreshDeployments();
  assert.equal(toggle().disabled, true); assert.equal(await change(), false);
  data.stale = false; await controller.refreshDeployments();
  assert.match(strings(view()), /从下次启动起.*不接管已有进程/);
  assert.equal(await controller.setDeploymentExitPolicy(row.id, 'r1', 'false'), false);
  assert.deepEqual(writes, []);
  for (const result of [{ id: 'other', stopWithPlugin: false }, { id: row.id }, { id: row.id, stopWithPlugin: true }]) {
    api.handlers.set('/deployments', body => reply(body ? { ok: true, ...result } : data));
    assert.equal(await change(), false); assert.equal(toggle().checked, true);
    assert.match(strings(view()), /服务未确认部署操作/);
  }
  row.catalogRevision = 'r2';
  api.handlers.set('/deployments', body => body ? reply({ error: { message: '部署登记冲突' } }, 409) : reply(data));
  assert.equal(await change(), false);
  assert.equal(controller.getSnapshot().deployments.models[0].catalogRevision, 'r2');
  assert.equal(toggle().checked, true); assert.equal(toggle().disabled, false);
  assert.match(strings(unique(view(), 'data-deployment-id', row.id)), /部署登记冲突/);
  assert.equal(controller.getSnapshot().deploymentNotice, '');
  row.actionsDisabled = row.exitPolicyEditable = row.exitManaged = true;
  row.controllerJob = {operation:'start'};
  row.actionBlockers = [{action:'*',code:'DEPLOYMENT_REFRESH_REQUIRED'}];
  await controller.refreshDeployments();
  assert.equal(toggle().disabled, false);
  api.handlers.set('/deployments', body => body ? reply({ok:true,id:row.id,stopWithPlugin:false}) : reply(data));
  assert.equal(await controller.setDeploymentExitPolicy(row.id,'r2',false),true);
  assert.equal(toggle().checked,false); assert.equal(toggle().disabled,true);
  assert.match(controller.getSnapshot().deploymentNotice,/退出后继续运行.*请刷新/);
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
  assert.match(strings(tree), /尚未提供多机部署 API/);
  assert.equal(elements(tree, (node) => node.props['data-deployment-action']).length, 0);
  assert.equal(elements(tree, (node) => node.type === 'progress' || node.props['data-deployment-plan'] || node.props['data-deployment-topology']).length, 0);
  assert.equal(api.calls.some((call) => call.method === 'POST'), false); assert.equal(controller.getSnapshot().error, '');
  controller.dispose();
});

test('the five primary pages share a single resource header without a sidebar or a model budget', async t => {
  const { controller, exports, React, render, api } = setup(localinferFixture());
  t.after(() => controller.dispose());
  attachDeployments(api);
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const pages = ['parameters', 'deployments', 'engines', 'hardware', 'settings'];
  assert.equal(unique(view(), 'id', 'ninfer-tab-parameters').props['aria-selected'], true);
  for (const page of pages) {
    tab(view, 'ninfer-tab-' + page);
    await flush();
    const tree = view();
    const tabs = elements(tree, node => node.props.role === 'tab' && node.props.id.startsWith('ninfer-tab-'));
    assert.deepEqual(tabs.map(node => node.props.id), pages.map(key => 'ninfer-tab-' + key));
    assert.deepEqual(tabs.filter(node => node.props['aria-selected']).map(node => node.props.id), ['ninfer-tab-' + page]);
    const header = elements(tree, node => String(node.props.className).split(' ').includes('li-global-resources'));
    assert.equal(header.length, 1);
    assert.equal(header[0].props['data-mode'], 'full');
    const pane = unique(tree, 'id', 'ninfer-pane-' + page);
    assert.ok(flatten(tree).indexOf(header[0]) < flatten(tree).indexOf(pane));
    assert.equal(elements(tree, node => node.type === 'aside' || node.props['data-budget-source'] ||
      node.props['data-resource-ring'] === 'estimate' || node.props.className === 'localinfer-model-workspace').length, 0);
    assert.equal(elements(tree, node => node.props.id === 'localinfer-catalog-grid').length, page === 'parameters' ? 1 : 0);
  }
  assert.equal(api.calls.some(call => call.method === 'POST'), false);
});

test('model detail mounts only the chosen section, with one model budget separate from host measurements', async t => {
  const data = localinferFixture(), id = 'llamacpp-profile';
  data.settings.pinnedModelIds = [id];
  data.resources = resourceFixture(data);
  data.models.find(model => model.id === id).launchScript = '/isolated/llama-server -m /models/llamacpp';
  const { controller, exports, React, render, api } = setup(data);
  t.after(() => controller.dispose());
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const sections = ['parameters', 'script', 'test', 'logs', 'files'];
  const detail = openCard(view, id);
  assert.deepEqual(elements(detail, node => node.props.role === 'tab' && node.props.id.startsWith('li-detail-')).map(node => node.props.id),
    sections.map(key => 'li-detail-' + key));
  for (const key of sections) {
    const pane = tab(view, 'li-detail-' + key);
    assert.equal(pane.props.id, 'li-detail-pane-' + key);
    const tree = view();
    assert.equal(controller.getSnapshot().selectedId, id);
    assert.equal(elements(tree, node => node.props.role === 'tabpanel' && node.props.id.startsWith('li-detail-pane-')).length, 1);
    assert.equal(elements(tree, node => ['localinfer-pinned-grid', 'localinfer-catalog-grid'].includes(node.props.id)).length, 0);
    assert.equal(elements(tree, node => node.props.id === 'ninfer-option-ctx-size').length, Number(key === 'parameters'));
    assert.equal(elements(tree, node => node.props.id === 'localinfer-launch-argv').length, Number(key === 'script'));
    assert.equal(elements(tree, node => node.props.id === 'ninfer-prompt').length, Number(key === 'test'));
    assert.equal(elements(tree, node => node.props['aria-label'] === '日志内容').length, Number(key === 'logs'));
    assert.equal(elements(tree, node => node.type === 'section' && node.props.className === 'li-model-files').length, Number(key === 'files'));
    const workspace = unique(tree, 'className', 'localinfer-model-workspace');
    const budget = unique(workspace, 'data-budget-source', 'manual');
    assert.equal(strings(unique(budget, 'className', 'localinfer-budget-total')), '29 GiB');
    assert.equal(elements(workspace, node => node.props['data-resource-ring'] === 'observed').length, 0);
    const host = unique(tree, 'data-resource-host', 'local');
    assert.equal(strings(unique(host, 'data-resource-ring', 'observed')), '50%');
    assert.equal(elements(host, node => node.props['data-budget-source'] || node.props['data-resource-ring'] === 'estimate').length, 0);
  }
  assert.equal(unique(backToLibrary(view), 'data-model-id', id).props['data-model-backend'], 'llamacpp');
  assert.equal(api.calls.some(call => call.method === 'POST'), false);
});

test('primary tabs support native Home, End and wrapping arrow navigation independently of sub-tabs', async () => {
  const { controller, exports, React, render, api } = setup(); attachDeployments(api); await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const tabs = () => elements(view(), node => node.props.role === 'tab' && node.props.id.startsWith('ninfer-tab-'));
  assert.equal(tabs()[0].props['aria-selected'], true);
  for (const [key, index, page] of [['End', 4, 'settings'], ['ArrowRight', 0, 'parameters'], ['ArrowLeft', 4, 'settings'], ['Home', 0, 'parameters']]) {
    let focused = -1, prevented = false;
    const active = tabs().filter(button => button.props.tabIndex === 0);
    assert.equal(active.length, 1);
    active[0].props.onKeyDown({ key, preventDefault() { prevented = true; }, currentTarget: { parentElement: { children: tabs().map((_button, i) => ({ focus() { focused = i; } })) } } });
    await flush();
    assert.equal(prevented, true); assert.equal(focused, index);
    assert.equal(unique(view(), 'id', 'ninfer-tab-' + page).props['aria-selected'], true);
    assert.equal(unique(view(), 'id', 'ninfer-pane-' + page).props['aria-labelledby'], 'ninfer-tab-' + page);
    assert.deepEqual(tabs().filter(button => button.props.tabIndex === 0).map(button => button.props.id), ['ninfer-tab-' + page]);
  }
  assert.equal(api.calls.some(call => call.method === 'POST'), false);
  controller.dispose();
});

test('deployment cards render real versions, node capacities, separate measured link speeds and backend-only capabilities', async () => {
  const { controller, api, exports, React, render } = setup(); attachDeployments(api);
  await controller.refreshDeployments();
  const view = () => render(React.createElement(exports.DeploymentsView, { controller, state: controller.getSnapshot() }));
  const tree = view();
  assert.match(strings(tree), /0 \/ 3 运行中/);
  assert.match(strings(tree), /仅 IPv6 · 禁止回退/); assert.match(strings(tree), /已下载 · 待验收/); assert.match(strings(tree), /部署受阻/);
  assert.match(strings(tree), /双机适配尚未验收/);
  const cards = element(tree, (node) => node.props.className === 'ninfer-deploy-models');
  const plan = element(tree, (node) => node.props['data-deployment-plan']);
  assert.equal(plan.type, 'details'); assert.ok(!plan.props.open);
  assert.ok(flatten(tree).indexOf(cards) < flatten(tree).indexOf(plan));
  assert.equal(elements(tree, node => node.props['data-deployment-topology'] || node.props['data-deployment-details']).length, 0);
  const glm = element(cards, (node) => node.props['data-deployment-id'] === 'glm/5.3');
  const actions = element(glm, (node) => node.props.className === 'ninfer-deploy-actions');
  assert.deepEqual(elements(actions, (node) => node.props['data-deployment-action']).map((node) => node.props['data-deployment-action']), ['pause']);
  assert.equal(element(actions, (node) => node.props['data-deployment-action'] === 'pause').props.disabled, false);
  unique(tree, 'data-multi-section', 'topology').props.onClick();
  const topology = element(view(), node => node.props['data-deployment-topology']);
  assert.equal(topology.type, 'details'); assert.equal(topology.props.open, true);
  assert.equal(elements(view(), node => node.props['data-deployment-id']).length, 0);
  assert.match(strings(topology), /121.69 GiB/); assert.match(strings(topology), /100 GiB/); assert.match(strings(topology), /3,400 GiB/);
  assert.match(strings(topology), /99.3 Gb\/s/); assert.match(strings(topology), /99.33 Gb\/s/); assert.match(strings(topology), /200 Gb\/s/);
  unique(view(), 'data-multi-section', 'plans').props.onClick();
  const deep = deploymentRecords(view, 'deepseek-exp');
  assert.match(strings(deep), /Engram 分层为实验方案/);
  element(deep, node => node.props['data-deployment-back']).props.onClick();
  const records = deploymentRecords(view, 'glm/5.3');
  const details = element(records, node => node.props['data-deployment-details']);
  assert.equal(details.type, 'section');
  assert.equal(details.props['aria-label'], '诊断与验收');
  assert.match(strings(details), /abcdef0123456789/); assert.match(strings(records), /backend-selected/); assert.match(strings(records), /65,536 tokens/);
  assert.equal(element(records, node => node.type === 'a' && strings(node).includes('GLM')).props.href, 'https://huggingface.co/example/GLM-5.3-Flash');
  assert.equal(element(details, (node) => node.props['data-deployment-action'] === 'start').props.disabled, true);
  for (const page of [tree, topology, deep, records]) {
    assert.doesNotMatch(strings(page), /400 Gb\/s|243.38 GiB|已部署/);
    assert.equal(elements(page, node => 'dangerouslySetInnerHTML' in node.props).length, 0);
  }
  element(records, node => node.props['data-deployment-back']).props.onClick();
  assert.equal(api.calls.some(call => call.method === 'POST'), false);
  unique(view(), 'data-deployment-action', 'pause').props.onClick(); await flush();
  assert.deepEqual(api.calls.find((call) => call.method === 'POST').body, { action: 'pause', id: 'glm/5.3' });
  controller.dispose();
});

test('download completion, readiness, checksum and runtime acceptance remain independent', async () => {
  const { controller, api, exports, React, render } = setup(); const { data } = attachDeployments(api);
  Object.assign(data.models[0], { status: 'ready', bytesDone: data.models[0].bytesTotal, sha256Verified: true, actions: ['test'] });
  await controller.refreshDeployments(); const view = () => render(React.createElement(exports.DeploymentsView, { controller, state: controller.getSnapshot() })); let tree = view();
  const card = () => element(tree, (node) => node.props['data-deployment-id'] === 'glm/5.3');
  tree = deploymentRecords(view, 'glm/5.3');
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
  assert.deepEqual(tabs.map((node) => node.props['data-model-category']), ['all', 'radiance', 'avalon', 'ninfer', 'llamacpp', 'basalt', 'sglang', 'vllm']);
  assert.equal(unique(tree, 'data-library-open', 'files').props['data-model-category'], undefined);
  assert.equal(elements(tree, n => n.props['data-model-filter'] === 'backend').length, 0);
  assert.match(strings(tabs.find((node) => node.props['data-model-category'] === 'ninfer')), /2/);
  controller.edit('qwen', { port: '9555' });
  element(tree, (node) => node.props['data-model-category'] === 'radiance').props.onClick(); tree = view();
  assert.equal(controller.getSnapshot().selectedId, 'qwen');
  assert.equal(elements(tree, (node) => node.props.className === 'ninfer-deployment').length, 0);
  assert.equal(elements(tree, node => node.props['data-model-id']).length, 0);
  await controller.refresh(); tree = view();
  assert.equal(unique(tree, 'data-model-category', 'radiance').props['aria-selected'], true, 'polling must keep an empty category selected');
  assert.match(strings(unique(tree, 'id', 'li-catalog-pane-radiance')), /此后端尚无模型/);
  assert.equal(elements(tree, node => node.props['data-model-id']).length, 0);
  element(tree, (node) => node.props['data-model-category'] === 'sglang').props.onClick(); tree = view();
  assert.equal(controller.getSnapshot().selectedId, 'qwen');
  assert.equal(elements(tree, (node) => node.props['data-model-backend'] === 'sglang').length, 1);
  tree = openCard(view, 'sglang-profile');
  assert.equal(controller.getSnapshot().selectedId, 'sglang-profile');
  assert.ok(element(tree, (node) => node.props.id === 'ninfer-option-tp-size'));
  assert.equal(elements(tree, (node) => node.props['aria-label'] === '启动时启用投机解码').length, 0);
  assert.equal(elements(tree, (node) => node.type === 'button' && strings(node).includes('准备推理产物')).length, 0);
  tree = backToLibrary(view);
  element(tree, (node) => node.props['data-model-category'] === 'ninfer').props.onClick();
  assert.equal(controller.getSnapshot().drafts.qwen.value.port, '9555');
  assert.equal(api.calls.some((call) => call.method === 'POST'), false); controller.dispose();
});

test('runtime forms use official Python modules and filter bindings by backend', async () => {
  const { controller, exports, React, render } = setup(localinferFixture()); await controller.refresh(); controller.openModel('sglang-profile');
  const view = () => render(React.createElement(exports.Studio, { controller })); let tree = view();
  const selector = element(tree, (node) => node.props.id === 'ninfer-model-runtime');
  assert.match(strings(selector), /SGLang Python/); assert.doesNotMatch(strings(selector), /Native llama|vLLM Python/);
  controller.edit('sglang-profile', { engineRuntimeId: 'llama' });
  assert.equal(exports.engineReady(controller.getSnapshot().data, controller.getSnapshot().data.models.find((row) => row.id === 'sglang-profile'), controller.getSnapshot().drafts['sglang-profile'].value), false);
  const input = exports.runtimeInput(exports.makeRuntimeDraft({ backendId: 'sglang', path: '/fixture/venv/bin/python', module: 'untrusted.module' }));
  assert.equal(input.backendId, 'sglang'); assert.equal(input.module, 'sglang.launch_server');
  tree = enginePage(view, 'runtimes');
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
  const view = () => render(React.createElement(exports.Studio, { controller })); let tree = openCard(view, 'external');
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
  assert.match(strings(tree), /可能重叠/); assert.equal(elements(tree, (node) => node.type === 'tbody').length, 1);

  const studio = () => render(React.createElement(exports.Studio, { controller }));
  const observed = unique(studio(), 'data-physical-pool', 'shared');
  assert.match(unique(observed, 'data-resource-ring', 'observed').props['aria-label'], /已用 64 GiB · 可用 64 GiB · 总量 128 GiB/);
  assert.doesNotMatch(strings(observed), /12 GiB|20 GiB|220 GiB|284 GiB|96 GiB/);
  unique(studio(), 'data-open-hardware', true).props.onClick();
  const attribution = () => unique(unique(studio(), 'id', 'ninfer-pane-hardware'), 'data-process-attribution', 'local');
  assert.equal(elements(attribution(), node => node.type === 'tbody').length, 0);
  attribution().props.onToggle({ currentTarget: { open: true } });
  assert.match(strings(attribution()), /Qwen3 30B.*12 GiB.*20 GiB.*fixture-process.*可能重叠/);
  assert.equal(elements(studio(), node => node.props['data-resource-ring'] === 'observed').length, 1);
  assert.equal(elements(studio(), node => node.props['data-budget-source']).length, 0);
  controller.dispose();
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

test('bundled recipes appear only when attached, prefill source drafts and never start a job', async t => {
  const { controller, api, exports, React, render } = setup(localinferFixture()), source = attachSourceBuilds(api);
  t.after(() => controller.dispose());
  const view = () => render(React.createElement(exports.Studio, { controller }));
  await controller.refresh();
  assert.equal(controller.navigate('engines','recipes'), false);
  assert.equal(elements(enginePage(view, 'build'), n => n.props.id === 'li-engine-recipes').length, 0);
  api.data.recipes = createRecipeBook().snapshot();
  const { pin } = api.data.recipes.builds.find(item => item.backendId === 'llamacpp');
  await controller.refresh(true);
  const tree = enginePage(view,'recipes');
  assert.equal(elements(tree, n => n.props['data-recipe-build']).length, 7);
  assert.match(strings(tree), /DeepSeek V4.1 Flash 1214.*未找到版本匹配/);
  assert.equal(elements(tree, n => n.props['data-recipe-target']).length, 0);
  assert.equal(unique(tree,'data-recipe-fill','llamacpp').props.onClick(),true);
  await controller.refreshSources();
  const snapshot = () => controller.getSnapshot();
  assert.equal(snapshot().view.section,'build');
  assert.equal(snapshot().sourceDraft.revision,pin.gitCommit);
  assert.equal(snapshot().sourceDraft.sourcePath,'');
  assert.equal(unique(view(),'id','ninfer-path-fetchSha256').props.value,pin.sha256);
  assert.equal(await controller.fetchSource({backendId:'llamacpp',revision:'a'.repeat(40),sha256:pin.sha256}),false);
  assert.match(strings(view()),/获取版本与构建版本不同/);
  const draft = { ...snapshot().sourceDraft, sourcePath:'/fixture/llama', dependencyDirectory:'/fixture/dep' };
  controller.editSourceDraft(draft);
  assert.deepEqual(source.writes, []);
  await controller.planSourceBuild(exports.sourceBuildInput(draft));
  assert.deepEqual(source.writes,[{action:'plan',backendId:'llamacpp',revision:pin.gitCommit,accelerator:'auto',jobs:2,sourcePath:'/fixture/llama',dependencyDirectory:'/fixture/dep'}]);
  const before = snapshot().sourcePlan;
  const choose = () => unique(view(),'data-recipe-fill','ninfer').props.onClick();
  assert.equal(controller.navigate('engines','recipes'),true);
  let focused = false;
  unique(view(),'data-recipe-fill','ninfer').props.onClick({currentTarget:{focus(){focused=true;}}});
  const cancel = element(view(),n=>n.type==='button' && n.props.autoFocus && n.props['aria-describedby']==='li-recipe-warning-ninfer');
  cancel.props.onClick();
  assert.equal(focused,true);
  assert.equal(elements(view(),n=>n.props['data-recipe-replace']).length,0);
  choose();
  const replace = () => unique(view(),'data-recipe-replace','ninfer').props.onClick;
  const stale = replace();
  assert.equal(snapshot().sourcePlan,before);
  assert.equal(snapshot().sourceDraft,draft);
  controller.editSourceDraft({...draft, jobs:'3'});
  assert.equal(stale(),false);
  choose();
  assert.equal(replace()(),true);
  assert.equal(snapshot().sourcePlan,null);
  assert.equal(snapshot().sourceDraft.backendId,'ninfer');
  assert.equal(snapshot().sourceDraft.accelerator,'cuda');
  assert.equal(snapshot().sourceDraft.dependencyDirectory,'');
  assert.equal(snapshot().sourceFetchDraft.sha256,'');
  controller.navigate('engines','recipes');
  choose();
  const old = replace(), prior = snapshot().sourceDraft;
  delete api.data.recipes;
  await controller.refresh(true);
  assert.equal(snapshot().view.section,'runtimes');
  assert.equal(old(),false);
  assert.equal(snapshot().sourceDraft,prior);
  assert.deepEqual(source.writes.map(item=>item.action),['plan']);
  assert.equal(api.calls.some(call=>call.path.startsWith('/deployments')),false);
});

test('a recipe draft accepts the explicitly requested source job, never matching history or a stale shortcut', async t => {
  const data = localinferFixture();
  data.recipes = createRecipeBook().snapshot();
  const { pin } = data.recipes.builds.find(item => item.backendId === 'llamacpp');
  data.recipes.deployments[0].targets = ['fixture-pair'];
  const { controller, api, exports, React, render } = setup(data), source = attachSourceBuilds(api);
  t.after(() => controller.dispose());
  source.jobs.push({id:'older-fetch', backendId:'llamacpp',type:'fetch',status:'succeeded',sourcePath:'/old/source',sourceManifest:{gitCommit:pin.gitCommit}});
  let fillPath;
  React.useEffect = effect => { if (React.componentName === 'SourceBuilds') fillPath = effect; };
  const view = () => render(React.createElement(exports.Studio, { controller }));
  await controller.refresh();
  const tree = enginePage(view,'recipes');
  const target = unique(tree,'data-recipe-target','fixture-pair').props.onClick;
  assert.equal(unique(tree,'data-recipe-fill','llamacpp').props.onClick(),true);
  assert.equal(target(),false);
  await controller.refreshSources();
  assert.equal(elements(view(),node=>node.props['data-engine-open-job']==='older-fetch').length,0);
  fillPath();
  assert.equal(controller.getSnapshot().sourceDraft.sourcePath,'');
  assert.equal(await controller.fetchSource({backendId:'llamacpp',revision:pin.gitCommit,sha256:pin.sha256}),true);
  Object.assign(source.jobs[0],{status:'succeeded',sourcePath:'/verified/source',sourceManifest:{gitCommit:pin.gitCommit}});
  await controller.refreshSources(true);
  view(); fillPath();
  assert.equal(controller.getSnapshot().sourceDraft.sourcePath,'/verified/source');
  assert.deepEqual(source.writes.map(item=>item.action),['fetch']);
  api.handlers.set('/deployments',()=>reply({models:[]}));
  assert.equal(unique(enginePage(view,'recipes'),'data-recipe-target','fixture-pair').props.onClick(),true);
  assert.equal(controller.getSnapshot().view.focusId,'fixture-pair');
  await controller.refreshDeployments();
  assert.equal(api.calls.some(call=>call.path.startsWith('/deployments') && call.body),false);
});

test('source form links to hardware, reviews exact commands and prevents starting changed or blocked plans', async () => {
  const { controller, api, exports, React, render } = setup(localinferFixture()), source = attachSourceBuilds(api); await controller.refresh(); await controller.refreshSources();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  let tree = enginePage(view, 'build');
  element(tree, node => node.props['data-engine-hardware']).props.onClick();
  assert.match(strings(unique(view(), 'id', 'ninfer-pane-hardware')), /Fixture CPU/);
  tree = enginePage(view, 'build');
  assert.match(strings(tree), /运行未验证/); assert.equal(elements(tree, (node) => node.props['data-source-start']).length, 0);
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
  enginePage(view, 'build'); await flush(); tree = view();
  element(tree, (node) => node.props.id === 'ninfer-path-buildSource').props.onChange({ target: { value: '/fixture/preserved' } }); tree = view();
  tab(view, 'ninfer-tab-parameters');
  assert.ok(unique(openCard(view, 'qwen'), 'id', 'ninfer-option-threads'));
  tree = enginePage(view, 'build');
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
  const view = () => render(React.createElement(exports.DeploymentsView, { controller, state: controller.getSnapshot() }));
  let tree = deploymentRecords(view, 'deepseek-exp');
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
  const tree = deploymentRecords(() => render(React.createElement(exports.DeploymentsView, { controller, state: controller.getSnapshot() })), 'glm/5.3');
  const runtime = element(tree, node => node.props['data-runtime-evidence']); assert.match(strings(runtime), /1.1.9/); assert.match(strings(runtime), /整模型验收尚未通过或未报告/); assert.doesNotMatch(strings(runtime), /验收通过|native0\.6/);
  const history = element(tree, node => node.props['data-deployment-history']); assert.match(strings(history), /历史验收通过/); assert.match(strings(history), /native0.6 rollback/); assert.match(strings(history), /2026\/10\/30/);
  assert.equal(element(tree, node => node.props['data-deployment-action'] === 'start').props.disabled, false, 'selected and bound current runtime may be explicitly started for acceptance'); controller.dispose();
});

test('production binding can become ready without relabeling historical benchmark as live', async () => {
  const { controller, api, exports, React, render } = setup(), { data } = attachDeployments(api, effectiveDeploymentsFixture()); await controller.refreshDeployments();
  Object.assign(data.models[2], { authority: { kind: 'production-bound', source: '/fixture/binding.json' }, runtime: { installed: true, selected: true, bindingStatus: 'bound', version: '1.0.2', wholeModelInferencePassed: false }, actionBlockers: [], actions: ['start'], live: { status: 'offline', checkedAt: '2026-11-16T05:00:00Z', endpointHealthy: false } }); await controller.refreshDeployments();
  const tree = deploymentRecords(() => render(React.createElement(exports.DeploymentsView, { controller, state: controller.getSnapshot() })), 'deepseek-exp');
  const deep = unique(tree, 'data-deployment-id', 'deepseek-exp');
  assert.equal(element(deep, node => node.props['data-deployment-action'] === 'start').props.disabled, false);
  assert.match(strings(deep), /生产绑定已就绪/); assert.match(strings(deep), /当前端点未在线/); assert.match(strings(deep), /历史基准已通过/); assert.match(strings(tree), /0 \/ 3 运行中/); controller.dispose();
});

test('qualified Mia serving inputs stay separate from an inaccessible raw download volume', async () => {
  const initial = effectiveDeploymentsFixture(); initial.models = [initial.models[2]]; const model = initial.models[0];
  Object.assign(model, { authority: { kind: 'production-bound', source: '/fixture/production-binding.json' }, runtime: { installed: true, selected: true, bindingStatus: 'bound', wholeModelInferencePassed: false }, actions: ['start'], actionBlockers: [], servingArtifacts: { localPresent: true, complete: true, missingCount: 0, checkedAt: '2026-11-16T05:00:00Z', rawSourceRequiredForServing: false, remoteVerification: 'required-at-start', source: '/fixture/prepared.json', verificationScope: 'accepted-record-digests-current-rank-index-kit-metadata-vision-engram' }, rawSourceArtifacts: { localPresent: false, complete: false, missingCount: 64, checkedAt: '2026-11-16T05:00:00Z', verifiedAt: '2026-11-10T00:00:00Z', verificationSource: '/fixture/raw-receipt.json' } });
  model.artifacts = model.servingArtifacts;
  const { controller, api, exports, React, render } = setup(); attachDeployments(api, initial); await controller.refreshDeployments();
  const tree = deploymentRecords(() => render(React.createElement(exports.DeploymentsView, { controller, state: controller.getSnapshot() })), 'deepseek-exp');
  const card = unique(tree, 'data-deployment-id', 'deepseek-exp');
  assert.match(strings(card), /当前服务输入完整/); const raw = element(card, node => node.props['data-raw-source-artifacts']); assert.match(strings(raw), /原始下载目录当前不可访问/); assert.match(strings(raw), /不可访问不表示文件已删除/); assert.match(strings(raw), /原始下载记录/); assert.match(strings(raw), /raw-receipt.json/);
  assert.equal(element(card, node => node.props['data-deployment-action'] === 'start').props.disabled, false);
  assert.match(strings(tree), /0 \/ 1 运行中/); assert.equal(api.calls.some(call => call.method === 'POST'), false); controller.dispose();
});

test('historical link measurements and small-file network exceptions carry their true scope', async () => {
  const initial = effectiveDeploymentsFixture(); initial.policy.smallFileIPv4Exception = { maxExclusiveOriginalFileBytes: 1000000000, normalTLSRequired: true };
  const { controller, api, exports, React, render } = setup(); attachDeployments(api, initial); await controller.refreshDeployments();
  const view = () => render(React.createElement(exports.DeploymentsView, { controller, state: controller.getSnapshot() }));
  assert.match(strings(view()), /权重 IPv6 · 小文件依授权/); assert.doesNotMatch(strings(view()), /仅 IPv6 · 禁止回退/);
  unique(view(), 'data-multi-section', 'topology').props.onClick();
  const tree = view();
  assert.match(strings(tree), /历史测量/); assert.match(strings(tree), /2026\/10\/29/); assert.match(strings(tree), /99.3 Gb\/s/); assert.match(strings(tree), /\/fixture\/old-link-test.json/);
  controller.dispose();
});

test('TensorFold endpoint profiles have their own category and never inherit Ninfer controls', async () => {
  const data = localinferFixture(); data.backends.push({ id: 'tensorfold', name: 'TensorFold', endpointOnly: true, supportedManagement: 'deployment', launchKind: 'unverified', parameters: [] });
  data.models.push({ id: 'tf-glm', name: 'GLM TensorFold TP2', backendId: 'tensorfold', engineType: 'ninfer', nodeId: 'tf-node', status: 'stopped', available: true, options: {}, env: {}, extraArgs: [] });
  const { controller, api, exports, React, render } = setup(data); await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller })); let tree = view();
  assert.equal(elements(tree, node => node.props['data-model-backend'] === 'ninfer').length, 2);
  element(tree, node => node.props['data-model-category'] === 'tensorfold').props.onClick(); tree = view();
  const card = element(tree, node => node.props['data-model-backend'] === 'tensorfold'); assert.match(strings(card), /TensorFold/); assert.doesNotMatch(strings(card), /启动时 ·|Ninfer/);
  tree = openCard(view, 'tf-glm');
  assert.equal(elements(tree, node => node.props['aria-label'] === '启动时启用投机解码').length, 0);
  const draft = exports.makeModelImportDraft(data, 'tensorfold'); assert.equal(draft.connectMode, 'endpoint'); draft.name = 'TF endpoint'; draft.connectMode = 'local'; draft.modelPath = '/fixture/model';
  assert.throws(() => exports.modelImportInput(draft, data), /仅支持连接已有服务/);
  enginePage(view, 'build'); await flush(); tree = view();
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
  const operations = elements(card, node => node.props['data-deployment-action']); assert.deepEqual(operations.map(node => node.props['data-deployment-action']), ['stop']); assert.equal(operations[0].props.disabled, false);
  assert.equal(strings(operations[0]), ''); assert.match(operations[0].props['aria-label'], /^停止并清理 /);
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
  const view = () => render(React.createElement(exports.Studio, { controller }));
  unique(view(), 'data-library-open', 'archived').props.onClick();
  const history = () => element(view(), node => node.props['data-archived-models']);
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
  const view = () => render(React.createElement(exports.Studio, { controller }));
  unique(view(), 'data-library-open', 'archived').props.onClick();
  const history = () => element(view(), node => node.props['data-archived-models']);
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
  assert.equal(strings(unique(card, 'className', 'ninfer-model-select')), 'Qwen3 30B');
  assert.match(strings(card), /未加载/);
  assert.equal(strings(unique(card, 'className', 'localinfer-model-brief')), 'Ninfer');
  assert.equal(elements(card, node => node.props['data-preset-switch'] === 'qwen').length, 0);
  assert.equal(element(card, (node) => node.props.className === 'ninfer-model-select').props['aria-label'], 'Qwen3 30B');
  const actions = element(card, (node) => node.props.className === 'localinfer-card-actions');
  const buttons = elements(actions, (node) => node.type === 'button');
  assert.equal(buttons.length, 3);
  assert.deepEqual(elements(card,n=>n.props['data-model-open']).map(n=>n.props['data-model-open']), ['parameters','logs']);
  assert.ok(unique(actions, 'data-model-quick-action', 'start'));
  assert.equal(unique(card, 'title', '置顶').props['aria-pressed'], false);
  for (const button of [unique(actions, 'data-card-more', 'qwen'), unique(card, 'title', '置顶')]) {
    assert.equal(element(button, (node) => node.type === 'svg').props['aria-hidden'], true);
  }
  assert.equal(elements(card, (node) => node.type === 'input').length, 0);
  assert.doesNotMatch(strings(card), /纳入计划/);
  assert.match(strings(unique(openCard(view, 'qwen'), 'className', 'ninfer-deployment')), /纳入计划/);
  backToLibrary(view);
  unique(view(),'data-card-more','qwen').props.onClick();
  assert.match(strings(unique(view(),'data-model-id','qwen')), /qwen-fixture/);
  await unique(view(), 'aria-label', '管理 Qwen3 30B 的模型权重文件').props.onClick();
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
  enginePage(view, 'runtimes');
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
  unique(view(),'data-card-more','qwen').props.onClick();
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

test('the script tab round-trips canonical argv, visual parameters, and a named preset across detail sections', async () => {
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
  await controller.refresh(); controller.openModel(id);
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const launch = () => element(view(), (node) => node.props.className === 'localinfer-launch');
  const field = (id) => element(view(), (node) => node.props.id === id);
  const button = (label) => element(launch(), (node) => node.type === 'button' && strings(node) === label);
  const workspace = element(view(), (node) => node.props.className === 'localinfer-model-workspace');
  assert.deepEqual(workspace.props.children.map((node) => node.props.className), ['ninfer-deployment', 'localinfer-resources']);
  const [, resources] = workspace.props.children;
  assert.ok(unique(resources, 'className', 'ninfer-resource-plan'));
  assert.equal(elements(workspace, node => node.props['data-resource-ring'] === 'observed').length, 0);
  const parameters = () => tab(view, 'li-detail-parameters');
  const script = () => tab(view, 'li-detail-script');
  assert.equal(elements(view(), node => node.props.className === 'localinfer-launch' || node.props.id === 'localinfer-launch-argv').length, 0);
  assert.equal(unique(script(), 'className', 'localinfer-launch').type, 'section');
  assert.equal(elements(view(), node => node.props.id === 'ninfer-option-ctx-size').length, 0);
  assert.equal(unique(launch(), 'id', 'localinfer-launch-argv').type, 'textarea');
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
  parameters();
  assert.equal(field('ninfer-option-ctx-size').props.value, '8192');
  script();
  assert.equal(field('localinfer-launch-argv').props.value, 'invalid draft');
  field('localinfer-launch-argv').props.onChange({ target: { value: typed } });
  assert.equal(await button('解析并同步参数').props.onClick(), true);
  parameters();
  assert.equal(field('ninfer-option-ctx-size').props.value, '16384');
  assert.equal(field('ninfer-path-engramPath').props.value, custom);
  assert.equal(Reflect.has(controller.getSnapshot().drafts[id].value.options, 'temporary'), false);
  const previews = () => api.calls.filter(call => call.path === '/launch' && call.body.action === 'preview');
  const beforeEdit = previews().length;
  field('ninfer-option-ctx-size').props.onChange({ target: { value: '32768' } });
  assert.equal(previews().length, beforeEdit);
  assert.equal([...api.timers.values()].some(timer => timer.delay === 250), false, 'no hidden script preview while editing parameters');
  const updated = command(32768, custom, ['--experimental', '1']);
  script(); await flush();
  assert.equal(previews().length, beforeEdit + 1);
  assert.equal(previews().at(-1).body.patch.options['ctx-size'], 32768);
  assert.equal(field('localinfer-launch-argv').props.value, updated);
  field('localinfer-preset-name').props.onChange({ target: { value: '长上下文' } });
  await button('保存预设').props.onClick();
  assert.equal(saved.script, updated);
  assert.deepEqual(saved.patch.extraArgs, ['--experimental', '1']);
  assert.equal(field('localinfer-preset-select').props.value, '长上下文');
  controller.discard(id);
  parameters();
  assert.equal(field('ninfer-option-ctx-size').props.value, '8192');
  script();
  field('localinfer-preset-select').props.onChange({ target: { value: '长上下文' } });
  assert.equal(button('恢复预设').props.disabled, false);
  assert.equal(await button('恢复预设').props.onClick(), true);
  assert.equal(field('localinfer-launch-argv').props.value, updated);
  parameters();
  assert.equal(field('ninfer-option-ctx-size').props.value, '32768');
  assert.equal(field('ninfer-path-engramPath').props.value, custom);
  assert.equal(await controller.startModel(id), true);
  const start = api.calls.find((call) => call.path === '/start');
  assert.equal(start.body.script, updated);
  assert.equal(start.body.patch.engramPath, custom);
  assert.equal(start.body.patch.options['ctx-size'], 32768);
  assert.equal(api.calls.some((call) => call.path === '/configure'), false);
  script();
  field('localinfer-preset-select').props.onChange({ target: { value: '长上下文' } });
  assert.equal(button('删除预设').props.disabled, false);
  await button('删除预设').props.onClick();
  assert.equal(api.calls.filter(r => r.body?.action === 'delete-preset').length, 0);
  api.data.models.find(row=>row.id===id).launchPresets[0].updatedAt = '2026-12-08T11:01:00Z';
  await controller.refresh(true);
  assert.match(strings(launch()), /预设已变化，请重新选择/);
  assert.equal(elements(launch(), node => node.type==='button' && strings(node)==='确认删除').length,0);
  field('localinfer-preset-select').props.onChange({target:{value:'长上下文'}});
  await button('删除预设').props.onClick();
  assert.equal(await button('确认删除').props.onClick(),true);
  assert.equal(api.calls.findLast(r => r.body?.action === 'delete-preset').body.updatedAt,'2026-12-08T11:01:00Z');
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
  await controller.refresh(); controller.openModel(id);
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const runtime = element(view(), (node) => node.props.id === 'ninfer-model-runtime');
  assert.match(strings(runtime), /Basalt CLI/);
  assert.doesNotMatch(strings(runtime), /Native llama/);
  element(view(), (node) => node.props.id === 'ninfer-path-engramPath').props.onChange({ target: { value: engram } });
  tab(view, 'li-detail-script'); await flush();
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

test('managed launch choice: auto preview never starts; pin, last selection and manual mode survive a new workspace', async t => {
  const data = localinferFixture(), id = 'llamacpp-profile', name = 'auto';
  const preset = {name, updatedAt:'2026-12-18T06:15:30.000Z'};
  const named = {mode:'preset',...preset};
  data.settings.pinnedModelIds = [id];
  Object.assign(data.models.find(row=>row.id===id), { launchAuto:true, launchPresets:[preset],
    launchPreference:{identity:'registered',revision:'v0',last:null,default:null} });
  const calls=[], launches=[];
  function open(source) {
    const {controller,api,exports,React,render}=setup(source);t.after(()=>controller.dispose());
    const live=api.data.models.find(row=>row.id===id);
    const card=()=>element(render(React.createElement(exports.Studio,{controller})),node=>node.props.id==='localinfer-pinned-grid');
    const by=key=>element(card(),node=>node.props[key]===id);
    const dropdown=()=>by('data-preset-switch');
    api.handlers.set('/launch/preferences',body=>{
      assert.equal(body.scope,'model'); assert.equal(body.id,id);assert.equal(body.revision,live.launchPreference.revision);
      assert.ok(!body.script && !body.values && !body.patch);calls.push(body);
      const preference={...live.launchPreference,revision:`v${calls.length}`};
      if(body.action==='select')preference.last=body.choice;
      else preference.default=body.action==='clear-default'?null:body.choice;
      live.launchPreference=preference;
      return reply({ok:true,id,scope:'model',preference});
    });
    api.handlers.set('/launch',body=>{
      const plan={id,mode:'auto',backend:'llamacpp',supported:true,values:{'ctx-size':131072,parallel:4},reasons:['KV fit'],warnings:[]};
      if(body.action==='preview-auto')return reply(plan);
      launches.push(body);return reply({id,ok:true,status:'starting',...(body.action==='start-auto'?{plan}:{})});
    });
    return {api, live, controller, card, dropdown, by, choose:value=>dropdown().props.onChange({target:{value}}),
      star:()=>by('data-preset-default').props.onClick(),start:()=>element(card(),node=>node.props['data-model-quick-action']==='start').props.onClick()};
  }
  const first=open(data);await first.controller.refresh();
  assert.equal(first.dropdown().props.value,'auto');assert.equal(first.api.calls.filter(c=>c.method==='POST').length,0);
  assert.doesNotMatch(strings(first.card()),/预览自动参数|本机|手动参数|KV fit/);
  first.by('data-card-more').props.onClick();
  assert.equal(await first.by('data-auto-preview').props.onClick(),true);
  assert.match(strings(first.card()),/128K/);assert.match(strings(first.card()),/KV fit/);
  assert.equal(launches.length,0);
  await first.start();assert.deepEqual(launches,[{id,action:'start-auto'}]);
  await first.choose('preset:auto'); assert.deepEqual(first.live.launchPreference.last,named);
  await first.star();assert.equal(first.by('data-preset-default').props['aria-pressed'],true);
  await first.choose('manual');assert.equal(first.dropdown().props.value,'manual');
  assert.equal(first.live.launchPreference.last.mode,'manual');assert.deepEqual(first.live.launchPreference.default,named);
  await first.controller.refresh(true);assert.equal(first.dropdown().props.value,'manual');
  assert.equal(launches.length,1);assert.deepEqual(calls.map(c=>c.action),['select','set-default','select']);
  const second=open(first.api.data);await second.controller.refresh();
  assert.equal(second.dropdown().props.value,'preset:auto');
  assert.equal(launches.length,1);await second.start();assert.deepEqual(launches[1],{action:'start-preset',id,...preset});
  second.by('data-card-more').props.onClick();
  await second.star();assert.equal(second.dropdown().props.value,'manual');
  assert.equal(second.live.launchPreference.default,null);
  await second.start();assert.deepEqual(second.api.calls.filter(c=>c.path==='/start').map(c=>c.body),[{id}]);
  assert.equal(launches.length,2);
  const third=open(second.api.data);await third.controller.refresh();assert.equal(third.dropdown().props.value,'manual');
});

test('rapid choice writes are ordered, an older poll cannot replace a new default, and a rebound model forgets ephemeral choices',async t=>{
  const data=localinferFixture(),id='llamacpp-profile';
  const preset={name:'A',updatedAt:'2026-12-18T06:12:34.000Z'};
  Object.assign(data.models.find(m=>m.id===id),{launchAuto:true,launchPreference:{identity:'A',revision:'1',last:null,default:null},launchPresets:[preset]});
  const {controller,api,exports,React,render}=setup(data);t.after(()=>controller.dispose());
  const live=api.data.models.find(m=>m.id===id);
  const card=()=>element(render(React.createElement(exports.Studio,{controller})),n=>n.props.className==='ninfer-deployment');
  const select=()=>element(card(),n=>n.props['data-preset-switch']===id);
  await controller.refresh();controller.openModel(id);
  const revisions=[];let unlock;
  const gate=new Promise(done=>{unlock=done;});
  api.handlers.set('/launch/preferences',async body=>{
    revisions.push(body.revision);await gate;
    const preference={...live.launchPreference,revision:String(Number(body.revision)+1),[body.action==='select'?'last':'default']:body.choice};
    live.launchPreference=preference;return reply({ok:true,id,scope:'model',preference});
  });
  const a=select().props.onChange({target:{value:'manual'}});
  const b=select().props.onChange({target:{value:'preset:A'}});
  assert.equal(select().props.value,'preset:A');assert.equal(await controller.startModel(id),false);
  unlock();assert.deepEqual(await Promise.all([a,b]),[true,true]);assert.deepEqual(revisions,['1','2']);
  assert.deepEqual(live.launchPreference.last,{mode:'preset',...preset});
  let release;const snapshot=reply(json(api.data));api.handlers.set('/status',()=>new Promise(done=>{release=()=>done(snapshot);}));
  const older=controller.refresh(true);await controller.setLaunchDefault(id,false);release();await older;
  assert.equal(element(card(),n=>n.props['data-preset-default']===id).props['aria-pressed'],true);
  api.handlers.delete('/status');live.launchPreference={identity:'B',revision:'4',last:null,default:null};await controller.refresh(true);
  assert.equal(select().props.value,'auto');
  assert.ok(!api.calls.some(c=>c.path==='/start'||c.path==='/launch'));
});

test('a late auto preview and a failed default write cannot cross a binding or version change',async t=>{
  const data=localinferFixture(),id='llamacpp-profile';
  Object.assign(data.models.find(m=>m.id===id),{launchAuto:true,launchPreference:{identity:'A',revision:'r1',last:null,default:null},launchPresets:[]});
  const {controller,api,exports,render,React}=setup(data);t.after(()=>controller.dispose());
  const live=api.data.models.find(m=>m.id===id);
  const card=()=>element(render(React.createElement(exports.Studio,{controller})),n=>n.props.className==='ninfer-deployment');
  const by=key=>element(card(),n=>n.props[key]===id);
  await controller.refresh();controller.openModel(id);
  let finish;
  api.handlers.set('/launch',body=>{
    assert.deepEqual(body,{id,action:'preview-auto'});
    return new Promise(done=>{finish=()=>done(reply({mode:'auto',id,values:{parallel:2},reasons:['old-binding']}));});
  });
  const pending=by('data-auto-preview').props.onClick();
  assert.equal(await controller.startModel(id),false);
  live.launchPreference={identity:'B',revision:'r2',last:null,default:null};await controller.refresh(true);finish();
  assert.equal(await pending,false);assert.doesNotMatch(strings(card()),/old-binding/);
  api.handlers.set('/launch/preferences',body=>{
    assert.equal(body.action,'set-default');assert.deepEqual(body.choice,{mode:'auto'});
    live.launchPreference={identity:'B',revision:'r3',last:null,default:{mode:'manual'}};
    return reply({error:{code:'LAUNCH_PREFERENCE_STALE',message:'changed'}},409);
  });
  assert.equal(await by('data-preset-default').props.onClick(),false);
  assert.equal(by('data-preset-switch').props.value,'manual');
  const failed = controller.getSnapshot().preferenceStatus['model:'+id];
  assert.equal(controller.retryPreference(id,false,failed),false);
  assert.equal(api.calls.filter(c=>c.path==='/launch/preferences').length,1);
  live.launchPreference=null;await controller.refresh(true);
  assert.match(strings(card()),/启动偏好不可用/);assert.equal(await controller.startModel(id),false);
  assert.ok(!api.calls.some(c=>['/start','/stop','/configure'].includes(c.path)));
});

test('choosing a preset never submits; pinned, workspace and catalog Start share one versioned selection', async t => {
  const data = localinferFixture(), id = 'llamacpp-profile';
  const preset = { name:'FAST', updatedAt:'2026-12-18T02:03:04.000Z' };
  const second = { name:'WIDE', updatedAt:'2026-12-18T02:03:05.000Z' };
  data.settings.pinnedModelIds = [id];
  Object.assign(data.models.find(m => m.id === id), { launchPresets: [preset,second], launchScript:'/isolated/llama-server -m /models/llamacpp' });
  const {controller,api,exports,React,render} = setup(data); t.after(() => controller.dispose());
  const ui = () => render(React.createElement(exports.Studio, {controller}));
  const live = api.data.models.find(m => m.id === id), posts = [];
  api.handlers.set('/launch', body => {
    posts.push(body); Object.assign(live,{status:'running',activeLaunchPreset:body.name});
    return reply({ok:true,id,status:'running',activeLaunchPreset:body.name});
  });
  await controller.refresh();
  const grid = () => element(ui(), n => n.props.id === 'localinfer-pinned-grid');
  const select = () => element(grid(), n => n.props['data-preset-switch'] === id);
  const choose = value => select().props.onChange({target:{value}});
  const quick = action => element(grid(),n=>n.props['data-model-quick-action'] === action);
  assert.equal(select().props.disabled,false);
  assert.notEqual(controller.getSnapshot().selectedId, id);
  const before = api.calls.length;
  assert.equal(await choose('WIDE'),true);
  assert.equal(await choose('FAST'),true);
  assert.equal(select().props.value,'FAST');
  assert.equal(api.calls.length,before);
  assert.notEqual(controller.getSnapshot().selectedId,id);
  await controller.refresh(true);
  assert.equal(select().props.value,'FAST');
  assert.equal(posts.length,0);
  assert.equal(await quick('start').props.onClick(),true);
  assert.deepEqual(posts,[{id,action:'start-preset',...preset}]);
  assert.equal(controller.getSnapshot().selectedId,id);
  assert.equal(unique(ui(), 'data-preset-switch', id).props.value, 'FAST');
  assert.equal(unique(openCard(ui, id), 'data-preset-switch', id).props.value, 'FAST');
  backToLibrary(ui);
  unique(ui(), 'data-model-category', 'llamacpp').props.onClick();
  assert.equal(unique(ui(), 'data-preset-switch', id).props.value, 'FAST');
  assert.equal(unique(grid(), 'data-preset-switch', id).props.value, 'FAST');
  assert.equal(elements(unique(ui(), 'id', 'li-catalog-pane-llamacpp'), n => n.props['data-preset-switch'] === id).length, 0);
  unique(ui(), 'data-model-category', 'all').props.onClick();
  assert.equal(select().props.value, 'FAST');
  assert.equal(posts.length, 1);
  controller.edit(id,{port:'9054'});
  await choose('WIDE'); assert.equal(posts.length,1);
  assert.equal(select().props.value,'WIDE');
  assert.match(strings(grid()),/运行中：FAST/);
  assert.equal(elements(grid(), n=>n.props['data-preset-start-confirm']).length,0);
  assert.equal(await quick('restart').props.onClick(),false);
  assert.match(strings(grid()),/未保存/);
  const confirm = () => element(grid(),n => n.props['data-preset-start-confirm'] === id);
  const prior = confirm();
  await choose('FAST'); await choose('WIDE');
  assert.equal(await prior.props.onClick(),false);
  assert.equal(posts.length,1);
  await quick('restart').props.onClick();
  await confirm().props.onClick();
  assert.deepEqual(posts[1],{id,action:'start-preset',...second,restart:true});
  assert.equal(controller.getSnapshot().drafts[id].value.port,'9054');
  assert.equal(select().props.value,'WIDE');
  assert.equal(elements(grid(),n=>n.props['data-model-quick-action']==='restart').length,0);
  live.inflight=1;await controller.refresh(true);
  assert.equal(await choose('FAST'),true);assert.equal(quick('restart').props.disabled,true);
  assert.equal(await controller.startModel(id),false);
  assert.equal(posts.length,2);assert.ok(!api.calls.some(c=>['/start','/stop','/configure'].includes(c.path)));
});

test('an API connection card saves only registered settings; data returned by the server drives the switch', async t => {
  const data=localinferFixture(), id='my-api';
  data.models.push({ id, name:'Endpoint', status:'stopped', engineType:'llamacpp', connectMode:'endpoint', baseUrl:'https://fixture.invalid',remoteModelId:'foreign', options:{}, hasApiKey:true, connectionPresetsSupported:true,launchPresets:[] });
  const {controller,api,exports,React,render}=setup(data); t.after(()=>controller.dispose());
  const live = api.data.models.find(m=>m.id===id); const name='Chat'; const updatedAt='2026-12-18T02:03:04.000Z';
  api.handlers.set('/launch',body=>{
    if (body.action==='save-connection-preset') {
      assert.deepEqual(body,{id,name,action:'save-connection-preset',updatedAt:null});
      live.launchPresets=[{name,updatedAt}];return reply({ok:true,id,presets:live.launchPresets});
    }
    assert.deepEqual(body,{id,name,updatedAt,action:'start-preset'});
    Object.assign(live,{status:'running',activeLaunchPreset:name});return reply({ok:true,id,status:'running'});
  });
  await controller.refresh(); controller.select(id);
  const card=()=>element(render(React.createElement(exports.Studio,{controller})),n=>n.props['data-model-id']===id);
  const control=key=>element(card(),n=>n.props[key]===id);
  assert.equal(elements(card(),n=>n.props['data-preset-switch']===id).length,0);
  control('data-card-more').props.onClick();
  control('data-preset-manage').props.onClick();
  control('data-preset-name').props.onChange({target:{value:name}});
  assert.equal(await control('data-preset-save').props.onClick(),true);
  const before=api.calls.length;
  assert.equal(await control('data-preset-switch').props.onChange({target:{value:name}}),true);
  assert.equal(api.calls.length,before);
  assert.equal(await element(card(),n=>n.props['data-model-quick-action']==='start').props.onClick(),true);
  assert.equal(control('data-preset-switch').props.value,name);
});

test('a selection cannot auto-run, fall back on a changed version, or leak across model IDs', async t => {
  const data=localinferFixture(),id='llamacpp-profile',other='sglang-profile';
  const preset={name:'one',updatedAt:'2026-12-18T05:32:10.917Z'};
  for (const m of data.models.filter(m=>[id,other].includes(m.id))) Object.assign(m,{launchPresets:[preset], launchScript:'fixture'});
  const {controller,api,exports,React,render}=setup(data); t.after(()=>controller.dispose());
  await controller.refresh();controller.openModel(id);
  const card=()=>element(render(React.createElement(exports.Studio,{controller})),n=>n.props.className==='ninfer-deployment');
  const select=()=>element(card(),n=>n.props['data-preset-switch']===id);
  select().props.onChange({target:{value:'one'}});
  assert.equal(Object.keys(controller.getSnapshot().presetChoices).length,1);
  controller.openModel(other);
  assert.equal(element(card(),n=>n.props['data-preset-switch']===other).props.value,'');
  api.data.models.find(m=>m.id===id).launchPresets[0].updatedAt='2026-12-18T05:32:11.917Z';
  await controller.refresh(true);controller.openModel(id);
  assert.match(strings(card()),/预设已变化/);
  assert.equal(await controller.startModel(id),false);
  assert.equal(select().props.onChange({target:{value:''}}),true);
  assert.equal(api.calls.filter(c=>c.method==='POST').length,0);
  await controller.startModel(id);
  assert.deepEqual(api.calls.filter(c=>c.method==='POST').map(c=>[c.path,c.body]),[['/start',{id}]]);
});

test('single-node library and pins exclude deployments and distributed RPC while retaining standalone models', async () => {
  const data = catalogFixture();
  data.models.push({ ...data.models[0], id: 'distributed', name: 'Distributed Mango', deploymentId: 'mango', connectMode: 'endpoint', nodeId: 'deployment-mango' },
    { ...data.models[0], id: 'sharded', name: 'RPC Orange', rpcNodeIds: ['spark-b'] },
    { ...data.models[0], id: 'standalone', name: 'Single Apple', nodeId: 'spark-b' });
  data.settings.pinnedModelIds = ['distributed', 'sharded', 'standalone'];
  const { controller, exports, React, render } = setup(data);
  try {
    await controller.refresh();
    const view = () => render(React.createElement(exports.Studio, { controller }));
    const tree = view();
    assert.doesNotMatch(strings(element(tree, node => node.props.id === 'localinfer-pinned-grid')), /Distributed Mango|RPC Orange/);
    assert.match(strings(unique(tree, 'id', 'localinfer-pinned-grid')), /Single Apple/);
    unique(tree, 'data-model-category', 'ninfer').props.onClick();
    const library = strings(unique(view(), 'id', 'localinfer-catalog-grid'));
    assert.doesNotMatch(library, /Distributed Mango|RPC Orange/);
    assert.doesNotMatch(library, /Single Apple/);
    assert.match(strings(unique(view(),'id','localinfer-pinned-grid')), /Single Apple/);
    controller.select('distributed');
    assert.notEqual(controller.getSnapshot().selectedId, 'distributed');
  } finally { controller.dispose(); }
});

test('manual RPC addresses and registered workers resolve to the same machine group without joining the single-node catalog', async () => {
  const data = catalogFixture();
  data.nodes = [{ id:'local', kind:'local', name:'Head' }, { id:'worker', kind:'ssh', name:'Remote Spark', rpcEndpoint:'[fd00::2]:5533' }];
  const manual = data.models.find(model => model.id === 'gguf-0');
  const managed = data.models.find(model => model.id === 'gguf-1');
  manual.options.rpc = '  [fd00::2]:5533  ';
  managed.rpcNodeIds = ['worker'];
  const preset={name:'RPC pair',updatedAt:'2026-12-18T05:32:10.917Z'};
  managed.launchPresets=[preset];
  data.settings.pinnedModelIds = [manual.id];
  const { controller, api, exports, React, render } = setup(data);
  attachDeployments(api, { configured:false, models:[] });
  try {
    await controller.refresh(); await controller.refreshDeployments();
    const view = () => render(React.createElement(exports.Studio, { controller }));
    unique(view(), 'data-model-category', 'llamacpp').props.onClick();
    const single = view();
    assert.equal(elements(single, node => node.props['data-model-backend'] === 'llamacpp').length, 40);
    assert.equal(elements(single, node => [manual.id, managed.id].includes(node.props['data-model-id'])).length, 0);
    const multi = render(React.createElement(exports.DeploymentsView, { state:controller.getSnapshot(), controller }));
    const groups = elements(multi, node => node.props['data-deployment-group']);
    assert.equal(groups.length, 1);
    assert.match(strings(groups[0]), /Head.*Remote Spark/);
    assert.deepEqual(elements(groups[0], node => node.props['data-deployment-id']).map(node => node.props['data-deployment-id']), [manual.id, managed.id]);
    assert.deepEqual(elements(groups[0], node => node.props['data-preset-switch']).map(node => node.props['data-preset-switch']), [manual.id, managed.id]);
    const before=api.calls.length;
    const selector=element(groups[0], node=>node.props['data-preset-switch']===managed.id);
    selector.props.onChange({target:{value:preset.name}});
    assert.equal(api.calls.length,before);
    const updated=render(React.createElement(exports.DeploymentsView,{state:controller.getSnapshot(),controller}));
    const rpcCard=element(updated,n=>n.props['data-deployment-id']===managed.id);
    api.handlers.set('/launch',()=>reply({ok:true,status:'starting',id:managed.id}));
    const button=element(rpcCard,n=>n.type==='button'&&strings(n)==='启动');
    assert.equal(await button.props.onClick(),true);
    assert.deepEqual(api.calls.filter(c=>c.path==='/launch').map(c=>c.body),[{action:'start-preset',id:managed.id,...preset}]);
  } finally { controller.dispose(); }
});

test('resource header precedes pinned cards and library, without duplicate entries, controls or detail', async () => {
  const data = catalogFixture();
  data.settings.pinnedModelIds = ['qwen'];
  const { controller, api, exports, React, render } = setup(data);
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const pinned = () => element(view(), (node) => node.props.id === 'localinfer-pinned-grid');
  assert.match(strings(pinned()), /Qwen3 30B.*Ninfer/);
  const tree = view(), sequence = flatten(tree);
  const overview = element(tree, node => String(node.props.className).split(' ').includes('li-global-resources'));
  const pinSection = unique(tree, 'id', 'localinfer-pinned-grid');
  const library = unique(tree, 'id', 'localinfer-catalog-grid');
  assert.ok(sequence.indexOf(overview) < sequence.indexOf(pinSection));
  const divider=unique(tree,'id','localinfer-list-title');
  assert.match(strings(divider),/模型列表/);
  assert.equal(library.props['aria-labelledby'],divider.props.id);
  assert.ok(sequence.indexOf(pinSection) < sequence.indexOf(divider) && sequence.indexOf(divider) < sequence.indexOf(library));
  assert.equal(elements(tree, node => node.props.className === 'localinfer-model-workspace').length, 0);
  assert.equal(elements(library, node => node.props['data-model-id'] === 'qwen').length, 0);
  const button = element(element(tree, (node) => node.props['data-model-id'] === 'gguf-0'), (node) => node.props['aria-label'] === '置顶 GGUF 0');
  await button.props.onClick();
  assert.deepEqual(api.calls.find((call) => call.path === '/settings').body, { pinnedModelIds: ['qwen', 'gguf-0'] });
  await controller.refresh();
  assert.match(strings(pinned()), /GGUF 0.*llama\.cpp/);
  assert.equal(elements(view(), node => node.props['data-model-id'] === 'gguf-0').length, 1);
  const pinnedCard = element(pinned(), (node) => node.props['data-model-id'] === 'gguf-0');
  const actions = element(pinnedCard, (node) => node.props.className === 'localinfer-card-actions');
  const buttons = elements(actions, (node) => node.type === 'button');
  assert.equal(buttons.length, 3);
  assert.deepEqual(elements(pinnedCard,n=>n.props['data-model-open']).map(n=>n.props['data-model-open']),['parameters','logs']);
  const more=unique(actions,'data-card-more','gguf-0'), pin=unique(pinnedCard,'aria-label','取消置顶 GGUF 0');
  assert.equal(more.props['aria-expanded'],false);
  more.props.onClick();
  const manage=unique(pinned(),'aria-label','管理 GGUF 0 的模型权重文件');
  const run = unique(actions, 'data-model-quick-action', 'start');
  assert.equal(strings(manage), '模型文件');
  assert.equal(manage.props['aria-haspopup'], 'dialog');
  assert.equal(pin.props['aria-label'], '取消置顶 GGUF 0');
  assert.equal(pin.props['aria-pressed'], true);
  assert.equal(run.props['data-model-quick-action'], 'start');
  for (const iconButton of [more, pin]) {
    assert.equal(strings(iconButton), '');
    assert.equal(element(iconButton, (node) => node.type === 'svg').props['aria-hidden'], true);
  }
  enginePage(view, 'runtimes');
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
  settingsPage(view, 'directories');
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
  settingsPage(view, 'directories');
  const group = () => element(view(), (node) => node.props.id === 'localinfer-directory-settings');
  element(group(), (node) => node.props.id === 'ninfer-model-roots').props.onChange({ target: { value: ' /one \n /two \n/one' } });
  const trigger = (mode) => element(group(), (node) => node.props['data-directory-action'] === mode).props.onClick();
  assert.equal(unique(group(), 'data-directory-action', 'scan').props.disabled, true);
  await trigger('preview');
  assert.match(strings(group()), /扫描预览.*检测到 2.*可登记 1.*已登记 0/);
  assert.match(strings(element(group(), (node) => node.props.id === 'localinfer-scan-detections')), /Detected GGUF.*llama\.cpp · 可登记.*\/one\/new\.gguf/);
  assert.equal(controller.getSnapshot().data.library, undefined);
  assert.deepEqual(api.data.settings.modelRoots, ['/models']);
  await trigger('save');
  assert.deepEqual(api.data.settings.modelRoots, roots);
  assert.equal(unique(group(), 'data-directory-action', 'scan').props.disabled, false);
  await trigger('scan');
  assert.match(strings(group()), /登记扫描结果.*已登记 1/);
  assert.deepEqual(api.calls.filter((call) => call.method === 'POST').map(({ path, body }) => [path, body]), [
    ['/scan', { roots, register: false }], ['/settings', { modelRoots: roots }], ['/scan', { roots, register: true }],
  ]);
  controller.dispose();
});

test('local app discovery opens on demand and imports individual runtimes through Settings', async (t) => {
  const { controller, api, exports, React, render } = setup();
  t.after(() => controller.dispose());
  const lm = { path: '/apps/lm/link/llama-server', realPath: '/apps/lm/bin/llama-server', source: 'lm-studio', runtimeId: null };
  const unsloth = { path: '/apps/unsloth/bin/llama-server', realPath: '/apps/unsloth/bin/llama-server', source: 'unsloth', runtimeId: null };
  const registered = { path: '/apps/unsloth/old/llama-server', realPath: '/apps/unsloth/old/llama-server', source: 'unsloth', runtimeId: 'known' };
  const modelRoot = '/apps/lm/models';
  api.data.runtimes = [{ id: 'known', backendId: 'llamacpp', path: '/known/llama-server' }];
  const apps = [
    { id: 'lm-studio', modelRoots: [modelRoot], runtimes: [lm] },
    { id: 'unsloth', modelRoots: [], runtimes: [unsloth, registered] },
  ];
  api.handlers.set('/local-apps', (body) => {
    if (!body) return reply({ apps });
    if (body.source === 'lm-studio') {
      const runtime = { id: 'imported-lm', backendId: 'llamacpp', path: '/another/link/llama-server', file: { realPath: lm.realPath } };
      api.data.runtimes.push(runtime);
      return reply({ ok: true, runtime, importStatus: 'imported' });
    }
    return reply({ ok: true, runtime: api.data.runtimes.find((runtime) => runtime.id === 'existing-unsloth'), importStatus: 'existing' });
  });
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const field = (id) => element(view(), (node) => node.props.id === id);
  const discovery = () => field('localinfer-local-apps');
  const candidate = (path) => element(discovery(), (node) => node.props['data-local-app-runtime'] === path);
  const importButton = (path) => element(candidate(path), (node) => node.type === 'button');
  const calls = (method) => api.calls.filter((call) => call.path === '/local-apps' && call.method === method);
  settingsPage(view, 'directories');
  assert.equal(elements(view(), (node) => node.props.id === 'localinfer-local-apps').length, 0);
  api.data.canDiscoverLocalApps = true;
  await controller.refresh(true);
  assert.equal(calls('GET').length, 0);
  const open = () => discovery().props.onToggle({ currentTarget: { open: true } });
  assert.equal(await open(), true);
  assert.match(strings(discovery()), /LM Studio.*Unsloth/);
  assert.match(strings(candidate(registered.path)), /已登记/);
  assert.equal(elements(candidate(registered.path), (node) => node.type === 'button').length, 0);
  assert.ok(strings(candidate(lm.path)).includes(lm.path));
  assert.ok(strings(candidate(lm.path)).includes(lm.realPath));
  assert.equal(calls('POST').length, 0);
  await controller.refresh(true);
  await open();
  assert.equal(calls('GET').length, 1);

  const clickImport = importButton(lm.path).props.onClick;
  assert.equal(await clickImport(), true);
  assert.match(strings(discovery()), /运行时已导入/);
  assert.match(strings(candidate(lm.path)), /已登记/);
  assert.equal(await clickImport(), false);
  assert.equal(controller.getSnapshot().data.runtimes.some((runtime) => runtime.id === 'imported-lm'), true);
  assert.equal(calls('GET').length, 1);

  api.data.runtimes.push({ id: 'existing-unsloth', backendId: 'llamacpp', path: unsloth.path });
  assert.equal(await importButton(unsloth.path).props.onClick(), true);
  assert.match(strings(discovery()), /此运行时已登记。/);
  assert.match(strings(candidate(unsloth.path)), /已登记/);
  assert.deepEqual(calls('POST').map(({ body }) => body), [
    { action: 'import-runtime', source: 'lm-studio', path: lm.path },
    { action: 'import-runtime', source: 'unsloth', path: unsloth.path },
  ]);
  const english = JSON.parse(await readFile(new URL('../lib/locale-en.json', import.meta.url), 'utf8'));
  api.handlers.set('/locale/en', () => reply(english));
  await controller.setLanguage('en');
  assert.match(strings(discovery()), /Discover local apps.*Rescan.*This runtime is already registered.*Add directory and preview/);
  assert.match(strings(candidate(unsloth.path)), /Registered/);
  assert.equal(calls('GET').length, 1);
});

test('adding a discovered model directory previews the current draft and leaves save and registration explicit', async (t) => {
  const { controller, api, exports, React, render } = setup();
  t.after(() => controller.dispose());
  api.data.canDiscoverLocalApps = true;
  const root = 'C:\\Users\\Fixture User\\Unsloth\\models';
  api.handlers.set('/local-apps', () => reply({ apps: [
    { id: 'lm-studio', modelRoots: ['/models', '/apps/lm/models'], runtimes: [] },
    { id: 'unsloth', modelRoots: [root], runtimes: [] },
  ] }));
  api.handlers.set('/scan', ({ roots, register }) => reply({ register, counts: { detected: roots.length, registered: register ? 1 : 0 } }));
  api.handlers.set('/settings', ({ modelRoots }) => { api.data.settings.modelRoots = modelRoots; return reply({ ok: true }); });
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const field = (id) => element(view(), (node) => node.props.id === id);
  const row = (path) => element(field('localinfer-local-apps'), (node) => node.props['data-local-app-root'] === path);
  const action = (mode) => element(field('localinfer-directory-settings'), (node) => node.props['data-directory-action'] === mode).props.onClick;
  const writes = () => api.calls.filter((call) => call.method === 'POST').map(({ path, body }) => [path, body]);
  settingsPage(view, 'directories');
  await field('localinfer-local-apps').props.onToggle({ currentTarget: { open: true } });
  assert.match(strings(row('/models')), /已保存目录/);
  const draft = '/models\n /draft already staged \n';
  field('ninfer-model-roots').props.onChange({ target: { value: draft } });
  tab(view, 'li-settings-workspace');
  field('ninfer-path-enginePath').props.onChange({ target: { value: '/unsaved/engine' } });
  tab(view, 'li-settings-directories');
  const add = element(row(root), (node) => node.type === 'button');
  assert.equal(strings(add), '添加目录并预览');
  assert.equal(await add.props.onClick(), true);
  assert.equal(await add.props.onClick(), false);
  assert.equal(field('ninfer-model-roots').props.value, draft + root);
  tab(view, 'li-settings-workspace');
  assert.equal(field('ninfer-path-enginePath').props.value, '/unsaved/engine');
  tab(view, 'li-settings-directories');
  assert.match(strings(row(root)), /已添加到目录草稿/);
  assert.match(strings(field('localinfer-directory-settings')), /扫描预览.*已登记 0/);
  assert.match(strings(field('localinfer-local-apps')), /保存目录.*扫描并登记/);
  assert.deepEqual(api.data.settings.modelRoots, ['/models']);
  const roots = ['/models', '/draft already staged', root];
  assert.deepEqual(writes(), [['/scan', { roots, register: false }]]);

  await action('save')();
  assert.deepEqual(api.data.settings.modelRoots, roots);
  assert.equal(api.data.settings.enginePath, '/opt/ninfer/ninfer');
  tab(view, 'li-settings-workspace');
  assert.equal(field('ninfer-path-enginePath').props.value, '/unsaved/engine');
  tab(view, 'li-settings-directories');
  assert.match(strings(row(root)), /已保存目录/);
  await action('scan')();
  assert.deepEqual(writes(), [
    ['/scan', { roots, register: false }], ['/settings', { modelRoots: roots }], ['/scan', { roots, register: true }],
  ]);
});

test('local app discovery cancels stale reads and supports rescan after an error', async (t) => {
  const { controller, api, exports, React, render } = setup();
  t.after(() => controller.dispose());
  api.data.canDiscoverLocalApps = true;
  let release, firstSignal;
  api.handlers.set('/local-apps', (_body, { signal }) => new Promise((resolve) => { release = resolve; firstSignal = signal; }));
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  settingsPage(view, 'directories');
  const discovery = () => element(view(), (node) => node.props.id === 'localinfer-local-apps');
  const toggle = (open) => discovery().props.onToggle({ currentTarget: { open } });
  const rescan = () => element(discovery(), (node) => node.props['data-local-app-action'] === 'rescan');
  const stale = toggle(true);
  assert.match(strings(discovery()), /正在查找…/);
  assert.equal(rescan().props.disabled, true);
  assert.equal(await toggle(true), false);
  toggle(false);
  assert.equal(firstSignal.aborted, true);
  api.handlers.set('/local-apps', () => reply({ error: { message: '本机应用扫描暂不可用' } }, 503));
  assert.equal(await toggle(true), false);
  release(reply({ apps: [{ id: 'lm-studio', modelRoots: ['/obsolete/cache'], runtimes: [] }] }));
  assert.equal(await stale, false);
  assert.doesNotMatch(strings(discovery()), /obsolete/);
  assert.match(strings(element(discovery(), (node) => node.props.role === 'alert')), /本机应用扫描暂不可用/);
  assert.equal(controller.getSnapshot().error, '');

  api.handlers.set('/local-apps', () => reply({ apps: [] }));
  assert.equal(await rescan().props.onClick(), true);
  for (const id of ['lm-studio', 'unsloth']) {
    assert.match(strings(element(discovery(), (node) => node.props['data-local-app'] === id)), /未找到模型目录或可用运行时/);
  }
  assert.equal(elements(discovery(), (node) => node.props.role === 'alert').length, 0);
  assert.deepEqual(api.calls.filter((call) => call.path === '/local-apps').map((call) => call.method), ['GET', 'GET', 'GET']);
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
  enginePage(view, 'runtimes');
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
  enginePage(view, 'install'); await flush();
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
  settingsPage(view, 'recommendations'); await flush();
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
  settingsPage(view, 'directories');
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
  openCard(view, 'qwen');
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
  controller.navigate('deployments', 'nodes');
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
  element(inventory(),n=>n.type==='button' && strings(n)==='查看模型').props.onClick();
  assert.equal(controller.getSnapshot().view.id,profileId);
  tab(view, 'ninfer-tab-parameters');
  const card = unique(view(), 'data-model-id', profileId);
  const remoteIcon = element(card, (node) => node.props.role === 'img' && node.props.className === 'localinfer-remote-icon');
  assert.equal(remoteIcon.props.title, '远端 · Spark 02 · fd42::20');
  assert.equal(elements(card, (node) => node.props['aria-haspopup'] === 'dialog').length, 0);
  unique(card,'data-card-more',profileId).props.onClick();
  assert.equal(elements(unique(view(),'data-model-id',profileId),node=>node.props['aria-haspopup']==='dialog').length,1);
  const filter = unique(view(), 'data-model-filter', 'node');
  assert.equal(filter.props['aria-label'], '按部署节点筛选模型');
  assert.match(strings(filter), /Spark 02 · fd42::20/);
  filter.props.onChange({ target: { value: nodeId } });
  assert.deepEqual(elements(view(), (node) => node.props['data-model-id']).map((node) => node.props['data-model-id']), [profileId]);
  await unique(view(), 'aria-label', '置顶 ' + model.name).props.onClick();
  unique(view(), 'data-model-filter', 'node').props.onChange({ target: { value: '' } });
  const pinned = element(view(), (node) => node.props.id === 'localinfer-pinned-grid');
  assert.equal(element(pinned, (node) => node.props['data-model-id'] === profileId).props['data-model-backend'], 'llamacpp');
  assert.equal(element(pinned, (node) => node.props.className === 'localinfer-remote-icon').props.title, remoteIcon.props.title);
  assert.equal(element(pinned, (node) => node.props['data-model-quick-action'] === 'start').props.disabled, false);
  openCard(view, profileId);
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
  controller.navigate('deployments', 'nodes');
  asset('context').props.onChange({ target: { value: '16384' } });
  await action('register').props.onClick();
  assert.equal(controller.getSnapshot().data.models.find(row => row.id === profileId).options['ctx-size'], 16384);
  assert.match(strings(inventory()), /已更新上下文窗口.*下次加载生效/);
  tab(view, 'ninfer-tab-parameters');
  openCard(view, profileId);
  tab(view, 'li-detail-test');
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
  tab(view, 'li-detail-parameters');
  const argv = `/opt/llama/llama-server --model /srv/models/qwen4.gguf --alias ${profileId} --host ::1 --port 19088 --api-key '<managed>' --offline --ctx-size 16384`;
  const edited = argv.replace('16384', '8192');
  api.handlers.set('/launch', (body) => {
    assert.equal(body.id, profileId);
    assert.equal(body.patch.port, 19088);
    assert.equal(body.patch.enginePath, undefined);
    return body.action === 'parse' ? reply({ script: edited, patch: { ...body.patch, options: { 'ctx-size': 8192 } } }) : reply({ script: argv });
  });
  tab(view, 'li-detail-script');
  await flush();
  const editor = () => element(view(), (node) => node.props.id === 'localinfer-launch-argv');
  assert.equal(editor().props.value, argv);
  editor().props.onChange({ target: { value: edited } });
  assert.equal(await controller.parseLaunch(profileId), true);
  assert.equal(editor().props.value, edited);
  backToLibrary(view);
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
  controller.navigate('deployments', 'nodes');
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
  controller.navigate('deployments', 'nodes');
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
  assert.equal(unique(view(), 'id', 'li-settings-directories').props['aria-selected'], true);
  const action = (kind) => element(view(), (node) => node.props['data-directory-action'] === kind);
  const roots = (value) => element(view(), (node) => node.props.id === 'ninfer-model-roots').props.onChange({ target: { value } });
  assert.equal(action('preview').props.disabled, true);
  tab(view, 'li-settings-workspace');
  controller.editSettings({ idleUnloadSeconds: '300' });
  await button(view(), '保存设置').props.onClick();
  const general = api.calls.find((call) => call.path === '/settings').body;
  assert.deepEqual([general.enginePath, general.llamaEnginePath, general.rpcEnginePath, general.idleUnloadSeconds], ['', '', '', 300]);
  assert.equal(Object.hasOwn(general, 'modelRoots'), false, 'workspace saves must not overwrite separately managed scan directories');
  assert.deepEqual(api.data.settings.modelRoots, []);
  tab(view, 'li-settings-directories');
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
  React.useEffect = (effect, deps) => {
    if (React.componentName === 'ModelDownloadPanel' && deps?.length === 1 && deps[0] === controller) downloadEffect = effect;
  };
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
  assert.match(strings(empty), /多机部署尚未配置.*启用外部部署控制器/);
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
  controller.openModel(id);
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
  controller.navigate('deployments', 'nodes');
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
  const category = unique(view(), 'data-model-category', endpoint.id);
  category.props.onClick();
  assert.equal(unique(view(), 'data-model-category', endpoint.id).props['aria-selected'], true);
  assert.equal(unique(view(), 'data-model-id', 'second-model').props['data-model-backend'], endpoint.id);
  assert.match(strings(category), /OpenAI 兼容端点/);
  enginePage(view, 'runtimes');
  const runtimeFilter = element(view(), (node) => node.props['aria-label'] === '筛选运行时后端');
  assert.equal(elements(runtimeFilter, (node) => node.props.value === endpoint.id).length, 0);
  tab(view, 'li-engine-install');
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
  settingsPage(view, 'api');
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
  settingsPage(view, 'api');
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
  settingsPage(view, 'api');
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
  const pending = control('rotate-confirm').props.onClick();
  const hardware = () => unique(view(), 'id', 'ninfer-tab-hardware');
  const directories = () => unique(view(), 'id', 'li-settings-directories');
  assert.equal(hardware().props.disabled, true);
  assert.equal(directories().props.disabled, true);
  hardware().props.onClick();
  assert.match(strings(view()), /留在设置页.*一次性密钥/);
  assert.equal(element(view(), node => node.props.id === 'ninfer-tab-settings').props['aria-selected'], true);
  await pending;
  assert.equal(hardware().props.disabled, true);
  assert.equal(directories().props.disabled, true);
  directories().props.onClick();
  assert.equal(unique(view(), 'id', 'li-settings-api').props['aria-selected'], true);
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
  control('ack').props.onClick();
  assert.doesNotMatch(strings(panel()), /fixture-rotated-key/);
  assert.equal(hardware().props.disabled, false);
  assert.equal(directories().props.disabled, false);
  tab(view, 'ninfer-tab-hardware');
  assert.equal(mutations().length, 2);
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
  settingsPage(view, 'api');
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
  settingsPage(view, 'api');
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
  settingsPage(view, 'api');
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
  settingsPage(view, 'api');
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
  settingsPage(view, 'api');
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
  settingsPage(view, 'api');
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
  settingsPage(view, 'api');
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
  assert.equal(field('ninfer-pane-engines').props.role, 'tabpanel');
  assert.equal(field('li-engine-install').props['aria-selected'], true);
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
  enginePage(view, 'install');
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

  settingsPage(view, 'directories');
  const settingsField = () => element(folder('workspace-settings'), (node) => node.props.name === 'managedDirectory');
  assert.equal(settingsField().props.value, firstPath);
  settingsField().props.onChange({ target: { value: nextPath } });
  await submit(folder('workspace-settings'));
  assert.equal(settingsField().props.value, nextPath);
  assert.equal(controller.getSnapshot().modelDownloads.plan, null);
  assert.equal(await staleStart(), false);
  assert.equal(downloadWrites().length, 1);

  tab(view, 'ninfer-tab-parameters');
  assert.equal(button('链接下载').props['aria-expanded'], true);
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
  enginePage(view, 'install');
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


function overviewFixture(localStorage) {
  const loaded = load({ localStorage }), { React, render, exports } = loaded;
  const GiB = 1024 ** 3, data = localinferFixture(), state = { data }, requests = [];
  data.studioLive = { features: { peerTelemetry: true } };
  data.nodes = [
    { id: 'local', name: '本机', kind: 'local', resource: { physicalNodeId: 'machine-a' } },
    { id: 'worker', name: 'Worker', kind: 'ssh', host: 'private.example', rpcEndpoint: 'private.example:4000',
      resource: { physicalNodeId: 'ssh:auto:private.example:22', telemetryId: 'f'.repeat(24) }, health: { status: 'unknown' } },
    { id: 'alias', kind: 'ssh', resource: { aliasOf: 'worker', telemetryId: 'e'.repeat(24) } },
    ...[1, 2, 3].map(n => ({ id: 'api-' + n, kind: 'endpoint', resource: { physicalNodeId: 'endpoint:https://service-' + n } })),
  ];
  data.models = [
    { id: 'owned', name: 'Main', status: 'running', pid: 74 },
    { id: 'loading', status: 'starting', pid: 75 },
    { id: 'worker-model', status: 'running', nodeId: 'alias', remoteManaged: true },
    { id: 'rpc', status: 'running', loadedModel: { rpcNodeIds: ['worker', 'alias'], options: { rpc: 'private.example:4000' } } },
    { id: 'plain-api', status: 'running', nodeId: 'local', connectMode: 'endpoint' },
    { id: 'external', status: 'running', nodeId: 'local', external: true },
    { id: 'api-node', status: 'running', nodeId: 'api-2' },
  ];
  const sample = { peerIds: [], peers: [], hardware: { cpuUtilization: 0, gpuUtilization: 76, temperature: 43, sampledAt: new Date().toISOString() },
    occupancy: { pools: [{ id: 'system', kind: 'unified', totalBytes: 128 * GiB, availableBytes: 32 * GiB }],
      models: [{ id: 'owned', pid: 74, rssBytes: 12 * GiB, gpuAllocationBytes: 23 * GiB, source: 'process-rss-and-driver-view' }] } };
  const controller = { subscribeTelemetry() {}, getTelemetry: () => sample,
    setTelemetryPeers(ids) { requests.push(json(ids)); sample.peerIds = json(ids); return true; },
    refreshTelemetry() { requests.push('refresh'); return true; } };
  const header = (compact = false) => render(React.createElement(exports.GlobalResources, { controller, state, compact, openHardware: () => requests.push('hardware') }));
  const hardware = () => render(React.createElement(exports.HardwareResources, { controller, state, openNodes: () => requests.push('nodes') }));
  const mode = (value, compact) => element(header(compact), n => n.props['data-resource-mode']).props.onChange({ target: { value } });
  const host = id => element(header(), n => n.props['data-resource-host'] === id);
  return { ...loaded, data, sample, state, requests, controller, header, hardware, mode, host };
}

test('global resources count mapped running models once per physical host, not API registrations or launching processes', () => {
  const { data, header, host, sample, requests } = overviewFixture();
  const rings = tree => elements(tree, n => n.props['data-resource-ring'] === 'observed').map(strings);
  assert.deepEqual(rings(header()), ['75%', '—']);
  assert.deepEqual(elements(header(), n => n.props['data-resource-host']).map(n => n.props['data-resource-host']), ['local', 'worker']);
  assert.deepEqual(elements(header(), n => 'data-resource-running' in n.props).map(n => n.props['data-resource-running']), [2, 2]);
  assert.match(strings(host('local')), /已用\s+96 GiB\s+可用\s+32 GiB.*GPU\s+76%.*CPU\s+0%.*43°C/);
  assert.match(strings(host('worker')), /未核验.*GPU\s+—.*CPU\s+—/);
  data.models.push({ id: 'explicit', status: 'serving', connectMode: 'endpoint', nodeIds: ['worker', 'alias'] });
  assert.equal(element(host('worker'), n => 'data-resource-running' in n.props).props['data-resource-running'], 3);
  sample.occupancy.pools[0].availableBytes = 128 * 1024 ** 3;
  sample.hardware.gpuUtilization = 0; sample.hardware.cpuUtilization = null;
  assert.deepEqual(rings(header()), ['0%', '—']);
  assert.match(strings(header(true)), /本机.*内存\s+0%.*GPU\s+0%/);
  assert.ok(!/NaN|Infinity|undefined/.test(strings(header())));
  assert.deepEqual(requests, []);
});

test('global resources keep scroll compaction temporary and persist only presentation mode and pinned registration IDs', () => {
  const storage = new Map(), localStorage = { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) };
  const first = overviewFixture(localStorage), { header, hardware, mode, data, requests } = first;
  data.nodes.push({ id: 'worker-two', kind: 'ssh', resource: { physicalNodeId: 'machine-c' } }, { id: 'fourth', kind: 'ssh' });
  assert.equal(header(true).props['data-mode'], 'compact'); assert.equal(header().props['data-mode'], 'full');
  assert.equal(storage.size, 0);
  const pin = id => element(hardware(), n => n.props['data-resource-pin'] === id);
  pin('worker-two').props.onChange({ target: { checked: true } });
  assert.equal(elements(header(), n => n.props['data-resource-host']).length, 3);
  assert.equal(pin('fourth').props.disabled, true);
  pin('worker').props.onChange({ target: { checked: false } });
  mode('compact'); assert.equal(header().props['data-mode'], 'compact');
  mode('collapsed'); assert.equal(header(true).props['data-mode'], 'collapsed');
  assert.equal(elements(header(), n => n.props['data-resource-ring']).length, 0);
  assert.deepEqual(JSON.parse(storage.get('dsh-localinfer:resource-overview:v1')), { mode: 'collapsed', hostIds: ['worker-two'] });
  const restored = overviewFixture(localStorage); restored.data.nodes = data.nodes;
  assert.equal(restored.header().props['data-mode'], 'collapsed');
  restored.mode('full');
  assert.deepEqual(elements(restored.header(), n => n.props['data-resource-host']).map(n => n.props['data-resource-host']), ['local', 'worker-two']);
  assert.deepEqual(requests, []); assert.deepEqual(restored.requests, []);
  const denied = overviewFixture({ getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } });
  denied.mode('collapsed'); assert.equal(denied.header().props['data-mode'], 'collapsed');
  assert.equal(overviewFixture({ getItem: () => '{bad-json' }).header().props['data-mode'], 'full');
});

test('global resources never opt into SSH implicitly and distinguish unverified, sampling, offline and stale snapshots', () => {
  const { data, header, hardware, host, sample, requests } = overviewFixture();
  const switches = () => elements(hardware(), n => n.props['data-telemetry-peer']);
  data.studioLive.features.peerTelemetry = false;
  assert.equal(switches().length, 0);
  data.studioLive.features.peerTelemetry = true;
  assert.deepEqual(switches().map(n => n.props['data-telemetry-peer']), ['worker']);
  element(header(), n => n.props['data-open-hardware']).props.onClick();
  element(hardware(), n => n.props['data-open-nodes']).props.onClick();
  assert.deepEqual(requests, ['hardware', 'nodes']);
  switches()[0].props.onChange({ target: { checked: true } });
  assert.match(strings(host('worker')), /采样中/);
  const peer = { nodeId: 'worker', telemetryId: 'f'.repeat(24), physicalNodeId: 'machine-b', hardware: null, sampling: false, offline: true };
  sample.peers = [peer];
  assert.match(strings(host('worker')), /离线/);
  peer.offline = false; peer.error = 'unavailable';
  assert.match(strings(host('worker')), /采样失败/);
  peer.error = null; peer.hardware = { memoryTotalBytes: 64 * 1024 ** 3, memoryAvailableBytes: 48 * 1024 ** 3,
    memoryKind: 'unified', cpuUtilization: 5, gpuUtilization: 0, temperature: 61, sampledAt: '2020-01-01T10:30:44Z' };
  assert.match(strings(host('worker')), /25%.*旧快照.*已用\s+16 GiB.*GPU\s+0%.*CPU\s+5%.*61°C/);
  assert.doesNotMatch(JSON.stringify([header(), hardware()]), /private\.example|f{24}/);
  peer.telemetryId = '0'.repeat(24);
  assert.doesNotMatch(strings(host('worker')), /25%|61°C/, 'an earlier connection must not supply new host metrics');
  peer.telemetryId = 'f'.repeat(24);
  peer.physicalNodeId = 'machine-a';
  assert.equal(elements(header(), n => n.props['data-resource-host']).length, 1);
  switches()[0].props.onChange({ target: { checked: false } });
  assert.deepEqual(requests, ['hardware', 'nodes', ['worker'], []]);
  assert.match(strings(host('worker')), /未核验/);
});

test('hardware resources reuse the native hardware disclosure without rings, separate VRAM and lazily attribute process samples', () => {
  const { hardware, sample } = overviewFixture(), GiB = 1024 ** 3;
  sample.occupancy.pools.push({ id: 'gpu', name: 'Dedicated GPU', kind: 'gpu', totalBytes: 24 * GiB, usedBytes: 7 * GiB, availableBytes: 17 * GiB });
  const pools = () => elements(hardware(), n => 'data-vram-pool' in n.props);
  assert.equal(pools().length, 0, 'no duplicate shared GPU pool');
  sample.occupancy.pools[0].kind = 'system';
  assert.match(strings(pools()[0]), /Dedicated GPU.*7 GiB.*17 GiB.*24 GiB/);
  assert.match(strings(hardware()), /Fixture CPU/);
  assert.equal(elements(hardware(), n => n.props['data-resource-ring']).length, 0);
  const details = id => element(hardware(), n => n.props['data-process-attribution'] === id);
  assert.doesNotMatch(strings(details('local')), /12 GiB|23 GiB/);
  details('local').props.onToggle({ currentTarget: { open: true } });
  assert.match(strings(details('local')), /Main.*PID 74.*12 GiB.*23 GiB.*可能重叠/);
  details('worker').props.onToggle({ currentTarget: { open: true } });
  assert.doesNotMatch(strings(details('worker')), /PID 74|12 GiB|23 GiB/);
  sample.occupancy.models[0].pid = 123;
  assert.doesNotMatch(strings(details('local')), /12 GiB|23 GiB/);
});

test('global resources and hardware details translate without resetting their controls', async t => {
  const { exports, hardware, header, mode } = overviewFixture(), api = backend();
  const en = JSON.parse(await readFile(new URL('../lib/locale-en.json', import.meta.url), 'utf8'));
  api.handlers.set('/locale/en', () => reply(en));
  const controller = exports.createController(api.runtime); t.after(() => controller.dispose());
  mode('compact'); await controller.setLanguage('en');
  assert.equal(header().props['data-mode'], 'compact');
  assert.match(strings(header()), /Local.*Worker.*Unverified/);
  assert.match(strings(hardware()), /Hardware resources.*Manage nodes.*Auto-sample over SSH/);
  assert.doesNotMatch(strings([header(), hardware()]), /\p{Script=Han}/u);
});

test('global resources respect navigation locks, incomplete hardware and explicit refresh failure', async () => {
  const { React, render, exports, controller, hardware, state } = overviewFixture();
  const props = { controller, state, disabled: true, openHardware: () => assert.fail('navigation locked'), openNodes: () => assert.fail('navigation locked') };
  for (const [component, selector] of [[exports.GlobalResources, 'data-open-hardware'], [exports.HardwareResources, 'data-open-nodes']]) {
    const action = element(render(React.createElement(component, props)), n => n.props[selector]);
    assert.equal(action.props.disabled, true); action.props.onClick();
  }
  controller.refreshTelemetry = async () => false;
  await element(hardware(), n => n.type === 'button' && strings(n) === '刷新采样').props.onClick();
  assert.match(strings(element(hardware(), n => n.props.role === 'alert')), /采样失败/);
  controller.getTelemetry = () => null;
  const loading = render(React.createElement(exports.GlobalResources, { controller, state: { data: null, loading: true } }));
  assert.match(strings(loading), /采样中/);
  assert.doesNotMatch(strings(loading), /\d+%|NaN|Infinity|undefined/);
});


test('library home shows each visible model once and opens the exact card without selecting or launching during filtering', async t => {
  const data = localinferFixture(), opened = [];
  data.settings.pinnedModelIds = ['draft/2', 'qwen', 'qwen', 'distributed', 'vllm-profile'];
  data.settings.hiddenBackends = ['vllm'];
  data.models.push({ ...data.models[0], id: 'distributed', deploymentId: 'pair' });
  data.nodes = [{ id: 'remote', name: 'Worker A', kind: 'ssh', host: 'fd42::1' }];
  Object.assign(data.models.find(m => m.id === 'sglang-profile'), { nodeId: 'remote', status: 'running' });
  Object.assign(data.models.find(m => m.id === 'llamacpp-profile'), { status: 'error' });
  const { controller, api, React, render, exports } = setup(data);
  t.after(() => controller.dispose());
  await controller.refresh();
  const selected = controller.getSnapshot().selectedId;
  const view = () => render(React.createElement(exports.ModelPicker, { controller, state: controller.getSnapshot(), openModel: (...args) => opened.push(args) }));
  const ids = tree => elements(tree, n => n.props['data-model-id']).map(n => n.props['data-model-id']);
  const by = (key, value) => element(view(), n => n.props[key] === value);
  const filter = (field, value) => by('data-model-filter', field).props.onChange({ target: { value } });
  assert.deepEqual(ids(by('id', 'localinfer-pinned-grid')), ['draft/2', 'qwen']);
  assert.deepEqual(ids(by('id', 'localinfer-catalog-grid')), ['llamacpp-profile', 'sglang-profile']);
  assert.equal(by('data-model-category', 'all').props['aria-selected'], true);
  assert.equal(strings(by('data-model-category', 'all')), '全部 2');
  assert.equal(strings(by('data-model-category', 'ninfer')), 'Ninfer 0');
  assert.equal(elements(view(), n => n.props['data-model-category'] === 'vllm').length, 0);
  for (const card of elements(view(), n => n.props['data-model-id'])) {
    assert.deepEqual(elements(card, n => n.props['data-model-open']).map(n=>n.props['data-model-open']), ['parameters','logs']);
    assert.ok(element(card, n => n.props['data-model-quick-action']));
    assert.equal(unique(card, 'data-card-more', card.props['data-model-id']).props['aria-expanded'],false);
    assert.equal(elements(card,n=>n.props['data-preset-switch']&&n.props.disabled).length,0);
    assert.equal(elements(card, n => n.type === 'button')[0].props.className, 'ninfer-model-select');
  }
  assert.match(strings(by('data-model-id', 'sglang-profile')), /sglang model.*SGLang.*Worker A · fd42::1.*运行中/);
  by('id', 'localinfer-card-pinned-draft%2F2').props.onClick();
  element(by('data-model-id', 'sglang-profile'), n => n.props['data-model-open'] === 'logs').props.onClick();
  by('data-model-category', 'ninfer').props.onClick();
  assert.deepEqual(ids(by('id', 'localinfer-pinned-grid')), ['draft/2', 'qwen']);
  assert.deepEqual(ids(by('id', 'li-catalog-pane-ninfer')), []);
  assert.match(strings(by('id', 'li-catalog-pane-ninfer')), /均已置顶/);
  element(by('data-model-id', 'qwen'), n => n.props['data-model-open'] === 'parameters').props.onClick();
  assert.deepEqual(opened, [['draft/2', 'parameters', 'pinned'], ['sglang-profile', 'logs', 'catalog'], ['qwen', 'parameters', 'pinned']]);
  by('data-model-category', 'all').props.onClick(); filter('status', 'running');
  assert.deepEqual(ids(view()), ['sglang-profile']);
  filter('status', 'error');
  assert.deepEqual(ids(view()).sort(), ['draft/2', 'llamacpp-profile']);
  filter('node', 'remote');
  assert.match(strings(view()), /没有匹配的模型/);
  element(view(), n => n.type === 'button' && strings(n) === '清除筛选').props.onClick();
  assert.equal(ids(view()).length, 4);
  assert.equal(controller.getSnapshot().selectedId, selected);
  assert.equal(api.calls.some(c => c.method === 'POST'), false);
});

test('library home remembers safe filters, scroll and collapsed pins across remounts without leaking endpoint or download credentials', async t => {
  const data = catalogFixture(), viewMemory = { current: {} };
  data.settings.pinnedModelIds = ['gguf-0'];
  data.nodes = [{ id: 'api', kind: 'endpoint', name: 'Service', baseURL: 'https://user:private-pass@service.test/secret?token=private-token' }];
  Object.assign(data.models[0], { nodeId: 'api', connectMode: 'endpoint', baseUrl: 'https://service.test/private-path?key=private-key' });
  for (const model of data.models.filter(m => m.engineType === 'llamacpp')) {
    Object.assign(model, { nodeId: 'api', status: 'running', totalBytes: 1000 + Number(model.id.slice(5)) });
  }
  const { controller, React, render, exports } = setup(data);
  t.after(() => controller.dispose());
  await controller.refresh();
  controller.editModelDownload({ url: 'https://service.test/private-download' });
  let mount = 'first';
  const view = () => render(React.createElement(exports.ModelPicker, { controller, state: controller.getSnapshot(), viewMemory }), mount);
  const by = (key, value) => element(view(), n => n.props[key] === value);
  const change = (control, value) => control.props.onChange({ target: { value } });
  assert.doesNotMatch(JSON.stringify(view()), /private-(pass|key|path|token|download)/);
  by('aria-controls', 'localinfer-pinned-grid').props.onClick();
  assert.equal(by('id', 'localinfer-pinned-grid').props.hidden, true);
  by('data-model-category', 'llamacpp').props.onClick();
  for (const [k, value] of Object.entries({ node: 'api', status: 'running', sort: 'size' })) change(by('data-model-filter', k), value);
  change(by('aria-label', '搜索模型库'), 'GGUF');
  by('id', 'localinfer-catalog-grid').props.onScroll({ currentTarget: { scrollTop: 192 } });
  mount = 'second';
  assert.equal(by('aria-label', '搜索模型库').props.value, 'GGUF');
  assert.equal(by('data-model-category', 'llamacpp').props['aria-selected'], true);
  assert.equal(by('data-model-filter', 'node').props.value, 'api');
  assert.equal(by('data-model-filter', 'status').props.value, 'running');
  assert.equal(by('data-model-filter', 'sort').props.value, 'size');
  const grid = by('id', 'localinfer-catalog-grid'), scroll = { scrollTop: 0 };
  grid.props.ref(scroll);
  assert.equal(scroll.scrollTop, 192);
  const ids = elements(grid, n => n.props['data-model-id']).map(n => n.props['data-model-id']);
  assert.equal(ids[0], 'gguf-41'); assert.equal(ids.at(-1), 'gguf-1');
  assert.equal(ids.length,41); assert.equal(ids.includes('gguf-0'), false);
  assert.equal(by('id', 'localinfer-pinned-grid').props.hidden, false);
  assert.ok(unique(by('id','localinfer-pinned-grid'),'data-model-id','gguf-0'));
  element(view(), n => n.type === 'button' && strings(n) === '清除筛选').props.onClick();
  assert.equal(by('aria-controls', 'localinfer-pinned-grid').props['aria-expanded'], false);
  change(by('aria-label', '搜索模型库'), 'Bearer private-search');
  mount = 'third';
  assert.equal(by('aria-label', '搜索模型库').props.value, '');
  assert.doesNotMatch(JSON.stringify(viewMemory.current), /private-|service\.test|gguf-0/);
});

test('backend pages keep the whole shelf, order, scroll, pin actions and detail origin independent of the active backend', async t => {
  const data = localinferFixture();
  data.settings.pinnedModelIds = ['sglang-profile', 'qwen'];
  const {controller, api, exports, React, render}=setup(data);
  t.after(()=>controller.dispose()); await controller.refresh();
  const view=()=>render(React.createElement(exports.Studio, {controller}));
  const by=(key, value)=>unique(view(),key,value);
  const ids=tree=>elements(tree,n=>n.props['data-model-id']).map(n=>n.props['data-model-id']);
  const pins=()=>by('id','localinfer-pinned-grid');
  const shelf={scrollTop:0}; pins().props.ref(shelf); shelf.scrollTop=113; pins().props.onScroll({currentTarget:shelf});
  const first=view(), order=flatten(first);
  assert(order.indexOf(unique(first,'id','localinfer-pinned-grid')) < order.indexOf(unique(first,'aria-label','模型后端分类')));
  for (const [page,expected] of [['llamacpp',['llamacpp-profile']],['ninfer',['draft/2']],['sglang',[]],['basalt',[]],['all',['draft/2','llamacpp-profile','vllm-profile']]]) {
    tab(view,'li-catalog-'+page);
    assert.deepEqual(ids(pins()),['sglang-profile','qwen']);
    assert.equal(shelf.scrollTop,113);
    assert.deepEqual(ids(by('id','li-catalog-pane-'+page)).sort(),expected);
    assert.equal(ids(view()).length,expected.length+2);
    assert.ok(strings(by('data-model-category',page)).endsWith(' '+expected.length));
  }
  tab(view,'li-catalog-llamacpp');
  by('id','localinfer-card-pinned-qwen').props.onClick();
  assert.equal(controller.getSnapshot().view.origin,'pinned');
  backToLibrary(view);
  assert.equal(by('data-model-category','llamacpp').props['aria-selected'],true);
  assert.deepEqual(ids(pins()),['sglang-profile','qwen']);
  assert(!api.calls.some(row=>row.method==='POST'));
  await by('aria-label','置顶 llamacpp model').props.onClick();
  assert.deepEqual(ids(pins()),['sglang-profile','qwen','llamacpp-profile']);
  assert.match(strings(by('id','li-catalog-pane-llamacpp')),/均已置顶/);
  assert.equal(strings(by('data-model-category','all')),'全部 2');
  await by('aria-label','取消置顶 Qwen3 30B').props.onClick();
  assert.equal(ids(view()).includes('qwen'),false,'unpinned model belongs only to its own backend and All');
  tab(view,'li-catalog-ninfer');
  assert.deepEqual(ids(by('id','localinfer-catalog-grid')).sort(),['draft/2','qwen']);
  assert.deepEqual(ids(pins()),['sglang-profile','llamacpp-profile']);
  assert.deepEqual(api.calls.filter(row=>row.method==='POST').map(row=>row.path),['/settings','/settings']);
});

test('custom backend tabs persist locally, keep All accessible and never hide models, engines or pins', async t => {
  const data=localinferFixture();data.settings.hiddenBackends=['avalon'];data.settings.pinnedModelIds=['qwen'];
  const storage=new Map(), api=backend(data);
  function mount(localStorage={getItem:key=>storage.get(key),setItem:(key,value)=>storage.set(key,value)}) {
    const {React,render,exports}=load({localStorage});
    const controller=exports.createController(api.runtime);t.after(()=>controller.dispose());
    const view=()=>render(React.createElement(exports.Studio,{controller}));
    const by=(attr,key)=>unique(view(),attr,key);
    const tabs=()=>elements(view(),n=>n.props['data-model-category']).map(n=>n.props['data-model-category']);
    const change=(id,checked)=>by('data-catalog-tab-choice',id).props.onChange({target:{checked}});
    return {view,by,tabs,change,controller};
  }
  const {view,by,tabs,change,controller}=mount();await controller.refresh();
  const initial=tabs();assert(initial.includes('all')&&!initial.includes('avalon'));
  tab(view,'li-catalog-llamacpp');by('data-catalog-pages','customize').props.onClick();
  assert.equal(elements(view(),n=>['all','avalon'].includes(n.props['data-catalog-tab-choice'])).length,0);
  assert.match(strings(by('id','localinfer-tab-choices')), /已在引擎管理中隐藏：Avalon/);
  change('ninfer',false);assert.equal(by('data-model-category','llamacpp').props['aria-selected'],true);
  change('llamacpp',false);assert.equal(by('data-model-category','all').props['aria-selected'],true);
  assert(!tabs().includes('ninfer')&&!tabs().includes('llamacpp'));
  assert.ok(unique(by('id','localinfer-pinned-grid'),'data-model-id','qwen'));
  assert.ok(unique(by('id','localinfer-catalog-grid'),'data-model-id','llamacpp-profile'));
  assert.ok(unique(by('id','localinfer-catalog-grid'),'data-model-id','draft/2'));
  assert.deepEqual(JSON.parse(storage.get('dsh-localinfer:catalog-hidden-tabs:v1')).sort(), ['llamacpp','ninfer']);
  assert.deepEqual(api.data.settings.hiddenBackends,['avalon']);
  assert.equal(controller.getSnapshot().selectedId,'qwen');
  const restored=mount();await restored.controller.refresh();assert.deepEqual(restored.tabs(),tabs());
  api.data.settings.hiddenBackends.push('ninfer');await controller.refresh(true);
  change('basalt', false);change('basalt', true);
  api.data.settings.hiddenBackends=['avalon'];await controller.refresh(true);
  assert(!tabs().includes('ninfer'), 'changing another tab must not forget a currently hidden engine');
  for (const id of tabs().slice(1)) change(id,false);
  assert.deepEqual(tabs(),['all']);assert.equal(elements(view(),n=>n.props['data-model-id']).length,5);
  element(view(),n=>n.type==='button'&&strings(n)==='全部显示').props.onClick();
  assert.deepEqual(tabs(),initial);
  const showAll=element(view(),n=>n.type==='button'&&strings(n)==='全部显示');
  assert.equal(showAll.props['aria-disabled'],true);assert(!showAll.props.disabled);
  let returned=false;by('data-catalog-pages','customize').props.ref.current={focus(){returned=true;}};
  by('className','li-catalog-categories').props.onKeyDown({key:'Escape',preventDefault(){}});
  assert.equal(returned,true);assert.equal(by('data-catalog-pages','customize').props['aria-expanded'],false);
  const unavailable=mount({getItem:()=>'{invalid',setItem:()=>{throw Error('private');}});
  await unavailable.controller.refresh();assert.deepEqual(unavailable.tabs(),initial);
  unavailable.by('data-catalog-pages','customize').props.onClick();unavailable.change('ninfer',false);
  assert.match(strings(unavailable.view()),/仅在当前工作区生效/);assert(!unavailable.tabs().includes('ninfer'));
  assert(!api.calls.some(row=>row.method==='POST'));
});

test('backend tab keyboard navigation respects visible pages and preserves shared search filters',async t=>{
  const data=localinferFixture();data.settings.pinnedModelIds=['qwen'];data.settings.hiddenBackends=['radiance','avalon','sglang','vllm'];
  const {controller,api,React,render,exports}=setup(data);t.after(()=>controller.dispose());await controller.refresh();
  const view=()=>render(React.createElement(exports.Studio,{controller}));
  const pages=()=>elements(view(),n=>n.props['data-model-category']);
  unique(view(),'aria-controls','localinfer-pinned-grid').props.onClick();
  tab(view,'li-catalog-llamacpp');
  assert.equal(unique(view(),'id','localinfer-pinned-grid').props.hidden,true);
  unique(view(),'aria-label','搜索模型库').props.onChange({target:{value:'qwen'}});
  assert.equal(unique(view(),'id','localinfer-pinned-grid').props.hidden,false);
  assert.match(strings(unique(view(),'id','li-catalog-pane-llamacpp')),/上方置顶区/);
  tab(view,'li-catalog-all');
  for (const [key,backend] of [['ArrowLeft','basalt'],['ArrowRight','all'],['End','basalt'],['Home','all'],['ArrowRight','ninfer']]) {
    let focused='';
    const current=pages().filter(n=>n.props.tabIndex===0);assert.equal(current.length,1);
    current[0].props.onKeyDown({key,preventDefault(){},currentTarget:{parentElement:{children:pages().map(btn=>({focus(){focused=btn.props['data-model-category'];}}))}}});
    assert.equal(focused,backend);assert.equal(unique(view(),'data-model-category',backend).props['aria-selected'],true);
    assert.equal(unique(view(),'aria-label','搜索模型库').props.value,'qwen');
    assert.ok(unique(view(),'id','localinfer-card-pinned-qwen'));
  }
  element(view(),n=>n.type==='button'&&strings(n)==='清除筛选').props.onClick();
  assert.equal(unique(view(),'data-model-category','ninfer').props['aria-selected'],true);
  assert.equal(strings(unique(view(),'data-model-category','ninfer')),'Ninfer 1');
  assert.equal(unique(view(),'id','localinfer-pinned-grid').props.hidden,true);
  assert(!api.calls.some(row=>row.method==='POST'));
});

test('library home routes file profiles, detected imports, directory previews, archived versions and downloads independently', async t => {
  const data = catalogFixture(), viewMemory = { current: {} }, visits = [];
  data.archivedModels = [{ id: 'old', archivedAt: '2026-12-01T00:00:00Z', name: 'Old model' }];
  const { controller, api, React, render, exports } = setup(data);
  t.after(() => controller.dispose());
  await controller.refresh();
  let section = 'models', importRequest = null;
  const view = () => render(React.createElement(exports.ModelPicker, { controller, state: controller.getSnapshot(), viewMemory, section,
    openSection: value => { section = value; }, openModel: (...route) => visits.push(route), openSettings: value => visits.push([value]),
    importRequest, requestImport: request => { importRequest = request; } }));
  const by = (key, value) => element(view(), n => n.props[key] === value);
  const go = next => by('data-library-open', next).props.onClick();
  go('files');
  assert.equal(view().props['data-library-section'], 'files');
  by('aria-label', '筛选模型库文件类型').props.onChange({ target: { value: 'main' } });
  by('id', 'localinfer-card-catalog-gguf-0').props.onClick({ preventDefault() {}, stopPropagation() {} });
  element(view(), n => n.type === 'button' && strings(n) === '设置与扫描').props.onClick();
  assert.deepEqual(visits, [['gguf-0', 'parameters', 'catalog'], ['directories']]);
  by('data-bind-model-entry', 'entry-1').props.onClick();
  assert.equal(section, 'models');
  assert.equal(by('name', 'importModelPath').props.value, '/ggufs/model-1.gguf');
  by('aria-label', '关闭模型导入').props.onClick();
  go('archived');
  assert.equal(by('data-archived-models', true).props.open, true);
  assert.match(strings(view()), /Old model/);
  go('files');
  assert.equal(by('aria-label', '筛选模型库文件类型').props.value, 'main');
  go('downloads');
  assert.equal(viewMemory.current.downloadOpen, true);
  assert.ok(by('id', 'localinfer-model-download'));
  go('models');
  assert.equal(viewMemory.current.downloadOpen, false);
  assert.doesNotMatch(JSON.stringify(viewMemory.current), /model-1\.gguf|Old model|archivedAt/);
  assert.equal(api.calls.some(c => c.method === 'POST'), false);
});

test('available local files outside the plan activate only the exact clicked model at its confirmed revision',async t=>{
  for(const mode of ['auto','manual','preset']) {
    const {api,controller,loaded}=liveClient(t), id='qwen';
    const preset={name:'Work',updatedAt:'2026-12-18T00:00:00Z'};
    const choice=mode==='preset'?{mode,...preset}:{mode};
    Object.assign(api.data.models[0],{enabled:false,launchAuto:true,launchPreference:{identity:'local-A',last:choice},launchPresets:[preset]});
    api.data.models[1].enabled=false;
    api.data.settings.pinnedModelIds=mode==='auto'?[id]:[];
    const requestBody=[];
    api.handlers.set('/configure',body=>{
      requestBody.push(body);Object.assign(api.data.models[0],body.patch);
      return reply({ok:true,revision:++api.data.revision});
    });
    api.handlers.set('/operations',body=>{
      requestBody.push(body);return reply({job:{...body,jobId:'job-'+mode,label:'queued',status:'queued'}},202);
    });
    await controller.refresh();
    const tree=()=>loaded.render(loaded.React.createElement(loaded.exports.Studio,{controller}));
    const card=()=>unique(tree(),'data-model-id',id);
    const run=()=>unique(card(),'data-model-quick-action','start');
    assert.doesNotMatch(strings(card()),/已停用|请先勾选|请打开模型|预览自动参数|本机|纳入计划/);
    assert.equal(strings(run()),'启用并启动');assert.equal(run().props.disabled,false);
    assert.equal(await controller.startModel(id),false,'a call not carrying explicit activation cannot enable the profile');
    assert.equal(unique(unique(tree(),'data-model-id','draft/2'),'data-model-quick-action','start').props.disabled,true);
    const stale=run();api.data.revision++;await controller.refresh();
    assert.equal(await stale.props.onClick(),false);assert.deepEqual(requestBody,[]);
    if(mode==='manual'){
      controller.edit(id,{port:'8'});assert.equal(await run().props.onClick(),false);
      assert.deepEqual(requestBody,[]);controller.edit(id,{port:'8089'});
      assert.equal(strings(run()),'保存、启用并启动');
    }
    if(mode==='preset'){
      controller.edit(id,{port:'8089'});assert.equal(await run().props.onClick(),false);assert.deepEqual(requestBody,[]);
      controller.cancelPresetReview();assert.equal(await run().props.onClick(),false);assert.deepEqual(requestBody,[]);
      assert.equal(await unique(card(),'data-preset-start-confirm',id).props.onClick(),true);
    } else assert.equal(await run().props.onClick(),true);
    assert.equal(requestBody.length,2);const [save,launch]=requestBody;
    assert.equal(save.expectedRevision,8);assert.equal(save.id,id);assert.equal(save.patch.enabled,true);
    assert.deepEqual(save.localLaunch,choice);
    if(mode==='manual')assert.equal(save.patch.port,8089);else assert.deepEqual(save.patch,{enabled:true});
    assert.equal(launch.id,id);assert.equal(launch.expectedRevision,9);assert.equal(launch.operation,mode==='manual'?'start':'start-'+mode);
    assert.deepEqual(launch.params,mode==='preset'?preset:{});
    assert.equal(api.data.models[1].enabled,false);assert.equal(controller.getSnapshot().data.models[0].status,'stopped');
    assert.equal(controller.getSnapshot().drafts[id].base.enabled,true);
  }
});

test('library home makes a blocked automatic preview recheck-only and rejects stale quick actions', async t => {
  const data = localinferFixture(), id = 'llamacpp-profile';
  const preset = { name: 'Safe', updatedAt: '2026-12-18T01:02:03.000Z' };
  Object.assign(data.models.find(m => m.id === id), { launchAuto: true, launchPresets: [preset], launchPreference: { identity: 'profile' } });
  const { controller, api, React, render, exports } = setup(data);
  t.after(() => controller.dispose());
  await controller.refresh();
  const actions = [];
  api.handlers.set('/launch', body => {
    actions.push(body.action);
    return reply({ id, mode: 'auto', values: {}, blocked: actions.length === 1 ? 'memory' : false });
  });
  const card = () => element(render(React.createElement(exports.ModelPicker, { controller, state: controller.getSnapshot() })), n => n.props['data-model-id'] === id);
  const quick = action => element(card(), n => n.props['data-model-quick-action'] === action);
  const before = quick('start');
  assert.equal(before.props.disabled, false);
  await controller.previewAutomatic(id, false);
  assert.equal(await before.props.onClick(), false);
  const retry = quick('recheck');
  assert.equal(strings(retry), '重新预检');
  assert.equal(await retry.props.onClick(), true);
  assert.equal(await retry.props.onClick(), false);
  const firstChoice = quick('start');
  await element(card(), n => n.props['data-preset-switch'] === id).props.onChange({ target: { value: 'preset:Safe' } });
  assert.equal(await firstChoice.props.onClick(), false);
  const chosen = quick('start');
  api.data.models.find(m => m.id === id).launchPresets[0].updatedAt = '2026-12-19T02:03:04.000Z';
  await controller.refresh(true);
  assert.equal(quick('start').props.disabled, true);
  assert.equal(await chosen.props.onClick(), false);
  assert.deepEqual(actions, ['preview-auto', 'preview-auto']);
  assert.equal(api.calls.some(c => ['/start', '/stop', '/configure'].includes(c.path)), false);
});


test('engine sections carry the import return path and focus the selected setup and source jobs without submitting', async t => {
  const { controller, api, exports, React, render } = setup(localinferFixture());
  t.after(() => controller.dispose());
  const source = attachSourceBuilds(api);
  source.jobs.push({ id: 'first', type: 'fetch', backendId: 'ninfer', status: 'queued' },
    { id: 'fixture-plan', type: 'build', backendId: 'ninfer', status: 'succeeded', sourcePath: '/verified/ninfer', runtimeImport: { path: '/result/engine' } });
  const jobs = [{ id: 'queued', backendId: 'llamacpp', status: 'queued' },
    { id: 'recover', backendId: 'llamacpp', status: 'succeeded', runtimeImport: { path: '/recover/llama-server' }, registration: { status: 'error', message: 'Registration failed' } }];
  api.handlers.set('/engine-setup', body => {
    if (!body) return reply({ catalog: { backends: [{ id: 'llamacpp', options: [] }] }, jobs });
    assert.deepEqual(body, { action: 'register-runtime', id: 'recover' });
    jobs[1].registration = { status: 'ready', runtimeId: 'recovered' };
    return reply({ job: jobs[1] });
  });
  await controller.refresh(); await controller.refreshEngineSetup(); await controller.refreshSources();
  controller.selectSetupJob('recover'); controller.selectSourceJob('fixture-plan'); await flush();
  controller.edit('qwen', { port: '12345' });
  let section = 'runtimes', resumes = 0, hardware = 0, focusId;
  const view = () => render(React.createElement(exports.EnginesView, {
    controller, state: controller.getSnapshot(), section, focusId, openSection(id, target) { section = id; focusId = target; },
    resumeModelImport() { resumes++; }, openHardware() { hardware++; },
  }));
  const byId = id => element(view(), node => node.props.id === id);
  const action = attr => element(view(), node => node.props[attr]);
  const writes = () => api.calls.filter(call => call.method === 'POST');
  for (const id of ['runtimes', 'install', 'build', 'jobs']) {
    byId('li-engine-' + id).props.onClick();
    assert.equal(byId('li-engine-pane-' + id).props.role, 'tabpanel');
    assert.equal(elements(view(), node => node.props.className === 'ninfer-runtimes').length, Number(id === 'runtimes'));
    assert.equal(elements(view(), node => node.props.id === 'localinfer-engine-setup').length, Number(id === 'install'));
    assert.equal(elements(view(), node => node.props['data-source-job']).length, id === 'jobs' ? 2 : 0);
    assert.equal(elements(view(), node => node.props['data-resume-model-import']).length, 1);
    if (id === 'build') {
      assert.doesNotMatch(strings(view()), /Fixture CPU/);
      action('data-engine-hardware').props.onClick();
    }
  }
  assert.equal(hardware, 1);
  assert.equal(element(view(), node => node.props['data-source-job'] === 'fixture-plan').props['aria-pressed'], true);
  assert.equal(element(view(), node => node.props['data-setup-job'] === 'recover').props['aria-pressed'], true);
  assert.match(strings(view()), /Registration failed.*\/recover\/llama-server.*\/result\/engine.*literal build log/s);
  assert.equal(action('data-source-register').props.disabled, false);
  assert.equal(writes().length, 0);
  await action('data-setup-register').props.onClick();
  assert.match(strings(view()), /运行时已登记.*recovered/);
  action('data-source-use-path').props.onClick();
  assert.equal(section, 'build');
  assert.equal(byId('ninfer-path-buildSource').props.value, '/verified/ninfer');
  action('data-engine-open-job').props.onClick();
  assert.equal(section, 'jobs');
  assert.equal(focusId, 'fixture-plan');
  action('data-resume-model-import').props.onClick();
  assert.equal(resumes, 1);
  assert.equal(controller.getSnapshot().drafts.qwen.value.port, '12345');
  assert.deepEqual(writes().map(call => call.path), ['/engine-setup']);
});

test('directory preview pages and raw files use the actual response, reject stale actions and never register implicitly', async t => {
  const { controller, api, exports, React, render } = setup();
  t.after(() => controller.dispose());
  api.data.library = { entries: [{ path: '/old/saved.gguf', kind: 'main' }] };
  const entries = Array.from({ length: 25 }, (_, i) => ({ id: String(i), path: `/preview/model-${i}.gguf`, kind: 'main', available: true }));
  entries.push({ id: 'extra', path: '/preview/auxiliary.bin', kind: 'auxiliary' });
  const files = Array.from({ length: 50 }, (_, i) => ({ path: `/preview/shard-${i}`, bytes: 80 }));
  api.handlers.set('/scan', ({ register }) => {
    const library = { entries, files, scannedAt: register ? 'registered' : 'preview' };
    if (register) api.data.library = library;
    return reply({ register, found: entries, library });
  });
  await controller.refresh();
  let library = 0, bound = null;
  const view = () => render(React.createElement(exports.SettingsView, {
    controller, state: controller.getSnapshot(), section: 'directories', openSection() {},
    openLibrary() { library++; }, openBinding(entry) { bound = entry.id; },
  }));
  const field = id => element(view(), node => node.props.id === id);
  const action = name => element(view(), node => node.props['data-directory-action'] === name);
  const next = () => element(view(), node => node.props['data-directory-page'] === 'next').props.onClick();
  const rows = () => field('localinfer-scan-detections');
  const edit = value => field('ninfer-model-roots').props.onChange({ target: { value } });
  const scans = () => api.calls.filter(call => call.path === '/scan').map(call => call.body);
  edit(' /preview \n/preview');
  assert.equal(action('scan').props.disabled, true);
  await action('scan').props.onClick();
  assert.deepEqual(scans(), []);
  await action('preview').props.onClick();
  assert.equal(elements(rows(), node => node.type === 'li').length, 24);
  assert.doesNotMatch(strings(view()), /saved\.gguf|model-24\.gguf|打开文件库/);
  next();
  assert.match(strings(rows()), /model-24\.gguf.*auxiliary\.bin/);
  const bindLast = element(rows(), node => node.props['data-bind-model-entry'] === '24').props.onClick;
  const register = action('scan').props.onClick;
  bindLast(); assert.equal(bound, '24'); bound = null;
  element(view(), node => node.props['data-directory-raw']).props.onChange({ target: { checked: true } });
  next(); next();
  assert.match(strings(rows()), /shard-49/);
  assert.equal(elements(rows(), node => node.props['data-bind-model-entry']).length, 0);
  assert.equal(library, 0);
  assert.equal(controller.getSnapshot().data.library.entries[0].path, '/old/saved.gguf');
  edit('/changed');
  assert.match(strings(view()), /目录已变化/);
  assert.equal(action('scan').props.disabled, true);
  bindLast(); await register();
  assert.equal(bound, null);
  assert.deepEqual(scans(), [{ roots: ['/preview'], register: false }]);
  await action('preview').props.onClick();
  assert.equal(action('scan').props.disabled, false);
  const latest = action('scan').props.onClick, respond = api.handlers.get('/scan');
  api.handlers.set('/scan', () => reply({ error: { message: 'Scan failed' } }, 500));
  await action('preview').props.onClick();
  assert.equal(action('scan').props.disabled, true);
  await latest();
  assert.ok(scans().every(body => body.register === false));
  api.handlers.set('/scan', respond);
  await action('preview').props.onClick();
  await action('scan').props.onClick();
  assert.deepEqual(scans().slice(-2), [{ roots: ['/changed'], register: false }, { roots: ['/changed'], register: true }]);
  assert.equal(action('scan').props.disabled, true);
  assert.deepEqual(api.data.settings.modelRoots, ['/models']);
  element(view(), node => node.type === 'button' && strings(node) === '打开文件库').props.onClick();
  assert.equal(library, 1);
});

test('settings policy save and undo preserve an invalid directory draft and disabling coexistence reviews the actual residents', async t => {
  const { controller, api, exports, React, render } = setup();
  t.after(() => controller.dispose());
  api.data.settings.multiModel = true;
  api.data.residentImpact = [{ id: 'draft/2', startedAt: 'second' }, { id: 'qwen', startedAt: 'first' }];
  await controller.refresh();
  const view = () => render(React.createElement(exports.SettingsView, { controller, state: controller.getSnapshot(), section: 'workspace', openSection() {} }));
  const field = id => element(view(), node => node.props.id === id);
  const action = name => element(view(), node => node.type === 'button' && strings(node) === name);
  const writes = () => api.calls.filter(call => call.path === '/settings').map(call => call.body);
  const rootsText = '/invalid\0draft';
  controller.editSettings({ rootsText, enginePath: '/edited' });
  action('撤销修改').props.onClick();
  assert.equal(controller.getSnapshot().settingsDraft.value.rootsText, rootsText);
  assert.equal(field('ninfer-path-enginePath').props.value, '/opt/ninfer/ninfer');
  field('ninfer-path-enginePath').props.onChange({ target: { value: '/policy/engine' } });
  await action('保存设置').props.onClick();
  assert.equal(writes()[0].enginePath, '/policy/engine');
  assert.equal(Object.hasOwn(writes()[0], 'modelRoots'), false);
  assert.equal(controller.getSnapshot().settingsDraft.value.rootsText, rootsText);
  assert.equal(field('localinfer-multi-model').props.checked, true);
  field('localinfer-multi-model').props.onChange({ target: { checked: false } });
  const review = controller.getSnapshot().modeReview;
  assert.deepEqual(json(review.residents), api.data.residentImpact);
  assert.equal(writes().length, 1);
  await controller.confirmModeChange(review);
  assert.deepEqual(writes()[1], { multiModel: false, expectedResidents: api.data.residentImpact });
  assert.equal(field('localinfer-multi-model').props.checked, false);
  assert.equal(controller.getSnapshot().settingsDraft.value.rootsText, rootsText);
});

test('settings subnavigation waits for the one-time key and explicit acknowledgement, without disabling emergency stop', async t => {
  const { controller, api, exports, React, render } = setup();
  t.after(() => controller.dispose());
  const running = { status: 'running', baseURL: 'https://[::1]:44443/v1', host: '::1', port: 44443, modelIds: ['qwen'], sessionId: 'before', canRotateKey: true };
  api.data.publishedApi = running;
  let release;
  api.handlers.set('/published-api', () => new Promise(resolve => {
    release = () => {
      api.data.publishedApi = { ...running, sessionId: 'after' };
      resolve(reply({ ok: true, publishedApi: api.data.publishedApi, apiKey: 'one-time-private-receipt' }));
    };
  }));
  await controller.refresh();
  controller.navigate('settings', 'api');
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const control = name => element(view(), node => node.props['data-published-api-' + name]);
  const policy = () => element(view(), node => node.props.id === 'li-settings-workspace');
  control('rotate-key').props.onClick();
  const pending = control('rotate-confirm').props.onClick();
  assert.equal(policy().props.disabled, true);
  policy().props.onClick();
  assert.equal(controller.getSnapshot().view.section, 'api');
  assert.equal(controller.navigate('engines', 'runtimes'), false);
  release(); await pending;
  assert.equal(controller.getSnapshot().keyReview, 'after');
  assert.equal(controller.navigate('engines', 'runtimes'), false);
  assert.equal(policy().props.disabled, true);
  assert.equal(control('stop').props.disabled, false);
  assert.equal(strings(control('key')), 'one-time-private-receipt');
  assert.doesNotMatch(JSON.stringify(controller.getSnapshot()), /one-time-private-receipt/);
  control('ack').props.onClick();
  assert.equal(controller.getSnapshot().keyReview, null);
  assert.doesNotMatch(strings(view()), /one-time-private-receipt/);
  policy().props.onClick();
  assert.equal(controller.getSnapshot().view.section, 'workspace');
  assert.equal(elements(view(), node => node.props.id === 'localinfer-published-api').length, 0);
});

async function structuredModelView(t, overrides) {
  const data = fixture();
  Object.assign(data.models[0], overrides);
  const { controller, api, render, React, exports } = setup(data);
  t.after(() => controller.dispose());
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  openCard(view, 'qwen');
  const field = id => unique(view(), 'id', id).props;
  const change = (id, value) => field(id).onChange({ target: { value } });
  const click = id => { const button = field(id); assert.ok(!button.disabled); button.onClick(); };
  const patch = () => exports.buildPatch(controller.getSnapshot().drafts.qwen.value, data.schema);
  return { api, controller, view, field, change, click, patch };
}

test('structured model environment keeps colliding names and invalid drafts without overwrites', async t => {
  const secret = 'sample-secret-for-fixture';
  const { api, controller, view, field, change, click, patch } = await structuredModelView(t, { env: { HF_TOKEN: secret, OTHER: 'a:"b"\nline' } });
  const raw = elements(view(), node => node.props.className === 'li-structured-raw');
  assert.equal(raw.length, 3);
  assert.ok(raw.every(node => node.type === 'details' && !node.props.open));
  assert.equal(field('li-model-env-0-value').type, 'password');
  assert.ok(!strings(view()).includes(secret));
  change('li-model-env-1-name', 'HF_TOKEN');
  assert.match(field('ninfer-json-env').value, /HF_TOKEN[\s\S]+HF_TOKEN/);
  assert.equal(field('ninfer-json-env')['aria-invalid'], true);
  assert.throws(patch, /不能重复/);
  assert.equal(await controller.save('qwen'), false);
  tab(view, 'li-detail-test'); tab(view, 'li-detail-parameters');
  assert.equal(field('li-model-env-0-value').value, secret);
  assert.equal(field('li-model-env-1-value').value, 'a:"b"\nline');
  change('li-model-env-1-name', 'OTHER');
  click('li-model-env-add');
  change('li-model-env-2-value', 'false');
  assert.throws(patch, /环境变量/);
  change('li-model-env-2-name', '__proto__');
  assert.deepEqual(json(patch().env), { HF_TOKEN: secret, OTHER: 'a:"b"\nline', ['__proto__']: 'false' });
  click('li-model-env-1-remove');
  assert.deepEqual(JSON.parse(field('ninfer-json-env').value), { HF_TOKEN: secret, ['__proto__']: 'false' });
  change('ninfer-json-env', '{"ABC":"1","\\u0041BC":"2"}');
  assert.throws(patch, /不能重复/);
  change('ninfer-json-env', '{"ABC":"\\u0000"}');
  assert.throws(patch, /空字符/);
  change('ninfer-json-env', '{"broken":');
  assert.equal(elements(view(), node => node.props.id === 'li-model-env-add').length, 0);
  click('li-model-args-add');
  assert.equal(field('ninfer-json-env').value, '{"broken":');
  assert.equal(await controller.save('qwen'), false);
  assert.ok(!api.calls.some(({ path }) => ['/configure', '/start'].includes(path)));
});

test('structured model argv preserves ordered tokens, repeated flags, blanks, whitespace and explicit false', async t => {
  const extraArgs = ['--future', '  x y  ', '--future', '', '--foo=bar', '--', '$(literal)'];
  const { api, controller, field, change, click, patch } = await structuredModelView(t, { extraArgs, options: { 'flash-attn': false, future: 'kept' } });
  assert.equal(field('li-model-args-0-up').disabled, true);
  assert.equal(field('li-model-args-6-down').disabled, true);
  click('li-model-args-4-up'); click('li-model-args-3-down');
  assert.deepEqual(json(patch().extraArgs), extraArgs);
  click('li-model-args-4-remove'); click('li-model-args-add');
  change('li-model-args-6-value', '  "quoted" ∆  ');
  const expected = ['--future', '  x y  ', '--future', '', '--', '$(literal)', '  "quoted" ∆  '];
  assert.deepEqual(JSON.parse(field('ninfer-json-args').value), expected);
  change('ninfer-json-args', '["--api-key", "private", "--token=secret", "--max-tokens", "8"]');
  assert.equal(field('li-model-args-1-value').type, 'password');
  assert.equal(field('li-model-args-2-value').type, 'password');
  assert.equal(field('li-model-args-4-value').type, 'text');
  change('ninfer-json-args', '[false]');
  assert.equal(field('ninfer-json-args')['aria-invalid'], true);
  assert.equal(await controller.save('qwen'), false);
  change('ninfer-json-args', JSON.stringify(expected));
  assert.ok(!api.calls.some(({ path }) => ['/configure', '/start'].includes(path)));
  assert.equal(await controller.save('qwen'), true);
  const sent = api.calls.find(({ path }) => path === '/configure').body.patch;
  assert.deepEqual(sent.extraArgs, expected);
  assert.deepEqual(sent.options, { 'flash-attn': false, future: 'kept' });
});

test('structured model efforts edit labels, ordering and defaults while retaining malformed JSON', async t => {
  const { controller, view, field, change, click, patch } = await structuredModelView(t, { reasoningEfforts: [{ id: 'none' }], defaultReasoningEffort: 'none' });
  assert.equal(field('li-model-efforts-0-remove').disabled, true);
  click('li-model-efforts-add');
  change('li-model-efforts-1-id', 'high');
  change('li-model-efforts-1-value', '深入思考');
  click('li-model-efforts-1-up');
  change('ninfer-reasoning-default', 'high');
  assert.deepEqual(json(patch().reasoningEfforts), [{ id: 'high', name: '深入思考' }, { id: 'none' }]);
  assert.equal(patch().options['default-reasoning-effort'], 'high');
  click('li-model-efforts-0-remove');
  assert.equal(field('ninfer-reasoning-default')['aria-invalid'], true);
  assert.equal(await controller.save('qwen'), false);
  change('ninfer-reasoning-default', 'none');
  change('ninfer-reasoning-efforts', '["none", {"id":"medium","name":"均衡"}]');
  assert.equal(field('li-model-efforts-1-value').value, '均衡');
  change('li-model-efforts-1-value', '');
  assert.deepEqual(json(patch().reasoningEfforts), [{ id: 'none' }, { id: 'medium' }]);
  change('ninfer-reasoning-efforts', '["none",');
  change('ninfer-reasoning-mode', 'toggle');
  assert.equal(field('ninfer-reasoning-efforts').value, '["none",');
  assert.match(strings(view()), /推理档位须为有效的 JSON 数组/);
  assert.equal(field('ninfer-reasoning-default').disabled, true);
  assert.equal(await controller.save('qwen'), false);
});

const cudaA = 'GPU-aaaaaaaa-1111-2222-3333-444444444444';
const cudaB = 'GPU-bbbbbbbb-1111-2222-3333-555555555555';
const cudaBinding = (...uuids) => ({ type: 'cuda', uuids });
function cudaClientFixture() {
  const data = ggufFixture(), GiB = 1024 ** 3;
  const gpu = { vendor: 'nvidia', memoryTotalBytes: 16 * GiB, memoryUsedBytes: 6 * GiB, memoryAvailableBytes: 10 * GiB };
  Object.assign(data.hardware, { memoryKind: 'discrete', gpus: [
    { ...gpu, name: 'First GPU', uuid: cudaA, index: 7 }, { ...gpu, name: 'Second GPU', uuid: cudaB, index: 2 },
    { ...gpu, name: 'Missing identity', index: 3 },
  ] });
  data.runtimes[0].capabilities = { cuda: true };
  data.schemas.llamacpp.push({ key: 'tensor-split', type: 'string' }, { key: 'n-gpu-layers', type: 'number' });
  return data;
}

test('local CUDA selections use ordered UUIDs and share the full parameter editor; saved, missing and measured GPUs stay distinct', async t => {
  const data = cudaClientFixture(), id = 'llamacpp-profile';
  const model = data.models.find(row => row.id === id);
  Object.assign(model, { status: 'running', pid: 77, deviceBinding: cudaBinding(cudaB), launchScript: 'llama-server' });
  data.occupancy.models = [{ id, pid: 77, gpuAllocations: [{ uuid: cudaA, index: 7, bytes: 1024 ** 3 }] }];
  const { api, controller, render, React, exports } = setup(data);
  t.after(() => controller.dispose());
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  assert.match(strings(unique(view(), 'data-model-id', id)), /GPU 配置：#2 Second GPU/);
  controller.openModel(id);
  const prop = (key, value = true) => unique(view(), 'data-gpu-' + key, value).props;
  const panel = () => unique(view(), 'data-device-assignment', true);
  const value = () => controller.getSnapshot().drafts[id].value;
  assert.match(strings(panel()), /已用 6 GiB · 可用 10 GiB/);
  assert.match(strings(panel()), /进程实测：#7 First GPU · 1 GiB/);
  assert.equal(prop('uuid', cudaB).checked, true);
  assert.equal(elements(panel(), n => n.props.type === 'checkbox' && n.props.disabled).length, 1);
  prop('uuid', cudaA).onChange({ target: { checked: true } });
  assert.deepEqual(json(value().deviceBinding), cudaBinding(cudaB, cudaA));
  prop('earlier', cudaA).onClick();
  assert.deepEqual(json(value().deviceBinding), cudaBinding(cudaA, cudaB));
  prop('split', 'equal').onClick();
  prop('ratio', 0).onChange({ target: { value: '3' } });
  assert.equal(value().options['tensor-split'], '3,1');
  controller.editOption(id, 'tensor-split', '2,5');
  assert.equal(prop('ratio', 1).value, '5');
  controller.editOption(id, 'tensor-split', '0,0');
  assert.equal(await controller.save(id), false);
  assert.match(strings(panel()), /不能全为零/);
  prop('split', 'clear').onClick();
  prop('restore').onClick();
  assert.deepEqual(json(value().deviceBinding), cudaBinding(cudaB));
  api.data.hardware.gpus[1].uuid = 'GPU-cccccccc-1111-2222-3333-555555555555';
  await controller.refresh();
  assert.match(strings(panel()), /不会自动替换/);
  assert.equal(prop('missing', cudaB).disabled, undefined);
  assert.deepEqual(json(value().deviceBinding), cudaBinding(cudaB));
  prop('clear').onClick();
  assert.equal(await controller.save(id), true);
  assert.equal(api.calls.find(call => call.path === '/configure').body.patch.deviceBinding, null);
});

test('raw visibility variables survive until explicitly removed; binding travels separately from argv, previews and presets restore null', async t => {
  const data = cudaClientFixture(), id = 'qwen';
  data.models[0].env = { CUDA_VISIBLE_DEVICES: '0,1', other: 'keep' };
  data.models[0].launchScript = 'ninfer';
  const { api, controller, render, React, exports } = setup(data);
  t.after(() => controller.dispose());
  await controller.refresh(); controller.openModel(id);
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const prop = (key, value = true) => unique(view(), 'data-gpu-' + key, value).props;
  const draft = () => controller.getSnapshot().drafts[id].value;
  prop('mode').onChange({ target: { value: 'manual' } });
  prop('uuid', cudaB).onChange({ target: { checked: true } });
  assert.match(strings(view()), /手动绑定与 CUDA_VISIBLE_DEVICES 冲突/);
  assert.equal(await controller.save(id), false);
  assert.deepEqual(JSON.parse(draft().envText), data.models[0].env);
  prop('unset', 'CUDA_VISIBLE_DEVICES').onClick();
  assert.deepEqual(JSON.parse(draft().envText), { other: 'keep' });
  const binding = cudaBinding(cudaB);
  const preview = exports.buildPatch(draft(), data.schema);
  assert.deepEqual(json(preview.deviceBinding), binding);
  assert.deepEqual(json(preview.env), { other: 'keep' });
  for (const change of [{ deviceBinding: cudaBinding() }, { deviceBinding: cudaBinding('GPU-123') },
    { deviceBinding: cudaBinding(cudaA, cudaA.toUpperCase()) }, { nodeId: 'remote' }, { connectMode: 'endpoint' },
    { envText: '{"nvidia_visible_devices":""}' }, { envText: '{"OTHER":"1","OTHER":"2"}' }]) {
    assert.throws(() => exports.buildPatch({ ...draft(), ...change }, data.schema));
  }
  api.handlers.set('/launch', body => reply({ script: 'ninfer', patch: body.action === 'load-preset' ? { deviceBinding: null } : { options: { threads: 12 } } }));
  controller.editLaunchScript(id, 'ninfer --threads 12');
  assert.equal(await controller.parseLaunch(id), true);
  assert.deepEqual(api.calls.find(call => call.path === '/launch').body.patch.deviceBinding, binding);
  assert.deepEqual(json(draft().deviceBinding), binding, 'argv parsing cannot drop an environment-only constraint');
  assert.equal(await controller.loadLaunchPreset(id, 'legacy'), true);
  assert.equal(draft().deviceBinding, null);
  controller.edit(id, { deviceBinding: binding });
  api.handlers.set('/launch', () => reply({ script: 'ninfer', patch: { options: {} } }));
  assert.equal(await controller.loadLaunchPreset(id, 'pre-binding'), true);
  assert.equal(draft().deviceBinding, null);
});

test('CUDA imports honor CPU profiles, runtime evidence, shared memory and the native tensor-parallel setting', async t => {
  const data = cudaClientFixture();
  data.hardware.memoryKind = 'unified';
  const { api, controller, render, React, exports } = setup(data);
  t.after(() => controller.dispose());
  await controller.refresh();
  const view = () => render(React.createElement(exports.ModelImport, { controller, state: controller.getSnapshot(), initialBackend: 'llamacpp',
    initialEntry: { path: '/models/test.gguf', name: 'GPU fixture' }, close() {} }));
  const prop = (key, value = true) => unique(view(), 'data-gpu-' + key, value).props;
  const change = (id, value) => unique(view(), 'id', id).props.onChange({ target: { value } });
  assert.match(strings(view()), /CPU 起步配置不能绑定/);
  change(launchProfileField, 'engine-default');
  change('localinfer-import-runtime', 'llama');
  prop('mode').onChange({ target: { value: 'manual' } });
  prop('uuid', cudaB).onChange({ target: { checked: true } });
  assert.match(strings(view()), /统一内存 · 已用 64 GiB · 可用 64 GiB/);
  assert.doesNotMatch(strings(view()), /已用 6 GiB/);
  change('ninfer-path-importDevice', '0');
  assert.match(strings(view()), /手动绑定与 CUDA_VISIBLE_DEVICES 冲突/);
  prop('unset', 'CUDA_VISIBLE_DEVICES').onClick();
  assert.equal(unique(view(), 'id', 'ninfer-path-importDevice').props.value, '');
  change('localinfer-import-backend', 'sglang');
  change('localinfer-import-runtime', 'sg-python');
  prop('uuid', cudaA).onChange({ target: { checked: true } });
  prop('tp', 'tp-size').onChange({ target: { value: '2' } });
  assert.equal(unique(view(), 'id', 'localinfer-import-option-tp-size').props.value, '2');
  api.handlers.set('/models', () => reply({ ok: true, id: 'bound' }));
  await view().props.onSubmit({ preventDefault() {} });
  const created = api.calls.find(call => call.path === '/models').body.model;
  assert.deepEqual(created.deviceBinding, cudaBinding(cudaB, cudaA));
  assert.deepEqual(created.env, {});
  assert.equal(created.options['tp-size'], 2);
  const draft = { ...exports.makeModelImportDraft(data, 'llamacpp'), name: 'gguf', modelPath: '/test.gguf', engineRuntimeId: 'llama', deviceBinding: cudaBinding(cudaA) };
  assert.equal(exports.modelImportInput(draft, data).launchProfile, 'engine-default');
  assert.throws(() => exports.modelImportInput({ ...draft, launchProfile: 'cpu' }, data), /CPU/);
  assert.throws(() => exports.modelImportInput({ ...draft, options: { 'n-gpu-layers': 0 } }, data), /已禁用 GPU/);
  assert.throws(() => exports.modelImportInput({ ...draft, options: { 'main-gpu': '1' } }, data), /逻辑设备/);
  data.runtimes[0].env = { GGML_CUDA_VISIBLE_DEVICES: cudaA };
  assert.throws(() => exports.modelImportInput(draft, data), /运行时已设置/);
  delete data.runtimes[0].env;
  data.runtimes[0].capabilities.cuda = false;
  assert.throws(() => exports.modelImportInput(draft, data), /未报告 CUDA/);
});

function resourceMonitorFixture(storage) {
  const view = overviewFixture(storage), { data, sample } = view, GiB = 1024 ** 3;
  sample.occupancy.pools[0].kind = 'system';
  sample.hardware.gpus = [
    { name: 'Twin', index: 3, uuid: 'GPU-abcd', pciBusId: '00000000:03:00.0', memoryTotalBytes: 24 * GiB,
      memoryUsedBytes: 7 * GiB, memoryAvailableBytes: 16 * GiB, utilization: 62, temperature: 55, powerWatts: 102.5 },
    { name: 'Twin', index: 1, uuid: 'GPU-ef01', memoryTotalBytes: 48 * GiB, memoryUsedBytes: 0, utilization: 0, temperature: null, powerWatts: 0 },
  ];
  data.models[0].deviceBinding = { type: 'cuda', uuids: ['GPU-ef01'] };
  data.models.push({ id: 'second', name: 'Main', status: 'stopped', deviceBinding: { type: 'cuda', uuids: ['GPU-abcd', 'GPU-beef'] } });
  sample.occupancy.models[0].gpuAllocations = [{ uuid: 'GPU-ABCD', index: 3, bytes: 5 * GiB }];
  return view;
}

test('GPU overview separates identical devices, measured instances, saved bindings and unmapped targets', () => {
  const { header, hardware, data, sample, mode, requests } = resourceMonitorFixture();
  const gpu = id => unique(header(), 'data-resource-gpu', id);
  const detail = id => unique(hardware(), 'data-hardware-gpu', id);
  const part = (id, key) => strings(unique(detail(id), key, true));
  assert.equal(unique(header(), 'data-resource-group', true).props.value, 'gpu');
  assert.equal(element(header(), n => n.props.className === 'li-resource-hosts').props.tabIndex, 0);
  assert.match(strings(gpu('GPU-abcd')), /GPU 3.*Twin.*62%.*7 GiB \/ 24 GiB.*55°C.*102.5 W.*Main.*owned.*5 GiB/);
  assert.match(strings(gpu('GPU-ef01')), /GPU 1.*Twin.*0%.*0 GiB \/ 48 GiB.*0 W/);
  assert.doesNotMatch(strings(gpu('GPU-ef01')), /Main|owned|55°C|102.5 W/);
  assert.match(part('GPU-abcd', 'data-gpu-allocations'), /Main.*owned.*PID 74.*5 GiB/);
  assert.match(part('GPU-abcd', 'data-gpu-plans'), /Main.*second/);
  assert.doesNotMatch(part('GPU-abcd', 'data-gpu-plans'), /owned/);
  assert.match(part('GPU-ef01', 'data-gpu-plans'), /owned/);
  assert.match(strings(unique(hardware(), 'data-unverified-plans', 'local')), /GPU-beef.*second/);
  assert.equal(elements(hardware(), n => 'data-vram-pool' in n.props).length, 2);
  assert.doesNotMatch(strings(header()), /second|23 GiB|GPU-beef/);
  assert.match(strings(unique(header(true), 'data-resource-gpu', 'GPU-abcd')), /GPU 3.*62%.*7 GiB \/ 24 GiB/);
  assert.equal(header().props['data-mode'], 'full');
  mode('collapsed'); assert.equal(elements(header(), node => node.props['data-resource-gpu']).length, 0);
  mode('full');
  const measured = sample.occupancy.models[0];
  measured.pid = 75; assert.doesNotMatch(strings(gpu('GPU-abcd')), /Main/);
  measured.pid = 74; measured.gpuAllocations = [{ uuid: 'GPU-ffff', index: 3, bytes: 987 }, { index: 1, bytes: 321 }];
  assert.doesNotMatch(strings(header()), /Main/, 'indexes and display names cannot replace a measured UUID');
  delete measured.gpuAllocations;
  assert.doesNotMatch(strings(header()), /Main|23 GiB/, 'aggregate allocation is never spread across devices');
  unique(hardware(), 'data-process-attribution', 'local').props.onToggle({ currentTarget: { open: true } });
  assert.match(strings(unique(hardware(), 'data-process-attribution', 'local')), /owned.*23 GiB/);
  measured.gpuAllocations = [{ uuid: 'GPU-abcd', index: 3, bytes: null }];
  assert.match(part('GPU-abcd', 'data-gpu-allocations'), /owned.*未知/);
  data.models[0].status = 'stopped'; assert.doesNotMatch(strings(header()), /Main/);
  assert.deepEqual(requests, []);
});

test('GPU pins survive reordering and view changes, stay scoped to the pinned host and never grant SSH consent', () => {
  const storage = new Map(), localStorage = { getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v) };
  const first = resourceMonitorFixture(localStorage), { header, hardware, data, requests } = first;
  data.nodes[1].hardware = { memoryKind: 'discrete', gpus: first.sample.hardware.gpus.map(gpu => ({ ...gpu })) };
  const shown = tree => elements(tree, n => n.props['data-resource-gpu']).map(n => [n.props['data-gpu-host'], n.props['data-resource-gpu']]);
  const group = (view, value) => unique(view(), 'data-resource-group', true).props.onChange({ target: { value } });
  const unpin = (host, uuid) => unique(unique(hardware(), 'data-hardware-host', host), 'data-gpu-pin', uuid).props.onChange({ target: { checked: false } });
  assert.equal(shown(header()).length, 4);
  assert.doesNotMatch(strings(unique(hardware(), 'data-hardware-host', 'worker')), /owned|second|PID 74/);
  unpin('local', 'GPU-ef01'); unpin('worker', 'GPU-abcd');
  assert.deepEqual(shown(header()), [['local', 'GPU-abcd'], ['worker', 'GPU-ef01']]);
  group(header, 'host'); assert.deepEqual(shown(header()), []);
  const stored = JSON.parse(storage.get('dsh-localinfer:resource-overview:v1'));
  assert.deepEqual(stored, { mode: 'full', hostIds: null, groupBy: 'host', gpuPins: [['local', ['GPU-abcd']], ['worker', ['GPU-ef01']]] });
  assert.deepEqual(requests, []);
  const restored = resourceMonitorFixture(localStorage); restored.data.nodes = data.nodes;
  restored.sample.hardware.gpus.reverse(); restored.sample.hardware.gpus[1].index = 8;
  [restored.data.nodes[1], restored.data.nodes[2]] = [restored.data.nodes[2], restored.data.nodes[1]];
  assert.deepEqual(shown(restored.header()), []);
  group(restored.header, 'gpu');
  assert.deepEqual(shown(restored.header()), [['local', 'GPU-abcd'], ['worker', 'GPU-ef01']]);
  assert.match(strings(unique(restored.header(), 'data-resource-gpu', 'GPU-abcd')), /GPU 8/);
  restored.sample.hardware.gpus[1].uuid = 'GPU-bfff';
  assert.deepEqual(shown(restored.header()), [['worker', 'GPU-ef01']], 'never silently repin another device at the same index');
  unique(restored.hardware(), 'data-gpu-reset', 'local').props.onClick();
  assert.deepEqual(shown(restored.header()), [['local', 'GPU-ef01'], ['local', 'GPU-bfff'], ['worker', 'GPU-ef01']]);
  assert.deepEqual(restored.requests, []);
});

test('GPU display avoids double counting unified memory, rejects unsafe pin data and handles missing sensors', () => {
  const storage = new Map([['dsh-localinfer:resource-overview:v1', JSON.stringify({ gpuPins: [['local', ['GPU-abc/secret']], ['bad/path', ['GPU-abc']]] })]]);
  const { sample, header, hardware, mode } = resourceMonitorFixture({ getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v) });
  sample.occupancy.pools[0].kind = 'unified';
  const [one, two] = sample.hardware.gpus;
  sample.hardware.gpus = [one];
  assert.equal(unique(header(), 'data-resource-group', true).props.value, 'host');
  assert.equal(elements(header(), n => n.props['data-resource-gpu']).length, 0);
  assert.equal(strings(unique(unique(header(), 'data-resource-host', 'local'), 'data-resource-ring', 'observed')), '75%');
  sample.hardware.gpus.push(two);
  assert.match(strings(unique(header(), 'data-resource-gpu', 'GPU-abcd')), /共享内存/);
  assert.equal(elements(hardware(), n => 'data-vram-pool' in n.props).length, 0);
  assert.doesNotMatch(strings([header(), hardware()]), /24 GiB|48 GiB/);
  sample.occupancy.pools[0].kind = 'system';
  one.measurementStale = true; two.sharesSystemMemory = true;
  const stale = unique(header(), 'data-resource-gpu', 'GPU-abcd');
  assert.match(strings(stale), /旧快照.*— \/ 24 GiB/);
  assert.doesNotMatch(strings(stale), /62%|55°C|102.5 W|Main|7 GiB/);
  assert.equal(elements(hardware(), n => 'data-vram-pool' in n.props).length, 1);
  delete one.uuid; two.uuid = 'GPU-secret/path'; two.pciBusId = 'private.example';
  assert.equal(unique(hardware(), 'data-gpu-pin', '0000:03:00.0').props.disabled, false);
  assert.equal(unique(hardware(), 'data-gpu-pin', 'GPU 1').props.disabled, true);
  mode('compact');
  assert.doesNotMatch(JSON.stringify([...storage]), /secret|path|private|gpuPins/);
  assert.doesNotMatch(strings([header(), hardware()]), /NaN|Infinity|undefined/);
});

test('GPU attribution rejects duplicate identifiers and mismatched process samples', () => {
  const { sample, hardware, header } = resourceMonitorFixture();
  const row = sample.occupancy.models[0], [one, two] = sample.hardware.gpus;
  two.uuid = one.uuid;
  assert.doesNotMatch(strings(header()), /Main/);
  assert.match(strings(unique(hardware(), 'data-unverified-plans', 'local')), /GPU-abcd/);
  two.uuid = 'GPU-ef01';
  row.gpuAllocations.push({ ...row.gpuAllocations[0] });
  assert.doesNotMatch(strings(header()), /Main/);
  row.gpuAllocations.pop(); row.external = true;
  assert.doesNotMatch(strings(header()), /Main/);
  row.external = false; sample.occupancy.models.push({ ...row });
  assert.doesNotMatch(strings(header()), /Main/);
  sample.occupancy.models.pop();
  assert.match(strings(header()), /Main/);
});

test('GPU view, hardware bindings and selection controls follow the active language', async t => {
  const { exports, hardware, header } = resourceMonitorFixture(), api = backend();
  const en = JSON.parse(await readFile(new URL('../lib/locale-en.json', import.meta.url), 'utf8'));
  api.handlers.set('/locale/en', () => reply(en));
  const controller = exports.createController(api.runtime); t.after(() => controller.dispose());
  await controller.setLanguage('en');
  assert.match(strings(header()), /Measured allocations.*By GPU.*By host/);
  assert.match(strings(hardware()), /GPUs and allocations.*Saved bindings.*Unverified GPU bindings/);
  assert.doesNotMatch(strings([header(), hardware()]), /\p{Script=Han}/u);
});

test('local GPU advice respects tensor parallelism, live allocations and active bindings; only an explicit click changes the draft', async t => {
  const data = cudaClientFixture(), id = 'sglang-profile', GiB = 1024 ** 3;
  const [first, second] = data.hardware.gpus, third = 'GPU-cccccccc-1111-2222-3333-666666666666';
  const hardware = { memoryKind: 'discrete', gpuSampledAt: new Date().toISOString(), gpus: [
    { ...first, utilization: 1 }, { ...second, utilization: 0, memoryAvailableBytes: 12 * GiB, memoryUsedBytes: 4 * GiB },
    { ...second, name: 'Reserved', uuid: third, index: 8, utilization: 0, memoryAvailableBytes: 15 * GiB, memoryUsedBytes: GiB },
  ] };
  const occupancy = { models: [] };
  Object.assign(data.models[0], { status: 'starting', deviceBinding: cudaBinding(third) });
  Object.assign(data.models.find(row => row.id === id), { options: { 'tp-size': 2, dtype: 'auto' }, env: { OTHER: 'keep' }, extraArgs: ['--log-level', 'debug'] });
  const { api, controller, render, React, exports } = setup(data);
  t.after(() => controller.dispose());
  await controller.refresh(); controller.openModel(id);
  let sample = { hardware, occupancy };
  controller.getTelemetry = () => sample;
  const panel = () => unique(render(React.createElement(exports.Studio, { controller })), 'data-device-assignment', true);
  const apply = () => elements(panel(), row => row.props['data-gpu-suggest'])[0]?.props;
  const draft = () => controller.getSnapshot().drafts[id].value;
  const before = json(draft());
  assert.match(strings(panel()), /Second GPU.*12 GiB.*First GPU.*10 GiB.*未核验/);
  assert.doesNotMatch(strings(panel()), /Reserved/);
  const prior = apply();
  sample = { ...sample, occupancy: { models: [{ id: 'other', gpuAllocations: [{ uuid: cudaA.toUpperCase() }] }] } };
  assert.equal(apply(), undefined, 'not enough free cards for TP=2');
  prior.onClick();
  assert.deepEqual(json(draft()), before, 'an old suggestion cannot apply after a new sample');
  sample = { hardware, occupancy };
  apply().onClick();
  assert.deepEqual(json(draft()), { ...before, deviceBinding: cudaBinding(cudaB, cudaA) });
  hardware.gpus[1].utilization = 100;
  assert.equal(apply(), undefined);
  assert.deepEqual(json(draft().deviceBinding), cudaBinding(cudaB, cudaA));
  assert.ok(!api.calls.some(call => ['/configure', '/start', '/launch'].includes(call.path)));
});

test('GPU advice needs fresh, distinct dedicated NVIDIA readings and never overrides a user or runtime constraint', async t => {
  const data = cudaClientFixture(), id = 'llamacpp-profile';
  const [a, b] = data.hardware.gpus.map(gpu => ({ ...gpu, utilization: 0 }));
  const current = { memoryKind: 'discrete', gpuSampledAt: new Date().toISOString(), gpus: [a, b] };
  const { api, controller, render, React, exports } = setup(data);
  t.after(() => controller.dispose());
  await controller.refresh(); controller.openModel(id);
  const sample = { hardware: current, occupancy: { models: [] } };
  controller.getTelemetry = () => sample;
  const panel = () => unique(render(React.createElement(exports.Studio, { controller })), 'data-device-assignment', true);
  const advised = () => elements(panel(), row => row.props['data-gpu-suggest']).length;
  assert.equal(advised(), 1);
  for (const change of [{ gpus: [a] }, { memoryKind: 'unified' }, { identityCached: true }, { gpuSampledAt: null },
    { gpuSampledAt: '2001-01-01T00:00:00Z' }, { gpus: [a, { ...b, measurementStale: true }] },
    { gpus: [a, { ...b, vendor: 'amd' }] }, { gpus: [a, { ...b, uuid: cudaA.toUpperCase() }] },
    { gpus: [a, { ...b, uuid: 'GPU-bbbb' }] }, { gpus: [a, { ...b, sharesSystemMemory: true }] }]) {
    sample.hardware = { ...current, ...change };
    assert.equal(advised(), 0, JSON.stringify(change));
  }
  sample.hardware = current;
  sample.stale = true; assert.equal(advised(), 0); sample.stale = false;
  b.utilization = 90;
  assert.match(strings(panel()), /First GPU/); assert.doesNotMatch(strings(panel()), /Second GPU/);
  controller.editOption(id, 'tensor-split', '1,1');
  assert.equal(advised(), 0);
  b.utilization = 0; assert.equal(advised(), 1);
  a.computeCapability = '8.9'; b.computeCapability = '9.0'; assert.equal(advised(), 0);
  b.computeCapability = '8.9'; assert.equal(advised(), 1);
  controller.edit(id, { deviceBinding: cudaBinding(cudaB, cudaA) });
  assert.equal(advised(), 0);
  controller.edit(id, { deviceBinding: null, envText: '{"CUDA_VISIBLE_DEVICES":"1"}' });
  assert.equal(advised(), 0);
  controller.edit(id, { envText: '{}', extraArgsText: '["-dev", "CUDA0"]' });
  assert.equal(advised(), 0);
  controller.edit(id, { extraArgsText: '[]' });
  api.data.runtimes[0].env = { SGLANG_DEVICE: 'cpu' };
  await controller.refresh(); assert.equal(advised(), 0);
  api.data.runtimes[0].env = {}; api.data.runtimes[0].extraArgs = ['--device=CUDA0'];
  await controller.refresh(); assert.equal(advised(), 0);
  api.data.runtimes[0].extraArgs = []; await controller.refresh();
  const en = JSON.parse(await readFile(new URL('../lib/locale-en.json', import.meta.url), 'utf8'));
  api.handlers.set('/locale/en', () => reply(en)); await controller.setLanguage('en');
  assert.match(strings(panel()), /Suggested GPUs.*Model fit has not been verified.*Apply GPUs to draft only/);
});

test('applying local GPU advice in the import form does not submit or switch the launch profile', async t => {
  const data = cudaClientFixture(), { api, controller, render, React, exports } = setup(data);
  t.after(() => controller.dispose());
  await controller.refresh();
  const sample = { hardware: { memoryKind: 'discrete', gpuSampledAt: new Date().toISOString(),
    gpus: data.hardware.gpus.map(gpu => ({ ...gpu, utilization: 0 })) }, occupancy: { models: [] } };
  controller.getTelemetry = () => sample;
  const view = () => render(React.createElement(exports.ModelImport, { controller, state: controller.getSnapshot(), initialBackend: 'llamacpp', close() {} }));
  unique(view(), 'id', 'localinfer-import-runtime').props.onChange({ target: { value: 'llama' } });
  assert.equal(elements(view(), node => node.props['data-gpu-suggest']).length, 0, 'CPU profile');
  unique(view(), 'id', launchProfileField).props.onChange({ target: { value: 'engine-default' } });
  const button = unique(view(), 'data-gpu-suggest', true);
  assert.equal(button.props.type, 'button'); button.props.onClick();
  assert.equal(unique(view(), 'data-gpu-uuid', cudaA).props.checked, true);
  assert.equal(unique(view(), 'id', launchProfileField).props.value, 'engine-default');
  assert.ok(!api.calls.some(call => ['/models', '/start', '/launch'].includes(call.path)));
});

async function instanceWorkspace(t) {
  const data=cudaClientFixture(); data.revision=17; data.settings.multiModel=true;
  data.nodes=[{id:'local',kind:'local',name:'Local'},
    {id:'peer',kind:'ssh',name:'Worker',enabled:true,rpcEndpoint:'[fd00::1]:50001',rpcWorker:{status:'running',device:'CUDA0'}},
    {id:'gone',kind:'ssh',enabled:false,rpcEndpoint:'[fd00::2]:50001'},
    {id:'missing',kind:'ssh',enabled:true}];
  const id='llamacpp-profile', key='instance-copy';
  const template=data.models.find(m=>m.id===id);
  Object.assign(template,{name:'Language model',modelPath:'/legacy/original.gguf',artifactPath:'/local/current.gguf',
    options:{'ctx-size':4096},enabled:false,env:{TEST_OVERRIDE:'not-to-be-echoed'}});
  Object.assign(data.runtimes[0], {capabilities:{rpc:true,cuda:true},flags:['rpc','ctx-size','n-gpu-layers','tensor-split']});
  data.cluster={rpc:{serverPath:data.runtimes[0].path,clientSupported:true}};
  const {controller,api,exports,React,render}=setup(data);t.after(()=>controller.dispose());
  attachDeployments(api,{configured:true,models:[{id:'fixed',name:'fixed TP2',backendId:'tensorfold',nodeIds:['local','peer'],status:'stopped',actions:[],launchEditor:true,launchEditorEditable:true}]});
  api.handlers.set('/deployments/launch',body=>reply({id:body.id,editable:true,fields:[{key:'CONTEXT',type:'integer',group:'Limits',label:'Context'}],
    values:{CONTEXT:65536},extraArgs:[],laneContexts:[],revision:'r1'}));
  api.handlers.set('/models',body=>{
    assert(['preview-copy','copy'].includes(body.action));assert.equal(body.expectedRevision,api.data.revision);
    const preview=body.action==='preview-copy';
    const result={ok:true,preview,revision:api.data.revision+Number(!preview),id:key,port:body.port || 22123,name:body.name,
      engineType:'llamacpp',enabled:body.enabled,engineRuntimeId:body.engineRuntimeId||'',deviceBinding:body.deviceBinding,
      rpcNodeIds:body.rpcNodeIds,tensorSplit:body.tensorSplit||'',warnings:['fixture reviewed'],options:{...template.options,...body.options}};
    if(!preview) {
      assert.equal(body.port,22123);api.data.revision++;
      api.data.models.push({...template,id:key,name:body.name,options:result.options,deviceBinding:result.deviceBinding,
        rpcNodeIds:result.rpcNodeIds,enabled:result.enabled,port:result.port});
    }
    return reply(result);
  });
  await controller.refresh(); await controller.refreshDeployments();
  const view=()=>render(React.createElement(exports.Studio,{controller}));
  const by=(prop,key)=>unique(view(),prop,key), field=name=>by('data-instance-field',name), act=name=>by('data-instance-action',name).props.onClick();
  const change=(el,value)=>el.props.onChange({target:{value,checked:value}});
  const calls=()=>api.calls.filter(c=>c.method==='POST').map(c=>c.body);
  return {api,controller,id,key,view,by,field,act,change,calls};
}

test('independent copy checks a versioned request and opens only the new profile; stale confirmation cannot submit',async t=>{
  const {controller,api,id,key,view,by,field,act,change,calls}=await instanceWorkspace(t);
  controller.edit(id,{port:'29990'});
  by('data-card-more',id).props.onClick();by('data-instance-copy',id).props.onClick();
  assert.match(strings(by('data-instance-mode','local')),/未保存的修改/);
  assert.equal(by('data-instance-action','save').props.disabled,true);
  change(field('name'),'Independent');change(by('data-gpu-mode',true),'manual');
  change(by('data-gpu-uuid',cudaB),true);change(by('id','ninfer-option-ctx-size'),'12345');
  assert.equal(calls().length,0);assert.equal(await act('preview'),true);
  assert.equal(calls()[0].options['ctx-size'],12345);
  assert.deepEqual(calls()[0].deviceBinding,cudaBinding(cudaB));
  assert.doesNotMatch(JSON.stringify(calls()), /not-to-be-echoed|\/models\/|envText|extraArgs/);
  const stale=by('data-instance-action','save');change(field('name'),'Updated');
  assert.equal(await stale.props.onClick(),false);assert.equal(calls().length,1);
  await act('preview'); api.data.revision++;await controller.refresh(true);
  assert.equal(by('data-instance-action','save').props.disabled,true);assert.equal(await act('save'),false);
  assert.equal(await act('preview'),true);assert.equal(await act('save'),true);
  assert.deepEqual(calls().map(row=>row.action),['preview-copy','preview-copy','preview-copy','copy']);
  assert.equal(controller.getSnapshot().view.id,key);
  assert.equal(controller.getSnapshot().drafts[id].value.port,'29990');
  assert.equal(controller.getSnapshot().drafts[key].value.port,'22123');
  assert.equal(api.data.models.find(m=>m.id===id).enabled,false);
  assert.match(strings(view()),/未启动任何进程/);
});

test('new RPC plan selects local weights and workers, survives node navigation, then opens the independent distributed profile', async t=>{
  const {controller,id,key,view,by,field,act,change,calls}=await instanceWorkspace(t);
  tab(view,'ninfer-tab-deployments');await flush();by('data-new-deployment',true).props.onClick();
  assert.ok(by('data-instance-variant','fixed'));change(field('id'),id);
  assert.equal(field('engineRuntimeId').props.value,'llama');
  assert.equal(await act('preview'),false);assert.match(strings(view()),/至少选择一个/);
  assert.equal(by('data-instance-node','gone').props.disabled,true);
  assert(!elements(view(),node=>node.props['data-instance-node']==='missing').length);
  change(by('data-instance-node','peer'),true);change(by('data-instance-split',true),'1,1');
  change(field('name'),'Two hosts');
  element(view(),n=>n.type==='button' && strings(n)==='管理节点与设备').props.onClick();
  assert.equal(controller.getSnapshot().view.section,'nodes');
  by('data-multi-section','plans').props.onClick();await flush();
  assert.equal(field('name').props.value,'Two hosts');assert.equal(by('data-instance-node','peer').props.checked,true);
  assert.equal(calls().length,0);assert.equal(await act('preview'),true);
  assert.match(strings(by('data-instance-preview',key)),/Worker.*--tensor-split 1,1.*fixture reviewed/);
  assert.match(strings(by('data-instance-preview',key)),/\/local\/current\.gguf/);
  assert.doesNotMatch(strings(by('data-instance-mode','rpc')),/\/legacy\/original/);
  assert.equal(await act('save'),true);await flush();
  assert.deepEqual(calls().map(c=>c.action),['preview-copy','copy']);
  assert.deepEqual(calls()[1].rpcNodeIds,['peer']);assert.equal(calls()[1].port,22123);
  assert.equal(controller.getSnapshot().view.focusId,key);
  const card=by('data-deployment-id',key);assert.match(strings(card),/协调器权重/);
  element(card,n=>n.type==='button'&&strings(n)==='编辑权重与参数').props.onClick();
  assert.ok(by('id','ninfer-option-ctx-size'));
  tab(view,'ninfer-tab-parameters');assert(!elements(view(),n=>n.props['data-model-id']===key).length);
  assert.ok(by('data-model-id',id));
});

test('new deployment can open a protected template as a separate tuning draft, never submit a launch',async t=>{
  const {controller,view,by,calls}=await instanceWorkspace(t);
  tab(view,'ninfer-tab-deployments');await flush();by('data-new-deployment',true).props.onClick();
  await by('data-instance-variant','fixed').props.onClick();await flush();
  assert.equal(controller.getSnapshot().view.focusId,'fixed');
  assert.ok(by('data-variant-editor','fixed'));assert.equal(controller.getSnapshot().instanceForm,null);
  assert.deepEqual(calls(),[{action:'options',id:'fixed'}]);
});

test('changing a multi-GPU source to one card requires acknowledging the split; GPU offload cannot be silently dropped',async t=>{
  const {api,id,controller,view,by,field,act,change,calls}=await instanceWorkspace(t);
  const saved=api.data.models.find(row=>row.id===id);
  Object.assign(saved,{deviceBinding:cudaBinding(cudaA,cudaB),options:{'tensor-split':'1,1','n-gpu-layers':999}});
  await controller.refresh(true);assert(controller.openInstance(false,id));
  assert.equal(by('data-instance-split',true).props.value,'1,1');
  change(by('data-gpu-uuid',cudaA),false);
  assert.equal(await act('preview'),false);assert.equal(calls().length,0);
  by('data-reset-split',true).props.onClick();assert.equal(await act('preview'),true);
  assert.equal(calls()[0].tensorSplit,'');assert.deepEqual(calls()[0].deviceBinding,cudaBinding(cudaB));
  assert.equal(saved.options['tensor-split'],'1,1');act('cancel');
  Object.assign(saved,{deviceBinding:null,options:{device:'none','n-gpu-layers':0}});
  await controller.refresh(true);assert(controller.openInstance(false,id));
  change(field('enableOffload'),true);assert.equal(await act('preview'),false);
  assert.match(strings(view()),/请手动选择本机 GPU/);assert.equal(calls().length,1);
  change(by('data-gpu-mode',true),'manual');change(by('data-gpu-uuid',cudaA),true);
  assert.equal(await act('preview'),true);assert.equal(calls()[1].enableOffload,true);
  assert.deepEqual(calls()[1].deviceBinding,cudaBinding(cudaA));
});

async function rpcTuningFixture(t) {
  const data=localinferFixture(), {webcrypto}=await import('node:crypto');
  data.revision=19;
  data.schemas.llamacpp=JSON.parse(await readFile(new URL('../lib/llama-schema.json',import.meta.url),'utf8'));
  const source=data.models.find(row=>row.engineType==='llamacpp');
  Object.assign(source,{id:'private-host.internal',name:'private profile',modelPath:'/private/model.gguf',artifactPath:'/private/model.gguf',
    options:{parallel:2,'cache-type-k':'q8_0','flash-attn':'off','api-key':'private','tensor-split':'1,1'},
    deviceBinding:{type:'cuda',uuids:['GPU-private']},env:{TOKEN:'private'},extraArgs:['--private'],
    rpcNodeIds:['worker'],launchPreference:{identity:'a'.repeat(64)}});
  data.models.push({...source,id:'second',name:'Another',modelPath:'/private/second.gguf',artifactPath:'/private/second.gguf'});
  Object.assign(data.runtimes[0],{flags:['rpc','ctx-size','top-p','parallel','cache-type-k','flash-attn','tensor-split'],capabilities:{rpc:true}});
  data.nodes=[{id:'worker',rpcEndpoint:'private-host.internal:9100'}];
  const api=backend(data), {exports}=load({crypto:webcrypto,TextEncoder}), controller=exports.createController(api.runtime);
  t.after(()=>controller.dispose());
  await controller.refresh();
  const entry=()=>controller.getSnapshot().instanceForm;
  assert.equal(controller.openInstance(true,source.id),true);
  controller.editInstance({name:'private plan',port:'9999',enableOffload:true,options:{'ctx-size':'8192','top-p':'0'},tensorSplit:'1, 0.5'});
  const exported=await controller.rpcTuning(entry());
  return {api,controller,entry,exported,preset:JSON.parse(exported)};
}

test('RPC tuning JSON is private, applies atomically to a blank plan, and cannot submit without reselecting workers',async t=>{
  const {api,controller,entry,exported,preset}=await rpcTuningFixture(t);
  assert.doesNotMatch(exported,/private|\.gguf|:9100|9999|GPU-|worker|api-key|TOKEN|--/);
  assert.deepEqual(Object.keys(preset),['schema','revision','source','options','tensorSplit']);
  assert.deepEqual(preset.options,{parallel:2,'ctx-size':8192,'top-p':0,'flash-attn':'off','cache-type-k':'q8_0'});
  assert.equal(preset.tensorSplit,'1,0.5');
  controller.closeInstance(); controller.openInstance(true);
  const before=entry(), calls=api.calls.length, changes=[];
  const proposal=await controller.rpcTuning(before,exported);
  assert.equal(entry(),before); assert.equal(before.draft.id,'');
  const unsubscribe=controller.subscribe(()=>changes.push(entry().draft));
  proposal.apply(); unsubscribe();
  assert.equal(changes.length,1);
  const draft=entry().draft;
  assert.equal(draft.id,'private-host.internal'); assert.deepEqual(json(draft.options),preset.options);
  assert.equal(draft.deviceBinding,null); assert.equal(draft.rpcNodeIds.length,0);
  assert.equal(draft.enableOffload,false); assert.equal(draft.port,''); assert.equal(entry().preview,null);
  assert.throws(()=>proposal.apply());
  assert.equal(await controller.submitInstance(entry(),true),false);
  assert.equal(await controller.submitInstance(entry(),false),false);
  assert.equal(api.calls.length,calls);
  controller.editInstance({rpcNodeIds:['worker']});
  api.handlers.set('/models',body=>reply({...body,id:'copy',engineType:'llamacpp',port:9200,revision:19,ok:true,preview:true,warnings:[]}));
  assert.equal(await controller.submitInstance(entry(),false),true);
  assert.equal(api.calls.at(-1).body.action,'preview-copy');
  assert.deepEqual(api.calls.at(-1).body.options,preset.options);
  assert.equal(api.calls.filter(row=>row.body?.action==='copy').length,0);
});

test('RPC tuning rejects malformed, extra, stale and untrusted inputs, and remaps only to the selected local GGUF',async t=>{
  const {api,controller,entry,exported,preset}=await rpcTuningFixture(t);
  controller.editInstance({id:'second'});
  const before=entry(), inspect=text=>controller.rpcTuning(before,text);
  for (const value of ['not JSON','{}',' '.repeat(8200)+exported,exported.replace('"revision"','"revision":1,"revision"'),
    ...[{schema:'localinfer.deployment-tuning/v1'},{revision:18},{source:'a'.repeat(64)},{port:9999},{env:{}},{deviceBinding:null},
      {rpcNodeIds:['worker']},{engineRuntimeId:'other'},{modelPath:'/private.gguf'},{extraArgs:['--x']},
      ...['1e3,1','0,1','1,','1','1,2\n','127.0.0.1',{},'1,'.repeat(257)+'1'].map(tensorSplit=>({tensorSplit})),
      ...[null,[],{parallel:0},{parallel:1.5},{parallel:'2'},{'top-p':2},{'ctx-size':[]},{'flash-attn':'https://private.invalid'},
        {'cache-type-k':'private'},{rpc:'private:9100'},{threads:1},{constructor:1}].map(options=>({options}))]
      .map(patch=>JSON.stringify({...preset,...patch}))]) await assert.rejects(inspect(value),error=>!error.message.includes('private'));
  assert.equal(entry(),before);
  const remap=await inspect(exported);
  assert.equal(remap.original.id,'private-host.internal'); assert.equal(remap.target.id,'second');
  remap.apply(); assert.equal(entry().draft.id,'second'); assert.equal(entry().draft.deviceBinding,null);
  const stale=await controller.rpcTuning(entry(),exported);
  controller.editInstance({name:'do not replace'});
  assert.throws(()=>stale.apply()); assert.equal(entry().draft.name,'do not replace');
  const rebound=await controller.rpcTuning(entry(),exported);
  api.data.models.find(row=>row.id==='private-host.internal').name='different';
  await controller.refresh(true);
  assert.throws(()=>rebound.apply()); await assert.rejects(controller.rpcTuning(entry(),exported));
  api.data.models.find(row=>row.id==='private-host.internal').name='private profile';
  await controller.refresh(true);
  const changed=await controller.rpcTuning(entry(),exported);
  api.data.revision++; await controller.refresh(true);
  assert.throws(()=>changed.apply()); await assert.rejects(controller.rpcTuning(entry(),exported));
  controller.editInstance({tensorSplit:'1,-1'});
  await assert.rejects(controller.rpcTuning(entry()));
  controller.closeInstance(); controller.openInstance(false,'second');
  await assert.rejects(controller.rpcTuning(entry(),exported));
  assert.equal(api.calls.some(row=>row.body),false);
});

test('SSH RPC device controls require negotiated UUIDs and show reported launch configuration only', async t => {
  const uuid = 'GPU-aaaaaaaa-0000-0000-0000-000000000001';
  const data = fixture(), gpu = { index: 3, vendor: 'nvidia', name: 'Fixture', uuid };
  data.nodes = [{ id: 'peer', name: 'Peer', kind: 'ssh', enabled: true, rpcEndpoint: 'peer:50050',
    capabilities: { rpcManagedLifecycle: true }, rpcCudaDevices: [gpu], rpcWorker: { status: 'stopped' }, health: { status: 'healthy' } }];
  const { controller, api, exports, render, React } = setup(data);
  t.after(() => controller.dispose());
  await controller.refresh(); controller.navigate('deployments', 'nodes');
  const card = () => element(render(React.createElement(exports.Studio, { controller })), n => n.props.className === 'ninfer-node-card');
  const picker = n => n.props['aria-label'] === 'RPC 远端 GPU 绑定';
  const start = () => element(card(), n => n.type === 'button' && strings(n) === '启动 RPC');
  assert.equal(elements(card(), picker).length, 0);
  element(card(), n => n.props['aria-label'] === 'RPC 工作设备').props.onChange({ target: { value: 'Vulkan0' } });
  await start().props.onClick();
  assert.deepEqual(api.calls.filter(c => c.path === '/nodes').at(-1).body, { action: 'rpc-start', id: 'peer', device: 'Vulkan0' });
  const peer = api.data.nodes[0]; peer.capabilities.rpcCudaUuid = true; await controller.refresh();
  assert.match(strings(element(card(), picker)), /#3 Fixture/);
  element(card(), picker).props.onChange({ target: { value: uuid } });
  await start().props.onClick();
  assert.deepEqual(api.calls.filter(c => c.path === '/nodes').at(-1).body, { action: 'rpc-start', id: 'peer', device: uuid });
  peer.rpcCudaDevices = []; await controller.refresh();
  assert.equal(start().props.disabled, true, 'a missing UUID must not become auto');
  peer.rpcWorker = { status: 'running', device: null }; await controller.refresh();
  assert.match(strings(card()), /设备未确认/); assert.ok(!strings(card()).includes(uuid));
  peer.rpcWorker.device = uuid; await controller.refresh();
  assert.ok(strings(card()).includes('启动配置：' + uuid + ' → CUDA0'));
});

function versionedDeviceModel(t, queued = false) {
  const { api, controller } = queued ? liveClient(t) : setup(cudaClientFixture());
  if (!queued) t.after(() => controller.dispose());
  const model = api.data.models[0], id = model.id;
  model.launchScript = 'ninfer';
  api.data.revision = 7;
  const changed = () => reply({ error: { code: 'MODEL_CONFIG_CHANGED', message: 'configuration changed' } }, 409);
  api.handlers.set('/configure', body => {
    if (body.expectedRevision !== api.data.revision) return changed();
    Object.assign(model, body.patch);
    return reply({ ok: true, revision: ++api.data.revision });
  });
  api.handlers.set(queued ? '/operations' : '/start', body => {
    if (body.expectedRevision !== api.data.revision) return changed();
    return reply(queued ? { job: { ...body, jobId: 'gpu-job', status: 'queued' } } : { ok: true });
  });
  const posts = path => api.calls.filter(call => call.path === path && call.method === 'POST').map(call => call.body);
  return { api, controller, id, model, posts, draft: () => controller.getSnapshot().drafts[id] };
}

test('local GPU saves reject both unseen and refreshed binding changes without losing the edited form', async t => {
  const { api, controller, id, model, posts, draft } = versionedDeviceModel(t);
  await controller.refresh();
  controller.edit(id, { port: '9421' });
  model.deviceBinding = cudaBinding(cudaB); api.data.revision++;
  assert.equal(await controller.startModel(id), false);
  assert.equal(posts('/configure')[0].expectedRevision, 7);
  assert.equal(Object.hasOwn(posts('/configure')[0].patch, 'deviceBinding'), false);
  await controller.refresh(true);
  assert.equal(draft().conflict, true);
  assert.equal(await controller.save(id), false);
  assert.match(controller.getSnapshot().error, /GPU 绑定/);
  assert.equal(draft().value.port, '9421');
  controller.edit(id, { deviceBinding: cudaBinding(cudaA) });
  assert.equal(await controller.startModel(id), false);
  assert.equal(posts('/configure').length, 1);
  assert.equal(posts('/start').length, 0);
  assert.deepEqual(model.deviceBinding, cudaBinding(cudaB));
  controller.discard(id);
  controller.edit(id, { deviceBinding: null });
  assert.equal(await controller.startModel(id), true);
  assert.equal(posts('/configure')[1].expectedRevision, 8);
  assert.equal(posts('/configure')[1].patch.deviceBinding, null);
  assert.deepEqual(posts('/start'), [{ id, expectedRevision: 9 }]);
});

test('queued saves adopt a new GPU before deferred refresh and ignore a pre-save catalog arriving late', async t => {
  const { api, controller, id, posts, draft } = versionedDeviceModel(t, true);
  await controller.refresh();
  const old = json(api.data);
  let release;
  api.handlers.set('/status', () => new Promise(resolve => { release = () => resolve(reply(old)); }));
  const poll = controller.refresh(true);
  controller.edit(id, { deviceBinding: cudaBinding(cudaB, cudaA) });
  assert.equal(await controller.save(id), true);
  release(); await poll;
  api.handlers.delete('/status');
  assert.deepEqual(json(draft().base.deviceBinding), cudaBinding(cudaB, cudaA));
  controller.edit(id, { port: '9511' });
  assert.equal(await controller.save(id), true);
  assert.deepEqual(json(draft().value.deviceBinding), cudaBinding(cudaB, cudaA));
  controller.edit(id, { port: '9512' });
  assert.equal(await controller.startModel(id), true);
  assert.deepEqual(posts('/configure').map(body => body.expectedRevision), [7, 8, 9]);
  assert.deepEqual(posts('/configure')[0].patch.deviceBinding, cudaBinding(cudaB, cudaA));
  assert.ok(posts('/configure').slice(1).every(body => !Object.hasOwn(body.patch, 'deviceBinding')));
  assert.equal(posts('/operations')[0].expectedRevision, 10);
  assert.deepEqual(posts('/operations')[0].params, {});
});

test('manual script and lane starts retain the reviewed GPU and chain the acknowledged version', async t => {
  const { api, controller, id, model, posts } = versionedDeviceModel(t);
  await controller.refresh();
  api.handlers.set('/launch', body => reply({ script: body.script || 'ninfer', patch: { options: { threads: 16 } } }));
  controller.editLaunchScript(id, 'ninfer --threads 12');
  model.deviceBinding = cudaBinding(cudaA); api.data.revision++;
  await controller.refresh();
  assert.equal(await controller.startModel(id), false);
  assert.equal(posts('/start').length, 0);
  assert.equal(await controller.regenerateLaunch(id), true);
  controller.edit(id, { laneContexts: [8192] });
  controller.editLaunchScript(id, 'ninfer --threads 16');
  assert.equal(await controller.startModel(id), true);
  assert.deepEqual(posts('/configure'), [{ id, patch: { laneContexts: [8192] }, expectedRevision: 8 }]);
  assert.equal(posts('/start')[0].expectedRevision, 9);
  assert.deepEqual(posts('/start')[0].patch.deviceBinding, cudaBinding(cudaA));
  model.deviceBinding = cudaBinding(cudaB); api.data.revision++;
  await controller.refresh();
  assert.equal(await controller.startModel(id), false);
  assert.equal(posts('/start').length, 1);
});

test('clean local starts are versioned and named snapshots keep the full device choice', async t => {
  const { api, controller, id, model, posts } = versionedDeviceModel(t);
  await controller.refresh();
  model.deviceBinding = cudaBinding(cudaB); api.data.revision++;
  assert.equal(await controller.startModel(id), false);
  assert.deepEqual(posts('/start'), [{ id, expectedRevision: 7 }]);
  await controller.refresh();
  const preset = { name: 'B', updatedAt: '2026-12-19T02:03:04.000Z' };
  api.handlers.set('/launch', body => {
    if (body.action === 'start-preset') return reply({ ok: true, id, status: 'starting' });
    model.launchPresets = [preset]; api.data.revision++;
    return reply({ script: 'ninfer', presets: [preset] });
  });
  assert.equal(await controller.saveLaunchPreset(id, preset.name), true);
  assert.deepEqual(posts('/launch')[0].patch.deviceBinding, cudaBinding(cudaB));
  model.launchPreference = { identity: 'local', last: { mode: 'preset', ...preset } };
  await controller.refresh();
  assert.equal(await controller.startModel(id), true);
  assert.deepEqual(posts('/launch')[1], { id, action: 'start-preset', ...preset, expectedRevision: 9 });
});

test('a versioned save-and-start never drops its guard after an incomplete configure acknowledgement', async t => {
  const { api, controller, id, posts } = versionedDeviceModel(t, true);
  await controller.refresh();
  controller.edit(id, { deviceBinding: cudaBinding(cudaA) });
  api.handlers.set('/configure', () => reply({ ok: true }));
  assert.equal(await controller.startModel(id), false);
  assert.equal(posts('/configure')[0].expectedRevision, 7);
  assert.equal(posts('/operations').length, 0);
  assert.match(controller.getSnapshot().error, /刷新/);
});

test('a GPU rebind during script parsing cannot authorize a queued launch with the fresh catalog token', async t => {
  const { api, controller, model, id, posts } = versionedDeviceModel(t, true);
  await controller.refresh();
  controller.editLaunchScript(id, 'ninfer --threads 16');
  api.handlers.set('/launch', async body => {
    model.deviceBinding = cudaBinding(cudaA); api.data.revision++;
    await controller.refresh(true);
    return reply({ script: body.script, patch: { options: { threads: 16 } } });
  });
  assert.equal(await controller.startModel(id), false);
  assert.equal(posts('/launch')[0].patch.deviceBinding, null);
  assert.equal(posts('/operations').length, 0);
  assert.equal(posts('/configure').length, 0);
  assert.deepEqual(model.deviceBinding, cudaBinding(cudaA));
});

async function handoffWorkspace(t) {
  const f=await instanceWorkspace(t),{api,id,controller}=f;
  const model=api.data.models.find(row=>row.id===id);
  api.data.schemas.llamacpp.push(...['temp','temperature','gpu-layers'].map(key=>({key,type:'number'})),{key:'reasoning-effort',type:'string'});
  Object.assign(model,{launchAuto:true,defaultReasoningEffort:'',reasoningEfforts:[{id:'none'}]});
  const common={engineType:'llamacpp',options:{temperature:0.6,'gpu-layers':20,'reasoning-effort':'high'}};
  const receipt={revision:17,expiresAt:1700000900000};
  api.data.handoff={deploy:true,maintain:true,items:[
    {...receipt,id:'deploy-key',kind:'deploy',draft:{...common,engineRuntimeId:'llama',modelPath:'/local/proposal.gguf',name:'Demo',port:20050}},
    {...receipt,id:'maintain-key',kind:'maintain',draft:{...common,id}},
  ]};
  api.handlers.set('/handoffs',body=>{
    api.data.handoff.items=api.data.handoff.items.filter(row=>row.id!==body.id);
    return reply({ok:true,...body});
  });
  await controller.refresh(true);
  const take=kind=>f.by('data-handoff-take',kind+'-key').props.onClick();
  return {...f,take,model};
}

test('deployment handoff fills a normal import, retaining runtime, aliases and reasoning; only a separate submit registers it',async t=>{
  const {api,view,by,take,calls,controller}=await handoffWorkspace(t);
  assert.equal(by('data-handoff-open',true).props['aria-expanded'],true);
  assert.match(strings(by('data-handoff-draft','deploy-key')),/proposal\.gguf/);
  assert.deepEqual(calls(),[]);
  assert.equal(await take('deploy'),true);
  assert.deepEqual(calls(),[{action:'take',id:'deploy-key',revision:17}]);
  assert.equal(by('name','importModelPath').props.value,'/local/proposal.gguf');
  assert.equal(by('id','ninfer-path-importPort').props.value,'20050');
  assert.equal(by('id','localinfer-import-runtime').props.value,'llama');
  assert.equal(by('id',launchProfileField).props.value,'engine-default');
  api.handlers.set('/models',({action,model})=>{
    assert.equal(action,'create');assert(!('fromHandoff' in model));
    api.data.models.push({...model,id:'new-model',launchAuto:true,status:'stopped'});api.data.revision++;
    return reply({ok:true,id:'new-model'});
  });
  await element(view(),el=>el.type==='form'&&el.props['aria-label']==='导入本地推理模型').props.onSubmit({preventDefault(){}});
  assert.equal(calls().length,2);
  const {model}=calls()[1];
  assert.equal(model.defaultReasoningEffort,'high');
  assert.deepEqual(model.options,{temp:0.6,'n-gpu-layers':20,'reasoning-effort':'high'});
  assert.equal(Object.values(controller.getSnapshot().presetChoices).at(-1).choice.mode,'manual');
});

test('maintenance handoff stages only a manual option delta and leaves registration and saved choice alone',async t=>{
  const {id,take,controller,calls,model,view}=await handoffWorkspace(t);
  const original=json(model);
  assert.equal(await take('maintain'),true);
  const state=controller.getSnapshot(), {value,base}=state.drafts[id];
  assert.equal(state.view.id,id);assert.equal(state.view.section,'parameters');
  assert.deepEqual(json(value.options),{...base.options,temp:0.6,'n-gpu-layers':20,'reasoning-effort':'high'});
  assert.equal(value.defaultReasoningEffort,'high');assert.deepEqual(JSON.parse(value.reasoningEffortsText),[{id:'none'},{id:'high'}]);
  assert.equal(value.envText,base.envText);assert.deepEqual(model,original);
  assert.match(strings(view()),/已填入手动参数草稿/);
  assert.equal(Object.values(state.presetChoices).at(-1).choice.mode,'manual');
  assert.deepEqual(calls(),[{action:'take',id:'maintain-key',revision:17}]);
  controller.discard(id);assert.deepEqual(json(controller.getSnapshot().drafts[id].value),json(base));
});

test('handoff never overrides edits, a hidden backend, stale selection or a navigation during review',async t=>{
  const {id,controller,by,api,take,view,calls}=await handoffWorkspace(t);
  const old=by('data-handoff-take','deploy-key');
  controller.edit(id,{port:'23456'});
  assert.equal(by('data-handoff-take','maintain-key').props.disabled,true);
  assert.equal(await take('maintain'),false);
  assert.equal(controller.getSnapshot().drafts[id].value.port,'23456');
  api.data.settings.hiddenBackends=['llamacpp']; await controller.refresh(true);
  assert.equal(await old.props.onClick(),false);assert.equal(await take('deploy'),false);
  api.data.settings.hiddenBackends=[];await controller.refresh(true);
  assert.equal(calls().length,0);
  assert.equal(await by('data-handoff-dismiss','maintain-key').props.onClick(),true);
  let finish;
  api.handlers.set('/handoffs',body=>new Promise(resolve=>{finish=()=>resolve(reply({...body,ok:true}));}));
  const pending=take('deploy');controller.navigate('hardware');finish();assert.equal(await pending,false);
  controller.navigate('parameters','models');
  assert.equal(elements(view(),el=>el.props.name==='importModelPath').length,0);
  assert.deepEqual(calls().map(row=>row.action),['dismiss','take']);
  api.data.handoff={deploy:false,maintain:false,items:[]};await controller.refresh(true);
  assert.equal(elements(view(),el=>el.props['data-handoff-open']).length,0);
});

// Recipe Studio: exercise the existing Studio/controller fixture, including
// real tab and model detail controls. All network and time are fixture-owned.
async function recipeWorkspace(t, prepare = () => {}) {
  const data = localinferFixture(), id = 'llamacpp-profile';
  const model = data.models.find(row => row.id === id);
  model.launchPresets = [{name:'Work', updatedAt:'2026-11-01'}];
  data.revision = 12;
  data.managedStorage = {path:'/fixture/storage'};
  const remote = {repo:'owner/quantized', revision:'c'.repeat(40), filename:'test.gguf', sha256:'a'.repeat(64)};
  const definition = {id:'sample/gguf', title:'Sample GGUF', backendId:'llamacpp', format:'gguf', version:'2.0.0',
    presets:[{id:'work', title:'Focused', options:{'ctx-size':8192}}, {id:'small', title:'Compact', options:{'ctx-size':4096}}]};
  const local = {...definition, key:'local', sourceId:'builtin'};
  data.recipeStudio = {revision:12, token:'token-1', enabled:true, installed:[], sources:[{id:'builtin', label:'Bundled'}],
    models:[{id:'q', title:'Q', weightIds:['w']}],
    weights:[{id:'w', modelId:'q', title:'Q4', format:'gguf', complete:true, bytes:2048, quantization:'Q4',
      locations:[{nodeId:'local', path:'/fixture/model.gguf', modelIds:[id], complete:true}], modelIds:[id],
      compatibleBackends:['llamacpp'], deploymentIds:[], recipeKeys:['local']}],
    recipes:[{...local, id:'sample/remote', title:'Downloadable', key:'download', match:remote}, local]};
  prepare(data.recipeStudio, data, id);
  const {api, controller, render, React, exports, sandbox} = setup(data);
  sandbox.TextEncoder = TextEncoder;
  t.after(() => controller.dispose());
  const view = () => render(React.createElement(exports.Studio, {controller}));
  const by = (key, value) => unique(view(), 'data-recipe-' + key, value);
  const select = (field, value) => by('field', field).props.onChange({target:{value}});
  const action = name => {
    const button = by('action', name);
    assert.ok(!button.props.disabled, `${name} should be enabled`);
    return button.props.onClick();
  };
  const calls = () => api.calls.filter(row => row.path === '/recipe-studio').map(row => row.body);
  const plan = {planId:'review', expiresAt:api.runtime.now()+45000, backendId:'llamacpp', recipeId:local.id, name:'New instance',
    presetId:'work', options:{'ctx-size':8192}, runtimeId:'llama', modelId:id, port:8086, canStart:true, warnings:['Check placement']};
  api.handlers.set('/recipe-studio', body => {
    if (body.action === 'preview') return reply({plan:{...plan, presetId:body.presetId, modelId:body.modelId}});
    if (body.action === 'apply') {
      api.data.models.push({...model, id:'copy', name:'New instance', port:8086});
      api.data.recipeStudio.token='token-2';
      return reply({ok:true,id:'copy',revision:13,...(body.start ? {warning:'Created but not queued'} : {})});
    }
    if (body.action === 'export') return reply({catalog:{formatVersion:2,recipes:[definition]}});
    return reply({ok:true});
  });
  await controller.refresh();
  return {api,controller,React,id,by,view,select,action,calls,plan,definition,remote};
}

test('recipe studio: model shortcut, automatic choices, review, explicit start, and full editor preserve the original', async t => {
  const {api, controller, id, by, view, select, action, calls, plan} = await recipeWorkspace(t);
  controller.edit(id,{port:'22551'});
  assert.equal(elements(view(), row => row.props['data-primary-section']).length,5);
  by('open',id).props.onClick();
  assert.equal(unique(view(),'id','li-recipe-weights').props['aria-selected'],true);
  assert.deepEqual(['model','weight','recipe','preset','target'].map(field => by('field',field).props.value),['q','w','local','work','model:'+id]);
  assert.match(strings(view()),/未保存的修改会保留/);
  select('preset','small');
  assert.deepEqual(calls(),[]);
  plan.resources={unified:true,systemBytes:2048,availableBytes:4096,deviceBytes:11111,deviceAvailableBytes:22222,cards:1,complete:false};
  const pending = action('preview');
  assert.match(strings(view()),/正在检查文件/);
  assert.equal(unique(view(),'data-library-add','import').props.disabled,true);
  assert.equal(unique(view(),'data-connect-existing-service',true).props.disabled,true);
  assert.equal(unique(view(),'data-library-open','downloads').props.disabled,true);
  assert.equal(by('action','preview').props.disabled,true);
  assert.equal(await pending,true);
  assert.deepEqual(calls(),[{action:'preview',weightId:'w',recipeKey:'local',presetId:'small',modelId:id,token:'token-1'}]);
  assert.match(strings(view()),/Check placement/);
  assert.match(strings(view()),/统一内存/);
  assert.match(strings(view()),/下限/);
  assert.doesNotMatch(strings(view()),/11,111|22,222/);
  const start = by('action','start').props.onClick;
  const submitted = start();
  assert.equal(await start(),false);
  assert.equal(await submitted,true);
  assert.deepEqual(calls()[1],{action:'apply',planId:'review',token:'token-1',start:true});
  assert.equal(calls().length,2);
  assert.equal(api.calls.some(row => ['/start','/stop','/configure'].includes(row.path)),false);
  assert.equal(controller.getSnapshot().drafts[id].value.port,'22551');
  assert.equal(controller.getSnapshot().view.id,'copy');
  assert.equal(controller.getSnapshot().presetChoices['model:copy'].choice.mode,'manual');
  assert.ok(unique(view(),'data-model-detail','copy'));
  assert.match(strings(view()),/Created but not queued/);
});

test('recipe studio: catalog changes, expired plans, edited choices, conflicts and leaving the view invalidate confirmations', async t => {
  const {api,controller,view,by,action,select,calls,plan} = await recipeWorkspace(t);
  tab(view,'li-recipe-market');
  assert.equal(by('key','local').props['aria-pressed'],true);
  assert.equal(await action('preview'),true);
  const old = by('action','start').props.onClick;
  select('preset','small');
  assert.equal(await old(),false);
  assert.equal(await action('preview'),true);
  const timer = [...api.timers.values()].find(row => row.delay === 45000);
  const expired = by('action','apply').props.onClick;
  timer.callback();
  assert.equal(await expired(),false);
  assert.match(strings(view()),/预览已过期/);
  assert.equal(await action('preview'),true);
  const runtimeChanged=by('action','start').props.onClick;
  api.data.runtimes[0].status='unavailable';await controller.refresh(true);
  assert.match(strings(view()),/预览已过期/);
  assert.equal(await runtimeChanged(),false);
  api.data.runtimes[0].status='ready';await controller.refresh(true);
  assert.equal(await action('preview'),true);
  const stale = by('action','start').props.onClick;
  api.data.recipeStudio.token='changed';await controller.refresh(true);
  assert.equal(await stale(),false);
  assert.match(strings(view()),/预览已过期/);
  api.handlers.set('/recipe-studio',()=>reply({error:{message:'Catalog changed'}},409));
  assert.equal(await action('preview'),false);
  assert.match(strings(view()),/Catalog changed/);
  let finish;
  api.handlers.set('/recipe-studio',()=>new Promise(resolve=>{finish=()=>resolve(reply({plan}));}));
  const pending=action('preview');
  controller.navigate('hardware');finish();
  assert.equal(await pending,false);
  assert.equal(controller.getSnapshot().recipeTask,null);
  assert.ok(calls().every(row => row.action==='preview'));
});

test('recipe studio: scanned and downloaded files use opaque IDs and ready runtimes without any registered model', async t => {
  const {by,view,action,select,calls,plan} = await recipeWorkspace(t,(studio,data)=>{
    data.models=[];
    Object.assign(studio.weights[0],{modelIds:[],locations:[
      {nodeId:'local',path:'/fixture/a.gguf',entryId:'entry-a',complete:true,modelIds:[]},
      {nodeId:'local',path:'/fixture/other/a.gguf',downloadId:'job-b',complete:true,modelIds:[]},
      {nodeId:'remote',path:'/should/not/display',entryId:'remote',complete:true,modelIds:[]}]});
  });
  plan.canStart=false;
  tab(view,'li-recipe-weights');
  assert.equal(by('field','runtime').props.value,'llama');
  assert.equal(elements(by('field','target'),row=>row.type==='option').length,2);
  assert.match(strings(by('field','target')),/\/fixture\/a\.gguf.*\/fixture\/other\/a\.gguf/);
  assert.doesNotMatch(strings(view()),/should\/not\/display/);
  assert.equal(await action('preview'),true);
  assert.equal(elements(view(),row=>row.props['data-recipe-action']==='start').length,0);
  select('target','download:job-b');
  assert.equal(await action('preview'),true);
  assert.match(strings(by('origin','download:job-b')),/\/fixture\/other\/a\.gguf/);
  assert.equal(await action('apply'),true);
  assert.deepEqual(calls(),[
    {action:'preview',weightId:'w',recipeKey:'local',presetId:'work',token:'token-1',entryId:'entry-a',runtimeId:'llama'},
    {action:'preview',weightId:'w',recipeKey:'local',presetId:'work',token:'token-1',downloadId:'job-b',runtimeId:'llama'},
    {action:'apply',planId:'review',token:'token-1',start:false}]);
});

test('recipe studio: indicate unverified HF cache hints and offer local preview, not a default download', async t => {
  const {view,action,calls,plan} = await recipeWorkspace(t, studio => {
    const {repo,revision,sha256} = studio.recipes[0].match
    Object.assign(studio.weights[0],{hubCache:{repo,revision,sha256},recipeKeys:['download','local']})
  })
  plan.recipeId = 'sample/remote'
  tab(view,'li-recipe-market')
  assert.match(strings(view()),/Hugging Face 缓存候选.*SHA-256/)
  assert.deepEqual(calls(),[])
  assert.equal(await action('preview'),true)
  assert.deepEqual(calls().map(row=>row.action),['preview'])
  assert.doesNotMatch(strings(view()),/Hugging Face 缓存候选/)
})

test('recipe studio: source cache is passive; imports, subscription, sync and removal are all explicit', async t => {
  const url='https://raw.githubusercontent.com/team/recipes/main/index.json';
  const {api,by,view,select,action,calls,definition} = await recipeWorkspace(t,studio=>{
    studio.sources.push({id:'local-a',label:'My pack'},{id:'github-a',label:'team/recipes',url});
    studio.warning='Checking recovery';
  });
  tab(view,'li-recipe-market');
  select('query','nonexistent');
  assert.match(strings(view()),/暂无匹配的配方/);
  assert.match(strings(view()),/Checking recovery/);
  await action('sources');
  select('url',url+'?key=not-allowed');
  assert.equal(by('action','subscribe').props.disabled,true);
  select('label','  My pack ');
  select('json','broken');
  await action('import');
  assert.match(strings(view()),/有效的 v2/);
  select('json','中'.repeat(180000));await action('import');
  assert.match(strings(view()),/不能超过 512 KiB/);
  const catalog={formatVersion:2,recipes:[definition]};
  select('json',JSON.stringify(catalog));await action('import');
  assert.match(strings(view()),/确认替换/);
  assert.deepEqual(calls(),[]);
  assert.equal(await action('import'),true);
  select('url','  '+url+' ');assert.equal(await action('subscribe'),true);
  assert.equal(await by('refresh','github-a').props.onClick(),true);
  by('remove','local-a').props.onClick();
  assert.equal(calls().length,3);
  assert.equal(await action('remove'),true);
  assert.deepEqual(calls(),[{action:'import',label:'My pack',catalog,token:'token-1'},
    {action:'subscribe',url,token:'token-1'},{action:'refresh',sourceId:'github-a',token:'token-1'},
    {action:'remove',sourceId:'local-a',token:'token-1'}]);
  assert.ok(api.calls.every(row=>['/status','/recipe-studio'].includes(row.path)));
});

async function curatedWorkspace(t) {
  const book = createRecipeBook().snapshot(), template = book.deployments[0];
  template.targets = ['deepseek-exp'];
  const mia = {id:'localinfer/' + template.id, title:template.title, version:'1.0.0', source:'curated', maintainer:'Yuanhang2024',
    checkedAt:'2026-12-20', level:4, evidence:'metadata', adapter:template.kind, runtime:{engine:'tensorfold', commit:template.engineCommit},
    upstream:{repo:template.recipe, author:'MiaAI-Lab', tag:template.version, commit:template.recipeCommit,
      license:'Apache-2.0', licenseFile:'LICENSE', noticeFile:'NOTICE'},
    weights:[{repo:template.repo, revision:template.revision, format:'EXL3'}], hardware:{platform:'dgx-spark', nodes:2, tp:2},
    templateId:template.id, targets:[...template.targets]};
  const indexed = {id:'localinfer/ripple', title:'Ripple 65B', version:'1.0.0', source:'indexed', maintainer:'Yuanhang2024',
    checkedAt:'2026-12-20', level:3, evidence:'metadata', adapter:'none', runtime:{engine:'other'},
    upstream:{repo:'jrb-ai/ripple-65b-single-spark', author:'jrb-ai', commit:'7'.repeat(40), license:'NOASSERTION'},
    weights:[], hardware:{platform:'dgx-spark', nodes:1}, targets:[]};
  const curated = {origin:'bundled', formatVersion:3, entries:[mia,indexed]};
  const work = await recipeWorkspace(t, (_, data) => {
    data.studioLive = {instance:'host', features:{curatedCatalog:true}, versions:{}};
    data.recipes = book;
  });
  const v2 = work.api.handlers.get('/recipe-studio');
  work.api.handlers.set('/recipe-studio', body => body.action.startsWith('curated') ? reply({curated}) : v2(body));
  const panel = () => unique(work.view(), 'id', 'li-recipe-pane-market');
  const target = () => unique(panel(), 'data-curated-target', 'deepseek-exp');
  tab(work.view, 'li-recipe-market');
  return {...work, panel, target, mia, indexed, curated};
}

test('upstream projects: opt in locally, retain v2 choices and preview, only navigate to matching native targets', async t => {
  const {api, controller, panel, view, by, action, calls, select, target, mia, indexed} = await curatedWorkspace(t);
  assert.equal(calls().length,0);
  assert.doesNotMatch(strings(panel()),/MiaAI-Lab|Ripple 65B/);
  select('query','Sample'); select('preset','small');
  assert.equal(await action('preview'),true);
  const review = controller.getSnapshot().recipeTask, studio = controller.getSnapshot().data.recipeStudio;
  const priorApply = by('action','apply').props.onClick;
  assert.equal(await action('curated'),true);
  assert.equal(await priorApply(),false);
  assert.match(strings(panel()),/内置目录.*不代表上游投稿或认可.*未验证实际推理/);
  assert.match(strings(unique(panel(),'data-curated-project', mia.id)),/MiaAI-Lab.*L4 多机部署.*2 × DGX Spark.*TP2.*TensorFold.*EXL3.*Apache-2.0.*NOTICE.*查看部署/);
  const entry = unique(panel(),'data-curated-project', indexed.id);
  assert.match(strings(entry),/jrb-ai.*仅索引.*L3 运行时.*许可未确认.*仅供参考/);
  assert.equal(elements(entry, row => row.type === 'button').length,0);
  const anchors = elements(panel(), row => row.type === 'a');
  assert(anchors.every(({props}) => props.target === '_blank' && props.rel === 'noopener noreferrer' && props['aria-label'].includes('新标签页')));
  const root = 'https://github.com/' + mia.upstream.repo;
  const issues = 'https://github.com/Yuanhang2024/dsh-localinfer-recipes/issues';
  assert.deepEqual(anchors.map(row => row.props.href),[issues+'/new?template=curation.yml',issues,root+'/tree/'+mia.upstream.commit,
    root+'/blob/'+mia.upstream.commit+'/LICENSE', root+'/blob/'+mia.upstream.commit+'/NOTICE',
    `https://github.com/${indexed.upstream.repo}/tree/${indexed.upstream.commit}`]);
  assert.deepEqual(calls().slice(1),[{action:'curated',token:'token-1'}]);
  assert.equal(controller.getSnapshot().data.recipeStudio,studio);
  const obsolete = target().props.onClick;
  assert.equal(action('curated-back'),true);
  assert.equal(obsolete(),false);
  assert.equal(by('field','query').props.value,'Sample');
  assert.equal(by('field','preset').props.value,'small');
  assert.equal(controller.getSnapshot().recipeTask,review);
  assert.ok(by('action','apply'));
  assert.equal(await action('curated'),true);
  const {writes} = attachDeployments(api);
  assert.equal(target().props.onClick(),true);
  await flush();
  assert.equal(controller.getSnapshot().view.tab,'deployments');
  assert.equal(controller.getSnapshot().view.focusId,'deepseek-exp');
  assert.equal(controller.getSnapshot().curated,null);
  assert.deepEqual(writes,[]);
  assert.deepEqual(calls().map(row => row.action),['preview','curated','curated']);
  assert.ok(api.calls.every(row => ['/status','/recipe-studio','/deployments'].includes(row.path)));
  assert.ok(unique(view(), 'data-deployment-back', true));
});

test('upstream projects: returning focuses the entry instead of the old review, then a new preview takes focus', async t => {
  const {React,view,action,plan,select} = await curatedWorkspace(t);
  const effects = {}, focused = [];
  React.useEffect = effect => { effects[React.componentName] = effect; };
  // The fixture supplies the two component effects. Native autofocus is part
  // of mounting, before the review and then the market's passive effects.
  const commit = () => {
    const tree = view();
    const [review] = elements(tree, row => row.props.className === 'li-recipe-review');
    if (elements(tree, row => row.props['data-recipe-action'] === 'curated' && row.props.autoFocus).length) focused.push('entry');
    if (review) {
      review.props.ref.current = {focus:()=>focused.push(plan.planId)};
      effects.RecipeReview();
    }
    effects.RecipeMarket();
  };
  assert.equal(await action('preview'),true); commit();
  assert.equal(await action('curated'),true); commit();
  assert.equal(action('curated-back'),true); commit();
  assert.deepEqual(focused,['review','entry']);
  plan.planId='second'; select('preset','small');
  assert.equal(await action('preview'),true); commit();
  assert.deepEqual(focused,['review','entry','second']);
});

test('upstream projects: explicit updates serialize, report changes in English and preserve a good snapshot on failure', async t => {
  const {api, controller, panel, action, calls, by, curated, indexed, target} = await curatedWorkspace(t);
  const english = JSON.parse(await readFile(new URL('../lib/locale-en.json',import.meta.url),'utf8'));
  api.handlers.set('/locale/en',()=>reply(english)); await controller.setLanguage('en');
  await action('curated');
  assert.match(strings(panel()),/Upstream projects.*Bundled catalog.*Check online.*endorsement.*Index only/);
  assert.doesNotMatch(strings(panel()),/\p{Script=Han}/u);
  const previous = target().props.onClick, check = by('action','curated-refresh').props.onClick;
  let finish;
  api.handlers.set('/recipe-studio',()=>new Promise(resolve => { finish = resolve; }));
  const loading = check();
  assert.equal(await check(),false);
  assert.equal(by('action','curated-refresh').props.disabled,true);
  assert.equal(target().props.disabled,true); assert.equal(previous(),false);
  assert.match(strings(panel()),/Checking for project updates/);
  assert.ok(element(panel(), row => row.type === 'progress' && row.props['aria-label']));
  const updated = {...curated, origin:'cached', entries:[{...indexed, version:'1.1.0'},
    {...indexed, id:'other/new', title:'New project', upstream:{...indexed.upstream, repo:'jrb-ai/new'}}]};
  finish(reply({curated:updated}));
  assert.equal(await loading,true);
  assert.ok(!previous());
  assert.match(strings(panel()),/Local cache.*Added: 1 · Updated: 1 · Removed: 1.*New project/);
  assert.deepEqual(calls(),[{action:'curated',token:'token-1'},{action:'curated-refresh',token:'token-1'}]);
  api.handlers.set('/recipe-studio',()=>reply({error:{code:'CURATED_REFRESH', message:'private detail'}},409));
  assert.equal(await action('curated-refresh'),false);
  assert.match(strings(panel()),/Showing the previous catalog.*New project/);
  assert.doesNotMatch(strings(panel()),/private detail/);
  api.handlers.set('/recipe-studio',()=>reply({error:{code:'CURATED_STALE'}},409));
  assert.equal(await action('curated-refresh'),false);
  assert.match(strings(panel()),/Reload local catalog.*may have changed.*New project/);
  api.handlers.set('/recipe-studio',()=>reply({curated:{...updated, warning:'CURATED_CACHE'}}));
  assert.equal(await action('curated-read'),true);
  assert.equal(calls().at(-1).action,'curated');
  assert.match(strings(panel()),/Local cache.*Updates and deployment matching are paused.*New project/);
  assert.doesNotMatch(strings(panel()),/Check online/);
  api.handlers.set('/recipe-studio',()=>reply({curated:{...updated, entries:[]}}));
  assert.equal(await action('curated-read'),true);
  assert.match(strings(panel()),/No upstream projects listed yet/);
});

test('upstream projects: ignore untrusted links and never treat a near match or an indexed project as a template', async t => {
  const {api, view, action, panel, mia, indexed} = await curatedWorkspace(t);
  mia.targets = [];
  Object.assign(indexed,{templateId:mia.templateId, targets:['deepseek-exp']});
  assert.equal(await action('curated'),true);
  assert.match(strings(panel()),/已有内置模板.*需先配置对应的 Mia 控制器/);
  assert.equal(elements(view(),row => row.props['data-curated-target']).length,0);
  mia.targets = ['deepseek-exp']; mia.runtime.commit = 'a'.repeat(40);
  assert.equal(await action('curated-refresh'),true);
  assert.equal(elements(view(),row => row.props['data-curated-target']).length,0);
  for (const patch of [{repo:'https://unsafe.example/user/repo'}, {repo:'owner/..'}, {commit:'main'},
    {licenseFile:'../other'}, {noticeFile:'NOTICE?query=invalid'}]) {
    const bad = {...mia, title:'Untrusted', upstream:{...mia.upstream,...patch}};
    api.handlers.set('/recipe-studio',()=>reply({curated:{formatVersion:3,origin:'cached',entries:[bad]}}));
    assert.equal(await action('curated-refresh'),false);
    assert.match(strings(panel()),/检查更新失败.*MiaAI-Lab/);
    assert.doesNotMatch(strings(panel()),/Untrusted/);
  }
  assert.ok(api.calls.every(row => ['/status','/recipe-studio'].includes(row.path)));
});

test('upstream projects: author claims link only to positive issue numbers and do not imply deployment endorsement', async t => {
  const {action,panel,indexed} = await curatedWorkspace(t);
  Object.assign(indexed, {source:'author', maintainer:indexed.upstream.author, claim:314});
  assert.equal(await action('curated'),true);
  const claim = () => unique(panel(),'href','https://github.com/Yuanhang2024/dsh-localinfer-recipes/issues/314');
  assert.match(strings(claim()),/认领记录 #314/);
  assert.match(strings(panel()),/上游作者维护.*仅供参考.*不代表作者认可部署方案/);
  assert.equal(claim().props.rel,'noopener noreferrer');
  for (const value of [0, -1, 1.2, '314/../../new', Number.MAX_SAFE_INTEGER + 1]) {
    indexed.claim = value;
    assert.equal(await action('curated-refresh'),false);
    assert.ok(claim());
  }
  indexed.claim=99; indexed.maintainer='someone-else';
  assert.equal(await action('curated-refresh'),false);
  assert.ok(claim());
});

test('upstream projects: old reads neither survive page and token changes nor overwrite a newer result after abort', async t => {
  const {api, controller, panel, view, action, calls, by, curated} = await curatedWorkspace(t);
  const read = api.handlers.get('/recipe-studio');
  let finish;
  const pending = () => {
    api.handlers.set('/recipe-studio',()=>new Promise(resolve => { finish = () => resolve(reply({curated:{...curated,entries:[]}})); }));
    const request = action('curated');
    const signal = api.calls.at(-1).signal;
    api.handlers.set('/recipe-studio',read);
    return {request,signal};
  };
  const first = pending();
  tab(view,'li-recipe-installed'); tab(view,'li-recipe-market');
  assert.equal(first.signal.aborted,true);
  assert.equal(await action('curated'),true);
  finish(); assert.equal(await first.request,false);
  assert.match(strings(panel()),/Ripple 65B/);
  action('curated-back');
  const second = pending();
  api.data.recipeStudio.token='token-2'; await controller.refresh(true);
  api.data.recipeStudio.token='token-1'; await controller.refresh(true);
  finish(); assert.equal(await second.request,false);
  assert.equal(second.signal.aborted,true);
  assert.match(strings(panel()),/目录已变化/);
  assert.doesNotMatch(strings(panel()),/Ripple 65B|暂无收录项目/);
  assert.equal(await action('curated-read'),true);
  const obsolete = by('action','curated-refresh').props.onClick;
  api.data.studioLive.features.curatedCatalog=false; await controller.refresh(true);
  assert.doesNotMatch(strings(panel()),/上游收录|Ripple 65B/);
  assert.equal(await obsolete(),false);
  api.data.studioLive.features.curatedCatalog=true; await controller.refresh(true);
  const unmount = controller.watchStudio(), duringUnmount = pending();
  unmount(); finish();
  assert.equal(duringUnmount.signal.aborted,true); assert.equal(await duringUnmount.request,false);
  const last = pending();
  controller.navigate('hardware'); finish();
  assert.equal(last.signal.aborted,true); assert.equal(await last.request,false);
  assert.equal(controller.getSnapshot().curated,null);
  assert.ok(calls().every(row => row.action === 'curated'));
});

test('upstream projects: operator auth loss clears targets and allows only back or a local reread', async t => {
  const {api,controller,panel,action,calls,target} = await curatedWorkspace(t);
  const read = api.handlers.get('/recipe-studio');
  assert.equal(await action('curated'),true);
  for (const [status,code] of [[409,'OPERATOR_AUTH'],[401,'OTHER'],[403,'OTHER']]) {
    const open = target().props.onClick;
    api.handlers.set('/recipe-studio',()=>reply({error:{code}},status));
    assert.equal(await action('curated-refresh'),false);
    assert.match(strings(panel()),/返回配方市场.*重新读取.*请恢复本机操作会话/);
    assert.doesNotMatch(strings(panel()),/联网检查更新|查看部署|MiaAI-Lab/);
    assert.equal(open(),false);
    assert.equal(await controller.readCurated(controller.getSnapshot(),true),false);
    api.handlers.set('/recipe-studio',read);
    assert.equal(await action('curated-read'),true);
    assert.equal(calls().at(-1).action,'curated');
  }
  assert.equal(action('curated-back'),true);
});

test('upstream projects: storage failure while updating revokes prior links and refresh until a local reread', async t => {
  const {api, controller, panel, action, calls, by, target} = await curatedWorkspace(t);
  const read = api.handlers.get('/recipe-studio');
  assert.equal(await action('curated'),true);
  const open = target().props.onClick, check = by('action','curated-refresh').props.onClick;
  api.handlers.set('/recipe-studio',()=>reply({error:{code:'CURATED_STORAGE'}},409));
  assert.equal(await check(),false);
  assert.match(strings(panel()),/重新读取.*目录可能已变化.*MiaAI-Lab/);
  assert.doesNotMatch(strings(panel()),/联网检查更新|查看部署/);
  assert.equal(open(),false);
  assert.equal(await check(),false);
  assert.equal(await controller.readCurated(controller.getSnapshot(),true),false);
  api.handlers.set('/recipe-studio',read);
  assert.equal(await action('curated-read'),true);
  assert.ok(target()); assert.ok(by('action','curated-refresh'));
  assert.equal(open(),false);
  assert.deepEqual(calls().map(row=>row.action),['curated','curated-refresh','curated']);
});

test('upstream projects: cache damage and changed bindings revoke navigation, retry reads the local snapshot only', async t => {
  const {api, controller, panel, action, calls, curated, target} = await curatedWorkspace(t);
  const read = api.handlers.get('/recipe-studio');
  api.handlers.set('/recipe-studio',()=>reply({error:{code:'CURATED_DISABLED'}},409));
  assert.equal(await action('curated'),false);
  assert.match(strings(panel()),/无法读取上游收录/);
  api.handlers.set('/recipe-studio', read);
  curated.warning='CURATED_CACHE';
  assert.equal(await action('curated-read'),true);
  assert.match(strings(panel()),/仅可查阅上次校验通过的本地目录.*MiaAI-Lab/);
  assert.doesNotMatch(strings(panel()),/联网检查更新|查看部署|已有内置模板/);
  assert.equal(await controller.readCurated(controller.getSnapshot(),true),false);
  delete curated.warning;
  assert.equal(await action('curated-read'),true);
  const opened = target().props.onClick;
  api.data.recipes.deployments[0].targets=[];
  await controller.refresh(true);
  assert.equal(opened(),false);
  assert.match(strings(panel()),/目录已变化/);
  assert.equal(await action('curated-read'),true);
  assert.doesNotMatch(strings(panel()),/查看部署/);
  assert.ok(calls().every(row => row.action === 'curated'));
});

test('upstream projects: compact status keeps the directory separate and a stale host error reloads the lazy token', async t => {
  const {api,controller,studio,view,reads} = await lazyCatalog(t);
  api.data.studioLive.features = {curatedCatalog:true};
  await controller.refresh(true);
  const button = name => unique(view(),'data-recipe-action',name);
  const catalog = {formatVersion:3, origin:'bundled', entries:[]};
  api.handlers.set('/recipe-studio', body => {
    if (body.action === 'detail') return reply({studio});
    if (body.action === 'curated-refresh') {
      api.data.recipeStudio.token=studio.token='token-2';
      return reply({error:{code:'RECIPE_STALE'}},409);
    }
    return reply({curated:catalog});
  });
  tab(view,'li-recipe-market');
  await flush();
  assert.deepEqual(reads('/recipe-studio').map(row=>row.body),[{action:'detail',token:'token-1'}]);
  assert.equal(await button('curated').props.onClick(),true);
  const detail = controller.getSnapshot().data.recipeStudio;
  assert.equal(detail.curated,undefined);
  await controller.refresh(true);
  assert.equal(controller.getSnapshot().data.recipeStudio,detail);
  assert.equal(await button('curated-refresh').props.onClick(),false);
  assert.equal(controller.getSnapshot().curated.catalog,undefined);
  assert.match(strings(view()),/正在读取权重与配方/);
  await flush();
  assert.match(strings(view()),/目录已变化/);
  assert.equal(await button('curated-read').props.onClick(),true);
  assert.deepEqual(reads('/recipe-studio').map(row => [row.body.action,row.body.token]),
    [['detail','token-1'],['curated','token-1'],['curated-refresh','token-1'],['detail','token-2'],['curated','token-2']]);
  api.data.recipeStudio.enabled=false;
  await controller.refresh(true);
  assert.equal(controller.getSnapshot().curated,null);
  assert.doesNotMatch(strings(view()),/上游收录|配方市场/);
});

test('recipe studio: reusable files and exact manifest appear before one confirmed market download', async t => {
  const {api,controller,by,view,action,select,calls,remote} = await recipeWorkspace(t);
  const manifest={id:'files',expiresAt:api.runtime.now()+60000,provider:'huggingface',network:'dual',repo:remote.repo,revision:remote.revision,
    files:[{path:remote.filename,size:1024}],filesTotal:1,bytesTotal:1024,bytesToDownload:0,filesReusable:1,bytesReusable:1024};
  const job={...manifest,id:'job',status:'queued',filesDone:0,bytesDone:0};
  api.handlers.set('/recipe-studio',body=>reply(body.action==='download'?{plan:manifest}:{ok:true,job}));
  tab(view,'li-recipe-market');
  by('key','download').props.onClick();
  select('preset','small');
  assert.deepEqual(calls(),[]);
  assert.equal(await action('download'),true);
  assert.match(strings(view()),/可复用 1 个文件/);
  assert.match(strings(view()),/预计下载 0 B/);
  assert.equal(calls().length,1);
  const start=element(view(),row=>row.type==='button'&&strings(row)==='开始下载');
  assert.equal(await start.props.onClick(),true);
  assert.deepEqual(calls(),[{action:'download',recipeKey:'download',token:'token-1'},{action:'download-start',planId:'files',token:'token-1'}]);
  assert.equal(controller.getSnapshot().view.section,'downloads');
  assert.deepEqual(json(controller.getSnapshot().modelDownloads.recipeHistory),[{jobId:'job',recipeKey:'download',presetId:'small'}]);
  assert.ok(unique(view(),'data-model-download-job','job'));
  const path='/fixture/storage/test.gguf';
  const studio=api.data.recipeStudio;
  studio.weights.push({...studio.weights[0],id:'new-weight',modelIds:[],recipeKeys:['local','download'],
    locations:[{nodeId:'local',path,downloadId:'job',complete:true,modelIds:[]}]});
  studio.models[0].weightIds.push('new-weight');
  api.handlers.set('/model-downloads',()=>reply({jobs:[{...job,status:'completed',path:'/fixture/storage',importPaths:[path],
    filesDone:1,bytesDone:1024,bytesReused:1024,filesReused:1}]}));
  const stop=controller.watchModelDownloads();
  await flush();
  assert.match(strings(view()),/已复用 1 个文件/);
  by('download','job').props.onClick();
  stop();
  assert.equal(by('field','weight').props.value,'new-weight');
  assert.equal(by('field','recipe').props.value,'download');
  assert.equal(by('field','target').props.value,'download:job');
  assert.equal(by('field','preset').props.value,'small');
  assert.equal(calls().length,2,'following the completed download does not deploy it');
  tab(view,'li-recipe-mine');
  unique(view(),'data-library-add','import').props.onClick();
  assert.ok(element(view(),item=>item.props.name==='importModelPath'));
  controller.navigate('parameters','downloads');
  const completed=unique(view(),'data-model-download-job','job');
  assert.equal(elements(completed,row=>row.props['data-recipe-download']).length,0,'the saved import draft must not offer a conflicting recipe flow');
  assert.match(strings(completed),/导入模型/);
});

test('recipe studio: export reads a public saved preset, upgrades stay on the same preset and old instance is one click away', async t => {
  const {api,controller,id,by,view,select,action,calls,plan,definition} = await recipeWorkspace(t,(studio,data,id)=>{
    studio.installed=[{modelId:id,recipeId:'sample/gguf',recipeTitle:'Sample GGUF',version:'1.0.0',sourceId:'builtin',
      weightId:'w',presetId:'small',presetTitle:'Compact',updateKey:'local',previousModelId:'old'}];
    data.models.push({...data.models.find(row=>row.id===id),id:'old',name:'Original'});
  });
  tab(view,'li-recipe-weights');
  by('export',id).props.onClick();
  select('exportName','Work');
  assert.equal(await action('export'),true);
  const output=element(view(),row=>row.type==='textarea'&&row.props.readOnly);
  assert.deepEqual(JSON.parse(output.props.value),{formatVersion:2,recipes:[definition]});
  assert.deepEqual(calls()[0],{action:'export',token:'token-1',modelId:id,presetName:'Work'});
  tab(view,'li-recipe-installed');
  plan.migration={previousVersion:'1.0.0',keptKeys:['parallel'],changedKeys:['ctx-size']};
  assert.equal(by('field','preset').props.disabled,true);
  assert.equal(await action('preview'),true);
  assert.equal(calls()[1].presetId,'small');
  assert.equal(calls()[1].modelId,id);
  assert.match(strings(view()),/保留手动修改的参数：parallel/);
  assert.match(strings(view()),/新版更新的参数：ctx-size/);
  by('previous','old').props.onClick();
  assert.equal(controller.getSnapshot().view.id,'old');
  assert.equal(api.calls.some(row=>row.path==='/stop'||row.path==='/start'),false);
});

test('recipe studio: core-only view retains grouping, existing RPC links and manual editor without exposing recipe actions', async t => {
  const {api,by,view,select,action,calls,id} = await recipeWorkspace(t,studio=>{
    studio.enabled=false;studio.recipes=[];studio.sources=[];
    studio.models.push({id:'z',title:'Other',weightIds:['w2']});
    studio.weights.push({...studio.weights[0],id:'w2',modelId:'z',modelIds:[],deploymentIds:['tp2']});
  });
  assert.equal(elements(view(),row=>row.props.id==='li-recipe-market'||row.props.id==='li-recipe-installed').length,0);
  tab(view,'li-recipe-weights');
  assert.equal(elements(view(),row=>row.props['data-recipe-action']==='preview'||row.props['data-recipe-export']).length,0);
  select('associate','z');
  api.handlers.set('/recipe-studio',body=>{
    const studio=api.data.recipeStudio;
    if(body.action==='associate') {studio.weights[0].modelId='z';studio.models=[{id:'z',title:'Other',weightIds:['w2','w']}];}
    return reply({ok:true});
  });
  assert.equal(await action('associate'),true);
  assert.equal(await action('separate'),true);
  assert.deepEqual(calls(),[{action:'associate',weightId:'w',targetModelId:'z',token:'token-1'},
    {action:'separate',weightId:'w',token:'token-1'}]);
  select('weight','w2');assert.ok(by('deployment','tp2'));
  select('weight','w');by('config',id).props.onClick();assert.ok(unique(view(),'data-model-detail',id));
});

test('recipe studio: localized empty states, origins, blocked backends, shortcuts, and no implicit online actions',async t=>{
  const {api,controller,view,action,calls,by}=await recipeWorkspace(t,(studio,data)=>{
    data.settings.hiddenBackends=['llamacpp'];
    studio.sources.push({id:'local-a',label:'Test'});
  });
  const english=JSON.parse(await readFile(new URL('../lib/locale-en.json',import.meta.url),'utf8'));
  api.handlers.set('/locale/en',()=>reply(english));await controller.setLanguage('en');
  const controls = strings(view());
  assert.match(controls,/My models.*Weights.*Recipe market.*Installed/);
  assert.equal(elements(view(),row=>row.props['data-recipe-open']).length,0);
  const market=tab(view,'li-recipe-market');
  assert.match(strings(market),/Backend hidden/);
  assert.match(strings(market),/Offline · Test/);
  assert.equal(elements(market,row=>row.props['data-recipe-action']==='preview').length,0);
  assert.equal(by('key','download').props.tabIndex,-1);
  by('key','local').props.onKeyDown({key:'ArrowDown',preventDefault(){},currentTarget:{}});
  assert.equal(by('key','download').props.tabIndex,0);
  assert.equal(by('key','local').props.tabIndex,-1);
  assert.ok(unique(view(),'id',by('key','download').props['aria-controls']));
  await action('sources');
  assert.match(strings(view()),/GitHub Raw over HTTPS only/);
  assert.match(strings(tab(view,'li-recipe-installed')),/No instances created/);
  api.data.recipeStudio.models=[];api.data.recipeStudio.weights=[];await controller.refresh(true);
  assert.match(strings(tab(view,'li-recipe-weights')),/No weights yet/);
  tab(view,'li-recipe-market');by('key','download').props.onClick();
  assert.match(strings(view()),/No matching weights found locally/);
  assert.deepEqual(calls(),[]);
});

test('recipe studio: reviewed copies default to manual after a fresh load and never override explicit preferences', async t=>{
  const {api,controller,id,view,action,by}=await recipeWorkspace(t,(studio,data,id)=>{
    const source=data.models.find(row=>row.id===id);
    Object.assign(source,{launchAuto:true,recipeManualDefault:true,launchPreference:{identity:'existing',revision:'r1',last:null,default:null}});
    data.settings.pinnedModelIds=[id];
  });
  const mode=()=>unique(view(),'data-preset-switch',id).props.value;
  assert.equal(mode(),'manual');
  const model=api.data.models.find(row=>row.id===id);
  model.launchPreference.last={mode:'auto'};
  await controller.refresh(true);assert.equal(mode(),'auto');
  model.launchPreference.default={mode:'preset',...model.launchPresets[0]};
  await controller.refresh(true);assert.equal(mode(),'preset:Work');
  by('open',id).props.onClick();
  assert.equal(await action('preview'),true);
  assert.equal(await action('apply'),true);
  assert.equal(controller.getSnapshot().presetChoices['model:copy'].choice.mode,'manual');
  assert.equal(unique(view(),'data-preset-switch','copy').props.value,'manual');
  assert.equal(api.calls.some(row=>row.path==='/launch/preferences'||row.path==='/start'),false);
});

test('recipe studio: market-to-weights keeps the selected file, runtime and preset; a pinned download can be checked again separately',async t=>{
  const {api,controller,view,by,action,select,calls,remote}=await recipeWorkspace(t,(studio,data)=>{
    studio.weights[0].locations.push({nodeId:'local',path:'/fixture/other.gguf',entryId:'other-entry',modelIds:[],complete:true});
    studio.weights[0].recipeKeys.push('download');
    data.runtimes.push({...data.runtimes[0],id:'other-engine',name:'Other build'});
  });
  tab(view,'li-recipe-market');
  by('key','local').props.onClick();
  assert.equal(elements(view(),row=>row.props['data-recipe-action']==='recheck').length,0);
  select('target','entry:other-entry');select('runtime','other-engine');select('preset','small');
  by('weight','w').props.onClick();
  assert.deepEqual(['target','runtime','preset'].map(field=>by('field',field).props.value),['entry:other-entry','other-engine','small']);
  tab(view,'li-recipe-market');by('key','download').props.onClick();
  await action('recheck');
  assert.match(strings(view()),/本机文件已丢失或移位/);
  assert.equal(elements(view(),row=>row.props['data-recipe-action']==='preview').length,0);
  assert.deepEqual(calls(),[]);
  api.handlers.set('/recipe-studio',()=>reply({plan:{id:'recheck',repo:remote.repo,revision:remote.revision,
    expiresAt:api.runtime.now()+60000,files:[{path:remote.filename,size:1024}],filesTotal:1,bytesTotal:1024}}));
  assert.equal(await action('download'),true);
  assert.match(strings(view()),/开始下载/);
  assert.equal(elements(view(),row=>row.props['data-recipe-action']==='apply').length,0);
  element(view(),row=>row.type==='button'&&strings(row).includes('返回部署')).props.onClick();
  assert.ok(by('action','preview'));
  assert.equal(controller.getSnapshot().recipeTask.plan,undefined);
  assert.equal(calls().length,1);
});

test('recipe studio: a late mutation failure survives navigation and refresh until dismissed',async t=>{
  const {controller,api,action,view}=await recipeWorkspace(t);
  tab(view,'li-recipe-weights');
  assert.equal(await action('preview'),true);
  let finish;
  api.handlers.set('/recipe-studio',()=>new Promise(resolve=>{finish=()=>resolve(reply({error:{message:'Not created'}},409));}));
  const pending=action('apply');
  controller.navigate('settings','workspace');finish();
  assert.equal(await pending,false);
  assert.equal(controller.getSnapshot().view.tab,'settings');
  assert.equal(controller.getSnapshot().actionError,'Not created');
  await controller.refresh(true);assert.match(strings(view()),/Not created/);
  controller.dismiss();assert.doesNotMatch(strings(view()),/Not created/);
});

test('recipe studio: a catalog outage is local to the library and retry restores the browser without side effects',async t=>{
  const {api,controller,view,by,id,calls}=await recipeWorkspace(t);
  const saved=api.data.recipeStudio;delete api.data.recipeStudio;
  api.data.recipeStudioError='Inventory temporarily unavailable';await controller.refresh(true);
  assert.match(strings(view()),/Inventory temporarily unavailable/);
  assert.ok(unique(view(),'data-model-id',id));
  assert.equal(elements(view(),row=>row.props.id==='li-recipe-market').length,0);
  api.data.recipeStudio=saved;delete api.data.recipeStudioError;
  assert.equal(await by('retry',true).props.onClick(),true);
  assert.ok(tab(view,'li-recipe-market'));
  assert.deepEqual(calls(),[]);
});

test('shared catalog expands complete parameter metadata, runtime variants and local resources before editing',async t=>{
  const original = localinferFixture();
  for (const row of original.backends) row.parameters = original.schemas[row.id];
  for (const [index,model] of original.models.entries()) {
    model.schema = index < 2 ? original.schema.slice(index) : original.schemas[model.engineType];
    model.defaults = {threads:index < 2 ? 4 : 5};
    model.resolvedRuntime = {id:'runtime',flags:['threads',...(index ? [] : ['future'])]};
    model.engramChoices = [{path:'path-'+(index%2)}];
  }
  const local = {pool:'shared',models:[{id:'qwen'}]};
  original.resources = {...local,byNode:{local},rpcPlans:{}};
  const compact = compactCatalog(original,{lazy:true});
  assert.equal(compact.schema,undefined); assert.equal(compact.sharedCatalog.resolvedRuntime.length,2);
  assert.equal(compact.resources.pool,undefined);
  const {controller,api} = setup(compact); t.after(()=>controller.dispose());
  assert.equal(await controller.refresh(),true);
  const {data} = controller.getSnapshot();
  for (const key of ['schema','schemas','backends','resources']) assert.deepEqual(json(data[key]),original[key]);
  for (const [i,row] of data.models.entries()) for(const key of ['schema','resolvedRuntime','engramChoices','defaults']) {
    assert.deepEqual(json(row[key]),original.models[i][key]);
    assert.equal(row[key+'Index'],undefined);
  }
  controller.edit('qwen',{port:'22333'});
  assert.equal(await controller.refresh(true),true);
  const prior = controller.getSnapshot();
  assert.equal(prior.drafts.qwen.value.port,'22333');
  api.data.models[0].resolvedRuntimeIndex=99;
  assert.equal(await controller.refresh(true),false);
  assert.equal(controller.getSnapshot().data,prior.data);
  assert.equal(controller.getSnapshot().drafts.qwen,prior.drafts.qwen);
});

async function verificationWorkspace(t) {
  const work = await recipeWorkspace(t,(_,data)=>{ data.studioLive={features:{recipeChecks:true},instance:'host-1',versions:{}}; });
  const {api,view,plan} = work;
  const task = {id:'digest-1',status:'running',bytesDone:50,bytesTotal:100};
  const respond = body => {
    if (body.action==='preview-start') return reply({task:{id:task.id,status:'preparing'}});
    assert.equal(body.action,'preview-task'); assert.equal(body.taskId,task.id); assert.equal(body.token,'token-1');
    if (body.command==='pause') task.status='paused';
    if (body.command==='resume') task.status='running';
    if (body.command==='cancel') task.status='cancelled';
    return reply({task,...(task.status==='completed'?{plan}:{})});
  };
  api.handlers.set('/recipe-studio',respond);
  tab(view,'li-recipe-weights');
  return {...work,task,respond};
}

test('background preview: progress, pause and resume, one-use confirmation and no automatic start',async t=>{
  const {view,action,calls,api,task,by,controller} = await verificationWorkspace(t);
  const pending = action('preview');await flush();
  assert.match(strings(view()),/50%/);
  const pause = by('check','pause').props.onClick;
  assert.equal(pause(),true); assert.equal(pause(),false); await flush();
  assert.match(strings(view()),/已暂停/);
  assert.equal(by('check','resume').props.onClick(),true); await flush();
  task.status='completed'; task.bytesDone=100;
  const timer = [...api.timers.values()].find(row=>row.delay===900);
  timer.callback();
  assert.equal(await pending,true);
  assert.equal(controller.getSnapshot().recipeCheck,null);
  assert.match(strings(view()),/Check placement/);
  assert.equal(pause(),false);
  assert.deepEqual(calls().map(row=>row.command || row.action),['preview-start','status','pause','resume','status']);
  assert(!api.calls.some(row=>['/start','/stop','/models'].includes(row.path)));
});

test('background preview: transitions never move cancel into the pause/resume slot', async t=>{
  const {api,view,action,by,task,respond}=await verificationWorkspace(t);
  api.handlers.set('/recipe-studio',body=>{
    if (['pause','resume'].includes(body.command)) {
      task.status=body.command==='pause'?'pausing':'resuming';return reply({task});
    }
    return respond(body);
  });
  const pending=action('preview');await flush();
  for (const [command,next] of [['pause','paused'],['resume','running']]) {
    by('check',command).props.onClick();await flush();
    const controls=elements(view(),row=>row.props['data-recipe-check']);
    assert.deepEqual(controls.map(row=>row.props['data-recipe-check']),[command,'cancel']);
    assert(controls[0].props.disabled && !controls[1].props.disabled);
    assert.equal(controls[0].props.onClick(),false);
    task.status=next;[...api.timers.values()].findLast(row=>row.delay===200).callback();await flush();
  }
  by('check','cancel').props.onClick();assert.equal(await pending,false);
});

test('background preview: explicit cancel, stale catalog, navigation and late start all retire their handles',async t=>{
  for (const mode of ['cancel','catalog','navigate','late','dispose']) {
    const {api,controller,view,by,action,calls,respond} = await verificationWorkspace(t);
    let finish;
    if (mode==='late') api.handlers.set('/recipe-studio',body=>body.action==='preview-start' ? new Promise(resolve=>{finish=()=>resolve(respond(body))}) : respond(body));
    const pending = action('preview'); await flush();
    if (mode==='cancel') by('check','cancel').props.onClick();
    else if(mode==='catalog') {api.data.recipeStudio.token='token-2';await controller.refresh(true);}
    else if(mode==='dispose') controller.dispose();
    else {controller.navigate('settings','workspace');finish?.();}
    assert.equal(await pending,false,mode);
    await flush();
    assert.equal(calls().filter(row=>row.command==='cancel').length,1,mode);
    assert(!calls().some(row=>row.action==='apply'));
    if(mode==='cancel') assert.match(strings(view()),/已取消预览/);
    if(mode!=='dispose') assert(!controller.getSnapshot().recipeTask?.pending,mode);
  }
});

test('only the last Studio unmount retires paused previews and late-start leases, leaving remount interactive', async t=>{
  for (const late of [false,true]) {
    const {controller,api,action,by,calls,respond} = await verificationWorkspace(t);
    const first=controller.watchStudio(),last=controller.watchStudio();
    let finish;
    if (late) api.handlers.set('/recipe-studio',body=>body.action==='preview-start' ? new Promise(resolve=>{finish=()=>resolve(respond(body))}) : respond(body));
    const pending=action('preview');await flush();
    if (!late) { by('check','pause').props.onClick();await flush(); }
    first();first();
    assert(controller.getSnapshot().recipeTask.pending);
    assert(!calls().some(row=>row.command==='cancel'));
    last();
    assert(!controller.getSnapshot().recipeTask?.pending);
    const close=controller.watchStudio();
    finish?.();assert.equal(await pending,false);await flush();
    assert.equal(calls().filter(row=>row.command==='cancel').length,1);
    assert(!by('action','preview').props.disabled);
    close();
  }
});

// Feed the same RC1 fixture through the lazy wire format. Run only the read
// effect, not unrelated panel watchers, just as in the watcher tests above.
async function lazyCatalog(t, prepare) {
  const {api:{data}, id} = await recipeWorkspace(t, prepare);
  const full = data.recipeStudio;
  const studio = {...full, matchSets:[]};
  studio.weights = full.weights.map(({recipeKeys, ...weight}) => {
    const indices = recipeKeys.map(key => full.recipes.findIndex(recipe => recipe.key === key));
    let matchSet = studio.matchSets.findIndex(set => JSON.stringify(set) === JSON.stringify(indices));
    if (matchSet === -1) matchSet = studio.matchSets.push(indices) - 1;
    return {...weight, matchSet};
  });
  const summary = {lazy:true, token:full.token, revision:full.revision, enabled:full.enabled,
    counts:{weights:full.weights.length, models:full.models.length, recipes:full.recipes.length, installed:full.installed.length,
      updates:full.installed.filter(row => row.updateKey).length},
    shortcuts:full.weights.flatMap(row => row.modelIds.map(id => [id, row.id, !!row.recipeKeys.length && full.enabled && !row.deploymentIds?.length]))};
  const library = {entries:[{id:'single',name:'Local GGUF',path:'/fixture/a.gguf',kind:'main',available:true,profileIds:[id]},
    {id:'remote',name:'RPC only',path:'/fixture/r.gguf',deploymentId:'group'}], files:[]};
  const {controller, api, render, React, exports} = setup({...data, studioLive:{instance:'fixture-A'}, recipeStudio:summary,
    library:{lazy:true, token:'lib-1', count:1}});
  t.after(() => controller.dispose());
  React.useEffect = effect => { if (React.componentName === 'CatalogDetailNotice') effect(); };
  const view = () => render(React.createElement(exports.Studio, {controller}));
  api.handlers.set('/recipe-studio', () => reply({studio}));
  api.handlers.set('/library', () => reply({token:api.data.library.token, library, scanning:false}));
  await controller.refresh();
  return {api,controller,id,full,studio,library,view,reads:path => api.calls.filter(call => call.path === path)};
}

test('lazy catalog: only summaries on model cards, shared matches, pinned manual settings and in-place choices survive refresh', async t => {
  const {controller, api, view, reads, id, full, studio} = await lazyCatalog(t, (studio,data,id) => {
    const model = data.models.find(row => row.id === id);
    Object.assign(model,{launchAuto:true,recipeManualDefault:true,launchPreference:{identity:'existing',revision:'r1',last:null,default:null}});
    data.settings.pinnedModelIds = [id];
    studio.weights[0].recipeKeys.push('download');
    studio.weights.push({...studio.weights[0],id:'w2',modelIds:[]});
    studio.models[0].weightIds.push('w2');
    studio.installed = [{modelId:id, updateKey:'local'}];
  });
  const header = reads('/status')[0].headers;
  assert.equal(header['X-LocalInfer-Lazy'],'1'); assert.equal(header['X-LocalInfer-View'],'compact');
  assert.match(strings(unique(view(),'id','li-recipe-weights')),/权重管理 · 2/);
  assert.match(strings(unique(view(),'id','li-recipe-installed')),/1 可更新/);
  assert.match(strings(unique(view(),'data-library-open','files')),/全部文件 1/);
  assert.equal(unique(view(),'data-preset-switch',id).props.value,'manual');
  openCard(view,id); assert.ok(unique(view(),'data-model-detail',id));
  controller.edit(id,{port:'22551'}); backToLibrary(view);
  assert.deepEqual(api.calls.map(row => row.path),['/status']);
  unique(view(),'data-recipe-open',id).props.onClick();
  assert.match(strings(view()),/正在读取权重与配方/);
  view(); view();
  assert.deepEqual(reads('/recipe-studio').map(row => row.body),[{action:'detail',token:'token-1'}]);
  await flush();
  const loaded = controller.getSnapshot().data.recipeStudio;
  assert.deepEqual(json(loaded),full);
  assert.equal(loaded.weights[0].recipeKeys,loaded.weights[1].recipeKeys);
  const preset = () => unique(view(),'data-recipe-field','preset');
  preset().props.onChange({target:{value:'small'}});
  await controller.refresh(true);
  assert.equal(controller.getSnapshot().data.recipeStudio,loaded);
  assert.equal(preset().props.value,'small'); assert.equal(reads('/recipe-studio').length,1);
  api.data.recipeStudio.token = studio.token = 'token-2';
  await controller.refresh(true); assert.match(strings(view()),/正在读取权重与配方/);
  await flush(); assert.equal(preset().props.value,'small');
  assert.equal(controller.getSnapshot().drafts[id].value.port,'22551');
  unique(view(),'data-recipe-config',id).props.onClick();
  assert.ok(unique(view(),'data-model-detail',id));
  assert.deepEqual(reads('/recipe-studio').map(row => row.body.action),['detail','detail']);
  assert.equal(reads('/library').length,0);
});

test('lazy catalog: late detail never rolls back a host, revision, token, or legacy full response', async t => {
  const {api,controller,view,studio,full,reads} = await lazyCatalog(t);
  const finishes = [];
  api.handlers.set('/recipe-studio', () => new Promise(resolve => finishes.push(name => resolve(reply({studio:{...studio,warning:name}})))));
  tab(view,'li-recipe-market');
  await controller.refresh(true); view();
  assert.equal(finishes.length,1,'same-token polling joins the existing read');
  for (const change of [() => { api.data.studioLive.instance = 'fixture-B'; }, () => { api.data.revision++; },
    () => { api.data.recipeStudio.token = 'changed'; }, () => { api.data.recipeStudio.token = studio.token; }]) {
    change(); await controller.refresh(true); view();
  }
  assert.equal(finishes.length,5);
  assert.ok(reads('/recipe-studio').slice(0,4).every(call => call.signal.aborted));
  finishes.pop()('current result'); await flush();
  for (const finish of finishes) finish('stale result');
  await flush(); assert.equal(controller.getSnapshot().data.recipeStudio.warning,'current result');
  api.data.recipeStudio.token = 'last'; await controller.refresh(); view();
  api.data.recipeStudio = full; await controller.refresh();
  finishes.pop()('replaced result'); await flush(); view();
  assert.deepEqual(json(controller.getSnapshot().data.recipeStudio),full);
  assert.equal(reads('/recipe-studio').length,6);
});

test('lazy catalog: invalid match indexes and failed reads are local and retryable without leaking into an empty state', async t => {
  const {api,controller,view,studio,id,reads} = await lazyCatalog(t);
  const read = api.handlers.get('/recipe-studio');
  api.handlers.set('/recipe-studio', () => reply({studio:{...studio,matchSets:[[studio.recipes.length]]}}));
  tab(view,'li-recipe-weights'); await flush();
  assert.match(strings(view()),/无法读取权重与配方/);
  assert.doesNotMatch(strings(view()),/还没有权重|暂无匹配配方/);
  assert.equal(controller.getSnapshot().error,'');
  await controller.refresh(); view(); assert.equal(reads('/recipe-studio').length,1);
  const retry = () => unique(view(),'data-catalog-retry','recipeStudio').props.onClick();
  api.handlers.set('/recipe-studio', () => reply({error:{message:'Changed'}},409));
  await retry(); assert.match(strings(view()),/Changed/);
  api.data.recipeStudio.token = studio.token = 'later';
  api.handlers.set('/recipe-studio',read);
  await retry(); view(); await flush();
  assert.ok(unique(view(),'data-recipe-config',id));
  assert.equal(reads('/recipe-studio').at(-1).body.token,'later');
  assert.equal(reads('/library').length,0);
});

test('lazy catalog: files load independently on demand, reject mismatched tokens, and retain single-node filtering', async t => {
  const {api,controller,library,view,reads} = await lazyCatalog(t);
  const read = api.handlers.get('/library');
  api.handlers.set('/library', () => reply({token:'outdated',library}));
  tab(view,'li-recipe-installed'); await flush();
  assert.equal(reads('/library').length,0);
  const studio = controller.getSnapshot().data.recipeStudio;
  controller.navigate('parameters','files');
  assert.match(strings(view()),/正在读取文件库/); view(); await flush();
  assert.match(strings(view()),/目录已变化/); assert.doesNotMatch(strings(view()),/尚未扫描文件库|Local GGUF/);
  assert.equal(reads('/library').length,1); assert.equal(reads('/library')[0].method,'GET');
  api.handlers.set('/library',read);
  await unique(view(),'data-catalog-retry','library').props.onClick();
  assert.match(strings(view()),/Local GGUF/); assert.doesNotMatch(strings(view()),/RPC only/);
  await controller.refresh(); view();
  assert.equal(reads('/library').length,2); assert.equal(controller.getSnapshot().data.recipeStudio,studio);
  api.data.library.token = 'new'; await controller.refresh();
  assert.doesNotMatch(strings(view()),/Local GGUF/); await flush();
  assert.equal(reads('/library').length,3); assert.equal(reads('/recipe-studio').length,1);
});

test('lazy catalog: completed importable downloads may read matches, never auto-deploy or hide manual import', async t => {
  const {api,controller,view,reads} = await lazyCatalog(t);
  controller.navigate('parameters','downloads');
  const jobs = [{id:'new',status:'downloading',repo:'test'}, {id:'none',status:'completed',importPaths:[]}];
  api.handlers.set('/model-downloads', () => reply({jobs}));
  const stop = controller.watchModelDownloads(); t.after(stop);
  await flush(); view(); assert.equal(reads('/recipe-studio').length,0);
  Object.assign(jobs[0],{status:'completed',importPaths:['/fixture/model.gguf']});
  await controller.refreshModelDownloads(); await flush();
  assert.match(strings(view()),/导入模型/); await flush();
  unique(view(),'data-recipe-download','new').props.onClick();
  assert.equal(unique(view(),'data-recipe-field','weight').props.value,'w');
  assert.deepEqual(api.calls.filter(row => row.method === 'POST').map(row => row.body),[{action:'detail',token:'token-1'}]);
});

test('lazy catalog: disabling recipes still loads core weights and leaves their full parameter editor accessible', async t => {
  const {api,view,id,reads} = await lazyCatalog(t, studio => {
    studio.enabled = false; studio.recipes = []; studio.sources = []; studio.weights[0].recipeKeys = [];
  });
  assert.equal(elements(view(),row => row.props.id === 'li-recipe-market').length,0);
  const open = unique(view(),'data-recipe-open',id);
  assert.equal(strings(open),'权重'); open.props.onClick(); view(); await flush();
  assert.equal(elements(view(),row => row.props['data-recipe-action'] === 'preview').length,0);
  unique(view(),'data-recipe-config',id).props.onClick(); assert.ok(unique(view(),'data-model-detail',id));
  assert.equal(reads('/recipe-studio').length,1);
  assert.equal(api.calls.some(row => row.path === '/start' || row.path === '/configure'),false);
});

test('lazy catalog: same-token warnings update during and after a read without reloading detail', async t => {
  const {api,controller,studio,view,reads} = await lazyCatalog(t);
  let finish;
  api.handlers.set('/recipe-studio', () => new Promise(resolve => { finish = resolve; }));
  tab(view,'li-recipe-weights');
  api.data.recipeStudio.warning = 'Check inventory';
  await controller.refresh(); view(); finish(reply({studio})); await flush();
  assert.match(strings(view()),/Check inventory/);
  const weights = controller.getSnapshot().data.recipeStudio.weights;
  delete api.data.recipeStudio.warning; await controller.refresh();
  assert.doesNotMatch(strings(view()),/Check inventory/);
  assert.equal(controller.getSnapshot().data.recipeStudio.weights,weights);
  assert.equal(reads('/recipe-studio').length,1);
});

test('lazy catalog: a registered scan takes precedence over an earlier library request before status catches up', async t => {
  const {api,controller,library,view,reads} = await lazyCatalog(t);
  let finishRead, finishStatus;
  api.handlers.set('/library', () => new Promise(resolve => { finishRead = resolve; }));
  api.handlers.set('/status', () => new Promise(resolve => { finishStatus = resolve; }));
  api.handlers.set('/scan', () => reply({register:true,library:{entries:[...library.entries,
    {id:'scan',name:'Scanned',path:'/fixture/scan.gguf',kind:'main',available:true}], files:[]}}));
  controller.navigate('parameters','files'); view();
  const scan = controller.scan(); await flush();
  finishRead(reply({library,token:'lib-1'})); await flush();
  assert.match(strings(view()),/Scanned/);
  controller.navigate('parameters','models');
  assert.match(strings(unique(view(),'data-library-open','files')),/全部文件 2/);
  api.data.library = {lazy:true,token:'lib-2',count:2}; finishStatus(reply(api.data)); await scan;
  view(); assert.equal(reads('/library').length,1);
});

test('lazy catalog: acknowledged edits invalidate cached matches while a jobs host defers its status refresh', async t => {
  const {api,controller,studio,view,id,reads} = await lazyCatalog(t);
  api.data.studioLive.features = {jobs:true}; await controller.refresh();
  tab(view,'li-recipe-weights'); await flush();
  assert.ok(unique(view(),'data-recipe-config',id));
  api.handlers.set('/configure', ({id,patch}) => {
    Object.assign(api.data.models.find(model => model.id === id),patch);
    studio.revision = api.data.recipeStudio.revision = ++api.data.revision;
    studio.token = api.data.recipeStudio.token = 'saved';
    return reply({ok:true,revision:api.data.revision});
  });
  controller.edit(id,{port:'22555'});
  assert.equal(await controller.save(id),true);
  assert.equal(controller.getSnapshot().data.revision,13);
  assert.match(strings(view()),/正在读取权重与配方/); await flush(); view(); await flush();
  assert.ok(unique(view(),'data-recipe-config',id));
  assert.deepEqual(reads('/recipe-studio').map(row => row.body.token),['token-1','saved']);
});

const windowPager = (tree, name) => unique(tree, 'data-list-pager', name);
const windowButton = (tree, name, action) => unique(windowPager(tree, name), 'data-list-page', action);

test('library windows: whole-list filters, independent pins, scroll, return focus target and review survive paging', async t => {
  const data = localinferFixture(), template = data.models.find(row => row.engineType === 'llamacpp');
  data.models = Array.from({length:215}, (_, i) => ({...template, id:`m${i}`, name:`Model ${i}`, totalBytes:i + 1, port:9100 + i}));
  data.models.at(-1).launchPresets = [{name:'FAST', updatedAt:'2026-12-18T02:03:04.000Z'}];
  data.settings.pinnedModelIds = data.models.slice(0,100).map(row => row.id).reverse();
  const {controller, api, React, exports, render} = setup(data);
  t.after(() => controller.dispose()); await controller.refresh();
  let mount = 'home';
  const view = () => render(React.createElement(exports.Studio, {controller}), mount);
  const grid = (name = 'catalog') => unique(view(), 'id', `localinfer-${name}-grid`);
  const ids = name => elements(grid(name), n => n.props['data-model-id']).map(n => n.props['data-model-id']);
  const click = (name, action) => windowButton(view(), name, action).props.onClick();
  assert.equal(ids().length, 48); assert.equal(ids('pinned').length, 48);
  assert.equal(ids('pinned')[0], 'm99'); assert.equal(ids()[0], 'm100');
  assert.match(strings(windowPager(view(),'catalog')), /115/);
  const shelf = {scrollTop:0}; grid('pinned').props.ref(shelf); shelf.scrollTop = 98;
  grid('pinned').props.onScroll({currentTarget:shelf});
  const all = ids(); click('catalog','next'); all.push(...ids()); click('catalog','next'); all.push(...ids());
  assert.deepEqual(all, data.models.slice(100).map(row => row.id)); assert.equal(shelf.scrollTop, 98);
  const catalog = {scrollTop:176}; grid().props.onScroll({currentTarget:catalog});
  windowPager(view(), 'pinned').props.onKeyDown({key:'End',preventDefault(){}});
  assert.equal(shelf.scrollTop, 0); assert.deepEqual(ids('pinned'), ['m3','m2','m1','m0']);
  mount = 'restored'; grid().props.ref(catalog); assert.equal(catalog.scrollTop, 176);
  assert.equal(ids().at(-1), 'm214'); assert.equal(ids('pinned').at(-1), 'm0');
  controller.edit('m214', {port:'9555'});
  await unique(grid(), 'data-preset-switch', 'm214').props.onChange({target:{value:'FAST'}});
  const card = () => unique(grid(), 'data-model-id', 'm214');
  assert.equal(await unique(card(), 'data-model-quick-action', 'start').props.onClick(), false);
  assert.equal(windowButton(view(),'catalog','prev').props.disabled, true);
  click('catalog','prev'); assert.ok(unique(card(), 'data-preset-start-confirm', 'm214'));
  controller.cancelPresetReview();
  unique(grid(),'id','localinfer-card-catalog-m214').props.onClick();
  api.data.models.at(-1).name = 'Model 0'; await controller.refresh(true);
  backToLibrary(view); mount = 'returned';
  assert.ok(unique(grid(),'id','localinfer-card-catalog-m214'));
  click('catalog','last'); const selected=ids();
  assert(!selected.includes('m214'));
  mount='same-navigation';assert.deepEqual(ids(),selected);
  unique(view(),'aria-label','搜索模型库').props.onChange({target:{value:'Model 198'}});
  assert.deepEqual(ids(),['m198']);
  unique(view(),'aria-label','搜索模型库').props.onChange({target:{value:''}});
  assert.equal(ids('pinned')[0], 'm99');
  unique(view(),'data-model-filter','sort').props.onChange({target:{value:'size'}});
  assert.equal(ids()[0], 'm214');
  assert.ok(!api.calls.some(row => row.method === 'POST'));
});

test('library windows: scanned entries and raw files remain separately reachable and clamp on refresh', async t => {
  const data = catalogFixture(), template = data.library.entries[0];
  data.library.entries = Array.from({length:151}, (_, i) => ({...template, id:`e${i}`, name:`Scan ${i}`, path:`/scan/${i}.gguf`,
    profileIds:i === 150 ? ['gguf-0'] : [], totalBytes:i, kind:i === 149 ? 'draft' : 'main'}));
  data.library.files = data.library.entries.map((row, i) => ({path:`/raw/${i}`, bytes:i}));
  const {controller, api, React, exports, render} = setup(data);
  t.after(() => controller.dispose()); await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, {controller}));
  const list = () => unique(view(), 'className', 'ninfer-library-list');
  unique(view(), 'data-library-open', 'files').props.onClick();
  assert.equal(elements(list(), row => row.props.className === 'ninfer-library-entry').length, 48);
  assert.doesNotMatch(strings(view()), /\/raw\//);
  const scroll = {scrollTop:0}; list().props.ref(scroll); scroll.scrollTop = 180;
  windowButton(view(),'files','last').props.onClick(); assert.equal(scroll.scrollTop, 0);
  assert.match(strings(list()), /Scan 150/); assert.ok(unique(list(),'id','localinfer-card-catalog-gguf-0'));
  element(view(), row => row.type === 'details' && strings(row.props.children[0]).startsWith('原始文件明细')).props.onToggle({currentTarget:{open:true}});
  const raw = () => unique(view(), 'className', 'ninfer-library-raw');
  assert.equal(raw().props.children.length, 64);
  windowButton(view(),'raw','last').props.onClick(); assert.match(strings(raw()), /\/raw\/150/);
  assert.match(strings(list()), /Scan 150/);
  unique(view(),'aria-label','筛选模型库文件类型').props.onChange({target:{value:'draft'}});
  assert.match(strings(list()), /Scan 149/); assert.doesNotMatch(strings(list()), /Scan 150/);
  unique(view(),'aria-label','筛选模型库文件类型').props.onChange({target:{value:'all'}});
  assert.match(strings(list()), /Scan 0/);
  unique(view(),'data-model-filter','sort').props.onChange({target:{value:'size'}});
  assert.match(strings(list()), /Scan 150/);
  windowButton(view(),'files','last').props.onClick();
  api.data.library.entries.length = 3; api.data.library.files.length = 2;
  await controller.refresh(true);
  assert.equal(list().props.children.length, 3); assert.equal(raw().props.children.length, 2);
  assert.equal(elements(view(), row => row.props['data-list-pager']).length, 0);
});

test('file details returning after a lazy read locate the edited profile on its new page only until explicit paging', async t=>{
  const {controller,api,view,library,id}=await lazyCatalog(t);
  library.entries=Array.from({length:100},(_,i)=>({...library.entries[0],name:`Scan ${i}`,path:`/scan/${i}.gguf`,id:`scan-${i}`,profileIds:i===0?[id]:[]}));
  unique(view(),'data-library-open','files').props.onClick();view();await flush();
  const open=()=>unique(view(),'id','localinfer-card-catalog-'+id);
  open().props.onClick({preventDefault(){},stopPropagation(){}});
  library.entries[0].name='Scan 120';api.data.library.token='new-library';await controller.refresh(true);
  backToLibrary(view);view();await flush();
  assert.ok(open());assert.match(strings(windowPager(view(),'files')),/3 \/ 3/);
  windowButton(view(),'files','first').props.onClick();assert.match(strings(windowPager(view(),'files')),/1 \/ 3/);
});

test('recipe windows: 500 × 100 shared matches are indexed once; keyboard, weights and full DTO refresh stay in order', async t => {
  const {view, by, controller, api, calls, select} = await recipeWorkspace(t, studio => {
    const weight = studio.weights[0], recipe = studio.recipes[1];
    studio.recipes = Array.from({length:100}, (_, i) => ({...recipe, key:`r${i}`, title:`Recipe ${i}`}));
    const keys = studio.recipes.map(row => row.key);
    studio.models = Array.from({length:500}, (_, i) => ({id:`m${i}`, title:`Group ${i}`, weightIds:[`w${i}`]}));
    studio.weights = studio.models.map((row, i) => ({...weight, id:`w${i}`, modelId:row.id, recipeKeys:keys}));
    studio.weights.push({...weight,id:'incomplete',complete:false,recipeKeys:keys}, {...weight,id:'deployed',deploymentIds:['tp'],recipeKeys:keys});
  });
  // A normal /status fixture round-trips JSON. Restore the shared array
  // identity used by lazy detail expansion; instrument work, not wall time.
  const detail = controller.getSnapshot().data.recipeStudio, keys = detail.weights[0].recipeKeys;
  let traversals = 0, titles = 0;
  keys[Symbol.iterator] = function () { traversals++; return Array.prototype.values.call(this); };
  for (const row of detail.weights) row.recipeKeys = keys;
  for (const group of detail.models) {
    const name = group.title;
    Object.defineProperty(group, 'title', {get() { titles++; return name; }});
  }
  tab(view, 'li-recipe-market');
  assert.equal(elements(view(), row => row.props['data-recipe-key']).length, 24);
  assert.equal(by('field', 'weight').props.children.length, 48);
  assert.match(strings(by('key','r0')), /本机匹配 500/);
  const move = (id, key, to) => {
    let focused = 0;
    by('key',id).props.onKeyDown({key,preventDefault(){}});
    const next = by('key',to);
    assert.equal(next.props.tabIndex, 0); next.props.ref({focus(){ focused++; }});
    assert.equal(focused, 1);
  };
  by('key','r23').props.onClick(); move('r23','ArrowDown','r24'); move('r24','ArrowUp','r23');
  move('r23','End','r99'); move('r99','ArrowRight','r0'); move('r0','ArrowLeft','r99');
  windowButton(view(),'weights','last').props.onClick();
  assert.equal(by('field','weight').props.value, 'w480'); assert.match(strings(by('field','weight')), /Group 499/);
  select('weight','w499'); assert.ok(by('weight','w499'));
  assert.equal(traversals, 1); assert.equal(titles, 500);
  select('query','Recipe 45'); assert.equal(by('key','r45').props.tabIndex, 0);
  assert.equal(by('field','weight').props.value, 'w0');
  // Distinct arrays from an old host, with the same token: interleaved
  // matches must retain weight order and exclude ineligible files.
  api.data.recipeStudio.weights.forEach((row, i) => { row.recipeKeys = i % 2 ? ['r45'] : ['r0']; });
  await controller.refresh(true);
  assert.match(strings(by('key','r45')), /本机匹配 250/);
  assert.deepEqual(by('field','weight').props.children.slice(0,3).map(row => row.props.value), ['w1','w3','w5']);
  assert.deepEqual(calls(), []);
});

test('recipe windows: multi-instance targets preserve eligibility, first local path and distinct file origins', async t => {
  const {view, by, api, controller, calls} = await recipeWorkspace(t, (studio, data, id) => {
    const model = data.models.find(row => row.id === id), weight = studio.weights[0];
    data.models.push({...model,id:'copy'}, {...model,id:'missing',available:false}, {...model,id:'multi',deploymentId:'d'});
    weight.modelIds = ['copy','missing','multi','sglang-profile',id];
    weight.locations.push({nodeId:'local', path:'/first', modelIds:['copy'], entryId:'scan'},
      {nodeId:'local', path:'/second', modelIds:['copy'], entryId:'scan'}, {nodeId:'local', downloadId:'scan'},
      {nodeId:'local',entryId:'bad',complete:false}, {nodeId:'remote',entryId:'remote'});
  });
  tab(view,'li-recipe-market');
  const targets = () => by('field','target').props.children.map(row => row.props.value);
  assert.deepEqual(targets(), ['model:copy','model:llamacpp-profile','entry:scan','download:scan']);
  assert.match(strings(by('field','target')), /\/first/); assert.doesNotMatch(strings(by('field','target')), /\/second/);
  api.data.models.find(row => row.id === 'copy').available = false; await controller.refresh(true);
  assert.deepEqual(targets(), ['model:llamacpp-profile','entry:scan','download:scan']);
  assert.deepEqual(calls(), []);
});

function testPresetFixture() {
  const data = fixture(), model = data.models[0];
  const first = { name: 'Quiet', updatedAt: '2026-12-18T06:00:00.000Z' };
  const second = { name: 'Wide', updatedAt: '2026-12-18T06:01:00.000Z' };
  data.studioLive = { instance: 'test-host' };
  Object.assign(model, { status: 'running', startedAt: '2026-12-18T07:00:00.000Z', pid: 1234, trialRun:'loaded-1',
    loadedModel: { id: model.id, artifactPath: model.artifactPath }, launchPresets: [first, second], activeLaunchPreset: first.name, activeLaunchMode: null,
    launchPreference: { identity: 'private-binding', revision: 'r1', last: { mode: 'preset', ...second } } });
  return data;
}

test('preset comparison uses manual tests of the running versions, bounded medians, not drafts, model metrics or decode rate', async t => {
  const { controller, api, React, render, exports } = setup(testPresetFixture());
  t.after(() => controller.dispose());
  let elapsedMs = 12000;
  api.handlers.set('/test', () => reply({ ok: true, trialRun:model.trialRun, text: 'private-output', reasoning: 'private-reasoning', metrics: {
    promptTokens: 8, completionTokens: 40, elapsedMs, firstTokenMs: 80, finishReason: 'stop', route: 'dsh-native-provider',
    model: 'qwen', provider: 'localinfer', tokensPerSecond: 111111, timings: { extra: 'private-metrics' } } }));
  const model = api.data.models[0];
  model.metrics = { promptTokens: 8, completionTokens: 40, elapsedMs: 4, finishReason: 'stop' };
  await controller.refresh();
  const view = () => render(React.createElement(exports.Studio, { controller }));
  const panel = () => element(view(), node => node.props.className === 'li-test-compare');
  const rows = () => elements(panel(), node => node.type === 'tr').slice(1).map(strings);
  const prompt = value => element(view(), node => node.props.id === 'ninfer-prompt').props.onChange({ target: { value } });
  const send = () => element(view(), node => node.type === 'button' && strings(node) === '发送测试').props.onClick();
  openCard(view, 'qwen'); tab(view, 'li-detail-test');
  assert.match(strings(panel()), /每个预设手动测试至少 3 次/);
  assert.deepEqual(rows(), []);
  prompt('  private-input  ');
  await send();
  assert.match(rows()[0], /^Quiet 1 /);
  for (elapsedMs of [1040, 1010, 990, 1000, 960]) await send();
  assert.deepEqual(rows(), ['Quiet 5 1,000 960–1,040 80 40']);
  Object.assign(model, { status: 'stopped', activeLaunchPreset: null, loadedModel: null });
  await controller.refresh(true);
  Object.assign(model, { status: 'running', activeLaunchPreset: 'Wide', loadedModel: { id: model.id, artifactPath: model.artifactPath },
    startedAt: '2026-12-18T07:01:00.000Z', pid: 4321, trialRun:'loaded-2' });
  await controller.refresh(true);
  for (elapsedMs of [780, 820]) await send();
  assert.match(strings(panel()), /每个预设手动测试至少 3 次/);
  assert.doesNotMatch(strings(panel()), /可复测「/);
  elapsedMs = 800; await send();
  assert.equal(rows()[1], 'Wide 3 800 780–820 80 50');
  assert.match(strings(panel()), /可复测「Wide」.*「Quiet」低约 20%/);
  assert.doesNotMatch(JSON.stringify(controller.getSnapshot().tests.qwen.comparison), /private-|\/models|Quiet|Wide|111111/);
  assert.doesNotMatch(strings(panel()), /private-|111111/);
  prompt('other draft'); assert.doesNotMatch(strings(panel()), /可复测「/);
  prompt('private-input');
  const english = JSON.parse(await readFile(new URL('../lib/locale-en.json', import.meta.url), 'utf8'));
  api.handlers.set('/locale/en', () => reply(english));
  await controller.setLanguage('en');
  assert.match(strings(panel()), /retest “Wide”.*“Quiet”.*20% lower/);
  assert.doesNotMatch(strings(panel()), /[\u4e00-\u9fff]/);
  await controller.setLanguage('zh');
  const clear = () => element(panel(), node => node.type === 'button' && strings(node) === '清空对照');
  const stale = clear();
  elapsedMs = 1300; await send(); stale.props.onClick();
  assert.match(strings(panel()), /波动较大/);
  clear().props.onClick();
  assert.deepEqual(rows(), []); assert.equal(controller.getSnapshot().tests.qwen.result.text, 'private-output');
  const posts = api.calls.filter(call => call.method === 'POST');
  assert.equal(posts.length, 10);
  for (const call of posts) {
    assert.equal(call.path, '/test');
    assert.deepEqual(call.body, { id: 'qwen', prompt: 'private-input', maxTokens: 128 });
  }
});

test('preset comparison starts a new group on workload, route, version, host and binding changes', async t => {
  const { controller, api } = setup(testPresetFixture());
  t.after(() => controller.dispose());
  const model = api.data.models[0], metrics = { promptTokens: 8, completionTokens: 40, elapsedMs: 250, finishReason: 'stop' };
  api.handlers.set('/test', () => reply({ ok: true, trialRun:model.trialRun, text: 'answer', metrics }));
  await controller.refresh();
  let input = 'same', limit = 128;
  const check = async count => {
    await controller.test('qwen', input, limit);
    const group = controller.getSnapshot().tests.qwen.comparison;
    assert.equal(group.rows.length, 1); assert.equal(group.rows[0].samples.length, count);
  };
  await check(1); input = ' same '; await check(2);
  input = 'different'; await check(1);
  limit = 80; await check(1);
  metrics.promptTokens++; await check(1);
  metrics.completionTokens++; await check(1);
  metrics.finishReason = 'length'; await check(1);
  Object.assign(metrics, { route: 'dsh-native-provider', provider: 'localinfer', model: model.id });
  await check(1); await check(2);
  model.launchPresets[0].updatedAt = '2026-12-19T07:00:00.000Z'; await controller.refresh(true); await check(1);
  api.data.studioLive.instance = 'another-host'; await controller.refresh(true); await check(1);
  model.launchPreference.identity = 'another-binding'; await controller.refresh(true); await check(1);
  model.artifactPath = model.loadedModel.artifactPath = '/models/other'; await controller.refresh(true); await check(1);
});

test('preset comparison excludes unconfirmed, stale, failed, cancelled and malformed tests without erasing comparable successes', async t => {
  const { controller, api } = setup(testPresetFixture());
  t.after(() => controller.dispose());
  const model = api.data.models[0], metrics = { promptTokens: 8, completionTokens: 40, elapsedMs: 250, finishReason: 'stop' };
  const run = () => controller.test('qwen', 'same', 128);
  const count = () => controller.getSnapshot().tests.qwen.comparison.rows[0].samples.length;
  const success = { ok: true, trialRun:model.trialRun, text: 'answer', metrics };
  api.handlers.set('/test', () => reply(success));
  await controller.refresh(); await run();
  for (const trialRun of [undefined,'another-window']) {
    api.handlers.set('/test', () => reply({...success,trialRun}));
    assert.equal(await run(),true); assert.equal(count(),1);
    assert.equal(controller.getSnapshot().tests.qwen.comparison.skipped,true);
  }
  api.handlers.set('/test', () => reply(success));
  for (const patch of [{ activeLaunchPreset: null }, { activeLaunchMode: 'auto' }, { loadedModel: null },
    { loadedModel: { ...model.loadedModel, processIdentity: { pid: 1233 } } },
    { loadedModel: { ...model.loadedModel, artifactPath: '/different' } }, { launchPresets: [{ ...model.launchPresets[0], stale: true }] }]) {
    const original = { ...model }; Object.assign(model, patch);
    await controller.refresh(true); await run(); assert.equal(count(), 1); Object.assign(model, original);
  }
  await controller.refresh(true);
  for (const patch of [{ elapsedMs: 0 }, { elapsedMs: '250' }, { promptTokens: null }, { completionTokens: 129 },
    { completionTokens: -1 }, { finishReason: 'error' }, { route: 'dsh-native-provider', provider: 'localinfer', model: 'other' }]) {
    api.handlers.set('/test', () => reply({ ...success, metrics: { ...metrics, ...patch } }));
    await run(); assert.equal(count(), 1);
  }
  api.handlers.set('/test', () => reply({ error: 'failed' }, 500));
  assert.equal(await run(), false); assert.equal(count(), 1);
  let finish;
  api.handlers.set('/test', () => new Promise(resolve => { finish = () => resolve(reply(success)); }));
  const cancelled = run(); controller.cancelTest('qwen'); finish();
  assert.equal(await cancelled, false); assert.equal(count(), 1);
  const restarted = run(); model.pid++; await controller.refresh(true); finish();
  await restarted; assert.equal(count(), 1);
  api.handlers.set('/test', () => reply(success));
  await run(); assert.equal(count(), 2);
});
