import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { spawnEngineWithKey } from './engine-auth.js'

const guardPath = fileURLToPath(new URL('./engine-guard.mjs', import.meta.url))
const processes = new WeakMap()

// This fixed launcher never evaluates or prints engine arguments. The shell
// stays the session leader and exec preserves its PID, cwd, stdio and key fd 3.
// fd 4 belongs only to the watchdog, fd 5 gates exec on its acknowledgement.
// No engine can start in the gap between spawning a child and arming a guard.
const launcher = `
set +x
/usr/bin/env -i ELECTRON_RUN_AS_NODE=1 "$1" "$2" "$$" </dev/null >/dev/null 2>&1 3<&- 5<&- &
exec 4<&-
IFS= read -r permit <&5 && [ "$permit" = run ] || exit 125
exec 5<&-
shift 2
if [ "\${LOCALINFER_DYLD_PATH+x}" ]; then
  export DYLD_LIBRARY_PATH="$LOCALINFER_DYLD_PATH"
  unset LOCALINFER_DYLD_PATH
fi
exec "$@"
`

export function processBirth(pid) {
  if (process.platform !== 'linux' || !Number.isSafeInteger(pid) || pid < 2) return null
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8')
    return text.slice(text.lastIndexOf(')') + 2).split(' ')[19] ?? null
  } catch { return null }
}

function launch(file, args, options) {
  if (process.platform === 'win32') return spawn(file, args, options)
  const stdio = [...options.stdio]
  stdio[3] ??= 'ignore'
  stdio.push('pipe', 'pipe')
  const env = { ...options.env }
  // SIP removes DYLD_LIBRARY_PATH on entry to the system shell on macOS.
  delete env.LOCALINFER_DYLD_PATH
  if (process.platform === 'darwin' && env.DYLD_LIBRARY_PATH !== undefined) env.LOCALINFER_DYLD_PATH = env.DYLD_LIBRARY_PATH
  return spawn('/bin/sh', ['-c', launcher, 'localinfer-engine', process.execPath, guardPath, file, ...args], {
    ...options, env, stdio, detached: true, shell: false,
  })
}

export function spawnLocalEngine(request) {
  const child = spawnEngineWithKey(request, launch)
  if (!child.pid) return child // spawn failure: engine-auth and manager handle 'error'.
  const pid = child.pid, birth = processBirth(pid)
  const control = child.stdio[4], gate = child.stdio[5]
  let armed = false, stopping = false, exited = false, released = !control
  let startup, hard, limit, resolve
  const done = new Promise(finish => { resolve = finish })
  function finish() {
    clearTimeout(startup); clearTimeout(hard); clearTimeout(limit)
    resolve()
  }
  function force() {
    // Emergency fallback only while the *direct* child is still ours. Never
    // look up a departed leader to try to recover a group from a naked PID.
    if (exited || child.exitCode !== null || child.signalCode !== null || child.pid !== pid) return
    if (birth && processBirth(pid) !== birth) return
    try {
      if (process.platform === 'win32') child.kill('SIGKILL')
      else process.kill(-pid, 'SIGKILL')
    } catch { /* Already gone. */ }
  }
  function stop() {
    if (stopping) return done
    stopping = true
    clearTimeout(startup)
    if (!armed) gate?.destroy()
    limit = setTimeout(finish, 13000)
    if (!exited) {
      hard = setTimeout(force, 10000)
      if (!control) child.kill('SIGTERM') // Windows: use the owned process handle.
      else if (armed && !released) control.write('T')
    }
    return done
  }
  processes.set(child, { pid, birth, stop })
  child.once('exit', () => {
    exited = true
    stop()
    if (released) finish()
    else control.end('E') // Leader exit alone is not proof that workers exited.
  })
  if (control) {
    startup = setTimeout(stop, 10000)
    gate.on('error', stop)
    control.on('error', stop)
    control.once('data', chunk => {
      if (stopping || chunk.toString() !== 'R') return stop()
      armed = true
      clearTimeout(startup)
      gate.end('run\n')
    })
    control.once('close', () => {
      released = true
      if (exited) finish()
      else { stop(); force() } // Guard failed; don't run unprotected.
    })
  }
  return child
}

export function stopLocalEngine(child, identity) {
  const owned = processes.get(child)
  if (!owned || child.pid !== owned.pid || identity?.pid !== owned.pid || identity.birth !== owned.birth) return
  return owned.stop()
}
