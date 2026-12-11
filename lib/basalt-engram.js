import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdir, open, realpath, stat, statfs, unlink } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { ConfigError } from './config.js'

const PLE_NAME = 'per_layer_token_embd.weight'
const DIRECTORY_BYTES = 64 * 1024
const BASALT_ALIGNMENT = 2 * 1024 * 1024
const GGUF_TENSOR_ALIGNMENT = 4096
const META_LIMIT = 64 * 1024 * 1024
const READ_CHUNK = 4 * 1024 * 1024
const SECTION_ENTRY_BYTES = 128
const STORAGE = new Map([
  [6, ['Q5_0', 32, 22]], [7, ['Q5_1', 32, 24]], [8, ['Q8_0', 32, 34]],
  [20, ['IQ4_NL', 32, 18]], [30, ['BF16', 1, 2]],
])

function check(condition, message) {
  if (!condition) throw new ConfigError(message)
}
function safeNumber(value) {
  check(value <= BigInt(Number.MAX_SAFE_INTEGER), 'Engram 文件整数超出可处理范围')
  return Number(value)
}
function align(value, boundary) { return Math.ceil(value / boundary) * boundary }
function hash(bytes) { return createHash('sha256').update(bytes).digest() }
function identity(info) { return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':') }

async function readExact(fd, buffer, length, position) {
  for (let at = 0; at < length;) {
    const { bytesRead } = await fd.read(buffer, at, length - at, position + at)
    check(bytesRead > 0, 'Engram 或 Basalt 文件读取不完整')
    at += bytesRead
  }
  return buffer.subarray(0, length)
}

async function writeExact(fd, bytes, position) {
  for (let at = 0; at < bytes.length;) {
    const { bytesWritten } = await fd.write(bytes, at, bytes.length - at, position + at)
    check(bytesWritten > 0, 'Basalt 缓存写入不完整')
    at += bytesWritten
  }
}

async function readBasalt(fd, fileSize) {
  const header = await readExact(fd, Buffer.alloc(DIRECTORY_BYTES), DIRECTORY_BYTES, 0)
  check(header.toString('ascii', 0, 8) === 'BASALTMF' && header.readUInt32LE(8) === 2, '需要 Basalt v2 模型包')
  const count = header.readUInt32LE(12)
  check(count > 1 && count <= (DIRECTORY_BYTES - 64) / SECTION_ENTRY_BYTES && safeNumber(header.readBigUInt64LE(16)) === fileSize,
    'Basalt 文件目录无效')
  const sections = new Map()
  let previousEnd = DIRECTORY_BYTES
  const ranges = []
  for (let index = 0; index < count; index++) {
    const at = 64 + index * SECTION_ENTRY_BYTES
    const name = header.subarray(at, at + 64).toString('utf8').split('\0')[0]
    const offset = safeNumber(header.readBigUInt64LE(at + 64))
    const size = safeNumber(header.readBigUInt64LE(at + 72))
    const digest = Buffer.from(header.subarray(at + 80, at + 112))
    check(name && !sections.has(name) && offset >= DIRECTORY_BYTES && offset % BASALT_ALIGNMENT === 0 &&
      size > 0 && size <= fileSize - offset, 'Basalt 文件段无效')
    const section = { name, offset, size, digest }
    sections.set(name, section)
    ranges.push(section)
  }
  for (const { offset, size } of ranges.sort((a, b) => a.offset - b.offset)) {
    check(offset >= previousEnd, 'Basalt 文件段重叠')
    previousEnd = offset + size
  }
  const info = sections.get('meta')
  check(info && info.size <= META_LIMIT && sections.has('gguf'), 'Basalt 文件缺少 GGUF 或元数据段')
  const bytes = await readExact(fd, Buffer.alloc(info.size), info.size, info.offset)
  check(hash(bytes).equals(info.digest), 'Basalt 元数据 SHA-256 校验失败')
  const meta = JSON.parse(bytes.toString('utf8'))
  check(meta.gguf_kv?.['general.architecture'] === 'qwen4exp' && meta.tensors?.[PLE_NAME], '模型包必须包含 Qwen4 Engram 张量')
  return { sections, meta }
}

