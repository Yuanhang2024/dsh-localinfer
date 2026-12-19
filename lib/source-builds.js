import { EventEmitter } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import { constants, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { access, cp, lstat, mkdir, open, readFile, readdir, realpath, stat, statfs, writeFile } from 'node:fs/promises'
import { arch, freemem, platform } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, delimiter } from 'node:path'
import { spawn } from 'node:child_process'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { detectHardware, findExecutable, findToolkitExecutable, parseMeminfo, probeCommand } from './hardware.js'
import { cudaBuildDevice, getBuildProfile, inspectBuildSource, listBuildProfiles, rocmBuildTarget, selectBuildAccelerator } from './build-profiles.js'
import { readJobHistory, writeJobHistory } from './job-history.js'

const MiB = 1024 ** 2, GiB = 1024 ** 3
const minimumFetchDiskBytes = 2 * GiB
const ACTIVE = new Set(['queued', 'running'])
const OMIT = new Set(['.git', '.venv', 'venv', 'node_modules', '__pycache__', '.cache', 'build', 'dist'])
const idPattern = /^(?:build|fetch)-[a-z0-9-]{10,80}$/
const clone = value => structuredClone(value)
const sha = value => createHash('sha256').update(value).digest('hex')
const now = () => new Date().toISOString()
const bounded = (value, fallback, min, max, name) => { if (value === undefined) return fallback; if (!Number.isSafeInteger(value) || value < min || value > max) throw new SourceBuildError(`${name} must be an integer between ${min} and ${max}.`, 'INVALID_BUILD_REQUEST', 400); return value }
export class SourceBuildError extends Error { constructor(message, code = 'SOURCE_BUILD_ERROR', status = 400, details) { super(message); this.name = 'SourceBuildError'; this.code = code; this.status = status; if (details) this.details = details } }

export function validateMirrorPrefix(input) {
  let url
  try { url = new URL(input) } catch { /* input is reported below */ }
  const allowed = typeof input === 'string' && input.length <= 500 && /^https:\/\/[a-z0-9.-]+(?:\/[a-z0-9/_.~-]*)?$/i.test(input)
  if (!allowed || !url || isIP(url.hostname) || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/i.test(url.hostname) || /\.(?:localhost|local|internal|localdomain|lan|home|onion|invalid|test|example)$/i.test(url.hostname)) {
    throw new SourceBuildError('A mirror prefix must use HTTPS and a public DNS hostname without credentials, ports, query strings or fragments.', 'INVALID_MIRROR_PREFIX')
  }
  return url.href.endsWith('/') ? url.href : `${url.href}/`
}

function publicAddress(value) {
  if (isIP(value) === 6) {
    return /^[23][0-9a-f]{3}:/i.test(value) && !/^2001:(?:0*db8|0*2|0*1[0-9a-f]|0*2[0-9a-f]):/i.test(value) && !/^2002:/i.test(value)
  }
  if (isIP(value) !== 4) return false
  const [a, b, c] = value.split('.').map(Number)
  return !([0, 10, 127].includes(a) || a >= 224 || a === 100 && b >= 64 && b <= 127 || a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31 || a === 192 && (b === 168 || b === 0 && [0, 2].includes(c)) || a === 198 && ([18, 19].includes(b) || b === 51 && c === 100) || a === 203 && b === 0 && c === 113)
}

export async function engineFetchTransport(officialUrl, { mirrorPrefix, ipv6 = false, lookupHost = lookup } = {}) {
  const family = ipv6 ? ['--ipv6'] : []
  if (!mirrorPrefix) return { url: officialUrl, args: [...family, '--location', '--max-redirs', '5'], mode: ipv6 ? 'strict-ipv6' : 'https' }
  const prefix = validateMirrorPrefix(mirrorPrefix), { hostname } = new URL(prefix)
  let answers
  try { answers = await lookupHost(hostname, { all: true }) } catch { throw new SourceBuildError(`Could not resolve the mirror hostname ${hostname}.`, 'MIRROR_DNS_FAILED', 422) }
  if (!answers.length || answers.some(answer => !publicAddress(answer.address))) throw new SourceBuildError('The mirror hostname must resolve exclusively to public addresses.', 'MIRROR_ADDRESS_BLOCKED', 422)
  const addresses = [...new Set(answers.filter(answer => !ipv6 || answer.family === 6).map(({ address, family }) => family === 6 ? `[${address}]` : address))].slice(0, 8)
  if (!addresses.length) throw new SourceBuildError('The configured mirror has no usable IPv6 address.', 'MIRROR_IPV6_UNAVAILABLE', 422)
  // Pin the checked answers in curl. Mirror responses may not redirect to a different origin.
  return { url: prefix + officialUrl, args: [...family, '--resolve', `${hostname}:443:${addresses.join(',')}`], mode: ipv6 ? 'mirror-ipv6' : 'mirror-https', mirror: hostname }
}

// Installed before exec, inherited by every compiler, setup.py, CMake, pip and git child.
// Unlike PIP_NO_INDEX, this also prevents URL dependencies and custom CMake download steps.
export const OFFLINE_EXEC_PYTHON = `import ctypes,ctypes.util,errno,os,sys
class Cmp(ctypes.Structure):
 _fields_=[('arg',ctypes.c_uint),('op',ctypes.c_uint),('a',ctypes.c_uint64),('b',ctypes.c_uint64)]
lib=ctypes.CDLL(ctypes.util.find_library('seccomp') or 'libseccomp.so.2',use_errno=True)
lib.seccomp_init.argtypes=[ctypes.c_uint32];lib.seccomp_init.restype=ctypes.c_void_p
lib.seccomp_syscall_resolve_name.argtypes=[ctypes.c_char_p];lib.seccomp_syscall_resolve_name.restype=ctypes.c_int
lib.seccomp_rule_add_array.argtypes=[ctypes.c_void_p,ctypes.c_uint32,ctypes.c_int,ctypes.c_uint,ctypes.POINTER(Cmp)]
lib.seccomp_load.argtypes=[ctypes.c_void_p];lib.seccomp_release.argtypes=[ctypes.c_void_p]
ctx=lib.seccomp_init(0x7fff0000)
if not ctx: raise RuntimeError('cannot initialize offline seccomp filter')
for name in [b'socket',b'socketpair']:
 nr=lib.seccomp_syscall_resolve_name(name)
 if nr>=0:
  for family in [2,10]:
   cmp=Cmp(0,4,family,0)
   if lib.seccomp_rule_add_array(ctx,0x00050000|errno.EPERM,nr,1,ctypes.byref(cmp))!=0: raise RuntimeError('cannot configure offline network filter')
if lib.seccomp_load(ctx)!=0: raise RuntimeError('cannot enforce offline network filter')
lib.seccomp_release(ctx)
os.execvpe(sys.argv[1],sys.argv[1:],os.environ)
`

const SOCKET_PROBE = `import errno,socket
for family in [socket.AF_INET,socket.AF_INET6]:
 try:
  socket.socket(family,socket.SOCK_STREAM)
 except OSError as e:
  assert e.errno==errno.EPERM,(family,e)
 else:
  raise RuntimeError('offline sandbox failed to deny network socket')
print('offline sockets denied')
`
const EXTRACT_ARCHIVE = `import os,sys,tarfile,pathlib
archive,dest=sys.argv[1:]
with tarfile.open(archive,'r:gz') as tf:
 members=tf.getmembers()
 if len(members)>100000: raise RuntimeError('source archive exceeds file count bound')
 total=0;root=None;items=[]
 for item in members:
  p=pathlib.PurePosixPath(item.name)
  if p.is_absolute() or '..' in p.parts or not p.parts: raise RuntimeError('unsafe source archive path')
  if root is None: root=p.parts[0]
  if p.parts[0]!=root: raise RuntimeError('source archive must have one root directory')
  if not (item.isdir() or item.isfile()): raise RuntimeError('source archives with links or special files require manual local inspection')
  total+=item.size
  if total>1024*1024*1024 or item.size>128*1024*1024: raise RuntimeError('source archive exceeds extraction budget')
  items.append((item,p.parts[1:]))
 os.makedirs(dest,exist_ok=False)
 for item,parts in items:
  if not parts: continue
  target=os.path.join(dest,*parts)
  if item.isdir(): os.makedirs(target,exist_ok=True);continue
  os.makedirs(os.path.dirname(target),exist_ok=True)
  with tf.extractfile(item) as src,open(target,'xb') as out:
   while True:
    data=src.read(1024*1024)
    if not data: break
    out.write(data)
  os.chmod(target,0o755 if item.mode&0o111 else 0o644)
print('validated source archive extracted')
`

