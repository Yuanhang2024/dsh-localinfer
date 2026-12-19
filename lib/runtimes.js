import { spawn } from 'node:child_process'
import { accessSync, closeSync, constants, fstatSync, openSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { arch, endianness, homedir, platform } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { backendFor, managedArgument, validateExtraArguments, offlineEnvironment } from './backends.js'
import { runtimeParameterExtras } from './runtime-parameters.js'
import { findExecutables } from './hardware.js'
import { discoverLocalAppPaths } from './local-app-paths.js'

const ID = /^[a-z0-9][a-z0-9_.-]{0,95}$/
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/
const STATUSES = new Set(['ready', 'incompatible', 'invalid', 'unavailable'])
const MUTABLE = new Set(['id', 'name', 'backendId', 'path', 'pythonPath', 'executable', 'module', 'env', 'libDirs', 'extraArgs'])
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]/g
const BINARY_NAMES = ['llama-server', 'llama-server.exe']
const MAX_LLAMA_SERVER_CHOICES = 16
const LOCATIONS = ['', 'bin', 'build/bin', 'dist', 'server', 'llama.cpp', 'llama.cpp/bin', 'llama.cpp/build/bin']
const WINDOWS_LOCATIONS = ['Release', 'bin/Release', 'build/Release', 'build/bin/Release', 'llama.cpp/build/bin/Release']
const MACH_O_THIN = new Map([
  [0xfeedface, { little: false, headerSize: 28 }], [0xfeedfacf, { little: false, headerSize: 32 }],
  [0xcefaedfe, { little: true, headerSize: 28 }], [0xcffaedfe, { little: true, headerSize: 32 }],
])
const MACH_O_FAT = new Map([
  [0xcafebabe, { little: false, entrySize: 20 }], [0xcafebabf, { little: false, entrySize: 32 }],
  [0xbebafeca, { little: true, entrySize: 20 }], [0xbfbafeca, { little: true, entrySize: 32 }],
])
const MACH_O_CPU = { 7: 'ia32', 12: 'arm', 18: 'ppc', 0x01000007: 'x64', 0x0100000c: 'arm64', 0x01000012: 'ppc64' }
const PE_MACHINE = { 0x014c: 'ia32', 0x01c4: 'arm', 0x8664: 'x64', 0xaa64: 'arm64' }
const SPEC_MODES = ['none', 'draft-simple', 'draft-mtp', 'draft-dflash', 'draft-dspark', 'draft-eagle3', 'mtp', 'dflash', 'dspark', 'ngram', 'ngram-simple', 'ngram-cache', 'ngram-map-k', 'ngram-map-k4v', 'ngram-mod']
const CACHE_TYPES = ['f32', 'f16', 'bf16', 'q8_0', 'q4_0', 'q4_1', 'q5_0', 'q5_1', 'iq4_nl', 'q2_0', 'fp8', 'nvfp4']
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const clean = text => String(text ?? '').replace(ANSI, '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
const clone = value => structuredClone(value)
const ggmlBackends = { cuda: 'cuda', rocm: 'hip', metal: 'metal', vulkan: 'vulkan', sycl: 'sycl' }
const emptyCapabilities = () => ({ speculativeModes: [], cacheTypes: [], cacheTypesK: [], cacheTypesV: [], mtp: false, dflash: false, dspark: false, ngram: false, rpc: false, cuda: false, rpcVerified: false, cudaVerified: false, cudaEvidence: 'not-reported', acceleratorEvidence: {}, modelCompatibility: 'unverified' })

export class RuntimeRegistryError extends Error {
  constructor(message, code = 'NINFER_RUNTIME_REGISTRY', status = 400, details) {
    super(message); this.name = 'RuntimeRegistryError'; this.code = code; this.status = status
    if (details !== undefined) this.details = details
  }
}
const fail = (message, code = 'INVALID_RUNTIME', status = 400) => { throw new RuntimeRegistryError(message, code, status) }
function pathValue(value, label = '运行时路径') {
  if (typeof value !== 'string' || !value || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value) || !isAbsolute(value)) fail(`${label}需要绝对本地路径`, 'INVALID_RUNTIME_PATH')
  return resolve(value)
}
function environment(input = {}) {
  if (!plain(input) || Object.keys(input).length > 128 || Object.entries(input).some(([key, value]) => !ENV_KEY.test(key) || typeof value !== 'string' || value.length > 32768 || value.includes('\0'))) fail('env 必须是变量名到字符串的对象', 'INVALID_RUNTIME_ENV')
  return Object.fromEntries(Object.entries(input))
}
function argumentsList(input = []) {
  if (!Array.isArray(input) || input.length > 256 || input.some(value => typeof value !== 'string' || value.length > 16384 || value.includes('\0'))) fail('extraArgs 必须是字符串数组', 'INVALID_RUNTIME_ARGS')
  if (input.some(managedArgument)) fail('extraArgs 中的模型、下载、端口或认证参数应由模型/管理器配置', 'MANAGED_RUNTIME_ARGUMENT')
  validateExtraArguments(input)
  return [...input]
}
function directories(input = []) {
  if (!Array.isArray(input) || input.length > 32) fail('libDirs 必须是库目录数组', 'INVALID_RUNTIME_LIB_DIRS')
  return [...new Set(input.map(value => pathValue(value, '库目录')))]
}
function mutableInput(input) {
  if (!plain(input) || Object.keys(input).some(key => !MUTABLE.has(key))) fail('运行时配置包含不支持的字段')
  return input
}
function checkedStrings(value, label, max = 2048) {
  if (!Array.isArray(value) || value.length > max || value.some(item => typeof item !== 'string' || item.length > 512 || /[\x00-\x1f\x7f]/.test(item))) fail(`${label} 无效`)
  return [...new Set(value)]
}

