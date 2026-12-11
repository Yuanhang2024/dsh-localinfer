import {
  closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readlinkSync,
  readSync, realpathSync, rmdirSync, statSync, unlinkSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { tokenizeLaunchScript } from './launch-script.js'
import { inspectBasaltArtifact } from './library.js'
import { inspectResourceMetadata } from './resources.js'

export const RUNTIME_PACKAGE_MARKER = '.localinfer-runtime.json'
const MAX_SELECTION = 256
const MAX_PACKAGE_ENTRIES = 32768
const MAX_DEPTH = 40
const MAX_ROOTS = 128
const MAX_REFERENCES = 32768
const MAX_INVENTORY = 65536
const CHALLENGE_TTL_MS = 90_000
const MAX_CHALLENGES = 64
const RECORD_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}$/
const ASSET_ID = /^asset-[a-f0-9]{32}$/
const TOKEN = /^[a-f0-9]{64}$/
const WEIGHT = /\.(?:gguf(?:_file)?|ninfer|rad|basalt|safetensors)$/i
const NATIVE_PART = /\.ninfer\.part[-_]?\d+$/i
const GGUF_SPLIT = /^(.*)-(\d{1,6})-of-(\d{1,6})(\.gguf)$/i
const AUX_NAME = /(?:^|[\/_. -])(?:engram|ple|n[-_]?gram[-_ ]?table)(?=[\/_. -]|$)/i
const AUX_KEY = /^(?:ple|ple[-_]?path|engram(?:[-_]?(?:path|file|table)(?:[-_]?path)?)?|ngram[-_]?table(?:[-_]?path)?)$/i
const MODEL_PATHS = ['artifactPath', 'modelPath', 'sourcePath', 'draftPath']
const CACHED_BASALT_NAME = /^[a-f0-9]{64}\.basalt$/
const BUSY_MODEL = new Set(['running', 'starting', 'stopping', 'converting', 'loading'])
const PACKAGE_UNAVAILABLE = 'RUNTIME_PACKAGE_REMOVAL'
const NINFER_MAGIC = Buffer.from([78, 73, 78, 70, 69, 82, 0, 3])
const MISSING = new Set(['ENOENT', 'ENOTDIR', 'ESRCH'])

const REASON = Object.freeze({
  outside: '路径不在已配置且验证通过的本机管理目录内。',
  link: '无法删除符号链接或通过链接访问的路径。',
  linked: '文件有其他硬链接，可能被其他模型或程序共用。',
  mount: '路径经过独立挂载点，不能从此处删除。',
  unverified: '无法验证该路径或其文件类型。',
  missing: '文件当前不存在。',
  protected: '用户明确保护此模型权重及其关联文件。',
  shared: '其他模型、归档、预设或运行时仍引用此文件。',
  busy: '模型、运行时或文件正在使用。',
  deployment: '此路径属于部署方案或部署依赖。',
  remote: '此模型由端点或远端部署管理。',
  unowned: '运行时未位于已标记的 LocalInfer 管理包内。',
  marker: '运行时包标记与登记的可执行文件不匹配。',
  inventory: '无法完整验证包内容、模型分片或关联引用。',
  noProc: '无法验证本机进程是否正在使用所选路径。',
})

export function markRuntimePackageUnavailable(record) {
  record.status = 'unavailable'
  record.cliValidated = false
  record.validationError = { code: PACKAGE_UNAVAILABLE, message: '此运行时包已进入显式文件删除流程。若重装，请重新验证。' }
}

export class LocalInferAssetError extends Error {
  constructor(message, code, status = 409, details) {
    super(message)
    this.name = 'LocalInferAssetError'
    this.code = code
    this.status = status
    if (details) this.details = details
  }
}

const fail = (message, code, status, details) => { throw new LocalInferAssetError(message, code, status, details) }
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const smallString = value => typeof value === 'string' && value.length <= 4096 && !/[\x00-\x1f\x7f]/.test(value)
const absolute = value => smallString(value) && isAbsolute(value) ? value : null
const exactPath = value => absolute(value) && !value.split('/').some(part => part === '.' || part === '..') ? resolve(value) : null
const relativeFile = value => smallString(value) && value.length > 0 && !isAbsolute(value) && !value.includes('\\') && value.split('/').every(part => part && part !== '.' && part !== '..')
const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const key = stat => `${stat.dev}:${stat.ino}`
const fingerprint = stat => [key(stat), stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(':')
const byteSize = stat => stat.size <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(stat.size) : null
const stat = path => lstatSync(path, { bigint: true })
const physicalPath = path => { try { return realpathSync.native(path) } catch { return null } }
const safeId = (kind, recordId, path) => 'asset-' + hash([kind, recordId, path]).slice(0, 32)
const canConfirmShared = row => !row.reason && Boolean(row.sharedReferences?.length)
const selectionFingerprint = row => hash([row.snapshot, row.sharedReferences ?? []])

function inside(root, path) {
  const suffix = relative(root, path)
  return Boolean(suffix && suffix !== '..' && !suffix.startsWith('..' + sep) && !isAbsolute(suffix))
}

function overlaps(first, second) {
  return first === second || inside(first, second) || inside(second, first)
}

function protectedName(value) {
  if (typeof value !== 'string') return false
  const folded = value.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]/g, '')
  return /glm(?:v)?53|deepseekv?41(?:flash)?(?:1017|$)|ds(?:v)?41(?:flash)?1017|qwen(?:v)?38(?:flashnext|next|fn)|qwenflashnext|fc694b54fb0174e0|76c0b5173166d279|45ee5d0fd106c94a|1bae0e1088993b9b|0fe478daaf08c917/.test(folded)
}

function protectedModel(model) {
  const names = [model.id, model.name, model.remoteModelId, model.deploymentId, model.repo, model.options?.alias, model.options?.['model-id']]
  return [...names, ...modelReferences(model).paths].some(protectedName)
}

function readExact(fd, size, position = 0) {
  const result = Buffer.alloc(size)
  let offset = 0
  while (offset < size) {
    const count = readSync(fd, result, offset, size - offset, position + offset)
    if (!count) throw new Error('Incomplete asset metadata')
    offset += count
  }
  return result
}

function withFile(path, callback) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd, { bigint: true })
    if (!info.isFile() || info.nlink !== 1n || physicalPath(path) !== path || key(stat(path)) !== key(info)) throw new Error('Asset metadata file identity changed')
    const result = callback(fd, info)
    if (fingerprint(fstatSync(fd, { bigint: true })) !== fingerprint(info)) throw new Error('Asset metadata changed during inspection')
    return result
  } finally { closeSync(fd) }
}

function json(path, maxBytes) {
  return withFile(path, (fd, info) => {
    if (info.size < 1n || info.size > BigInt(maxBytes)) throw new Error('Asset metadata size is outside bounds')
    return JSON.parse(readExact(fd, Number(info.size)).toString('utf8'))
  })
}

function nativeDirectory(path) {
  return withFile(path, (fd, info) => {
    const header = readExact(fd, 32)
    const size = header.readBigUInt64LE(8)
    if (!header.subarray(0, 8).equals(NINFER_MAGIC) || !size || size > 32n * 1024n * 1024n || size > info.size - 32n) throw new Error('Invalid Ninfer model directory')
    const data = JSON.parse(readExact(fd, Number(size), 32).toString('utf8'))
    if (!Array.isArray(data.files) || !data.files.length || data.files.length > MAX_SELECTION) throw new Error('Unverified Ninfer shard count')
    const files = data.files.slice(1).map(file => file?.path)
    if (files.some(name => !relativeFile(name) || basename(name) !== name || !NATIVE_PART.test(name)) || new Set(files).size !== files.length) throw new Error('Unverified Ninfer shard names')
    return { files, protected: protectedName(data.metadata?.name) || protectedName(data.metadata?.repo) }
  })
}

