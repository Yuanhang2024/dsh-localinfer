import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer, isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const LOOPBACK = '::1'
const CONTROL_POLL_MS = 25
const MAX_FORWARD_ATTEMPTS = 3
const MAX_DIAGNOSTIC_BYTES = 4096
const MAX_STDIO_CHANNELS = 64
const SSH_CONNECT_TIMEOUT_SECONDS = 8
const SSH_OPTIONS = [
  'BatchMode=yes', 'StrictHostKeyChecking=yes', 'UpdateHostKeys=no',
  'PreferredAuthentications=publickey', 'ForwardAgent=no', 'ForwardX11=no',
  'GatewayPorts=no', 'ExitOnForwardFailure=yes', 'PermitLocalCommand=no', 'ForkAfterAuthentication=no',
  'ControlPersist=no', `ConnectTimeout=${SSH_CONNECT_TIMEOUT_SECONDS}`, 'ServerAliveInterval=15', 'ServerAliveCountMax=2',
]

function tunnelError(message, code, status = 502) {
  return Object.assign(new Error(message), { name: 'InferenceTunnelError', code, status })
}

function requestAborted() {
  return Object.assign(tunnelError('SSH 推理隧道已取消。', 'ABORTED', 499), { name: 'AbortError' })
}

const validPort = port => Number.isInteger(port) && port >= 1 && port <= 65535

function sshNode(node, remotePort) {
  if (!node || typeof node !== 'object' || Array.isArray(node) || node.kind !== undefined && node.kind !== 'ssh') {
    throw tunnelError('SSH 推理隧道需要已配置的 SSH 节点。', 'INVALID_SSH_NODE', 400)
  }
  const invalidHost = () => tunnelError('SSH 隧道需要 IPv6 地址或可用于 IPv6 的主机名。', 'INVALID_SSH_HOST', 400)
  if (typeof node.host !== 'string' || !node.host || node.host.length > 255) throw invalidHost()
  const host = node.host.replace(/^\[([^\]]+)\]$/, '$1')
  const [address, zone, extraZone] = host.split('%')
  const ipv6 = isIP(address) === 6 && extraZone === undefined && (zone === undefined || /^[A-Za-z0-9_.-]+$/.test(zone))
  const hostname = isIP(host) !== 4 && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(host)
  const mappedIpv4 = ipv6 && new URL(`http://[${address}]/`).hostname.startsWith('[::ffff:')
  if (host.length > 253 || !(ipv6 || hostname) || mappedIpv4) throw invalidHost()
  const { port = 22, user = '', identityFile = '' } = node
  if (typeof user !== 'string' || user && !/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(user)) throw tunnelError('SSH 用户名无效。', 'INVALID_SSH_USER', 400)
  if (!validPort(port) || !validPort(remotePort)) throw tunnelError('SSH 和推理端口必须为 1–65535。', 'INVALID_SSH_PORT', 400)
  if (typeof identityFile !== 'string' || identityFile && (identityFile.length > 4096 || !isAbsolute(identityFile) || /[\x00-\x1f\x7f]/.test(identityFile))) {
    throw tunnelError('SSH 私钥需要绝对本地路径。', 'INVALID_SSH_IDENTITY', 400)
  }
  return { host, port, user, identityFile }
}

function sshArgs(node, controlPath) {
  const args = controlPath ? ['-6', '-N', '-T', '-S', controlPath] : ['-6', '-T', '-S', 'none']
  args.push('-p', String(node.port))
  // Older Windows OpenSSH builds predate these two disabling directives.
  if (!controlPath) args.push('-o', 'IgnoreUnknown=ForkAfterAuthentication,StdinNull')
  for (const option of SSH_OPTIONS) args.push('-o', option)
  if (node.identityFile) args.push('-i', node.identityFile)
  if (node.user) args.push('-l', node.user)
  return args
}

function controlDirectory() {
  let parent = realpathSync(tmpdir())
  // OpenSSH adds a temporary suffix while creating its Unix-domain control socket.
  const suffix = '/dsh-ssh-XXXXXX/socket.XXXXXXXXXXXXXXXX'
  if (Buffer.byteLength(parent + suffix) >= 104) parent = realpathSync('/tmp')
  const directory = mkdtempSync(join(parent, 'dsh-ssh-'))
  const identity = lstatSync(directory)
  return {
    socket: join(directory, 'socket'),
    cleanup() {
      let observed
      try { observed = lstatSync(directory) } catch (error) { if (error.code === 'ENOENT') return; throw error }
      if (!observed.isDirectory() || observed.dev !== identity.dev || observed.ino !== identity.ino || realpathSync(directory) !== directory) throw new Error('SSH control directory changed')
      rmSync(directory, { recursive: true, force: true })
    },
  }
}

