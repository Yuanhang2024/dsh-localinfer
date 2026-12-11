import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath, rmdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import zlib from 'node:zlib'

const MiB = 1024 * 1024
const MAX_ARCHIVE_BYTES = 256 * MiB
const MAX_MEMBER_BYTES = 256 * MiB
const MAX_EXPANDED_BYTES = 512 * MiB
const MAX_DIRECTORY_BYTES = MiB
const MAX_ENTRIES = 512
const READ_CHUNK = 64 * 1024
const LOCAL = 0x04034b50
const CENTRAL = 0x02014b50
const END = 0x06054b50
const LOCAL_BYTES = 30
const CENTRAL_BYTES = 46
const END_BYTES = 22
const STORED = 0
const DEFLATE = 8
const CRC32_POLYNOMIAL = 0xedb88320
let crcTable

function updateCrc32(chunk, previous) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(chunk, previous)
  // Some embedded Node runtimes provide Deflate without the crc32 helper.
  crcTable ??= Uint32Array.from({ length: 256 }, (_, entry) => {
    let value = entry
    for (let bit = 0; bit < 8; bit++) {
      value = (value >>> 1) ^ ((value & 1) ? CRC32_POLYNOMIAL : 0)
    }
    return value
  })
  let value = previous ^ 0xffffffff
  for (const byte of chunk) value = (value >>> 8) ^ crcTable[(value ^ byte) & 0xff]
  return (value ^ 0xffffffff) >>> 0
}

function invalid(message, code = 'ENGINE_ZIP_INVALID') {
  return Object.assign(new Error(message), { code, status: 422 })
}

function validName(name) {
  if (typeof name !== 'string' || name.length > 255 || !/^[A-Za-z0-9_.][A-Za-z0-9_.+() -]*$/.test(name) || /[. ]$/.test(name)) return false
  const stem = name.split('.', 1)[0].trimEnd()
  return !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(stem)
}

async function readExactly(file, offset, length, signal) {
  const buffer = Buffer.alloc(length)
  let read = 0
  while (read < length) {
    signal?.throwIfAborted()
    const { bytesRead } = await file.read(buffer, read, length - read, offset + read)
    if (!bytesRead) throw invalid('ZIP archive ended before the declared bytes.')
    read += bytesRead
  }
  return buffer
}

async function directoryLocation(file, size, signal) {
  const length = Math.min(size, END_BYTES + 0xffff)
  const tail = await readExactly(file, size - length, length, signal)
  for (let at = tail.length - END_BYTES; at >= 0; at--) {
    if (tail.readUInt32LE(at) !== END || at + END_BYTES + tail.readUInt16LE(at + 20) !== tail.length) continue
    const count = tail.readUInt16LE(at + 10)
    const directoryBytes = tail.readUInt32LE(at + 12)
    const offset = tail.readUInt32LE(at + 16)
    if (tail.readUInt32LE(at + 4) !== 0 || tail.readUInt16LE(at + 8) !== count || count < 1 || count > MAX_ENTRIES ||
        directoryBytes > MAX_DIRECTORY_BYTES || directoryBytes < count * CENTRAL_BYTES ||
        offset + directoryBytes !== size - length + at) {
      throw invalid('ZIP32 central directory has unsupported counts or inconsistent bounds.')
    }
    return { offset, directoryBytes, count }
  }
  throw invalid('ZIP32 end of central directory is missing.')
}

function checkExtras(extra) {
  if (extra.length === 0) return
  // The official 7-Zip bundles carry this timestamp-only NTFS field.
  if (extra.length !== 36 || extra.readUInt16LE(0) !== 0x000a || extra.readUInt16LE(2) !== 32 ||
      extra.readUInt16LE(8) !== 1 || extra.readUInt16LE(10) !== 24) {
    throw invalid('ZIP metadata is outside the supported runtime package format.')
  }
}

