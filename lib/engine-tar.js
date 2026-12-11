import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath, rm, symlink } from 'node:fs/promises'
import { join, posix } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'

const MiB = 1024 * 1024
const MAX_MEMBER_BYTES = 2 * 1024 * MiB
const MAX_PAYLOAD_BYTES = 4 * 1024 * MiB
const MAX_ARCHIVE_BYTES = MAX_PAYLOAD_BYTES + 64 * MiB
const MAX_ENTRIES = 30_000
const MAX_TRAILER_BYTES = MiB
const BLOCK_BYTES = 512
const READ_CHUNK = 64 * 1024
const EMPTY_BLOCK = Buffer.alloc(BLOCK_BYTES)

function invalid(message, code = 'ENGINE_TAR_INVALID') {
  return Object.assign(new Error(message), { code, status: 422 })
}

function validPart(part) {
  return /^[A-Za-z0-9_.][A-Za-z0-9_.+() -]*$/.test(part) && !/[. ]$/.test(part) &&
    !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(part.split('.', 1)[0].trimEnd())
}

async function* archiveChunks(handle, bytes, signal) {
  let offset = 0
  while (offset < bytes) {
    signal?.throwIfAborted()
    const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK, bytes - offset))
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset)
    if (!bytesRead) throw invalid('TAR archive ended before its recorded size.')
    offset += bytesRead
    yield buffer.subarray(0, bytesRead)
  }
}

class TarReader {
  constructor(source, signal) {
    this.source = source[Symbol.asyncIterator]()
    this.signal = signal
    this.buffer = Buffer.alloc(0)
  }

  async consume(bytes, visit) {
    while (bytes > 0) {
      this.signal?.throwIfAborted()
      if (!this.buffer.length) {
        const next = await this.source.next()
        if (next.done) throw invalid('TAR archive ended before the declared data.')
        this.buffer = next.value
      }
      const size = Math.min(bytes, this.buffer.length)
      if (visit) await visit(this.buffer.subarray(0, size))
      this.buffer = this.buffer.subarray(size)
      bytes -= size
    }
  }

  async block() {
    const buffer = Buffer.allocUnsafe(BLOCK_BYTES)
    let offset = 0
    await this.consume(BLOCK_BYTES, chunk => { offset += chunk.copy(buffer, offset) })
    return buffer
  }

  async finish() {
    if (!(await this.block()).equals(EMPTY_BLOCK)) throw invalid('TAR archive is missing its second end marker.')
    let bytes = this.buffer.length
    if (this.buffer.some(byte => byte !== 0)) throw invalid('TAR archive contains data after its end markers.')
    this.buffer = Buffer.alloc(0)
    for (;;) {
      this.signal?.throwIfAborted()
      const next = await this.source.next()
      if (next.done) break
      bytes += next.value.length
      if (bytes > MAX_TRAILER_BYTES || next.value.some(byte => byte !== 0)) throw invalid('TAR archive trailer contains invalid padding.')
    }
    if (bytes % BLOCK_BYTES !== 0) throw invalid('TAR archive trailer is not block-aligned.')
  }
}

function textField(block, start, end) {
  return block.toString('latin1', start, end).split('\0', 1)[0]
}

function octalField(block, start, end) {
  const text = block.toString('latin1', start, end)
  if (!/^ *[0-7]+[ \0]*$/.test(text)) throw invalid('TAR archive contains an invalid octal field.')
  return Number.parseInt(text, 8)
}

function parseHeader(block, root) {
  const magic = block.toString('latin1', 257, 265)
  const ustar = magic === 'ustar\0' + '00'
  if (!ustar && magic !== 'ustar  \0') throw invalid('TAR archive requires a standard ustar or GNU header.')

  let checksum = 0
  for (let i = 0; i < BLOCK_BYTES; i++) checksum += i >= 148 && i < 156 ? 32 : block[i]
  if (checksum !== octalField(block, 148, 156)) throw invalid('TAR header checksum does not match.')

  const kind = { 0: 'file', 2: 'link', 5: 'directory' }[textField(block, 156, 157) || '0']
  if (!kind) throw invalid('TAR archive contains an unsupported member type.')
  const prefix = ustar ? textField(block, 345, 500) : ''
  const name = textField(block, 0, 100)
  let path = prefix ? `${prefix}/${name}` : name
  if (kind === 'directory' && path.endsWith('/')) path = path.slice(0, -1)
  const parts = path.split('/')
  if (parts[0] !== root || parts.some(part => !validPart(part)) || (parts.length === 1 && kind !== 'directory')) {
    throw invalid('TAR member path must stay inside the selected package directory.')
  }

  const bytes = octalField(block, 124, 136)
  const link = textField(block, 157, 257)
  if (bytes > MAX_MEMBER_BYTES || (kind !== 'file' && bytes !== 0) || (kind !== 'link' && link)) {
    throw invalid('TAR member size or link metadata is invalid.')
  }
  return { path, kind, bytes, link, executable: Boolean(octalField(block, 100, 108) & 0o111) }
}

async function walkArchive(handle, size, root, signal, visit) {
  let count = 0
  let payload = 0
  const compressed = Readable.from(archiveChunks(handle, size, signal), { objectMode: false })
  try {
    await pipeline(compressed, createGunzip(), async source => {
      const reader = new TarReader(source, signal)
      for (;;) {
        const block = await reader.block()
        if (block.equals(EMPTY_BLOCK)) break
        const entry = parseHeader(block, root)
        count++
        payload += entry.bytes
        if (count > MAX_ENTRIES || payload > MAX_PAYLOAD_BYTES) throw invalid('TAR archive exceeds the extraction limits.')
        await visit(entry, write => reader.consume(entry.bytes, write))
        const padding = (BLOCK_BYTES - entry.bytes % BLOCK_BYTES) % BLOCK_BYTES
        await reader.consume(padding)
      }
      if (!count) throw invalid('TAR archive is empty.')
      await reader.finish()
    }, { signal })
  } catch (error) {
    signal?.throwIfAborted()
    if (error.code?.startsWith('Z_')) throw invalid('TAR archive has an invalid gzip stream.')
    throw error
  }
}

