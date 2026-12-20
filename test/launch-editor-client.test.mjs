import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { createRecipeBook } from '../lib/recipes.js';

const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
const english = JSON.parse(await readFile(new URL('../lib/locale-en.json', import.meta.url), 'utf8'));
const plain = (value) => JSON.parse(JSON.stringify(value));
const response = (payload, status = 200) => ({ ok: status < 400, status, json: async () => plain(payload) });
const unavailable = () => response({ error: { message: 'Unexpected fixture request' } }, 404);

function studio(hooks = {}, clipboard = {}) {
  let loader;
  const fragment = Symbol('Fragment');
  const values = new Map();
  let frame;
  const React = {
    Fragment: fragment,
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useState(initial) {
      const current = frame;
      const index = current.index++;
      if (!(index in current.values)) current.values[index] = typeof initial === 'function' ? initial() : initial;
      return [current.values[index], (next) => {
        current.values[index] = typeof next === 'function' ? next(current.values[index]) : next;
      }];
    },
    useRef(initial) { return React.useState(() => ({ current: initial }))[0]; },
    useEffect() {},
    useMemo(compute) { return compute(); },
    useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot(); },
    ...hooks,
  };
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load: (module) => { loader = module; } } },
    URL, AbortController, setTimeout, clearTimeout, Intl, navigator: { clipboard },
  });
  function render(node, path = 'root') {
    if (Array.isArray(node)) return node.map((child, index) => render(child, `${path}:${index}`));
    if (!node || typeof node !== 'object') return node;
    if (node.type === fragment) return render(node.props.children, path);
    if (typeof node.type === 'function') {
      const key = `${path}:${node.type.name}:${node.props.key ?? ''}`;
      if (!values.has(key)) values.set(key, []);
      const previous = frame;
      frame = { index: 0, values: values.get(key) };
      const child = node.type(node.props);
      frame = previous;
      return render(child, key);
    }
    return { ...node, props: { ...node.props, children: render(node.props.children, path) } };
  }
  return { exports: loader.factory(() => React), render, h: React.createElement };
}

function elements(node) {
  if (Array.isArray(node)) return node.flatMap(elements);
  return node && typeof node === 'object' ? [node, ...elements(node.props.children)] : [];
}

function exactlyOne(node, predicate) {
  const matches = elements(node).filter(predicate);
  assert.equal(matches.length, 1);
  return matches[0];
}

function contents(node) {
  if (Array.isArray(node)) return node.map(contents).join('');
  if (node && typeof node === 'object') return contents(node.props.children);
  return typeof node === 'string' || typeof node === 'number' ? String(node) : '';
}

const fixtureFields = [
  { key: 'CONTEXT', label: 'Context', type: 'integer', group: 'Capacity', min: 1, max: 32768, required: true },
  { key: 'PARALLEL', label: 'Parallel', type: 'integer', group: 'Capacity', min: 1, max: 8, required: true },
  { key: 'POOL_TOKENS', label: 'KV pool', type: 'integer', group: 'Capacity', min: 1, max: 65536 },
  { key: 'RATIO', label: 'Ratio', type: 'number', group: 'Options', min: 0, max: 1 },
  { key: 'OPTIONAL', label: 'Optional', type: 'integer', group: 'Options', min: 1, max: 16 },
  { key: 'ZERO_OK', label: 'Optional sentinel', type: 'integer', group: 'Options', min: 4, max: 16, default: 0 },
  { key: 'ENABLE', label: 'Enable', type: 'boolean', group: 'Options' },
  { key: 'CACHE', label: 'Cache', type: 'select', group: 'Options', choices: ['', 'other'] },
  { key: 'LABEL', label: 'Label', type: 'string', group: 'Options', hint: 'A literal recipe value' },
  { key: 'MODEL', label: 'Model', type: 'string', group: 'Options', readonly: true },
  ...Array.from({ length: 160 }, (_, index) => ({ key: 'opt-' + index, label: 'Advanced ' + index, type: 'string', group: `Extra ${Math.floor(index / 40)}` })),
];
const defaultOptions = () => ({
  id: 'managed', editable: true, fields: fixtureFields, values: {
    CONTEXT: 8192, PARALLEL: 2, POOL_TOKENS: 12000, RATIO: 0.5, OPTIONAL: '', ZERO_OK: 0,
    ENABLE: false, CACHE: '', LABEL: 'model name', MODEL: '/fixture/model',
  }, extraArgs: ['--adjust', '-2', '--joined=3', '--flag', '--', 'literal token'], laneContexts: [], revision: 'r1',
});
const previewCommand = "fixture --name 'with spaces'\nrank-wrapper";
const previewResponse = (revision, fingerprint = 'saved-preview') => ({ id: 'managed', revision, fingerprint,
  command: previewCommand, ranks: [{ name: 'Rank 0', command: 'fixture-rank --zero' }, { name: 'Rank 1', command: 'fixture-rank --one' }], warnings: ['Preview warning'] });

function launchFixture(t, row = {}, catalog) {
  let saved = defaultOptions();
  let handler;
  const calls = [], copies = [];
  const { exports, h, render } = studio({}, { writeText: async (value) => { copies.push(value); } });
  const model = { id: 'managed', name: 'Fixture', launchEditor: true, launchEditorEditable: true, status: 'running',
    actions: ['stop', 'test'], actionBlockers: [{ action: 'start', code: 'EXTERNAL_ENDPOINT' }], ...row };
  const controller = exports.createController({ fetch: async (url, options) => {
    const path = url.slice(exports.API.length), body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ path, body, request: options });
    if (path === '/status' && catalog) return response(catalog);
    if (path === '/locale/en') return response(english);
    if (path === '/deployments') return body ? response({ ok: true }) : response({ models: [model] });
    if (path === '/launch/preferences') {
      assert.equal(body.scope, 'deployment');assert.equal(body.id,model.id);assert.equal(body.revision,model.launchPreference.revision);
      const preference={...model.launchPreference,revision:body.revision+'1'};
      if(body.action==='select')preference.last=body.choice;
      else preference.default=body.action==='clear-default'?null:body.choice;
      model.launchPreference=preference;return response({ok:true,id:body.id,scope:body.scope,preference});
    }
    if (path !== '/deployments/launch') return unavailable();
    const intercept = handler?.(body, options);
    if (intercept) return intercept;
    if (body.action === 'options') return response(saved);
    if (body.action === 'preview') return response(previewResponse(body.revision));
    if (body.action === 'save') {
      saved = { ...saved, values: body.values, extraArgs: body.extraArgs, laneContexts: body.laneContexts, revision: 'r2' };
      return response(saved);
    }
    if (body.action === 'start') return response({ id: saved.id, ok: true, status: 'starting' });
    return unavailable();
  } });
  t.after(() => controller.dispose());
  const view = (patch, methods) => render(h(exports.DeploymentsView, {
    state: { ...controller.getSnapshot(), ...patch }, controller: methods ? { ...controller, ...methods } : controller,
  }));
  const byProp = (key, value, scope = view()) => exactlyOne(scope, (node) => node.props[key] === value);
  const button = (label) => exactlyOne(view(), (node) => node.type === 'button' && contents(node) === label);
  const action = (name) => byProp('data-deployment-launch-action', name);
  const change = (input, value) => input.props.onChange({ target: { value } });
  const field = (key) => exactlyOne(byProp('data-deployment-launch-field', key), (node) => node.type === 'input' && node.props.type !== 'range' || node.type === 'select');
  const group = (name, open = true) => byProp('aria-label', name).props.onToggle({ currentTarget: { open } });
  const open = async () => {
    await controller.refreshDeployments();
    await byProp('data-deployment-launch-toggle', true).props.onClick();
  };
  const posts = (operation) => calls.filter(({ path, body }) => path === '/deployments/launch' && body.action === operation).map(({ body }) => body);
  return { controller, calls, copies, view, byProp, button, action, change, field, group, open, posts,
    intercept: (callback) => { handler = callback; }, options: (patch) => { saved = { ...saved, ...patch }; } };
}

test('multi-rank auto mode previews only when requested and sends no model settings on explicit launch',async t=>{
  const id='managed',name='Sample pool',updatedAt='2026-01-01T00:00:00.000Z';
  const f=launchFixture(t,{status:'stopped',launchPresets:[{name,updatedAt}],launchAuto:true,pair:{status:'stopped',ranks:[]},actions:['start'],actionBlockers:[],
    launchPreference:{revision:'v1',identity:'prod',default:null,last:null}});
  await f.controller.refreshDeployments();
  const dropdown=()=>f.byProp('data-preset-switch',id),start=()=>f.byProp('data-deployment-action','start');
  f.intercept(body=>{
    if(body.action==='preview-auto')return response({id,mode:'auto',values:{CONTEXT:32768,PARALLEL:4,POOL_TOKENS:32768},reasons:['weakest rank'],warnings:[]});
    if(['start-preset','start-auto'].includes(body.action))return response({id,ok:true,status:'starting'});
  });
  assert.equal(dropdown().props.value,'auto');assert.match(start().props['aria-label'],/自动托管/);
  assert.equal(f.calls.filter(c=>c.body).length,0);
  await f.byProp('data-auto-preview',id).props.onClick();assert.match(contents(f.view()),/weakest rank/);
  assert.deepEqual(f.posts('preview-auto'),[{id,action:'preview-auto'}]);assert.equal(f.posts('start-auto').length,0);
  await f.byProp('data-preset-default',id).props.onClick();
  await f.change(dropdown(),'preset:'+name);await f.controller.refreshDeployments(true);
  assert.equal(dropdown().props.value,'preset:'+name);assert.equal(f.posts('start-preset').length,0);
  await start().props.onClick();assert.deepEqual(f.posts('start-preset'),[{id,action:'start-preset',name,updatedAt}]);
  await f.change(dropdown(),'auto');assert.equal(f.posts('start-auto').length,0);await start().props.onClick();
  assert.deepEqual(f.posts('start-auto'),[{id,action:'start-auto'}]);assert.equal(f.posts('save').length,0);
});

test('deployment capacity follows the chosen preset version; failed checks stay visible after collapse', async t => {
  const id = 'managed', preset = { name: 'Batch', updatedAt: '2026-12-18T06:00:00.000Z', contextWindow: 131072, parallel: 4, poolTokens: 262144, defaultMaxTokens: 8192 };
  const f = launchFixture(t, { status: 'stopped', launchPresets: [preset], launchNamedPreview: true, contextWindow: 4096,
    actions: ['start'], actionBlockers: [], pair: { status: 'stopped', ranks: [] } });
  await f.controller.refreshDeployments();
  assert.match(contents(f.byProp('data-launch-summary', 'manual')), /4K/);
  f.change(f.byProp('data-preset-switch', id), preset.name);
  const summary = contents(f.byProp('data-launch-summary', 'preset'));
  assert.match(summary, /128K.*并发 4.*256K.*8K/);
  assert.doesNotMatch(summary, /上下文 4K/);
  const request = { id, action: 'preview-preset', name: preset.name, updatedAt: preset.updatedAt };
  f.intercept(body => {
    if (body.action === 'preview-preset') return response({ id, mode: 'preset', values: { CONTEXT: 131072, PARALLEL: 4 },
      blocked: 'Rank 1 needs more memory', reasons: ['memory check'], warnings: [] });
  });
  assert.equal(f.calls.filter(call => call.body).length, 0);
  await f.byProp('data-named-preview', id).props.onClick();
  assert.deepEqual(f.posts('preview-preset'), [request]);
  const details = () => f.byProp('data-plan-details', id);
  assert.equal(details().props['aria-expanded'], false);
  details().props.onClick();
  assert.match(contents(f.view()), /memory check/);
  details().props.onClick();
  assert.equal(details().props['aria-expanded'], false);
  assert.match(contents(f.byProp('data-launch-blocked', true)), /Rank 1 needs more memory/);
  assert.equal(elements(f.view()).some(node => node.props['data-deployment-action'] === 'start'), false);
  assert.deepEqual(f.posts('preview-preset'), [request]);
  preset.updatedAt = '2026-12-18T06:01:00.000Z';
  await f.controller.refreshDeployments(true);
  assert.doesNotMatch(contents(f.view()), /Rank 1 needs more memory/);
  assert.equal(f.posts('start-preset').length, 0);
});

