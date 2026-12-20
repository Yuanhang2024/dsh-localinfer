import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { ConfigStore } from '../lib/config.js'
import { DeploymentManager } from '../lib/deployments.js'
import { editLaunchPreference, launchPreference } from '../lib/launch-preferences.js'
import { NinferManager } from '../lib/manager.js'

const auto = { mode: 'auto' }, manual = { mode: 'manual' }
const preset = ({ name, updatedAt }) => ({ mode: 'preset', name, updatedAt })
const first = preset({ name: '示例甲', updatedAt: '2026-01-01T00:00:00.000Z' })
const pair = preset({ name: '示例乙 · A/B', updatedAt: '2026-01-02T00:00:00.000Z' })
const secret = 'credential-not-for-the-card'

function fixture(t) {
  const prefix = join(realpathSync(tmpdir()), 'localinfer-preference-'), root = mkdtempSync(prefix)
  const dataDir = join(root, 'profile'), file = join(dataDir, 'launch-preferences.json')
  const plan = { version: 1, models: ['alpha', 'pending'].map((id, i) => ({ id, repo: `private/${id}`, revision: 'r1',
    endpoint: `http://127.0.0.1:${18121 + i}`, remoteModelId: `private-service-${id}`, port: 18121 + i })) }
  mkdirSync(join(root, 'cluster'))
  const savePlan = () => writeFileSync(join(root, 'cluster', 'deployment-plan.json'), JSON.stringify(plan))
  savePlan()
  const managers = []
  t.after(async () => {
    for (const manager of managers) await manager.close()
    assert.equal(realpathSync(root), resolve(root))
    assert.ok(root.startsWith(prefix))
    rmSync(root, { recursive: true, force: true })
  })
  const open = () => {
    const store = new ConfigStore({ dataDir })
    const unexpected = () => assert.fail('Changing a preference must not probe, preview or start anything')
    const manager = new NinferManager({ store, fetchImpl: unexpected, hardwareProbe: unexpected })
    managers.push(manager)
    const deployments = manager.deployments = new DeploymentManager({ root, manager, execImpl: unexpected })
    deployments.launchEditor.spawn = unexpected
    const view = (scope = 'model', id = 'alpha') => launchPreference(manager, deployments, scope, id)
    const edit = body => editLaunchPreference(manager, deployments, body)
    const change = (action, choice, scope = 'model', id = 'alpha') => edit({ scope, id, action, revision: view(scope, id).revision,
      ...(choice === undefined ? {} : { choice }) })
    return { manager, deployments, store, view, edit, change }
  }
  const initial = open()
  initial.store.update(state => {
    const base = { sourcePath: '', artifactPath: '', draftPath: '', options: {}, env: {}, extraArgs: [] }
    const endpoint = { ...base, engineType: 'openai-compatible', connectMode: 'endpoint', apiKey: secret }
    state.models.push({ ...base, id: 'alpha', engineType: 'llamacpp', port: 19000, artifactPath: join(root, 'private-weight.gguf'),
      env: { PRIVATE: secret }, launchPresets: [{ name: first.name, updatedAt: first.updatedAt, script: 'private-command --threads 7',
        patch: { options: { 'ctx-size': 8192 } } }] },
    { ...endpoint, id: 'api', port: 19001, baseUrl: 'https://private.invalid', remoteModelId: 'model-key' },
    { ...endpoint, id: 'proxy', port: 19002, baseUrl: plan.models[0].endpoint, remoteModelId: plan.models[0].remoteModelId,
      deploymentId: 'alpha', nodeId: 'deployment-alpha' })
    state.deploymentLaunchProfiles = { alpha: { presets: [{ name: pair.name, updatedAt: pair.updatedAt,
      values: { SECRET: secret }, extraArgs: ['--private-argument'], binding: 'private-binding' }] } }
  })
  return { ...initial, file, root, open, plan, savePlan }
}