function offlineEnv(base, { prefix, jobs, accelerator } = {}) {
  const env = { ...base }
  for (const key of Object.keys(env)) if (/^(?:https?|all|ftp)_proxy$|^no_proxy$|^PIP_(?:INDEX_URL|EXTRA_INDEX_URL|TRUSTED_HOST|FIND_LINKS|TARGET|PREFIX|USER)$|^(?:CMAKE_ARGS|VLLM_USE_PRECOMPILED|VLLM_PRECOMPILED_WHEEL_LOCATION|VIRTUAL_ENV|PYTHONPATH|PYTHONHOME)$/i.test(key)) delete env[key]
  return { ...env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_DATASETS_OFFLINE: '1', PIP_NO_INDEX: '1', PIP_CONFIG_FILE: platform() === 'win32' ? 'NUL' : '/dev/null', PIP_DISABLE_PIP_VERSION_CHECK: '1', PIP_NO_INPUT: '1', PYTHONNOUSERSITE: '1', CUDA_VISIBLE_DEVICES: '', HIP_VISIBLE_DEVICES: '', ROCR_VISIBLE_DEVICES: '', CMAKE_BUILD_PARALLEL_LEVEL: String(jobs ?? 1), MAX_JOBS: String(jobs ?? 1), NVCC_THREADS: '1', OMP_NUM_THREADS: String(jobs ?? 1), ...(prefix ? { TMPDIR: join(prefix, 'tmp'), TMP: join(prefix, 'tmp'), TEMP: join(prefix, 'tmp'), XDG_CACHE_HOME: join(prefix, 'cache'), PIP_CACHE_DIR: join(prefix, 'cache', 'pip'), HF_HOME: join(prefix, 'cache', 'huggingface') } : {}), ...(accelerator ? { VLLM_TARGET_DEVICE: accelerator === 'rocm' ? 'rocm' : accelerator } : {}) }
}
async function exists(path) { try { await access(path); return true } catch { return false } }
function contained(root, target) { const value = relative(root, target); return value && !value.startsWith('..') && !isAbsolute(value) }
async function sourceIdentity(sourcePath, env) {
  const hash = createHash('sha256'); let count = 0, sourceBytes = 0
  const visit = async (dir, depth) => {
    if (depth > 28) throw new SourceBuildError('Source tree exceeds inspection depth bound.', 'SOURCE_TOO_LARGE')
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (OMIT.has(entry.name) || /^build[-_]/.test(entry.name)) continue
      if (++count > 100000) throw new SourceBuildError('Source tree exceeds 100,000 inspected entries; choose the engine checkout rather than a workspace.', 'SOURCE_TOO_LARGE')
      const path = join(dir, entry.name), info = await lstat(path)
      if (info.isFile()) sourceBytes += info.size
      hash.update(JSON.stringify([relative(sourcePath, path), info.size, info.mtimeMs, info.mode, entry.isSymbolicLink()]))
      if (entry.isDirectory()) await visit(path, depth + 1)
      else if (entry.isFile() && /(?:CMakeLists\.txt|\.cmake|pyproject\.toml|setup\.py|\.gitmodules|requirements[^/]*\.txt)$/.test(entry.name) && info.size <= MiB) hash.update(await readFile(path))
    }
  }
  await visit(sourcePath, 0)
  const git = await findExecutable('git', { env })
  let revision = null, origin = null, dirty = null
  if (git) {
    const opts = { env: { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }, timeoutMs: 4000 }
    const head = await probeCommand(git, ['-C', sourcePath, 'rev-parse', '--show-toplevel'], opts)
    // Do not accidentally attribute a parent workspace repository to an unrelated checkout.
    if (head.available && resolve(head.stdout.trim()) === sourcePath) {
      const [rev, remote, status] = await Promise.all([
        probeCommand(git, ['-C', sourcePath, 'rev-parse', '--verify', 'HEAD'], opts),
        probeCommand(git, ['-C', sourcePath, 'config', '--get', 'remote.origin.url'], opts),
        probeCommand(git, ['-C', sourcePath, 'status', '--porcelain', '--untracked-files=no'], opts),
      ])
      if (rev.available && /^[a-f0-9]{40,64}$/.test(rev.stdout.trim())) revision = rev.stdout.trim()
      origin = remote.available ? remote.stdout.trim().replace(/(https?:\/\/)[^/@\s]+@/gi, '$1').slice(0, 500) : null
      dirty = status.available ? Boolean(status.stdout.trim()) : null
      hash.update(JSON.stringify({ revision, dirty, status: status.stdout }))
    }
  }
  return { fingerprint: hash.digest('hex'), inspectedEntries: count, sourceBytes, revision, origin, dirty, kind: revision ? 'git-checkout' : 'local-source-tree' }
}

export function readRuntimeJobHistory(statePath, legacyPath) {
  if (statePath !== legacyPath) {
    try { lstatSync(statePath) } catch (error) {
      if (error.code === 'ENOENT') {
        // Recovery of the writable history may replace it. Read legacy history in place.
        try {
          if (!lstatSync(legacyPath).isFile()) throw new Error('Expected a regular history file.')
          const saved = JSON.parse(readFileSync(legacyPath, 'utf8'))
          if (!Array.isArray(saved?.jobs) || (saved.version !== undefined && saved.version !== 1)) throw new Error('Unsupported job history structure.')
          return { jobs: saved.jobs }
        } catch (legacyError) {
          if (legacyError.code === 'ENOENT') return { jobs: [] }
          return { jobs: [], warning: `无法读取旧任务记录 ${legacyPath}。原件已保留。` }
        }
      }
    }
  }
  return readJobHistory(statePath)
}

export async function availableRuntimeDiskBytes(path) {
  try {
    const disk = await statfs(path)
    return Number(disk.bavail) * Number(disk.bsize)
  } catch { return null }
}

