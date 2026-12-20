// One detached helper per active cluster. IPC is its only lifeline; no timer, listener or SSH heartbeat.
import { runProbeProcess, sshInvocation } from './cluster.js'

let targets = []
process.on('message', snapshot => {
  if (!Array.isArray(snapshot)) return
  targets = snapshot.flatMap(({ node, request }) => {
    if (request?.action !== 'stop-owned') return []
    const { modelId, pid, instanceToken } = request
    if (!Number.isSafeInteger(pid) || pid < 2 || typeof instanceToken !== 'string' || !/^[a-f0-9]{64}$/.test(instanceToken)) return []
    try { return [sshInvocation(node, { action: 'stop-owned', modelId, pid, instanceToken })] }
    catch { return [] }
  })
  if (!snapshot.length && process.connected) process.disconnect()
})
process.once('disconnect', () => {
  for (const target of targets) void runProbeProcess(target, { timeoutMs: 20_000 }).catch(() => {})
})