function controlSocketExists(path) {
  try {
    if (lstatSync(path).isSocket()) return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
  }
  throw tunnelError('无法验证 SSH 隧道控制套接字。', 'SSH_TUNNEL_CONTROL_FAILED')
}

async function reserveLoopbackPort() {
  const server = createServer({ pauseOnConnect: true }, socket => socket.destroy())
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen({ host: LOOPBACK, port: 0, ipv6Only: true, exclusive: true }, resolve)
    })
    return server.address().port
  } catch {
    throw tunnelError('无法在 IPv6 回环地址预留推理隧道端口。', 'SSH_TUNNEL_LOOPBACK_FAILED')
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve))
  }
}

function diagnostics(stream, onLine) {
  const chunks = []
  let bytes = 0
  let pendingLine = ''
  stream?.on('error', () => {})
  stream?.on('data', chunk => {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    if (onLine) {
      const parts = data.toString('utf8').split('\n')
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i]
        if (pendingLine !== null) {
          pendingLine = pendingLine.length + part.length <= MAX_DIAGNOSTIC_BYTES ? pendingLine + part : null
        }
        if (i === parts.length - 1) break
        if (pendingLine !== null) onLine(pendingLine)
        pendingLine = ''
      }
    }
    if (bytes < MAX_DIAGNOSTIC_BYTES) {
      const retained = Buffer.from(data.subarray(0, MAX_DIAGNOSTIC_BYTES - bytes))
      chunks.push(retained)
      bytes += retained.length
    }
  })
  return () => Buffer.concat(chunks, bytes).toString('utf8')
}

function startChild(spawnImpl, args, killGraceMs, { streaming = false, onStderrLine } = {}) {
  const env = { ...process.env, LC_ALL: 'C', SSH_ASKPASS_REQUIRE: 'never' }
  delete env.SSH_ASKPASS
  let child
  try {
    child = spawnImpl('ssh', args, { shell: false, windowsHide: true, stdio: [streaming ? 'pipe' : 'ignore', 'pipe', 'pipe'], env })
  } catch {
    throw tunnelError('无法启动本机 OpenSSH 进程。', 'SSH_TUNNEL_SPAWN_FAILED', 503)
  }
  const stderr = diagnostics(child.stderr, onStderrLine)
  const stdout = streaming ? () => '' : diagnostics(child.stdout)
  let ended = false, processError, killTimer
  const closed = new Promise(resolve => {
    child.once('exit', () => { ended = true })
    child.on('error', error => { processError ??= error; if (!child.pid) ended = true })
    child.once('close', (code, signal) => {
      ended = true
      clearTimeout(killTimer)
      resolve({ code: code ?? null, signal: signal ?? null, processError, stderr: stderr(), stdout: stdout() })
    })
  })
  const isRunning = () => !ended && child.exitCode == null && child.signalCode == null
  const kill = signal => { try { child.kill(signal) } catch {} }
  return {
    pid: child.pid, closed, isRunning,
    ...(streaming ? { input: child.stdin, output: child.stdout } : {}),
    stop() {
      if (isRunning() && child.pid && !killTimer) {
        kill('SIGTERM')
        if (isRunning()) killTimer = setTimeout(() => { if (isRunning()) kill('SIGKILL') }, killGraceMs)
      }
      return closed
    },
  }
}

function sshIdentityFailure(outcome) {
  if (outcome.processError) return tunnelError('无法启动本机 OpenSSH 进程。', 'SSH_TUNNEL_SPAWN_FAILED', 503)
  if (/host key verification failed|host identification has changed|strict checking/i.test(outcome.stderr)) {
    return tunnelError('SSH 主机密钥验证失败。', 'SSH_TUNNEL_HOST_KEY_FAILED')
  }
  if (/permission denied|no such identity|no mutual signature/i.test(outcome.stderr)) {
    return tunnelError('SSH 公钥认证失败。', 'SSH_TUNNEL_AUTH_FAILED')
  }
  return null
}

function masterFailure(outcome) {
  const identityFailure = sshIdentityFailure(outcome)
  if (identityFailure) return identityFailure
  if (/connection timed out|operation timed out/i.test(outcome.stderr)) {
    return tunnelError('IPv6 SSH 连接超时。', 'SSH_TUNNEL_TIMEOUT', 504)
  }
  return tunnelError('IPv6 SSH 隧道在准备完成前退出。', 'SSH_TUNNEL_START_FAILED')
}

function forwardingDenied(diagnostic) {
  if (!/^channel \d+: open failed: administratively prohibited(?:[: ]|$)/im.test(diagnostic)) return null
  return tunnelError('SSH 节点拒绝 TCP 转发，请检查对模型端口的转发授权。', 'SSH_TUNNEL_FORWARD_DENIED')
}