test('a successful named preflight is single-use even after transport rejection; a repeat check does not submit', async t => {
  const id='managed', preset={name:'Test',updatedAt:'2026-12-18T00:00:00Z'};
  const f=launchFixture(t,{status:'stopped',launchPresets:[preset],launchNamedPreview:true,actions:['start'],actionBlockers:[],pair:{status:'stopped',ranks:[]}});
  f.intercept(body=>body.action==='preview-preset' ? response({id,mode:'preset',values:{CONTEXT:4096}}) : unavailable());
  await f.controller.refreshDeployments();await f.controller.selectCardPreset(id,true,preset);
  assert.equal(await f.controller.deploymentAction('start',id),false);
  assert.equal(f.posts('start-preset').length,0);
  assert.equal(await f.controller.previewNamed(id),true);
  assert.equal(f.posts('start-preset').length,0);
  assert.equal(await f.controller.deploymentAction('start',id),false);
  assert.equal(f.posts('start-preset').length,1);
  await f.controller.deploymentAction('start',id);
  assert.equal(f.posts('start-preset').length,1);
  await f.controller.previewNamed(id);
  assert.equal(f.posts('preview-preset').length,2);
  assert.equal(f.posts('start-preset').length,1);
});

test('launch stages distinguish measured zero percent from indeterminate progress', async t => {
  for (const percent of [0, 45, undefined]) {
    const f = launchFixture(t, { status: 'starting', launchJob: { status: 'starting', operation: 'start',
      progress: { stage: 'prepare', label: 'Checking inputs', percent, updatedAt: '2026-12-18T06:00:00.000Z' } } });
    await f.controller.refreshDeployments();
    const stage = f.byProp('data-launch-stage', 'prepare');
    const bar = exactlyOne(stage, node => node.type === 'progress');
    assert.equal(bar.props.value, percent);
    assert.equal(bar.props['aria-label'], 'Checking inputs');
  }
});

test('manual byte estimates are never labeled as automatic or named preset budgets', async t => {
  const { exports, h, render } = studio();
  const id = 'single', preset = { name: 'Selected', updatedAt: '2026-12-18T06:00:00.000Z' };
  const model = { id, engineType: 'llamacpp', name: 'Budget', port: 8080, status: 'stopped', launchScript: '',
    launchAuto: true, launchPresets: [preset], available: true, options: { 'ctx-size': 4096 } };
  const data = { models: [model], schema: [], resources: { models: [{ id, totals: { physicalBytes: 19 * 1024 ** 3 } }] } };
  const requests = [];
  const controller = exports.createController({ fetch: async (url, options) => {
    if (url.endsWith('/status')) return response(data);
    if (!url.endsWith('/launch')) return unavailable();
    requests.push(JSON.parse(options.body));
    return response({ id, mode: 'auto', values: { 'ctx-size': 32768 }, blocked: 'Insufficient memory', warnings: [], reasons: [] });
  } });
  t.after(() => controller.dispose());
  await controller.refresh();
  const view = () => render(h(exports.Studio, { controller }));
  const panel = source => exactlyOne(view(), node => node.props['data-budget-source'] === source);
  const workspace = () => exactlyOne(view(), node => node.props.className === 'ninfer-deployment');
  const preview = () => exactlyOne(workspace(), node => node.props['data-auto-preview'] === id);
  assert.equal(elements(view()).filter(node => node.props['data-budget-source']).length, 0);
  controller.openModel(id);
  assert.doesNotMatch(contents(panel('auto')), /19 GiB/);
  await preview().props.onClick();
  preview().props.onClick();
  assert.match(contents(workspace()), /自动估算.*32K.*Insufficient memory/);
  assert.match(contents(panel('auto')), /上次预检未通过/);
  await controller.selectCardPreset(id, false, preset);
  assert.doesNotMatch(contents(panel('preset')), /19 GiB/);
  assert.doesNotMatch(contents(workspace()), /32K|Insufficient memory/);
  await controller.selectCardPreset(id, false, { mode: 'manual' });
  assert.match(contents(panel('manual')), /19 GiB/);
  assert.match(contents(workspace()), /手动参数.*4K/);
  assert.deepEqual(requests, [{ action: 'preview-auto', id }]);
});

test('cluster selection is inert; only explicit card Start submits a preset and protects an unsaved draft', async t => {
  const id = 'managed', name = '测试方案 A', updatedAt = '2026-01-01T00:00:00.000Z';
  const launchPresets = [];
  const f = launchFixture(t, { launchPresets, status: 'stopped', pinned: true, pair: {status:'stopped',ranks:[]},actions:['start'], actionBlockers:[] });
  let saved;
  f.intercept(body => {
    if (body.action === 'save-preset') {
      launchPresets.push({name, updatedAt}); saved=body;
      return response({ok:true,id,presets:launchPresets});
    }
    if(body.action==='load-preset')return response({id,revision:'r1',values:saved.values,extraArgs:saved.extraArgs,laneContexts:saved.laneContexts,presets:launchPresets});
    if(body.action==='start-preset')return response({id,ok:true,status:'starting'});
    if(body.action==='delete-preset'){launchPresets.length=0;return response({id,ok:true,presets:[]});}
  });
  const control=key=>f.byProp(key,id);
  await f.controller.refreshDeployments();
  assert.equal(control('data-preset-switch').props.disabled,true);
  await control('data-preset-manage').props.onClick();
  f.change(f.field('PARALLEL'),'4');
  f.change(control('data-preset-name'),name);
  assert.equal(await control('data-preset-save').props.onClick(),true);
  assert.equal(saved.values.PARALLEL,4); assert.deepEqual(saved.extraArgs,defaultOptions().extraArgs);
  assert.equal(f.posts('save').length,0); assert.equal(control('data-preset-switch').props.disabled,false);
  const start=()=>f.byProp('data-deployment-action','start');
  const before=f.calls.length;
  assert.equal(f.change(control('data-preset-switch'),name),true);
  assert.equal(f.calls.length,before);
  assert.equal(control('data-preset-switch').props.value,name);
  assert.equal(elements(f.view()).filter(n=>n.props['data-preset-start-confirm']).length,0);
  assert.equal(start().props.disabled,false);
  assert.equal(await start().props.onClick(),false);
  assert.equal(f.posts('start-preset').length,0);
  assert.equal(await control('data-preset-start-confirm').props.onClick(),true);
  assert.deepEqual(f.posts('start-preset'),[{action:'start-preset',id,name,updatedAt}]);
  assert.equal(f.posts('start').length,0);assert.equal(f.field('PARALLEL').props.value,'4');
  await f.action('options').props.onClick();
  assert.equal(String(f.field('PARALLEL').props.value),'2');
  assert.equal(control('data-preset-switch').props.value,name);
  await f.controller.refreshDeployments(true);
  assert.equal(f.posts('start-preset').length,1);
  assert.equal(await start().props.onClick(),true);
  assert.equal(f.posts('start-preset').length,2);
  f.change(control('data-preset-manage-select'),name);
  await control('data-preset-load').props.onClick();
  assert.equal(String(f.field('PARALLEL').props.value),'4');
  assert.equal(f.posts('start-preset').length,2);
  await control('data-preset-delete').props.onClick();
  await control('data-preset-delete').props.onClick();assert.equal(f.posts('delete-preset').length,0);
  await control('data-preset-confirm').props.onClick();
  assert.deepEqual(f.posts('delete-preset'),[{action:'delete-preset',id,name,updatedAt}]);
  assert.equal(start().props.disabled,true);
  assert.equal(f.change(control('data-preset-switch'),''),true);
  assert.equal(control('data-preset-switch').props.disabled,true);
});

test('running deployments require deliberate version-bound restart and honor stop-first controllers', async t => {
  const preset={name:'wide',updatedAt:'2026-12-18T06:07:08.000Z'};
  const row={launchPresets:[preset],status:'running',pair:{status:'running',ranks:[]},actions:['stop']};
  const f=launchFixture(t,row); await f.controller.refreshDeployments();
  const choose=()=>f.change(f.byProp('data-preset-switch','managed'),preset.name);
  const start=()=>f.byProp('data-deployment-action','start');
  f.intercept(body=>body.action==='start-preset'?response({id:'managed',ok:true,status:'starting'}):undefined);
  await choose(); assert.equal(f.posts('start-preset').length,0);
  assert.equal(elements(f.view()).filter(n=>n.props['data-preset-start-confirm']).length,0);
  assert.equal(await start().props.onClick(),false);
  const stale=f.byProp('data-preset-start-confirm','managed');
  preset.updatedAt='2026-12-18T06:07:09.000Z';await f.controller.refreshDeployments(true);
  assert.equal(await stale.props.onClick(),false);assert.equal(f.posts('start-preset').length,0);
  await choose(); await start().props.onClick(); await f.byProp('data-preset-start-confirm','managed').props.onClick();
  assert.deepEqual(f.posts('start-preset'),[{id:'managed',action:'start-preset',restart:true,...preset}]);
  const other=launchFixture(t,{...row,launchRequiresStop:true});await other.controller.refreshDeployments();
  assert.equal(other.change(other.byProp('data-preset-switch','managed'),preset.name),true);
  assert.equal(other.byProp('data-deployment-action','start').props.disabled,true);
  assert.equal(other.byProp('data-deployment-action','stop').props.disabled,false);
  assert.equal(other.posts('start-preset').length,0);
});

test('clearing a cluster selection returns Start to the normal deployment action without posting a preset', async t => {
  const presets=['low latency','shared'].map(name=>({name,updatedAt:'2026-01-01T00:00:00.002Z'}));
  const f=launchFixture(t,{launchPresets:presets,status:'stopped',pair:{status:'stopped',ranks:[]},actions:['start'],actionBlockers:[]});
  await f.controller.refreshDeployments();
  for(const value of ['low latency','shared','']) f.change(f.byProp('data-preset-switch','managed'),value);
  assert.equal(f.calls.filter(c=>c.body).length,0);
  await f.byProp('data-deployment-action','start').props.onClick();
  assert.deepEqual(f.calls.filter(c=>c.body).map(c=>c.body),[{action:'start',id:'managed'}]);
});

test('paired lifecycle buttons are visible without opening the launch editor', async (t) => {
  const both = status => ({ status, ranks: [{ rank: 0, host: 'head', status }, { rank: 1, host: 'peer', status }] });
  const f = launchFixture(t, { actions: ['start'], actionBlockers: [], pair: both('stopped'), status: 'stopped' });
  await f.controller.refreshDeployments();
  assert.equal(f.byProp('data-deployment-action', 'start').props.disabled, false);
  assert.equal(f.byProp('data-deployment-action', 'stop').props.disabled, true);
  assert.match(contents(f.byProp('data-deployment-ranks', true)), /Rank 0 · head · 已停止.*Rank 1 · peer · 已停止/);
  const start = f.byProp('data-deployment-action', 'start');
  assert.equal(contents(start), '');
  assert.equal(start.props['aria-label'], '启动双机 Fixture');
  await start.props.onClick();
  assert.deepEqual(f.calls.filter(({ path, body }) => path === '/deployments' && body).map(({ body }) => body), [{ action: 'start', id: 'managed' }]);
  assert.equal(f.posts('options').length, 0);

  const running = launchFixture(t, { actions: ['stop'], actionBlockers: [], pair: both('running') });
  await running.controller.refreshDeployments();
  assert.equal(running.byProp('data-deployment-action', 'start').props.disabled, true);
  assert.equal(running.byProp('data-deployment-action', 'stop').props.disabled, false);
  const stop = running.byProp('data-deployment-action', 'stop');
  assert.equal(contents(stop), '');
  assert.equal(stop.props['aria-label'], '停止双机 Fixture');
  await stop.props.onClick();
  assert.deepEqual(running.calls.filter(({ path, body }) => path === '/deployments' && body).map(({ body }) => body), [{ action: 'stop', id: 'managed' }]);
});

