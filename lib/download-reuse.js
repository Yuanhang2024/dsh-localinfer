import { createHash, randomUUID } from 'node:crypto'
import { constants, existsSync, lstatSync, realpathSync, renameSync, unlinkSync } from 'node:fs'
import { copyFile, open, statfs } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { ModelDownloadError } from './model-download-source.js'

const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
const changed = () => new ModelDownloadError('可复用文件已变化，请重新预览下载', 'MODEL_DOWNLOAD_REUSE_CHANGED', 409)
const conflict = () => new ModelDownloadError('下载期间本地分片发生变化', 'MODEL_DOWNLOAD_FILE_CONFLICT', 409)
const identity = info => `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`

function key(file) {
  if (!file?.size) return null
  if (file.sha256) return `sha256:${file.sha256}:${file.size}`
  return file.gitBlobId ? `git:${file.gitBlobId}:${file.size}` : null
}

// A receipt can invalidate a previous verification, never replace a digest check on a new copy.
export function fileReceipt(path, size) {
  const info = lstatSync(path, { bigint: true })
  if (!info.isFile() || info.nlink !== 1n || realpathSync(path) !== path) throw conflict()
  if (info.size !== BigInt(size)) throw new ModelDownloadError('本地文件大小与预览清单不符', 'MODEL_DOWNLOAD_SIZE')
  return identity(info)
}

export async function verifyFile(path, file, signal) {
  const before = fileReceipt(path, file.size)
  if (!file.sha256 && !file.gitBlobId) return before
  const hash = createHash(file.sha256 ? 'sha256' : 'sha1')
  if (!file.sha256) hash.update(`blob ${file.size}\0`)
  const handle = await open(path, readFlags)
  try {
    if (identity(await handle.stat({ bigint: true })) !== before || fileReceipt(path, file.size) !== before) throw conflict()
    if (file.size) {
      const stream = handle.createReadStream({ signal, autoClose: false, end: file.size - 1, highWaterMark: 1024 * 1024 })
      for await (const chunk of stream) hash.update(chunk)
    }
    if (fileReceipt(path, file.size) !== before || hash.digest('hex') !== (file.sha256 ?? file.gitBlobId)) {
      throw new ModelDownloadError(`文件校验失败 · ${file.path}`, 'MODEL_DOWNLOAD_CHECKSUM')
    }
    return before
  } finally { await handle.close() }
}

export function stageFile(path, output, file, receipt) {
  if (fileReceipt(path, file.size) !== receipt || realpathSync(dirname(output)) !== dirname(output) ||
      lstatSync(output, { throwIfNoEntry: false })) throw conflict()
  renameSync(path, output)
  const moved = fileReceipt(output, file.size)
  // Rename may change ctime but must not change dev, inode, size or mtime.
  if (moved.slice(0, moved.lastIndexOf(':')) !== receipt.slice(0, receipt.lastIndexOf(':'))) throw conflict()
  file.receipt = moved
}

export function reuseTotals(files, size) {
  let bytesReusable = 0, filesReusable = 0
  for (const file of files) if (file.reuse) {
    bytesReusable += file.size
    filesReusable++
  }
  return { bytesReusable, filesReusable, bytesToDownload: size - bytesReusable }
}

// Only server-side history carries these fields. Never take cache references from the provider.
export function restoreReuse(file, saved) {
  if (saved.receipt !== undefined) {
    if (typeof saved.receipt !== 'string' || saved.receipt.length > 160) throw new Error('Invalid verification receipt')
    file.receipt = saved.receipt
  }
  if (saved.reuse !== undefined) {
    const { id, index, receipt } = saved.reuse ?? {}
    if (!key(file) || typeof id !== 'string' || id.length !== 36 || !Number.isSafeInteger(index) || index < 0 ||
        typeof receipt !== 'string' || !receipt || receipt.length > 160) throw new Error('Invalid reuse reference')
    file.reuse = { id, index, receipt }
  }
}

function snapshot(manager, job, storageRoot) {
  return job?.status === 'completed' && job.storageRoot === storageRoot && job.path === manager.snapshotPath(job)
}