function stdioReadinessFailure(outcome) {
  if (outcome.code === 0 || outcome.signal) return null
  const denied = forwardingDenied(outcome.stderr)
  if (denied) return denied
  // Connection errors on an authenticated channel can clear as the engine starts.
  if (/^channel \d+: open failed:/im.test(outcome.stderr)) return null
  return sshIdentityFailure(outcome)
}

async function openStdioTunnel(node, remotePort, { signal, spawnImpl, timeoutMs, killGraceMs }) {
  const args = [...sshArgs(node), '-o', 'ControlMaster=no', '-o', 'ClearAllForwardings=yes',
    '-o', 'StdinNull=no', '-o', 'EscapeChar=none', '-o', 'RemoteCommand=none', '-W', `[${LOOPBACK}]:${remotePort}`, '--', node.host]
  const sockets = new Set(), channels = new Set()
  const failure = new AbortController()
  let closing = false
  const lifetime = Promise.withResolvers()
  const server = createServer({ pauseOnConnect: true, allowHalfOpen: true }, socket => {
    socket.on('error', () => {})
    if (closing || failure.signal.aborted || channels.size >= MAX_STDIO_CHANNELS) return socket.destroy()
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))

    let channel
    try {
      channel = startChild(spawnImpl, args, killGraceMs, { streaming: true })
    } catch (error) {
      failure.abort(error)
      socket.destroy()
      return
    }
    channels.add(channel)
    socket.once('close', () => { void channel.stop() })
    channel.input.on('error', () => socket.destroy())
    channel.output.on('error', () => socket.destroy())
    void channel.closed.then(outcome => {
      channels.delete(channel)
      if (!closing && !failure.signal.aborted) {
        const error = stdioReadinessFailure(outcome)
        if (error) failure.abort(error)
      }
      if (!socket.destroyed) socket.end()
    })
    socket.pipe(channel.input)
    channel.output.pipe(socket)
  })
  server.maxConnections = MAX_STDIO_CHANNELS
  const abort = () => { void finish('aborted') }
  function finish(reason) {
    if (!closing) {
      closing = true
      signal?.removeEventListener('abort', abort)
      const listenerClosed = new Promise(resolve => server.close(() => resolve()))
      const channelClosures = [...channels].map(channel => channel.stop())
      for (const socket of sockets) socket.destroy()
      void Promise.all([listenerClosed, ...channelClosures]).then(() => {
        lifetime.resolve(Object.freeze({ code: null, signal: null, reason }))
      })
    }
    return lifetime.promise
  }

  const deadline = AbortSignal.timeout(timeoutMs)
  try {
    server.listen({ host: LOOPBACK, port: 0, ipv6Only: true, exclusive: true })
    await once(server, 'listening', { signal: signal ? AbortSignal.any([signal, deadline]) : deadline })
    if (signal?.aborted) throw requestAborted()
    server.on('error', () => { void finish('exited') })
    signal?.addEventListener('abort', abort, { once: true })
    const { port: localPort } = server.address()
    return {
      baseURL: `http://[${LOOPBACK}]:${localPort}`, localPort, connectionSetupMs: SSH_CONNECT_TIMEOUT_SECONDS * 1000,
      get readinessFailure() { return failure.signal.reason ?? null },
      failureSignal: failure.signal, closed: lifetime.promise, close: () => finish('closed'),
    }
  } catch (error) {
    await finish(signal?.aborted ? 'aborted' : 'failed')
    if (signal?.aborted) throw requestAborted()
    if (deadline.aborted) throw tunnelError('建立 SSH 推理隧道超时。', 'SSH_TUNNEL_TIMEOUT', 504)
    throw tunnelError('无法在 IPv6 回环地址建立 SSH 转发。', 'SSH_TUNNEL_LOOPBACK_FAILED')
  }
}