function hfWeights(path, allowMetadataAlias = false) {
  const metadata = name => {
    const file = join(path, name)
    return allowMetadataAlias ? physicalPath(file) ?? file : file
  }
  const config = json(metadata('config.json'), 2 * 1024 * 1024)
  if (!isObject(config) || typeof config.model_type !== 'string' && !Array.isArray(config.architectures)) throw new Error(REASON.inventory)
  const indexPath = metadata('model.safetensors.index.json')
  try { stat(indexPath) } catch (error) {
    if (MISSING.has(error.code)) return { config, files: ['model.safetensors'] }
    throw error
  }
  const index = json(indexPath, 32 * 1024 * 1024)
  if (!isObject(index.weight_map)) throw new Error(REASON.inventory)
  const files = new Set()
  let references = 0
  for (const tensor in index.weight_map) {
    const name = index.weight_map[tensor]
    if (++references > 500000 || !relativeFile(name) || !/\.safetensors$/i.test(name)) throw new Error(REASON.inventory)
    files.add(name)
    if (files.size > MAX_SELECTION) throw new Error(REASON.inventory)
  }
  if (!files.size) throw new Error(REASON.inventory)
  return { config, files: [...files] }
}

function scanDirectory(path, limit, visit) {
  const directory = opendirSync(path)
  try {
    let count = 0, entry
    while ((entry = directory.readSync()) !== null) {
      if (++count > limit) throw new Error('Directory listing exceeds bounds')
      visit(entry.name)
    }
  } finally { directory.closeSync() }
}

function readVirtualFile(path, maxBytes) {
  const fd = openSync(path, 'r')
  try {
    const result = Buffer.allocUnsafe(maxBytes + 1)
    let offset = 0
    while (offset < result.length) {
      const count = readSync(fd, result, offset, Math.min(16384, result.length - offset), null)
      if (!count) return result.toString('utf8', 0, offset)
      offset += count
    }
    throw new Error('Kernel file exceeds bounds')
  } finally { closeSync(fd) }
}

const unescapeMount = value => value.replace(/\\([0-7]{3})/g, (_, byte) => String.fromCharCode(parseInt(byte, 8)))

function mountPoints() {
  try {
    const lines = readVirtualFile('/proc/self/mountinfo', 2 * 1024 * 1024).trim().split('\n')
    const mounts = lines.map(line => absolute(unescapeMount(line.split(' ')[4] ?? '')))
    return mounts.every(Boolean) ? mounts : null
  } catch { return null }
}

function verifiedRoots(paths) {
  if (!Array.isArray(paths) || paths.length > MAX_ROOTS) return []
  const roots = []
  for (const rawPath of paths) {
    const path = exactPath(rawPath)
    if (!path || path === parse(path).root || physicalPath(path) !== path) continue
    try {
      const info = stat(path)
      if (info.isDirectory()) roots.push({ path, stat: info })
    } catch {}
  }
  return roots.sort((a, b) => b.path.length - a.path.length)
}

function probePath(path, roots, mounts, directory = false) {
  const root = roots.find(entry => inside(entry.path, path))
  let info
  try { info = stat(path) }
  catch (error) {
    return { exists: MISSING.has(error.code) ? false : null, reason: !root ? REASON.outside : MISSING.has(error.code) ? REASON.missing : REASON.unverified }
  }
  const view = { exists: true, bytes: info.isFile() ? byteSize(info) : null }
  if (!root) return { ...view, reason: REASON.outside }
  if (info.isSymbolicLink() || physicalPath(path) !== path) return { ...view, reason: REASON.link }
  if (directory ? !info.isDirectory() : !info.isFile()) return { ...view, reason: REASON.unverified }
  if (!directory && info.nlink !== 1n) return { ...view, reason: REASON.linked }
  if (mounts === null) return { ...view, reason: REASON.noProc }
  if (info.dev !== root.stat.dev || mounts.some(point => inside(root.path, point) && (point === path || inside(point, path)))) return { ...view, reason: REASON.mount }
  try {
    const parent = stat(dirname(path))
    if (!parent.isDirectory()) return { ...view, reason: REASON.link }
    return { ...view, stat: info, root, parentIdentity: key(parent) }
  } catch { return { ...view, reason: REASON.unverified } }
}

function argumentPath(arg, base) {
  if (!smallString(arg)) return null
  const value = arg.startsWith('-') && arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : arg
  if (absolute(value)) return value
  if (base && (/^\.{1,2}[\/]/.test(value) || WEIGHT.test(value) || NATIVE_PART.test(value)) && !value.startsWith('-')) return `${base}/${value}`
  return null
}

function modelReferences(model, { auxOnly = false, runtimePath } = {}) {
  const paths = new Set(), main = new Set(), refs = new Set()
  const put = (value, base, target = paths) => {
    const path = argumentPath(value, base)
    if (path) { target.add(path); paths.add(path) }
  }
  const home = dirname(absolute(model.resolvedEnginePath) ?? absolute(model.resolvedRuntime?.path) ?? absolute(model.enginePath) ?? absolute(runtimePath) ?? join(process.cwd(), 'engine'))
  if (!auxOnly) {
    for (const field of MODEL_PATHS) put(model[field], process.cwd(), main)
    for (const value of [model.enginePath, model.resolvedEnginePath, model.resolvedRuntime?.path, model.preparedArtifactPath]) put(value, process.cwd())
  }
  for (const [name, value] of Object.entries(model)) if (AUX_KEY.test(name)) put(value, auxOnly ? null : home)
  for (const [name, value] of Object.entries(model.options ?? {})) {
    if (!auxOnly || AUX_KEY.test(name)) put(value, auxOnly ? null : home)
  }
  if (!auxOnly) {
    for (const value of Object.values(model.env ?? {})) {
      if (typeof value !== 'string' || value.length > 32768) continue
      for (const part of value.split(':', 128)) put(part, home)
    }
    for (const ref of [model.engineRuntimeId, model.runtimeId, model.resolvedRuntime?.id]) if (typeof ref === 'string' && ref) refs.add(ref)
  }
  const args = model.extraArgs ?? []
  if (!Array.isArray(args) || args.length > 1024) throw new Error('Unverified model argument references')
  if (auxOnly) {
    for (let index = 0; index < args.length; index++) {
      const arg = args[index]
      if (typeof arg !== 'string' || !arg.startsWith('--')) continue
      const [flag] = arg.slice(2).split('=')
      if (AUX_KEY.test(flag)) put(arg.includes('=') ? arg : args[index + 1])
    }
  } else {
    for (const arg of args) put(arg, home)
  }
  return { paths: [...paths], main: [...main], refs: [...refs] }
}

function runtimeReferences(runtime) {
  return modelReferences({ ...runtime, enginePath: runtime.path, artifactPath: runtime.file?.realPath, sourcePath: runtime.moduleFile?.realPath, extraArgs: runtime.extraArgs }).paths.concat(runtime.libDirs ?? [])
}