test('node sets group and pin deployments independently of rank order and draw only the selected links', async t => {
  const { exports, h, render } = studio();
  const topology = {
    nodes: [{ id: 'a', hostname: 'Head' }, { id: 'b', hostname: 'Peer', aliases: ['peer-ssh'] }, { id: 'c', hostname: 'Third' }],
    switches: [{ id: 's', name: 'Rack 7' }],
    links: [0, 1].map(i => ({ id: 'dac' + i, from: 'a', to: 'b', medium: 'dac', speedGbps: 200, direct: true }))
      .concat([{ from: 'c', to: 's', medium: 'fiber' }, { from: 's', to: 'a', medium: 'fiber', modelIds: ['three'] }]),
    managementLinks: [{ from: 'a', to: 'b', medium: 'management', transport: 'SSH / IPv6' }],
  };
  const models = [{ id: 'first', nodeIds: ['a', 'b'] }, { id: 'second', pinned: true, nodeIds: ['peer-ssh', 'Head'] },
    { id: 'three', nodeIds: ['a', 'b', 'c'] }].map(row => ({ status: 'stopped', actions: [], ...row }));
  const controller = exports.createController({ fetch: async () => response({ topology, models }) });
  t.after(() => controller.dispose());
  await controller.refreshDeployments();
  const view = () => render(h(exports.DeploymentsView, { state: controller.getSnapshot(), controller }));
  const groups = elements(view()).filter(node => node.props['data-deployment-group']);
  assert.equal(groups.length, 2);
  assert.deepEqual(elements(groups[0]).filter(node => node.props['data-deployment-id']).map(node => node.props['data-deployment-id']), ['second','first']);
  const open = id => exactlyOne(view(), node => node.props['data-open-deployment'] === id).props.onClick();
  open('second');
  const pair = exactlyOne(view(), node => node.props['data-topology-for'] === 'second');
  assert.equal(elements(pair).filter(node => node.props['data-topology-device'] === 'computer').length, 2);
  assert.equal(elements(pair).filter(node => node.props['data-topology-device'] === 'switch').length, 0);
  assert.match(contents(pair), /双机直连/);
  const paths = elements(exactlyOne(pair, node => node.props.className === 'li-network-paths')).filter(node => node.type === 'path');
  assert.equal(paths.length, 3);
  assert.equal(new Set(paths.map(path => path.props.d)).size, 3);
  assert.equal(paths.filter(path => path.props.strokeDasharray).length, 1);
  exactlyOne(view(), node => node.props['data-deployment-back']).props.onClick();
  open('three');
  const fabric = exactlyOne(view(), node => node.props['data-topology-for'] === 'three');
  assert.equal(elements(fabric).filter(node => node.props['data-topology-device'] === 'switch').length, 1);
  assert.match(contents(fabric), /Rack 7/);
});

test('topology editor works with a fresh installation, stores an endpoint assignment and can leave an unavailable service', async t => {
  const { exports, h, render } = studio();
  const model = { id:'remote', name:'Remote server', engineType:'ninfer', connectMode:'endpoint', remoteModelId:'remote-service', baseUrl:'https://test.invalid', options:{} };
  const data = { configured:false, models:[], network:{ revision:'first', endpointIds:['remote'], lockedIds:['local'],
    layout:{ devices:[{id:'local', kind:'computer', name:'Portable', machineModel:'Apple M4'}], links:[], placements:[] } } };
  let posts=[], offline=false;
  const controller=exports.createController({ fetch: async (url, options) => {
    if (url.endsWith('/status')) return response({schema:[], models:[model], nodes:[], settings:{}});
    if (url.endsWith('/topology')) {
      const body=JSON.parse(options.body); posts.push(body);
      data.network={ ...data.network, layout:body.layout, revision:'second', customized:true };
      model.nodeIds=body.layout.placements[0].nodeIds;
      return response({ok:true,revision:'second'});
    }
    if (offline) return unavailable();
    return response(data);
  } });
  t.after(()=>controller.dispose());
  await controller.refresh(); await controller.refreshDeployments();
  const view=()=>render(h(exports.DeploymentsView, {state:controller.getSnapshot(),controller}));
  const field=(key,value)=>exactlyOne(view(), node=>node.props[key]===value);
  field('data-multi-section','topology').props.onClick();
  field('data-edit-topology',true).props.onClick();
  field('data-network-add','computer').props.onClick();
  field('data-network-add','link').props.onClick();
  field('aria-label','连接介质').props.onChange({target:{value:'thunderbolt'}});
  for(const i of [0,1]) {
    const endpoint=field('data-network-model','remote');
    elements(endpoint).filter(node=>node.type==='input')[i].props.onChange({target:{checked:true}});
    assert.equal(field('data-network-save',true).props.disabled,i===0);
  }
  await field('data-network-save',true).props.onClick();
  assert.equal(posts[0].revision,'first');
  assert.equal(posts[0].layout.links[0].medium,'thunderbolt');
  assert.deepEqual(posts[0].layout.placements[0].nodeIds,['local','computer-2']);
  field('data-multi-section','plans').props.onClick();
  assert.match(contents(field('data-deployment-id','remote')), /Remote server/);
  field('data-multi-section','topology').props.onClick();
  field('data-edit-topology',true).props.onClick();
  offline=true; await controller.refreshDeployments(true);
  assert.equal(field('data-network-save',true).props.disabled,true);
  assert.equal(field('aria-label','关闭拓扑编辑').props.disabled,false);
});

test('all controller ranks are visible for heterogeneous three-machine deployments', async t => {
  const ids=['arm','server','pc'], hosts=['Lab','Worker','Compute'];
  const ranks=ids.map((nodeId,rank)=>({nodeId,rank,host:hosts[rank],status:'stopped'}));
  const f=launchFixture(t,{rankCount:3,nodeIds:ids,pair:{status:'stopped',ranks},status:'stopped',actions:['start'],actionBlockers:[]});
  await f.controller.refreshDeployments();
  assert.equal(elements(f.view()).filter(node=>node.props['data-deployment-rank']!=null).length,3);
  assert.equal(f.byProp('data-deployment-action','start').props['aria-label'],'启动部署 Fixture');
  f.byProp('data-open-deployment','managed').props.onClick();
  const graph=f.byProp('data-topology-for','managed');
  assert.equal(elements(graph).filter(node=>node.props['data-topology-device']==='computer').length,3);
  assert.match(contents(graph),/Rank 2/);
});

test('catalog icon controls only delete the confirmed revision and allow restore', async t => {
  const { exports, h, render } = studio();
  const posts = [], data = { models: [{ id: 'item', name: 'Apricot', canDelete: true, catalogRevision: 'r1', actions: [], status: 'stopped' }] };
  const controller = exports.createController({ fetch: async (url, options) => {
    if (url.endsWith('/status')) return response({ models: [], schema: [], settings: {} });
    if (!options.body) return response(data);
    const body = JSON.parse(options.body); posts.push(body);
    if (body.action === 'delete') { data.removedModels = [{ ...data.models[0], catalogRevision: 'r2' }]; data.models = []; }
    return response({ ok:true, id:'item' });
  } });
  t.after(() => controller.dispose());
  await controller.refreshDeployments();
  const view = () => render(h(exports.DeploymentsView, { state: controller.getSnapshot(), controller }));
  const control = key => exactlyOne(view(), node => node.props[key]);
  assert.equal(contents(control('data-deployment-pin')), '');
  assert.equal(contents(control('data-deployment-delete')), '');
  await control('data-deployment-pin').props.onClick();
  control('data-deployment-delete').props.onClick();
  assert.equal(posts.length, 1);
  assert.match(contents(view()), /各节点的权重和运行时会保留/);
  await control('data-confirm-deployment-delete').props.onClick();
  assert.equal(elements(view()).filter(node => node.props['data-deployment-restore']).length, 0);
  exactlyOne(view(), node => node.props['data-multi-section'] === 'removed').props.onClick();
  await control('data-deployment-restore').props.onClick();
  assert.deepEqual(posts, [{ action:'pin', id:'item' }, { action:'delete', id:'item', revision:'r1' }, { action:'restore', id:'item', revision:'r2' }]);
});

test('large launch forms mount expanded groups only; filtering and closing never lose a draft', async t => {
  const f = launchFixture(t);
  await f.open();
  const mounted = () => elements(f.view()).filter(node => node.props['data-deployment-launch-field']).map(node => node.props['data-deployment-launch-field']);
  assert.deepEqual(mounted(), ['CONTEXT', 'PARALLEL', 'POOL_TOKENS']);
  f.group('Extra 3');
  assert.equal(mounted().length, 43);
  f.change(f.field('opt-159'), 'keep');
  f.group('Extra 3', false);
  assert.equal(mounted().length, 3);
  f.button('仅看修改（1）').props.onClick();
  assert.deepEqual(mounted(), ['opt-159']);
  f.button('清除筛选').props.onClick();
  assert.equal(mounted().length, 3);
  const search = () => f.byProp('aria-label', '搜索启动参数');
  f.change(search(), '--opt_159');
  assert.equal(f.field('opt-159').props.value, 'keep');
  search().props.onKeyDown({ key: 'Escape', preventDefault() {} });
  assert.equal(mounted().length, 3);
  await f.action('preview').props.onClick();
  assert.equal(f.posts('preview')[0].values['opt-159'], 'keep');
  assert.equal(f.posts('save').length + f.posts('start').length, 0);
});

test('range drags update only the field until release; cancellation and keyboard edits are independent', async t => {
  const { exports, h, render } = studio();
  const model = { id: 'single', name: 'Single', engineType: 'llamacpp', port: 8080, options: { 'ctx-size': 1024 }, status: 'stopped' };
  const schema = JSON.parse(await readFile(new URL('../lib/llama-schema.json', import.meta.url), 'utf8'));
  const controller = exports.createController({ fetch: async url => url.endsWith('/status') ? response({ models: [model], schema }) : unavailable() });
  t.after(() => controller.dispose());
  await controller.refresh();
  controller.openModel(model.id);
  const view = () => render(h(exports.Studio, { controller }));
  const range = () => exactlyOne(view(), node => node.props['aria-label'] === '调整 ' + schema.find(field => field.key === 'ctx-size').label);
  const exact = () => exactlyOne(view(), node => node.props.id === 'ninfer-option-ctx-size');
  const draft = () => controller.getSnapshot().drafts.single.value;
  const controls = () => elements(view()).filter(node => node.props.id?.startsWith('ninfer-option-') && ['input', 'select'].includes(node.type));
  assert.ok(controls().some(node => node.props.id === 'ninfer-option-ctx-size'));
  assert.ok(controls().length < 50, 'opening the full GGUF schema must not mount all option controls');
  assert.ok(!controls().some(node => node.props.id === 'ninfer-option-threads'));
  const base = draft(), pointer = { pointerId: 7, currentTarget: {} };
  const drag = range();
  drag.props.onPointerDown(pointer);
  for (const value of ['2048', '4096', '8192']) drag.props.onChange({ target: { value } });
  assert.equal(draft(), base);
  assert.equal(exact().props.value, '8192');
  assert.equal(range().props['aria-valuetext'], '8192');
  range().props.onPointerUp(pointer);
  const committed = draft();
  assert.equal(committed.options['ctx-size'], '8192');
  range().props.onLostPointerCapture(pointer);
  assert.equal(draft(), committed);
  range().props.onPointerDown(pointer);
  range().props.onChange({ target: { value: '16384' } });
  range().props.onPointerCancel(pointer);
  assert.equal(draft(), committed);
  assert.equal(exact().props.value, '8192');
  range().props.onChange({ target: { value: '8320' } });
  assert.equal(draft().options['ctx-size'], '8320');
});