/** Pure persistence validator. It never probes processes or mutates a model binding. */
export function validateRuntimeRecord(input) {
  if (!plain(input) || typeof input.id !== 'string' || !ID.test(input.id)) fail('无效运行时标识', 'INVALID_RUNTIME_ID')
  const backend = backendFor(input.backendId ?? 'llamacpp')
  const path = pathValue(input.path ?? input.pythonPath ?? input.executable)
  if (input.module !== undefined && input.module !== backend.module) fail('module 必须是所选后端的官方服务模块', 'INVALID_RUNTIME_MODULE')
  const name = input.name ?? basename(dirname(path))
  if (typeof name !== 'string' || !name.trim() || name.length > 160 || /[\x00-\x1f\x7f]/.test(name)) fail('运行时名称需要 1–160 个可显示字符')
  const status = input.status ?? 'unavailable'
  if (!STATUSES.has(status)) fail('无效运行时验证状态')
  for (const key of ['compatible', 'cliValidated']) if (input[key] !== undefined && typeof input[key] !== 'boolean') fail(`${key} 必须是布尔值`)
  const result = { id: input.id, name: name.trim(), backendId: backend.id, launchKind: backend.launchKind, path, ...(backend.module ? { module: backend.module, pythonPath: path } : {}), directory: dirname(path), env: environment(input.env), libDirs: directories(input.libDirs), extraArgs: argumentsList(input.extraArgs), version: '', status, compatible: input.compatible === true, capabilities: emptyCapabilities(), flags: [], helpText: '', checkedAt: null, cliValidated: input.cliValidated === true }
  if (backend.id === 'basalt' && result.env.BASALT_PYTHON !== undefined) {
    result.env.BASALT_PYTHON = pathValue(result.env.BASALT_PYTHON, 'Basalt Python 路径')
  }
  if (input.moduleFile !== undefined) result.moduleFile = { ...input.moduleFile, realPath: pathValue(input.moduleFile.realPath) }
  if (input.pythonVersion !== undefined) result.pythonVersion = clean(input.pythonVersion).slice(0, 128)
  if (input.version !== undefined) {
    if (typeof input.version !== 'string' || input.version.length > 4096 || /[\x00-\x1f\x7f]/.test(input.version)) fail('无效运行时版本')
    result.version = input.version
  }
  if (input.flags !== undefined) {
    result.flags = checkedStrings(input.flags, 'flags')
    if (result.flags.some(flag => !/^[a-z][a-z0-9-]*$/.test(flag))) fail('flags 必须是不带 -- 的参数名')
  }
  if (input.helpText !== undefined) {
    if (typeof input.helpText !== 'string' || Buffer.byteLength(input.helpText) > 2 * 1024 * 1024) fail('运行时 helpText 超出限制')
    result.helpText = clean(input.helpText)
  }
  if (input.capabilities !== undefined) {
    if (!plain(input.capabilities)) fail('无效运行时能力信息')
    for (const key of ['speculativeModes', 'cacheTypes', 'cacheTypesK', 'cacheTypesV']) if (input.capabilities[key] !== undefined) result.capabilities[key] = checkedStrings(input.capabilities[key], key, 128)
    for (const key of ['mtp', 'dflash', 'dspark', 'ngram', 'rpc', 'cuda']) {
      if (input.capabilities[key] !== undefined && typeof input.capabilities[key] !== 'boolean') fail(`capabilities.${key} 必须是布尔值`)
      result.capabilities[key] = input.capabilities[key] === true
    }
    if (input.capabilities.cudaEvidence !== undefined) {
      if (!['cli', 'library', 'not-reported'].includes(input.capabilities.cudaEvidence)) fail('无效 CUDA 声明来源')
      result.capabilities.cudaEvidence = input.capabilities.cudaEvidence
    }
    const evidence = input.capabilities.acceleratorEvidence
    if (evidence !== undefined) {
      if (!plain(evidence) || Object.entries(evidence).some(([key, value]) => !Object.hasOwn(ggmlBackends, key) || !['cli', 'library'].includes(value))) fail('无效加速后端声明来源')
      result.capabilities.acceleratorEvidence = { ...evidence }
    }
    if (result.capabilities.cuda && result.capabilities.cudaEvidence !== 'not-reported') result.capabilities.acceleratorEvidence.cuda = result.capabilities.cudaEvidence
  }
  if (input.checkedAt != null) {
    if (typeof input.checkedAt !== 'string' || !Number.isFinite(Date.parse(input.checkedAt))) fail('checkedAt 无效')
    result.checkedAt = input.checkedAt
  }
  if (input.file !== undefined) {
    const file = input.file
    if (!plain(file) || ['device', 'inode', 'size', 'mtimeMs', 'ctimeMs'].some(key => !Number.isFinite(file[key]) || file[key] < 0)) fail('无效可执行文件签名')
    result.file = { realPath: pathValue(file.realPath), ...Object.fromEntries(['device', 'inode', 'size', 'mtimeMs', 'ctimeMs'].map(key => [key, file[key]])) }
  }
  if (input.binary !== undefined) {
    if (!plain(input.binary)) fail('无效可执行文件格式')
    result.binary = Object.fromEntries(['format', 'architecture', 'platform', 'bits', 'endianness'].filter(key => input.binary[key] !== undefined).map(key => [key, String(input.binary[key]).slice(0, 128)]))
  }
  if (input.validationError != null) {
    if (!plain(input.validationError) || typeof input.validationError.message !== 'string' || typeof input.validationError.code !== 'string') fail('无效运行时错误信息')
    result.validationError = { code: input.validationError.code.slice(0, 128), message: clean(input.validationError.message).slice(0, 4096) }
  }
  if (input.warnings !== undefined) result.warnings = checkedStrings(input.warnings, 'warnings', 32)
  if (input.probe !== undefined) {
    if (!plain(input.probe)) fail('无效 CLI 探测结果')
    result.probe = {}
    for (const key of ['versionExitCode', 'helpExitCode']) if (input.probe[key] === null || Number.isInteger(input.probe[key])) result.probe[key] = input.probe[key]
  }
  if (status === 'ready' && (!result.compatible || !result.cliValidated || !result.file)) fail('ready 运行时需要兼容架构和成功 CLI 验证')
  return result
}
export function validateRuntimeRecords(input = []) {
  if (!Array.isArray(input) || input.length > 64) fail('运行时列表必须是数组，最多 64 项')
  const records = input.map(validateRuntimeRecord)
  if (new Set(records.map(record => record.id)).size !== records.length) fail('运行时标识不能重复', 'DUPLICATE_RUNTIME_ID', 409)
  return records
}
export function validateRuntimeSetupReceipts(receipts) {
  if (!plain(receipts) || Object.entries(receipts).some(([jobId, runtimeId]) =>
    !/^setup-[a-f0-9-]{36}$/.test(jobId) || typeof runtimeId !== 'string' || !ID.test(runtimeId))) {
    fail('无效引擎安装登记回执', 'INVALID_RUNTIME_SETUP_RECEIPTS')
  }
}
function signature(path) {
  const realPath = realpathSync(path), stat = statSync(realPath)
  if (!stat.isFile()) fail('运行时路径不是普通文件', 'INVALID_RUNTIME_PATH')
  return { realPath, device: stat.dev, inode: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs }
}
function sameFile(a, b) { return a && b && ['realPath', 'device', 'inode', 'size', 'mtimeMs', 'ctimeMs'].every(key => a[key] === b[key]) }
function isDirectory(path) { try { return statSync(path).isDirectory() } catch { return false } }