async function readPleguf(fd, fileSize) {
  const length = Math.min(fileSize, READ_CHUNK)
  const bytes = await readExact(fd, Buffer.alloc(length), length, 0)
  let at = 0
  const range = length => {
    check(Number.isSafeInteger(length) && length >= 0 && length <= bytes.length - at, 'Engram GGUF 文件头不完整或超出读取限制')
    const position = at
    at += length
    return position
  }
  const u32 = () => bytes.readUInt32LE(range(4))
  const u64 = () => safeNumber(bytes.readBigUInt64LE(range(8)))
  const str = () => {
    const size = u64()
    const position = range(size)
    return bytes.toString('utf8', position, position + size)
  }
  const scalarSize = [1, 1, 2, 2, 4, 4, 4, 1, 0, 0, 8, 8, 8]
  function skip(type) {
    if (type === 8) { range(u64()); return }
    if (type === 9) {
      const scalar = u32(), count = u64()
      if (scalar === 8) {
        check(count <= length / 8, 'Engram GGUF 数组过大')
        for (let i = 0; i < count; i++) range(u64())
      } else {
        check(scalarSize[scalar] > 0, 'Engram GGUF 数组类型无效')
        range(count * scalarSize[scalar])
      }
      return
    }
    check(scalarSize[type] > 0, 'Engram GGUF 元数据类型无效')
    range(scalarSize[type])
  }
  const signature = range(4)
  check(bytes.toString('ascii', signature, signature + 4) === 'GGUF' && u32() === 3 && u64() === 1,
    'Engram 文件应为仅包含查表张量的 GGUF v3')
  const fields = u64()
  check(fields <= 10_000, 'Engram GGUF 元数据项过多')
  let alignment = 32
  for (let i = 0; i < fields; i++) {
    const key = str(), type = u32()
    if (key === 'general.alignment') {
      check(type === 4, 'Engram GGUF 对齐值类型无效')
      alignment = u32()
      check(alignment > 0 && alignment <= 4096 && (alignment & (alignment - 1)) === 0, 'Engram GGUF 对齐值无效')
    } else skip(type)
  }
  const name = str()
  check(name === PLE_NAME && u32() === 2, 'Engram GGUF 缺少二维查表张量')
  const shape = [u64(), u64()]
  const typeId = u32(), relative = u64()
  const format = STORAGE.get(typeId)
  check(format && shape.every(n => n > 0) && shape[0] % format[1] === 0, 'Engram 张量类型或形状不受支持')
  const offset = align(at, alignment) + relative
  const size = shape[0] / format[1] * shape[1] * format[2]
  check(Number.isSafeInteger(offset) && Number.isSafeInteger(size) && size <= fileSize - offset, 'Engram GGUF 张量数据不完整')
  return { shape, type: format[0], typeId, offset, size }
}

async function copyRange(src, start, size, dst, target, digest, buffer) {
  for (let offset = 0; offset < size;) {
    const count = Math.min(size - offset, buffer.length)
    const bytes = await readExact(src, buffer, count, start + offset)
    if (digest) digest.update(bytes)
    if (dst) await writeExact(dst, bytes, target + offset)
    offset += count
  }
}

function makeDirectory(sections, end) {
  const header = Buffer.alloc(DIRECTORY_BYTES)
  header.write('BASALTMF', 0, 'ascii')
  header.writeUInt32LE(2, 8)
  header.writeUInt32LE(sections.length, 12)
  header.writeBigUInt64LE(BigInt(end), 16)
  for (const [index, { name, offset, size, digest }] of sections.entries()) {
    const at = 64 + index * SECTION_ENTRY_BYTES
    header.write(name, at, 64, 'utf8')
    header.writeBigUInt64LE(BigInt(offset), at + 64)
    header.writeBigUInt64LE(BigInt(size), at + 72)
    digest.copy(header, at + 80)
  }
  return header
}

