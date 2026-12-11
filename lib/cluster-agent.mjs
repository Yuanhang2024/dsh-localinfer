#!/usr/bin/env node
/** Explicitly installed SSH helper. No network download, shell execution or deployment. */
import { collectLocalHardware, parseRPCEndpoint } from './cluster.js'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isIP, createConnection, createServer } from 'node:net'
import { lookup } from 'node:dns/promises'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile, rename, open, realpath, stat, unlink } from 'node:fs/promises'
import { constants } from 'node:fs'
import { resolve, join, dirname, isAbsolute, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { AGENT_VERSION, managedBinding, managedCommand, remoteInventory } from './remote-inventory.js'
import { spawnEngineWithKey } from './engine-auth.js'

const LIMIT = 1024 * 1024
const MAX_LOG = 32 * 1024
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const bad = (message, code = 'INVALID_AGENT_REQUEST') => Object.assign(new Error(message), { code })
const clean = value => typeof value === 'string' && value.length <= 65536 && !/[\x00-\x1f\x7f]/.test(value)

async function inputJSON() {
  let bytes = 0, body = ''
  for await (const chunk of process.stdin) { bytes += chunk.length; if (bytes > LIMIT) throw bad('agent 请求超过 1 MiB'); body += chunk.toString('utf8') }
  try { return JSON.parse(body) } catch { throw bad('agent 请求不是有效 JSON') }
}
function modelId(value) { if (!clean(value) || !value || value.length > 4096) throw bad('模型标识无效'); return value }
function keyFor(id) { return createHash('sha256').update(modelId(id)).digest('hex').slice(0, 40) }
async function rootDir(value) {
  if (!clean(value) || !isAbsolute(value) || resolve(value) === '/') throw bad('remoteRoot 需要非根目录的绝对路径')
  const actual = await realpath(value).catch(() => { throw bad('remoteRoot 必须预先存在；agent 不部署目录', 'REMOTE_ROOT_MISSING') })
  if (!(await stat(actual)).isDirectory()) throw bad('remoteRoot 不是目录')
  return actual
}
async function stateFiles(root, id, { create = true, rpc = false } = {}) {
  const directory = join(root, '.dsh-cluster')
  if (create) await mkdir(directory, { recursive: true, mode: 0o700 })
  const actual = await realpath(directory).catch(error => { if (!create && error.code === 'ENOENT') return directory; throw error })
  if (actual !== directory) throw bad('受管状态目录不能是符号链接', 'UNSAFE_STATE_DIRECTORY')
  const key = (rpc ? 'rpc-' : '') + keyFor(id)
  return { directory, state: join(directory, key + '.json'), lock: join(directory, key + '.lock'), log: join(directory, key + '.log') }
}
async function loadState(path) {
  try { const value = JSON.parse(await readFile(path, 'utf8')); return plain(value) ? value : null } catch (error) { if (error.code === 'ENOENT') return null; throw error }
}
async function saveState(path, state) {
  const temporary = path + '.' + randomBytes(6).toString('hex') + '.tmp'
  await writeFile(temporary, JSON.stringify(state) + '\n', { mode: 0o600, flag: 'wx' })
  await rename(temporary, path)
}
async function identity(pid) {
  if (!Number.isInteger(pid) || pid < 2) return null
  try {
    const status = await readFile(`/proc/${pid}/stat`, 'utf8')
    const after = status.slice(status.lastIndexOf(')') + 2).split(' ')
    if (after[0] === 'Z' || after[0] === 'X') return null
    const command = await readFile(`/proc/${pid}/cmdline`)
    if (!command.length) return null // exec can briefly expose an empty command line.
    const executable = await realpath(`/proc/${pid}/exe`)
    // An exec preserves PID/start time while cmdline and exe change separately.
    // Reject a sample spanning that transition rather than combining old argv with a new ELF.
    const commandAfter = await readFile(`/proc/${pid}/cmdline`)
    const executableAfter = await realpath(`/proc/${pid}/exe`)
    const confirmed = await readFile(`/proc/${pid}/stat`, 'utf8')
    const latest = confirmed.slice(confirmed.lastIndexOf(')') + 2).split(' ')
    if (latest[0] === 'Z' || latest[0] === 'X' || latest[19] !== after[19] || !command.equals(commandAfter) || executable !== executableAfter) return null
    return { startTime: after[19], commandHash: createHash('sha256').update(command).digest('hex'), executable }
  } catch { return null }
}
async function expectedExecutable(expectedPath) {
  if (expectedPath === undefined) return null
  if (!clean(expectedPath) || !isAbsolute(expectedPath)) throw bad('预期引擎需要绝对路径', 'INVALID_EXPECTED_EXECUTABLE')
  const expected = await realpath(expectedPath).catch(() => { throw bad('预期引擎不存在', 'EXPECTED_EXECUTABLE_MISSING') })
  if (!(await stat(expected)).isFile()) throw bad('预期引擎需要普通文件', 'INVALID_EXPECTED_EXECUTABLE')
  return expected
}
async function launchIdentity(pid, expected) {
  const status = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => null)
  if (!status) throw bad('远程引擎在启动时退出，请查看远程日志', 'REMOTE_ENGINE_EXITED')
  const born = status.slice(status.lastIndexOf(')') + 2).split(' ')[19]
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const current = await identity(pid)
    if (current && current.startTime !== born) throw bad('启动进程身份已经变化', 'REMOTE_ENGINE_IDENTITY_CHANGED')
    // Publish only the final ELF identity for explicit exec launchers; never re-adopt later hashes.
    if (current && (!expected || current.executable === expected)) return current
    const alive = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => null)
    if (!alive || ['Z', 'X'].includes(alive.slice(alive.lastIndexOf(')') + 2).split(' ')[0])) throw bad('远程引擎在启动时退出，请查看远程日志', 'REMOTE_ENGINE_EXITED')
    await delay(10)
  }
  throw bad('启动脚本未进入预期引擎，未登记进程', 'REMOTE_ENGINE_EXEC_TIMEOUT')
}
async function matches(state) {
  if (!state) return false
  const current = await identity(state.pid)
  return Boolean(current && current.startTime === state.startTime && current.commandHash === state.commandHash && (!state.executable || current.executable === state.executable))
}
async function locked(path, action) {
  const handle = await open(path, 'wx', 0o600).catch(error => { if (error.code === 'EEXIST') throw bad('另一个远程生命周期操作正在运行；如前次 SSH 中断，请检查锁文件', 'REMOTE_BUSY'); throw error })
  try { await handle.writeFile(String(process.pid)); return await action() } finally { await handle.close(); await unlink(path).catch(() => {}) }
}

