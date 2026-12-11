import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, closeSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { once } from 'node:events'
import { ManagedStorage } from '../lib/managed-storage.js'
import { SourceBuildManager, OFFLINE_EXEC_PYTHON } from '../lib/source-builds.js'
import { listBuildProfiles } from '../lib/build-profiles.js'

const GiB = 1024 ** 3
const hardware = () => ({ cpu: { architecture: process.arch, logicalCores: 4, availableCores: 4 }, memory: { physicalTotalBytes: 128 * GiB, availableBytes: 64 * GiB }, disk: { availableBytes: 128 * GiB }, buildBudget: { recommendedJobs: 1, maxJobs: 4, reserveMemoryBytes: 2 * GiB }, gpus: [], cuda: {}, rocm: { gpuTargets: [] } })
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'localinfer-build-test-')), source = join(dir, 'source with spaces;literal'), root = join(dir, 'managed')
  mkdirSync(source); mkdirSync(root)
  return { dir, source, root, close() { const target = realpathSync(dir); assert(target.startsWith(resolve(tmpdir()) + '/localinfer-build-test-')); rmSync(target, { recursive: true, force: true }) } }
}
function cmakeSource(f, { slow = false, networkProbe = false } = {}) {
  writeFileSync(join(f.source, 'main.cpp'), '#include <iostream>\nint main(){std::cout << "isolated fixture server 1.0\\n";}\n')
  let content = `cmake_minimum_required(VERSION 3.16)\nproject(llama_fixture LANGUAGES CXX)\nset(CMAKE_RUNTIME_OUTPUT_DIRECTORY \${CMAKE_BINARY_DIR}/bin)\n`
  if (slow) {
    writeFileSync(join(f.source, 'wait.mjs'), `console.log('OWNED_READY:'+process.pid);setInterval(()=>{},1000)\n`)
    content += `add_custom_target(llama-server ALL COMMAND "${process.execPath}" "${join(f.source, 'wait.mjs')}" USES_TERMINAL VERBATIM)\n`
  } else content += 'add_executable(llama-server main.cpp)\n'
  if (networkProbe) {
    writeFileSync(join(f.source, 'network.py'), 'import socket,errno\nfor f in [socket.AF_INET,socket.AF_INET6]:\n try:socket.socket(f)\n except OSError as e:assert e.errno==errno.EPERM\n else:raise RuntimeError("network was not disabled")\nprint("OFFLINE_DESCENDANT_VERIFIED")\n')
    content += `execute_process(COMMAND python3 "${join(f.source, 'network.py')}" COMMAND_ERROR_IS_FATAL ANY)\n`
  }
  writeFileSync(join(f.source, 'CMakeLists.txt'), content)
}
const supported = process.platform === 'linux' && spawnSync('python3', ['-c', OFFLINE_EXEC_PYTHON, 'python3', '-c', 'print("ok")']).status === 0
const buildTest = (name, fn) => test(name, { skip: supported ? false : 'Requires Linux libseccomp and local CMake/Ninja/C++ toolchain' }, fn)

