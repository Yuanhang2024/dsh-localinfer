import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyDeploymentModelDefaults, deploymentRecipeDefaults, needsDeploymentDefaults, readEndpointModelDefaults } from '../lib/deployment-model-defaults.js'
import { InferenceGateway } from '../lib/gateway.js'

const id = 'fixture-glm'
const endpoint = 'http://127.0.0.1:18081'
const row = {
  id, endpoint, modelCapabilities: {
    contextMode: 'auto', contextWindow: 1048576, parallel: 4, defaultMaxTokens: 131072,
    inputModalities: ['text', 'image', 'video'], reasoningEfforts: ['none', 'low', 'high', 'max'],
    reasoningEffortAliases: { xhigh: 'max' }, defaultReasoningEffort: 'xhigh', thinkingEnabled: false,
  },
}
const makeModel = () => ({ id, baseUrl: endpoint, remoteModelId: id, deploymentId: id, engineType: 'tensorfold',
  connectMode: 'endpoint', contextWindow: 131072, options: {} })

test('the GLM recipe presets Auto and Max while its registered request default is thinking off', () => {
  const defaults = deploymentRecipeDefaults(row, { defaults: { CONTEXT: 'auto', PARALLEL: 4, MAX_TOKENS: 131072, REASONING_EFFORT: 'xhigh', THINKING: false } })
  const model = makeModel()
  assert.equal(defaults.contextMode, 'auto')
  assert.equal(defaults.contextWindow, 1048576)
  assert.equal(defaults.defaultReasoningEffort, 'xhigh')
  assert.equal(needsDeploymentDefaults(model, [row]), true)
  assert.equal(applyDeploymentModelDefaults(model, row, defaults), true)
  assert.equal(model.contextWindow, 131072)
  assert.equal(model.options['default-max-tokens'], 131072)
  assert.equal(model.defaultReasoningEffort, 'none')
  assert.deepEqual(model.reasoningEfforts.map(effort => effort.id), ['none', 'low', 'high', 'max'])
  assert.equal(needsDeploymentDefaults(model, [row]), false)
  assert.equal(applyDeploymentModelDefaults({ ...model, baseUrl: 'http://127.0.0.1:18000' }, row, defaults), false)
})

test('authenticated model metadata sets the active capacity and available media without advertising the planned capacity', () => {
  const model = makeModel()
  const advertised = readEndpointModelDefaults({
    input_types: ['text', 'text', 'unknown'],
    capabilities: { limits: { context_window: 32768, default_output_tokens: 4096 } },
    reasoning: { supported_efforts: ['max', 'invalid'], default_enabled: true, default_effort: 'xhigh' },
  })
  applyDeploymentModelDefaults(model, row, deploymentRecipeDefaults(row), { advertised })
  assert.deepEqual(advertised.reasoningEfforts, ['max'])
  assert.deepEqual(model.inputModalities, ['text'])
  assert.equal(model.contextWindow, 32768)
  assert.equal(model.options.context, 32768)
  assert.equal(model.options['default-max-tokens'], 4096)
  assert.equal(model.defaultReasoningEffort, 'max')
  model.defaultReasoningEffort = 'low'
  applyDeploymentModelDefaults(model, row, deploymentRecipeDefaults(row), { advertised, keepPreferences: true })
  assert.equal(model.defaultReasoningEffort, 'low')
})

test('a deployed TensorFold request explicitly enables or disables thinking for the selected tier', async t => {
  const model = makeModel()
  applyDeploymentModelDefaults(model, row, deploymentRecipeDefaults(row))
  const upstream = []
  const manager = {
    store: { token: 'gateway-fixture' }, config: { settings: { routerPort: 0 }, models: [model] },
    log() {},
    lease: async () => ({ model, remoteModelId: id, baseURL: endpoint, engineDefaultMaxTokens: 131072, release() {} }),
    fetch: async (url, options) => {
      assert.equal(url, endpoint + '/v1/chat/completions')
      upstream.push(JSON.parse(options.body))
      return Response.json({ ok: true })
    },
  }
  const gateway = new InferenceGateway(manager)
  await gateway.listen()
  t.after(() => gateway.close())
  for (const [reasoningEffort, budget] of [['none', 131072], ['max', 64], [null, 131072]]) {
    const reply = await fetch(gateway.baseURL + '/chat/completions', {
      method: 'POST', headers: { authorization: 'Bearer gateway-fixture', 'content-type': 'application/json',
        ...(reasoningEffort ? { 'x-dsh-localinfer-effort': reasoningEffort } : {}) },
      body: JSON.stringify({ model: id, messages: [{ role: 'user', content: 'ping' }], max_tokens: budget,
        chat_template_kwargs: { enable_thinking: reasoningEffort === 'none', clear_thinking: true } }),
    })
    assert.equal(reply.status, 200)
    await reply.json()
  }
  assert.deepEqual(upstream.map(body => [body.reasoning_effort, body.chat_template_kwargs, body.max_tokens]), [
    ['none', { enable_thinking: false, clear_thinking: true }, undefined],
    ['max', { enable_thinking: true, clear_thinking: true }, 64],
    [undefined, { enable_thinking: false, clear_thinking: true }, 131072],
  ])
})