async function readDirectory(file, size, signal) {
  const { offset, directoryBytes, count } = await directoryLocation(file, size, signal)
  const directory = await readExactly(file, offset, directoryBytes, signal)
  const entries = []
  const names = new Set()
  let expandedBytes = 0
  let at = 0
  for (let index = 0; index < count; index++) {
    signal?.throwIfAborted()
    if (at + CENTRAL_BYTES > directory.length || directory.readUInt32LE(at) !== CENTRAL) throw invalid('ZIP central directory entry is malformed.')
    const version = directory.readUInt16LE(at + 6)
    const flags = directory.readUInt16LE(at + 8)
    const method = directory.readUInt16LE(at + 10)
    const crc = directory.readUInt32LE(at + 16)
    const compressedBytes = directory.readUInt32LE(at + 20)
    const bytes = directory.readUInt32LE(at + 24)
    const nameBytes = directory.readUInt16LE(at + 28)
    const extraBytes = directory.readUInt16LE(at + 30)
    const commentBytes = directory.readUInt16LE(at + 32)
    const attributes = directory.readUInt32LE(at + 38)
    const localOffset = directory.readUInt32LE(at + 42)
    const nameStart = at + CENTRAL_BYTES
    const extraStart = nameStart + nameBytes
    const end = extraStart + extraBytes + commentBytes
    if (end > directory.length || directory.readUInt16LE(at + 34) !== 0) throw invalid('ZIP entry exceeds its directory or uses another disk.')
    const name = directory.toString('latin1', nameStart, extraStart)
    const folded = name.toLowerCase()
    const unixType = (attributes >>> 16) & 0xf000
    const dosAttributes = attributes & 0xffff
    if (!validName(name) || names.has(folded) || (unixType !== 0 && unixType !== 0x8000) || (dosAttributes & ~0x00a7)) {
      throw invalid('ZIP entries must be distinct, flat, Windows-safe regular files.')
    }
    if (version < 10 || version > 20 || ![STORED, DEFLATE].includes(method) || (flags & ~(method === DEFLATE ? 0x0806 : 0x0800))) {
      throw invalid('ZIP entry uses an unsupported version, compression method, or flag.')
    }
    expandedBytes += bytes
    if (localOffset >= offset || compressedBytes > offset || bytes > MAX_MEMBER_BYTES || expandedBytes > MAX_EXPANDED_BYTES ||
        (method === STORED && compressedBytes !== bytes)) {
      throw invalid('ZIP entry sizes exceed the extraction limit or disagree.')
    }
    checkExtras(directory.subarray(extraStart, extraStart + extraBytes))
    names.add(folded)
    entries.push({ name, version, flags, method, crc, compressedBytes, bytes, localOffset })
    at = end
  }
  if (at !== directory.length) throw invalid('ZIP central directory contains undeclared bytes.')
  return { entries, endOfData: offset }
}

async function checkLocalEntries(file, entries, endOfData, signal) {
  entries.sort((a, b) => a.localOffset - b.localOffset)
  let nextOffset = 0
  for (const entry of entries) {
    if (entry.localOffset !== nextOffset || nextOffset + LOCAL_BYTES > endOfData) throw invalid('ZIP local entries have inconsistent offsets.')
    const local = await readExactly(file, nextOffset, LOCAL_BYTES, signal)
    const nameBytes = local.readUInt16LE(26)
    const extraBytes = local.readUInt16LE(28)
    const dataOffset = nextOffset + LOCAL_BYTES + nameBytes + extraBytes
    const end = dataOffset + entry.compressedBytes
    if (local.readUInt32LE(0) !== LOCAL || local.readUInt16LE(4) !== entry.version || local.readUInt16LE(6) !== entry.flags ||
        local.readUInt16LE(8) !== entry.method || local.readUInt32LE(14) !== entry.crc ||
        local.readUInt32LE(18) !== entry.compressedBytes || local.readUInt32LE(22) !== entry.bytes ||
        nameBytes !== entry.name.length || ![0, 36].includes(extraBytes) || end > endOfData) {
      throw invalid('ZIP local header disagrees with its central entry.')
    }
    const fields = await readExactly(file, nextOffset + LOCAL_BYTES, nameBytes + extraBytes, signal)
    if (fields.toString('latin1', 0, nameBytes) !== entry.name) throw invalid('ZIP local filename disagrees with its central entry.')
    checkExtras(fields.subarray(nameBytes))
    entry.dataOffset = dataOffset
    nextOffset = end
  }
  if (nextOffset !== endOfData) throw invalid('ZIP local entry area contains undeclared bytes.')
}