function commandFor(request) {
  const model = request.model
  if (!plain(model)) throw bad('start 需要模型对象')
  const id = modelId(model.id)
  if (!clean(request.enginePath) || !isAbsolute(request.enginePath)) throw bad('enginePath 需要预先安装的绝对路径')
  const artifact = model.artifactPath || model.sourcePath
  if (!clean(artifact) || !isAbsolute(artifact)) throw bad('远程模型需要明确的 artifactPath 或 sourcePath')
  if (!Number.isInteger(model.port) || model.port < 1024 || model.port > 65535) throw bad('模型端口需要 1024–65535')
  if (!['ninfer', 'llamacpp'].includes(model.engineType ?? 'ninfer')) throw bad('远程 agent 只管理 ninfer 或 llamacpp 可执行文件')
  const options = model.options ?? {}
  if (!plain(options)) throw bad('模型 options 需要 JSON 对象')
  const apiKey = request.apiKey ?? ''
  if (!clean(apiKey)) throw bad('API Key 无效')
  const args = model.engineType === 'llamacpp' ? ['--model', artifact, '--alias', id, '--port', String(model.port)] : [artifact, '--model-id', id, '--port', String(model.port)]
  for (const [key, value] of Object.entries({ host: '::', ...options })) {
    if (!/^[a-z][a-z0-9-]*$/.test(key)) throw bad('无效模型参数名')
    if (['port', 'model-id', 'api-key', 'model', 'alias'].includes(key)) continue
    if (value === undefined || value === null || value === false || value === '') continue
    if (!['string', 'number', 'boolean'].includes(typeof value) || typeof value === 'number' && !Number.isFinite(value) || typeof value === 'string' && !clean(value)) throw bad('模型参数需要有限数字、布尔值或单行字符串')
    args.push('--' + key)
    if (value !== true) args.push(String(value))
  }
  if (apiKey) args.push('--api-key', apiKey)
  const extraArgs = model.extraArgs ?? []
  if (!Array.isArray(extraArgs) || extraArgs.some(value => !clean(value))) throw bad('extraArgs 需要单行字符串数组')
  if (extraArgs.some(value => /^(?:--(?:host|port|model-id|api-key|model|alias)|-(?:m|a))(?:=|$)/.test(value))) throw bad('受管进程的路径、模型标识、地址、端口和认证请通过对应字段设置')
  args.push(...extraArgs)
  if (model.engineType === 'llamacpp') args.push('--offline')
  const env = model.env ?? {}
  if (!plain(env) || Object.entries(env).some(([key, value]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string' || value.includes('\0'))) throw bad('env 需要环境变量名称到字符串的对象')
  return { id, artifact, file: request.enginePath, args, env: { ...process.env, ...env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', LLAMA_ARG_OFFLINE: '1', NINFER_IPV6_ONLY: '1', OMP_NUM_THREADS: env.OMP_NUM_THREADS ?? '4', OPENBLAS_NUM_THREADS: env.OPENBLAS_NUM_THREADS ?? '4' } }
}

async function rpcAddress(request) {
  const address = parseRPCEndpoint(request.rpcEndpoint)
  if (isIP(address.host) === 4 || address.host === '::') throw bad('受管 RPC 监听需要明确的 IPv6 地址，不能使用 IPv4 或通配地址', 'RPC_IPV6_REQUIRED')
  let host = address.host
  if (isIP(host.split('%')[0]) !== 6) host = (await lookup(host, { family: 6 })).address
  return { host, port: address.port }
}
async function portAvailable(host, port, { rpc = true } = {}) {
  await new Promise((done, fail) => {
    const server = createServer()
    server.once('error', () => fail(rpc
      ? bad('RPC 端口已被其他进程占用或此 IPv6 地址不属于本机', 'RPC_PORT_UNAVAILABLE')
      : bad('IPv6 环回端口已占用或不可用', 'REMOTE_PORT_UNAVAILABLE')))
    server.listen({ host, port, ipv6Only: true }, () => server.close(done))
  })
}
async function listenerReady(pid, host, port) {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (!await identity(pid)) throw bad('RPC worker 在监听就绪前退出，请查看日志', 'RPC_WORKER_EXITED')
    const connected = await new Promise(done => {
      const socket = createConnection({ host, port, family: 6 })
      let settled = false
      const finish = value => { if (settled) return; settled = true; socket.destroy(); done(value) }
      socket.setTimeout(200, () => finish(false)); socket.once('connect', () => finish(true)); socket.once('error', () => finish(false))
    })
    if (connected && await identity(pid)) return
    await delay(50)
  }
  throw bad('RPC worker 未在配置的 IPv6 地址上就绪', 'RPC_WORKER_NOT_READY')
}
async function commandForRPC(request) {
  if (!clean(request.rpcServerPath) || !isAbsolute(request.rpcServerPath)) throw bad('rpcServerPath 需要预先安装的绝对路径')
  const device = request.rpcDevice ?? 'CUDA0'
  if (typeof device !== 'string' || !/^(?:CPU|CUDA\d{1,2})$/.test(device)) throw bad('RPC device 需要 CPU 或 CUDA 索引')
  const { stdout, stderr } = await promisify(execFile)(request.rpcServerPath, ['--help'], { timeout: 5000, maxBuffer: 128 * 1024 })
  if (!['--host', '--port', '--device'].every(flag => (stdout + stderr).includes(flag))) throw bad('所选 RPC worker 未提供所需的 host、port、device 参数', 'RPC_WORKER_UNSUPPORTED')
  const address = await rpcAddress(request)
  await portAvailable(address.host, address.port)
  return { file: request.rpcServerPath, args: ['--host', address.host, '--port', String(address.port), '--device', device, '--threads', '2'], env: { ...process.env, OMP_NUM_THREADS: '2', OPENBLAS_NUM_THREADS: '2', LLAMA_ARG_OFFLINE: '1' }, rpcAddress: address }
}

async function logTail(path, authHash) {
  let handle
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = await handle.stat()
    if (!info.isFile()) return []
    const buffer = Buffer.alloc(Math.min(MAX_LOG, info.size))
    const offset = info.size - buffer.length
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset)
    let start = 0
    if (offset > 0) {
      const firstNewline = buffer.subarray(0, bytesRead).indexOf(10)
      if (firstNewline < 0) return []
      start = firstNewline + 1
    }
    let text = buffer.toString('utf8', start, bytesRead).replace(/(--api-key(?:\s+|=))\S+/g, '$1[hidden]').replace(/Bearer\s+\S+/gi, 'Bearer [hidden]')
    if (authHash) text = text.replace(/[A-Za-z0-9_-]{24,256}/g, value => createHash('sha256').update(value).digest('hex') === authHash ? '[hidden]' : value)
    return text.split(/\r?\n/).slice(-80)
  } catch { return [] } finally { await handle?.close() }
}

export async function handleAgentRequest(request) {
  if (!plain(request) || !['probe', 'inventory', 'preview-tunnel', 'start', 'start-tunnel', 'stop', 'status', 'start-rpc', 'stop-rpc', 'status-rpc'].includes(request.action)) throw bad('不支持的 agent action')
  if (request.action === 'inventory') return remoteInventory(request)
  if (request.action === 'preview-tunnel') {
    const binding = await managedBinding(request)
    const {file, args, options} = await managedCommand(binding, {script:request.script})
    return {ok:true, agentVersion:AGENT_VERSION, file, args, options}
  }
  if (request.action === 'probe') {
    const result = { ok: true, hardware: await collectLocalHardware(), managedLifecycle: Boolean(request.remoteRoot), agentVersion: AGENT_VERSION, launchPreview: true }
    if (request.remoteRoot && request.rpcEndpoint) {
      const rpc = await handleAgentRequest({ action: 'status-rpc', remoteRoot: request.remoteRoot, rpcEndpoint: request.rpcEndpoint })
      result.rpcWorker = { status: rpc.status, pid: rpc.pid, endpoint: request.rpcEndpoint }
    }
    return result
  }
  const rpc = request.action.endsWith('-rpc')
  const tunneled = request.action === 'start-tunnel'
  const operation = rpc ? request.action.slice(0, -4) : tunneled ? 'start' : request.action
  const root = await rootDir(request.remoteRoot)
  if (rpc) parseRPCEndpoint(request.rpcEndpoint)
  const id = rpc ? 'rpc:' + request.rpcEndpoint : operation === 'start' ? modelId(request.model?.id) : modelId(request.modelId)
  const binding = tunneled ? await managedBinding(request) : null
  const files = await stateFiles(root, id, { create: operation !== 'status', rpc })
  if (operation === 'status') {
    const state = await loadState(files.state), running = await matches(state)
    return { ok: true, id, status: running ? 'running' : 'stopped', pid: running ? state.pid : null, startedAt: state?.startedAt ?? null,
      ...(request.includeLogs !== false ? { logs: await logTail(files.log, state?.authHash) } : {}) }
  }
  return locked(files.lock, async () => {
    const state = await loadState(files.state)
    if (operation === 'stop') {
      if (!await matches(state)) return { ok: true, id, status: 'stopped', pid: null }
      process.kill(state.pid, 'SIGTERM')
      const start = Date.now()
      while (Date.now() - start < 10000 && await matches(state)) await delay(100)
      if (await matches(state)) {
        // Recheck both /proc start time and command hash before escalating.
        process.kill(state.pid, 'SIGKILL')
        for (let i = 0; i < 20 && await matches(state); i++) await delay(50)
      }
      if (await matches(state)) throw bad('远程受管进程没有停止', 'REMOTE_STOP_TIMEOUT')
      await saveState(files.state, { ...state, stoppedAt: new Date().toISOString() })
      return { ok: true, id, status: 'stopped', pid: null }
    }
    if (await matches(state)) {
      if (binding && (state.bindingHash !== binding.bindingHash || state.executable !== binding.runtime.actual)) {
        throw bad('此模型标识已由不同的启动计划使用', 'REMOTE_BINDING_CONFLICT')
      }
      return { ok: true, id, status: 'running', pid: state.pid, ...(binding ? { agentVersion:AGENT_VERSION } : {}) }
    }
    if (binding) await portAvailable('::1', binding.port, {rpc:false})
    const command = binding ? await managedCommand(binding) : rpc ? await commandForRPC(request) : commandFor(request)
    const expected = binding ? command.expected : await expectedExecutable(request.expectedExecutablePath)
    if (command.artifact) await stat(command.artifact).catch(() => { throw bad('远程模型文件不存在', 'REMOTE_ARTIFACT_MISSING') })
    await stat(command.file).catch(() => { throw bad('远程引擎不存在', 'REMOTE_ENGINE_MISSING') })
    const logFlags = binding ? constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK : 'a'
    const log = await open(files.log, logFlags, 0o600)
    let child
    try {
      if (!(await log.stat()).isFile()) throw bad('引擎日志需要普通文件', 'UNSAFE_STATE_DIRECTORY')
      await log.chmod(0o600)
      const options = { cwd: dirname(command.file), env: command.env, shell: false, detached: true, stdio: ['ignore', log.fd, log.fd] }
      child = binding ? spawnEngineWithKey({
        file: command.file,
        args: command.args,
        keyIndex: command.keyIndex,
        apiKey: binding.apiKey,
        useKeyFile: command.useKeyFile,
        options,
      }) : spawn(command.file, command.args, options)
      await new Promise((done, fail) => { child.once('spawn', done); child.once('error', fail) })
      child.unref()
      const current = await launchIdentity(child.pid, expected)
      if (binding) {
        const actual = await stat(`/proc/${child.pid}/exe`).catch(() => null)
        const verified = command.executableIdentity
        if (!actual || actual.dev !== verified.device || actual.ino !== verified.inode || actual.size !== verified.size ||
            actual.mtimeMs !== verified.mtimeMs || actual.ctimeMs !== verified.ctimeMs) {
          throw bad('启动的文件与通过检查的引擎不一致', 'REMOTE_ENGINE_IDENTITY_CHANGED')
        }
      }
      if (rpc) await listenerReady(child.pid, command.rpcAddress.host, command.rpcAddress.port)
      const confirmed = await identity(child.pid)
      if (!confirmed || confirmed.startTime !== current.startTime || confirmed.commandHash !== current.commandHash || confirmed.executable !== current.executable) throw bad('引擎登记前进程身份已经变化', 'REMOTE_ENGINE_IDENTITY_CHANGED')
      const managed = binding ? { bindingHash:binding.bindingHash, authHash:binding.authHash, port:binding.port } : {}
      await saveState(files.state, { version: binding ? AGENT_VERSION : 1, id, pid: child.pid, ...confirmed, startedAt: new Date().toISOString(), engine: basename(command.file), ...managed })
      return { ok: true, id, status: rpc ? 'running' : 'starting', pid: child.pid, ...(binding ? { agentVersion:AGENT_VERSION } : {}) }
    } catch (error) {
      // A failed state write must not strand a worker without a verifiable ownership record.
      if (child?.pid) { try { child.kill('SIGTERM') } catch {} }
      throw error
    } finally { await log.close() }
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.stdout.write(JSON.stringify(await handleAgentRequest(await inputJSON())) + '\n') }
  catch (error) {
    // No argv, credentials or request body is echoed on failures.
    process.stdout.write(JSON.stringify({ ok: false, error: { code: error.code ?? 'SSH_AGENT_FAILED', message: String(error.message ?? '远程 agent 失败').slice(0, 1000) } }) + '\n')
  }
}