export async function planReuse(manager, plan, signal) {
  const wanted = new Map()
  for (const file of plan.files) {
    const digest = key(file)
    if (!digest) continue
    if (!wanted.has(digest)) wanted.set(digest, [])
    wanted.get(digest).push(file)
  }
  // Limit lookback and yield between batches. Do not hash multi-GB weights on the preview request.
  let inspected = 0
  for (const job of [...manager.jobs.values()].reverse()) {
    if (!wanted.size || inspected >= 32768) break
    if (!snapshot(manager, job, plan.storageRoot)) continue
    for (const [index, file] of job.files.entries()) {
      if (!wanted.size || ++inspected > 32768) break
      if (inspected % 128 === 0) await new Promise(resolve => setImmediate(resolve))
      signal?.throwIfAborted()
      const digest = key(file)
      if (!wanted.has(digest)) continue
      try {
        const receipt = fileReceipt(join(job.path, file.path), file.size)
        if (file.receipt !== undefined && file.receipt !== receipt) continue
        for (const target of wanted.get(digest)) target.reuse = { id: job.id, index, receipt }
        wanted.delete(digest)
      } catch { /* Deleted, linked or incomplete local file: do not promise its bytes. */ }
    }
  }
  Object.assign(plan, reuseTotals(plan.files, plan.bytesTotal))
}

export async function checkSpace(directory, bytes) {
  const disk = await statfs(directory, { bigint: true }).catch(error => {
    if (['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) return null
    throw error
  })
  if (disk && disk.bavail * disk.bsize < BigInt(bytes)) {
    throw new ModelDownloadError('模型下载目录的可用空间不足', 'MODEL_DOWNLOAD_DISK_SPACE', 409)
  }
}

async function copyIndependent(source, temporary, anchored, size, reserved, signal) {
  // Clone via the already-open descriptor, never by reopening an untrusted source pathname.
  // Use FORCE: a silent fallback in copyFile would make a multi-GB copy uninterruptible.
  if (anchored !== temporary && constants.COPYFILE_FICLONE_FORCE && ((await source.stat()).mode & 0o7777) === 0o600) {
    try {
      await copyFile(`/proc/self/fd/${source.fd}`, anchored, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE)
      return
    } catch (error) {
      if (!['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'ENOTTY', 'EXDEV', 'EINVAL', 'ENOENT'].includes(error.code)) throw error
    }
  }
  await checkSpace(dirname(anchored), size + reserved)
  signal.throwIfAborted()
  const target = await open(anchored, 'wx', 0o600)
  try {
    if (realpathSync(anchored) !== temporary) throw conflict()
    const read = source.createReadStream({ autoClose: false, end: size - 1, highWaterMark: 1024 * 1024 })
    await pipeline(read, target.createWriteStream(), { signal })
  } finally { await target.close() }
}

export async function reuseFile(manager, job, file, transfers, output, reserved, signal) {
  const { id, index, receipt } = file.reuse
  const previous = manager.jobs.get(id)
  if (!snapshot(manager, previous, job.storageRoot) || key(previous.files[index]) !== key(file)) throw changed()
  const path = join(previous.path, previous.files[index].path)
  const temporary = join(transfers, `.reuse-${randomUUID()}`)
  let source, directory, anchored = temporary, staged = false
  try {
    if (fileReceipt(path, file.size) !== receipt || realpathSync(transfers) !== transfers) throw changed()
    source = await open(path, readFlags)
    if (identity(await source.stat({ bigint: true })) !== receipt || fileReceipt(path, file.size) !== receipt) throw changed()
    if (process.platform === 'linux' && existsSync('/proc/self/fd')) {
      directory = await open(transfers, readFlags | constants.O_DIRECTORY)
      const parent = `/proc/self/fd/${directory.fd}`
      if (realpathSync(parent) !== transfers) throw changed()
      anchored = join(parent, basename(temporary))
    }
    await copyIndependent(source, temporary, anchored, file.size, reserved, signal)
    const verified = await verifyFile(temporary, file, signal)
    signal.throwIfAborted()
    if (fileReceipt(path, file.size) !== receipt) throw changed()
    stageFile(temporary, output, file, verified)
    staged = true
  } catch (error) {
    if (['MODEL_DOWNLOAD_DISK_SPACE', 'ENOSPC', 'EDQUOT', 'EACCES', 'EPERM', 'EROFS'].includes(error.code)) throw error
    // Legacy jobs have no recorded inode receipt. A corrupt legacy candidate must not be
    // selected again on a fresh preview; only a new explicit start may download its bytes.
    if (error.code === 'MODEL_DOWNLOAD_CHECKSUM') previous.files[index].receipt ??= 'invalid'
    throw changed()
  } finally {
    if (!staged) {
      try {
        const info = lstatSync(anchored)
        if (info.isFile() && info.nlink === 1 && realpathSync(anchored) === temporary) unlinkSync(anchored)
      } catch { /* Never follow replaced paths for cleanup. */ }
    }
    await Promise.all([source?.close(), directory?.close()])
  }
}