test('last pick and pinned default survive a new Host independently without mutating a running model or its config', async t => {
  const { view, change, store, manager, open, file, root } = fixture(t)
  const configured = manager.model('alpha'), config = store.value
  const state = manager.entry('alpha')
  state.status = 'running'; state.loadedModel = configured; state.inflight = 1
  const empty = view()
  assert.deepEqual(empty, { identity: empty.identity, revision: empty.revision, last: null, default: null })
  assert.equal(typeof empty.identity, 'string')
  assert.notEqual(empty.identity, empty.revision)
  assert.equal(typeof empty.revision, 'string')
  assert.equal(existsSync(file), false)
  const request = { ...first }, response = await change('set-default', request)
  assert.deepEqual(response, { ok: true, scope: 'model', id: 'alpha', preference: { ...empty, revision: response.preference.revision, default: first } })
  assert.notEqual(response.preference.revision, empty.revision)
  request.name = response.preference.default.name = 'mutated'
  await change('select', auto)
  assert.deepEqual(view().default, first)
  await change('select', manual)
  assert.deepEqual(view().last, manual)
  assert.deepEqual(view().default, first)
  view().default.name = 'mutated'
  assert.deepEqual(view().default, first)
  await change('set-default', pair, 'deployment')
  assert.equal(store.value, config)
  assert.equal(manager.model('alpha'), configured)
  assert.equal(state.loadedModel, configured)
  assert.equal(state.status, 'running')
  assert.equal(state.inflight, 1)
  const storage = readFileSync(file, 'utf8'), output = JSON.stringify([view(), view('deployment'), response])
  for (const text of [secret, store.token, root, 'private-', 'model-key', 'ctx-size', '--threads', ':8192', 'patch']) {
    assert.ok(!storage.includes(text) && !output.includes(text), text)
  }
  assert.ok(!storage.includes('alpha'))
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
  const before = view(), deployment = view('deployment')
  await manager.close()
  const restarted = open()
  assert.deepEqual(restarted.view(), before)
  assert.deepEqual(restarted.view('deployment'), deployment)
  await restarted.change('clear-default')
  assert.equal(restarted.view().default, null)
  assert.deepEqual(restarted.view().last, manual)
  assert.deepEqual(restarted.view('deployment'), deployment)
})

test('API preset overwrite, delete and recreate leave both exact old references stale until separately reselected', async t => {
  const { manager, view, change, open } = fixture(t)
  const save = updatedAt => preset(manager.saveConnectionPreset('api', '短上下文', updatedAt).presets[0])
  const read = () => view('model', 'api')
  const pick = (choice, action = 'select') => change(action, choice, 'model', 'api')
  const original = save(null)
  await pick(original)
  await pick(original, 'set-default')
  const overwritten = save(original.updatedAt)
  assert.notEqual(overwritten.updatedAt, original.updatedAt)
  await assert.rejects(pick(original), { code: 'LAUNCH_PRESET_STALE' })
  await pick(overwritten)
  manager.deleteLaunchPreset('api', overwritten.name, overwritten.updatedAt)
  assert.deepEqual(read().default, original)
  assert.deepEqual(read().last, overwritten)
  assert.deepEqual(open().view('model', 'api'), read())
  await assert.rejects(pick(overwritten), { code: 'UNKNOWN_LAUNCH_PRESET' })
  const replacement = save(null)
  await assert.rejects(pick(overwritten, 'set-default'), { code: 'LAUNCH_PRESET_STALE' })
  assert.deepEqual(read().last, overwritten)
  await pick(replacement)
  assert.deepEqual(read().last, replacement)
  assert.deepEqual(read().default, original)
})

