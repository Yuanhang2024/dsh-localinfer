import { EventEmitter } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { constants, createReadStream, createWriteStream, mkdirSync, realpathSync } from 'node:fs'
import { access, lstat, mkdir, open, readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { arch, platform } from 'node:os'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { BACKENDS } from './backends.js'
import { cudaBuildDevice, getBuildProfile, rocmBuildTarget, selectBuildAccelerator } from './build-profiles.js'
import { detectHardware, findExecutable, probeCommand, toolkitRoots } from './hardware.js'
import { availableRuntimeDiskBytes, engineFetchTransport, OFFLINE_EXEC_PYTHON, readRuntimeJobHistory, validateMirrorPrefix } from './source-builds.js'
import { writeJobHistory } from './job-history.js'

const MiB = 1024 ** 2
const GiB = 1024 ** 3
const sha256Pattern = /^[a-f0-9]{64}$/i
const gitCommitPattern = /^[a-f0-9]{40}$/i
const identifier = /^[a-z0-9][a-z0-9_.-]{0,95}$/
const active = new Set(['queued', 'running'])
const registrationPending = job => job?.status === 'succeeded' && job.registration?.status === 'pending'
const stamp = () => new Date().toISOString()
const clone = value => structuredClone(value)

const release = (repo, tag, filename, sha256, root, limit) => ({
  filename, sha256, root, limit,
  url: `https://github.com/${repo}/releases/download/${tag}/${filename}`,
  checksums: `https://github.com/${repo}/releases/expanded_assets/${tag}`,
})
const llamaTag = 'b12977'
const llamaRoot = `llama-${llamaTag}`
const llamaGpu = ['8.6', '8.9', '10.3', '12.0', '12.1']
const llamaRelease = (filename, digest, root, limit) => release('ggml-org/llama.cpp', llamaTag, filename, digest, root, limit)
const llamaAsset = (suffix, digest) => llamaRelease(`${llamaRoot}-bin-ubuntu-${suffix}.tar.gz`, digest, llamaRoot, 320 * MiB)
const llamaCuda = (suffix, digest) => {
  const root = `cudart-${llamaRoot}-bin-ubuntu-${suffix}`
  return llamaRelease(`${root}.tar.gz`, digest, root, 760 * MiB)
}
const llamaPackage = (architecture, accelerator, assets, extra = {}) => ({
  id: `llamacpp-v1.1.1-${architecture}-${accelerator}${extra.variant ?? ''}`,
  backendId: 'llamacpp', name: 'llama.cpp', version: `v1.1.1 (${llamaTag})`, architecture,
  accelerator, platform: 'linux', minimumGlibc: '2.38', assets,
  executable: `${llamaRoot}/llama-server`, libDirs: assets.map(asset => asset.root).reverse(), ...extra,
})
function llamaDesktopPackage(platform, architecture, digest) {
  const windows = platform === 'win32'
  const target = windows ? 'windows' : 'macos'
  const suffix = windows ? `win-cpu-${architecture}.zip` : `macos-${architecture}.tar.gz`
  const asset = llamaRelease(`${llamaRoot}-bin-${suffix}`, digest, llamaRoot, 64 * MiB)
  return {
    id: `llamacpp-v1.1.1-${target}-${architecture}-cpu`,
    backendId: 'llamacpp', name: 'llama.cpp', version: `v1.1.1 (${llamaTag})`,
    platform, architecture, accelerator: 'cpu',
    ...(windows ? {} : { minimumMacOS: '13.3' }),
    assets: [{ ...asset, ipv6: true }],
    executable: `${llamaRoot}/llama-server${windows ? '.exe' : ''}`, libDirs: [llamaRoot],
  }
}

const basaltPackage = (architecture, digest) => {
  const root = `basalt-v0.7.1-linux-${architecture}`
  return {
    id: `basalt-v0.7.1-${architecture}-cuda`, backendId: 'basalt', name: 'Basalt', version: 'v0.7.1',
    platform: 'linux', architecture, accelerator: 'cuda', minimumGlibc: '2.38',
    gpuTargets: [architecture === 'arm64' ? '12.1' : '12.0'], minimumDriver: '580.95.05',
    cudaRuntime: '13.0', systemCuda: true, pythonEnvironment: true,
    assets: [release('jesdga95/basalt', 'v0.7.1', `${root}.tar.gz`, digest, root, 175 * MiB)],
    executable: `${root}/bin/basalt`, libDirs: [`${root}/bin`],
  }
}

const officialPackages = [
  llamaPackage('arm64', 'cpu', [llamaAsset('arm64', '529eec8ca95e3efda5bfe0adc5d9b14ea034dfeb43d6916028f75e74aa071b8d')]),
  llamaPackage('x64', 'cpu', [llamaAsset('x64', '59087e9af2e630a53bc41949c297b69a34d8c2b5aa6b60e1aa1fe11804d0a76b')]),
  llamaPackage('arm64', 'cuda', [
    llamaAsset('cuda-13.5-arm64', 'add44c88a3ba71f6738f7d8532786d1281a93606410e6e1cd53dd219828e0ca1'),
    llamaCuda('cuda-13.5-arm64', '30ce779518936d77631f76c507dfe944074b3b1e3018e900c4252377e1378853'),
  ], { gpuTargets: llamaGpu, cudaRuntime: '13.5', minimumDriver: '580.65.06' }),
  llamaPackage('x64', 'cuda', [
    llamaAsset('cuda-13.5-x64', '2681e4e0c6ce86cd6ff90130b830a8afbeeb8da66ecb31003c22fd9b3e12b043'),
    llamaCuda('cuda-13.5-x64', '3be25df1d65371c4d7bba014ed12b8c4f2fcc557c3df2202b781503b6b876ba2'),
  ], { gpuTargets: llamaGpu, cudaRuntime: '13.5', minimumDriver: '580.65.06' }),
  llamaDesktopPackage('darwin', 'arm64', '3eca6041c3a4e1a42c56136c34b88c55f5dc52028b8947f3e688548de1d7b1c9'),
  llamaDesktopPackage('darwin', 'x64', '3c8fd1a9910907f13bb47481499222bad2ad47d23772347cb1c16663ace83a0f'),
  llamaDesktopPackage('win32', 'arm64', '623c2062368a14660c16d837c6b9c71e36981f21ed0bb80e226ac631552f0782'),
  llamaDesktopPackage('win32', 'x64', '1c61e1b217253870cd32b1f8b066c8d9873776b30a3f26720f33468361dd78f8'),
  basaltPackage('arm64', '3107ab4d3bf323c0e22cd127d12a354bb54ff530709621ab65ec1f0b427a3dd9'),
  basaltPackage('x64', 'fe705db232cc5c79ca892654d883a2350acd5d9d451d6326186e9e8f57dbb332'),
]

const sourcePins = {
  llamacpp: {
    repository: 'https://github.com/ggml-org/llama.cpp', gitCommit: '1579b02545274244eb159d204218d8dfab37baf0',
    sha256: '4dbb399c78926173db017bf6305c2293193d6701def327ecb886790ec8016862', version: 'v1.1.1',
  },
  basalt: {
    repository: 'https://github.com/jesdga95/basalt', gitCommit: '7f065b409ba365db6a44ad12d9b7e2fac203439d',
    sha256: '8ee595a207388eef956f885eb24632a03baab44b50b25508401dc3c85ae60ae5', version: 'v0.7.1',
  },
}

// Wheel hashes published by PyPI for the exact platform and versions in Basalt v0.7.1 requirements.txt.
const wheels = {
  common: [
    ['jinja2==3.1.6', 'jinja2-3.1.6-py3-none-any.whl', '62/a1/3d680cbfd5f4b8f15abc1d571870c5fc3e594bb582bc3b64ea099db13e56', '85ece4451f492d0c13c5dd7c13a64681a86afae63a5f347908daf103ce6d2f67', 134899],
    ['tqdm==4.70.1', 'tqdm-4.70.1-py3-none-any.whl', 'a7/03/921a3d3c75785aca9ebfbfcabfbc3a1be12e2ab5265deb026d55a5a3f83e', 'c293e525e6fef9c20e8728fd4612df02a0aa31bb5fe91ecd93e123b1b7bffa73', 80199],
    ['pypdf==7.0.1', 'pypdf-7.0.1-py3-none-any.whl', 'd5/a9/ae11deef21eaac5113f8c3848da1c42423b7abeca0abc349bfec7abf4c4e', '6131b764b046282357037309e7ef2a1b7679d4a5c53eed3db2bfbf7c673ddc2b', 416136],
  ],
  arm64: [
    ['numpy==2.5.3', 'numpy-2.5.3-cp312-cp312-manylinux_2_27_aarch64.manylinux_2_28_aarch64.whl', 'f1/32/84146fc020ad3c25f805f70ab60da46fe3c540a21369754a7e4369754b6f', '76c2c1e6bfa5c84adc6434dfbf013aa92096a7985221762c8f11fedfd20fff58', 15687872],
    ['markupsafe==3.0.3', 'markupsafe-3.0.3-cp312-cp312-manylinux2014_aarch64.manylinux_2_17_aarch64.manylinux_2_28_aarch64.whl', '1e/2c/799f4742efc39633a1b54a92eec4082e4f815314869865d876824c257c1e', '3a7e8ae81ae39e62a41ec302f972ba6ae23a5c5396c8e60113e9066ef893da0d', 24332],
    ['regex==2026.9.10', 'regex-2026.9.10-cp312-cp312-manylinux2014_aarch64.manylinux_2_17_aarch64.manylinux_2_28_aarch64.whl', '89/51/3fb5fe0d32f4cf0bc982286722c729a8d6f522d2fa2d5d14a702d9fc87f8', '4c66d54042a14a503907d81861b8a5235e6d1f03d4fbc1d8767f652eaf957ac1', 800055],
    ['pyyaml==6.0.3', 'pyyaml-6.0.3-cp312-cp312-manylinux2014_aarch64.manylinux_2_17_aarch64.manylinux_2_28_aarch64.whl', 'ed/23/7a778b6bd0b9a8039df8b1b1d80e2e2ad78aa04171592c8a5c43a56a6af4', '9149cad251584d5fb4981be1ecde53a1ca46c891a79788c0df828d2f166bda28', 775116],
    ['pillow==12.3.0', 'pillow-12.3.0-cp312-cp312-manylinux_2_27_aarch64.manylinux_2_28_aarch64.whl', '25/27/ac8f99618ffd3dde21db0f4d4b1d2ab00c0880595bfd17df103f7f39fd0c', 'd9c7f76c0673154f044e9d78c8655fb4213f6ca31a836df48b40fe5d187717b9', 6266838],
    ['psutil==7.2.2', 'psutil-7.2.2-cp36-abi3-manylinux2014_aarch64.manylinux_2_17_aarch64.manylinux_2_28_aarch64.whl', '63/65/37648c0c158dc222aba51c089eb3bdfa238e621674dc42d48706e639204f', 'b0726cecd84f9474419d67252add4ac0cd9811b04d61123054b9fb6f57df6e9e', 156997],
  ],
  x64: [
    ['numpy==2.5.3', 'numpy-2.5.3-cp312-cp312-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl', '65/af/aa78d1a88805456e212b65461354cd943197fb9acecc4c90fd12295123a3', 'b7e18c623bb5c95acb3b3328861272816ba199fb531921c5d6d0b675f1fde9e3', 16717410],
    ['markupsafe==3.0.3', 'markupsafe-3.0.3-cp312-cp312-manylinux2014_x86_64.manylinux_2_17_x86_64.manylinux_2_28_x86_64.whl', '3c/2e/8d0c2ab90a8c1d9a24f0399058ab8519a3279d1bd4289511d74e909f060e', 'd6dd0be5b5b189d31db7cda48b91d7e0a9795f31430b7f271219ab30f1d3ac9d', 22947],
    ['regex==2026.9.10', 'regex-2026.9.10-cp312-cp312-manylinux2014_x86_64.manylinux_2_17_x86_64.manylinux_2_28_x86_64.whl', 'cb/f5/dcdf5e0d898024005cfcce631e3e934d111dfbe177ca0b7f253ae8a735a2', '2e67f8843f0e4b931f1fa860bf3bbe4134b714c0155cc5c7c0d7ea450230aae0', 804587],
    ['pyyaml==6.0.3', 'pyyaml-6.0.3-cp312-cp312-manylinux2014_x86_64.manylinux_2_17_x86_64.manylinux_2_28_x86_64.whl', '8b/9d/b3589d3877982d4f2329302ef98a8026e7f4443c765c46cfecc8858c6b4b', 'ba1cc08a7ccde2d2ec775841541641e4548226580ab850948cbfda66a1befcdc', 807870],
    ['pillow==12.3.0', 'pillow-12.3.0-cp312-cp312-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl', '84/21/a35af28dcc61f37ed850a2d64c65c701321dfbf25085e469d5559360cbbf', '78cb2c6865a35ab8ff8b75fd122f6033b92a62c82801110e48ddd6c936a45d91', 6940830],
    ['psutil==7.2.2', 'psutil-7.2.2-cp36-abi3-manylinux2010_x86_64.manylinux_2_12_x86_64.manylinux_2_28_x86_64.whl', 'b5/70/5d8df3b09e25bce090399cf48e452d25c935ab72dad19406c77f4e828045', '076a2d2f923fd4821644f5ba89f059523da90dc9014e85f8e45a5774ca5bc6f9', 155560],
  ],
}

// The Basalt prebuilt release uses PAX metadata and already needs CPython 3.12.
const EXTRACT_PYTHON_RUNTIME = `import pathlib, posixpath, shutil, sys, tarfile
archive, directory, root = sys.argv[1:]
dest = pathlib.Path(directory).resolve()
with tarfile.open(archive, 'r:gz') as package:
 entries, symlinks, sizes = {}, {}, 0
 for item in package:
  path = pathlib.PurePosixPath(item.name)
  if path.is_absolute() or not path.parts or path.parts[0] != root or '..' in path.parts or '\\\\' in item.name:
   raise ValueError('Unsafe archive path: ' + item.name)
  name = path.as_posix()
  if name in entries or len(entries) >= 30000:
   raise ValueError('Duplicate or excessive archive entries')
  if not (item.isfile() or item.isdir() or item.issym()):
   raise ValueError('Unsupported archive member: ' + item.name)
  if item.issym():
   target = pathlib.PurePosixPath(item.linkname)
   normalized = posixpath.normpath(posixpath.join(path.parent.as_posix(), item.linkname))
   if target.is_absolute() or '\\\\' in item.linkname or not normalized.startswith(root + '/'):
    raise ValueError('Archive symlink escapes package: ' + item.name)
   symlinks[name] = normalized
  sizes += item.size
  if sizes > 4 * 1024**3 or item.size > 2 * 1024**3:
   raise ValueError('Archive extraction size limit exceeded')
  entries[name] = item
 for name in entries:
  for parent in pathlib.PurePosixPath(name).parents:
   key = parent.as_posix()
   if key in entries and not entries[key].isdir():
    raise ValueError('Archive member has a non-directory parent')
 for name, target in symlinks.items():
  seen = {name}
  while target in symlinks:
   if target in seen: raise ValueError('Archive link cycle')
   seen.add(target)
   target = symlinks[target]
  if target not in entries: raise ValueError('Archive link target is missing')
 if not entries or (dest / root).exists(): raise ValueError('Archive destination is occupied or empty')
 for name, item in entries.items():
  path = dest / name
  if item.isdir(): path.mkdir(mode=0o755, parents=True, exist_ok=True)
  elif item.isfile():
   path.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
   with package.extractfile(item) as source, path.open('xb') as output: shutil.copyfileobj(source, output, 1024**2)
   path.chmod(0o755 if item.mode & 0o111 else 0o644)
 for name, target in symlinks.items():
  (dest / name).symlink_to(posixpath.relpath(target, posixpath.dirname(name)))
print('Verified archive extracted')
`

export class EngineSetupError extends Error {
  constructor(message, code = 'ENGINE_SETUP_ERROR', status = 400, details) {
    super(message)
    this.name = 'EngineSetupError'
    this.code = code
    this.status = status
    if (details) this.details = details
  }
}

function inside(root, path) {
  const value = relative(root, path)
  return value !== '' && value !== '..' && !value.startsWith(`..${sep}`) && !isAbsolute(value)
}

function atLeast(actual, minimum) {
  if (!/^\d+(?:\.\d+)*$/.test(actual ?? '')) return false
  const current = actual.split('.').map(Number), required = minimum.split('.').map(Number)
  for (let i = 0; i < Math.max(current.length, required.length); i++) {
    const difference = (current[i] ?? 0) - (required[i] ?? 0)
    if (difference !== 0) return difference > 0
  }
  return true
}

async function readJson(path, maxBytes = 512 * 1024) {
  const info = await lstat(path)
  if (!info.isFile() || info.size > maxBytes) throw new EngineSetupError('Package metadata is invalid or too large.', 'ENGINE_METADATA_INVALID')
  return JSON.parse(await readFile(path, 'utf8'))
}

async function sha256File(path, signal) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk)
  return hash.digest('hex')
}