/** Known layouts only: no recursive walk through model/source trees and no implicit newest pick. */
function discover(input, backendId, hostPlatform) {
  const backend = backendFor(backendId)
  if (backend.endpointOnly) fail('该后端通过固定部署方案与服务端点接线，不导入本机通用可执行文件', 'DEPLOYMENT_MANAGED_BACKEND', 409)
  if (backend.launchKind === 'unverified') fail(backend.unavailableReason, 'BACKEND_CLI_UNVERIFIED', 409)
  const path = pathValue(input)
  if (!isDirectory(path)) return path

  const windows = hostPlatform === 'win32'
  let names = backend.executableNames ?? BINARY_NAMES
  if (windows) names = [...new Set(names.map(name => name.endsWith('.exe') ? name : `${name}.exe`))]
  const locations = windows ? [...LOCATIONS, ...WINDOWS_LOCATIONS] : [...LOCATIONS]
  if (backend.launchKind === 'python') {
    locations.push(...(windows ? ['Scripts', 'venv/Scripts', '.venv/Scripts'] : ['venv/bin', '.venv/bin']))
  }
  const found = new Map()
  const add = base => {
    for (const location of locations) for (const name of names) {
      const candidate = join(base, location, name)
      try { if (statSync(candidate).isFile()) { const key = realpathSync(candidate); if (!found.has(key)) found.set(key, candidate) } } catch {}
    }
  }
  add(path)
  const childLayouts = {
    basalt: /^(?:basalt(?:[-_.]|$)|backend(?:s)?$)/i,
    tensorfold: /^(?:tensorfold(?:[-_.]|$)|(?:linux|macos)-(?:aarch64|arm64|x86_64|x64)$|backend(?:s)?$)/i,
    ninfer: /^(?:ninfer(?:[-_.]|$)|backend(?:s)?$)/i,
    radiance: /^(?:radiance(?:[-_.]|$)|backend(?:s)?$)/i,
  }
  const childLayout = childLayouts[backend.id] ?? /^(?:llama(?:[._-]cpp)?(?:[-_.]|$)|backend(?:s)?$)/i
  const windowsTarget = /^(?:win|windows)-(?:arm64|aarch64|x64|x86_64|amd64)$/i
  const children = readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory() && (childLayout.test(entry.name) || windows && windowsTarget.test(entry.name))).slice(0, 32)
  for (const child of children) add(join(path, child.name))
  if (!found.size) fail(`目录内未找到 ${backend.name} ${names.join('/')}；请选择具体可执行文件`, 'RUNTIME_NOT_FOUND')
  if (found.size > 1) throw new RuntimeRegistryError(`目录包含多个 ${backend.name} 运行时，请选择具体可执行文件`, 'AMBIGUOUS_RUNTIME_DIRECTORY', 400, { candidates: [...found.values()].slice(0, 16) })
  return [...found.values()][0]
}
function readExecutableBytes(fd, fileSize, offset, length) {
  if (!Number.isSafeInteger(offset) || offset < 0 || length > fileSize - offset) {
    fail('可执行文件头超出文件范围', 'INVALID_EXECUTABLE')
  }
  const buffer = Buffer.alloc(length)
  let read = 0
  while (read < length) {
    const count = readSync(fd, buffer, read, length - read, offset + read)
    if (!count) fail('可执行文件头被截断', 'INVALID_EXECUTABLE')
    read += count
  }
  return buffer
}

function checkWordSize(architecture, bits, format) {
  if ((['x64', 'arm64', 'riscv64', 'ppc64'].includes(architecture) && bits !== '64') ||
      (['ia32', 'arm', 'ppc'].includes(architecture) && bits !== '32')) {
    fail(`${format} 位数与 CPU 架构不一致`, 'INVALID_EXECUTABLE')
  }
}

function peInfo(head, read, fileSize) {
  if (head.length < 64) fail('DOS 文件头被截断', 'INVALID_EXECUTABLE')
  const offset = head.readUInt32LE(60)
  if (offset < 64) fail('PE 文件头偏移无效', 'INVALID_EXECUTABLE')
  const header = read(offset, 24)
  if (header.readUInt32LE(0) !== 0x4550) fail('PE 文件头签名无效', 'INVALID_EXECUTABLE')
  const machine = header.readUInt16LE(4)
  const sections = header.readUInt16LE(6)
  const optionalSize = header.readUInt16LE(20)
  const characteristics = header.readUInt16LE(22)
  if (!(characteristics & 0x0002) || characteristics & 0x2000 || sections < 1 || sections > 96 ||
      optionalSize < 2 || offset + 24 + optionalSize + sections * 40 > fileSize) {
    fail('PE 可执行映像头无效或被截断', 'INVALID_EXECUTABLE')
  }
  const magic = read(offset + 24, 2).readUInt16LE(0)
  if (!((magic === 0x010b && optionalSize >= 96) || (magic === 0x020b && optionalSize >= 112))) {
    fail('PE 可选文件头无效', 'INVALID_EXECUTABLE')
  }
  const architecture = PE_MACHINE[machine] ?? `pe-machine-${machine.toString(16)}`
  const bits = magic === 0x020b ? '64' : '32'
  checkWordSize(architecture, bits, 'PE')
  return { format: 'pe', architecture, platform: 'win32', bits, endianness: 'LE' }
}

function machOSlice(read, offset, size) {
  if (size < 28) fail('Mach-O 文件头被截断', 'INVALID_EXECUTABLE')
  const magic = read(offset, 4).readUInt32BE(0)
  const layout = MACH_O_THIN.get(magic)
  if (!layout || size < layout.headerSize) fail('Mach-O 切片文件头无效或被截断', 'INVALID_EXECUTABLE')
  const head = read(offset, layout.headerSize)
  const word = at => layout.little ? head.readUInt32LE(at) : head.readUInt32BE(at)
  const cpu = word(4)
  const architecture = MACH_O_CPU[cpu] ?? `mach-o-cpu-${cpu.toString(16)}`
  const bits = layout.headerSize === 32 ? '64' : '32'
  checkWordSize(architecture, bits, 'Mach-O')
  if (word(12) !== 2 || word(20) > size - layout.headerSize || word(16) > Math.floor(word(20) / 8)) {
    fail('Mach-O 可执行映像头无效', 'INVALID_EXECUTABLE')
  }
  return { cpu, architecture, bits, endianness: layout.little ? 'LE' : 'BE' }
}

function machOInfo(magic, read, fileSize, hostArchitecture) {
  const layout = MACH_O_FAT.get(magic)
  if (!layout) {
    const { architecture, bits, endianness } = machOSlice(read, 0, fileSize)
    return { format: 'mach-o', architecture, platform: 'darwin', bits, endianness }
  }
  const countHeader = read(4, 4)
  const count = layout.little ? countHeader.readUInt32LE(0) : countHeader.readUInt32BE(0)
  if (count < 1 || count > 64) fail('Mach-O 通用文件的切片数量无效', 'INVALID_EXECUTABLE')
  const table = read(8, count * layout.entrySize)
  const tableEnd = BigInt(8 + table.length)
  const word = at => layout.little ? table.readUInt32LE(at) : table.readUInt32BE(at)
  const wide = at => layout.little ? table.readBigUInt64LE(at) : table.readBigUInt64BE(at)
  const slices = []
  for (let at = 0; at < table.length; at += layout.entrySize) {
    const large = layout.entrySize === 32
    const offset = large ? wide(at + 8) : BigInt(word(at + 8))
    const size = large ? wide(at + 16) : BigInt(word(at + 12))
    const alignment = word(at + (large ? 24 : 16))
    if (offset < tableEnd || size < 28n || offset + size > BigInt(fileSize) || alignment > 63 ||
        offset % (1n << BigInt(alignment)) !== 0n || (large && word(at + 28) !== 0)) {
      fail('Mach-O 通用文件的切片范围无效', 'INVALID_EXECUTABLE')
    }
    slices.push({ cpu: word(at), offset: Number(offset), size: Number(size) })
  }
  slices.sort((a, b) => a.offset - b.offset)
  let end = Number(tableEnd)
  let selected
  for (const slice of slices) {
    if (slice.offset < end) fail('Mach-O 通用文件的切片互相重叠', 'INVALID_EXECUTABLE')
    end = slice.offset + slice.size
    const info = machOSlice(read, slice.offset, slice.size)
    if (info.cpu !== slice.cpu) fail('Mach-O 切片与通用文件的 CPU 声明不一致', 'INVALID_EXECUTABLE')
    if (info.architecture === hostArchitecture && info.endianness === endianness()) selected ??= info
  }
  return {
    format: 'mach-o', platform: 'darwin', architecture: selected?.architecture ?? 'universal',
    ...(selected ? { bits: selected.bits, endianness: selected.endianness } : {}),
  }
}