export class SourceBuildManager extends EventEmitter {
  constructor({ root, stateRoot, storage, stateDir, hardware, env = process.env, maxConcurrent = 1, maxQueued = 4, stepTimeoutMs = 30 * 60 * 1000, jobTimeoutMs = 2 * 60 * 60 * 1000 } = {}) {
    super()
    if (!root && !stateRoot) throw new SourceBuildError('A managed source-build data root is required.', 'BUILD_ROOT_REQUIRED')
    this.root = resolve(stateRoot ?? root)
    this.storage = storage
    if (!storage) mkdirSync(this.root, { recursive: true, mode: 0o700 })
    this.stateDir = resolve(stateDir ?? this.root)
    this.statePath = join(this.stateDir, 'source-builds.json'); this.env = { ...env }; this.hardwareProvider = hardware
    this.maxConcurrent = bounded(maxConcurrent, 1, 1, 2, 'maxConcurrent'); this.maxQueued = bounded(maxQueued, 4, 1, 8, 'maxQueued')
    this.stepTimeoutMs = bounded(stepTimeoutMs, 30 * 60 * 1000, 100, 60 * 60 * 1000, 'stepTimeoutMs'); this.jobTimeoutMs = bounded(jobTimeoutMs, 2 * 60 * 60 * 1000, 100, 4 * 60 * 60 * 1000, 'jobTimeoutMs')
    this.plans = new Map(); this.jobs = new Map(); this.children = new Map(); this.queue = []; this.executing = 0; this.closed = false
    const history = readRuntimeJobHistory(this.statePath, join(this.root, 'source-builds.json'))
    this.historyWarning = history.warning
    this.historyBlocked = history.blocked === true
    for (const job of history.jobs.slice(-50)) {
      if (!idPattern.test(job?.id) || typeof job.status !== 'string') continue
      if (ACTIVE.has(job.status)) Object.assign(job, { status: 'interrupted', finishedAt: now(), error: { code: 'HOST_RESTARTED', message: 'The host restarted; process ownership was not recovered. This job is not resumed automatically.' } })
      job.createdAt = typeof job.createdAt === 'string' ? job.createdAt : now()
      job.entries = Array.isArray(job.entries) ? job.entries.filter(entry => entry && Number.isSafeInteger(entry.sequence)).slice(-2000) : []
      delete job.pid
      this.jobs.set(job.id, job)
    }
    if (this.jobs.size) {
      try { this._save() } catch {
        this.historyBlocked = true
        this.historyWarning = '无法保存源码构建任务记录。修复任务记录后可保存新任务。'
      }
    }
  }
  listProfiles() { return listBuildProfiles() }
  async hardware({ refresh = false } = {}) {
    if (!refresh && this.cachedHardware && Date.now() - this.hardwareAt < 30000) return clone(this.cachedHardware)
    const value = typeof this.hardwareProvider === 'function' ? await this.hardwareProvider() : this.hardwareProvider ?? await detectHardware({ root: this.storage ? this.stateDir : this.root, env: this.env })
    this.cachedHardware = clone(value); this.hardwareAt = Date.now(); return clone(value)
  }
  _runtimeTarget(target = this.storage?.plan('runtimes')) {
    if (!target) return undefined
    return { root: target.root, diskPath: target.diskPath }
  }
  async _sourceIdentity(sourcePath) {
    const identity = await sourceIdentity(sourcePath, this.env)
    const fetched = [...this.jobs.values()].find(job => job.type === 'fetch' && job.status === 'succeeded' && job.sourcePath === sourcePath && job.sourceManifest)
    if (fetched) {
      identity.revision = fetched.sourceManifest.gitCommit; identity.origin = fetched.sourceManifest.repository
      identity.archiveSha256 = fetched.sourceManifest.sha256; identity.kind = 'verified-official-archive'
      identity.dirty = fetched.sourceManifest.sourceFingerprint ? identity.fingerprint !== fetched.sourceManifest.sourceFingerprint : null
    }
    return identity
  }
  async _tools() {
    const names = ['cmake', 'ninja', 'c++', 'cc', 'python3', 'pkg-config', 'nvcc', 'hipcc', 'curl', 'nice']
    const paths = Object.fromEntries(await Promise.all(names.map(async name => [name, ['nvcc', 'hipcc'].includes(name)
      ? await findToolkitExecutable(name, this.env) : await findExecutable(name, { env: this.env })])))
    return paths
  }
  async _sandbox(python) {
    if (platform() === 'linux' && python) {
      const probe = await probeCommand(python, ['-c', OFFLINE_EXEC_PYTHON, python, '-c', SOCKET_PROBE], { env: offlineEnv(this.env), timeoutMs: 7000 })
      return { available: probe.available, kind: 'linux-seccomp', command: python, args: ['-c', OFFLINE_EXEC_PYTHON], error: probe.error, description: 'AF_INET and AF_INET6 sockets are denied in build processes and descendants; AF_UNIX remains available.' }
    }
    if (platform() === 'darwin') {
      const path = await findExecutable('/usr/bin/sandbox-exec', { env: this.env })
      if (path) { const args = ['-p', '(version 1)(allow default)(deny network*)']; const result = await probeCommand(path, [...args, '/usr/bin/true']); return { available: result.available, kind: 'macos-sandbox', command: path, args, error: result.error, description: 'Build subprocess network access denied by sandbox-exec.' } }
    }
    return { available: false, kind: 'unavailable', error: 'An enforceable offline build sandbox is unavailable on this host. Linux requires Python plus libseccomp; macOS requires sandbox-exec.' }
  }
  async _budget(hardware, profile, jobs, sourceBytes, diskPath) {
    const total = hardware.memory?.physicalTotalBytes ?? 0, available = hardware.memory?.availableBytes
    const reserveMemoryBytes = hardware.buildBudget?.reserveMemoryBytes ?? Math.max(2 * GiB, total * 0.05)
    const processRemaining = hardware.memory?.processLimitBytes ? hardware.memory.processLimitBytes - (hardware.memory.processCurrentBytes ?? 0) : null
    const usable = processRemaining === null ? available : Math.min(available ?? Infinity, processRemaining)
    const sourceCopyBytes = profile.copySource || profile.buildSystem === 'python' ? sourceBytes : 0
    const availableDiskBytes = diskPath ? await availableRuntimeDiskBytes(diskPath) : hardware.disk?.availableBytes ?? null
    return { jobs, maxJobs: hardware.buildBudget?.maxJobs ?? Math.min(8, hardware.cpu?.availableCores ?? hardware.cpu?.logicalCores ?? 1), minimumDiskBytes: profile.minDiskBytes + sourceCopyBytes, sourceCopyBytes, availableDiskBytes, reserveMemoryBytes: Math.ceil(reserveMemoryBytes), estimatedBuildMemoryBytes: jobs * profile.memoryPerJobBytes, availableMemoryBytes: usable ?? null, gpuAllocationBytes: 0, network: 'disabled', priority: 'low', maximumStepSeconds: this.stepTimeoutMs / 1000, maximumJobSeconds: this.jobTimeoutMs / 1000 }
  }
  async plan(input = {}, { target } = {}) {
    if (this.closed) throw new SourceBuildError('Source-build manager is disposed.', 'BUILD_MANAGER_CLOSED', 503)
    const profile = getBuildProfile(input.backendId)
    if (!profile) throw new SourceBuildError('Choose a supported backendId.', 'UNKNOWN_BACKEND', 400)
    if (typeof input.sourcePath !== 'string' || !isAbsolute(input.sourcePath) || input.sourcePath.includes('\0')) throw new SourceBuildError('sourcePath must be an absolute local checkout directory.', 'INVALID_SOURCE_PATH', 400)
    let sourcePath
    try { sourcePath = await realpath(input.sourcePath); if (!(await stat(sourcePath)).isDirectory()) throw new Error('not a directory') } catch (error) { throw new SourceBuildError(`Cannot inspect source directory: ${error.message}`, 'INVALID_SOURCE_PATH', 400) }
    if (input.revision !== undefined && input.revision !== '' && !/^[a-fA-F0-9]{7,64}$/.test(input.revision)) throw new SourceBuildError('revision must be the selected checkout commit SHA, not a branch name or a shell command.', 'INVALID_REVISION', 400)
    target = this._runtimeTarget(target)
    const hardware = await this.hardware({ refresh: true }), tools = await this._tools(), sandbox = await this._sandbox(tools.python3)
    const jobs = bounded(input.jobs, hardware.buildBudget?.recommendedJobs ?? 1, 1, 8, 'jobs')
    const accelerator = input.accelerator == null || input.accelerator === 'auto' ? selectBuildAccelerator(profile, hardware) : input.accelerator
    if (!profile.accelerators.includes(accelerator)) throw new SourceBuildError(`${profile.name} does not have a verified ${accelerator} build profile.`, 'UNSUPPORTED_ACCELERATOR', 400)
    const gpu = cudaBuildDevice(profile, hardware)
    const architecture = accelerator === 'cuda' ? (gpu?.computeCapability?.replace('.', '') === '121' && profile.backendId === 'ninfer' ? '121a' : gpu?.computeCapability?.replace('.', '') ?? null) : null
    const gpuTarget = accelerator === 'rocm' ? rocmBuildTarget(hardware) : null
    const identity = await this._sourceIdentity(sourcePath)
    let dependencyDirectory = null
    if (input.dependencyDirectory !== undefined && input.dependencyDirectory !== '') {
      if (typeof input.dependencyDirectory !== 'string' || !isAbsolute(input.dependencyDirectory) || input.dependencyDirectory.includes('\0')) throw new SourceBuildError('dependencyDirectory must be an absolute local directory.', 'INVALID_DEPENDENCY_PATH')
      try { dependencyDirectory = await realpath(input.dependencyDirectory); if (!(await stat(dependencyDirectory)).isDirectory()) throw new Error('not a directory') } catch (error) { throw new SourceBuildError(`Cannot read dependencyDirectory: ${error.message}`, 'INVALID_DEPENDENCY_PATH') }
    }
    const recipe = await inspectBuildSource(profile, sourcePath, { accelerator, architecture, gpuTarget, dependencyDirectory })
    const dependencyEnv = dependencyDirectory && profile.buildSystem === 'cmake' ? { ...this.env, PKG_CONFIG_PATH: [join(dependencyDirectory, 'lib', 'pkgconfig'), join(dependencyDirectory, 'lib64', 'pkgconfig'), join(dependencyDirectory, 'share', 'pkgconfig'), this.env.PKG_CONFIG_PATH].filter(Boolean).join(delimiter) } : this.env
    const blockers = [...recipe.blockers], warnings = [...recipe.warnings, ...profile.notes], dependencies = []
    if (this.historyBlocked) blockers.push(this.historyWarning)
    const dependency = (id, available, reason, extra = {}) => { dependencies.push({ id, available, reason, ...extra }); if (available === false) blockers.push(reason) }
    dependency('offline-sandbox', sandbox.available, sandbox.available ? sandbox.description : sandbox.error, { kind: sandbox.kind })
    for (const name of profile.buildSystem === 'cmake' ? ['cmake', 'ninja', 'c++'] : ['python3', 'cmake', 'ninja', 'c++']) dependency(name, Boolean(tools[name]), tools[name] ? `${name}: ${tools[name]}` : `Missing executable: ${name}. Install it separately or provide it on the plugin host PATH.`, { path: tools[name] })
    if (accelerator === 'cuda') dependency('cuda-toolkit', Boolean(tools.nvcc), tools.nvcc ? `CUDA compiler: ${tools.nvcc}; toolkit ${hardware.cuda?.toolkitVersion ?? 'unknown'}.` : 'CUDA build requested but nvcc is missing. Supply a compatible local CUDA toolkit.')
    if (accelerator === 'rocm') dependency('hip-toolchain', Boolean(tools.hipcc), tools.hipcc ? `HIP compiler: ${tools.hipcc}.` : 'ROCm build requested but hipcc is missing. Supply a compatible local ROCm toolkit.')
    if (['cuda', 'rocm'].includes(accelerator) && platform() !== 'linux') blockers.push('Managed CUDA and ROCm source builds require Linux.')
    if (accelerator === 'cuda' && !architecture) warnings.push('No CUDA compute capability was detected. The selected source determines the build target. Runtime support is unverified.')
    if (accelerator === 'rocm' && !gpuTarget) warnings.push('No ROCm device target was detected. Runtime support is unverified.')
    if (accelerator === 'metal' && platform() !== 'darwin') blockers.push('Metal builds require macOS with an available Metal SDK.')
    if (input.revision && (!identity.revision || !identity.revision.startsWith(input.revision.toLowerCase()))) blockers.push(`Selected checkout HEAD (${identity.revision ?? 'not a Git checkout'}) does not match requested revision ${input.revision}. Checkout changes are never applied automatically.`)
    if (identity.dirty) warnings.push('The selected checkout has local modifications. Its inspected fingerprint is part of this build record.')
    if (!identity.origin) warnings.push('Source origin is unverified; this is a user-supplied local source tree, not a claim that the tree is an official release.')
    else if (!profile.repositories.some(url => identity.origin.replace(/\.git$/, '').toLowerCase() === url.toLowerCase())) warnings.push(`Checkout origin differs from the listed upstream: ${identity.origin}`)
    if (recipe.cmakeMinimumVersion && tools.cmake) {
      const version = await probeCommand(tools.cmake, ['--version'], { env: offlineEnv(this.env) }), actual = version.stdout.match(/cmake version ([\d.]+)/)?.[1]
      const parts = value => value.split('.').map(Number); const need = parts(recipe.cmakeMinimumVersion), have = parts(actual ?? '0')
      let meets = true; for (let i = 0; i < Math.max(need.length, have.length); i++) { if ((have[i] ?? 0) > (need[i] ?? 0)) break; if ((have[i] ?? 0) < (need[i] ?? 0)) { meets = false; break } }
      dependency('cmake-version', version.available && meets, `Selected source requires CMake >=${recipe.cmakeMinimumVersion}; detected ${actual ?? 'unknown'}.`)
    }
    for (const dep of recipe.dependencies) {
      if (dep.kind === 'file') dependency(dep.id, await exists(dep.path), `${dep.reason} Required path: ${dep.path}`, { path: dep.path })
      else if (dep.kind === 'pkg-config') {
        const result = tools['pkg-config'] ? await probeCommand(tools['pkg-config'], ['--print-errors', '--exists', ...dep.packages.map(value => value.replace(/(>=|<=|=|>|<)/, ' $1 '))], { env: offlineEnv(dependencyEnv) }) : null
        dependency(dep.id, Boolean(result?.available), result?.available ? `${dep.id}: ${dep.packages.join(', ')}` : `${dep.reason} Missing pkg-config requirements: ${dep.packages.join(', ')}. ${result?.stderr?.trim() ?? 'pkg-config is unavailable.'}`, { packages: dep.packages })
      }
    }
    if (profile.buildSystem === 'python') {
      const wheels = dependencyDirectory ? (await readdir(dependencyDirectory)).filter(name => name.endsWith('.whl')).slice(0, 10000) : []
      dependency('local-wheelhouse', wheels.length > 0, wheels.length ? `${wheels.length} local wheel files found. Version/ABI resolution occurs offline during the job; presence does not establish compatibility.` : 'Python source builds require dependencyDirectory containing compatible local .whl files for build and runtime requirements. No packages are downloaded automatically.', { path: dependencyDirectory, requiredPackages: recipe.buildRequirements })
      if (tools.python3) {
        const result = await probeCommand(tools.python3, ['-c', 'import sys,venv,ensurepip;print("%s.%s"%sys.version_info[:2])'], { env: offlineEnv(this.env) })
        dependency('python-venv', result.available, result.available ? `Python ${result.stdout.trim()} with venv and ensurepip.` : `Python venv/ensurepip unavailable: ${result.stderr.trim()}`)
      }
      warnings.push('Offline resolution can still fail for incompatible wheels, missing torch/kernel source or undeclared build requirements. The exact dependency error is retained in job logs.')
    }
    const budget = await this._budget(hardware, profile, jobs, identity.sourceBytes, target?.diskPath)
    if ((profile.copySource || profile.buildSystem === 'python') && identity.sourceBytes > 4 * GiB) blockers.push('Source copy exceeds the 4 GiB source-only budget. Select a checkout without generated artifacts or model files.')
    if (jobs > budget.maxJobs) blockers.push(`Requested ${jobs} jobs exceeds this host's bounded build limit ${budget.maxJobs}.`)
    if (budget.availableDiskBytes === null) blockers.push('Available build disk space could not be measured.')
    else if (budget.availableDiskBytes < budget.minimumDiskBytes) blockers.push(`Insufficient free disk: need at least ${Math.ceil(budget.minimumDiskBytes / GiB)} GiB for this backend.`)
    if (budget.availableMemoryBytes === null) blockers.push('Available host memory could not be measured.')
    else if (budget.availableMemoryBytes < budget.reserveMemoryBytes + budget.estimatedBuildMemoryBytes) blockers.push(`Insufficient available memory while reserving ${Math.ceil(budget.reserveMemoryBytes / GiB)} GiB for independent workloads. Reduce jobs or wait.`)
    const id = `build-${randomUUID()}`, isolationPrefix = join(target?.root ?? this.root, 'builds', id), buildDirectory = join(isolationPrefix, 'build'), venv = join(isolationPrefix, 'venv')
    const env = { ...(dependencyDirectory && profile.buildSystem === 'cmake' ? { PKG_CONFIG_PATH: dependencyEnv.PKG_CONFIG_PATH } : {}), CMAKE_BUILD_PARALLEL_LEVEL: String(jobs), MAX_JOBS: String(jobs), HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', PIP_NO_INDEX: '1', PYTHONNOUSERSITE: '1', ...(accelerator === 'cuda' && tools.nvcc ? { CUDACXX: tools.nvcc } : {}), ...(architecture ? { CUDAARCHS: architecture, TORCH_CUDA_ARCH_LIST: gpu?.computeCapability ?? '' } : {}), ...(gpuTarget ? { PYTORCH_ROCM_ARCH: gpuTarget } : {}) }
    const steps = []
    if (profile.buildSystem === 'cmake') {
      const configureSource = profile.copySource ? join(isolationPrefix, 'source') : sourcePath
      steps.push({ id: 'configure', command: tools.cmake ?? 'cmake', args: ['-S', configureSource, '-B', buildDirectory, '-G', 'Ninja', '-DCMAKE_BUILD_TYPE=Release', `-DCMAKE_INSTALL_PREFIX=${join(isolationPrefix, 'runtime')}`, '-DBUILD_TESTING=OFF', '-DFETCHCONTENT_FULLY_DISCONNECTED=ON', '-DFETCHCONTENT_UPDATES_DISCONNECTED=ON', ...(dependencyDirectory ? [`-DCMAKE_PREFIX_PATH=${dependencyDirectory}`] : []), ...recipe.flags], cwd: configureSource, env, network: 'disabled' })
      steps.push({ id: 'compile', command: tools.cmake ?? 'cmake', args: ['--build', buildDirectory, '--config', 'Release', ...(profile.buildAllTargets ? [] : ['--target', profile.target]), '--parallel', String(jobs)], cwd: configureSource, env, network: 'disabled' })
    } else {
      const python = join(venv, platform() === 'win32' ? 'Scripts/python.exe' : 'bin/python'), copiedSource = join(isolationPrefix, 'source'), packageRoot = join(copiedSource, recipe.sourceSubdirectory)
      steps.push({ id: 'create-venv', command: tools.python3 ?? 'python3', args: ['-m', 'venv', '--copies', venv], cwd: isolationPrefix, env, network: 'disabled' })
      const pip = ['-m', 'pip', 'install', '--no-index', '--find-links', dependencyDirectory ?? '/missing-local-wheelhouse', '--no-build-isolation']
      if (recipe.buildRequirements.length) steps.push({ id: 'build-dependencies', command: python, args: [...pip, '--only-binary=:all:', ...recipe.buildRequirements], cwd: packageRoot, env, network: 'disabled' })
      if (recipe.requirementFiles.includes('requirements/build.txt')) steps.push({ id: 'source-build-dependencies', command: python, args: [...pip, '--only-binary=:all:', '-r', join(packageRoot, 'requirements', 'build.txt')], cwd: packageRoot, env, network: 'disabled' })
      steps.push({ id: 'compile-package', command: python, args: [...pip, packageRoot], cwd: packageRoot, env: { ...env, VLLM_TARGET_DEVICE: accelerator }, network: 'disabled' })
      steps.push({ id: 'verify-package', command: python, args: ['-c', `import importlib.metadata,sysconfig,pathlib;print(importlib.metadata.version(${JSON.stringify(profile.distribution)}));p=pathlib.Path(sysconfig.get_paths()['purelib'])/${JSON.stringify(profile.module.replaceAll('.', '/') + '.py')};assert p.is_file(),'installed official server entrypoint missing: '+str(p)`], cwd: isolationPrefix, env, network: 'disabled' })
    }
    const plan = { id, backendId: profile.backendId, name: profile.name, type: 'build', sourcePath, revision: identity.revision ?? `local-${identity.fingerprint.slice(0, 16)}`, requestedRevision: input.revision ?? null, source: identity, officialRepository: profile.officialRepository, provenance: profile.provenance, isolationPrefix, buildDirectory, venv: profile.buildSystem === 'python' ? venv : null, dependencyDirectory, accelerator, architecture, gpuTarget, jobs, steps, dependencies, blockers: [...new Set(blockers)], warnings: [...new Set(warnings)], canStart: blockers.length === 0, budget, network: { mode: 'offline', enforcement: sandbox.kind }, createdAt: now(), expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString() }
    this.plans.set(id, { public: clone(plan), profile, sandbox, tools, recipe, target }); while (this.plans.size > 40) this.plans.delete(this.plans.keys().next().value)
    return clone(plan)
  }
  async start({ planId } = {}) {
    if (this.historyBlocked) throw new SourceBuildError(this.historyWarning, 'BUILD_HISTORY_UNAVAILABLE', 503)
    const record = this.plans.get(planId)
    if (!record) throw new SourceBuildError('Build plan not found. Inspect a source-build plan before starting.', 'UNKNOWN_BUILD_PLAN', 404)
    const plan = record.public
    if (Date.now() > Date.parse(plan.expiresAt)) throw new SourceBuildError('Build plan expired. Inspect the source again.', 'BUILD_PLAN_EXPIRED', 409)
    if (!plan.canStart) throw new SourceBuildError('Build prerequisites are missing.', 'BUILD_PLAN_BLOCKED', 409, { blockers: plan.blockers })
    if (this.jobs.has(planId) || record.starting) throw new SourceBuildError('This inspected plan has already been started.', 'BUILD_PLAN_USED', 409)
    record.starting = true
    try {
      if ((await this._sourceIdentity(plan.sourcePath)).fingerprint !== plan.source.fingerprint) throw new SourceBuildError('Source changed after plan inspection. Review a new plan.', 'SOURCE_CHANGED', 409)
      const hardware = await this.hardware({ refresh: true })
      const budget = await this._budget(hardware, record.profile, plan.jobs, plan.source.sourceBytes, record.target?.diskPath)
      if (budget.availableMemoryBytes === null || budget.availableMemoryBytes < budget.reserveMemoryBytes + budget.estimatedBuildMemoryBytes || budget.availableDiskBytes === null || budget.availableDiskBytes < budget.minimumDiskBytes) throw new SourceBuildError('Available memory/disk fell below the reviewed build budget. Inspect a new plan when resources are free.', 'BUILD_RESOURCE_PRESSURE', 409)
      const job = this._newJob(plan)
      this._enqueue(job, { kind: 'build', ...record })
      this.plans.delete(planId)
      return this._publicJob(job)
    } finally { record.starting = false }
  }
  _newJob(plan) {
    if (this.closed) throw new SourceBuildError('Source-build manager is disposed.', 'BUILD_MANAGER_CLOSED', 503)
    if ([...this.jobs.values()].filter(job => ACTIVE.has(job.status)).length >= this.maxConcurrent + this.maxQueued) throw new SourceBuildError('Build queue is full.', 'BUILD_QUEUE_FULL', 429)
    return { id: plan.id, type: plan.type, backendId: plan.backendId, status: 'queued', sourcePath: plan.sourcePath ?? null, revision: plan.revision, isolationPrefix: plan.isolationPrefix, buildDirectory: plan.buildDirectory ?? null, plan: clone(plan), createdAt: now(), startedAt: null, finishedAt: null, step: null, error: null, runtimeImport: null, entries: [], sequence: 0, logBytes: 0, truncated: false, cancelRequested: false }
  }
  _enqueue(job, record) {
    this._save([...this.jobs.values(), job])
    this.jobs.set(job.id, job)
    this.queue.push({ job, record })
    this.emit('job', this._publicJob(job))
    void this._pump()
  }
  async _pump() {
    while (!this.closed && this.executing < this.maxConcurrent && this.queue.length) {
      const item = this.queue.shift(); if (item.job.status !== 'queued') continue
      this.executing++; void this._execute(item.job, item.record).finally(() => { this.executing--; void this._pump() })
    }
  }
  _append(job, step, stream, value) {
    for (const raw of String(value).split(/\r?\n/).filter(Boolean)) {
      const text = raw.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').slice(0, 4000), entry = { sequence: ++job.sequence, time: now(), step, stream, text }
      job.entries.push(entry); job.retainedLogBytes = (job.retainedLogBytes ?? 0) + Buffer.byteLength(text)
      while (job.entries.length > 2000 || job.retainedLogBytes > 512 * 1024) { const removed = job.entries.shift(); job.retainedLogBytes -= Buffer.byteLength(removed.text); job.truncated = true }
      if (job.logBytes + Buffer.byteLength(text) < 4 * MiB) {
        job.logBytes += Buffer.byteLength(text)
        try { const path = join(this.stateDir, 'logs', `${job.id}.jsonl`); mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); writeFileSync(path, JSON.stringify(entry) + '\n', { flag: 'a', mode: 0o600 }) } catch (error) { job.logWriteError = error.message }
      } else job.truncated = true
    }
    this.emit('logs', { jobId: job.id, nextCursor: job.sequence })
  }
  _fail(job, error) {
    job.status = job.cancelRequested || error?.code === 'BUILD_CANCELLED' ? 'cancelled' : 'failed'
    job.runtimeImport = null
    job.error = {
      code: error?.code ?? 'BUILD_FAILED', message: String(error?.message ?? error).slice(0, 4000),
      ...(error?.details ? { details: error.details } : {}),
    }
    this._append(job, job.step, 'error', job.error.message)
  }
  async _execute(job, record) {
    try {
      job.status = 'running'
      job.startedAt = now()
      this._changed(job)
      const { target } = record
      const runtimeRoot = target?.root ?? this.root
      const directory = dirname(job.isolationPrefix)
      if (!contained(runtimeRoot, job.isolationPrefix)) throw new SourceBuildError('Build prefix must be inside the managed data root.', 'INVALID_BUILD_PREFIX', 500)
      if (record.kind === 'build') {
        if ((await this._sourceIdentity(job.plan.sourcePath)).fingerprint !== job.plan.source.fingerprint) throw new SourceBuildError('Source changed while the reviewed build was queued. Inspect a new plan.', 'SOURCE_CHANGED', 409)
        const hardware = await this.hardware({ refresh: true })
        const budget = await this._budget(hardware, record.profile, job.plan.jobs, job.plan.source.sourceBytes, target?.diskPath)
        if (budget.availableMemoryBytes === null || budget.availableMemoryBytes < budget.reserveMemoryBytes + budget.estimatedBuildMemoryBytes || budget.availableDiskBytes === null || budget.availableDiskBytes < budget.minimumDiskBytes) throw new SourceBuildError('Queued build cannot start because memory/disk is below the reviewed resource budget.', 'BUILD_RESOURCE_PRESSURE', 409)
      }
      if (job.cancelRequested) throw new SourceBuildError('Build cancelled.', 'BUILD_CANCELLED')
      if (target) {
        this.storage?.ensure(runtimeRoot)
        try { await mkdir(directory, { mode: 0o700 }) }
        catch (error) { if (error.code !== 'EEXIST') throw error }
        if (!(await lstat(directory)).isDirectory() || await realpath(directory) !== directory) {
          throw new SourceBuildError('The managed build or source directory no longer matches the reviewed destination.', 'INVALID_BUILD_PREFIX', 409)
        }
        const disk = await availableRuntimeDiskBytes(directory)
        const minimumDisk = record.kind === 'fetch' ? minimumFetchDiskBytes : job.plan.budget.minimumDiskBytes
        if (disk === null || disk < minimumDisk) throw new SourceBuildError('Available disk fell below the job requirement.', record.kind === 'fetch' ? 'FETCH_RESOURCE_PRESSURE' : 'BUILD_RESOURCE_PRESSURE', 409)
      } else {
        await mkdir(directory, { recursive: true, mode: 0o700 })
      }
      if (job.cancelRequested) throw new SourceBuildError('Build cancelled.', 'BUILD_CANCELLED')
      await mkdir(job.isolationPrefix, { mode: 0o700 })
      await mkdir(join(job.isolationPrefix, 'tmp'), { recursive: true, mode: 0o700 })
      if (record.kind === 'fetch') await this._executeFetch(job, record)
      else {
        if (record.profile.copySource || record.profile.buildSystem === 'python') {
          job.step = 'copy-source'; this._append(job, job.step, 'system', 'Copying the selected source to the isolated build prefix.')
          await cp(job.plan.sourcePath, join(job.isolationPrefix, 'source'), {
            recursive: true,
            dereference: false,
            filter: path => {
              if (job.cancelRequested) return false
              const parts = relative(job.plan.sourcePath, path).split(/[\\/]/)
              return !(record.profile.copySource && parts[0] === 'bin') && !parts.some(part => OMIT.has(part) || /^build[-_]/.test(part))
            },
          })
        }
        for (const step of job.plan.steps) { if (job.cancelRequested) throw new SourceBuildError('Build cancelled.', 'BUILD_CANCELLED'); await this._runStep(job, step, record) }
        if (job.cancelRequested) throw new SourceBuildError('Build cancelled.', 'BUILD_CANCELLED')
        if (record.profile.buildSystem === 'cmake') {
          let executable = null
          const outputRoot = record.profile.copySource ? join(job.isolationPrefix, 'source') : job.buildDirectory
          for (const candidate of record.profile.outputs) {
            const path = join(outputRoot, candidate)
            try {
              await access(path, constants.X_OK)
              if ((await stat(path)).isFile() && contained(outputRoot, await realpath(path))) { executable = path; break }
            } catch { /* Try the next documented output location. */ }
          }
          if (!executable) throw new SourceBuildError(`Build completed but the ${record.profile.target} executable was not found in the isolated build directory.`, 'BUILD_ARTIFACT_MISSING', 500)
          const libDirs = [dirname(executable), job.buildDirectory, join(job.buildDirectory, 'lib'), join(job.buildDirectory, 'ggml', 'src'), join(job.buildDirectory, 'src'), ...(job.plan.dependencyDirectory ? [join(job.plan.dependencyDirectory, 'lib'), join(job.plan.dependencyDirectory, 'lib64')] : [])]
          const runtimeEnv = { HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' }
          if (record.profile.runtimeDirectory) {
            const directory = join(job.buildDirectory, record.profile.runtimeDirectory)
            if (!await exists(directory)) throw new SourceBuildError(`Missing required kernel-plugin directory: ${directory}.`, 'BUILD_ARTIFACT_MISSING', 422)
            runtimeEnv.RADIANCE_HOME = directory
          }
          job.runtimeImport = { backendId: job.backendId, path: executable, env: runtimeEnv, libDirs: (await Promise.all(libDirs.map(async path => await exists(path) ? path : null))).filter(Boolean) }
          const hash = createHash('sha256'), file = await open(executable, 'r'); try { for await (const chunk of file.createReadStream()) hash.update(chunk) } finally { await file.close().catch(() => {}) }; job.artifactSha256 = hash.digest('hex')
        } else {
          const venv = job.plan.venv
          job.runtimeImport = { backendId: job.backendId, path: join(venv, platform() === 'win32' ? 'Scripts/python.exe' : 'bin/python'), pythonPath: join(venv, platform() === 'win32' ? 'Scripts/python.exe' : 'bin/python'), module: record.profile.module, env: { VIRTUAL_ENV: venv, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', PYTHONNOUSERSITE: '1' }, libDirs: [] }
        }
        if (target && !job.cancelRequested) {
          const { path, backendId } = job.runtimeImport
          if (await realpath(job.isolationPrefix) !== job.isolationPrefix || !contained(job.isolationPrefix, await realpath(path))) {
            throw new SourceBuildError('编译产物路径与已核对的管理目录不符。', 'INVALID_BUILD_PREFIX', 409)
          }
          const id = `${backendId}-source-${job.id.slice(6, 18)}`
          const marker = {
            schemaVersion: 1, type: 'localinfer-runtime-package', backendId, id, version: job.revision,
            executableRelativePath: relative(job.isolationPrefix, path).split(/[\\/]/).join('/'), archives: [],
          }
          await writeFile(join(job.isolationPrefix, '.localinfer-runtime.json'), JSON.stringify(marker, null, 2), { flag: 'wx', mode: 0o600 })
          job.runtimeImport.id = id
        }
        this._append(job, 'complete', 'system', 'Local source build succeeded. Runtime import is available for explicit registration; no model or GPU inference was started.')
      }
      job.status = job.cancelRequested ? 'cancelled' : 'succeeded'
    } catch (error) {
      this._fail(job, error)
    } finally {
      this._kill(job.id, 'SIGKILL')
      this.children.delete(job.id)
      job.finishedAt = now()
      job.step = null
      this._changed(job, { requireSave: false })
    }
  }
  async _runStep(job, step, record, { network = false } = {}) {
    job.step = step.id; this._append(job, step.id, 'system', JSON.stringify({ command: step.command, args: step.args, cwd: step.cwd, network: network ? job.plan.network.mode : 'disabled' })); this._save()
    let command = step.command, args = step.args
    if (!network) { if (!record.sandbox?.available) throw new SourceBuildError('Offline process sandbox is unavailable.', 'OFFLINE_SANDBOX_MISSING'); args = [...record.sandbox.args, command, ...args]; command = record.sandbox.command }
    if (record.tools.nice && platform() !== 'win32') { args = ['-n', '10', command, ...args]; command = record.tools.nice }
    const env = { ...offlineEnv(this.env, { prefix: job.isolationPrefix, jobs: job.plan.jobs, accelerator: job.plan.accelerator }), ...step.env }
    await new Promise((resolveStep, rejectStep) => {
      let child, finished = false, reason = null, stderr = '', outputBytes = 0
      const finish = error => { if (finished) return; finished = true; clearTimeout(timer); clearInterval(monitor); const owned = this.children.get(job.id); if (owned?.child === child) { this._kill(job.id, 'SIGKILL'); clearTimeout(owned.killTimer); this.children.delete(job.id) }; error ? rejectStep(error) : resolveStep() }
      const timer = setTimeout(() => { reason = new SourceBuildError(`Build step ${step.id} exceeded its bounded timeout.`, 'BUILD_TIMEOUT', 408); this._kill(job.id) }, Math.min(this.stepTimeoutMs, this.jobTimeoutMs - (Date.now() - Date.parse(job.startedAt))))
      const monitor = setInterval(async () => {
        try {
          if (job.cancelRequested) { this._kill(job.id); return }
          const disk = await statfs(job.isolationPrefix)
          if (Number(disk.bavail) * Number(disk.bsize) < 512 * MiB) { reason = new SourceBuildError('Build cancelled because available disk fell below 512 MiB.', 'BUILD_RESOURCE_PRESSURE', 409); this._kill(job.id) }
          if (record.kind === 'build') {
            const mem = platform() === 'linux' ? parseMeminfo(await readFile('/proc/meminfo', 'utf8')).availableBytes : freemem()
            if (mem !== null && mem < job.plan.budget.reserveMemoryBytes) { reason = new SourceBuildError('Build cancelled to preserve the reserved memory for independent workloads.', 'BUILD_RESOURCE_PRESSURE', 409); this._kill(job.id) }
          }
        } catch (error) { reason = new SourceBuildError(`Build resource monitoring failed: ${error.message}`, 'BUILD_RESOURCE_CHECK_FAILED', 500); this._kill(job.id) }
      }, 2000)
      try { child = spawn(command, args, { cwd: step.cwd, env, detached: platform() !== 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); this.children.set(job.id, { child, pid: child.pid, killTimer: null }) }
      catch (error) { finish(error); return }
      for (const stream of ['stdout', 'stderr']) child[stream].on('data', data => {
        outputBytes += data.length
        if (outputBytes > 16 * MiB) { reason = new SourceBuildError('Build step exceeded its 16 MiB output bound; see retained logs.', 'BUILD_LOG_LIMIT', 413); this._kill(job.id); return }
        const value = data.toString(); if (stream === 'stderr') stderr = (stderr + value).slice(-8000); this._append(job, step.id, stream, value)
      })
      child.on('error', error => finish(new SourceBuildError(`Cannot execute ${step.command}: ${error.message}`, 'BUILD_EXEC_FAILED', 500)))
      child.on('close', (code, signal) => finish(job.cancelRequested ? new SourceBuildError('Build cancelled by user.', 'BUILD_CANCELLED') : reason ?? (code === 0 ? null : new SourceBuildError(`Step ${step.id} failed (${signal ?? code}). ${stderr.trim().slice(-3000) || 'See stdout logs for compiler/dependency diagnostics.'}`, 'BUILD_STEP_FAILED', 422, { step: step.id, exitCode: code, signal }))))
    })
  }
  _kill(id, signal = 'SIGTERM') {
    const owned = this.children.get(id)
    if (!owned?.pid) return
    try { if (platform() === 'win32') owned.child.kill(signal); else process.kill(-owned.pid, signal) } catch (error) { if (error.code !== 'ESRCH') this._append(this.jobs.get(id), 'cancel', 'error', error.message) }
    if (signal !== 'SIGKILL' && !owned.killTimer) { owned.killTimer = setTimeout(() => this._kill(id, 'SIGKILL'), 1500); owned.killTimer.unref() }
  }
  cancel(id) {
    const job = this._job(id)
    if (!ACTIVE.has(job.status)) return this._publicJob(job)
    job.cancelRequested = true
    if (job.status === 'queued') { job.status = 'cancelled'; job.finishedAt = now() } else this._kill(id)
    this._append(job, job.step ?? 'cancel', 'system', 'User requested cancellation of this owned build job.')
    this._changed(job, { requireSave: false })
    return this._publicJob(job)
  }
  _job(id) { const job = this.jobs.get(id); if (!job) throw new SourceBuildError('Source-build job not found.', 'UNKNOWN_BUILD_JOB', 404); return job }
  _publicJob(job) {
    const { entries, ...value } = job
    const filename = `${job.id}.jsonl`
    let logPath = join(this.stateDir, 'logs', filename)
    if (this.stateDir !== this.root && !ACTIVE.has(job.status) && !existsSync(logPath)) {
      const legacyLog = join(this.root, 'logs', filename)
      try { if (lstatSync(legacyLog).isFile()) logPath = legacyLog }
      catch { /* The old log can be absent independently of its job record. */ }
    }
    return clone({ ...value, logPath, nextCursor: job.sequence })
  }
  list() { return [...this.jobs.values()].map(job => this._publicJob(job)).reverse() }
  get(id) { return this._publicJob(this._job(id)) }
  logs(id, { after = 0, limit = 100 } = {}) {
    const job = this._job(id), cursor = bounded(Number(after), 0, 0, Number.MAX_SAFE_INTEGER, 'after'), count = bounded(Number(limit), 100, 1, 500, 'limit')
    const entries = job.entries.filter(row => row.sequence > cursor).slice(0, count)
    return { entries: clone(entries), nextCursor: entries.at(-1)?.sequence ?? cursor, truncated: job.truncated || Boolean(job.entries.length && cursor < job.entries[0].sequence - 1), status: job.status }
  }
  async wait(id) { const job = this._job(id); if (!ACTIVE.has(job.status)) return this._publicJob(job); return new Promise(resolveWait => { const listener = value => { if (value.id === id && !ACTIVE.has(value.status)) { this.off('job', listener); resolveWait(value) } }; this.on('job', listener) }) }
  _save(jobs = [...this.jobs.values()]) {
    const retained = [...jobs.filter(job => ACTIVE.has(job.status)), ...jobs.filter(job => !ACTIVE.has(job.status)).slice(-50)]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    try {
      writeJobHistory(this.statePath, retained)
    } catch {
      throw new SourceBuildError('无法保存源码任务，请检查存储空间或目录权限后重试。', 'BUILD_HISTORY_WRITE_FAILED', 503)
    }
  }
  _changed(job, { requireSave = true } = {}) {
    try {
      this._save()
    } catch (error) {
      if (requireSave) throw error
      if (job.status === 'succeeded') this._fail(job, error)
      else if (job.error?.code !== error.code) job.historyError = error.message
    }
    this.emit('job', this._publicJob(job))
  }
  async dispose() { this.closed = true; const waits = []; for (const job of this.jobs.values()) if (ACTIVE.has(job.status)) { this.cancel(job.id); waits.push(this.wait(job.id)) }; await Promise.all(waits); this.removeAllListeners() }
  async close() { await this.dispose() }

  /** The HTTP source-only route retains direct IPv6. Setup may supply a mirror and its reviewed target. */
  async fetchSource({ backendId, revision, sha256, repository } = {}, { mirrorPrefix, ipv6 = true, target } = {}) {
    if (this.historyBlocked) throw new SourceBuildError(this.historyWarning, 'BUILD_HISTORY_UNAVAILABLE', 503)
    const profile = getBuildProfile(backendId)
    if (!profile) throw new SourceBuildError('Unknown backendId.', 'UNKNOWN_BACKEND')
    if (!/^[a-fA-F0-9]{40}$/.test(revision ?? '')) throw new SourceBuildError('Source fetch requires a full pinned 40-character Git commit SHA.', 'PINNED_REVISION_REQUIRED')
    if (!/^[a-fA-F0-9]{64}$/.test(sha256 ?? '')) throw new SourceBuildError('Source fetch requires the expected archive SHA256 from your verified source manifest.', 'SOURCE_DIGEST_REQUIRED')
    const repo = repository ?? profile.officialRepository
    if (!profile.repositories.includes(repo)) throw new SourceBuildError('Only a listed official upstream/fork repository may be fetched.', 'SOURCE_ORIGIN_NOT_ALLOWED')
    target = this._runtimeTarget(target)
    const disk = target ? await availableRuntimeDiskBytes(target.diskPath) : (await this.hardware({ refresh: true })).disk?.availableBytes
    if ((disk ?? 0) < minimumFetchDiskBytes) throw new SourceBuildError('Source fetch requires at least 2 GiB of measured free disk for the bounded archive, extraction and reserve.', 'FETCH_RESOURCE_PRESSURE', 409)
    const tools = await this._tools(), sandbox = await this._sandbox(tools.python3)
    if (!tools.curl || !tools.python3 || !sandbox.available) throw new SourceBuildError('Source fetch requires curl, Python and an enforceable offline extraction sandbox.', 'FETCH_PREREQUISITES_MISSING', 409)
    const github = repo.match(/^https:\/\/github.com\/([^/]+)\/([^/]+)$/), codeberg = repo.match(/^https:\/\/codeberg.org\/([^/]+)\/([^/]+)$/)
    const url = github ? `https://codeload.github.com/${github[1]}/${github[2]}/tar.gz/${revision.toLowerCase()}` : codeberg ? `https://codeberg.org/${codeberg[1]}/${codeberg[2]}/archive/${revision.toLowerCase()}.tar.gz` : null
    if (!url) throw new SourceBuildError('Official source archive URL is unavailable.', 'SOURCE_ARCHIVE_UNAVAILABLE')
    const transport = await engineFetchTransport(url, { mirrorPrefix, ipv6 })
    const id = `fetch-${randomUUID()}`, isolationPrefix = join(target?.root ?? this.root, 'sources', id), sourcePath = join(isolationPrefix, 'source'), archive = join(isolationPrefix, 'source.tar.gz')
    const plan = { id, type: 'fetch', backendId, revision: revision.toLowerCase(), repository: repo, expectedSha256: sha256.toLowerCase(), isolationPrefix, sourcePath, archive, jobs: 1, url, network: { mode: transport.mode, mirror: transport.mirror ?? null, proxy: false, protocols: ['https'], ipv4Fallback: !ipv6 }, createdAt: now() }
    const job = this._newJob(plan); this._enqueue(job, { kind: 'fetch', profile, tools, sandbox, transport, target }); return this._publicJob(job)
  }
  async _executeFetch(job, record) {
    const plan = job.plan
    const { url, args } = record.transport
    await this._runStep(job, { id: 'fetch-source', command: record.tools.curl, args: ['--disable', '--noproxy', '*', '--fail', ...args, '--proto', '=https', '--proto-redir', '=https', '--connect-timeout', '10', '--max-time', '180', '--max-filesize', String(128 * MiB), '--output', plan.archive, '--write-out', '\nremote_ip=%{remote_ip}\n', url], cwd: job.isolationPrefix, env: {} }, record, { network: true })
    const digest = createHash('sha256'), file = await open(plan.archive, 'r')
    try { for await (const chunk of file.createReadStream()) digest.update(chunk) } finally { await file.close().catch(() => {}) }
    const actual = digest.digest('hex'); job.sourceSha256 = actual
    if (actual !== plan.expectedSha256) throw new SourceBuildError(`Official source archive SHA256 mismatch: expected ${plan.expectedSha256}, received ${actual}. Extraction refused.`, 'SOURCE_DIGEST_MISMATCH', 422)
    await this._runStep(job, { id: 'extract-source', command: record.tools.python3, args: ['-c', EXTRACT_ARCHIVE, plan.archive, plan.sourcePath], cwd: job.isolationPrefix, env: {} }, record)
    const extractedIdentity = await sourceIdentity(plan.sourcePath, this.env)
    const manifest = { version: 1, repository: plan.repository, url: plan.url, gitCommit: plan.revision, sha256: actual, sourceFingerprint: extractedIdentity.fingerprint, fetchedAt: now(), transport: plan.network.mode, mirror: plan.network.mirror, sourcePath: plan.sourcePath }
    await writeFile(join(job.isolationPrefix, 'source-manifest.json'), JSON.stringify(manifest, null, 2), { flag: 'wx', mode: 0o600 }); job.sourceManifest = manifest; job.sourcePath = plan.sourcePath
    this._append(job, 'complete', 'system', 'Pinned source archive verified and extracted. The source is ready for build planning.')
  }
}