function archiveIdentity(info) {
  return ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].map(key => String(info[key]))
}

function step(id, label) { return { id, label } }

function installationEnvironment(env, root) {
  const windows = platform() === 'win32'
  const system = windows ? Object.fromEntries(Object.entries(env).filter(([key]) => /^(?:SYSTEMROOT|WINDIR)$/i.test(key))) : {}
  return {
    ...system,
    PATH: env.PATH ?? env.Path ?? (windows ? '' : '/usr/local/bin:/usr/bin:/bin'), LANG: 'C', LC_ALL: 'C',
    TMPDIR: root, ...(windows ? { TEMP: root, TMP: root } : {}),
    XDG_CACHE_HOME: join(root, 'cache'), HF_HUB_OFFLINE: '1',
    TRANSFORMERS_OFFLINE: '1', PIP_NO_INDEX: '1', PIP_CONFIG_FILE: windows ? 'nul' : '/dev/null',
    PIP_DISABLE_PIP_VERSION_CHECK: '1', PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1',
    CUDA_VISIBLE_DEVICES: '', GGML_CUDA_VISIBLE_DEVICES: '', HIP_VISIBLE_DEVICES: '', ROCR_VISIBLE_DEVICES: '',
  }
}

const compileSteps = [step('fetch-source', 'Fetch pinned official source'), step('review-build', 'Check compiler and source dependencies'), step('build', 'Compile in an isolated build directory'), step('verify-runtime', 'Verify runtime CLI')]