test('deployment cards filter typed recipe fields and send literal argv through preview, save and apply', async (t) => {
  const f = launchFixture(t);
  await f.open();
  assert.deepEqual(f.posts('options'), [{ action: 'options', id: 'managed' }]);
  assert.equal(elements(f.view()).some((node) => node.props['data-deployment-launch-action'] === 'defaults'), false);
  assert.equal(f.action('start').props.disabled, true);
  const search = () => exactlyOne(f.view(), (node) => node.type === 'input' && node.props['aria-label'] === '搜索启动参数');
  f.change(search(), '--opt-159');
  assert.deepEqual(elements(f.view()).filter((node) => node.props['data-deployment-launch-field']).map((node) => node.props['data-deployment-launch-field']), ['opt-159']);
  f.change(search(), '');
  const groups = f.byProp('aria-label', '筛选参数分组');
  f.change(groups, 'Options');
  assert.equal(elements(f.view()).some((node) => node.props['data-deployment-launch-field'] === 'CONTEXT'), false);
  assert.equal(f.field('MODEL').props.readOnly, true);
  f.change(f.byProp('aria-label', '筛选参数分组'), '');
  f.group('Options');
  assert.equal(f.field('CONTEXT').props.step, 1);
  assert.equal(f.field('RATIO').props.step, 'any');
  assert.equal(f.field('CACHE').props.value, '0', 'the empty-string select choice remains distinct from default');

  await f.action('preview').props.onClick();
  assert.deepEqual(f.posts('preview')[0], { action: 'preview', id: 'managed', revision: 'r1', ...Object.fromEntries(
    ['values', 'extraArgs', 'laneContexts'].map((key) => [key, defaultOptions()[key]])) });
  assert.equal(f.action('start').props.disabled, false);
  assert.match(contents(f.action('start')), /重启/);
  await f.byProp('aria-label', '复制 完整启动命令').props.onClick();
  assert.deepEqual(f.copies, [previewCommand]);
  assert.equal(contents(exactlyOne(f.view(), (node) => node.type === 'pre' && node.props['aria-label'] === 'Rank 1 启动命令')), 'fixture-rank --one');

  f.change(f.field('ENABLE'), 'true');
  assert.equal(f.action('start').props.disabled, true);
  assert.equal(f.byProp('data-preview-current', false).props['data-preview-current'], false);
  f.change(f.field('RATIO'), '0.375');
  f.change(f.field('CACHE'), '1');
  f.button('自定义通道上限').props.onClick();
  assert.equal(f.byProp('data-lane-context', 0).props.value, 6000);
  f.change(f.byProp('data-lane-context', 0), '8192');
  assert.equal(f.action('preview').props.disabled, true, 'custom lanes must fit the shared pool');
  f.change(f.byProp('data-lane-context', 1), '3000');
  const row = f.byProp('data-deployment-launch-arg', 0);
  const inputs = elements(row).filter((node) => node.type === 'input');
  const literal = ' spaces; $HOME "kept" ';
  f.change(inputs[1], literal);
  await f.action('preview').props.onClick();
  const [_, preview] = f.posts('preview');
  assert.deepEqual(preview.laneContexts, [8192, 3000]);
  assert.deepEqual(preview.extraArgs, ['--adjust', literal, '--joined=3', '--flag', '--', 'literal token']);
  assert.equal(preview.values.ENABLE, true);
  assert.equal(preview.values.RATIO, 0.375);
  assert.equal(preview.values.CACHE, 'other');
  assert.equal(f.action('start').props.disabled, true, 'reviewed draft still needs saving');
  await f.action('save').props.onClick();
  assert.deepEqual(f.posts('save'), [{ ...preview, action: 'save' }]);
  assert.equal(f.action('start').props.disabled, true, 'saving invalidates the draft preview');
  await f.action('preview').props.onClick();
  assert.equal(f.posts('preview').at(-1).revision, 'r2');
  await f.action('start').props.onClick();
  assert.deepEqual(f.posts('start'), [{ action: 'start', id: 'managed', fingerprint: 'saved-preview' }]);
  assert.equal(f.action('start').props.disabled, true, 'an applied review is consumed');
});

test('recipe defaults restore typed editable values and clear extra args and lane limits only in the draft', async (t) => {
  const recipeDefaults = { contextWindow: 1048576, parallel: 2, poolTokens: 2097152, defaultMaxTokens: 131072,
    thinkingEnabled: true, defaultReasoningEffort: 'high', inputModalities: ['text', 'image'] };
  const f = launchFixture(t, { contextWindow: 262144, recipeDefaults,
    live: { status: 'running', endpointHealthy: true, checkedAt: '2026-12-16T08:30:00Z', contextWindow: 262144, defaultMaxTokens: 4096 } });
  const { values: base } = defaultOptions();
  const saved = { ...base, LABEL: 'tuned', OPTIONAL: 8, ENABLE: true, CACHE: 'other', ZERO_OK: 4 };
  const restored = { CONTEXT: 1048576, PARALLEL: 2, POOL_TOKENS: 2097152, RATIO: 0,
    ZERO_OK: 0, ENABLE: false, CACHE: '', LABEL: 'recipe label', MODEL: base.MODEL };
  const fields = fixtureFields.map((field) => ['CONTEXT', 'POOL_TOKENS'].includes(field.key) ? { ...field, max: restored[field.key] } : field);
  f.options({ fields, values: saved, laneContexts: [4096, 4096], modelDefaults: recipeDefaults,
    defaults: { ...restored, MODEL: '/ignored/default', UNKNOWN: 'ignored' } });
  await f.controller.refreshDeployments();
  assert.match(contents(f.byProp('data-deployment-recipe-defaults', true)), /上下文窗口 1M \(1,048,576 tokens\).*2M \(2,097,152 tokens\).*思考开关 开启.*默认推理档位 high.*文本 \/ 图像/);
  assert.match(contents(f.byProp('data-deployment-recipe-defaults', true)), /默认输出上限 128K \(131,072 tokens\)/);
  assert.match(contents(f.byProp('data-deployment-recipe-defaults', true)), /当前连接的上下文上限 · 256K \(262,144 tokens\)/);
  assert.match(contents(f.byProp('data-deployment-recipe-defaults', true)), /当前连接的默认输出上限 · 4K \(4,096 tokens\)/);

  await f.byProp('data-deployment-launch-toggle', true).props.onClick();
  assert.match(contents(f.byProp('data-deployment-recipe-defaults', true)), /配方默认值.*1M/);
  f.group('Options');
  assert.equal(f.field('LABEL').props.value, 'tuned');
  assert.match(contents(f.byProp('data-deployment-launch-field', 'LABEL')), /配方默认值 · recipe label/);
  await f.action('preview').props.onClick();
  assert.equal(f.action('start').props.disabled, false);
  const before = f.calls.length;
  f.change(f.byProp('aria-label', '筛选参数分组'), 'Capacity');
  assert.equal(f.action('defaults').props.disabled, false);
  f.action('defaults').props.onClick();
  assert.equal(f.calls.length, before);
  assert.deepEqual(plain(f.controller.getSnapshot().deploymentLaunchEditors.managed.config.values), saved);
  assert.equal(f.byProp('data-preview-current', false).props['data-preview-current'], false);
  assert.equal(f.action('start').props.disabled, true);
  assert.equal(f.action('defaults').props.disabled, true);
  f.change(f.byProp('aria-label', '筛选参数分组'), '');
  assert.equal(f.field('MODEL').props.value, base.MODEL);
  assert.equal(f.field('CACHE').props.value, '0', 'the empty-string choice is a literal default');
  assert.equal(f.field('OPTIONAL').props.value, '');
  assert.equal(elements(f.view()).some((node) => 'data-deployment-launch-arg' in node.props || 'data-lane-context' in node.props), false);

  await f.action('preview').props.onClick();
  assert.deepEqual(f.posts('preview').at(-1), { action: 'preview', id: 'managed', revision: 'r1', values: restored, extraArgs: [], laneContexts: [] });
  assert.equal(f.action('start').props.disabled, true);
  await f.action('options').props.onClick();
  assert.equal(f.field('LABEL').props.value, 'tuned', 'reloading still reads the saved profile');
  f.action('defaults').props.onClick();
  await f.action('save').props.onClick();
  assert.deepEqual(f.posts('save'), [{ ...f.posts('preview').at(-1), action: 'save' }]);
  assert.equal(f.action('defaults').props.disabled, true);
  assert.equal(f.action('start').props.disabled, true);
});

test('the GLM context field distinguishes recipe auto from an explicit context at the model limit', async (t) => {
  const f = launchFixture(t, { contextWindow: 131072 });
  const { values } = defaultOptions();
  const fields = fixtureFields.map((field) => field.key === 'CONTEXT'
    ? { ...field, default: 1048576, max: 1048576, allowAuto: true } : field);
  f.options({ fields, values: { ...values, CONTEXT: 1048576 }, defaults: { ...values, CONTEXT: 'auto' },
    modelDefaults: { contextMode: 'auto', contextWindow: 1048576 } });
  await f.open();
  assert.match(contents(f.byProp('data-deployment-recipe-defaults', true)), /自动（最高 1M \(1,048,576 tokens\)）/);
  assert.equal(f.field('CONTEXT').props.value, '1048576');
  assert.match(contents(f.byProp('data-deployment-launch-field', 'CONTEXT')), /配方默认值 · 自动/);
  f.action('defaults').props.onClick();
  assert.equal(f.field('CONTEXT').props.value, '');
  assert.match(f.field('CONTEXT').props.placeholder, /自动/);
  await f.action('preview').props.onClick();
  assert.equal(f.posts('preview').at(-1).values.CONTEXT, 'auto');
  f.change(f.field('CONTEXT'), '1048576');
  await f.action('preview').props.onClick();
  assert.equal(f.posts('preview').at(-1).values.CONTEXT, 1048576);
  f.change(f.field('CONTEXT'), '');
  await f.action('preview').props.onClick();
  assert.equal(f.posts('preview').at(-1).values.CONTEXT, 'auto');
});

test('draft edits abort pending previews and a revision conflict preserves unsaved controls until an explicit reload', async (t) => {
  const f = launchFixture(t);
  f.options({ defaults: defaultOptions().values });
  await f.open();
  f.group('Options');
  let finish;
  f.intercept((body) => body.action === 'preview' ? new Promise((done) => { finish = done; }) : undefined);
  const preview = f.action('preview').props.onClick();
  f.change(f.field('LABEL'), 'unsaved');
  assert.equal(f.calls.at(-1).request.signal.aborted, true);
  finish(response(previewResponse('r1')));
  assert.equal(await preview, false);
  assert.equal(f.action('start').props.disabled, true);

  f.intercept((body) => body.action === 'save' ? response({ error: { code: 'DEPLOYMENT_LAUNCH_CHANGED', message: 'Conflict' } }, 409) : undefined);
  assert.equal(await f.action('save').props.onClick(), false);
  assert.equal(f.field('LABEL').props.value, 'unsaved');
  assert.equal(f.action('preview').props.disabled, true);
  assert.equal(f.action('save').props.disabled, true);
  assert.equal(f.action('defaults').props.disabled, true);
  f.options({ revision: 'other', values: { ...defaultOptions().values, LABEL: 'current' } });
  assert.match(contents(f.action('options')), /放弃草稿/);
  await f.action('options').props.onClick();
  assert.equal(f.field('LABEL').props.value, 'current');
  assert.equal(f.action('preview').props.disabled, false);
});