async function splice(sourcePath, sidePath, outputPath, cacheRoot, baseIdentity, donorIdentity) {
  const source = await open(sourcePath, 'r')
  let donor, out, temporary
  try {
    donor = await open(sidePath, 'r')
    const [sourceInfo, donorInfo] = await Promise.all([source.stat(), donor.stat()])
    check(sourceInfo.isFile() && donorInfo.isFile(), 'Engram 与 Basalt 路径需要指向文件')
    check(identity(sourceInfo) === baseIdentity && identity(donorInfo) === donorIdentity, '权重文件在准备期间发生变化')
    const old = await readBasalt(source, sourceInfo.size)
    const replacement = await readPleguf(donor, donorInfo.size)
    const sourceGGUF = old.sections.get('gguf')
    const tensors = Object.entries(old.meta.tensors).sort((a, b) => a[1].offset - b[1].offset)
    const ple = old.meta.tensors[PLE_NAME]
    check(Array.isArray(ple.shape) && ple.shape.join(',') === replacement.shape.join(','), 'Engram 表与 Basalt 模型的张量形状不匹配')
    const conversions = old.meta.conversions?.tensors?.filter(row => row.name === PLE_NAME) ?? []
    check(conversions.length === 1, 'Basalt 元数据缺少 Engram 记录')
    let ggufSize = 0, previousEnd = 0
    const layout = []
    for (const [name, tensor] of tensors) {
      const { offset, bytes } = tensor
      check(Number.isSafeInteger(offset) && Number.isSafeInteger(bytes) && offset >= previousEnd && bytes > 0 &&
        bytes <= sourceGGUF.size - offset, 'Basalt GGUF 段内有无效张量范围')
      previousEnd = offset + bytes
      const newOffset = align(ggufSize, GGUF_TENSOR_ALIGNMENT)
      const part = name === PLE_NAME ? replacement : { offset: sourceGGUF.offset + offset, size: bytes }
      layout.push({ name, newOffset, ...part })
      ggufSize = newOffset + part.size
      tensor.offset = newOffset
    }
    const fs = await statfs(cacheRoot)
    check(fs.bavail * fs.bsize >= sourceInfo.size - sourceGGUF.size + ggufSize + 8 * BASALT_ALIGNMENT,
      '本地模型缓存空间不足，无法准备所选 Engram')
    const buffer = Buffer.allocUnsafe(READ_CHUNK)
    const oldGGUF = createHash('sha256')
    await copyRange(source, sourceGGUF.offset, sourceGGUF.size, null, 0, oldGGUF, buffer)
    check(oldGGUF.digest().equals(sourceGGUF.digest), 'Basalt GGUF 段 SHA-256 校验失败')
    const stagingPath = `${outputPath}.${randomUUID()}.partial`
    out = await open(stagingPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600)
    temporary = stagingPath
    Object.assign(ple, { type: replacement.type, type_id: replacement.typeId, bytes: replacement.size })
    Object.assign(conversions[0], { src_type: replacement.type, dst_type: replacement.type, rule: 'byte-exact GGUF PLE copy' })
    const sections = []
    let end = DIRECTORY_BYTES
    for (const section of old.sections.values()) {
      if (section.name === 'meta') continue
      const offset = align(end, BASALT_ALIGNMENT)
      const digest = createHash('sha256')
      let size = section.size
      if (section.name === 'gguf') {
        size = ggufSize
        let cursor = 0
        for (const part of layout) {
          digest.update(Buffer.alloc(part.newOffset - cursor))
          await copyRange(part.name === PLE_NAME ? donor : source, part.offset, part.size, out,
            offset + part.newOffset, digest, buffer)
          cursor = part.newOffset + part.size
        }
      } else await copyRange(source, section.offset, section.size, out, offset, digest, buffer)
      const actual = digest.digest()
      check(section.name === 'gguf' || actual.equals(section.digest), `Basalt 段 ${section.name} 的 SHA-256 校验失败`)
      sections.push({ name: section.name, offset, size, digest: actual })
      end = offset + size
    }
    old.meta.ple_replacement = { donor: basename(sidePath), type: replacement.type }
    const info = Buffer.from(JSON.stringify(old.meta))
    const at = align(end, BASALT_ALIGNMENT)
    await writeExact(out, info, at)
    sections.push({ name: 'meta', offset: at, size: info.length, digest: hash(info) })
    end = at + info.length
    check(identity(await source.stat()) === baseIdentity && identity(await donor.stat()) === donorIdentity,
      '权重文件在准备期间发生变化')
    await writeExact(out, makeDirectory(sections, end), 0)
    await out.sync()
    await out.close(); out = undefined
    try { await link(temporary, outputPath) } catch (error) { if (error.code !== 'EEXIST') throw error }
  } finally {
    await source.close()
    if (donor) await donor.close()
    if (out) await out.close()
    if (temporary) await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
}

/** Produce a versioned local Basalt pack for an explicitly selected Qwen4 sidecar. */
export function createBasaltEngramPreparer(dataDir) {
  const pending = new Map()
  return async function prepareBasaltModel({ model }) {
    if (!model.engramPath) return model
    check(typeof model.id === 'string' && /^[a-z0-9][a-z0-9_.-]{0,159}$/i.test(model.id), 'Engram 缓存需要有效的模型标识')
    check(isAbsolute(model.engramPath) && isAbsolute(model.artifactPath || model.sourcePath || ''), '请使用本机绝对路径选择 Engram 与模型包')
    const [basePath, donorPath, realDataDir] = await Promise.all([
      realpath(model.artifactPath || model.sourcePath), realpath(model.engramPath), realpath(dataDir),
    ])
    const root = join(realDataDir, 'engram-packs', model.id)
    const [base, donor] = await Promise.all([stat(basePath), stat(donorPath)])
    check(base.isFile() && donor.isFile(), 'Engram 与 Basalt 路径需要指向文件')
    const baseIdentity = identity(base), donorIdentity = identity(donor)
    const key = createHash('sha256').update(JSON.stringify(['basalt-engram-v2', basePath, baseIdentity, donorPath, donorIdentity])).digest('hex')
    const output = join(root, `${key}.basalt`)
    if (!pending.has(output)) {
      const build = (async () => {
        await mkdir(root, { recursive: true, mode: 0o700 })
        check(await realpath(root) === root, 'Engram 缓存目录指向其他位置')
        const cached = await lstat(output).catch(error => { if (error.code !== 'ENOENT') throw error; return null })
        if (cached) {
          check(cached.isFile() && cached.size > DIRECTORY_BYTES, '已缓存的 Engram 模型文件无效')
        } else await splice(basePath, donorPath, output, root, baseIdentity, donorIdentity)
      })()
      pending.set(output, build)
      build.then(() => pending.delete(output), () => pending.delete(output))
    }
    await pending.get(output)
    return { ...model, artifactPath: output }
  }
}