function compileBlockers(backendId, profile, accelerator, host, source) {
  const blockers = []
  const available = host.gpus ?? []
  if (!profile) return ['This backend has no managed source-build profile. Import a compatible native runtime if available.']
  if (!['linux', 'darwin'].includes(host.os.platform)) blockers.push('The isolated source-build runner supports Linux and macOS.')
  if (!profile.accelerators.includes(accelerator)) blockers.push(`${profile.name} has no ${accelerator} source build recipe.`)
  if (['cuda', 'rocm'].includes(accelerator) && host.os.platform !== 'linux') blockers.push('Managed CUDA and ROCm source builds require Linux.')
  if (accelerator === 'cuda' && !cudaBuildDevice(profile, host)) blockers.push('CUDA compilation requires a supported NVIDIA GPU and its compute capability.')
  if (accelerator === 'cuda' && !host.cuda?.toolkitVersion) blockers.push('CUDA compilation requires the local NVIDIA CUDA toolkit (nvcc).')
  if (accelerator === 'rocm' && (!rocmBuildTarget(host) || !host.rocm?.compilerVersion)) blockers.push('ROCm compilation requires a detected AMD GPU target and a local HIP compiler.')
  if (accelerator === 'metal' && (host.os.platform !== 'darwin' || host.metal?.available !== true)) blockers.push('Metal compilation requires macOS and reported Metal support.')
  if (backendId === 'ninfer' && source !== 'local' && cudaBuildDevice(profile, host)?.computeCapability === '12.1') blockers.push('Stock Ninfer source targets 120a. For GB10 121a choose a compatible local checkout.')
  if (backendId === 'basalt' && (host.os.platform !== 'linux' || !available.some(gpu => gpu.vendor === 'nvidia' && ['12.0', '12.1'].includes(gpu.computeCapability)))) blockers.push('Basalt source setup requires a supported NVIDIA Blackwell GPU on Linux.')
  if (backendId === 'basalt' && !atLeast(host.cuda?.toolkitVersion, '13.0')) blockers.push('Basalt compilation requires CUDA 13.0 or newer.')
  if (backendId === 'radiance' && accelerator === 'cpu' && (host.cpu.architecture !== 'x64' || !host.cpu.features?.some(flag => /^avx2$/i.test(flag)))) blockers.push('Radiance CPU compilation requires x86-64 with AVX2.')
  if (backendId === 'radiance' && host.os.platform !== 'linux') blockers.push('Radiance source builds require Linux.')
  return blockers
}

function supportsLocalArchives(pkg) {
  return !pkg.pythonEnvironment && pkg.assets.length > 0 &&
    pkg.assets.every(asset => /^[a-zA-Z0-9_][a-zA-Z0-9_.+-]*\.(?:tar\.gz|zip)$/.test(asset.filename) && sha256Pattern.test(asset.sha256))
}

function packageBlockers(pkg, host, source, archivesAvailable = false) {
  const blockers = []
  if (host.os.platform !== pkg.platform || host.cpu.architecture !== pkg.architecture) return [`Package target is ${pkg.platform}/${pkg.architecture}.`]
  if (pkg.minimumGlibc && !atLeast(host.os.glibc, pkg.minimumGlibc)) blockers.push(`Requires glibc ${pkg.minimumGlibc} or newer. Detected ${host.os.glibc ?? 'no glibc version'}.`)
  if (pkg.minimumMacOS && !atLeast(host.os.productVersion, pkg.minimumMacOS)) {
    blockers.push(`Requires macOS ${pkg.minimumMacOS} or newer. Detected ${host.os.productVersion ?? 'no macOS version'}.`)
  }
  if (pkg.accelerator === 'cuda') {
    const suitable = (host.gpus ?? []).filter(gpu => gpu.vendor === 'nvidia' && (!pkg.gpuTargets || pkg.gpuTargets.includes(gpu.computeCapability)))
    if (!suitable.length) blockers.push(`Requires a detected NVIDIA ${pkg.gpuTargets ? `GPU with compute capability ${pkg.gpuTargets.join(', ')}` : 'CUDA GPU'}.`)
    else if (pkg.minimumDriver && !suitable.some(gpu => atLeast(gpu.driverVersion, pkg.minimumDriver))) blockers.push(`Requires NVIDIA driver ${pkg.minimumDriver} or newer.`)
    if (pkg.systemCuda && !host.tools.cudaLibDirs.length) blockers.push('Install the host CUDA 13 runtime libraries (cudart, cuBLAS, cuBLASLt) first.')
  }
  if (pkg.backendId === 'basalt' && pkg.architecture === 'x64' && !host.cpu.features?.includes('avx2')) blockers.push('The Basalt Linux x64 release requires AVX2.')
  if (pkg.pythonEnvironment && !host.tools.python312) blockers.push('This Basalt package needs CPython 3.12 with venv and ensurepip for the pinned serving wheels.')
  if (source !== 'archive' && !host.tools.curl && (!archivesAvailable || pkg.pythonEnvironment)) blockers.push('Install curl to download release archives.')
  if (pkg.pythonEnvironment && !host.tools.offline) blockers.push('Basalt serving setup needs Linux Python with libseccomp for the offline wheel install.')
  return blockers
}

function safeError(error) {
  return { code: error?.code ?? 'ENGINE_SETUP_FAILED', message: String(error?.message ?? error).slice(0, 2200), ...(error?.details ? { details: error.details } : {}) }
}

export class EngineSetupManager extends EventEmitter {
  constructor({ root, storage, stateDir, sourceBuilds, runtimeManager, localManifestPath, mirrors = [], hardware, env = process.env, packageCatalog = officialPackages, lookupHost } = {}) {
    super()
    if (typeof root !== 'string' || !root || typeof runtimeManager?.inspect !== 'function') throw new EngineSetupError('Engine setup requires a package root and runtime inspector.', 'ENGINE_SETUP_ROOT_REQUIRED')
    this.root = resolve(root)
    this.storage = storage
    if (!storage) {
      mkdirSync(this.root, { recursive: true, mode: 0o700 })
      this.root = realpathSync(this.root)
    }
    this.stateDir = resolve(stateDir ?? this.root)
    this.statePath = join(this.stateDir, 'engine-setup.json')
    this.sourceBuilds = sourceBuilds
    this.runtimeManager = runtimeManager
    this.localManifestPath = localManifestPath ? resolve(localManifestPath) : null
    this.hardwareProvider = hardware
    this.env = { ...env }
    this.packages = clone(packageCatalog)
    this.lookupHost = lookupHost
    this.mirrors = new Map()
    for (const value of mirrors) {
      if (!identifier.test(value?.id ?? '') || this.mirrors.has(value.id)) throw new EngineSetupError('Configured mirror IDs must be unique.', 'INVALID_MIRROR_ID')
      this.mirrors.set(value.id, { id: value.id, name: String(value.name ?? value.id).slice(0, 100), prefix: validateMirrorPrefix(value.prefix), ipv6: value.ipv6 === true })
    }
    if (env.DSH_LOCALINFER_ENGINE_MIRROR_PREFIX && !this.mirrors.has('configured')) {
      this.mirrors.set('configured', { id: 'configured', name: 'Configured mirror', prefix: validateMirrorPrefix(env.DSH_LOCALINFER_ENGINE_MIRROR_PREFIX), ipv6: false })
    }
    this.plans = new Map()
    this.jobs = new Map()
    this.queue = []
    this.running = null
    this.closed = false
    const history = readRuntimeJobHistory(this.statePath, join(this.root, 'engine-setup.json'))
    this.historyWarning = history.warning
    this.historyBlocked = history.blocked === true
    for (const [index, saved] of history.jobs.entries()) {
      if (!/^setup-[a-f0-9-]{36}$/.test(saved?.id) || !Array.isArray(saved.entries)) continue
      if (index < history.jobs.length - 24 && !registrationPending(saved)) continue
      if (active.has(saved.status)) {
        Object.assign(saved, { status: 'interrupted', finishedAt: stamp(), runtimeImport: null,
          error: { code: 'ENGINE_SETUP_INTERRUPTED', message: 'The host restarted during engine setup.' } })
        delete saved.registration
      }
      this.jobs.set(saved.id, saved)
    }
  }

  _runtimeTarget() {
    const { root, diskPath } = this.storage?.plan('runtimes') ?? { root: this.root, diskPath: this.root }
    return { root, diskPath }
  }

  async _hardware(refresh = false) {
    if (!refresh && this.hardwareCache && this.hardwareCache.until > Date.now()) return clone(this.hardwareCache.value)
    const detected = typeof this.hardwareProvider === 'function' ? await this.hardwareProvider() : this.hardwareProvider ?? (this.sourceBuilds ? await this.sourceBuilds.hardware({ refresh }) : await detectHardware({ root: this.storage ? this.stateDir : this.root, env: this.env }))
    const info = clone(detected)
    info.os = { platform: platform(), glibc: process.report?.getReport().header.glibcVersionRuntime ?? null, ...info.os }
    info.cpu = { architecture: arch(), ...info.cpu }
    const options = { env: this.env, hostPlatform: info.os.platform }
    const [curl, python, explicitPython] = await Promise.all([
      findExecutable('curl', options),
      info.os.platform === 'win32' ? null : findExecutable('python3', options),
      info.os.platform === 'linux' ? findExecutable('python3.12', options) : null,
    ])
    let python312 = info.os.platform === 'linux' ? (explicitPython ?? python) : null
    let offline = false
    if (python312) {
      const env = installationEnvironment(this.env, this.stateDir)
      const result = await probeCommand(python312, ['-I', '-B', '-c', 'import sys, venv, ensurepip; assert sys.version_info[:2] == (3,12)'], { env })
      if (!result.available) python312 = null
      else if (info.os.platform === 'linux') offline = (await probeCommand(python312, ['-I', '-B', '-c', OFFLINE_EXEC_PYTHON, python312, '-I', '-B', '-c', 'pass'], { env })).available
    }
    const target = { arm64: 'sbsa-linux', x64: 'x86_64-linux' }[info.cpu.architecture]
    const candidates = []
    if (info.os.platform === 'linux' && target && info.gpus?.some(gpu => gpu.vendor === 'nvidia')) {
      const roots = [...toolkitRoots('cuda', this.env, info.os.platform), '/usr/local/cuda-13', '/usr/local/cuda-13.0']
      for (const root of roots) candidates.push(join(root, 'targets', target, 'lib'), join(root, 'lib64'))
      candidates.push(info.cpu.architecture === 'arm64' ? '/usr/lib/aarch64-linux-gnu' : '/usr/lib/x86_64-linux-gnu')
    }
    const cudaLibDirs = []
    for (const dir of candidates) {
      try {
        const path = await realpath(dir)
        if (!cudaLibDirs.includes(path) && (await Promise.all(['libcudart.so.13', 'libcublas.so.13', 'libcublasLt.so.13'].map(name => access(join(path, name)).then(() => true, () => false)))).every(Boolean)) cudaLibDirs.push(path)
      } catch { /* CUDA toolkit candidates vary by distribution */ }
    }
    info.tools = { curl, python, python312, cudaLibDirs, offline, ...info.tools }
    this.hardwareCache = { value: clone(info), until: Date.now() + 15000 }
    return info
  }