/** Inspect a bounded set of executable headers without invoking the file. */
export function inspectRuntimeBinary(path, hostArchitecture = arch()) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || !Number.isSafeInteger(info.size)) fail('运行时路径不是受支持的普通文件', 'INVALID_EXECUTABLE')
    const read = (offset, length) => readExecutableBytes(fd, info.size, offset, length)
    const head = read(0, Math.min(info.size, 64))
    if (head.length >= 4 && head.readUInt32BE(0) === 0x7f454c46) {
      if (![1, 2].includes(head[4]) || ![1, 2].includes(head[5]) || head.length < (head[4] === 2 ? 64 : 52)) fail('ELF 头无效或被截断', 'INVALID_EXECUTABLE')
      const little = head[5] === 1, machine = little ? head.readUInt16LE(18) : head.readUInt16BE(18)
      const architecture = ({ 3: 'ia32', 40: 'arm', 62: 'x64', 183: 'arm64', 243: 'riscv64', 21: 'ppc64' })[machine] ?? `elf-machine-${machine}`
      const bits = head[4] === 2 ? '64' : '32'
      checkWordSize(architecture, bits, 'ELF')
      const os = ({ 0: 'linux', 3: 'linux', 9: 'freebsd', 12: 'openbsd', 2: 'netbsd', 6: 'solaris' })[head[7]] ?? `elf-osabi-${head[7]}`
      return { format: 'elf', architecture, platform: os, bits, endianness: little ? 'LE' : 'BE' }
    }
    if (head[0] === 77 && head[1] === 90) return peInfo(head, read, info.size)
    if (head.length >= 4) {
      const magic = head.readUInt32BE(0)
      if (MACH_O_THIN.has(magic) || MACH_O_FAT.has(magic)) return machOInfo(magic, read, info.size, hostArchitecture)
    }
    if (head[0] === 35 && head[1] === 33) return { format: 'script', architecture: arch(), platform: platform() }
    fail('文件不是可识别的 ELF/平台可执行文件或带 shebang 的启动器', 'INVALID_EXECUTABLE')
  } finally {
    closeSync(fd)
  }
}
function binaryMatchesHost(binary, hostPlatform, hostArchitecture) {
  return binary.platform === hostPlatform && binary.architecture === hostArchitecture &&
    (!binary.endianness || binary.endianness === endianness())
}

function libraryDirectories(record) {
  const real = realpathSync(record.path), folders = [dirname(record.path), dirname(real)]
  const auto = folders.flatMap(folder => [folder, join(folder, 'lib'), join(folder, '..', 'lib')]).filter(isDirectory)
  for (const folder of record.libDirs) if (!isDirectory(folder)) fail(`库目录不存在：${folder}`, 'RUNTIME_LIB_DIR_UNAVAILABLE', 409)
  return [...new Set([...record.libDirs, ...auto].map(folder => resolve(folder)))]
}
function basaltPythonArguments(record) {
  const python = record.env.BASALT_PYTHON
  if (python === undefined) return []
  try {
    if (!statSync(python).isFile()) throw new Error('Not a regular file')
    accessSync(python, constants.X_OK)
  } catch {
    fail(`Basalt Python 不可执行：${python}`, 'BASALT_PYTHON_UNAVAILABLE', 409)
  }
  return ['--python', python]
}
function launchEnvironment(record, modelEnv = {}, hostPlatform = platform()) {
  const result = { ...record.env, ...environment(modelEnv) }
  if (record.backendId === 'basalt') {
    const python = record.env.BASALT_PYTHON
    if (python === undefined) delete result.BASALT_PYTHON
    else result.BASALT_PYTHON = python
  }
  const windows = hostPlatform === 'win32'
  const variable = windows ? 'PATH' : hostPlatform === 'darwin' ? 'DYLD_LIBRARY_PATH' : 'LD_LIBRARY_PATH'
  const separator = windows ? ';' : ':'
  const get = env => env[variable] ?? (windows ? Object.entries(env).find(([key]) => key.toUpperCase() === variable)?.[1] : undefined)
  const inherited = [modelEnv, record.env, process.env].flatMap(env => (get(env) ?? '').split(separator)).filter(Boolean)
  const paths = new Map()
  for (const path of [...libraryDirectories(record), ...inherited]) {
    const key = windows ? path.replace(/^"(.*)"$/, '$1').replaceAll('/', '\\').toLowerCase() : path
    if (!paths.has(key)) paths.set(key, path)
  }
  if (windows) for (const key of Object.keys(result)) if (key.toUpperCase() === 'PATH') delete result[key]
  result[variable] = [...paths.values()].join(separator)
  return result
}

export function mergeRuntimeEnvironment(overrides = {}, hostPlatform = platform()) {
  const env = { ...process.env, ...overrides }
  if (hostPlatform === 'win32' && Object.hasOwn(overrides, 'PATH')) {
    for (const key of Object.keys(env)) if (key !== 'PATH' && key.toUpperCase() === 'PATH') delete env[key]
  }
  return env
}