function variants(paths) {
  const results = new Set()
  for (const value of paths) {
    const path = absolute(value)
    if (!path) continue
    results.add(resolve(path))
    const real = physicalPath(path)
    if (real) results.add(real)
  }
  return results
}

function splitName(path) {
  const parts = GGUF_SPLIT.exec(basename(path))
  if (!parts) return null
  return { stem: parts[1], index: Number(parts[2]), count: Number(parts[3]), width: parts[2].length, total: parts[3], extension: parts[4], directory: dirname(path) }
}

function siblingWeight(first, second) {
  const a = splitName(first), b = splitName(second)
  if (a && b && a.stem === b.stem && a.directory === b.directory) return true
  const native = path => path.replace(/\.part[-_]?\d+$/i, '')
  return (NATIVE_PART.test(first) || NATIVE_PART.test(second)) && native(first) === native(second)
}

function profileRows(value, manager) {
  const rows = []
  const add = (items, type, owner) => {
    if (items == null) return
    if (!Array.isArray(items) || items.length > MAX_INVENTORY) throw new Error('Unverified model references')
    for (const item of items) {
      if (!isObject(item)) throw new Error('Unverified model profile')
      rows.push({ item, type, owner })
    }
  }
  add(value.models, 'model')
  add(value.archivedModels, 'archive')
  for (const { item } of [...rows]) add(item.launchPresets, 'preset', item)
  add(value.launchPresets, 'preset')
  for (const [id, state] of manager.runtime ?? []) {
    if (state?.loadedModel && active(state)) rows.push({ item: { id, ...state.loadedModel }, type: 'loaded' })
  }
  return rows
}

function presetReferences(preset) {
  const values = [preset, preset.model, preset.config, preset.launch, preset.launchSpec, preset.snapshot, preset.patch].filter(isObject)
  const paths = new Set(), refs = new Set()
  for (const value of values) {
    const data = modelReferences(value)
    for (const path of data.paths) paths.add(path)
    for (const ref of data.refs) refs.add(ref)
  }
  if (typeof preset.script === 'string') {
    const words = tokenizeLaunchScript(preset.script)
    const cwd = dirname(absolute(words[0]) ?? join(process.cwd(), 'runtime'))
    for (const word of words) {
      const path = argumentPath(word, cwd)
      if (path) paths.add(path)
    }
  }
  return { paths: [...paths], main: [], refs: [...refs] }
}

function active(state) {
  return Boolean(state && (state.child || state.remotePID || state.inflight > 0 || BUSY_MODEL.has(state.status)))
}

function deploymentReferences(manager) {
  const deployments = manager.deployments
  if (!deployments) return new Set()
  const paths = new Set()
  for (const path of [deployments.clusterRoot, deployments.stateRoot]) if (absolute(path)) paths.add(path)
  if (deployments.planPath) {
    try { stat(deployments.planPath) } catch (error) { if (MISSING.has(error.code)) return variants(paths); throw error }
  }
  const plan = deployments.plan()
  let remaining = MAX_REFERENCES
  const filePaths = row => {
    if (!Array.isArray(row?.files)) return
    for (const file of row.files) {
      if (--remaining < 0 || !relativeFile(file?.path)) throw new Error('Unverified deployment files')
      for (const root of [row.downloadRoot, row.remoteRoot, row.localRoot].map(absolute).filter(Boolean)) paths.add(join(root, file.path))
    }
  }
  const readPaths = (row, depth = 0) => {
    if (--remaining < 0 || depth > 20) throw new Error('Unverified deployment references')
    const path = absolute(row)
    if (path) { paths.add(path); return }
    if (Array.isArray(row)) for (const entry of row) readPaths(entry, depth + 1)
    else if (isObject(row)) for (const [name, entry] of Object.entries(row)) {
      if (!['files', 'deletionReceipt', 'retiredModels', 'originalPlanSnapshot'].includes(name)) readPaths(entry, depth + 1)
    }
  }
  readPaths(plan)
  for (const row of [...plan.models ?? [], ...plan.downloadAssets ?? []]) {
    filePaths(row)
    const effective = (plan.models ?? []).includes(row) ? deployments.effectiveRow?.(plan, row) : null
    if (effective?.row && effective.row !== row) { readPaths(effective.row); filePaths(effective.row) }
    if (effective?.target) readPaths(effective.target)
  }
  return variants(paths)
}

function openDirectory(path, expected) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  const anchor = `/proc/self/fd/${fd}`
  try {
    const current = fstatSync(fd, { bigint: true })
    if (physicalPath(anchor) !== path || !current.isDirectory() || key(current) !== expected) throw new Error('Directory identity changed')
    return { fd, anchor }
  } catch (error) { closeSync(fd); throw error }
}

function processUsage(candidates) {
  const used = new Set(), uid = process.getuid?.()
  if (!candidates.length) return used
  let handles = 0
  const contains = value => {
    const path = absolute(value?.replace(/ \(deleted\)$/, ''))
    if (path) for (const candidate of candidates) if (path === candidate.path || candidate.kind === 'runtime-package' && inside(candidate.path, path)) used.add(candidate.path)
  }
  const ignoreVanished = fn => {
    try { fn() } catch (error) {
      if (!MISSING.has(error.code) && !['EACCES', 'EPERM', 'EINVAL'].includes(error.code)) throw error
    }
  }
  scanDirectory('/proc', 8192, name => {
    if (!/^\d+$/.test(name)) return
    const dir = `/proc/${name}`
    ignoreVanished(() => {
      // Cross-user processes can hide their files. Configured deployments are guarded independently.
      if (uid !== undefined && uid !== 0 && Number(stat(dir).uid) !== uid) return
      for (const field of ['exe', 'cwd']) ignoreVanished(() => contains(readlinkSync(join(dir, field))))
      ignoreVanished(() => {
        const args = readVirtualFile(join(dir, 'cmdline'), 512 * 1024).split('\0')
        for (const arg of args) contains(argumentPath(arg))
      })
      ignoreVanished(() => scanDirectory(join(dir, 'fd'), 8192, handle => {
        if (++handles > 65536) throw new Error('Process file descriptors exceed bounds')
        ignoreVanished(() => contains(readlinkSync(join(dir, 'fd', handle))))
      }))
      ignoreVanished(() => {
        const maps = readVirtualFile(join(dir, 'maps'), 2 * 1024 * 1024)
        for (const row of maps.split('\n')) {
          const mappedPath = row.match(/^[^ ]+ +[^ ]+ +[^ ]+ +[^ ]+ +\d+ +(.+)$/)?.[1]
          if (mappedPath) contains(unescapeMount(mappedPath))
        }
      })
    })
  })
  return used
}