test('per-target CAS isolates model IDs, deployments sharing an ID, unrelated writes and ABA', async t => {
  const { view, edit, change, open, store } = fixture(t)
  const old = view().revision, other = view('model', 'api'), deployment = view('deployment')
  const request = { scope: 'model', id: 'alpha', action: 'select', revision: old, choice: manual }
  await assert.rejects(edit({ ...request, id: 'api' }), { code: 'LAUNCH_PREFERENCE_STALE' })
  await assert.rejects(edit({ ...request, scope: 'deployment' }), { code: 'LAUNCH_PREFERENCE_STALE' })
  const otherHost = open()
  const [a, b] = await Promise.allSettled([edit(request), otherHost.edit({ ...request, choice: auto })])
  assert.equal(a.status, 'fulfilled')
  assert.equal(b.reason.status, 409)
  assert.deepEqual(view('model', 'api'), other)
  assert.deepEqual(view('deployment'), deployment)
  await otherHost.edit({ ...request, id: 'api', revision: other.revision })
  await change('select', auto)
  await change('select', manual)
  await assert.rejects(edit({ ...request, revision: a.value.preference.revision }), { status: 409 })
  assert.deepEqual(view('model', 'api').last, manual)
  const previous = view()
  store.update(config => { config.models[0].artifactPath = '/another-weight' })
  assert.equal(view().last, null)
  assert.notEqual(view().identity, previous.identity)
  await assert.rejects(edit({ ...request, revision: previous.revision }), { status: 409 })
})

test('legacy local defaults and equivalent endpoint spellings retain identity, but a new upstream does not', async t => {
  const { store, view, change } = fixture(t)
  store.update(config => { delete config.models[0].engineType })
  const local = (await change('select', auto)).preference
  const api = (await change('set-default', manual, 'model', 'api')).preference
  store.update(config => {
    Object.assign(config.models[0], { engineType: 'ninfer', connectMode: 'managed', nodeId: 'local', name: 'Renamed' })
    Object.assign(config.models[1], { baseUrl: 'https://private.invalid/v1/', apiKey: 'rotated' })
  })
  assert.deepEqual(view(), local)
  assert.deepEqual(view('model', 'api'), api)
  store.update(config => { config.models[1].remoteModelId = 'replacement' })
  assert.notEqual(view('model', 'api').identity, api.identity)
  assert.equal(view('model', 'api').default, null)
})

test('discovered API models follow their registered node address, not only its reusable ID', async t => {
  const { store, view, edit, change } = fixture(t)
  store.update(config => {
    config.nodes.push({ id: 'peer', kind: 'endpoint', baseURL: 'https://first.invalid', apiKey: secret })
    config.models.push({ id: 'peer-api', nodeId: 'peer', remoteModelId: 'upstream', port: 19003,
      sourcePath: '', artifactPath: '', draftPath: '', options: {}, env: {}, extraArgs: [] })
  })
  const saved = (await change('set-default', manual, 'model', 'peer-api')).preference
  store.update(config => { config.nodes[1].baseURL = 'https://second.invalid' })
  const current = view('model', 'peer-api')
  assert.notEqual(current.identity, saved.identity)
  assert.equal(current.default, null)
  store.update(config => { config.nodes.pop() })
  assert.equal(view('model', 'peer-api'), null)
  await assert.rejects(edit({ id: 'peer-api', scope: 'model', action: 'select', revision: current.revision, choice: auto }), { status: 409 })
})