test('fixed controllers display their read-only command and keep the existing deployment action', async (t) => {
  const f = launchFixture(t, { launchEditorEditable: false, status: 'stopped', actions: ['start'], actionBlockers: [],
    contextWindow: 131072, recipeDefaults: { contextMode: 'auto', contextWindow: 0, parallel: 1, thinkingEnabled: false } });
  const { fingerprint, ...fixedPreview } = previewResponse('r1');
  f.options({ editable: false, defaults: defaultOptions().values, ...fixedPreview });
  await f.open();
  assert.equal(f.field('CONTEXT').props.disabled, true);
  assert.equal(elements(f.view()).some((node) => node.props['data-deployment-launch-action'] === 'defaults'), false);
  const summary = () => contents(f.byProp('data-deployment-recipe-defaults', true));
  assert.match(summary(), /上下文窗口 自动（由引擎决定）.*思考开关 关闭.*当前配置的上下文上限 · 128K \(131,072 tokens\)/);
  assert.doesNotMatch(summary(), /\b0 tokens/);
  assert.equal(f.action('save').props.disabled, true);
  assert.equal(f.action('start').props.disabled, true);
  assert.equal(contents(f.byProp('aria-label', '完整启动命令')), previewCommand);
  await f.byProp('data-deployment-action', 'start').props.onClick();
  assert.ok(f.calls.some(({ path, body }) => path === '/deployments' && body?.action === 'start'));
  assert.deepEqual(f.posts('start'), []);
  await f.controller.setLanguage('en');
  assert.match(summary(), /Recipe defaults.*Auto \(set by the backend\).*Current profile context limit/);
});

test('lane limits use ordinary model Save and Connect, including external endpoints and SSH profiles', async (t) => {
  const { exports, h, render } = studio();
  const endpoint = { id: 'endpoint', name: 'Endpoint', engineType: 'sglang', connectMode: 'endpoint', baseUrl: 'http://fixture.invalid',
    remoteModelId: 'upstream', external: true, port: 8081, status: 'stopped' };
  const ssh = { id: 'remote', name: 'Remote', route: { mode: 'ssh-tunnel' }, port: 8082, status: 'stopped', laneContexts: [1024] };
  const generic = { id: 'generic', name: 'Generic', engineType: 'llamacpp', port: 8083, status: 'stopped' };
  const data = { models: [endpoint, ssh, generic], schema: [], activeModelId: endpoint.id };
  const calls = [];
  const controller = exports.createController({ fetch: async (url, options) => {
    const path = url.slice(exports.API.length), body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ path, body });
    if (path === '/status') return response(data);
    if (path === '/configure') {
      Object.assign(data.models.find((model) => model.id === body.id), body.patch);
      return response({ ok: true });
    }
    if (path === '/start') return response({ ok: true });
    return unavailable();
  } });
  t.after(() => controller.dispose());
  assert.equal(Object.hasOwn(exports.makeDraft(endpoint), 'laneContexts'), false);
  assert.equal(Object.hasOwn(exports.buildPatch(exports.makeDraft(generic), []), 'laneContexts'), false);
  await controller.refresh();
  controller.openModel(endpoint.id);
  const view = () => render(h(exports.Studio, { controller }));
  const control = (name, value) => exactlyOne(view(), (node) => node.props[name] === value);
  control('data-lane-count', true).props.onChange({ target: { value: '2' } });
  control('data-lane-context', 0).props.onChange({ target: { value: '4096' } });
  control('data-lane-context', 1).props.onChange({ target: { value: '8192' } });
  const connect = exactlyOne(view(), (node) => node.type === 'button' && contents(node) === '保存并连接');
  assert.equal(await connect.props.onClick(), true);
  assert.deepEqual(calls.filter(({ path }) => ['/configure', '/start'].includes(path)).map(({ path, body }) => [path, body.patch?.laneContexts]),
    [['/configure', [4096, 8192]], ['/start', undefined]]);

  assert.deepEqual(plain(exports.makeDraft(ssh).laneContexts), [1024]);
  controller.openModel(ssh.id);
  control('data-lane-count', true).props.onChange({ target: { value: '0' } });
  assert.equal(await controller.save(ssh.id), true);
  assert.deepEqual(calls.filter(({ path }) => path === '/configure').at(-1).body.patch.laneContexts, []);
  assert.deepEqual(plain(controller.getSnapshot().drafts[ssh.id].base.laneContexts), []);

  const newEndpoint = exports.makeModelImportDraft(data, 'sglang', null, 'endpoint');
  const imported = exports.modelImportInput({ ...newEndpoint, name: 'New', baseUrl: 'http://fixture.invalid', remoteModelId: 'upstream', laneContexts: ['2048'] }, data);
  assert.deepEqual(plain(imported.laneContexts), [2048]);
});


async function modelDetailFixture(t, patch = {}, hooks) {
  const { exports, h, render } = studio(hooks);
  const id = 'detail', GiB = 1024 ** 3, calls = [], routes = [];
  const model = { id, name: 'Fixture A', available: true, status: 'stopped', engineType: 'llamacpp', engineExists: true,
    launchScript: 'fixture --ctx-size 8192', options: { 'ctx-size': 8192 }, ...patch };
  const row = { id, totals: { physicalBytes: 19 * GiB, complete: true }, breakdown: {
    weightsBytes: 10 * GiB, deviceKVBytes: 4 * GiB, hostKVBytes: 2 * GiB, workspaceBytes: GiB, gdnStateBytes: GiB, cudaGraphBytes: 0, otherBytes: GiB,
  } };
  const data = { models: [model], schema: [], resources: { hardware: { unifiedMemory: true, physicalCapacityBytes: 40 * GiB },
    models: [row], planned: { physicalBytes: 88 * GiB }, active: { physicalBytes: 55 * GiB } },
    occupancy: { pools: [{ id: 'global', name: 'Global pool', usedBytes: 27 * GiB, totalBytes: 40 * GiB }] } };
  const automatic = { id, mode: 'auto', values: { 'ctx-size': 32768 }, reasons: [], warnings: [], budget: {
    requiredBytes: 12 * GiB, availableBytes: 24 * GiB, weightsBytes: 8 * GiB, cacheBytes: 3 * GiB, scratchBytes: GiB,
    pools: [{ kind: 'unified', requiredBytes: 12 * GiB, availableBytes: 24 * GiB }],
  } };
  const controller = exports.createController({ fetch: async (url, options) => {
    const body = options.body && JSON.parse(options.body);
    if (url.endsWith('/status')) return response(data);
    if (url.endsWith('/locale/en')) return response(english);
    calls.push(body);
    if (url.endsWith('/resources')) return response(data.resources);
    if (url.endsWith('/launch') && body.action === 'preview-auto') return response(automatic);
    return unavailable();
  } });
  t.after(() => controller.dispose());
  await controller.refresh();
  const params = (state = controller.getSnapshot()) => ({ state, model: state.data.models[0], entry: state.drafts[id], controller });
  const view = state => render(h(exports.ModelWorkspace, { ...params(state), section: 'parameters',
    openSection: key => routes.push(key), openEngines: key => routes.push(key), openNodes: () => routes.push('nodes') }));
  const editor = () => render(h(exports.LaunchEditor, { ...params(), inline: true }));
  const get = (key, value, tree = view()) => exactlyOne(tree, node => node.props[key] === value);
  const button = (label, tree = view()) => exactlyOne(tree, node => node.type === 'button' && contents(node) === label);
  return { controller, model, row, automatic, calls, routes, GiB, view, editor, get, button };
}

test('model detail shows the running snapshot before the preset and never mounts telemetry or a hidden script', async t => {
  const f = await modelDetailFixture(t, { status: 'running', loadedModel: { options: { 'ctx-size': 4096, parallel: 2 } } }, {
    useSyncExternalStore() { assert.fail('model detail must not subscribe to global telemetry'); },
  });
  const tree = f.view(), panel = f.get('data-budget-source', 'manual', tree);
  assert.deepEqual(tree.props.children.map(node => node.props.className), ['ninfer-deployment', 'localinfer-resources']);
  const order = elements(tree);
  const heading = exactlyOne(tree, node => node.type === 'h2' && contents(node) === 'Fixture A');
  assert.ok(order.indexOf(heading) < order.indexOf(f.get('data-preset-switch', 'detail', tree)));
  assert.match(contents(f.get('data-launch-summary', 'applied')), /4K.*并发 2/);
  assert.match(contents(tree), /手动配置与当前进程不同/);
  assert.doesNotMatch(contents(tree), /Global pool|88 GiB|55 GiB|27 GiB/);
  assert.equal(order.some(node => node.props['data-resource-ring'] === 'observed' || node.props.className === 'localinfer-launch'), false);
  assert.equal(contents(f.get('data-resource-ring', 'estimate', panel)), '48%');
  for (const [key, expected] of [['weights', 10], ['cache', 6], ['buffers', 3], ['remaining', 21]]) {
    assert.ok(contents(f.get('data-budget-item', key, panel)).endsWith(`${expected} GiB`));
  }
  assert.equal(f.get('data-task-action', 'start').props.disabled, true);
  assert.equal(f.get('data-task-action', 'stop').props['aria-label'], '停止 Fixture A');
  f.button('试运行').props.onClick(); f.button('引擎管理').props.onClick();
  assert.deepEqual(f.routes, ['test', 'runtimes']); assert.deepEqual(f.calls, []);
});

test('model detail hides stale manual bytes while re-estimating drafts and never treats unknown buffers as zero', async t => {
  const f = await modelDetailFixture(t), { GiB } = f;
  f.controller.editOption('detail', 'ctx-size', 16384);
  const draft = () => contents(f.get('data-budget-source', 'draft'));
  assert.match(draft(), /草稿待估算/); assert.doesNotMatch(draft(), /19 GiB/);
  f.row.breakdown.workspaceBytes = null;
  f.row.totals = { physicalBytes: 18 * GiB, complete: false };
  assert.equal(await f.controller.estimate('detail'), true);
  assert.match(draft(), /≥ 18 GiB/);
  assert.ok(contents(f.get('data-budget-item', 'buffers')).endsWith('—'));
  assert.ok(contents(f.get('data-budget-item', 'remaining')).endsWith('—'));
  assert.equal(elements(f.view()).some(node => node.props['data-resource-ring']), false);
  f.controller.editOption('detail', 'ctx-size', 65536);
  assert.doesNotMatch(draft(), /18 GiB|19 GiB/);
  f.controller.editLaunchScript('detail', 'pending edit');
  assert.match(contents(f.get('data-budget-source', 'script')), /启动脚本待解析/);
  assert.equal(f.calls.length, 1);
});

test('model detail uses only the current auto preview and never sums independent memory constraints', async t => {
  const f = await modelDetailFixture(t, { launchAuto: true, launchPreference: { identity: 'first' } });
  const { GiB } = f, budget = () => contents(f.get('data-budget-source', 'auto'));
  assert.doesNotMatch(budget(), /GiB/); assert.deepEqual(f.calls, []);
  await f.get('data-budget-estimate', 'auto').props.onClick();
  assert.deepEqual(f.calls, [{ id: 'detail', action: 'preview-auto' }]);
  assert.equal(contents(f.get('data-resource-ring', 'estimate')), '50%');
  assert.match(budget(), /12 GiB.*24 GiB.*8 GiB.*3 GiB.*1 GiB.*12 GiB/);
  assert.doesNotMatch(budget(), /19 GiB|40 GiB/);
  Object.assign(f.automatic.budget, { requiredBytes: null, availableBytes: null, pools: [
    { kind: 'device', requiredBytes: 11 * GiB, availableBytes: 16 * GiB },
    { kind: 'host', requiredBytes: GiB, availableBytes: 32 * GiB },
  ] });
  await f.get('data-budget-estimate', 'auto').props.onClick();
  assert.match(contents(f.get('data-budget-pool', 'device')), /11 GiB.*16 GiB/);
  assert.match(contents(f.get('data-budget-pool', 'host')), /1 GiB.*32 GiB/);
  assert.match(contents(f.get('data-budget-item', 'remaining')), /5 GiB.*31 GiB/);
  assert.doesNotMatch(budget(), /48 GiB|36 GiB|19 GiB/);
  f.model.launchPreference.identity = 'second';
  await f.controller.refresh(true);
  assert.doesNotMatch(budget(), /GiB/);
  f.automatic.blocked = 'Not enough memory';
  await f.get('data-budget-estimate', 'auto').props.onClick();
  assert.match(budget(), /上次预检未通过/); assert.doesNotMatch(budget(), /GiB/);
  assert.ok(f.calls.every(body => body.action === 'preview-auto'));
});