  async _locals() {
    if (!this.localManifestPath) return []
    let rows, stage
    try {
      stage = await realpath(dirname(this.localManifestPath))
      rows = await readJson(this.localManifestPath)
    } catch { return [] }
    if (!Array.isArray(rows)) return []
    const items = []
    for (const row of rows.slice(0, 40)) {
      try {
        const request = row.request
        if (!identifier.test(request?.id ?? '') || !BACKENDS.some(backend => backend.id === request.backendId && !backend.endpointOnly)) continue
        const packageRoot = await realpath(row.packageRoot)
        if (dirname(packageRoot) !== stage || row.packageRoot !== packageRoot) continue
        const marker = await readJson(join(packageRoot, '.localinfer-runtime.json'), 32 * 1024)
        if (marker.schemaVersion !== 1 || marker.type !== 'localinfer-runtime-package' || marker.backendId !== request.backendId || marker.id !== request.id) continue
        const path = resolve(packageRoot, marker.executableRelativePath)
        if (path !== request.path || !inside(packageRoot, path) || !inside(packageRoot, await realpath(path))) continue
        const env = {}
        if (request.backendId === 'basalt' && request.env?.BASALT_PYTHON) {
          const python = await realpath(request.env.BASALT_PYTHON)
          if (!inside(packageRoot, python)) continue
          env.BASALT_PYTHON = request.env.BASALT_PYTHON
          env.PYTHONDONTWRITEBYTECODE = '1'
        }
        const libDirs = []
        let validLibs = true
        for (const dir of (request.libDirs ?? []).slice(0, 32)) {
          const target = await realpath(dir)
          const trustedCuda = /^\/usr\/local\/cuda(?:-13(?:\.\d+)?)?\/targets\/(?:sbsa|aarch64|x86_64)-linux\/lib$/.test(target)
          if (target !== packageRoot && !inside(packageRoot, target) && !trustedCuda) { validLibs = false; break }
          libDirs.push(target)
        }
        if (!validLibs) continue
        const binary = row.result?.binary ?? {}
        const capabilities = row.result?.capabilities ?? {}
        // Prefer the package's build target. Older staging manifests only contained CLI evidence.
        const evidence = capabilities.acceleratorEvidence ?? {}
        const accelerator = capabilities.cuda || evidence.cuda ? 'cuda'
          : ['cpu', 'cuda', 'rocm', 'metal'].includes(marker.accelerator) ? marker.accelerator
          : evidence.rocm ? 'rocm' : evidence.metal ? 'metal' : 'cpu'
        items.push({ id: request.id, name: request.name, version: marker.version, backendId: request.backendId, packageRoot,
          platform: binary.platform, architecture: binary.architecture, accelerator,
          runtimeImport: { id: request.id, name: request.name, backendId: request.backendId, path, env, libDirs },
        })
      } catch { /* Stale or incomplete staging rows are omitted. */ }
    }
    return items
  }

  _localBlockers(item, host) {
    const blockers = []
    if (item.platform !== host.os.platform || item.architecture !== host.cpu.architecture) blockers.push(`Staged package target is ${item.platform}/${item.architecture}.`)
    if (item.accelerator === 'cuda' && !host.gpus?.some(gpu => gpu.vendor === 'nvidia' && gpu.driverVersion)) blockers.push('This staged CUDA package requires a detected NVIDIA driver and GPU.')
    if (item.accelerator === 'metal' && (host.os.platform !== 'darwin' || host.metal?.available !== true)) blockers.push('This staged Metal package requires macOS and reported Metal support.')
    if (item.accelerator === 'rocm' && !rocmBuildTarget(host) && !host.gpus?.some(gpu => gpu.vendor === 'amd')) blockers.push('This staged ROCm package requires a detected AMD GPU.')
    return blockers
  }

  _compileOption(backend, profile, host, source) {
    const accelerator = profile ? selectBuildAccelerator(profile, host) : 'auto'
    const blockers = compileBlockers(backend.id, profile, accelerator, host, source)
    if (!this.sourceBuilds && !blockers.length) blockers.push('The source-build service is unavailable.')
    const pin = source !== 'local' ? sourcePins[backend.id] : null
    return { id: `compile-${source}`, label: source === 'local' ? 'Compile local checkout' : source === 'official' ? 'Compile upstream archive' : 'Compile through HTTPS mirror', method: 'compile', source, accelerator,
      accelerators: profile?.accelerators ?? [], available: blockers.length === 0, blockers, version: pin?.version ?? null, pin: pin ?? null,
      requiresPin: source !== 'local' && !pin, requiresMirror: source === 'mirror',
    }
  }

  async _reusableArchives(pkg, runtimeRoot) {
    const archives = new Map()
    if (!runtimeRoot || !supportsLocalArchives(pkg)) return archives
    for (const previous of [...this.jobs.values()].reverse()) {
      if (previous.method !== 'install' || previous.candidateId !== pkg.id || active.has(previous.status) ||
          !Array.isArray(previous.verifiedArchives) || typeof previous.packageRoot !== 'string') continue
      const root = previous.packageRoot
      const parent = dirname(root)
      if ((parent !== runtimeRoot && parent !== this.root) || root !== join(parent, `${pkg.id}-${previous.id.slice(6, 18)}`)) continue
      const directory = join(root, 'archives')
      try {
        if (await realpath(directory) !== directory) continue
      } catch { continue }
      for (const asset of pkg.assets) {
        if (archives.has(asset.filename)) continue
        const verified = previous.verifiedArchives.find(row => row?.name === asset.filename && row.sha256 === asset.sha256.toLowerCase())
        if (!verified || !Array.isArray(verified.identity)) continue
        const path = join(directory, asset.filename)
        try {
          const info = await lstat(path, { bigint: true })
          if (!info.isFile() || info.size < 1n || info.size > BigInt(asset.limit) ||
              !archiveIdentity(info).every((value, index) => value === verified.identity[index])) continue
          archives.set(asset.filename, { path, info })
        } catch { /* The previous archive may have been removed. */ }
      }
      if (archives.size === pkg.assets.length) break
    }
    return archives
  }

  async catalog() {
    const [hardware, locals] = await Promise.all([this._hardware(), this._locals()])
    const nativePackages = this.packages.filter(pkg => pkg.platform === hardware.os.platform && pkg.architecture === hardware.cpu.architecture)
    let runtimeRoot
    if (nativePackages.length) {
      try { runtimeRoot = this._runtimeTarget().root }
      catch (error) {
        if (!['MANAGED_STORAGE_REQUIRED', 'MANAGED_STORAGE_CHANGED', 'MANAGED_DIRECTORY_UNAVAILABLE'].includes(error.code)) throw error
      }
    }
    const cachedArchives = new Map(await Promise.all(nativePackages.map(async pkg => {
      const reusable = await this._reusableArchives(pkg, runtimeRoot)
      return [pkg.id, pkg.assets.filter(asset => reusable.has(asset.filename)).map(asset => asset.filename)]
    })))
    const backends = BACKENDS.filter(backend => backend.management !== 'endpoint').map(backend => {
      const profile = getBuildProfile(backend.id)
      const packages = nativePackages.filter(pkg => pkg.backendId === backend.id)
      const options = []
      for (const item of locals.filter(pkg => pkg.backendId === backend.id)) {
        const blockers = this._localBlockers(item, hardware)
        options.push({ id: item.id, label: item.name, version: item.version, method: 'install', source: 'local', accelerator: item.accelerator, available: !blockers.length, blockers })
      }
      for (const item of packages) {
        const target = item.platform === 'darwin' ? 'macOS' : item.platform === 'win32' ? 'Windows' : 'Linux'
        const compute = item.cudaRuntime ? `CUDA ${item.cudaRuntime}` : 'CPU'
        const label = `${item.name} ${item.version} · ${target} ${item.architecture} · ${compute}`
        const sources = supportsLocalArchives(item) ? ['official', 'mirror', 'archive'] : ['official', 'mirror']
        const cachedArchiveNames = cachedArchives.get(item.id)
        for (const source of sources) {
          const blockers = packageBlockers(item, hardware, source, cachedArchiveNames.length === item.assets.length)
          options.push({ id: item.id, label, version: item.version, method: 'install', source, accelerator: item.accelerator,
            available: !blockers.length, blockers, requiresMirror: source === 'mirror',
            ...(source === 'archive' ? { archiveNames: item.assets.map(asset => asset.filename), cachedArchiveNames } : {}),
          })
        }
      }
      if (profile) for (const source of ['official', 'mirror', 'local']) options.push(this._compileOption(backend, profile, hardware, source))
      const blockers = []
      if (backend.endpointOnly) blockers.push('Use the deployment controller for this backend.')
      else if (!options.some(row => row.method === 'install')) blockers.push('The verified package catalog has no native install option for this host. Review the source-build options.')
      return { id: backend.id, name: backend.name, repositories: profile?.repositories ?? (backend.officialSource ? [backend.officialSource] : []), options, blockers }
    })
    return { hardware, backends, mirrors: [...this.mirrors.values()].map(({ id, name }) => ({ id, name })) }
  }