buildTest('reviewed local CMake plan executes a real isolated build with no network or model process', async () => {
  const f = fixture()
  cmakeSource(f, { networkProbe: true })
  const statePath = join(f.root, 'source-builds.json')
  const original = Buffer.from('{"version":1,"jobs":{"unfinished":true}}')
  writeFileSync(statePath, original, { flag: 'wx' })
  const manager = new SourceBuildManager({ root: f.root, hardware })
  try {
    assert.deepEqual(manager.list(), [])
    const backups = readdirSync(f.root).filter(name => name.startsWith('source-builds.json.invalid-'))
    assert.equal(backups.length, 1)
    const backup = join(f.root, backups[0])
    assert(manager.historyWarning.includes(backup))
    assert.deepEqual(readFileSync(backup), original)
    const plan = await manager.plan({ backendId: 'llamacpp', sourcePath: f.source, accelerator: 'cpu', jobs: 1 })
    assert.equal(plan.canStart, true, JSON.stringify(plan.blockers)); assert.equal(existsSync(plan.buildDirectory), false)
    assert.equal(plan.network.mode, 'offline'); assert.equal(plan.steps[0].args[1], f.source)
    assert(plan.warnings.some(value => value.includes('user-supplied')))
    assert.equal(plan.budget.gpuAllocationBytes, 0)
    plan.steps[0].args = ['--bad-user-mutation'] // The executable plan is an independent immutable snapshot.
    manager.statePath = join(f.root, 'unavailable history directory', 'source-builds.json')
    try { await assert.rejects(manager.start({ planId: plan.id }), { code: 'BUILD_HISTORY_WRITE_FAILED', status: 503 }) }
    finally { manager.statePath = statePath }
    assert.deepEqual(manager.list(), [])
    assert.deepEqual(JSON.parse(readFileSync(statePath, 'utf8')).jobs, [])
    const following = await manager.plan({ backendId: 'llamacpp', sourcePath: f.source, accelerator: 'cpu', jobs: 1 })
    const other = await manager.wait((await manager.start({ planId: following.id })).id)
    assert.equal(other.status, 'succeeded', JSON.stringify(other.error))
    assert(!existsSync(plan.isolationPrefix))
    const submissions = await Promise.allSettled([manager.start({ planId: plan.id }), manager.start({ planId: plan.id })])
    const accepted = submissions.filter(row => row.status === 'fulfilled'), rejected = submissions.filter(row => row.status === 'rejected')
    assert.equal(accepted.length, 1); assert.equal(rejected.length, 1); assert.equal(rejected[0].reason.code, 'BUILD_PLAN_USED')
    const started = accepted[0].value; assert(['queued', 'running'].includes(started.status))
    const job = await manager.wait(started.id)
    assert.equal(job.status, 'succeeded', JSON.stringify(job.error))
    assert.deepEqual(JSON.parse(readFileSync(statePath, 'utf8')).jobs.map(row => row.id).sort(), [other.id, job.id].sort())
    assert.deepEqual(readFileSync(backup), original)
    assert.equal(job.runtimeImport.backendId, 'llamacpp'); assert(job.runtimeImport.path.startsWith(plan.isolationPrefix + '/'))
    assert.match(job.artifactSha256, /^[a-f0-9]{64}$/)
    const executable = spawnSync(job.runtimeImport.path, ['--version'], { encoding: 'utf8' })
    assert.equal(executable.status, 0); assert.match(executable.stdout, /isolated fixture/)
    const logs = manager.logs(job.id, { limit: 500 })
    assert(logs.entries.some(row => row.text.includes('OFFLINE_DESCENDANT_VERIFIED')))
    assert(logs.entries.some(row => row.step === 'compile'))
    assert.equal(manager.logs(job.id, { after: logs.nextCursor }).entries.length, 0)
    assert.equal(existsSync(join(f.source, 'build')), false)
    assert.throws(() => manager.cancel('unknown'), { code: 'UNKNOWN_BUILD_JOB' })
  } finally { await manager.close(); f.close() }
})

buildTest('a failed running checkpoint notifies waiters before compiling', async () => {
  const f = fixture()
  cmakeSource(f)
  const manager = new SourceBuildManager({ root: f.root, hardware })
  const statePath = manager.statePath
  const blockedPath = join(f.root, 'blocked running history')
  mkdirSync(blockedPath)
  try {
    const input = { backendId: 'llamacpp', sourcePath: f.source, accelerator: 'cpu', jobs: 1 }
    const plan = await manager.plan(input)
    let waiting
    const statuses = []
    manager.on('job', job => {
      if (job.id !== plan.id) return
      statuses.push(job.status)
      if (job.status === 'queued') {
        waiting = manager.wait(job.id)
        manager.statePath = blockedPath
      } else if (job.finishedAt) {
        manager.statePath = statePath
      }
    })
    await manager.start({ planId: plan.id })
    assert(waiting)
    const result = await waiting
    assert.deepEqual(statuses, ['queued', 'failed'])
    assert.equal(result.error.code, 'BUILD_HISTORY_WRITE_FAILED')
    assert.equal(result.runtimeImport, null)
    assert(!existsSync(plan.isolationPrefix))
    const next = await manager.plan(input)
    const built = await manager.wait((await manager.start({ planId: next.id })).id)
    assert.equal(built.status, 'succeeded', JSON.stringify(built.error))
    const saved = JSON.parse(readFileSync(statePath, 'utf8')).jobs.find(job => job.id === plan.id)
    assert.equal(saved.status, 'failed')
    assert.equal(saved.error.code, 'BUILD_HISTORY_WRITE_FAILED')
  } finally {
    manager.statePath = statePath
    await manager.close()
    f.close()
  }
})