function validationEnvironment(record, hostPlatform) {
  const env = mergeRuntimeEnvironment(launchEnvironment(record, {}, hostPlatform), hostPlatform)
  for (const key of Object.keys(env)) if (/^LLAMA_ARG_/.test(key)) delete env[key]
  return { ...offlineEnvironment(env), CUDA_VISIBLE_DEVICES: '', GGML_CUDA_VISIBLE_DEVICES: '', HIP_VISIBLE_DEVICES: '', ROCR_VISIBLE_DEVICES: '', OMP_NUM_THREADS: '1', OPENBLAS_NUM_THREADS: '1' }
}
function runCLI(path, args, env, timeoutMs, limit) {
  return new Promise((done, reject) => {
    let child, output = '', bytes = 0, failure, timer
    const kill = () => {
      try { if (process.platform !== 'win32' && child?.pid) process.kill(-child.pid, 'SIGKILL'); else child?.kill('SIGKILL') } catch {}
    }
    try { child = spawn(path, args, { cwd: dirname(path), env, shell: false, detached: process.platform !== 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }) } catch (error) { reject(new RuntimeRegistryError(clean(error.message), 'RUNTIME_EXEC_FAILED')); return }
    const collect = chunk => {
      bytes += chunk.length
      if (bytes > limit) { failure ??= new RuntimeRegistryError('CLI 输出超出验证上限', 'RUNTIME_OUTPUT_LIMIT'); kill(); return }
      output += chunk.toString('utf8')
    }
    child.stdout.on('data', collect); child.stderr.on('data', collect)
    child.once('error', error => { failure ??= new RuntimeRegistryError(`无法执行运行时：${clean(error.message)}`, 'RUNTIME_EXEC_FAILED') })
    timer = setTimeout(() => { failure ??= new RuntimeRegistryError('CLI 验证超时', 'RUNTIME_PROBE_TIMEOUT', 408); kill() }, timeoutMs)
    child.once('close', (code, signal) => { clearTimeout(timer); if (failure) reject(failure); else done({ code, signal, output: clean(output) }) })
  })
}
function flagBlock(help, key) {
  const lines = help.split(/\r?\n/), pattern = new RegExp(`(^|[\\s,])--${key}(?=[\\s,=<]|$)`)
  const first = lines.findIndex(line => pattern.test(line)); if (first < 0) return ''
  let last = first + 1
  while (last < lines.length && last < first + 24 && !/^\s*(?:-[A-Za-z0-9-]+[, ]+)?--[a-z]/.test(lines[last]) && !/^\s*-{4,}/.test(lines[last])) last++
  return lines.slice(first, last).join('\n')
}
function presentTokens(text, candidates) {
  return candidates.filter(token => new RegExp(`(^|[^a-z0-9_-])${token}(?=$|[^a-z0-9_-])`, 'i').test(text))
}
function helpFlags(help) {
  return [...new Set([...help.matchAll(/(?:^|[\s,])--([a-z][a-z0-9-]*)(?=[\s,=<\[]|$)/gm)].map(match => match[1]))].sort()
}
function parseHelp(help, versionOutput) {
  const flags = helpFlags(help)
  const required = ['model', 'host', 'port'].every(flag => flags.includes(flag))
  const specific = ['ctx-size', 'n-predict', 'n-gpu-layers', 'gpu-layers', 'batch-size', 'ubatch-size', 'cache-type-k', 'flash-attn', 'jinja'].filter(flag => flags.includes(flag)).length
  const identity = /llama(?:\.cpp|[-_ ]server)|\bggml\b|LLAMA_ARG_[A-Z_]+/i.test(help + '\n' + versionOutput)
  if (!required || specific < 3 || !identity) fail('帮助输出未证明这是 llama.cpp server（缺少模型服务专用 CLI）', 'NOT_LLAMA_RUNTIME')
  const modes = presentTokens(flagBlock(help, 'spec-type') + '\n' + flagBlock(help, 'speculative-type'), SPEC_MODES)
  const cacheTypesK = presentTokens(flagBlock(help, 'cache-type-k'), CACHE_TYPES), cacheTypesV = presentTokens(flagBlock(help, 'cache-type-v'), CACHE_TYPES)
  const caps = emptyCapabilities()
  Object.assign(caps, { speculativeModes: modes, cacheTypesK, cacheTypesV, cacheTypes: [...new Set([...cacheTypesK, ...cacheTypesV])], mtp: modes.some(mode => /mtp/.test(mode)) || flags.includes('mtp'), dflash: modes.some(mode => /dflash/.test(mode)), dspark: modes.some(mode => /dspark/.test(mode)), ngram: modes.some(mode => /ngram/.test(mode)), rpc: flags.includes('rpc') })
  return { flags, capabilities: caps }
}
function versionString(output, successful) {
  const lines = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const tagged = lines.find(line => /^(?:llama(?:\.cpp|[-_ ]server)[^\n]*|version\s*:|build\s*:)/i.test(line))
  if (tagged) return tagged.slice(0, 4096)
  return successful ? (lines.find(line => !/^(?:ggml_|cuda|warning|error|load_backend)/i.test(line)) ?? '').slice(0, 4096) : ''
}
function mutableKey(record) { return JSON.stringify([record.id, record.name, record.backendId, record.module, record.path, record.env, record.libDirs, record.extraArgs]) }
function parseBackendHelp(backend, help, version) {
  if (backend.id === 'llamacpp' || backend.id === 'avalon') return parseHelp(help, version)
  const flags = [...new Set([...help.matchAll(/(?:^|[\s,])--([a-z][a-z0-9_-]*)(?=[\s,=<\[]|$)/gm)].map(match => match[1]))].sort()
  const required = ['host', 'port', 'api-key', backend.modelIdFlag, ...(backend.modelFlag ? [backend.modelFlag] : [])]
  const identity = new RegExp(backend.id, 'i').test(help + '\n' + version)
  if (!identity || required.some(flag => !flags.includes(flag))) fail(`帮助输出未证明这是 ${backend.name} 的 OpenAI 服务 CLI（需要 ${required.map(flag => '--' + flag).join(', ')}）`, 'NOT_BACKEND_RUNTIME')
  return { flags, capabilities: emptyCapabilities() }
}
function parseBasaltHelp(backend, serveHelp, engineHelp) {
  if (!/^\s*basalt\s+serve\s+.*\bMODEL\.basalt(?=\s|$)/im.test(engineHelp)) {
    fail('Basalt 启动器未报告 basalt serve MODEL.basalt', 'NOT_BACKEND_RUNTIME')
  }
  const parsed = parseBackendHelp(backend, serveHelp, engineHelp)
  const launcherFlags = /\[--python\b/.test(engineHelp) ? ['python'] : []
  parsed.flags = [...new Set([...parsed.flags, ...helpFlags(engineHelp), ...launcherFlags])].sort()
  if (/nvidia-smi/i.test(flagBlock(engineHelp, 'gpu'))) {
    parsed.capabilities.cuda = true
    parsed.capabilities.cudaEvidence = 'cli'
  }
  return parsed
}
function parseTensorFoldHelp(help, version) {
  const usage = help.match(/^usage:[ \t]+tensorfold(?:-native)?[ \t]+serve\b([^\r\n]*)/im)?.[1]
  const positional = usage?.replace(/\[[^\]]*\]/g, ' ').trim()
  const identified = version.code === 0 && !version.signal && /^tensorfold(?:-native)?[ \t]+v?\d+\.\d+\.\d+(?:[-+][a-z0-9.-]+)*[ \t]*$/im.test(version.output)
  const flags = [...new Set([...help.matchAll(/(?:^|[\s,\[])--([a-z][a-z0-9-]*)(?=[\s,=<\[\]]|$)/gm)].map(match => match[1]))].sort()
  const required = ['host', 'port', 'name', 'api-key', 'no-update-check', 'backend', 'context', 'drafter']
  if (!identified || !/^(?:model|<model>)$/i.test(positional ?? '') || required.some(flag => !flags.includes(flag))) {
    fail('帮助输出未证明这是支持本地模型、身份和离线启动选项的 TensorFold 服务 CLI', 'NOT_BACKEND_RUNTIME')
  }
  return { flags, capabilities: emptyCapabilities() }
}

async function addTensorFoldHiddenFlags(path, flags, env, timeoutMs, maxOutputBytes) {
  // TensorFold 1.3.1 omits native options from serve help. Leave out MODEL and --config
  // so the parser must reject the invocation before resolving a model or opening a server.
  const options = [['kv-cache', 'fp8'], ['snapshot-dir', 'none'], ['max-snapshots', '0']]
  const missing = options.filter(([flag]) => !flags.includes(flag))
  if (!missing.length) return
  const args = ['serve', '--no-update-check', ...missing.flatMap(([flag, value]) => ['--' + flag, value])]
  const probe = await runCLI(path, args, env, timeoutMs, maxOutputBytes)
  if (probe.code === 2 && !probe.signal && /^tensorfold serve: error: the following arguments are required: model\s*$/m.test(probe.output)) {
    flags.push(...missing.map(([flag]) => flag))
    flags.sort()
  }
}

function pythonProbe(backend) {
  return 'import sys,json,pathlib,importlib.metadata as m,importlib.util as u; p=u.find_spec(' + JSON.stringify(backend.distribution) + '); p is not None or sys.exit("Backend package is not installed"); target=pathlib.Path(next(iter(p.submodule_search_locations)),*' + JSON.stringify(backend.module.split('.').slice(1)) + ').with_suffix(".py"); target.is_file() or sys.exit("Official serving module is not installed"); print(json.dumps({"version":m.version(' + JSON.stringify(backend.distribution) + '),"python":sys.version.split()[0],"origin":str(target)}))'
}

function llamaInstallDirectories(hostPlatform, hostArchitecture, env, home) {
  if (hostPlatform === 'darwin' || hostPlatform === 'linux') {
    const homebrewPrefix = env.HOMEBREW_PREFIX
    const defaults = hostPlatform === 'linux' ? [join(home, '.linuxbrew')]
      : hostArchitecture === 'arm64' ? ['/opt/homebrew', '/usr/local'] : ['/usr/local', '/opt/homebrew']
    return {
      source: 'homebrew',
      directories: [homebrewPrefix, ...defaults].filter(prefix => typeof prefix === 'string' && isAbsolute(prefix)).map(prefix => join(prefix, 'bin')),
    }
  }
  if (hostPlatform === 'win32') {
    const environment = name => env[Object.keys(env).find(key => key.toLowerCase() === name)]
    const user = environment('localappdata')
    const machine = ['programw6432', 'programfiles', 'programfiles(x86)'].map(environment)
    const directories = [
      ...(typeof user === 'string' && isAbsolute(user) ? [join(user, 'Microsoft', 'WinGet', 'Links')] : []),
      ...machine.filter(directory => typeof directory === 'string' && isAbsolute(directory)).map(directory => join(directory, 'WinGet', 'Links')),
    ]
    return { source: 'winget', directories }
  }
  return { directories: [] }
}

const LOCAL_APP_RUNTIME_NAMES = new Map([['lm-studio', 'LM Studio'], ['unsloth', 'Unsloth']])

function runtimeRegistrationLookup(registered, hostPlatform) {
  const key = path => hostPlatform === 'win32' ? path.toLowerCase() : path
  const ids = new Map()
  for (const runtime of registered) {
    const paths = [runtime.path, runtime.file?.realPath]
    try { paths.push(realpathSync.native(runtime.path)) } catch { /* The stored path still identifies an unavailable runtime. */ }
    for (const path of paths) if (path && !ids.has(key(path))) ids.set(key(path), runtime.id)
  }
  return candidate => ids.get(key(candidate.path)) ?? ids.get(key(candidate.realPath)) ?? null
}

export class RuntimeManager {
  constructor({ store, timeoutMs = 5000, maxOutputBytes = 1048576, hostArchitecture = arch(), hostPlatform = platform() } = {}) {
    if (!store?.value || typeof store.update !== 'function') throw new TypeError('RuntimeManager requires a ConfigStore-compatible store')
    if (!Number.isInteger(timeoutMs) || timeoutMs < 20 || timeoutMs > 30000 || !Number.isInteger(maxOutputBytes) || maxOutputBytes < 1024 || maxOutputBytes > 2 * 1024 * 1024) throw new TypeError('Invalid runtime probe bounds')
    this.store = store; this.timeoutMs = timeoutMs; this.maxOutputBytes = maxOutputBytes; this.hostArchitecture = hostArchitecture; this.hostPlatform = hostPlatform; this.queue = Promise.resolve()
  }
  serial(operation) { const pending = this.queue.then(operation); this.queue = pending.catch(() => {}); return pending }
  records() { return validateRuntimeRecords(this.store.value.runtimes ?? []) }
  record(id) { const record = this.records().find(row => row.id === id); if (!record) fail(`没有运行时 ${id}`, 'UNKNOWN_RUNTIME', 404); return record }
  dto(record, includeHelp = false) {
    const result = clone(record)
    if (!includeHelp) delete result.helpText
    result.boundModelIds = (this.store.value.models ?? []).filter(model => model.engineRuntimeId === record.id).map(model => model.id)
    if (record.status === 'ready') {
      try {
        if (!sameFile(record.file, signature(record.path))) throw new RuntimeRegistryError('可执行文件已更改，请重新验证', 'RUNTIME_CHANGED', 409)
        if (record.moduleFile && !sameFile(record.moduleFile, signature(record.moduleFile.realPath))) throw new RuntimeRegistryError('后端 Python 模块已更改，请重新验证', 'RUNTIME_CHANGED', 409)
        if (record.backendId === 'basalt') basaltPythonArguments(record)
        result.resolvedLibDirs = libraryDirectories(record)
      } catch (error) { result.status = 'unavailable'; result.validationError = { code: error.code === 'ENOENT' ? 'RUNTIME_NOT_FOUND' : error.code ?? 'RUNTIME_UNAVAILABLE', message: clean(error.message) } }
    }
    return result
  }
  list() {
    return this.records().map((record, index) => {
      const result = this.dto(record)
      result.parameterExtras = clone(runtimeParameterExtras(this.store.value.runtimes[index], result.status))
      return result
    })
  }
  get(id) { return this.dto(this.record(id), true) }
  async discoverLocalApps({ env = process.env, home = homedir(), signal } = {}) {
    const layouts = await discoverLocalAppPaths({ home, env, hostPlatform: this.hostPlatform, signal })
    const registeredId = runtimeRegistrationLookup(this.records().filter(runtime => runtime.backendId === 'llamacpp'), this.hostPlatform)
    const apps = []
    for (const { id, modelRoots, runtimeDirectories } of layouts) {
      const found = await findExecutables('llama-server', {
        hostPlatform: this.hostPlatform, absoluteOnly: true, env: {}, extraPaths: runtimeDirectories,
        limit: runtimeDirectories.length, signal,
      })
      const runtimes = []
      for (const candidate of found) {
        signal?.throwIfAborted()
        if (candidate.path.length > 4096 || candidate.realPath.length > 4096 || /[\x00-\x1f\x7f]/.test(candidate.realPath)) continue
        try {
          const binary = inspectRuntimeBinary(candidate.realPath, this.hostArchitecture)
          if (!binaryMatchesHost(binary, this.hostPlatform, this.hostArchitecture)) continue
        } catch { continue }
        runtimes.push({ ...candidate, source: id, runtimeId: registeredId(candidate) })
        if (runtimes.length >= MAX_LLAMA_SERVER_CHOICES) break
      }
      apps.push({ id, modelRoots, runtimes })
    }
    return apps
  }
  async discoverOnPath({ env = process.env, home = homedir(), signal } = {}) {
    const searchOptions = { hostPlatform: this.hostPlatform, absoluteOnly: true, limit: MAX_LLAMA_SERVER_CHOICES, signal }
    const paths = await findExecutables('llama-server', { ...searchOptions, env })
    const candidates = new Map(paths.map(candidate => [candidate.realPath, { ...candidate, source: 'path' }]))
    const { source, directories } = llamaInstallDirectories(this.hostPlatform, this.hostArchitecture, env, home)
    if (directories.length && candidates.size < MAX_LLAMA_SERVER_CHOICES) {
      const installed = await findExecutables('llama-server', { ...searchOptions, env: {}, extraPaths: directories })
      for (const candidate of installed) {
        if (!candidates.has(candidate.realPath)) candidates.set(candidate.realPath, { ...candidate, source })
      }
    }
    if (candidates.size < MAX_LLAMA_SERVER_CHOICES) {
      for (const app of await this.discoverLocalApps({ env, home, signal })) {
        for (const candidate of app.runtimes) {
          if (candidates.size >= MAX_LLAMA_SERVER_CHOICES) break
          if (!candidates.has(candidate.realPath)) candidates.set(candidate.realPath, candidate)
        }
      }
    }
    const registeredId = runtimeRegistrationLookup(this.records().filter(runtime => runtime.backendId === 'llamacpp'), this.hostPlatform)
    return [...candidates.values()].filter(candidate => candidate.path.length <= 4096).slice(0, MAX_LLAMA_SERVER_CHOICES)
      .map(candidate => ({ ...candidate, runtimeId: registeredId(candidate) }))
  }
  importLocalAppRuntime({ source, path }, options = {}) {
    const appName = LOCAL_APP_RUNTIME_NAMES.get(source)
    if (!appName) fail('请选择支持的本机应用。', 'INVALID_LOCAL_APP')
    const requestedPath = pathValue(path)
    return this.serial(async () => {
      const apps = await this.discoverLocalApps(options)
      const candidate = apps.find(app => app.id === source)?.runtimes.find(item => item.path === requestedPath)
      if (!candidate) fail('应用运行时已不在扫描结果中，请重新扫描。', 'LOCAL_APP_RUNTIME_NOT_FOUND', 409)
      if (candidate.runtimeId) {
        return { runtime: this.get(candidate.runtimeId), revision: this.store.value.revision, importStatus: 'existing' }
      }
      const variant = basename(dirname(candidate.path))
      const name = `${appName} · ${variant}`.slice(0, 160)
      const preview = await this.inspect({ backendId: 'llamacpp', path: candidate.path, name })
      options.signal?.throwIfAborted()
      if (preview.status !== 'ready') throw new RuntimeRegistryError(preview.validationError?.message ?? '运行时不可用', preview.validationError?.code, 400, preview)
      return { ...this.commit(preview, null), importStatus: 'imported' }
    })
  }
  async inspect(input) {
    mutableInput(input)
    input = { ...input, path: input.path ?? input.pythonPath ?? input.executable }
    const backend = backendFor(input.backendId ?? 'llamacpp')
    const id = input.id ?? `runtime-${randomUUID().slice(0, 8)}`
    const fallback = validateRuntimeRecord({ ...input, id, name: input.name ?? basename(dirname(pathValue(input.path))) })
    let record = fallback
    try {
      const path = discover(input.path, backend.id, this.hostPlatform)
      record = validateRuntimeRecord({ ...input, id, path, name: input.name ?? basename(dirname(path)), checkedAt: new Date().toISOString() })
      record.file = signature(path)
      record.binary = inspectRuntimeBinary(path, this.hostArchitecture)
      if (!binaryMatchesHost(record.binary, this.hostPlatform, this.hostArchitecture)) {
        throw new RuntimeRegistryError(`运行时 ${record.binary.format}/${record.binary.architecture} 与本机 ${this.hostPlatform}/${this.hostArchitecture} 不兼容`, 'INCOMPATIBLE_RUNTIME')
      }
      accessSync(path, constants.X_OK)
      record.compatible = true
      if(backend.id==='radiance'){
        const homes=record.env.RADIANCE_HOME?.split(delimiter).filter(Boolean)??[join(dirname(path),'..','radiance_home'),join(dirname(path),'..','share','radiance')].filter(isDirectory)
        if(!homes.length||homes.some(home=>!isDirectory(join(home,'kernels'))||!isDirectory(join(home,'architectures'))))fail('Radiance 缺少 RADIANCE_HOME 下的 kernels/architectures 插件目录','RUNTIME_PLUGINS_UNAVAILABLE',409)
        record.env.RADIANCE_HOME=homes.map(home=>resolve(home)).join(delimiter)
      }
      const basalt = backend.id === 'basalt'
      const tensorfold = backend.id === 'tensorfold'
      const serveArgs = backend.module ? ['-m', backend.module] : []
      if (basalt) serveArgs.push('serve', ...basaltPythonArguments(record))
      if (tensorfold) serveArgs.push('serve')
      const env = validationEnvironment(record, this.hostPlatform)
      if (basalt) {
        env.PYTHONDONTWRITEBYTECODE = '1'
        delete env.PYTHONHOME
        delete env.PYTHONPATH
      }
      if (tensorfold) {
        env.TENSORFOLD_NO_LIVE = '1'
        delete env.TENSORFOLD_API_KEY
      }
      const version = await runCLI(path, backend.launchKind === 'python' ? ['-c', pythonProbe(backend)] : ['--version'], env, this.timeoutMs, this.maxOutputBytes)
      let python
      if (backend.launchKind === 'python') {
        if (version.code !== 0 || version.signal) fail(`Python 后端包/版本探测失败：${version.output.slice(-2000)}`, 'PYTHON_MODULE_UNAVAILABLE')
        try { python = JSON.parse(version.output.trim().split('\n').at(-1)) } catch { fail('Python 未报告有效后端版本', 'PYTHON_MODULE_UNAVAILABLE') }
        if (!python.version || !python.origin || !/^3\./.test(python.python)) fail('Python 后端版本或安装路径无效', 'PYTHON_MODULE_UNAVAILABLE')
        record.moduleFile = signature(pathValue(python.origin, 'Python 模块路径')); record.pythonVersion = python.python
      }
      const engineHelp = basalt ? await runCLI(path, ['--help'], env, this.timeoutMs, this.maxOutputBytes) : null
      if (engineHelp && (engineHelp.code !== 0 || engineHelp.signal)) {
        fail(`Basalt --help 失败（${engineHelp.signal ?? engineHelp.code}）：${engineHelp.output.slice(-2000)}`, 'RUNTIME_HELP_FAILED')
      }
      const help = await runCLI(path, [...serveArgs, '--help'], env, this.timeoutMs, this.maxOutputBytes)
      if (help.code !== 0 || help.signal) fail(`运行时 ${basalt || tensorfold ? 'serve ' : ''}--help 失败（${help.signal ?? help.code}）：${help.output.slice(-2000)}`, 'RUNTIME_HELP_FAILED')
      const helpText = engineHelp ? help.output + '\n' + engineHelp.output : help.output
      if (Buffer.byteLength(helpText) > this.maxOutputBytes) fail('CLI 输出超出验证上限', 'RUNTIME_OUTPUT_LIMIT')
      let parsed
      if (tensorfold) {
        parsed = parseTensorFoldHelp(help.output, version)
        await addTensorFoldHiddenFlags(path, parsed.flags, env, this.timeoutMs, this.maxOutputBytes)
      } else {
        parsed = engineHelp ? parseBasaltHelp(backend, help.output, engineHelp.output) : parseBackendHelp(backend, help.output, version.output)
      }
      if (['llamacpp', 'avalon'].includes(backend.id)) {
        // A build string or an adjacent plugin library is only evidence. No device is activated here.
        const folders = libraryDirectories(record)
        for (const [accelerator, suffix] of Object.entries(ggmlBackends)) {
          const names = [`libggml-${suffix}.so`, `libggml-${suffix}.so.0`, `ggml-${suffix}.dll`, `libggml-${suffix}.dylib`]
          const cli = new RegExp(`\\bggml[_-]${suffix}(?:\\b|_)(?!\\s*=\\s*(?:0|OFF|FALSE)\\b)|\\bbuilt with[^\\n]*\\b${suffix}\\b`, 'i')
          if (version.code === 0 && (cli.test(version.output) || accelerator === 'cuda' && /\bcuBLAS\b/i.test(version.output))) parsed.capabilities.acceleratorEvidence[accelerator] = 'cli'
          else if (folders.some(folder => names.some(name => { try { return statSync(join(folder, name)).isFile() } catch { return false } }))) parsed.capabilities.acceleratorEvidence[accelerator] = 'library'
        }
        if (parsed.capabilities.acceleratorEvidence.cuda) {
          parsed.capabilities.cuda = true
          parsed.capabilities.cudaEvidence = parsed.capabilities.acceleratorEvidence.cuda
        }
      }
      const after = signature(path)
      if (!sameFile(record.file, after)) fail('运行时在验证期间被修改，请重试', 'RUNTIME_CHANGED', 409)
      Object.assign(record, parsed, { status: 'ready', cliValidated: true, helpText, version: python ? `${backend.name} ${python.version} · Python ${python.python}` : versionString(version.output, version.code === 0) || '版本未报告', probe: { versionExitCode: version.code, helpExitCode: help.code }, warnings: version.code === 0 ? [] : ['--version 未成功；身份由 --help 验证'] })
      return this.dto(validateRuntimeRecord(record), true)
    } catch (error) {
      record.status = error.code === 'INCOMPATIBLE_RUNTIME' ? 'incompatible' : ['ENOENT', 'EACCES', 'RUNTIME_NOT_FOUND', 'RUNTIME_LIB_DIR_UNAVAILABLE', 'RUNTIME_PLUGINS_UNAVAILABLE', 'PYTHON_MODULE_UNAVAILABLE', 'BASALT_PYTHON_UNAVAILABLE'].includes(error.code) ? 'unavailable' : 'invalid'
      record.compatible = error.code === 'INCOMPATIBLE_RUNTIME' ? false : record.compatible
      record.cliValidated = false; record.checkedAt = new Date().toISOString(); record.validationError = { code: error.code ?? 'RUNTIME_PROBE_FAILED', message: clean(error.message).slice(0, 4096) }
      if (error.details?.candidates) record.candidates = error.details.candidates
      return this.dto(record, true)
    }
  }
  commit(record, expected, onCommit) {
    const checked = validateRuntimeRecord(record)
    const next = this.store.update(value => {
      const records = validateRuntimeRecords(value.runtimes ?? []), index = records.findIndex(row => row.id === checked.id)
      if (expected === null && index !== -1) fail('运行时标识已存在', 'DUPLICATE_RUNTIME_ID', 409)
      if (expected !== null && (index < 0 || mutableKey(records[index]) !== expected)) fail('运行时配置在探测期间已更改，请重试', 'RUNTIME_CONFLICT', 409)
      if (index < 0) records.push(checked); else records[index] = checked
      value.runtimes = validateRuntimeRecords(records)
      onCommit?.(value, checked)
    })
    return { runtime: this.dto(checked, true), revision: next?.revision ?? this.store.value.revision }
  }
  async import(input, { onCommit } = {}) {
    return this.serial(async () => {
      mutableInput(input)
      if (input.id !== undefined && this.records().some(record => record.id === input.id)) fail('运行时标识已存在', 'DUPLICATE_RUNTIME_ID', 409)
      const preview = await this.inspect(input)
      if (preview.status !== 'ready') throw new RuntimeRegistryError(preview.validationError?.message ?? '运行时不可用', preview.validationError?.code, 400, preview)
      return this.commit(preview, null, onCommit)
    })
  }
  async update(id, patch) {
    return this.serial(async () => {
      mutableInput(patch)
      if (patch.id !== undefined && patch.id !== id) fail('运行时标识不能修改', 'IMMUTABLE_RUNTIME_ID')
      const current = this.record(id), expected = mutableKey(current)
      const preview = await this.inspect({ id, name: current.name, backendId: current.backendId, ...(current.module ? { module: current.module } : {}), path: current.path, env: current.env, libDirs: current.libDirs, extraArgs: current.extraArgs, ...patch, ...(patch.pythonPath || patch.executable ? { path: patch.path ?? patch.pythonPath ?? patch.executable } : {}) })
      return this.commit(preview, expected)
    })
  }
  async probe(id) {
    return this.serial(async () => {
      const current = this.record(id), expected = mutableKey(current)
      const preview = await this.inspect(Object.fromEntries([...MUTABLE].filter(key => key in current).map(key => [key, current[key]])))
      return this.commit(preview, expected)
    })
  }
  resolve(id, { env = {} } = {}) { return this.resolveInspected(this.record(id), { env }) }
  resolveInspected(input, { env = {} } = {}) {
    const record = validateRuntimeRecord(input), current = this.dto(record)
    if (current.status !== 'ready' || !current.compatible || !current.cliValidated) throw new RuntimeRegistryError(current.validationError?.message ?? '运行时尚未通过 CLI 验证', current.validationError?.code ?? 'RUNTIME_NOT_READY', 409, current)
    return { id: record.id, name: record.name, backendId: record.backendId, launchKind: record.launchKind, module: record.module, path: record.path, directory: record.directory, env: launchEnvironment(record, env, this.hostPlatform), resolvedLibDirs: libraryDirectories(record), extraArgs: [...record.extraArgs], version: record.version, capabilities: clone(record.capabilities), flags: [...record.flags], file: clone(record.file), status: 'ready' }
  }
  remove(id) {
    this.record(id)
    const next = this.store.update(value => {
      const refs = (value.models ?? []).filter(model => model.engineRuntimeId === id)
      if (refs.length) throw new RuntimeRegistryError(`运行时仍被模型引用：${refs.map(model => model.id).join(', ')}`, 'RUNTIME_IN_USE', 409, { modelIds: refs.map(model => model.id) })
      value.runtimes = validateRuntimeRecords(value.runtimes ?? []).filter(record => record.id !== id)
    })
    return { ok: true, id, revision: next?.revision ?? this.store.value.revision }
  }
  async bootstrap(entries) {
    const settings = this.store.value.settings ?? {}
    const seeds = entries ?? [
      { id: 'default-llamacpp', name: '默认 llama.cpp', path: settings.llamaEnginePath },
      { id: 'default-rpc-llamacpp', name: '默认 RPC llama.cpp', path: settings.rpcEnginePath },
      ...(this.store.value.models ?? [])
        .filter(model => model.engineType === 'llamacpp' && model.enginePath && (model.nodeId ?? 'local') === 'local' && model.connectMode !== 'endpoint')
        .map(model => ({ name: basename(dirname(model.enginePath)), path: model.enginePath })),
    ].filter(seed => seed.path)
    if (!Array.isArray(seeds) || seeds.length > 128 || seeds.some(seed => !plain(seed))) fail('bootstrap entries 必须是有限运行时数组')
    const imported = [], skipped = []
    for (const seed of seeds) {
      try {
        const existing = this.records().find(row => row.id === seed.id || row.path === seed.path)
        if (existing) { skipped.push({ path: seed.path, id: existing.id, reason: 'registered' }); continue }
        const result = await this.import(seed); imported.push(result.runtime)
      } catch (error) { skipped.push({ path: seed.path, code: error.code ?? 'RUNTIME_BOOTSTRAP_FAILED', message: clean(error.message) }) }
    }
    return { runtimes: this.list(), imported, skipped, revision: this.store.value.revision }
  }
}