  async plan(input = {}) {
    if (this.closed) throw new EngineSetupError('Engine setup is closed.', 'ENGINE_SETUP_CLOSED', 503)
    const backend = BACKENDS.find(backend => backend.id === input.backendId)
    if (!backend) throw new EngineSetupError('Unknown engine backend.', 'UNKNOWN_BACKEND', 404)
    const method = input.method ?? 'install', source = input.source ?? 'official'
    const sources = method === 'install' ? ['local', 'official', 'mirror', 'archive'] : ['local', 'official', 'mirror']
    if (!['install', 'compile'].includes(method) || !sources.includes(source)) {
      throw new EngineSetupError('Choose an installation or compilation source.', 'INVALID_ENGINE_SETUP_METHOD')
    }
    const requestedAccelerator = input.accelerator ?? 'auto'
    if (!['auto', 'cpu', 'cuda', 'rocm', 'metal'].includes(requestedAccelerator)) throw new EngineSetupError('Invalid accelerator.', 'INVALID_ACCELERATOR')
    const connectOnly = backend.management === 'endpoint'
    const hardware = connectOnly ? null : await this._hardware(true)
    const id = `setup-${randomUUID()}`
    const blockers = [], warnings = []
    if (this.historyBlocked) blockers.push(this.historyWarning)
    const plan = { id, backendId: backend.id, name: backend.name, method, source, accelerator: requestedAccelerator, candidateId: null,
      version: null, packageRoot: null, steps: [], blockers, warnings, createdAt: stamp(), expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString() }
    const record = { plan, mirror: null, tools: hardware?.tools, architecture: hardware?.cpu.architecture }
    if (connectOnly) {
      blockers.push('Connect an existing OpenAI-compatible service from the model import panel.')
    } else {
      if (source === 'mirror') {
        if (input.mirrorPrefix) record.mirror = { prefix: validateMirrorPrefix(input.mirrorPrefix), ipv6: false }
        else if (input.mirrorId) record.mirror = this.mirrors.get(input.mirrorId) ?? null
        else if (this.mirrors.size === 1) record.mirror = [...this.mirrors.values()][0]
        if (!record.mirror) blockers.push('Choose a configured mirror or enter a public HTTPS mirror prefix.')
        else plan.mirror = new URL(record.mirror.prefix).hostname
      }
      if (backend.endpointOnly) blockers.push('This engine uses its deployment controller and endpoint, with model-specific runtime pins.')
      else if (method === 'install') await this._planInstall(record, input, hardware)
      else await this._planCompile(record, input, hardware)
    }
    if (this.storage && record.target) plan.storageRoot = record.target.root
    plan.canStart = blockers.length === 0
    plan.status = plan.canStart ? 'ready' : 'blocked'
    this.plans.set(id, record)
    while (this.plans.size > 40) this.plans.delete(this.plans.keys().next().value)
    return clone(plan)
  }

  async _planInstall(record, input, host) {
    const { plan } = record
    const localArchives = plan.source === 'archive'
    const choices = plan.source === 'local' ? await this._locals() : this.packages.filter(pkg =>
      pkg.platform === host.os.platform && pkg.architecture === host.cpu.architecture && (!localArchives || supportsLocalArchives(pkg)))
    const matching = choices.filter(pkg => pkg.backendId === plan.backendId && (plan.accelerator === 'auto' || pkg.accelerator === plan.accelerator))
    if (plan.source !== 'local' && matching.length) record.target = this._runtimeTarget()
    const reuse = record.target
      ? new Map(await Promise.all(matching.map(async pkg => [pkg.id, await this._reusableArchives(pkg, record.target.root)])))
      : new Map()
    const reasons = pkg => plan.source === 'local' ? this._localBlockers(pkg, host)
      : packageBlockers(pkg, host, plan.source, reuse.get(pkg.id)?.size === pkg.assets.length)
    const candidate = input.candidateId ? matching.find(pkg => pkg.id === input.candidateId) : matching.find(pkg => ['cuda', 'metal', 'rocm'].includes(pkg.accelerator) && !reasons(pkg).length) ?? matching.find(pkg => !reasons(pkg).length) ?? matching[0]
    if (!candidate) {
      plan.blockers.push(input.candidateId ? 'The selected package is unavailable for this backend, host or accelerator.' : 'No verified package matches this backend and host. Review compilation or a verified local package.')
      return
    }
    record.candidate = candidate
    Object.assign(plan, { candidateId: candidate.id, accelerator: candidate.accelerator, version: candidate.version })
    plan.blockers.push(...reasons(candidate))
    if (plan.source === 'local') {
      plan.packageRoot = candidate.packageRoot
      plan.steps = [step('verify-runtime', 'Check the existing verified package and its local executable')]
      return
    }
    plan.packageRoot = join(record.target.root, `${candidate.id}-${plan.id.slice(6, 18)}`)
    const reusable = record.reusableArchives = reuse.get(candidate.id) ?? new Map()
    let archiveStep = step('download', 'Download the selected release archives')
    if (localArchives) {
      await this._reviewLocalArchives(record, input.archiveDir)
      archiveStep = step('stage-archives', reusable.size
        ? 'Stage reviewed local or previously verified release archives'
        : 'Copy the selected local release archives')
    } else {
      const pendingDownloads = candidate.assets.filter(asset => !reusable.has(asset.filename))
      if (pendingDownloads.some(asset => asset.ipv6)) {
        plan.warnings.push('This package downloads over IPv6. Choose an IPv6-capable HTTPS mirror if the official host has no IPv6 route.')
      }
      if (reusable.size) {
        archiveStep = pendingDownloads.length
          ? step('download', 'Reuse verified archives and download the missing files')
          : step('stage-archives', 'Reuse verified archives from earlier installation attempts')
      }
    }
    plan.assets = candidate.assets.map(({ filename, sha256, url, checksums }) => ({
      filename, sha256, url, checksums, ...(reusable.has(filename) ? { reuse: true } : {}),
    }))
    plan.steps = [archiveStep,
      step('verify', 'Verify SHA-256 and extract to the isolated package'),
      ...(candidate.pythonEnvironment ? [step('python', 'Install pinned PyPI wheels into a private Python environment')] : []), step('verify-runtime', 'Verify runtime CLI')]
    record.requiredDisk = candidate.assets.reduce((sum, asset) => sum + 3 * asset.limit, candidate.pythonEnvironment ? 256 * MiB : 64 * MiB)
    const disk = await availableRuntimeDiskBytes(record.target.diskPath)
    if (disk === null || disk < record.requiredDisk) plan.blockers.push('Insufficient measured free space for archives and isolated extraction.')
    if (candidate.pythonEnvironment && plan.source === 'mirror') plan.warnings.push('The release archive uses the selected mirror. Serving wheels come from their pinned PyPI files.')
  }

  async _reviewLocalArchives(record, archiveDir) {
    const { plan, candidate, reusableArchives } = record
    if (archiveDir === undefined || archiveDir === '') {
      for (const { filename } of candidate.assets) {
        if (!reusableArchives.has(filename)) plan.blockers.push(`Choose an archive directory containing ${filename}.`)
      }
      return
    }
    if (typeof archiveDir !== 'string' || !isAbsolute(archiveDir) || archiveDir.length > 4096 || /[\x00-\x1f\x7f]/.test(archiveDir)) {
      plan.blockers.push('Enter the absolute path to the directory containing the release archives.')
      return
    }
    let directory
    try {
      directory = await realpath(archiveDir)
      if (!(await lstat(directory)).isDirectory()) throw new Error()
    } catch {
      if (reusableArchives.size !== candidate.assets.length) {
        plan.blockers.push('The archive directory could not be opened.')
      }
      return
    }
    record.archiveFiles = new Map()
    for (const asset of candidate.assets) {
      const path = join(directory, asset.filename)
      try {
        const info = await lstat(path, { bigint: true })
        if (!info.isFile() || info.size < 1n || info.size > BigInt(asset.limit)) throw new Error()
        await access(path, constants.R_OK)
        record.archiveFiles.set(asset.filename, { path, info })
        reusableArchives.delete(asset.filename)
      } catch {
        if (!reusableArchives.has(asset.filename)) {
          plan.blockers.push(`Expected a readable regular archive named ${asset.filename} within its size limit.`)
        }
      }
    }
  }