buildTest('changed source, a mismatched revision and missing dependencies remain explicit blockers', async () => {
  const f = fixture(); cmakeSource(f); const manager = new SourceBuildManager({ root: f.root, hardware })
  try {
    const plan = await manager.plan({ backendId: 'llamacpp', sourcePath: f.source })
    writeFileSync(join(f.source, 'main.cpp'), 'int main(){return 42;}\n')
    await assert.rejects(manager.start({ planId: plan.id }), { code: 'SOURCE_CHANGED' })
    const mismatch = await manager.plan({ backendId: 'llamacpp', sourcePath: f.source, revision: 'abcdef1234567' })
    assert.equal(mismatch.canStart, false); assert(mismatch.blockers.some(value => /does not match/.test(value)))
    await assert.rejects(manager.start({ planId: mismatch.id }), { code: 'BUILD_PLAN_BLOCKED' })
    await assert.rejects(manager.plan({ backendId: 'llamacpp', sourcePath: f.source, revision: 'HEAD; touch /bad' }), { code: 'INVALID_REVISION' })
    const blocked = await manager.plan({ backendId: 'ninfer', sourcePath: f.source, accelerator: 'cuda' })
    assert(blocked.blockers.some(value => /does not identify Ninfer/.test(value)))
  } finally { await manager.close(); f.close() }
})

buildTest('cancel and close terminate only owned build process groups and preserve independent work', async () => {
  const f = fixture(); cmakeSource(f, { slow: true }); const manager = new SourceBuildManager({ root: f.root, hardware })
  const independent = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' })
  try {
    const plan = await manager.plan({ backendId: 'llamacpp', sourcePath: f.source }); assert.equal(plan.canStart, true, JSON.stringify(plan.blockers))
    let ownedPid
    const ready = new Promise((resolveReady, rejectReady) => {
      const timer = setTimeout(() => rejectReady(new Error('fixture did not reach owned process')), 15000)
      manager.on('logs', ({ jobId }) => {
        const entry = manager.logs(jobId, { limit: 500 }).entries.find(row => /OWNED_READY:\d+/.test(row.text))
        if (entry) { ownedPid = Number(entry.text.match(/OWNED_READY:(\d+)/)[1]); clearTimeout(timer); resolveReady() }
      })
    })
    const job = await manager.start({ planId: plan.id }); await ready
    const statePath = manager.statePath
    const blockedPath = join(f.root, 'blocked cancellation history')
    mkdirSync(blockedPath)
    manager.statePath = blockedPath
    try {
      assert.match(manager.cancel(job.id).historyError, /无法保存源码任务/)
      const result = await manager.wait(job.id)
      assert.equal(result.status, 'cancelled')
      assert.equal(result.error.code, 'BUILD_CANCELLED')
      assert.match(result.historyError, /无法保存源码任务/)
      assert.equal(result.runtimeImport, null)
    } finally { manager.statePath = statePath }
    assert.doesNotThrow(() => process.kill(independent.pid, 0))
    const status = spawnSync('ps', ['-o', 'stat=', '-p', String(ownedPid)], { encoding: 'utf8' })
    assert(status.status !== 0 || !status.stdout.trim() || /^Z/.test(status.stdout.trim()), `owned fixture still alive: ${status.stdout}`)
    // A second live job is also awaited by host-disposal close().
    const second = await manager.plan({ backendId: 'llamacpp', sourcePath: f.source }); const secondJob = await manager.start({ planId: second.id })
    await manager.close(); assert.equal(manager.get(secondJob.id).status, 'cancelled')
    assert.doesNotThrow(() => process.kill(independent.pid, 0))
  } finally { independent.kill('SIGKILL'); await once(independent, 'exit').catch(() => {}); await manager.close(); f.close() }
})

