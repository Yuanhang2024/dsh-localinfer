import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { deploymentFile } from './deployment-worker.js'

const helper = fileURLToPath(new URL('./deployment-guard.py', import.meta.url))
const python = '/usr/bin/python3'
const unavailable = () => Object.assign(new Error('部署退出保护不可用，请重新核对配方。'), {
  code: 'DEPLOYMENT_EXIT_UNAVAILABLE', status: 503,
})

// The lifetime of a launch is NOT the lifetime of the CLI that sets it up.
// Only the actual start paths can allocate leases. Discovery, registration,
// status, tests, downloads and manual connections never create one.
export class DeploymentExit {
  constructor(owner) {
    this.owner = owner
    this.leases = new Set()
    this.contracts = new Map()
    this.closed = false
  }

  // A CLI-only third-party adapter may have the same filename but cannot
  // provide an in-lock receipt. Keep its existing launch semantics. These are
  // capability hints only; the isolated helper verifies the actual contract.
  contract(path, markers) {
    const file = deploymentFile(this.owner.clusterRoot, path)
    if (!file || file.size > 1024n * 1024n) return false
    const stamp = `${file.dev}:${file.ino}:${file.ctimeNs}:${file.size}`
    const cached = this.contracts.get(path)
    if (cached?.stamp === stamp) return cached.ok
    try {
      const source = readFileSync(path, 'utf8')
      const ok = markers.every(marker => source.includes(marker))
      this.contracts.set(path, { stamp, ok })
      return ok
    } catch { return false }
  }

  adapter(row) {
    if (process.platform !== 'linux' || !existsSync(python)) return null
    const d = this.owner
    if (row.launchRecipe?.kind === 'mia-tensorfold-tp2' && typeof row.launchRecipe.root === 'string') {
      const root = resolve(d.clusterRoot, row.launchRecipe.root)
      return d.trustedFile(join(root, 'localinfer-recipe.json')) &&
        this.contract(join(root, 'launch_localinfer.sh'), ['/usr/bin/python3 -I "$support" lifecycle replace', 'flock -n 9']) &&
        this.contract(join(root, 'localinfer_recipe.py'), ['def observe_service(', 'def fence_observations(', 'def guarded_action(', 'def watchdog('])
        ? 'mia' : null
    }
    if (row.launchRecipe || row.lifecycleBackend === 'external-endpoint') return null
    const source = d.controllerScriptFor(row)
    if (source === d.bridgeScript) return this.contract(source, ['def serve(', 'def cleanup_session(', 'signal.SIGTERM']) ? 'bridge' : null
    return source === d.controlScript && this.contract(source, ['class Controller:', 'def load_model(', 'def main(',
      'def start(', 'def stop(', 'def heartbeat(', 'with lock_file(self.lock_path)', 'controllerIdentity']) ? 'controller' : null
  }

  supports(row) { return Boolean(this.adapter(row)) }
  managed(identity) { return [...this.leases].some(item => item.identity === identity && item.armed) }

  setPolicy(identity, stop) {
    for (const item of this.leases) if (item.identity === identity && !item.worker.stdin.destroyed) {
      item.worker.stdin.write(stop ? 'stop\n' : 'keep\n')
    }
  }

  release(id, except) {
    for (const item of this.leases) if (item.id === id && item !== except && (!except || item.armed && item.mode !== 'bridge')) {
      this.leases.delete(item)
      item.worker.stdin.end('release\n')
    }
  }

  start(row, argv, options) {
    const owner = this.owner, mode = this.adapter(row), plan = owner.plan()
    if (this.closed || owner.manager?.closed || !mode ||
        JSON.stringify(plan.models.find(m => m.id === row.id)) !== JSON.stringify(row)) throw unavailable()
    const { identity, stopWithPlugin } = owner.catalog.binding(plan, row)
    const root = realpathSync(owner.clusterRoot)
    if (mode === 'mia') {
      if (argv[1] !== join(realpathSync(resolve(owner.clusterRoot, row.launchRecipe.root)), 'launch_localinfer.sh') ||
          argv[2] !== '--start' || options.cwd !== realpathSync(resolve(owner.clusterRoot, row.launchRecipe.root))) throw unavailable()
    } else if (argv[0] !== python || argv[1] !== '-B' || argv[2] !== owner.controllerScriptFor(row) ||
        argv[3] !== 'start' || argv[4] !== row.id || options.cwd !== owner.clusterRoot) throw unavailable()

    // The supervisor is already independent before the controller starts. Only
    // this Host holds the write end; EOF also works on SIGKILL/abort. Neither
    // the controller nor any of its descendants inherits the private channels.
    const worker = spawn(python, ['-I', '-B', helper], {
      ...options, stdio: ['pipe', options.stdio[1], options.stdio[2], 'pipe'],
    })
    worker.unref()
    const stream = worker.stdio[3]
    const launch = new EventEmitter()
    launch.unref = () => { worker.stdin.unref?.(); stream?.unref?.() }
    const item = { id: row.id, identity, mode, armed: false, worker }
    this.leases.add(item)
    worker.stdin.on('error', () => {}) // Early failure is reported by close below.
    worker.stdin.write(JSON.stringify({ id: row.id, root, argv, mode, stop: stopWithPlugin }) + '\n')
    let exited = false
    const finish = code => {
      if (exited) return
      exited = true
      if (launch.pid) launch.emit('exit', code)
      else launch.emit('error', unavailable())
      launch.emit('close', code)
    }
    if (stream) {
      const reports = createInterface({ input: stream })
      reports.on('error', () => {})
      reports.on('line', line => {
        if (line.startsWith('pid ') && !launch.pid) {
          const pid = Number(line.slice(4))
          if (Number.isSafeInteger(pid) && pid > 1) { launch.pid = pid; launch.emit('spawn') }
        } else if (line === 'armed') {
          // Keep the old lease through a failed preflight/restart. It cannot
          // authorize stopping a new generation, even if this Host disappears.
          item.armed = true
          if (mode !== 'bridge' && this.leases.has(item)) this.release(row.id, item)
          owner.invalidateSnapshot()
        } else if (line.startsWith('exit ')) finish(Number(line.slice(5)))
      })
    }
    worker.once('error', () => finish(1))
    worker.once('close', code => {
      this.leases.delete(item)
      finish(1)
      if (code !== 0) owner.manager?.log?.(null, `${row.id}：退出时未能确认部署已停止，请检查各节点及控制器日志。`)
      if (!this.closed) owner.invalidateSnapshot()
    })
    return launch
  }

  close() {
    if (this.closed) return
    this.closed = true
    for (const { worker } of this.leases) worker.stdin.end()
    // Never block the Host on SSH, a slow startup or Docker's stop timeout.
    // The independent supervisors retain their own controller locks/receipts.
    this.leases.clear()
  }
}