  async _planCompile(record, input, host) {
    const { plan } = record
    const profile = getBuildProfile(plan.backendId)
    plan.accelerator = plan.accelerator === 'auto' && profile ? selectBuildAccelerator(profile, host) : plan.accelerator
    plan.blockers.push(...compileBlockers(plan.backendId, profile, plan.accelerator, host, plan.source))
    if (!profile) return
    if (!this.sourceBuilds) { plan.blockers.push('The source-build service is unavailable.'); return }
    if (input.jobs !== undefined && (!Number.isSafeInteger(input.jobs) || input.jobs < 1 || input.jobs > 8)) throw new EngineSetupError('Build jobs must be an integer from 1 to 8.', 'INVALID_BUILD_JOBS')
    if (this.storage) record.target = this._runtimeTarget()
    const buildInput = { backendId: plan.backendId, accelerator: plan.accelerator, ...(input.jobs === undefined ? {} : { jobs: input.jobs }), ...(input.dependencyDirectory ? { dependencyDirectory: input.dependencyDirectory } : {}) }
    record.buildInput = buildInput
    plan.steps = compileSteps.slice(plan.source === 'local' ? 1 : 0)
    if (plan.backendId === 'basalt' && (!host.tools.python312 || !host.tools.offline || !host.tools.curl)) plan.blockers.push('Basalt requires CPython 3.12, libseccomp and curl to prepare its pinned serving environment.')
    if (plan.source === 'local') {
      if (typeof input.sourcePath !== 'string' || !isAbsolute(input.sourcePath)) { plan.blockers.push('Select the absolute path to the trusted engine checkout.'); return }
      if (plan.blockers.length) return
      const buildPlan = await this.sourceBuilds.plan({ ...buildInput, sourcePath: input.sourcePath, ...(input.revision ? { revision: input.revision } : {}) }, { target: record.target })
      record.localBuildPlan = buildPlan
      plan.sourcePath = buildPlan.sourcePath
      plan.packageRoot = buildPlan.isolationPrefix
      plan.blockers.push(...buildPlan.blockers)
      plan.warnings.push(...buildPlan.warnings)
      plan.budget = buildPlan.budget
      return
    }
    const defaultPin = sourcePins[plan.backendId]
    const repository = input.repository || defaultPin?.repository || profile.officialRepository
    const sameDefault = defaultPin?.repository === repository
    const gitCommit = input.gitCommit || input.revision || (sameDefault ? defaultPin.gitCommit : '')
    const sha256 = input.sha256 || (sameDefault && gitCommit === defaultPin.gitCommit ? defaultPin.sha256 : '')
    if (!profile.repositories.includes(repository)) plan.blockers.push('Choose one of the configured upstream repositories for this backend.')
    if (!gitCommitPattern.test(gitCommit) || !sha256Pattern.test(sha256)) plan.blockers.push('Supply the exact upstream Git commit and expected SHA-256 for its official source archive.')
    if (input.sourceUrl) plan.blockers.push('The official archive URL is derived from the approved repository and Git commit.')
    if (!host.tools.curl || !host.tools.python) plan.blockers.push('Fetching source requires curl and Python 3.')
    if (profile.buildSystem === 'python' && !input.dependencyDirectory) plan.blockers.push('Choose an isolated local directory with the required Python and accelerator wheels.')
    const disk = record.target ? await availableRuntimeDiskBytes(record.target.diskPath) : host.disk?.availableBytes
    if ((disk ?? 0) < profile.minDiskBytes) plan.blockers.push(`Compilation requires at least ${Math.ceil(profile.minDiskBytes / GiB)} GiB of measured free space.`)
    plan.pin = { repository, gitCommit, sha256 }
    plan.version = sameDefault && gitCommit === defaultPin.gitCommit ? defaultPin.version : null
    record.pin = { backendId: plan.backendId, repository, revision: gitCommit, sha256 }
    plan.warnings.push('The isolated build will check exact dependency and compiler requirements after inspecting the fetched source.')
  }

  start(input) {
    if (this.closed) throw new EngineSetupError('Engine setup is closed.', 'ENGINE_SETUP_CLOSED', 503)
    if (this.historyBlocked) throw new EngineSetupError(this.historyWarning, 'ENGINE_SETUP_HISTORY_UNAVAILABLE', 503)
    const planId = typeof input === 'string' ? input : input?.planId
    const record = this.plans.get(planId)
    if (!record) throw new EngineSetupError('Review a setup plan before starting.', 'UNKNOWN_ENGINE_SETUP_PLAN', 404)
    const { plan } = record
    if (Date.now() > Date.parse(plan.expiresAt)) throw new EngineSetupError('The setup plan expired. Review a new plan.', 'ENGINE_SETUP_PLAN_EXPIRED', 409)
    if (!plan.canStart) throw new EngineSetupError('Engine setup has unresolved prerequisites.', 'ENGINE_SETUP_BLOCKED', 409, { blockers: plan.blockers })
    if ([...this.jobs.values()].filter(job => active.has(job.status)).length >= 4) throw new EngineSetupError('The engine setup queue is full.', 'ENGINE_SETUP_QUEUE_FULL', 429)
    const job = { id: planId, backendId: plan.backendId, name: plan.name, method: plan.method, source: plan.source, accelerator: plan.accelerator,
      candidateId: plan.candidateId, version: plan.version, packageRoot: plan.packageRoot, status: 'queued', stage: 'queued', entries: [],
      error: null, runtimeImport: null, registeredRuntimeId: null, sourceBuildJobId: null, sourceFetchJobId: null, createdAt: stamp(), startedAt: null, finishedAt: null,
      ...(input?.register === true ? { registration: { status: 'pending' } } : {}),
    }
    this._save([...this.jobs.values(), job])
    this.plans.delete(planId)
    this.jobs.set(job.id, job)
    this.queue.push({ job, record })
    this.emit('change', clone(job))
    this._pump()
    return this.get(job.id)
  }

  _pump() {
    if (this.closed || this.running) return
    let item
    while (this.queue.length) {
      const possible = this.queue.shift()
      if (possible.job.status === 'queued') { item = possible; break }
    }
    if (!item) return
    const controller = new AbortController()
    const worker = { id: item.job.id, controller, done: null }
    this.running = worker
    worker.done = Promise.resolve().then(() => this._execute(item, controller.signal)).finally(() => {
      this.running = null
      this._pump()
    })
  }

  _job(id) {
    const job = this.jobs.get(id)
    if (!job) throw new EngineSetupError('Engine setup job not found.', 'UNKNOWN_ENGINE_SETUP_JOB', 404)
    return job
  }

  get(id) { return clone(this._job(id)) }

  list() { return [...this.jobs.values()].reverse().map(job => ({ ...clone(job), entries: clone(job.entries.slice(-20)) })) }

  pendingActivities(backendId) {
    return [...this.jobs.values()].filter(job => job.backendId === backendId && (active.has(job.status) || registrationPending(job)))
      .map(({ id, status, registration }) => ({ id, type: 'engine-setup', status, ...(registration ? { registration: clone(registration) } : {}) }))
  }

  recordRegistration(id, registration) {
    const job = this._job(id)
    const previous = job.registration, previousRuntimeId = job.registeredRuntimeId
    job.registration = clone(registration)
    if (registration.status === 'ready') job.registeredRuntimeId = registration.runtimeId
    try {
      this._changed(job)
    } catch (error) {
      job.registration = previous
      job.registeredRuntimeId = previousRuntimeId
      throw error
    }
  }

  cancel(id) {
    const job = this._job(id)
    if (!active.has(job.status)) return this.get(id)
    if (job.status === 'queued') {
      Object.assign(job, { status: 'cancelled', stage: 'cancelled', finishedAt: stamp() })
      delete job.registration
    }
    if (this.running?.id === id) this.running.controller.abort()
    this._entry(job, 'system', 'Cancellation requested.')
    this._changed(job, { requireSave: false })
    return this.get(id)
  }

  async wait(id) {
    const job = this._job(id)
    if (!active.has(job.status)) return this.get(id)
    return new Promise(resolveWait => {
      const listener = value => {
        if (value.id !== id || active.has(value.status)) return
        this.off('change', listener)
        resolveWait(value)
      }
      this.on('change', listener)
    })
  }

  async close() {
    this.closed = true
    for (const job of this.jobs.values()) if (active.has(job.status)) this.cancel(job.id)
    await this.running?.done
    this.removeAllListeners()
  }

  async dispose() { await this.close() }

  _save(jobs = [...this.jobs.values()]) {
    const retained = jobs.filter(job => !active.has(job.status) && !registrationPending(job))
    const expired = new Set(retained.slice(0, -24).map(job => job.id))
    try {
      writeJobHistory(this.statePath, jobs.filter(job => !expired.has(job.id)))
    } catch {
      throw new EngineSetupError('无法保存引擎任务，请检查存储空间或目录权限后重试。', 'ENGINE_SETUP_HISTORY_WRITE_FAILED', 503)
    }
    for (const id of expired) this.jobs.delete(id)
  }

  _changed(job, { requireSave = true } = {}) {
    try {
      this._save()
    } catch (error) {
      if (requireSave) throw error
      // Only a saved completion can trigger runtime registration.
      if (job.status === 'succeeded') this._fail(job, error)
      else if (job.error?.code !== error.code) job.historyError = error.message
    }
    this.emit('change', clone(job))
  }

  _entry(job, stream, line, step = job.stage) {
    const text = String(line ?? '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').slice(0, 1800)
    if (!text) return
    job.entries.push({ sequence: (job.entries.at(-1)?.sequence ?? 0) + 1, time: stamp(), step, stream, text })
    if (job.entries.length > 120) job.entries.shift()
  }

  _stage(job, value, message) {
    job.stage = value
    if (message) this._entry(job, 'system', message)
    this._changed(job)
  }

  _fail(job, error, cancelled = false) {
    job.status = cancelled ? 'cancelled' : 'failed'
    job.stage = job.status
    job.runtimeImport = null
    job.registeredRuntimeId = null
    delete job.registration
    job.error = cancelled ? { code: 'ENGINE_SETUP_CANCELLED', message: 'Engine setup was cancelled.' } : safeError(error)
    this._entry(job, 'error', job.error.message)
  }