buildTest('resource pressure blocks starts and persisted active jobs become interrupted without PID ownership', async () => {
  const f = fixture(); cmakeSource(f); let current = hardware(); const manager = new SourceBuildManager({ root: f.root, hardware: () => current })
  try {
    const plan = await manager.plan({ backendId: 'llamacpp', sourcePath: f.source })
    current = { ...current, memory: { physicalTotalBytes: 128 * GiB, availableBytes: GiB } }
    await assert.rejects(manager.start({ planId: plan.id }), { code: 'BUILD_RESOURCE_PRESSURE' })
    const blocked = await manager.plan({ backendId: 'llamacpp', sourcePath: f.source }); assert.equal(blocked.canStart, false)
    assert(blocked.blockers.some(value => /independent workloads/.test(value)))
    await manager.close()
    writeFileSync(join(f.root, 'source-builds.json'), JSON.stringify({ jobs: [{ id: 'build-1234567890abcdef', status: 'running', createdAt: new Date().toISOString(), entries: [], sequence: 0, pid: process.pid }] }))
    const oldLogs = join(f.root, 'logs'), oldLog = join(oldLogs, 'build-1234567890abcdef.jsonl')
    mkdirSync(oldLogs); writeFileSync(oldLog, '{"text":"interrupted build log"}\n')
    const storage = new ManagedStorage({ value: { settings: {} } })
    const restored = new SourceBuildManager({ root: f.root, stateDir: f.dir, storage, hardware })
    assert.equal(restored.list()[0].status, 'interrupted'); assert.equal(restored.list()[0].error.code, 'HOST_RESTARTED')
    assert.equal(restored.list()[0].logPath, oldLog)
    assert.equal(JSON.parse(readFileSync(join(f.dir, 'source-builds.json'), 'utf8')).jobs[0].status, 'interrupted')
    assert.equal(JSON.parse(readFileSync(join(f.root, 'source-builds.json'), 'utf8')).jobs[0].status, 'running')
    await restored.close(); assert.doesNotThrow(() => process.kill(process.pid, 0))
  } finally { await manager.close(); f.close() }
})

buildTest('managed source jobs measure the reviewed disk and retain profile history and logs', async () => {
  const f = fixture()
  cmakeSource(f)
  const base = realpathSync(f.dir), legacy = join(base, 'legacy'), selected = join(base, 'selected')
  const settings = { managedDirectory: '' }, storage = new ManagedStorage({ value: { settings } })
  let memory = hardware().memory
  const manager = new SourceBuildManager({ root: legacy, stateDir: base, storage,
    hardware: () => ({ ...hardware(), memory, disk: { availableBytes: 0 } }) })
  try {
    const input = { backendId: 'llamacpp', sourcePath: f.source, root: legacy, target: { root: legacy, diskPath: base } }
    await assert.rejects(manager.plan(input), { code: 'MANAGED_STORAGE_REQUIRED', status: 409 })
    await assert.rejects(manager.fetchSource({ backendId: 'llamacpp', revision: 'a'.repeat(40), sha256: 'b'.repeat(64) }),
      { code: 'MANAGED_STORAGE_REQUIRED', status: 409 })
    settings.managedDirectory = selected
    const plan = await manager.plan(input)
    assert.equal(plan.canStart, true, JSON.stringify(plan.blockers))
    assert.equal(plan.isolationPrefix, join(selected, 'runtimes', 'builds', plan.id))
    assert(!existsSync(selected))
    memory = { ...memory, availableBytes: GiB }
    await assert.rejects(manager.start({ planId: plan.id }), { code: 'BUILD_RESOURCE_PRESSURE' })
    assert(!existsSync(selected))

    memory = hardware().memory
    settings.managedDirectory = join(base, 'later')
    const job = await manager.wait((await manager.start({ planId: plan.id })).id)
    assert.equal(job.status, 'succeeded', JSON.stringify(job.error))
    const marker = JSON.parse(readFileSync(join(job.isolationPrefix, '.localinfer-runtime.json'), 'utf8'))
    assert.equal(marker.id, job.runtimeImport.id)
    assert.equal(join(job.isolationPrefix, marker.executableRelativePath), job.runtimeImport.path)
    assert.equal(job.logPath, join(base, 'logs', `${job.id}.jsonl`))
    assert(existsSync(job.logPath))
    assert.equal(JSON.parse(readFileSync(join(base, 'source-builds.json'), 'utf8')).jobs[0].id, job.id)
    assert(!existsSync(settings.managedDirectory))
    assert(!existsSync(legacy))
  } finally { await manager.close(); f.close() }
})