/** Open an owned loopback listener. The inference caller verifies the upstream service. */
export async function openInferenceTunnel(node, remotePort, {
  signal, spawnImpl = spawn, timeoutMs = 15_000, killGraceMs = 500, platform = process.platform,
} = {}) {
  if (signal?.aborted) throw requestAborted()
  const checked = sshNode(node, remotePort)
  if (typeof spawnImpl !== 'function' || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000 || !Number.isInteger(killGraceMs) || killGraceMs < 1 || killGraceMs > 10_000) {
    throw new TypeError('Invalid SSH tunnel process options')
  }
  if (platform === 'win32') return openStdioTunnel(checked, remotePort, { signal, spawnImpl, timeoutMs, killGraceMs })
  let directory
  try { directory = controlDirectory() }
  catch { throw tunnelError('无法创建私有 SSH 控制目录。', 'SSH_TUNNEL_CONTROL_FAILED', 503) }
  const args = sshArgs(checked, directory.socket)
  const destination = ['--', checked.host]
  const stopping = new AbortController(), failure = new AbortController()
  let forwardingRequested = false
  let master, control, closing, notifyClosed
  const closed = new Promise(resolve => { notifyClosed = resolve })
  const abort = () => { void finish('aborted', requestAborted()) }
  const timeout = setTimeout(() => {
    void finish('timeout', tunnelError('建立 SSH 推理隧道超时。', 'SSH_TUNNEL_TIMEOUT', 504))
  }, timeoutMs)

  function finish(reason, error = requestAborted()) {
    if (closing) return closed
    closing = true
    clearTimeout(timeout)
    stopping.abort(error)
    signal?.removeEventListener('abort', abort)
    // Capture the owned processes before an awaiting control operation can release them.
    Promise.all([master?.stop(), control?.stop()]).then(([outcome]) => {
      const result = { code: outcome?.code ?? null, signal: outcome?.signal ?? null, reason }
      try { directory.cleanup() } catch { result.cleanupError = 'SSH_TUNNEL_CONTROL_CLEANUP_FAILED' }
      notifyClosed(Object.freeze(result))
    })
    return closed
  }

  const runControl = async (operation, forwarding) => {
    stopping.signal.throwIfAborted()
    // Control clients only use the private local socket. Ignore SSH profiles here.
    const command = startChild(spawnImpl, ['-F', 'none', ...args, '-O', operation, ...(forwarding ? ['-L', forwarding] : []), ...destination], killGraceMs)
    control = command
    try {
      const outcome = await command.closed
      stopping.signal.throwIfAborted()
      if (outcome.processError) throw masterFailure(outcome)
      return outcome
    } finally { control = undefined }
  }

  signal?.addEventListener('abort', abort, { once: true })
  if (signal?.aborted) abort()
  try {
    stopping.signal.throwIfAborted()
    // Reuse the configured host alias and identity, with a private master and no inherited forwards.
    master = startChild(spawnImpl, [...args, '-M', '-o', 'ClearAllForwardings=yes', '-o', 'LogLevel=INFO', ...destination], killGraceMs, {
      onStderrLine(line) {
        if (!forwardingRequested || closing || failure.signal.aborted) return
        const denied = forwardingDenied(line)
        if (denied) failure.abort(denied)
      },
    })
    void master.closed.then(outcome => finish('exited', masterFailure(outcome)))

    for (;;) {
      stopping.signal.throwIfAborted()
      if (controlSocketExists(directory.socket)) {
        const result = await runControl('check')
        if (result.code === 0) {
          const owner = /(?:^|\n)Master running \(pid=(\d+)\)\r?(?:\n|$)/.exec(result.stderr + '\n' + result.stdout)
          if (owner && Number(owner[1]) === master.pid) break
          throw tunnelError('SSH 隧道的控制进程身份不匹配。', 'SSH_TUNNEL_CONTROL_FAILED')
        }
        if (!/control socket connect[^\n]*(no such file or directory|connection refused)/i.test(result.stderr)) {
          throw tunnelError('无法检查 SSH 隧道的控制进程。', 'SSH_TUNNEL_CONTROL_FAILED')
        }
      }
      await delay(CONTROL_POLL_MS, undefined, { signal: stopping.signal })
    }

    for (let attempt = 0; attempt < MAX_FORWARD_ATTEMPTS; attempt++) {
      stopping.signal.throwIfAborted()
      const localPort = await reserveLoopbackPort()
      // The kernel chooses a port in Node, and only the master's bind acknowledgement
      // establishes ownership if another process claims that port before forwarding.
      forwardingRequested = true
      const result = await runControl('forward', `[${LOOPBACK}]:${localPort}:[${LOOPBACK}]:${remotePort}`)
      failure.signal.throwIfAborted()
      if (result.code !== 0) {
        forwardingRequested = false
        continue
      }
      if (!master.isRunning()) throw masterFailure(await master.closed)
      stopping.signal.throwIfAborted()
      clearTimeout(timeout)
      return {
        baseURL: `http://[${LOOPBACK}]:${localPort}`, localPort,
        get readinessFailure() { return failure.signal.reason ?? null },
        failureSignal: failure.signal, closed, close: () => finish('closed'),
      }
    }
    throw tunnelError('OpenSSH 无法建立 IPv6 回环转发。', 'SSH_TUNNEL_FORWARD_FAILED')
  } catch (error) {
    const failure = stopping.signal.aborted ? stopping.signal.reason : error
    await finish('failed', failure)
    throw failure
  }
}