  async _execute({ job, record }, signal) {
    try {
      signal.throwIfAborted()
      Object.assign(job, { status: 'running', startedAt: stamp() })
      this._changed(job)
      const result = job.method === 'install' ? await this._install(job, record, signal) : await this._compile(job, record, signal)
      signal.throwIfAborted()
      job.runtimeImport = result
      const existing = this.runtimeManager.list?.().find(runtime => runtime.status === 'ready' && runtime.backendId === result.backendId && runtime.path === result.path)
      if (existing) {
        job.registeredRuntimeId = existing.id
        if (job.registration?.status === 'pending') job.registration = { status: 'ready', runtimeId: existing.id }
      }
      Object.assign(job, { status: 'succeeded', stage: 'complete' })
      this._entry(job, 'system', 'Engine setup succeeded. Runtime registration is available.')
    } catch (error) {
      this._fail(job, error, signal.aborted)
    } finally {
      job.finishedAt = stamp()
      this._changed(job, { requireSave: false })
    }
  }

  async _run(job, command, args, { signal, cwd, timeout = 180000 } = {}) {
    signal.throwIfAborted()
    const env = installationEnvironment(this.env, cwd)
    await new Promise((finish, reject) => {
      let child, force, reason, timer, size = 0, stderr = '', ended = false
      const kill = name => {
        if (!child?.pid) return
        try {
          if (platform() === 'win32') child.kill(name)
          else process.kill(-child.pid, name)
        } catch (error) { if (error.code !== 'ESRCH') this._entry(job, 'error', error.message) }
      }
      const stop = error => {
        reason ??= error
        kill('SIGTERM')
        if (!force) force = setTimeout(() => kill('SIGKILL'), 500)
      }
      const abort = () => stop(new EngineSetupError('Engine setup was cancelled.', 'ENGINE_SETUP_CANCELLED', 409))
      const done = error => {
        if (ended) return
        ended = true
        clearTimeout(timer)
        clearTimeout(force)
        signal.removeEventListener('abort', abort)
        if (reason) kill('SIGKILL')
        error ? reject(error) : finish()
      }
      try { child = spawn(command, args, { cwd, env, detached: platform() !== 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }) }
      catch (error) { done(error); return }
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
      timer = setTimeout(() => stop(new EngineSetupError(`Engine setup step ${job.stage} timed out.`, 'ENGINE_SETUP_TIMEOUT', 408)), timeout)
      for (const stream of ['stdout', 'stderr']) {
        child[stream].setEncoding('utf8')
        child[stream].on('data', text => {
          size += Buffer.byteLength(text)
          if (size > 4 * MiB) { stop(new EngineSetupError('Engine setup output exceeded its log limit.', 'ENGINE_SETUP_LOG_LIMIT', 422)); return }
          if (stream === 'stderr') stderr = (stderr + text).slice(-1200)
          for (const line of text.trimEnd().split(/\r?\n/)) this._entry(job, stream, line)
        })
      }
      child.on('error', done)
      child.on('close', (code, childSignal) => done(reason ?? (code === 0 ? null : new EngineSetupError(`Engine setup step ${job.stage} failed (${childSignal ?? code}). ${stderr.trim()}`, 'ENGINE_SETUP_STEP_FAILED', 422))))
    })
  }

  async _download(job, record, asset, target, signal, mirror) {
    if (!/^[a-zA-Z0-9_.+-]+$/.test(asset.filename) || !sha256Pattern.test(asset.sha256)) throw new EngineSetupError('The pinned archive entry is invalid.', 'ENGINE_ARCHIVE_PIN_INVALID')
    this._entry(job, 'system', `Downloading ${asset.filename}`)
    const transport = await engineFetchTransport(asset.url, {
      mirrorPrefix: mirror?.prefix, ipv6: asset.ipv6 === true || mirror?.ipv6 === true, lookupHost: this.lookupHost,
    })
    const archive = join(target, asset.filename)
    await this._run(job, record.tools.curl, ['--disable', '--noproxy', '*', '--fail', '--silent', '--show-error', ...transport.args,
      '--proto', '=https', '--proto-redir', '=https', '--connect-timeout', '10', '--max-time', '240', '--speed-limit', '1024', '--speed-time', '45',
      '--max-filesize', String(asset.limit), '--output', archive, '--write-out', 'HTTP %{http_code}\n', transport.url,
    ], { cwd: target, signal, timeout: 250000 })
    const info = await lstat(archive)
    if (!info.isFile() || info.size > asset.limit) throw new EngineSetupError(`Archive size exceeded its limit for ${asset.filename}.`, 'ENGINE_ARCHIVE_SIZE', 422)
    const sha256 = await sha256File(archive, signal)
    if (sha256 !== asset.sha256.toLowerCase()) throw new EngineSetupError(`SHA-256 mismatch for ${asset.filename}.`, 'ENGINE_ARCHIVE_DIGEST_MISMATCH', 422)
    this._entry(job, 'system', `SHA-256 verified for ${asset.filename}`)
    return { archive, name: asset.filename, sha256, bytes: info.size, source: asset.url, transport: transport.mode, ...(transport.mirror ? { mirror: transport.mirror } : {}) }
  }