buildTest('source fetch pins origin, revision and SHA256, forces IPv6, and validates extraction', async () => {
  const f = fixture(), bin = join(f.dir, 'tools'), archiveRoot = join(f.dir, 'archive-root'), tar = join(f.dir, 'fixture.tar.gz')
  mkdirSync(bin); mkdirSync(archiveRoot); mkdirSync(join(archiveRoot, 'official-source')); writeFileSync(join(archiveRoot, 'official-source', 'CMakeLists.txt'), 'project(llama_fixture)\n')
  assert.equal(spawnSync('tar', ['-czf', tar, '-C', archiveRoot, 'official-source']).status, 0)
  const curl = join(bin, 'curl'), calls = join(f.dir, 'curl-calls.json')
  writeFileSync(curl, `#!${process.execPath}\nconst fs=require('node:fs');const args=process.argv.slice(2);fs.writeFileSync(${JSON.stringify(calls)},JSON.stringify(args));fs.copyFileSync(${JSON.stringify(tar)},args[args.indexOf('--output')+1]);console.log('remote_ip=2001:db8::1')\n`, { mode: 0o755 }); chmodSync(curl, 0o755)
  const manager = new SourceBuildManager({ root: f.root, hardware, env: { ...process.env, PATH: bin + ':' + process.env.PATH } })
  try {
    await assert.rejects(manager.fetchSource({ backendId: 'llamacpp', revision: 'main', sha256: '0'.repeat(64) }), { code: 'PINNED_REVISION_REQUIRED' })
    await assert.rejects(manager.fetchSource({ backendId: 'llamacpp', revision: 'a'.repeat(40), sha256: '0'.repeat(64), repository: 'https://evil.invalid/source' }), { code: 'SOURCE_ORIGIN_NOT_ALLOWED' })
    const digest = createHash('sha256').update(readFileSync(tar)).digest('hex')
    const input = { backendId: 'llamacpp', revision: 'a'.repeat(40), sha256: digest }
    const statePath = manager.statePath
    manager.statePath = join(f.root, 'unavailable history directory', 'source-builds.json')
    try { await assert.rejects(manager.fetchSource(input), { code: 'BUILD_HISTORY_WRITE_FAILED', status: 503 }) }
    finally { manager.statePath = statePath }
    assert.deepEqual(manager.list(), [])
    assert(!existsSync(calls))
    assert(!existsSync(join(f.root, 'sources')))
    const job = await manager.fetchSource(input)
    const result = await manager.wait(job.id); assert.equal(result.status, 'succeeded', JSON.stringify(result.error))
    assert.deepEqual(manager.list().map(row => row.id), [job.id])
    const args = JSON.parse(readFileSync(calls)); assert(args.includes('--ipv6')); assert.equal(args[args.indexOf('--noproxy') + 1], '*')
    assert.equal(args[args.indexOf('--proto') + 1], '=https'); assert(args.at(-1).endsWith('/' + 'a'.repeat(40)))
    assert.equal(result.sourceManifest.sha256, digest); assert(existsSync(join(result.sourcePath, 'CMakeLists.txt'))); assert.equal(result.runtimeImport, null)
    const fetchedPlan = await manager.plan({ backendId: 'llamacpp', sourcePath: result.sourcePath, revision: 'a'.repeat(40) })
    assert.equal(fetchedPlan.revision, 'a'.repeat(40)); assert.equal(fetchedPlan.source.kind, 'verified-official-archive'); assert.equal(fetchedPlan.source.dirty, false)
    assert.equal(fetchedPlan.canStart, true, JSON.stringify(fetchedPlan.blockers))
    const bad = await manager.fetchSource({ backendId: 'llamacpp', revision: 'b'.repeat(40), sha256: '0'.repeat(64) })
    const failed = await manager.wait(bad.id); assert.equal(failed.status, 'failed'); assert.equal(failed.error.code, 'SOURCE_DIGEST_MISMATCH')
    assert.equal(existsSync(failed.plan.sourcePath), false)
  } finally { await manager.close(); f.close() }
})

buildTest('source archives with traversal paths or links are rejected before extraction', async () => {
  const f = fixture(), bin = join(f.dir, 'tools'), tar = join(f.dir, 'bad.tar.gz'); mkdirSync(bin)
  const generated = spawnSync('python3', ['-c', "import tarfile,io,sys\nwith tarfile.open(sys.argv[1],'w:gz') as t:\n p=tarfile.TarInfo('root/../../outside');p.size=1;t.addfile(p,io.BytesIO(b'x'))", tar])
  assert.equal(generated.status, 0)
  writeFileSync(join(bin, 'curl'), `#!${process.execPath}\nconst a=process.argv.slice(2);require('node:fs').copyFileSync(${JSON.stringify(tar)},a[a.indexOf('--output')+1]);\n`, { mode: 0o755 })
  const manager = new SourceBuildManager({ root: f.root, hardware, env: { ...process.env, PATH: bin + ':' + process.env.PATH } })
  try {
    const job = await manager.fetchSource({ backendId: 'llamacpp', revision: 'a'.repeat(40), sha256: createHash('sha256').update(readFileSync(tar)).digest('hex') })
    const failed = await manager.wait(job.id); assert.equal(failed.status, 'failed'); assert.match(failed.error.message, /unsafe source archive path/)
    assert.equal(existsSync(join(f.dir, 'outside')), false)
  } finally { await manager.close(); f.close() }
})