function packageEntries(path, info, mounts) {
  const entries = [], queue = [{ path, depth: 0 }]
  const directories = new Map([[path, key(info)]])
  let bytes = 0
  while (queue.length) {
    const parent = queue.pop()
    const { fd, anchor } = openDirectory(parent.path, directories.get(parent.path))
    try {
      scanDirectory(anchor, MAX_PACKAGE_ENTRIES, name => {
        const child = join(parent.path, name), anchored = join(anchor, name)
        if (!relativeFile(name) || entries.length >= MAX_PACKAGE_ENTRIES || parent.depth >= MAX_DEPTH) throw new Error(REASON.inventory)
        if (WEIGHT.test(child) || NATIVE_PART.test(child)) throw new Error(REASON.protected)
        const item = stat(anchored)
        if (item.dev !== info.dev || mounts.includes(child)) throw new Error(REASON.mount)
        if (item.isDirectory()) {
          directories.set(child, key(item))
          queue.push({ path: child, depth: parent.depth + 1 })
        } else if (item.isSymbolicLink()) {
          const target = physicalPath(anchored)
          if (!target || !inside(path, target)) throw new Error(REASON.link)
        } else if (!item.isFile()) throw new Error(REASON.unverified)
        if (!item.isDirectory() && item.nlink !== 1n) throw new Error(REASON.linked)
        const size = item.isFile() ? byteSize(item) : 0
        if (size == null || !Number.isSafeInteger(bytes + size)) throw new Error(REASON.inventory)
        bytes += size
        entries.push({ path: child, parent: parent.path, depth: parent.depth, directory: item.isDirectory(), symlink: item.isSymbolicLink(), identity: key(item), fingerprint: fingerprint(item) })
      })
    } finally { closeSync(fd) }
  }
  entries.sort((a, b) => cmp(a.path, b.path))
  const digest = hash([fingerprint(info), entries.map(entry => [entry.path, entry.fingerprint])])
  return { entries, directories, bytes, digest }
}

function sameRuntimeFile(file, path) {
  if (!file || !absolute(file.realPath) || physicalPath(path) !== file.realPath) return false
  const current = stat(file.realPath)
  const recorded = statSync(file.realPath)
  return current.isFile() && current.nlink === 1n && file.device === recorded.dev && file.inode === recorded.ino && file.size === recorded.size && file.mtimeMs === recorded.mtimeMs && file.ctimeMs === recorded.ctimeMs
}

function validateRequest(input, action) {
  const allowed = action === 'inspect' ? ['kind', 'id', 'assetIds', 'action', 'includeShared', 'configAction'] : ['kind', 'id', 'assetIds', 'action', 'confirmation']
  if (!isObject(input) || Object.keys(input).some(name => !allowed.includes(name)) || input.action !== undefined && input.action !== action || !['model', 'runtime'].includes(input.kind) || typeof input.id !== 'string' || !RECORD_ID.test(input.id)) {
    fail('无效的资产操作或目录标识。', 'INVALID_ASSET_REQUEST', 400)
  }
  const { assetIds, confirmation, includeShared, configAction = 'archive' } = input
  if (assetIds !== undefined && (!Array.isArray(assetIds) || assetIds.length > MAX_SELECTION || assetIds.some(id => typeof id !== 'string' || !ASSET_ID.test(id)) || new Set(assetIds).size !== assetIds.length)) fail('需要有效且不重复的资产标识。', 'INVALID_ASSET_SELECTION', 400)
  if (includeShared !== undefined && (typeof includeShared !== 'boolean' || input.kind !== 'model' || !assetIds?.length)) {
    fail('请明确选择要核对的本机共享模型文件。', 'INVALID_ASSET_SELECTION', 400)
  }
  if (input.configAction !== undefined && (input.kind !== 'model' || !assetIds?.length || !['archive', 'delete'].includes(configAction))) {
    fail('请选择归档或删除所选权重对应的模型配置。', 'INVALID_ASSET_SELECTION', 400)
  }
  if (action === 'delete' && (!assetIds?.length || typeof confirmation !== 'string' || !TOKEN.test(confirmation))) fail('删除需要明确选择和当前界面确认。', 'ASSET_CONFIRMATION_REQUIRED', 400)
  return { kind: input.kind, id: input.id, assetIds: [...assetIds ?? []].sort(cmp), confirmation, includeShared: includeShared === true, configAction }
}

/** GUI confirmation is short-lived, single-use, and bound to a verified selection. */
export class LocalInferAssets {
  #challenges = new Map()

  constructor({ store, manager, runtimeImportsPath, storage }) {
    if (!store?.value || !manager) throw new TypeError('LocalInferAssets requires the config store and manager')
    this.store = store
    this.manager = manager
    this.storage = storage
    const manifest = absolute(runtimeImportsPath)
    this.runtimeImportsRoot = manifest ? dirname(manifest) : null
  }

  inspect(input) {
    const request = validateRequest(input, 'inspect')
    const result = this.#catalog(request, { reviewShared: request.kind === 'model' })
    if (!request.assetIds.length) return this.#view(request, result)
    const selection = this.#selection(result, request.assetIds, request.includeShared)
    const affected = this.#deletionProfiles(request, selection)
    const now = Date.now()
    for (const [token, challenge] of this.#challenges) if (challenge.expires <= now) this.#challenges.delete(token)
    if (this.#challenges.size >= MAX_CHALLENGES) this.#challenges.delete(this.#challenges.keys().next().value)
    const token = randomBytes(32).toString('hex'), expires = now + CHALLENGE_TTL_MS
    this.#challenges.set(token, {
      kind: request.kind, id: request.id, expires, revision: this.store.value.revision,
      includeShared: request.includeShared, configAction: request.configAction,
      affected: hash(affected), assets: selection.map(row => [row.id, selectionFingerprint(row)]),
    })
    const confirmation = { token, expiresAt: new Date(expires).toISOString(), assetIds: request.assetIds }
    if (request.kind === 'model') {
      confirmation.configAction = request.configAction
      confirmation.affectedModels = affected.map(({ assetIds, ...model }) => model)
    }
    return { ...this.#view(request, result), confirmation }
  }

  async delete(input) {
    const request = validateRequest(input, 'delete')
    const execute = () => this.#delete(request)
    const registry = this.manager.runtimes
    const registryGuard = () => request.kind === 'runtime' && typeof registry?.serial === 'function' ? registry.serial(execute) : execute()
    return typeof this.manager.serial === 'function' ? this.manager.serial(registryGuard) : registryGuard()
  }

  /** Internal inventory for engine removal. Detachments describe exact, stopped bindings
   * whose changes the same engine confirmation will preview and commit. */
  planEngineBatch(targets, detachments) {
    if (!Array.isArray(targets) || targets.length > 192) throw new TypeError('Invalid engine asset targets')
    const records = targets.map(input => {
      const request = validateRequest(input, 'inspect')
      return { request, catalog: this.#catalog(request, { detachments, deferProcesses: true }) }
    })
    this.#checkProcessUsage(records.flatMap(({ catalog }) => catalog.rows))
    const byAssetId = new Map()
    const catalogs = records.map(({ request, catalog }) => {
      if (byAssetId.size + catalog.rows.length > 8192) fail('引擎的资产清单过大，请缩小范围。', 'ENGINE_REMOVAL_LIMIT', 409)
      const view = this.#view(request, catalog)
      for (const [index, row] of catalog.rows.entries()) {
        byAssetId.set(row.id, { row, request })
        view.assets[index].primary = row.primary === true
      }
      return view
    })
    const select = assetIds => {
      if (!Array.isArray(assetIds) || assetIds.length > MAX_SELECTION || new Set(assetIds).size !== assetIds.length) fail('引擎移除的文件选择过大或无效。', 'ENGINE_REMOVAL_LIMIT', 409)
      const selection = new Map()
      for (const id of assetIds) {
        const item = byAssetId.get(id)
        if (!item || item.row.reason || !item.row.snapshot) fail('引擎资产不可删除。请刷新并重新确认。', 'ASSET_NOT_ELIGIBLE', 409, { assetId: id })
        selection.set(id, item)
      }
      const fingerprint = hash([...selection].map(([id, item]) => [id, item.row.snapshot]))
      const remove = id => {
        const item = selection.get(id)
        if (!item) fail('引擎资产不在当前确认中。', 'ASSET_NOT_ELIGIBLE', 409, { assetId: id })
        selection.delete(id)
        return this.#removeAsset(item.row, item.request.id)
      }
      return { fingerprint, remove }
    }
    return { catalogs, select }
  }

  #view({ kind, id }, { rows, reason }) {
    return {
      kind, id,
      assets: rows.map(row => {
        const { id, path, kind, bytes, exists, reason, sharedReferences } = row
        const shared = canConfirmShared(row)
        return {
          id, path, kind, bytes: bytes ?? null, exists: exists === null ? null : exists === true,
          eligible: !reason && !shared, reason: reason ?? (shared ? REASON.shared : null),
          ...(shared ? { canConfirmShared: true, sharedReferences } : {}),
        }
      }),
      ...(reason ? { reason } : {}),
    }
  }

  #selection({ rows }, assetIds, includeShared) {
    const byId = new Map(rows.map(row => [row.id, row]))
    return assetIds.map(id => {
      const row = byId.get(id)
      if (!row || row.reason || !row.snapshot) fail('资产不可删除。请刷新后重新核对选择。', 'ASSET_NOT_ELIGIBLE', 409, { assetId: id, reason: row?.reason ?? '资产不在当前目录中。' })
      if (canConfirmShared(row) && !includeShared) fail('请核对所选共享文件影响的配置后再确认。', 'ASSET_NOT_ELIGIBLE', 409, { assetId: id, reason: REASON.shared })
      return row
    })
  }