async function* readMember(file, entry, signal) {
  for (let position = 0; position < entry.compressedBytes; position += READ_CHUNK) {
    yield await readExactly(file, entry.dataOffset + position, Math.min(READ_CHUNK, entry.compressedBytes - position), signal)
  }
}

async function extractMember(file, entry, output, signal) {
  let bytes = 0
  let checksum = 0
  const verifier = new Transform({
    transform(chunk, encoding, callback) {
      bytes += chunk.length
      if (bytes > entry.bytes) return callback(invalid('ZIP member exceeded its declared expanded size.'))
      checksum = updateCrc32(chunk, checksum)
      callback(null, chunk)
    },
  })
  const inflater = entry.method === DEFLATE ? zlib.createInflateRaw() : null
  const stages = [Readable.from(readMember(file, entry, signal), { objectMode: false }), ...(inflater ? [inflater] : []), verifier, output.createWriteStream()]
  try {
    await pipeline(...stages, { signal })
  } catch (error) {
    signal?.throwIfAborted()
    if (error.code?.startsWith('Z_')) throw invalid('ZIP member has an invalid Deflate stream.')
    throw error
  }
  if (bytes !== entry.bytes || checksum !== entry.crc || (inflater && inflater.bytesWritten !== entry.compressedBytes)) {
    throw invalid('ZIP member failed its length or CRC check.')
  }
}

async function cleanOutput(target, identity, names) {
  const current = await lstat(target)
  if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino || await realpath(target) !== target) return
  for (const name of names) await unlink(join(target, name))
  await rmdir(target)
}

/** Extract the flat, checksum-pinned ZIP32 layout used by upstream Windows engine bundles. */
export async function extractEngineZip(archivePath, packageRoot, { root, signal } = {}) {
  signal?.throwIfAborted()
  if (!validName(root)) throw invalid('ZIP extraction requires one Windows-safe package directory.', 'ENGINE_ZIP_DESTINATION')
  if (!(await lstat(packageRoot)).isDirectory()) throw invalid('ZIP package root must be an existing directory.', 'ENGINE_ZIP_DESTINATION')
  const target = join(await realpath(packageRoot), root)
  const file = await open(archivePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0))
  const created = []
  let identity
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size < END_BYTES || info.size > MAX_ARCHIVE_BYTES) throw invalid('ZIP archive is missing or exceeds the input limit.')
    const { entries, endOfData } = await readDirectory(file, info.size, signal)
    await checkLocalEntries(file, entries, endOfData, signal)
    signal?.throwIfAborted()
    try {
      await mkdir(target, { mode: 0o700 })
    } catch (error) {
      if (error.code === 'EEXIST') throw invalid('ZIP destination already exists.', 'ENGINE_ZIP_DESTINATION')
      throw error
    }
    identity = await lstat(target)
    for (const entry of entries) {
      signal?.throwIfAborted()
      const output = await open(join(target, entry.name), 'wx', 0o644)
      created.push(entry.name)
      try {
        await extractMember(file, entry, output, signal)
      } finally {
        await output.close()
      }
    }
    signal?.throwIfAborted()
    return target
  } catch (error) {
    if (identity) await cleanOutput(target, identity, created).catch(() => {})
    throw error
  } finally {
    await file.close()
  }
}