test('deployment selection rechecks the plan, binding, removal generation and exact saved version without probing', async t => {
  const { view, deployments, store, plan, savePlan, edit, change } = fixture(t)
  let count = 0
  const readPlan = deployments.plan.bind(deployments)
  deployments.plan = () => { count++; return readPlan() }
  const read = () => view('deployment'), original = read()
  assert.ok(view('deployment', 'pending'))
  assert.equal(view('deployment', 'missing'), null)
  assert.equal(view('model', 'proxy'), null)
  assert.equal(count, 1)
  const request = { scope: 'deployment', id: 'alpha', revision: original.revision, action: 'select', choice: pair }
  plan.models[0].revision = 'r2'; savePlan()
  await assert.rejects(edit(request), { status: 409 })
  plan.models[0].revision = 'r1'; savePlan()
  const { preference } = await edit(request)
  assert.deepEqual(preference.last, pair)
  await assert.rejects(change('select', pair, 'deployment', 'pending'), { code: 'UNKNOWN_LAUNCH_PRESET' })
  const retry = () => edit({ ...request, revision: preference.revision })
  store.update(config => { config.deploymentLaunchProfiles.alpha.presets[0].updatedAt = first.updatedAt })
  await assert.rejects(retry(), { code: 'LAUNCH_PRESET_STALE' })
  store.update(config => { config.deploymentLaunchProfiles.alpha.presets = [] })
  assert.deepEqual(read().last, pair)
  await assert.rejects(retry(), { code: 'UNKNOWN_LAUNCH_PRESET' })
  store.update(config => { config.models[2].remoteModelId = 'mismatched' })
  await assert.rejects(change('select', auto, 'deployment'), { status: 409 })
  const key = deployments.catalog.key('alpha')
  store.update(config => {
    config.models[2].remoteModelId = plan.models[0].remoteModelId
    config.deploymentCatalog = { [key]: { removed: { id: 'alpha' } } }
  })
  assert.equal(read(), null)
  await assert.rejects(retry(), { code: 'DEPLOYMENT_REMOVED' })
  store.update(config => { config.deploymentCatalog[key] = { generation: 'restored' } })
  await assert.rejects(retry(), { code: 'LAUNCH_PREFERENCE_STALE' })
  assert.notEqual(read().identity, original.identity)
  assert.equal(read().last, null)
})

test('invalid inputs, foreign presets, unknown and mismatched models cannot create preferences', async t => {
  const { manager, view, edit, change, file } = fixture(t)
  const body = { scope: 'model', id: 'alpha', revision: view().revision, action: 'select', choice: first }
  const invalidFields = [
    { action: 'launch' }, { action: 'clear-default' }, { scope: 'node' }, { revision: 1 },
    { id: '../alpha' }, { restart: true }, { script: secret }, { choice: null }, { choice: { mode: 'launch' } },
    { choice: { ...manual, patch: {} } }, { choice: { ...first, updatedAt: 'bad' } }, { choice: { ...first, name: ` ${first.name}` } },
    { choice: { ...first, name: 'Bearer ' + secret } }, { choice: { ...first, args: [] } },
  ]
  for (const input of [null, [], {}, ...invalidFields.map(patch => ({ ...body, ...patch }))]) {
    await assert.rejects(edit(input), { status: 400 })
  }
  await assert.rejects(edit({ ...body, choice: pair }), { code: 'UNKNOWN_LAUNCH_PRESET' })
  await assert.rejects(edit({ ...body, id: 'missing' }), { code: 'UNKNOWN_MODEL' })
  await assert.rejects(edit({ ...body, id: 'proxy' }), { status: 409 })
  const unsafeName = manager.saveConnectionPreset('api', secret).presets[0]
  await assert.rejects(change('select', preset(unsafeName), 'model', 'api'), { status: 400 })
  manager.model = () => ({ id: 'someone-else' })
  assert.equal(view(), null)
  await assert.rejects(edit(body), { status: 409 })
  assert.equal(existsSync(file), false)
})

test('malformed or unsafe storage fails closed without leaking a path or overwriting data', async t => {
  const { view, edit, file, root, open } = fixture(t)
  const body = { scope: 'model', id: 'alpha', revision: view().revision, action: 'select', choice: first }
  for (const text of ['{', JSON.stringify({ version: 1, entries: { alpha: { command: secret } } })]) {
    writeFileSync(file, text)
    assert.equal(open().view(), null)
    await assert.rejects(edit(body), error => error.status === 503 && !error.message.includes(root) && !error.message.includes(secret))
    assert.equal(readFileSync(file, 'utf8'), text)
  }
  if (process.platform === 'win32') return // File symlinks require privileges on some Windows installations.
  const other = fixture(t)
  writeFileSync(file, JSON.stringify({ version: 1, entries: {} }))
  symlinkSync(file, other.file)
  assert.equal(other.view(), null)
  await assert.rejects(other.edit(body), { code: 'LAUNCH_PREFERENCE_STORAGE' })
  assert.equal(realpathSync(other.file), file)
})