  #modelRoots(value) {
    const dataDir = this.storage ? physicalPath(this.store.dataDir) : null
    return verifiedRoots([
      ...(value.settings?.modelRoots ?? []), ...(this.storage?.weightRoots() ?? []),
      dataDir ? join(dataDir, 'model-downloads', 'snapshots') : null,
    ])
  }

  #catalog(request, { detachments, deferProcesses = false, reviewShared = false } = {}) {
    const { kind, id } = request, value = this.store.value
    if (kind === 'model') {
      const model = value.models?.find(row => row.id === id) ?? value.archivedModels?.find(row => row.id === id)
      if (model?.remoteBinding) {
        const reason = '此清单来自 SSH 目录登记。请在所属节点管理文件。'
        const entries = [
          [model.artifactPath, 'weight', model.remoteBinding.bytes],
          [model.enginePath, 'runtime-executable'],
          [model.draftPath, 'weight'],
          [model.engramPath, 'engram'],
        ]
        const seen = new Set()
        const rows = entries.filter(([path]) => path && !seen.has(path) && seen.add(path)).map(([path, kind, bytes]) =>
          ({ id: safeId('model', id, path), path, kind, bytes, exists: null, reason }))
        return { rows, reason }
      }
    }
    const mounts = mountPoints()
    const dataDir = physicalPath(this.store.dataDir)
    const cache = kind === 'model' && dataDir ? join(dataDir, 'engram-packs', id) : null
    const roots = this.#modelRoots(value)
    const derivedRoots = cache ? verifiedRoots([cache]) : []
    const result = kind === 'model'
      ? this.#modelRows(id, value, roots, mounts, derivedRoots)
      : this.#runtimeRows(id, value, mounts)
    const { rows } = result
    if (rows.some(row => !row.reason)) {
      try { this.#checkReferences(request, rows, value, roots, mounts, { detachments, reviewShared }) }
      catch { for (const row of rows) row.reason ??= REASON.inventory }
    }
    if (!deferProcesses) this.#checkProcessUsage(rows)
    return result
  }

  #checkProcessUsage(rows) {
    const candidates = rows.filter(row => !row.reason)
    if (!candidates.length) return
    try {
      const used = processUsage(candidates)
      for (const row of candidates) if (used.has(row.path)) row.reason = REASON.busy
    } catch { for (const row of candidates) row.reason = REASON.noProc }
  }

  #modelRows(id, value, roots, mounts, derivedRoots) {
    const model = (value.models ?? []).find(row => row.id === id) ?? (value.archivedModels ?? []).find(row => row.id === id)
    if (!model) fail('找不到此模型配置。', 'UNKNOWN_ASSET_MODEL', 404)
    const candidates = new Map()
    const primaryPath = exactPath(model.artifactPath || model.modelPath || model.sourcePath)
    const add = (path, kind, reason = null, primary = false) => {
      if (!path) return
      if (candidates.has(path)) {
        if (primary) candidates.get(path).primary = true
        return
      }
      if (candidates.size >= MAX_SELECTION) throw new Error(REASON.inventory)
      candidates.set(path, { path, kind, reason, primary })
    }
    let modelReason = null
    try {
      if (protectedModel(model)) modelReason = REASON.protected
      else if (model.deploymentId || model.nodeId?.startsWith('deployment-')) modelReason = REASON.deployment
      else if (model.connectMode === 'endpoint' || (model.nodeId ?? 'local') !== 'local') modelReason = REASON.remote
      else if (active(this.manager.runtime?.get(id)) || this.manager.conversions?.has(id) || this.manager.scanPromise) modelReason = REASON.busy
      if (model.engineType === 'basalt' && derivedRoots.length) {
        const directory = derivedRoots[0].path
        scanDirectory(directory, MAX_SELECTION, name => {
          if (CACHED_BASALT_NAME.test(name)) add(join(directory, name), 'engram-cache')
        })
      }
      for (const value of modelReferences(model, { auxOnly: true }).paths) {
        const path = exactPath(value)
        if (path && (WEIGHT.test(path) || /\.(?:bin|engram|ple|table)$/i.test(path))) add(path, 'engram')
      }
      for (const field of MODEL_PATHS) {
        const path = exactPath(model[field])
        if (!path) continue
        const kind = AUX_NAME.test(path) ? 'engram' : 'weight'
        const primary = path === primaryPath
        if (WEIGHT.test(path) || NATIVE_PART.test(path)) add(path, NATIVE_PART.test(path) ? 'shard' : kind, null, primary)
        const split = splitName(path)
        if (split) {
          if (split.index < 1 || split.index > split.count || split.count > MAX_SELECTION) throw new Error(REASON.inventory)
          for (let index = 1; index <= split.count; index++) {
            const shard = join(split.directory, `${split.stem}-${String(index).padStart(split.width, '0')}-of-${split.total}${split.extension}`)
            add(shard, kind === 'engram' ? kind : 'shard', null, primary)
          }
          if (kind !== 'engram') candidates.get(path).kind = 'shard'
        } else if (/\.ninfer$/i.test(path)) {
          const current = probePath(path, roots, mounts)
          if (current.stat) {
            const directory = nativeDirectory(path)
            if (directory.protected) modelReason = REASON.protected
            for (const name of directory.files) add(join(dirname(path), name), 'shard', null, primary)
          }
        } else if (!WEIGHT.test(path) && !NATIVE_PART.test(path)) {
          const current = probePath(path, roots, mounts, true)
          if (!current.stat) { add(path, 'weight', current.reason, primary); continue }
          const { config, files } = hfWeights(path)
          if ([config._name_or_path, config.name_or_path, config.model_type, config.name].some(protectedName)) modelReason = REASON.protected
          for (const name of files) add(join(path, name), files.length > 1 ? 'shard' : 'weight', null, primary)
        }
      }
    } catch { modelReason ??= REASON.inventory }
    const rows = [...candidates.values()].sort((a, b) => cmp(a.path, b.path)).map(candidate => {
      const cached = candidate.kind === 'engram-cache'
      const current = probePath(candidate.path, cached ? derivedRoots : roots, mounts)
      let reason = modelReason ?? (protectedName(candidate.path) ? REASON.protected : candidate.reason ?? current.reason)
      if (cached && !reason && !inspectBasaltArtifact(candidate.path).available) reason = REASON.inventory
      const snapshot = current.stat ? hash([key(current.root.stat), current.parentIdentity, fingerprint(current.stat)]) : null
      return { ...candidate, ...current, id: safeId('model', id, candidate.path), reason, snapshot }
    })
    return { rows, reason: modelReason ?? (rows.length ? null : REASON.inventory) }
  }

  #runtimeRows(id, value, mounts) {
    const runtime = (value.runtimes ?? []).find(row => row.id === id)
    if (!runtime) fail('找不到此运行时登记。', 'UNKNOWN_ASSET_RUNTIME', 404)
    const executable = absolute(runtime.path)
    const dataDir = physicalPath(this.store.dataDir)
    const roots = verifiedRoots([
      dataDir ? join(dataDir, 'runtime-packages') : null,
      ...(this.storage?.roots('runtimes') ?? []),
      this.runtimeImportsRoot,
      join(homedir(), '.lmstudio/extensions/backends'),
    ])
    if (!executable) return { rows: [], reason: REASON.unverified }
    const row = (path, kind, current, reason) => ({ ...current, id: safeId('runtime', id, path), path, kind, reason })
    const unmanaged = reason => ({ rows: [row(executable, 'runtime-executable', probePath(executable, [], mounts), reason)] })
    const scope = roots.find(root => inside(root.path, executable))
    if (!scope) return unmanaged(REASON.unowned)
    let path = dirname(executable), markerPath
    while (inside(scope.path, path)) {
      markerPath = join(path, RUNTIME_PACKAGE_MARKER)
      try { stat(markerPath); break }
      catch (error) {
        if (!MISSING.has(error.code)) return unmanaged(REASON.marker)
        path = dirname(path)
      }
    }
    if (!inside(scope.path, path)) return unmanaged(REASON.unowned)
    const current = probePath(path, [scope], mounts, true)
    if (current.reason) return { rows: [row(path, 'runtime-package', current, current.reason)] }
    let pkg
    try {
      const marker = json(markerPath, 4096)
      const { schemaVersion, type, id: markedId, backendId, executableRelativePath, version, archives } = marker ?? {}
      if (!isObject(marker) || schemaVersion !== 1 || type !== 'localinfer-runtime-package' || markedId !== runtime.id || backendId !== runtime.backendId || !relativeFile(executableRelativePath) || join(path, executableRelativePath) !== executable || !runtime.file || !absolute(runtime.file.realPath) || !inside(path, runtime.file.realPath)) throw new Error(REASON.marker)
      if (!smallString(version) || !version.trim() || !Array.isArray(archives) || archives.length > 32 || archives.some(archive => !smallString(archive?.name) || !archive.name || typeof archive.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(archive.sha256))) throw new Error(REASON.marker)
      if (protectedName(path) || protectedName(runtime.name)) throw new Error(REASON.protected)
      const previousPartial = runtime.status === 'unavailable' && runtime.validationError?.code === PACKAGE_UNAVAILABLE
      let validExecutable = false
      try { validExecutable = sameRuntimeFile(runtime.file, executable) }
      catch (error) { if (!MISSING.has(error.code)) throw error }
      if (!validExecutable) {
        let missing = false
        try { stat(executable) } catch (error) { if (!MISSING.has(error.code)) throw error; missing = true }
        if (!previousPartial || !missing) throw new Error(REASON.marker)
      }
      pkg = packageEntries(path, current.stat, mounts)
    } catch (error) {
      const reason = Object.values(REASON).includes(error.message) ? error.message : REASON.marker
      return { rows: [row(path, 'runtime-package', current, reason)] }
    }
    return { rows: [row(path, 'runtime-package', { ...current, bytes: pkg.bytes, pkg, snapshot: hash([key(scope.stat), current.parentIdentity, pkg.digest]) }, null)] }
  }

  #checkReferences({ kind, id }, rows, value, roots, mounts, { detachments, reviewShared }) {
    const profiles = profileRows(value, this.manager)
    const inventory = this.manager.library?.entries ?? []
    const runtimes = value.runtimes ?? []
    if (!Array.isArray(inventory) || inventory.length > MAX_INVENTORY || runtimes.length > 64) throw new Error(REASON.inventory)
    const deployments = deploymentReferences(this.manager)
    const libraryByPath = new Map(), protectedPaths = new Set(), track = (paths, owner) => {
      for (const path of paths) {
        if (!libraryByPath.has(path)) libraryByPath.set(path, new Set())
        libraryByPath.get(path).add(owner)
        if (libraryByPath.size > MAX_INVENTORY) throw new Error(REASON.inventory)
      }
    }
    for (const entry of inventory) {
      if (!entry?.path || !Array.isArray(entry.files)) continue
      if (entry.files.length > MAX_INVENTORY) throw new Error(REASON.inventory)
      const paths = new Set([entry.path, entry.realPath].map(absolute).filter(Boolean))
      for (const file of entry.files) {
        if (file.aliases !== undefined && (!Array.isArray(file.aliases) || file.aliases.length > MAX_ROOTS)) throw new Error(REASON.inventory)
        for (const raw of [file.path, file.realPath, ...file.aliases ?? []]) {
          const path = absolute(raw)
          if (path) paths.add(path)
          if (paths.size > MAX_INVENTORY) throw new Error(REASON.inventory)
        }
      }
      const protectedEntry = protectedName(entry.name) || [...paths].some(protectedName)
      if (protectedEntry) for (const path of paths) protectedPaths.add(path)
      const owner = { paths, protected: protectedEntry }
      track(paths, owner)
    }
    const settings = value.settings ?? {}
    const references = [], defaultPaths = variants([
      settings.enginePath, settings.llamaEnginePath, settings.rpcEnginePath, settings.pythonPath, settings.conversionScript,
    ])
    const runtimeById = new Map(runtimes.map(runtime => [runtime.id, runtime]))
    const selectedRuntime = kind === 'runtime' ? runtimeById.get(id) : null
    const canBeHfShard = kind === 'model' && rows.some(row => /\.safetensors$/i.test(row.path))
    const hfReferences = new Map()
    let referenceCount = 0
    for (const { item: original, type, owner } of profiles) {
      // The selected profile's own references remain as provenance after file removal.
      if (kind === 'model' && original.id === id && type !== 'preset') continue
      const effect = selectedRuntime && type === 'model' && detachments?.get(id)?.get(original.id)
      const item = effect && !active(this.manager.runtime?.get(original.id)) && !this.manager.conversions?.has(original.id)
        ? { ...original, ...(effect.runtimeId ? { engineRuntimeId: '' } : {}), ...(effect.enginePath ? { enginePath: '' } : {}) }
        : original
      const runtimePath = runtimeById.get(item.engineRuntimeId)?.path ?? (['llamacpp', 'avalon'].includes(item.engineType) ? settings.llamaEnginePath : settings.enginePath)
      const fromProfile = type === 'preset' ? presetReferences(item) : modelReferences(item, { runtimePath })
      const paths = variants(fromProfile.paths)
      const main = variants(fromProfile.main)
      const protectedProfile = protectedModel(item) || Boolean(reviewShared && owner && protectedModel(owner))
      const busy = type === 'loaded' || type === 'model' && (active(this.manager.runtime?.get(item.id)) || this.manager.conversions?.has(item.id))
      const reason = protectedProfile ? REASON.protected : busy ? REASON.busy : REASON.shared
      const isLocal = profile => !profile.deploymentId && !profile.remoteBinding && profile.connectMode !== 'endpoint' && (profile.nodeId ?? 'local') === 'local'
      let sharedReference
      if (reviewShared && reason === REASON.shared && isLocal(owner ?? item) && (type !== 'preset' || isLocal(item.patch ?? item))) {
        const ownerName = owner?.name || owner?.id
        const label = item.name || item.id || (type === 'preset' ? '启动预设' : '模型配置')
        const id = item.id ?? owner?.id
        const engineType = item.patch?.engineType ?? item.engineType ?? owner?.engineType
        sharedReference = { type, name: type === 'preset' && ownerName ? `${ownerName} · ${label}` : label }
        if (smallString(id)) sharedReference.id = id
        if (smallString(engineType)) sharedReference.engineType = engineType
      }
      if (selectedRuntime && fromProfile.refs.includes(selectedRuntime.id)) for (const row of rows) row.reason ??= reason
      for (const path of main) {
        for (const entry of libraryByPath.get(path) ?? []) for (const file of entry.paths) paths.add(file)
        if (!canBeHfShard || !['sglang', 'vllm', 'radiance', 'tensorfold'].includes(item.engineType) || WEIGHT.test(path) || NATIVE_PART.test(path)) continue
        const real = physicalPath(path)
        if (!real || !stat(real).isDirectory()) continue
        if (!hfReferences.has(real)) hfReferences.set(real, variants(hfWeights(real, true).files.map(name => join(real, name))))
        for (const file of hfReferences.get(real)) paths.add(file)
      }
      referenceCount += paths.size
      if (referenceCount > MAX_REFERENCES) throw new Error(REASON.inventory)
      references.push({ paths, main, reason, sharedReference })
    }
    for (const runtime of runtimes) {
      if (runtime.id !== selectedRuntime?.id) references.push({ paths: variants(runtimeReferences(runtime)), main: [], reason: REASON.shared })
    }
    for (const row of rows) {
      if (row.reason) continue
      if (protectedPaths.has(row.path)) row.reason = REASON.protected
      else if ([...deployments].some(path => overlaps(path, row.path))) row.reason = REASON.deployment
      else if ([...defaultPaths].some(path => overlaps(path, row.path))) row.reason = REASON.shared
      const affected = new Map()
      for (const { paths, main, reason, sharedReference } of references) {
        if (row.reason) break
        let matches = [...paths].some(path => overlaps(path, row.path) || siblingWeight(path, row.path))
        // Native shard metadata can refer to a sibling whose filename uses a different stem.
        if (!matches && row.kind === 'shard') for (const path of main) {
          if (!/\.ninfer$/i.test(path) || dirname(path) !== dirname(row.path) || !probePath(path, roots, mounts).stat) continue
          if (nativeDirectory(path).files.some(name => join(dirname(path), name) === row.path)) { matches = true; break }
        }
        if (!matches) continue
        if (sharedReference) affected.set(JSON.stringify(sharedReference), sharedReference)
        else row.reason = reason
      }
      if (!row.reason && affected.size) row.sharedReferences = [...affected.keys()].sort(cmp).map(key => affected.get(key))
      if (!row.reason && kind === 'model' && /\.gguf(?:_file)?$/i.test(row.path)) {
        // Names in GGUF metadata defend renamed files. A standard split filename or known
        // library group is required for a GGUF whose metadata declares unnamed siblings.
        const info = inspectResourceMetadata(row.path)
        const metadata = info.metadata ?? {}
        if (Object.entries(metadata).some(([name, value]) => name.startsWith('general.') && protectedName(value))) row.reason = REASON.protected
        else if (info.splitCount > 1 && !splitName(row.path) && !libraryByPath.has(row.path)) row.reason = REASON.inventory
      }
    }
  }

  #deletionProfiles({ kind, id }, selection) {
    if (kind !== 'model') return []
    const candidates = new Set([id])
    for (const row of selection) for (const reference of row.sharedReferences ?? []) {
      if (reference.type === 'model') candidates.add(reference.id)
    }
    const value = this.store.value
    const roots = this.#modelRoots(value)
    const mounts = mountPoints()
    const profiles = []
    for (const model of value.models ?? []) {
      if (!candidates.has(model.id) || model.deploymentId || model.remoteBinding || model.connectMode === 'endpoint' ||
          (model.nodeId ?? 'local') !== 'local' || active(this.manager.runtime?.get(model.id)) || this.manager.conversions?.has(model.id)) continue
      const primary = exactPath(model.artifactPath || model.modelPath || model.sourcePath)
      if (!primary) continue
      const primaryAliases = variants([primary])
      const ownRows = this.#modelRows(model.id, value, roots, mounts, []).rows
      const weights = variants([primary, ...ownRows.filter(row => row.primary).map(row => row.path)])
      for (const entry of this.manager.library?.entries ?? []) {
        if (entry.kind !== 'main') continue
        const names = [entry.path, entry.realPath, ...(entry.aliases ?? [])]
        const members = entry.files ?? []
        if (entry.format !== 'hf-directory') {
          for (const file of members) names.push(file.path, file.realPath, ...(file.aliases ?? []))
        }
        if (!names.some(path => primaryAliases.has(path))) continue
        if (entry.format === 'hf-directory') {
          for (const name of entry.weights ?? []) {
            if (relativeFile(name)) for (const path of variants([join(entry.path, name)])) weights.add(path)
          }
        } else {
          for (const path of names.filter(absolute)) weights.add(path)
        }
      }
      const assetIds = selection.filter(row => weights.has(row.path)).map(row => row.id)
      if (assetIds.length) profiles.push({ id: model.id, name: model.name ?? model.id, engineType: model.engineType ?? 'ninfer', assetIds })
    }
    return profiles.sort((a, b) => cmp(a.id, b.id))
  }

  #applyModelConfigAction(affected, receipt, action) {
    const files = new Map(receipt.items.filter(item => item.status === 'deleted').map(item => [item.id, item.path]))
    const profiles = affected.filter(model => model.assetIds.some(id => files.has(id)))
    if (!profiles.length) return
    const byId = new Map(profiles.map(model => [model.id, model]))
    try {
      this.store.update(value => {
        if (action === 'archive') {
          const archives = (value.models ?? []).filter(model => byId.has(model.id)).map(model => ({
            ...model, archivedAt: receipt.at, archiveReason: 'deleted-local-model-files', restorable: true,
            archiveEvidence: { receiptId: receipt.id, deletedPaths: byId.get(model.id).assetIds.flatMap(id => files.has(id) ? [files.get(id)] : []) },
          }))
          value.archivedModels = [...(value.archivedModels ?? []), ...archives]
        } else if (value.settings?.pinnedModelIds) {
          value.settings.pinnedModelIds = value.settings.pinnedModelIds.filter(id => !byId.has(id))
        }
        value.models = (value.models ?? []).filter(model => !byId.has(model.id))
      })
    } catch {
      receipt.configError = '文件删除后无法保存配置变更。'
      return
    }
    receipt.profiles = profiles.map(({ id, name }) => ({ id, name, action: action === 'archive' ? 'archived' : 'deleted' }))
    if (action === 'delete') for (const { id } of profiles) this.manager.runtime?.delete(id)
  }

  #delete(request) {
    const challenge = this.#challenges.get(request.confirmation)
    this.#challenges.delete(request.confirmation)
    if (!challenge || challenge.expires <= Date.now() || challenge.kind !== request.kind || challenge.id !== request.id || challenge.revision !== this.store.value.revision || JSON.stringify(challenge.assets.map(([id]) => id)) !== JSON.stringify(request.assetIds)) {
      fail('删除确认无效、已使用或已过期。请重新检查并确认。', 'ASSET_CONFIRMATION_STALE', 409)
    }
    const options = { reviewShared: request.kind === 'model' }
    const before = this.#catalog(request, options)
    const selection = this.#selection(before, request.assetIds, challenge.includeShared)
    const affected = this.#deletionProfiles(request, selection)
    if (hash(affected) !== challenge.affected || selection.some((row, index) => selectionFingerprint(row) !== challenge.assets[index][1])) {
      fail('所选文件或引用已更改。请重新检查并确认。', 'ASSET_CONFIRMATION_STALE', 409)
    }
    const receipt = { id: randomUUID(), kind: request.kind, recordId: request.id, at: new Date().toISOString(), status: 'failed', items: [] }
    let changed = 0
    for (const row of selection) {
      const result = this.#removeAsset(row, request.id, () => this.#markRuntimeUnavailable(request.id))
      changed += result.changes
      const { recordId, ...item } = result.item
      receipt.items.push(item)
    }
    if (request.kind === 'model') {
      this.#applyModelConfigAction(affected, receipt, challenge.configAction)
      const deletedPaths = receipt.items.filter(item => item.status === 'deleted').map(item => item.path)
      this.manager.pruneDeletedModelFiles?.(deletedPaths)
    }
    receipt.status = !receipt.configError && receipt.items.every(item => item.status === 'deleted') ? 'deleted' : changed > 0 ? 'partial' : 'failed'
    this.#log(receipt, 'item', receipt.items)
    this.#log(receipt, 'end', { status: receipt.status, profiles: receipt.profiles, configError: receipt.configError })
    this.manager.artifactCache?.clear()
    try { this.manager.emit?.('catalog'); this.manager.emit?.('change') } catch {}
    let after
    try { after = this.#view(request, this.#catalog(request, options)) }
    catch { after = { kind: request.kind, id: request.id, assets: [], reason: REASON.inventory } }
    const current = new Set(after.assets.map(row => row.id))
    for (const row of selection) {
      if (current.has(row.id)) continue
      // The final package marker or a shard declaration can disappear in this transaction.
      const observed = probePath(row.path, [], null)
      after.assets.push({ id: row.id, path: row.path, kind: row.kind, bytes: observed.bytes ?? null, exists: observed.exists === true, eligible: false, reason: observed.exists === false ? REASON.missing : REASON.inventory })
    }
    return { ...after, receipt }
  }

  #log(receipt, phase, details) {
    try {
      if (typeof this.manager.log !== 'function') throw new Error('No manager audit log')
      const records = Array.isArray(details) ? details : [details]
      for (const record of records) this.manager.log(null, 'LocalInfer asset deletion ' + JSON.stringify({ receiptId: receipt.id, kind: receipt.kind, recordId: receipt.recordId, phase, ...record }))
    } catch { receipt.logError = '无法将删除回执写入管理器日志。' }
  }

  #removeAsset(row, recordId, beforePackageRemoval) {
    const item = { id: row.id, recordId, path: row.path, status: 'failed' }
    let changes = 0
    try {
      if (row.kind === 'runtime-package') {
        beforePackageRemoval?.()
        item.filesDeleted = 0
        this.#removePackage(row, isFile => { if (isFile) item.filesDeleted++; changes++ })
      } else {
        this.#removeFile(row)
        changes++
      }
      item.status = 'deleted'
    } catch (error) {
      item.status = MISSING.has(error.code) && !changes ? 'missing' : 'failed'
      item.reason = error instanceof LocalInferAssetError ? error.message : `无法删除已确认路径（${error.code ?? '路径可能已更改'}）。`
    }
    return { item, changes }
  }

  #markRuntimeUnavailable(id) {
    this.store.update(value => {
      const record = (value.runtimes ?? []).find(row => row.id === id)
      if (!record) fail('运行时登记已更改。', 'ASSET_CONFIRMATION_STALE', 409)
      markRuntimePackageUnavailable(record)
    })
  }

  #removeFile(row) {
    const parent = dirname(row.path)
    const { fd, anchor } = openDirectory(parent, row.parentIdentity)
    try {
      const item = join(anchor, basename(row.path)), observed = stat(item)
      const root = stat(row.root.path)
      const snapshot = hash([key(root), row.parentIdentity, fingerprint(observed)])
      if (!root.isDirectory() || physicalPath(row.root.path) !== row.root.path || !observed.isFile() || observed.nlink !== 1n || snapshot !== row.snapshot || physicalPath(anchor) !== parent) fail('文件自确认后已更改。', 'ASSET_CONFIRMATION_STALE')
      unlinkSync(item)
    } finally { closeSync(fd) }
  }

  #removePackage(row, removed) {
    const { path, pkg } = row
    const scope = stat(row.root.path)
    if (!scope.isDirectory() || key(scope) !== key(row.root.stat) || physicalPath(row.root.path) !== row.root.path) fail('运行时包的管理目录已更改。', 'ASSET_CONFIRMATION_STALE')
    const marker = join(path, RUNTIME_PACKAGE_MARKER)
    const entries = pkg.entries.filter(entry => entry.path !== marker).sort((a, b) => Number(b.symlink) - Number(a.symlink) || b.depth - a.depth || Number(a.directory) - Number(b.directory) || cmp(a.path, b.path))
    const remove = entry => {
      const { fd, anchor } = openDirectory(entry.parent, pkg.directories.get(entry.parent))
      try {
        const linked = join(anchor, basename(entry.path)), observed = stat(linked)
        if (physicalPath(anchor) !== entry.parent || (entry.directory ? !observed.isDirectory() || key(observed) !== entry.identity : observed.nlink !== 1n || fingerprint(observed) !== entry.fingerprint)) fail('运行时包的内容已更改。', 'ASSET_CONFIRMATION_STALE')
        if (entry.directory) rmdirSync(linked)
        else unlinkSync(linked)
        removed(!entry.directory)
      } finally { closeSync(fd) }
    }
    for (const entry of entries) remove(entry)
    const { fd, anchor } = openDirectory(path, pkg.directories.get(path))
    try {
      scanDirectory(anchor, 1, name => { if (name !== RUNTIME_PACKAGE_MARKER) fail('运行时包出现未确认的内容。', 'ASSET_CONFIRMATION_STALE') })
      remove(pkg.entries.find(entry => entry.path === marker))
      const parent = dirname(path)
      const outer = openDirectory(parent, row.parentIdentity)
      try {
        const linked = join(outer.anchor, basename(path))
        if (key(stat(linked)) !== pkg.directories.get(path) || physicalPath(outer.anchor) !== parent) fail('运行时包目录已更改。', 'ASSET_CONFIRMATION_STALE')
        rmdirSync(linked)
      } finally { closeSync(outer.fd) }
    } finally { closeSync(fd) }
  }
}