test('named detail opens the expanded manual editor without restoring or starting, and tab cleanup preserves its draft', async t => {
  const preset = { name: 'Shared', updatedAt: '2026-12-18T02:00:00Z' }, effects = [];
  const f = await modelDetailFixture(t, { launchPresets: [preset], launchAuto: true }, { useEffect(effect) { effects.push(effect); } });
  await f.controller.selectCardPreset('detail', false, preset);
  const panel = f.get('data-budget-source', 'preset');
  assert.match(contents(panel), /Shared.*未提供预设用量估算/); assert.doesNotMatch(contents(panel), /GiB/);
  f.button('打开启动脚本', panel).props.onClick(); assert.deepEqual(f.routes, ['script']);
  effects.length = 0;
  const editor = f.editor();
  assert.equal(editor.type, 'section'); assert.equal(editor.props.onToggle, undefined);
  const close = effects[0]();
  assert.equal(f.controller.getSnapshot().launchEditors.detail.open, true);
  assert.equal(f.get('id', 'localinfer-preset-select', editor).props.value, preset.name);
  const input = f.get('id', 'localinfer-launch-argv', editor);
  assert.equal(input.props.value, f.model.launchScript);
  input.props.onChange({ target: { value: 'unfinished command' } }); close();
  const saved = f.controller.getSnapshot().launchEditors.detail;
  assert.equal(saved.open, false); assert.equal(saved.input, 'unfinished command');
  assert.deepEqual(f.calls, []);
});

test('model detail keeps external services and credential changes out of manual memory estimates', async t => {
  const f = await modelDetailFixture(t, { connectMode: 'endpoint', baseUrl: 'https://first.invalid/v1', hasApiKey: true, external: true });
  f.controller.edit('detail', { baseUrl: 'https://second.invalid/v1' });
  const start = () => f.get('data-task-action', 'start');
  assert.equal(start().props.disabled, true);
  assert.equal(start().props['aria-describedby'], 'ninfer-task-target-note');
  f.controller.editEndpointCredential('detail', { apiKey: 'private-fixture-key' });
  assert.equal(start().props.disabled, false);
  assert.doesNotMatch(contents(f.view()), /private-fixture-key|19 GiB|40 GiB/);
  await f.controller.setLanguage('en');
  assert.match(contents(f.get('data-budget-source', 'draft')), /Model resource budget.*externally.*Runtime buffers.*Budget remaining/);
  assert.deepEqual(f.calls, []);
});

test('model detail offers explicit activation for local files only and does not assign local capacity to SSH', async t => {
  const f = await modelDetailFixture(t, { enabled: false });
  assert.equal(f.get('data-task-action', 'start').props.disabled, false);
  assert.equal(contents(f.get('data-task-action','start')),'启用并启动');
  assert.doesNotMatch(contents(f.view()), /已停用|请先勾选「纳入计划」/);
  Object.assign(f.model,{remoteManaged:true});await f.controller.refresh(true);
  assert.equal(f.get('data-task-action','start').props.disabled,true);
  Object.assign(f.model, { remoteManaged: true, enabled: true, available: false });
  await f.controller.refresh(true);
  assert.doesNotMatch(contents(f.get('data-budget-source', 'manual')), /GiB/);
  f.button('管理节点').props.onClick();
  assert.deepEqual(f.routes, ['nodes']); assert.deepEqual(f.calls, []);
});


test('multi-node detail binds a read-only preflight and structured rank budgets to the exact preset version', async t => {
  const id = 'managed', updatedAt = '2026-01-01T01:23:45.678Z';
  const preset = { name: 'Sample A', updatedAt, contextWindow: 1048576, poolTokens: 2621440, parallel: 2, defaultMaxTokens: 65536 };
  const f = launchFixture(t, { status: 'stopped', pair: { status: 'stopped', ranks: [] }, actions: ['start'], actionBlockers: [],
    launchPresets: [preset], launchNamedPreview: true, recipeDefaults: { contextWindow: 8192, parallel: 4, inputModalities: ['image'] } });
  let blocked = true;
  const observedAt = new Date().toISOString();
  const memory = { source: 'mia', kind: 'unified', ranks: [0, 1].map(rank => ({ rank, observedAt, weightsGiB: 99.5,
    availableGiB: rank ? 120 : 111, requiredGiB: 113, shortfallGiB: rank ? 0 : 2, visionGiB: 0, ignored: 'never-render-fixture' })) };
  f.intercept(body => body.action === 'preview-preset' && response({ id, mode: 'preset',
    values: { CONTEXT: 1048576, POOL_TOKENS: 2621440, PARALLEL: 2, MAX_TOKENS: 65536, VISION: false },
    ...(blocked ? { blocked: 'Fixture guard: no numbers in diagnostic', memory } : {}), warnings: [], reasons: [] }));
  await f.controller.refreshDeployments();
  await f.change(f.byProp('data-preset-switch', id), preset.name);
  f.byProp('data-open-deployment', id).props.onClick();
  const budget = () => f.byProp('data-rank-budget', id);
  assert.match(contents(budget()), /Sample A.*2026-01-01T01:23:45\.678Z.*1M.*2\.5M.*并发请求2.*64K.*视觉未报告/);
  assert.doesNotMatch(contents(budget()), /上下文窗口8K|并发请求4/);
  assert.equal(f.posts('preview-preset').length, 0);
  await f.byProp('data-named-preview', id).props.onClick();
  assert.match(contents(f.byProp('data-budget-rank', 0)), /Rank 0.*缺口 2.00 GiB.*可用 111.00 GiB.*至少需要 113.00 GiB/);
  assert.match(contents(f.byProp('data-budget-rank', 1)), /Rank 1.*余量 7.00 GiB/);
  assert.equal(exactlyOne(f.byProp('data-budget-rank', 0), n => n.type === 'time').props.dateTime, observedAt);
  assert.match(contents(budget()), /视觉关闭/);
  assert.doesNotMatch(contents(f.view()), /never-render-fixture|重新检查并启动|重新检查并重启/);
  assert.equal(elements(f.view()).some(n => n.props['data-deployment-action'] === 'start' || n.props['data-resource-ring']), false);
  const wrongVersion = { ...f.controller.getSnapshot().namedPlans['deployment:managed'], updatedAt: 'old-version' };
  assert.equal(elements(f.view({ namedPlans: { 'deployment:managed': wrongVersion } })).some(n => n.props['data-budget-rank'] != null), false);
  assert.equal(f.byProp('data-deployment-recheck', id).props.disabled, false);
  blocked = false;
  await f.byProp('data-deployment-recheck', id).props.onClick();
  assert.deepEqual(f.posts('preview-preset'), [1, 2].map(() => ({ id, action: 'preview-preset', name: preset.name, updatedAt })));
  assert.deepEqual(f.posts('start-preset'), []);
  assert.deepEqual(f.posts('save'), []);
  assert.equal(f.byProp('data-deployment-action', 'start').props.disabled, false);
  assert.equal(elements(budget()).some(n => n.props['data-budget-rank'] != null), false, 'a new report must not inherit an earlier budget');
  await f.controller.setLanguage('en');
  assert.match(contents(budget()), /Launch capacity and per-rank budget.*Preflight passed.*VisionOff/);
});

test('multi-node navigation and task evidence do not confuse profile ids, current choices or other job versions', async t => {
  const { exports, render, h } = studio();
  const model = { id: 'cluster-A', name: 'Ranks A', profileId: 'single', actions: [], status: 'stopped',
    launchJob: { id: 'cluster-A', status: 'error', operation: 'start', startedAt: '2026-12-17T15:00:00Z', capacity: { CONTEXT: 32768, PARALLEL: 4 } } };
  const controller = exports.createController({ fetch: async () => response({ models: [model] }) });
  t.after(() => controller.dispose());
  await controller.refreshDeployments();
  const calls = [], openSection = (...args) => calls.push(args);
  const jobs = ['current', 'wrong', 'foreign', 'old'].map(jobId => ({ jobId, scope: jobId === 'foreign' ? 'model' : 'deployment',
    id: model.id, operation: 'start-preset', status: jobId === 'current' ? 'running' : 'failed', label: 'fixture stage' }));
  const choice = { id: model.id, scope: 'deployment', mode: 'preset', name: '4-lane', updatedAt: '2026-12-18T16:01:02.777Z' };
  const state = { ...controller.getSnapshot(), jobs, jobLaunchChoices: { current: choice, old: { ...choice, name: 'Sample A', updatedAt: 'old-version' },
    wrong: { ...choice, id: 'different', name: 'not-this-request' }, foreign: { ...choice, scope: 'model', name: 'other-scope' } } };
  const view = focusId => render(h(exports.DeploymentsView, { controller, state, section: 'plans', focusId, openSection }));
  exactlyOne(view(), n => n.props['data-open-deployment'] === model.id).props.onClick();
  assert.deepEqual(calls, [['plans', model.id]]);
  const detail = () => view(model.id);
  assert.match(contents(exactlyOne(detail(), n => n.props['data-deployment-job'] === 'current')), /4-lane.*current.*16:01:02.777Z/);
  assert.match(contents(exactlyOne(detail(), n => n.props['data-multi-capacity'] === 'submitted')), /32K.*并发请求4/);
  exactlyOne(detail(), n => n.props['data-multi-detail'] === 'records').props.onClick();
  assert.match(contents(exactlyOne(detail(), n => n.props['data-deployment-job'] === 'old')), /Sample A.*old-version/);
  assert.doesNotMatch(contents(detail()), /not-this-request|other-scope/);
  exactlyOne(detail(), n => n.props['data-deployment-back']).props.onClick();
  assert.deepEqual(calls.at(-1), ['plans']);
  assert.equal(elements(view('single')).some(n => n.props['data-deployment-id']), false, 'an absent deployment cannot fall through to a model');
});

test('multi-node cluster isolates stale and pending controls; reusable node id cannot authorize an old RPC click', async t => {
  const { exports, render, h } = studio();
  const node = { id: 'worker', name: 'Peer', enabled: true, kind: 'ssh', host: 'peer-a', rpcEndpoint: 'peer-a:50052',
    rpcWorker: { status: 'stopped' }, capabilities: { rpcManagedLifecycle: true }, health: { status: 'healthy', latencyMs: 4000, checkedAt: new Date().toISOString() } };
  const calls = [], data = { nodes: [node], cluster: { rpc: {} }, models: [], schema: [] };
  const controller = exports.createController({ fetch: async (url, opts) => {
    if (opts.body) calls.push(JSON.parse(opts.body));
    return response(url.endsWith('/status') ? data : { models: [] });
  } });
  t.after(() => controller.dispose());
  await controller.refresh(); await controller.refreshDeployments();
  const view = patch => render(h(exports.DeploymentsView, { controller, section: 'nodes', focusId: 'worker', state: { ...controller.getSnapshot(), ...patch } }));
  const start = patch => exactlyOne(view(patch), n => n.type === 'button' && contents(n) === '启动 RPC');
  assert.match(contents(view()), /RPC Worker.*节点响应较慢/);
  assert.equal(exactlyOne(view(), n => n.props['data-multi-node'] === 'worker').props['aria-current'], true);
  assert.equal(start({ error: 'validation', actionError: 'validation' }).props.disabled, false, 'an ordinary rejected action does not stale the catalog');
  assert.equal(start({ deploymentsError: 'refresh failed' }).props.disabled, true);
  assert.equal(start({ deployments: { models: [], stale: true } }).props.disabled, true);
  const pending = { jobs: [{ scope: 'node', id: node.id, operation: 'probe', status: 'running', jobId: 'probe' }] };
  assert.equal(start(pending).props.disabled, true);
  assert.match(contents(view(pending)), /正在探测节点/);
  const staleClick = start().props.onClick;
  node.host = 'peer-b'; await controller.refresh(true);
  await staleClick(); assert.deepEqual(calls, []);
  await start().props.onClick();
  assert.deepEqual(calls, [{ action: 'rpc-start', id: 'worker' }]);
  node.health.checkedAt='2000-01-01T00:00:00Z';await controller.refresh(true);
  assert.equal(start().props.disabled,true);
  exactlyOne(view(),n=>n.type==='button'&&contents(n)==='编辑本地登记').props.onClick();
  assert.match(contents(view()),/移除节点/);
  assert.equal(calls.length,1,'editing a stale registration never probes the old host');
});

