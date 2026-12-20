// Runs in the engine's private POSIX session, not in the DSH process. Keeping
// this group member alive pins the PGID even after the engine leader exits.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { Socket } from 'node:net'

const leader = Number(process.argv[2])
if (!Number.isSafeInteger(leader) || leader < 2 || process.ppid !== leader) process.exit(1)
if (process.platform === 'linux') {
  const stat = readFileSync('/proc/self/stat', 'utf8')
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
  if (Number(fields[2]) !== leader || Number(fields[3]) !== leader) process.exit(1)
} else {
  const pgid = execFileSync('/bin/ps', ['-o', 'pgid=', '-p', String(process.pid)], { timeout: 3000 })
  if (Number(pgid) !== leader) process.exit(1)
}

// Only the host holds the other end. EOF is reliable even for SIGKILL and
// does not depend on PID polling, a JS exit handler, or a writable profile.
const host = new Socket({ fd: 4, readable: true, writable: true, allowHalfOpen: true })
let deadline = Infinity, timer
function stop(grace) {
  const next = Date.now() + grace
  if (next >= deadline) return
  deadline = next
  clearTimeout(timer)
  // Signal our OWN group, never a cached PID. The final signal also ends us.
  timer = setTimeout(() => process.kill(0, 'SIGKILL'), grace)
  process.kill(0, 'SIGTERM')
}
const lostHost = () => stop(2000)
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(signal, () => { if (!timer) lostHost() })
}
host.on('data', bytes => stop(bytes.includes('E') ? 200 : 10000)) // E: leader exited; T: normal stop
host.on('end', lostHost)
host.on('error', lostHost)
host.on('close', lostHost)
host.write('R')