buildTest('an isolated local Python source package builds in a private copied venv with offline pip', async () => {
  const f = fixture(), packageRoot = join(f.source, 'python'), wheelhouse = join(f.dir, 'wheelhouse'); mkdirSync(packageRoot); mkdirSync(wheelhouse); mkdirSync(join(packageRoot, 'sglang'))
  writeFileSync(join(wheelhouse, 'local-dependency-fixture.whl'), 'not required by this dependency-free package')
  writeFileSync(join(packageRoot, 'pyproject.toml'), '[build-system]\nrequires = []\nbuild-backend = "fixture_backend"\nbackend-path = ["."]\n')
  writeFileSync(join(packageRoot, 'sglang', '__init__.py'), '')
  writeFileSync(join(packageRoot, 'sglang', 'launch_server.py'), 'print("local package fixture, no model or GPU")\n')
  writeFileSync(join(packageRoot, 'fixture_backend.py'), `import pathlib,zipfile\ndef build_wheel(wheel_directory,config_settings=None,metadata_directory=None):\n name='sglang-0.0.1-py3-none-any.whl'\n with zipfile.ZipFile(pathlib.Path(wheel_directory)/name,'w') as w:\n  for f in pathlib.Path('sglang').glob('*.py'): w.write(f,str(f))\n  w.writestr('sglang-0.0.1.dist-info/METADATA','Metadata-Version: 2.1\\nName: sglang\\nVersion: 0.0.1\\n')\n  w.writestr('sglang-0.0.1.dist-info/WHEEL','Wheel-Version: 1.0\\nGenerator: fixture\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n')\n  w.writestr('sglang-0.0.1.dist-info/RECORD','')\n return name\n`)
  // The pure-Python wheel needs CUDA tool discovery only to select the SGLang build profile.
  const fixtureBin = join(f.dir, 'fixture-bin')
  mkdirSync(fixtureBin)
  writeFileSync(join(fixtureBin, 'nvcc'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  const manager = new SourceBuildManager({ root: f.root, hardware, env: { ...process.env, PATH: fixtureBin + ':' + process.env.PATH } })
  try {
    const missing = await manager.plan({ backendId: 'sglang', sourcePath: f.source, accelerator: 'cuda' }); assert.equal(missing.canStart, false); assert(missing.dependencies.some(row => row.id === 'local-wheelhouse' && !row.available))
    // A sparse metadata-only input checks the copy budget without allocating a giant payload.
    const oversized = join(f.source, 'oversized-build-input.bin'), fd = openSync(oversized, 'w'); ftruncateSync(fd, 5 * GiB); closeSync(fd)
    const tooLarge = await manager.plan({ backendId: 'sglang', sourcePath: f.source, accelerator: 'cuda', dependencyDirectory: wheelhouse })
    assert.equal(tooLarge.canStart, false); assert(tooLarge.blockers.some(value => /4 GiB source-only budget/.test(value)))
    assert.equal(resolve(oversized), join(f.source, 'oversized-build-input.bin')); unlinkSync(oversized)
    const plan = await manager.plan({ backendId: 'sglang', sourcePath: f.source, accelerator: 'cuda', dependencyDirectory: wheelhouse })
    assert.equal(plan.canStart, true, JSON.stringify(plan.blockers)); assert(plan.budget.sourceCopyBytes > 0)
    assert(plan.steps.every(step => step.args.includes('--no-index') || step.id === 'create-venv' || step.id === 'verify-package'))
    const job = await manager.start({ planId: plan.id }), result = await manager.wait(job.id)
    assert.equal(result.status, 'succeeded', JSON.stringify(result.error))
    assert.equal(result.runtimeImport.module, 'sglang.launch_server'); assert(result.runtimeImport.path.startsWith(plan.venv))
    assert.equal(realpathSync(result.runtimeImport.path), result.runtimeImport.path)
    const probe = spawnSync(result.runtimeImport.path, ['-m', result.runtimeImport.module], { encoding: 'utf8', env: { ...process.env, PYTHONNOUSERSITE: '1' } })
    assert.equal(probe.status, 0, probe.stderr); assert.match(probe.stdout, /local package fixture/)
    assert(!existsSync(join(packageRoot, 'build'))); assert(!existsSync(join(f.source, '.venv')))
  } finally { await manager.close(); f.close() }
})

buildTest('pkg-config validates real version constraints rather than treating them as package names', async () => {
  const f = fixture(), prefix = join(f.dir, 'deps'), pkg = join(prefix, 'lib', 'pkgconfig'); mkdirSync(pkg, { recursive: true }); mkdirSync(join(f.source, 'cmake'))
  writeFileSync(join(f.source, 'CMakeLists.txt'), 'cmake_minimum_required(VERSION 3.16)\nproject(ninfer LANGUAGES CXX)\n')
  writeFileSync(join(f.source, 'cmake', 'Dependencies.cmake'), '# libavformat libcurl are required by this fixture\n')
  for (const [name, version] of Object.entries({ libavformat: '61.0', libavcodec: '61.0', libavutil: '59.0', libswscale: '8.0', libcurl: '8.5' })) writeFileSync(join(pkg, name + '.pc'), `Name: ${name}\nDescription: isolated development dependency fixture\nVersion: ${version}\n`)
  const manager = new SourceBuildManager({ root: f.root, hardware, env: { ...process.env, PKG_CONFIG_LIBDIR: pkg, PKG_CONFIG_PATH: pkg } })
  try {
    const plan = await manager.plan({ backendId: 'ninfer', sourcePath: f.source, accelerator: 'cuda', dependencyDirectory: prefix })
    assert(plan.steps[0].args.includes('-DCMAKE_PREFIX_PATH=' + prefix)); assert(plan.steps[0].env.PKG_CONFIG_PATH.includes(pkg))
    for (const id of ['ffmpeg-dev', 'libcurl-dev']) assert.equal(plan.dependencies.find(row => row.id === id).available, true, JSON.stringify(plan.blockers))
    writeFileSync(join(pkg, 'libcurl.pc'), 'Name: libcurl\nDescription: deliberately too old\nVersion: 7.80\n')
    const blocked = await manager.plan({ backendId: 'ninfer', sourcePath: f.source, accelerator: 'cuda' })
    assert.equal(blocked.dependencies.find(row => row.id === 'libcurl-dev').available, false)
  } finally { await manager.close(); f.close() }
})

buildTest('timeouts and queue limits bound real work and queued jobs remain cancellable', async () => {
  const f = fixture(); cmakeSource(f, { slow: true }); const manager = new SourceBuildManager({ root: f.root, hardware, maxConcurrent: 1, maxQueued: 1, stepTimeoutMs: 1000 })
  try {
    const plans = await Promise.all([1, 2, 3].map(() => manager.plan({ backendId: 'llamacpp', sourcePath: f.source })))
    const first = await manager.start({ planId: plans[0].id }), second = await manager.start({ planId: plans[1].id })
    assert.equal(second.status, 'queued')
    await assert.rejects(manager.start({ planId: plans[2].id }), { code: 'BUILD_QUEUE_FULL', status: 429 })
    assert.equal(manager.cancel(second.id).status, 'cancelled')
    const timedOut = await manager.wait(first.id); assert.equal(timedOut.status, 'failed'); assert.equal(timedOut.error.code, 'BUILD_TIMEOUT')
    assert.equal(timedOut.runtimeImport, null)
  } finally { await manager.close(); f.close() }
})

test('all build profiles expose their verified repository and build prerequisites', () => {
  const profiles = listBuildProfiles()
  assert.deepEqual(profiles.map(profile => profile.backendId).sort(), ['avalon', 'basalt', 'llamacpp', 'ninfer', 'radiance', 'sglang', 'vllm'])
  assert.equal(profiles.find(row => row.backendId === 'basalt').copySource, true)
  assert.equal(profiles.find(row => row.backendId === 'radiance').officialRepository, 'https://codeberg.org/StillDeadcode/radiance')
  assert.equal(profiles.find(row => row.backendId === 'avalon').officialRepository, 'https://github.com/freriadoc/Avalon')
  assert.match(profiles.find(row => row.backendId === 'ninfer').provenance, /custom fork/)
  assert(profiles.every(profile => profile.minDiskBytes > 0))
})