test('multi-node legacy controller keeps explicit actions while hiding credential fields, commands and copy affordances', async t => {
  const f = launchFixture(t, { launchEditorEditable: false, status: 'stopped', actions: ['start'], actionBlockers: [] });
  const marker = 'private-fixture-value';
  f.options({ editable: false, fields: [fixtureFields[0], { key: 'API_KEY', label: 'Private', type: 'string', group: 'Capacity', readonly: true }],
    values: { CONTEXT: 32768, API_KEY: marker }, extraArgs: [], command: `fixture --api-key ${marker}`,
    ranks: [{ name: 'Rank 0', command: `fixture --set HF_TOKEN=${marker}` }], warnings: [`Do not echo Bearer ${marker}`] });
  await f.open();
  assert.doesNotMatch(contents(f.view()), /private-fixture-value/);
  assert.equal(elements(f.view()).some(n => n.props.value === marker || n.props['aria-label']?.startsWith('复制 ')), false);
  assert.equal(f.field('CONTEXT').props.value, '32768');
  assert.equal(f.byProp('data-deployment-action', 'start').props.disabled, false);
  assert.deepEqual(f.posts('start'), []);
});

test('numeric scales recognize sampling, context and output aliases without requiring a fractional draft', () => {
  const { exports: { numericSpec } } = studio();
  for (const [key, max, preset] of [['temp', 2, 0.6], ['temperature', 2, 0.3], ['post-thinking-temperature', 2, 0.8],
    ['top-p', 1, 0.95], ['TOP_P', 1, 0.9], ['min-p', 1, 0.05], ['minP', 1, 0.1], ['mem-fraction-static', 1, 0.8]]) {
    for (const raw of [null, '', 0, '1']) {
      const spec = numericSpec({ key, type: 'number' }, raw);
      assert.equal(spec.max, max, key);
      assert.equal(spec.step, 0.01, key);
      assert.ok(spec.presets.includes(preset), key);
    }
  }
  for (const key of ['CONTEXT', 'contextWindow', 'context-length', 'max-model-len', 'max_model_len', 'POOL_TOKENS']) {
    const spec = numericSpec({ key, min: 1, max: 65536 }, '32768');
    assert.ok(spec.presets.includes(8192) && spec.presets.includes(32768), key);
    assert.ok(spec.presets.every(n => n >= 1 && n <= 65536));
  }
  for (const key of ['batch-size', 'ubatch-size', 'prefill-chunk', 'MAX_TOKENS', 'default-max-tokens', 'n-predict']) {
    assert.ok(numericSpec({ key }, '').presets.includes(512), key);
  }
  const spec = numericSpec({ key: 'n-predict' }, '-1');
  assert.equal(spec.value, -1);
  assert.ok(spec.presets.includes(-1));
  assert.equal(numericSpec({ key: 'temperature' }, '2.4321').value, 2.4321);
  assert.equal(numericSpec({ key: 'temperature', default: 0.6 }, null).value, 0.6);
  assert.deepEqual(plain(numericSpec({ key: 'top-p', min: 0.5, max: 0.9, step: 0.1 }, '0.8').presets), [0.5, 0.8, 0.9]);
});

test('deployment sliders commit once, preserve precise input, and keep automatic and explicit limits distinct', async t => {
  const f = launchFixture(t);
  const fields = fixtureFields.map(field => field.key === 'CONTEXT' ? { ...field, min: 128, step: 128, allowAuto: true } : field);
  const values = { ...defaultOptions().values, CONTEXT: 'auto' };
  f.options({ fields, values, defaults: values });
  await f.open();
  const group = key => f.byProp('data-deployment-launch-field', key);
  const slider = key => exactlyOne(group(key), node => node.props.type === 'range');
  const choose = (key, caption) => exactlyOne(group(key), node => node.type === 'button' && contents(node) === caption);
  const draft = () => f.controller.getSnapshot().deploymentLaunchEditors.managed.draft;
  const range = slider('CONTEXT'), pointer = { pointerId: 5, currentTarget: {} }, start = draft();
  for (const input of [range, f.field('CONTEXT')]) {
    assert.equal(input.props.min, 128);
    assert.equal(input.props.max, 32768);
    assert.equal(input.props.step, 128);
  }
  assert.equal(f.field('CONTEXT').props.required, false);
  assert.equal(choose('CONTEXT', '自动').props['aria-pressed'], true);
  range.props.onPointerDown(pointer);
  f.change(range, '4096'); f.change(range, '8192');
  assert.equal(draft(), start);
  assert.equal(f.field('CONTEXT').props.value, '8192');
  assert.equal(choose('CONTEXT', '8K').props['aria-pressed'], true);
  slider('CONTEXT').props.onPointerUp(pointer);
  const committed = draft();
  assert.equal(committed.values.CONTEXT, '8192');
  slider('CONTEXT').props.onLostPointerCapture(pointer);
  assert.equal(draft(), committed);
  choose('CONTEXT', '自动').props.onClick();
  assert.equal(draft().values.CONTEXT, 'auto');
  assert.equal(f.field('CONTEXT').props.value, '');
  choose('CONTEXT', '32K').props.onClick();
  f.change(f.byProp('aria-label', '搜索启动参数'), 'RATIO');
  assert.equal(slider('RATIO').props.step, 0.01);
  assert.equal(f.field('RATIO').props.step, 'any');
  f.change(f.field('RATIO'), '0.037500');
  assert.equal(f.field('RATIO').props.value, '0.037500');
  assert.equal(f.posts('preview').length, 0);
  await f.action('preview').props.onClick();
  assert.equal(f.posts('preview')[0].values.RATIO, 0.0375);
  assert.equal(f.posts('preview')[0].values.CONTEXT, 32768);
  assert.equal(f.posts('save').length + f.posts('start').length, 0);
});

test('deployment presets respect step, zero sentinels, read-only fields and optional reset', async t => {
  const f = launchFixture(t);
  const fields = fixtureFields.map(field => {
    if (field.key === 'ZERO_OK') return { ...field, default: 8, zeroOk: true, step: 4 };
    if (field.key === 'RATIO') return { ...field, readOnly: true };
    return field;
  });
  f.options({ fields });
  await f.open();
  const show = key => {
    f.change(f.byProp('aria-label', '搜索启动参数'), key);
    return f.byProp('data-deployment-launch-field', key);
  };
  const shortcuts = group => elements(group).filter(n => n.type === 'button' && n.props['aria-pressed'] != null);
  const ratio = show('RATIO');
  assert.equal(f.field('RATIO').props.readOnly, true);
  assert.equal(exactlyOne(ratio, n => n.props.type === 'range').props.disabled, true);
  assert.ok(shortcuts(ratio).every(node => node.props.disabled));
  const zero = show('ZERO_OK');
  assert.match(contents(zero), /默认：8/);
  assert.ok(shortcuts(zero).every(node => Number(contents(node)) % 4 === 0));
  const choose = n => exactlyOne(show('ZERO_OK'), node => node.type === 'button' && contents(node) === String(n)).props.onClick();
  choose(8);
  assert.equal(f.field('ZERO_OK').props.value, '8');
  assert.equal(f.field('ZERO_OK').props.min, 4);
  choose(0);
  assert.equal(f.field('ZERO_OK').props.value, '0');
  assert.equal(f.field('ZERO_OK').props.min, 0);
  show('OPTIONAL');
  f.change(f.field('OPTIONAL'), '3');
  f.change(f.field('OPTIONAL'), '');
  await f.action('preview').props.onClick();
  const { values } = f.posts('preview')[0];
  assert.equal(values.ZERO_OK, 0);
  assert.equal(values.RATIO, 0.5);
  assert.equal(Object.hasOwn(values, 'OPTIONAL'), false);
});

test('managed cards disclose only reported rank bindings and separate serving, raw and live evidence', async t => {
  const f = launchFixture(t, { backendId: 'tensorfold', repo: 'org/current', revision: 'commit-457', format: 'EXL3', quantization: '3 bpw',
    downloadRoot: '/fixture/raw', remoteRoot: '/fixture/worker', servingArtifacts: { root: '/fixture/local', complete: true, remoteVerification: 'required-at-start' },
    rawSourceArtifacts: { localPresent: false, complete: false }, nodeIds: ['alpha','beta','gamma'], rankCount: 3,
    pair: { status: 'running', ranks: [{ rank: 2, host: 'second', status: 'running' }, { rank: 0, host: 'first', nodeId: 'alpha', status: 'running' }] },
    benchmark: { physicalRanks: ['never-infer-this'] }, recipeDefaults: { poolTokens: 32768 }, poolTokens: 99999,
    live: { status: 'running', checkedAt: '2026-12-18T00:00:00Z', endpointHealthy: true, poolTokens: 8192 } });
  await f.controller.refreshDeployments();
  const weights = () => f.byProp('data-deployment-weights','managed');
  assert.equal(weights().type, 'details');
  assert.match(contents(f.byProp('data-deployment-launch-toggle',true)), /启动配置/);
  assert.match(contents(weights()), /权重与节点.*org\/current.*EXL3.*3 bpw.*commit-457.*\/fixture\/local.*\/fixture\/raw.*不可访问.*\/fixture\/worker.*启动时复核/s);
  assert.match(contents(weights()), /alpha · beta · gamma.*Rank 0 · alpha · first · 运行中.*Rank 2 · second · 运行中.*映射未完整报告/s);
  assert.match(contents(weights()), /配方默认 · KV 共享池32K.*当前连接 · KV 共享池8K.*不能换权重/s);
  assert.doesNotMatch(contents(weights()), /never-infer-this|Rank 1|99,999/);
  const stale = f.byProp('data-deployment-weights','managed', f.view({ deploymentsError: 'offline' }));
  assert.doesNotMatch(contents(stale), /当前连接 · KV 共享池|运行中/);
  await f.controller.setLanguage('en');
  assert.match(contents(weights()), /Weights and nodes.*Worker weights directory.*Controller-reported ranks/s);
  assert.equal(f.calls.some(call => call.body), false);
});

test('an active tuning fork blocks both manual and previously preflighted preset starts without blocking cancellation',async t=>{
  const id='managed',preset={name:'Existing',updatedAt:'2026-12-18T00:00:00Z'};
  const f=launchFixture(t,{backendId:'tensorfold',status:'stopped',launchPresets:[preset],launchNamedPreview:true,
    actions:['start'],actionBlockers:[],pair:{status:'stopped',ranks:[]}});
  f.intercept(body=>body.action==='preview-preset'?response({id,mode:'preset',values:{CONTEXT:4096}}):undefined);
  await f.open();await f.controller.selectCardPreset(id,true,preset);assert.equal(await f.controller.previewNamed(id),true);
  const previous=f.byProp('data-deployment-action','start');assert.equal(previous.props.disabled,false);
  await f.byProp('data-variant-open',id).props.onClick();f.change(f.field('CONTEXT'),'4096');
  assert.equal(f.byProp('data-deployment-action','start').props.disabled,true);
  assert.equal(await previous.props.onClick(),false);assert.equal(f.posts('start-preset').length,0);
  await f.controller.selectCardPreset(id,true,{mode:'manual'});
  assert.equal(await f.controller.deploymentAction('start',id),false);assert.equal(f.posts('start').length,0);
  assert.equal(await f.byProp('data-variant-cancel',id).props.onClick(),true);
  assert.equal(f.controller.getSnapshot().deploymentLaunchEditors[id].variant,null);
});