function linkTarget(path, link) {
  const parts = posix.dirname(path).split('/')
  for (const part of link.split('/')) {
    if (part === '.') continue
    if (part === '..' && parts.length > 1) parts.pop()
    else if (validPart(part)) parts.push(part)
    else throw invalid('TAR symlink must point to an internal package member.')
  }
  if (parts.length < 2) throw invalid('TAR symlink must point to an internal package member.')
  return parts.join('/')
}

function validateChildren(entries) {
  const paths = new Map()
  const foldedNames = new Set()
  const add = entry => {
    const folded = entry.path.toLowerCase()
    if (paths.size >= MAX_ENTRIES || foldedNames.has(folded)) throw invalid('TAR archive has duplicate or excessive paths.')
    paths.set(entry.path, entry)
    foldedNames.add(folded)
  }
  for (const entry of entries) add(entry)
  for (const entry of entries) {
    let parent = posix.dirname(entry.path)
    while (parent !== '.') {
      const existing = paths.get(parent)
      if (!existing) add({ path: parent, kind: 'directory' })
      else if (existing.kind !== 'directory') throw invalid('A TAR member has a non-directory parent.')
      parent = posix.dirname(parent)
    }
    if (entry.kind === 'link') entry.target = linkTarget(entry.path, entry.link)
  }

  for (const entry of entries) {
    if (entry.kind !== 'link' || entry.resolvedKind) continue
    const seen = new Set()
    let current = entry
    while (current?.kind === 'link' && !current.resolvedKind) {
      if (seen.has(current)) throw invalid('TAR archive contains a symlink cycle.')
      seen.add(current)
      current = paths.get(current.target)
    }
    if (!current) throw invalid('TAR symlink target is missing.')
    for (const link of seen) link.resolvedKind = current.resolvedKind ?? current.kind
  }
  return [...paths.values()].filter(entry => entry.kind === 'directory').map(entry => entry.path).sort()
}

async function writeChunk(handle, bytes) {
  let offset = 0
  while (offset < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset)
    if (!bytesWritten) throw invalid('Failed to write TAR member data.')
    offset += bytesWritten
  }
}

async function removeCreatedRoot(target, identity) {
  const current = await lstat(target)
  if (current.isDirectory() && current.dev === identity.dev && current.ino === identity.ino && await realpath(target) === target) {
    await rm(target, { recursive: true })
  }
}

/** Extract the verified ustar/GNU package layout used by upstream engine archives. */
export async function extractEngineTar(archivePath, packageRoot, { root, signal } = {}) {
  signal?.throwIfAborted()
  if (typeof root !== 'string' || root.length > 255 || !validPart(root)) {
    throw invalid('TAR extraction requires one safe package directory.', 'ENGINE_TAR_DESTINATION')
  }
  if (!(await lstat(packageRoot)).isDirectory()) throw invalid('TAR package root must be an existing directory.', 'ENGINE_TAR_DESTINATION')
  const destination = await realpath(packageRoot)
  const target = join(destination, root)
  const archive = await open(archivePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0))
  let identity
  try {
    const info = await archive.stat()
    if (!info.isFile() || info.size < 18 || info.size > MAX_ARCHIVE_BYTES) throw invalid('TAR archive is incomplete or exceeds the input limit.')
    const entries = []
    await walkArchive(archive, info.size, root, signal, async (entry, body) => {
      entries.push(entry)
      await body()
    })
    const directories = validateChildren(entries)
    signal?.throwIfAborted()
    try {
      await mkdir(target, { mode: 0o700 })
    } catch (error) {
      if (error.code === 'EEXIST') throw invalid('TAR destination already exists.', 'ENGINE_TAR_DESTINATION')
      throw error
    }
    identity = await lstat(target)
    for (const path of directories) {
      signal?.throwIfAborted()
      if (path !== root) await mkdir(join(destination, path), { mode: 0o755 })
    }

    let index = 0
    await walkArchive(archive, info.size, root, signal, async (entry, body) => {
      const expected = entries[index++]
      if (!expected || Object.keys(entry).some(key => entry[key] !== expected[key])) throw invalid('TAR headers changed during extraction.')
      if (expected.kind !== 'file') return body()
      const mode = expected.executable ? 0o755 : 0o644
      const file = await open(join(destination, expected.path), 'wx', mode)
      try {
        await body(chunk => writeChunk(file, chunk))
        await file.chmod(mode)
      } finally {
        await file.close()
      }
    })
    const after = await archive.stat()
    if (index !== entries.length || after.size !== info.size || after.ctimeMs !== info.ctimeMs || after.mtimeMs !== info.mtimeMs) {
      throw invalid('TAR archive changed during extraction.')
    }
    for (const entry of entries) {
      signal?.throwIfAborted()
      if (entry.kind === 'link') {
        const relativeTarget = posix.relative(posix.dirname(entry.path), entry.target) || '.'
        await symlink(relativeTarget, join(destination, entry.path), entry.resolvedKind === 'directory' ? 'dir' : 'file')
      }
    }
    signal?.throwIfAborted()
    return target
  } catch (error) {
    if (identity) await removeCreatedRoot(target, identity).catch(() => {})
    throw error
  } finally {
    await archive.close()
  }
}