  async _stageLocalArchive(job, entry, asset, target, signal) {
    signal.throwIfAborted()
    const changed = () => new EngineSetupError(`The reviewed archive changed: ${asset.filename}. Review a new plan.`, 'ENGINE_ARCHIVE_CHANGED', 409)
    if (!entry) throw changed()
    const source = await open(entry.path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0))
      .catch(() => { throw changed() })
    try {
      const sameFile = info => info.isFile() && ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(key => info[key] === entry.info[key])
      if (!sameFile(await source.stat({ bigint: true }))) throw changed()
      const archive = join(target, asset.filename)
      const expectedSize = Number(entry.info.size)
      const hash = createHash('sha256')
      let bytes = 0
      const checksumming = new Transform({
        transform(chunk, _encoding, callback) {
          bytes += chunk.length
          hash.update(chunk)
          callback(null, chunk)
        },
      })
      await pipeline(
        source.createReadStream({ autoClose: false, start: 0, end: expectedSize - 1 }),
        checksumming, createWriteStream(archive, { flags: 'wx', mode: 0o600 }), { signal },
      )
      if (bytes !== expectedSize || !sameFile(await source.stat({ bigint: true }))) throw changed()
      const sha256 = hash.digest('hex')
      if (sha256 !== asset.sha256.toLowerCase()) {
        throw new EngineSetupError(`SHA-256 mismatch for ${asset.filename}.`, 'ENGINE_ARCHIVE_DIGEST_MISMATCH', 422)
      }
      this._entry(job, 'system', `SHA-256 verified for ${asset.filename}`)
      return { archive, name: asset.filename, sha256, bytes, source: asset.url, transport: 'local-archive' }
    } finally {
      await source.close()
    }
  }

  async _basaltPython(job, record, root, signal, requirements) {
    this._stage(job, 'python', 'Preparing a private CPython 3.12 environment with pinned Basalt wheels.')
    const specs = [...wheels.common, ...wheels[record.architecture]]
    const required = (await readFile(requirements, 'utf8')).split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#')).sort()
    if (JSON.stringify(required) !== JSON.stringify(specs.map(spec => spec[0]).sort())) throw new EngineSetupError('This Basalt source uses a different serving dependency set. Select the supported v0.7.1 source or release.', 'ENGINE_BASALT_WHEEL_PIN_MISMATCH', 422)
    const python = record.tools.python312, wheelDir = join(root, 'wheels'), venv = join(root, 'venv')
    await mkdir(wheelDir, { mode: 0o700 })
    const receipts = []
    for (const [, filename, upstreamPath, sha256, limit] of specs) {
      const asset = { filename, sha256, limit, url: `https://files.pythonhosted.org/packages/${upstreamPath}/${filename}` }
      const { archive, ...receipt } = await this._download(job, record, asset, wheelDir, signal)
      receipts.push(receipt)
    }
    const lock = join(root, 'requirements-hashed.txt')
    await writeFile(lock, specs.map(([pin, , , sha256]) => `${pin} --hash=sha256:${sha256}`).join('\n') + '\n', { flag: 'wx', mode: 0o600 })
    await writeFile(join(root, 'wheel-receipt.json'), JSON.stringify(receipts, null, 2), { flag: 'wx', mode: 0o600 })
    await this._run(job, python, ['-I', '-B', '-c', OFFLINE_EXEC_PYTHON, python, '-I', '-B', '-m', 'venv', '--copies', venv], { cwd: root, signal, timeout: 60000 })
    const interpreter = join(venv, 'bin', 'python')
    await this._run(job, python, ['-I', '-B', '-c', OFFLINE_EXEC_PYTHON, interpreter, '-I', '-B', '-m', 'pip', '--isolated', 'install', '--no-index', '--no-cache-dir', '--no-compile', '--only-binary=:all:', '--require-hashes', '--find-links', wheelDir, '-r', lock], { cwd: root, signal, timeout: 120000 })
    return interpreter
  }

  async _verifyRuntime(job, input, signal) {
    this._stage(job, 'verify-runtime', 'Probing the executable and serving CLI with GPU visibility disabled.')
    signal.throwIfAborted()
    const result = await this.runtimeManager.inspect(input)
    signal.throwIfAborted()
    if (result.status !== 'ready') throw new EngineSetupError(result.validationError?.message ?? 'The prepared executable failed runtime verification.', result.validationError?.code ?? 'ENGINE_RUNTIME_VERIFY_FAILED', 422)
    job.version = result.version || job.version
  }

  async _install(job, record, signal) {
    if (job.source === 'local') {
      const candidate = (await this._locals()).find(item => item.id === record.candidate.id && item.packageRoot === record.candidate.packageRoot)
      if (!candidate || JSON.stringify(candidate.runtimeImport) !== JSON.stringify(record.candidate.runtimeImport)) throw new EngineSetupError('The staged package changed since plan review.', 'ENGINE_STAGED_PACKAGE_CHANGED', 409)
      await this._verifyRuntime(job, candidate.runtimeImport, signal)
      return candidate.runtimeImport
    }
    const runtimeRoot = record.target.root
    const pkg = record.candidate, root = job.packageRoot
    if (dirname(root) !== runtimeRoot) throw new EngineSetupError('The package path must be within the managed runtime directory.', 'ENGINE_SETUP_ROOT_REQUIRED', 500)
    this.storage?.ensure(runtimeRoot)
    const disk = await availableRuntimeDiskBytes(runtimeRoot)
    if (disk === null || disk < record.requiredDisk) throw new EngineSetupError('Available disk fell below the package requirement.', 'ENGINE_DISK_PRESSURE', 409)
    signal.throwIfAborted()
    await mkdir(root, { mode: 0o700 })
    const archiveDir = join(root, 'archives')
    await mkdir(archiveDir, { mode: 0o700 })
    const localArchives = job.source === 'archive'
    const reused = record.reusableArchives
    const canStageAll = localArchives || reused.size === pkg.assets.length
    this._stage(job, canStageAll ? 'stage-archives' : 'download', `Preparing ${pkg.name} ${pkg.version}.`)
    const receipts = []
    for (const asset of pkg.assets) {
      const reusable = reused.get(asset.filename)
      const entry = reusable ?? record.archiveFiles?.get(asset.filename)
      if (reusable) this._entry(job, 'system', `Reusing previously verified archive ${asset.filename}`)
      const receipt = localArchives || reusable
        ? await this._stageLocalArchive(job, entry, asset, archiveDir, signal)
        : await this._download(job, record, asset, archiveDir, signal, record.mirror)
      if (reusable) receipt.transport = 'verified-archive-reuse'
      receipts.push(receipt)
      if (supportsLocalArchives(pkg)) {
        const info = await lstat(receipt.archive, { bigint: true })
        job.verifiedArchives ??= []
        job.verifiedArchives.push({ name: receipt.name, sha256: receipt.sha256, identity: archiveIdentity(info) })
        this._changed(job)
      }
    }
    this._stage(job, 'verify', 'Extracting checksum-verified release archives.')
    for (const [index, asset] of pkg.assets.entries()) {
      const { archive } = receipts[index]
      if (asset.filename.endsWith('.zip')) {
        const { extractEngineZip } = await import('./engine-zip.js')
        await extractEngineZip(archive, root, { root: asset.root, signal })
        this._entry(job, 'system', `Verified archive extracted: ${asset.filename}`)
      } else if (asset.filename.endsWith('.tar.gz') && pkg.pythonEnvironment) {
        await this._run(job, record.tools.python312, ['-I', '-B', '-c', EXTRACT_PYTHON_RUNTIME, archive, root, asset.root], { cwd: root, signal, timeout: 180000 })
      } else if (asset.filename.endsWith('.tar.gz')) {
        const { extractEngineTar } = await import('./engine-tar.js')
        const deadline = AbortSignal.timeout(180000)
        try {
          await extractEngineTar(archive, root, { root: asset.root, signal: AbortSignal.any([signal, deadline]) })
        } catch (error) {
          if (deadline.aborted && !signal.aborted) throw new EngineSetupError('Engine archive extraction timed out.', 'ENGINE_SETUP_TIMEOUT', 408)
          throw error
        }
        this._entry(job, 'system', `Verified archive extracted: ${asset.filename}`)
      } else {
        throw new EngineSetupError('The release archive format is unsupported.', 'ENGINE_ARCHIVE_FORMAT', 422)
      }
    }
    const path = join(root, pkg.executable)
    if (!inside(root, await realpath(path))) throw new EngineSetupError('The release executable escaped the package directory.', 'ENGINE_ARCHIVE_PATH', 422)
    const env = {}
    const libDirs = [...pkg.libDirs.map(path => join(root, path)), ...(pkg.systemCuda ? record.tools.cudaLibDirs : [])]
    if (pkg.pythonEnvironment) {
      env.BASALT_PYTHON = await this._basaltPython(job, record, root, signal, join(dirname(dirname(path)), 'requirements.txt'))
      env.PYTHONDONTWRITEBYTECODE = '1'
    }
    const id = `${pkg.id.slice(0, 76)}-${job.id.slice(6, 18)}`
    const input = { id, name: `${pkg.name} ${pkg.version} · ${pkg.accelerator.toUpperCase()}`, backendId: pkg.backendId, path, env, libDirs }
    await this._verifyRuntime(job, input, signal)
    await writeFile(join(root, 'archive-receipt.json'), JSON.stringify(receipts.map(({ archive, ...receipt }) => receipt), null, 2), { flag: 'wx', mode: 0o600 })
    const marker = { schemaVersion: 1, type: 'localinfer-runtime-package', backendId: pkg.backendId, id, version: job.version, accelerator: pkg.accelerator, executableRelativePath: pkg.executable, archives: receipts.map(({ name, sha256 }) => ({ name, sha256 })) }
    await writeFile(join(root, '.localinfer-runtime.json'), JSON.stringify(marker, null, 2), { flag: 'wx', mode: 0o600 })
    return input
  }

  async _waitForBuild(job, child, slot, signal) {
    job[slot] = child.id
    try {
      this._changed(job)
    } catch (error) {
      this.sourceBuilds.cancel(child.id)
      await this.sourceBuilds.wait(child.id)
      throw error
    }
    let cursor = 0
    const read = () => {
      for (;;) {
        const chunk = this.sourceBuilds.logs(child.id, { after: cursor, limit: 200 })
        for (const entry of chunk.entries) this._entry(job, entry.stream, entry.text, entry.step)
        if (chunk.nextCursor === cursor) break
        cursor = chunk.nextCursor
      }
    }
    const onLogs = ({ jobId }) => { if (jobId === child.id) read() }
    const abort = () => this.sourceBuilds.cancel(child.id)
    this.sourceBuilds.on('logs', onLogs)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    try {
      const result = await this.sourceBuilds.wait(child.id)
      read()
      signal.throwIfAborted()
      if (result.status !== 'succeeded') throw new EngineSetupError(result.error?.message ?? 'Source-build step did not succeed.', result.error?.code ?? 'ENGINE_SOURCE_STEP_FAILED', 422, result.error?.details)
      return result
    } finally {
      signal.removeEventListener('abort', abort)
      this.sourceBuilds.off('logs', onLogs)
    }
  }

  async _compile(job, record, signal) {
    const { target } = record
    let sourcePlan = record.localBuildPlan
    if (!sourcePlan) {
      this._stage(job, 'fetch-source', 'Fetching and verifying the pinned source archive.')
      const child = await this.sourceBuilds.fetchSource(record.pin, { mirrorPrefix: record.mirror?.prefix, ipv6: record.mirror?.ipv6 ?? false, target })
      const result = await this._waitForBuild(job, child, 'sourceFetchJobId', signal)
      this._stage(job, 'review-build', 'Checking exact source and toolchain requirements.')
      sourcePlan = await this.sourceBuilds.plan({ ...record.buildInput, sourcePath: result.sourcePath, revision: record.pin.revision }, { target })
      if (!sourcePlan.canStart) throw new EngineSetupError(sourcePlan.blockers.join(' '), 'ENGINE_BUILD_BLOCKED', 422, { blockers: sourcePlan.blockers })
    }
    if (job.backendId === 'basalt') {
      // Fail before a large compile when the selected checkout has a different Python dependency set.
      const requirements = (await readFile(join(sourcePlan.sourcePath, 'requirements.txt'), 'utf8')).split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#')).sort()
      const expected = [...wheels.common, ...wheels[record.architecture]].map(row => row[0]).sort()
      if (JSON.stringify(requirements) !== JSON.stringify(expected)) throw new EngineSetupError('Basalt automatic source setup requires the v0.7.1 serving dependencies.', 'ENGINE_BASALT_WHEEL_PIN_MISMATCH', 422)
    }
    signal.throwIfAborted()
    job.packageRoot = sourcePlan.isolationPrefix
    this._stage(job, 'build', 'Running the offline source build.')
    const child = await this.sourceBuilds.start({ planId: sourcePlan.id })
    const build = await this._waitForBuild(job, child, 'sourceBuildJobId', signal)
    if (!build.runtimeImport) throw new EngineSetupError('The build finished without a runtime executable.', 'ENGINE_BUILD_ARTIFACT_MISSING', 422)
    const id = build.runtimeImport.id ?? `${job.backendId}-source-${job.id.slice(6, 18)}`
    const input = { ...build.runtimeImport, id, name: `${job.name} source build · ${job.accelerator.toUpperCase()}` }
    if (job.backendId === 'basalt') {
      if (target && (!inside(target.root, job.packageRoot) || await realpath(job.packageRoot) !== job.packageRoot)) {
        throw new EngineSetupError('The build directory no longer matches the reviewed runtime destination.', 'MANAGED_STORAGE_CHANGED', 409)
      }
      const python = await this._basaltPython(job, record, job.packageRoot, signal, join(dirname(dirname(input.path)), 'requirements.txt'))
      input.env = { ...input.env, BASALT_PYTHON: python, PYTHONDONTWRITEBYTECODE: '1' }
      input.libDirs = [...new Set([...input.libDirs, ...record.tools.cudaLibDirs])]
    }
    await this._verifyRuntime(job, input, signal)
    return input
  }
}
