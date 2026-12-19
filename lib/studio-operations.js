import { ConfigError } from './config.js'
import { recordManagerEndpoint } from './manager-endpoint.js'

const invalid = () => new ConfigError('操作只接受已登记目标及相应的启动参数。')
const object = value => value && typeof value === 'object' && !Array.isArray(value)
const only = (value, keys) => object(value) && Object.keys(value).every(key => keys.includes(key))

// Strict dispatch table, not an HTTP loopback or a generic remote-command API.
// Once accepted the job belongs to the manager, not to the requesting tab.
export function submitStudioOperation({ manager, deployments, cluster, queue, ready, port }, body) {
  if (!only(body, ['scope', 'id', 'operation', 'requestId', 'params', 'expectedRevision'])) throw invalid()
  const { scope, id, operation, requestId, params = {}, expectedRevision } = body
  if (typeof id !== 'string' || !id || typeof operation !== 'string' || !object(params)) throw invalid()
  const name = operation === 'start-preset'
  const manual = operation === 'start'
  const parameters = name ? ['name', 'updatedAt', 'restart'] : manual && scope === 'model' ? ['script', 'patch']
    : manual && scope === 'deployment' ? ['fingerprint'] : []
  if (!only(params, parameters) || name && (typeof params.name !== 'string' || !params.name.trim() || typeof params.updatedAt !== 'string' ||
      !Number.isFinite(Date.parse(params.updatedAt)) || params.restart !== undefined && params.restart !== true) ||
      params.fingerprint !== undefined && (typeof params.fingerprint !== 'string' || !params.fingerprint) ||
      params.script !== undefined && typeof params.script !== 'string' || params.patch !== undefined && !object(params.patch)) throw invalid()
  const payload = { id, action: operation, ...params }
  if (expectedRevision !== undefined) {
    if (scope !== 'model' || !['start','start-preset','start-auto'].includes(operation) || !Number.isSafeInteger(expectedRevision)) throw invalid()
    payload.expectedRevision = expectedRevision
  }
  const expectedConfig = manager.config
  const expectedConversion = operation === 'stop' && scope === 'model' ? manager.conversions?.get(id) : undefined
  if (scope === 'deployment' && !deployments) throw invalid()
  if (scope === 'model' && manager.config.models.find(row=>row.id===id)?.deploymentId) throw new ConfigError('请通过多机部署卡片控制此模型。')
  return queue.submit({ scope, id, operation, requestId, payload }, async (signal, report) => {
    signal.throwIfAborted()
    if (scope === 'node') {
      const result = await cluster.probe(id, { signal })
      if (!result.ok) throw Object.assign(new Error('节点探测失败，请检查节点连接。'), {code:'NODE_PROBE_FAILED'})
      return { ok:true, id, status:'completed' }
    }
    if (scope === 'model' && operation.startsWith('start')) {
      report({ stage:'waiting', cancellable:true })
      await ready
    }
    signal.throwIfAborted()
    if (manager.config !== expectedConfig || expectedRevision !== undefined && expectedRevision !== expectedConfig.revision) {
      throw Object.assign(new Error('模型配置已变化，请刷新后重新确认。'), {code:'MODEL_CONFIG_CHANGED'})
    }
    if (scope === 'deployment') {
      deployments.catalog.assertActive(id)
      recordManagerEndpoint(deployments.stateRoot, port)
      report({ stage:'preflight', cancellable:true })
      const hooks = { onCommit: () => {
        signal.throwIfAborted()
        report({ stage:operation === 'stop' ? 'stopping' : 'starting', cancellable:false })
      } }
      if (name || operation === 'start-auto' || params.fingerprint) return deployments.launchEditor.action(payload, signal, hooks)
      return deployments.action(payload, signal, hooks)
    }
    if (name || operation === 'start-auto') {
      report({stage:'preflight',cancellable:true})
      const hooks = {onCommit:()=>{signal.throwIfAborted();report({stage:'starting',cancellable:false})}}
      if (name) return manager.startLaunchPreset(id, params, {signal}, hooks)
      return manager.startAuto(id, {signal}, hooks)
    }
    report({stage:operation === 'stop' ? 'stopping' : operation === 'convert' ? 'converting' : 'starting',cancellable:false})
    if (manual) return manager.start(id, params, {expectedConfig, allowStopIds:[]})
    if (operation === 'stop') return manager.stop(id, {expectedConfig,expectedConversion})
    if (operation === 'convert') return manager.convert(id, {expectedConfig})
    throw invalid()
  })
}