test('managed variant handoff forks the manual draft, requires a unique name and saves exactly one new preset', async t => {
  const id = 'managed', presets = [{ name: 'Existing', updatedAt: '2026-12-18T06:00:00Z' }];
  const f = launchFixture(t,{backendId:'tensorfold',launchPresets:presets});
  const ctrl = action => f.byProp('data-variant-' + action,id);
  f.intercept(body => {
    if (body.action === 'load-preset') return response({ ...defaultOptions(), presets, values: { ...defaultOptions().values, CONTEXT: 6144 } });
    if (body.action === 'save-preset') {
      presets.push({name:body.name,updatedAt:'2026-12-18T06:01:00Z'});
      return response({ok:true,id,presets});
    }
  });
  await f.open();
  f.change(f.field('CONTEXT'), '4096');
  assert.equal(await ctrl('open').props.onClick(),true);
  f.change(f.field('PARALLEL'),'4');
  assert.equal(f.controller.getSnapshot().deploymentLaunchEditors[id].draft.values.PARALLEL,2);
  assert.equal(await f.controller.saveDeploymentLaunch(id), false);
  assert.equal(await f.controller.startDeploymentLaunch(id), false);
  f.change(ctrl('name'),' Existing ');
  assert.equal(ctrl('save').props.disabled,true);
  assert.equal(await ctrl('save').props.onClick(),false);
  f.change(ctrl('source'),'Existing');
  assert.equal(await ctrl('load').props.onClick(),false);
  assert.deepEqual(f.posts('load-preset'),[]);
  assert.equal(await ctrl('confirm-load').props.onClick(),true);
  assert.deepEqual(f.posts('load-preset'),[{id,action:'load-preset',...presets[0]}]);
  assert.equal(String(f.field('CONTEXT').props.value),'6144');
  f.change(ctrl('name'),'Batch copy');
  f.change(f.field('PARALLEL'),'3');
  const save = ctrl('save').props.onClick;
  const pending = save();
  assert.equal(await save(),false);
  assert.equal(await pending,true);
  assert.equal(await save(),false);
  assert.deepEqual(f.posts('save-preset'),[{ action:'save-preset',id,name:'Batch copy',revision:'r1',
    values:{...defaultOptions().values,CONTEXT:6144,PARALLEL:3},extraArgs:defaultOptions().extraArgs,laneContexts:[] }]);
  assert.equal(String(f.field('CONTEXT').props.value),'4096');
  assert.equal(String(f.field('PARALLEL').props.value),'2');
  assert.match(contents(f.view()), /已另存「Batch copy」/);
  assert.deepEqual(f.calls.filter(call=>call.body).map(call=>call.body.action),['options','load-preset','save-preset']);
});

test('bundled Mia tuning is version-locked, targets only a copy and cannot overwrite a changed draft', async t => {
  const id='managed', recipes = createRecipeBook().snapshot(), [row] = recipes.deployments;
  row.targets = [id];
  const catalog = { models:[], schema:[], settings:{}, recipes };
  const f = launchFixture(t,{backendId:'tensorfold', repo:row.repo, revision:row.revision, rankCount:2,
    nodeIds:['a','b'],status:'stopped',pair:{status:'stopped',ranks:[]}},catalog);
  const options = defaultOptions();
  const fields = [...options.fields, ...['TF_REF','RECIPE_REVISION','MAX_TOKENS','VISION','SESSIONS'].map(key=>({key,label:key,group:'Options',
    ...(['TF_REF','RECIPE_REVISION'].includes(key)?{readonly:true,type:'string'}:key==='MAX_TOKENS'?{type:'integer',min:1,max:65536}:{type:'boolean'})}))];
  const values = {...options.values, TF_REF:row.engineCommit,RECIPE_REVISION:row.recipeCommit,MAX_TOKENS:256,VISION:true,SESSIONS:true};
  f.options({fields,values,laneContexts:[1024,2048]});
  assert.equal(await f.controller.refresh(),true);
  await f.open();
  const ctrl = key=>f.byProp('data-'+key,id), editor = ()=>f.controller.getSnapshot().deploymentLaunchEditors[id];
  assert.equal(elements(f.view()).some(node=>node.props['data-recipe-tune']),false);
  assert.equal(await ctrl('variant-open').props.onClick(),true);
  const original = editor().draft;
  const old = ctrl('recipe-tune').props.onClick;
  f.change(f.field('PARALLEL'),'3');
  assert.equal(old(),false);
  const oldBook = ctrl('recipe-tune').props.onClick;
  delete catalog.recipes;
  await f.controller.refresh(true);
  assert.equal(oldBook(),false);
  assert.equal(elements(f.view()).some(node=>node.props['data-recipe-tune']),false);
  for (const mismatch of [{engineCommit:'b'.repeat(40)}, {recipeCommit:'c'.repeat(40)}, {revision:'other'}, {targets:[]}]) {
    catalog.recipes = {...recipes, deployments:[{...row,...mismatch}]};
    await f.controller.refresh(true);
    assert.equal(elements(f.view()).some(node=>node.props['data-recipe-tune']),false);
    if (!mismatch.targets) assert.match(contents(f.view()),/无法核对内置配方/);
  }
  catalog.recipes = {...recipes, deployments:[{...row, values:{...row.values,PARALLEL:99}}]};
  await f.controller.refresh(true);
  assert.match(contents(f.view()),/当前参数或字段范围不兼容/);
  assert.equal(elements(f.view()).some(node=>node.props['data-recipe-tune']),false);
  catalog.recipes = recipes;
  await f.controller.refresh(true);
  assert.equal(ctrl('recipe-tune').props.onClick(),true);
  assert.deepEqual(plain(editor().variant.draft.values),{...values,...row.values});
  assert.deepEqual(plain(editor().variant.draft.laneContexts),[]);
  assert.equal(editor().draft,original);
  assert.deepEqual(plain(editor().draft.values),values);
  assert.deepEqual(plain(editor().variant.draft.args),plain(original.args));
  assert.deepEqual(f.calls.filter(call=>call.body).map(call=>call.body.action),['options']);
  assert.equal(await ctrl('variant-cancel').props.onClick(),true);
  assert.deepEqual(plain(editor().draft.laneContexts),[1024,2048]);
});

test('portable tuning accepts only a revision-bound typed patch and retains protected values and literal argv', async t => {
  const id='managed', f=launchFixture(t,{backendId:'tensorfold',nodeIds:['private-host']});
  const ctrl = action => f.byProp('data-variant-' + action,id);
  const options=defaultOptions();
  f.options({fields:[...options.fields.map(row=>row.key==='CONTEXT'?{...row,allowAuto:true,step:512}:row),
    {key:'HOST',label:'Host',type:'string',group:'Private'}, {key:'API_KEY',label:'Key',type:'string',group:'Private'},
    {key:'ENV',label:'Environment',type:'string',group:'Private'}, {key:'VISION',label:'Vision',type:'boolean',group:'Private'},
    {key:'MAX_TOKENS',label:'Fixed',type:'integer',group:'Private',readOnly:true},
    {key:'REASONING_EFFORT',label:'Effort',type:'select',group:'Private',choices:['low','high','/fixture/secret']}],
    values:{...options.values,HOST:'private-host',API_KEY:'private-key',ENV:'private-environment',VISION:false,MAX_TOKENS:32,REASONING_EFFORT:'low'}});
  await f.controller.refreshDeployments();
  f.byProp('data-open-deployment',id).props.onClick();
  assert.equal(await f.controller.setDeploymentLaunchOpen(id,true,{variant:true}),true);
  ctrl('export').props.onClick();
  const exported = ctrl('export-json').props.value;
  await ctrl('copy').props.onClick();
  assert.deepEqual(f.copies,[exported]);
  assert.doesNotMatch(exported,/private-|MODEL|\/fixture|HOST|ENV|API_KEY|MAX_TOKENS|extraArgs|--adjust/);
  const data=JSON.parse(exported);
  assert.deepEqual(data,{schema:'localinfer.deployment-tuning/v1',backendId:'tensorfold',deploymentId:id,revision:'r1',
    values:{CONTEXT:8192,PARALLEL:2,POOL_TOKENS:12000,VISION:false,REASONING_EFFORT:'low'},laneContexts:[]});
  const check = patch => { f.change(ctrl('json'),JSON.stringify({...data,...patch}));return ctrl('import').props.onClick(); };
  for (const patch of [{backendId:'vllm'},{deploymentId:'other'},{revision:'r2'},{schema:'unrecognized'},{extraArgs:['--flag']},
    {env:{}},{laneContexts:['1024','1024']},{laneContexts:[7000,7000]},{laneContexts:[500]}, {values:{}},
    ...[{MODEL:'x'},{HOST:'x'},{LABEL:'x'},{MAX_TOKENS:128},{API_KEY:'x'},{constructor:1},{['__proto__']:'x'},
      {REASONING_EFFORT:'/fixture/secret'},{VISION:'false'},{PARALLEL:9},{PARALLEL:1.5},{CONTEXT:'4096'},{CONTEXT:4100}].map(values=>({values}))]) {
    assert.equal(check(patch),false,JSON.stringify(patch));
    assert.equal(elements(f.view()).some(n=>n.props['data-variant-apply']),false);
  }
  const patch={values:{CONTEXT:4096,PARALLEL:2,VISION:true,REASONING_EFFORT:'high'},laneContexts:[1024,2048]};
  assert.equal(check(patch),true);
  const stale = ctrl('apply').props.onClick;
  assert.equal(String(f.field('CONTEXT').props.value),'8192');
  f.change(f.field('CONTEXT'),'2048');
  assert.equal(stale(),false);
  assert.equal(check(patch),true);
  assert.equal(ctrl('apply').props.onClick(),true);
  const editor=f.controller.getSnapshot().deploymentLaunchEditors[id];
  assert.deepEqual(plain(editor.variant.draft.args),plain(editor.draft.args));
  assert.deepEqual(plain(editor.variant.draft.values),{...plain(editor.draft.values),...patch.values});
  assert.deepEqual(plain(editor.variant.draft.laneContexts),[1024,2048]);
  assert.equal(ctrl('cancel').props.onClick(),true);
  assert.equal(String(f.field('CONTEXT').props.value),'8192');
  assert.deepEqual(f.calls.filter(call=>call.body).map(call=>call.body.action),['options']);
});

test('read-only and stale controllers cannot hand off to a writable variant',async t=>{
  const fixed=launchFixture(t,{backendId:'tensorfold',launchEditorEditable:false});
  await fixed.controller.refreshDeployments();
  assert.equal(await fixed.controller.setDeploymentLaunchOpen('managed',true,{variant:true}),false);
  assert.equal(fixed.posts('options').length,0);
  const f=launchFixture(t,{backendId:'tensorfold'});
  await f.open();
  f.change(f.field('CONTEXT'),'4096');
  f.intercept(body=>body.action==='save'?response({error:{code:'DEPLOYMENT_LAUNCH_CHANGED',message:'Changed'}},409):undefined);
  await f.action('save').props.onClick();
  assert.equal(f.byProp('data-variant-open','managed').props.disabled,true);
  assert.equal(await f.controller.setDeploymentLaunchOpen('managed',true,{variant:true}),false);
});
