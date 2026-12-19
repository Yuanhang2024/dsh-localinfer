import { createHash, randomUUID } from 'node:crypto'
import { constants, createReadStream, existsSync, lstatSync, mkdirSync, realpathSync, renameSync } from 'node:fs'
import { lstat, open, statfs } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { readJobHistory, writeJobHistory } from './job-history.js'
import { scanLibrary } from './library.js'
import { ManagedStorageError } from './managed-storage.js'
import {
  ModelDownloadError, openModelDownload, parseModelDownloadUrl, resolveModelDownload, validateDownloadNetwork,
} from './model-download-source.js'

const activeStates = new Set(['queued', 'downloading', 'verifying'])
const jobStates = new Set([...activeStates, 'paused', 'error', 'completed'])
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const sha256 = /^[0-9a-f]{64}$/i
const commit = /^[0-9a-f]{40}$/i
const planLifetime = 20 * 60_000
const maxFiles = 4096
const now = () => new Date().toISOString()
const noFollow = constants.O_NOFOLLOW ?? 0

function fail(message, code, status = 400) {
  throw new ModelDownloadError(message, code, status)
}

function folder(path) {
  if (!existsSync(path)) {
    folder(dirname(path))
    try { mkdirSync(path, { mode: 0o700 }) } catch (error) { if (error.code !== 'EEXIST') throw error }
  }
  if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) {
    fail('下载目录需要是本机实际目录', 'MODEL_DOWNLOAD_DIRECTORY', 409)
  }
  return path
}

function optionalStat(path) {
  return lstat(path).catch(error => {
    if (error.code === 'ENOENT') return null
    throw error
  })
}

async function regularFile(path) {
  const info = await optionalStat(path)
  if (info && (!info.isFile() || info.nlink !== 1)) {
    fail('下载路径已被其他文件占用', 'MODEL_DOWNLOAD_FILE_CONFLICT', 409)
  }
  return info
}

function manifestFiles(files) {
  if (!Array.isArray(files) || files.length === 0 || files.length > maxFiles) {
    fail('仓库文件清单为空或超过可处理数量', 'MODEL_DOWNLOAD_MANIFEST')
  }
  let size = 0
  const names = new Map()
  const fileList = files.map(file => {
    if (typeof file?.path !== 'string' || file.path.length > 1024 || !Number.isSafeInteger(file.size) || file.size < 0) {
      fail('仓库文件清单包含无效路径或大小', 'MODEL_DOWNLOAD_MANIFEST')
    }
    const parts = file.path.split('/')
    for (const part of parts) {
      if (!part || part === '.' || part === '..' || /^\.git$/i.test(part) || Buffer.byteLength(part) > 255 || /[<>:"\\|?*\x00-\x1f\x7f]|[ .]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)) {
        fail('仓库包含无法安全保存到本机的文件名', 'MODEL_DOWNLOAD_PATH')
      }
    }
    for (const [index, part] of parts.entries()) {
      const path = parts.slice(0, index).concat(part).join('/')
      const key = path.normalize('NFC').toLowerCase()
      const type = index + 1 === parts.length ? 'file' : 'directory'
      const previous = names.get(key)
      if (previous && (previous.type !== type || previous.path !== path || type === 'file')) {
        fail('仓库文件名在本机文件系统上存在冲突', 'MODEL_DOWNLOAD_PATH')
      }
      names.set(key, { path, type })
    }
    let url
    try { url = new URL(file.url) } catch { fail('仓库文件缺少下载链接', 'MODEL_DOWNLOAD_MANIFEST') }
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.href.length > 4096) {
      fail('仓库文件下载链接无效', 'MODEL_DOWNLOAD_MANIFEST')
    }
    if (file.sha256 && !sha256.test(file.sha256) || file.gitBlobId && !commit.test(file.gitBlobId)) {
      fail('仓库公布的文件校验值无效', 'MODEL_DOWNLOAD_MANIFEST')
    }
    size += file.size
    return {
      path: file.path, size: file.size, url: url.href,
      ...(file.sha256 ? { sha256: file.sha256.toLowerCase() } : {}),
      ...(file.gitBlobId ? { gitBlobId: file.gitBlobId.toLowerCase() } : {}),
    }
  })
  if (!Number.isSafeInteger(size)) fail('仓库总大小超过可处理范围', 'MODEL_DOWNLOAD_MANIFEST')
  return { fileList, size }
}

function publicPlan(plan) {
  const { files, expiresAt, fingerprint, ...value } = plan
  return {
    ...value, files: files.map(({ path, size }) => ({ path, size })),
    ...(plan.storageRoot ? { destination: join(plan.storageRoot, 'snapshots') } : {}),
  }
}

function publicJob(job) {
  const { files, fingerprint, ...value } = job
  return structuredClone(value)
}

function safeError(error) {
  if (error instanceof ModelDownloadError || error instanceof ManagedStorageError) return { code: error.code, message: error.message }
  if (error?.code === 'ENOSPC' || error?.code === 'EDQUOT') {
    return { code: 'MODEL_DOWNLOAD_DISK_SPACE', message: '模型下载目录的可用空间不足' }
  }
  if (['EACCES', 'EPERM', 'EROFS'].includes(error?.code)) {
    return { code: 'MODEL_DOWNLOAD_WRITE_FAILED', message: '无法写入模型下载目录，请检查目录权限' }
  }
  return { code: 'MODEL_DOWNLOAD_INTERRUPTED', message: '下载连接或文件写入中断，可以继续下载' }
}

function responseRange(response, offset, size) {
  const closeWith = (message, code) => {
    response.destroy()
    fail(message, code, 502)
  }
  if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') {
    closeWith('来源返回了无法按字节校验的编码', 'MODEL_DOWNLOAD_RANGE')
  }
  let start = 0, length = size
  const contentRange = response.headers['content-range']
  // ModelScope serves some Git blobs as HTTP 200 with an explicit byte range.
  if (response.statusCode === 206 || response.statusCode === 200 && contentRange !== undefined) {
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange ?? '')
    const [first, last, total] = match ? match.slice(1).map(Number) : []
    if (!match || first !== offset || total !== size || last < first || last >= size) {
      closeWith('来源返回的续传范围与预览清单不符', 'MODEL_DOWNLOAD_RANGE')
    }
    start = first
    length = last - first + 1
  } else if (response.statusCode !== 200) {
    closeWith(`模型文件请求失败（HTTP ${response.statusCode}）`, 'MODEL_DOWNLOAD_HTTP')
  }
  const declared = response.headers['content-length']
  if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) !== length)) {
    closeWith('来源返回的文件大小与预览清单不符', 'MODEL_DOWNLOAD_SIZE')
  }
  return { start, length }
}

async function verifyFile(path, file, signal) {
  const before = await regularFile(path)
  if (!before || before.size !== file.size) fail('本地文件大小与预览清单不符', 'MODEL_DOWNLOAD_SIZE')
  if (!file.sha256 && !file.gitBlobId) return
  const hash = createHash(file.sha256 ? 'sha256' : 'sha1')
  if (!file.sha256) hash.update(`blob ${file.size}\0`)
  const stream = createReadStream(path, { signal, flags: constants.O_RDONLY | noFollow })
  for await (const chunk of stream) hash.update(chunk)
  const after = await regularFile(path)
  if (!after || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs ||
      hash.digest('hex') !== (file.sha256 ?? file.gitBlobId)) {
    fail(`文件校验失败 · ${file.path}`, 'MODEL_DOWNLOAD_CHECKSUM')
  }
}

export class ModelDownloadManager {
  constructor({ root, storage, stateDir, resolveSource = resolveModelDownload, openSource = openModelDownload, scan = scanLibrary }) {
    if (!isAbsolute(root)) fail('下载目录需要是绝对路径', 'MODEL_DOWNLOAD_DIRECTORY')
    this.storage = storage
    this.root = storage ? resolve(root) : folder(root)
    const legacyHistory = join(this.root, 'jobs.json')
    this.history = stateDir ? join(stateDir, 'model-downloads.json') : legacyHistory
    this.resolveSource = resolveSource
    this.openSource = openSource
    this.scan = scan
    this.plans = new Map()
    this.jobs = new Map()
    this.active = null
    const history = readJobHistory(existsSync(this.history) ? this.history : legacyHistory)
    this.warning = history.warning
    this.persistenceBlocked = history.blocked === true
    try {
      for (const row of history.jobs) {
        if (!uuid.test(row?.id) || this.jobs.has(row.id) || !jobStates.has(row.status) || !commit.test(row.revision) ||
            !sha256.test(row.fingerprint) || !['ipv4', 'ipv6', 'dual'].includes(row.network)) throw new Error('Invalid download history')
        if (row.storageRoot !== undefined && (typeof row.storageRoot !== 'string' || !isAbsolute(row.storageRoot) ||
            resolve(row.storageRoot) !== row.storageRoot || basename(row.storageRoot) !== 'weights')) throw new Error('Invalid stored download directory')
        const source = parseModelDownloadUrl(row.sourceUrl)
        if (source.repo !== row.repo || source.provider !== row.provider) throw new Error('Invalid download source')
        const { fileList, size } = manifestFiles(row.files)
        const job = { ...row, files: fileList, bytesTotal: size, filesTotal: fileList.length }
        if (activeStates.has(job.status)) job.status = 'paused'
        this.jobs.set(row.id, job)
      }
    } catch {
      this.persistenceBlocked = true
      this.warning = '模型下载任务记录中的条目无效，请检查任务记录后重试'
    }
  }

  list() {
    const root = this.storage ? (this.storage.path ? join(this.storage.path, 'weights', 'snapshots') : null) : join(this.root, 'snapshots')
    return {
      root, jobs: [...this.jobs.values()].reverse().map(publicJob),
      ...(this.warning ? { warning: this.warning } : {}),
    }
  }

  async preview({ url, network, signal }) {
    if (this.closed) fail('模型下载服务正在关闭', 'MODEL_DOWNLOAD_CLOSING', 503)
    const source = parseModelDownloadUrl(url)
    network = validateDownloadNetwork(network)
    const storageRoot = this.storage?.plan('weights').root
    const resolved = await this.resolveSource(source, { network, signal })
    signal?.throwIfAborted()
    if (this.closed) fail('模型下载服务正在关闭', 'MODEL_DOWNLOAD_CLOSING', 503)
    if (!commit.test(resolved?.revision)) fail('来源没有返回可固定的仓库修订', 'MODEL_DOWNLOAD_REVISION', 502)
    const { fileList, size } = manifestFiles(resolved.files)
    const fingerprint = createHash('sha256').update(JSON.stringify([
      source.provider, source.repo, resolved.revision, network,
      fileList.map(file => [file.path, file.size, file.sha256, file.gitBlobId]).sort((a, b) => a[0].localeCompare(b[0])),
    ])).digest('hex')
    const plan = {
      id: randomUUID(), provider: source.provider, repo: source.repo, sourceUrl: source.sourceUrl,
      network, revision: resolved.revision, files: fileList, bytesTotal: size, filesTotal: fileList.length,
      fingerprint, expiresAt: Date.now() + planLifetime, ...(storageRoot ? { storageRoot } : {}),
    }
    for (const [id, entry] of this.plans) if (entry.expiresAt <= Date.now()) this.plans.delete(id)
    if (this.plans.size >= 16) this.plans.delete(this.plans.keys().next().value)
    this.plans.set(plan.id, plan)
    return publicPlan(plan)
  }

  start(planId) {
    this.checkWritable()
    const plan = this.plans.get(planId)
    if (!plan || plan.expiresAt <= Date.now()) fail('下载预览已失效，请重新预览链接', 'MODEL_DOWNLOAD_PLAN_EXPIRED', 409)
    const existing = [...this.jobs.values()].reverse().find(job => job.fingerprint === plan.fingerprint &&
      job.storageRoot === plan.storageRoot && (job.status !== 'completed' || this.hasSnapshot(job)))
    if (existing) {
      if (['paused', 'error'].includes(existing.status)) return this.resume(existing.id)
      return publicJob(existing)
    }
    const { expiresAt, ...pinned } = plan
    const job = {
      ...pinned, id: randomUUID(), status: 'queued', bytesDone: 0, filesDone: 0,
      error: null, createdAt: now(), updatedAt: now(),
    }
    this.jobs.set(job.id, job)
    try { this.save() } catch (error) { this.jobs.delete(job.id); throw error }
    this.pump()
    return publicJob(job)
  }

  resume(id) {
    this.checkWritable()
    const job = this.get(id)
    if (!['paused', 'error'].includes(job.status)) {
      fail('只有暂停或失败的任务可以继续', 'MODEL_DOWNLOAD_STATE', 409)
    }
    const before = { ...job }
    this.update(job, { status: 'queued', error: null })
    try { this.save() } catch (error) { Object.assign(job, before); throw error }
    this.pump()
    return publicJob(job)
  }

  async pause(id) {
    const job = this.get(id)
    if (this.active?.job === job) {
      this.active.controller.abort()
      await this.active.promise
    } else if (job.status === 'queued') {
      const before = { ...job }
      this.update(job, { status: 'paused' })
      try { this.save() } catch (error) { Object.assign(job, before); throw error }
    } else if (job.status !== 'paused') {
      fail('当前状态无法暂停下载', 'MODEL_DOWNLOAD_STATE', 409)
    }
    return publicJob(job)
  }

  get(id) {
    const job = this.jobs.get(id)
    if (!job) fail('找不到此模型下载任务', 'MODEL_DOWNLOAD_NOT_FOUND', 404)
    return job
  }

  checkWritable() {
    if (this.closed) fail('模型下载服务正在关闭', 'MODEL_DOWNLOAD_CLOSING', 503)
    if (this.persistenceBlocked) fail(this.warning || '无法保存模型下载任务记录', 'MODEL_DOWNLOAD_HISTORY', 409)
  }

  save() {
    this.checkWritable()
    try { writeJobHistory(this.history, [...this.jobs.values()]) }
    catch { fail('无法保存模型下载任务记录', 'MODEL_DOWNLOAD_HISTORY', 409) }
  }

  update(job, fields) {
    Object.assign(job, fields, { updatedAt: now() })
  }

  pump() {
    if (this.active || this.closed) return
    const job = [...this.jobs.values()].find(row => row.status === 'queued')
    if (!job) return
    const controller = new AbortController()
    const task = { job, controller, promise: null }
    this.active = task
    task.promise = this.run(job, controller.signal).catch(error => {
      this.update(job, controller.signal.aborted ? { status: 'paused', error: null } : { status: 'error', error: safeError(error) })
    }).finally(() => {
      try { writeJobHistory(this.history, [...this.jobs.values()]) }
      catch { this.warning = '模型下载任务记录保存失败' }
      this.active = null
      this.pump()
    })
  }

  snapshotPath(job) {
    const slug = job.repo.split('/').at(-1).replace(/[^\w.-]/g, '-').slice(0, 48)
    return join(job.storageRoot ?? this.root, 'snapshots', `${slug}-${job.revision.slice(0, 12)}-${job.id}`)
  }

  hasSnapshot(job) {
    const root = this.snapshotPath(job)
    try {
      if (root !== job.path || !lstatSync(root).isDirectory() || realpathSync(root) !== root) return false
      return job.files.every(file => {
        const path = join(root, ...file.path.split('/'))
        const stat = lstatSync(path)
        return stat.isFile() && stat.size === file.size && realpathSync(path) === path
      })
    } catch { return false }
  }

  async run(job, signal) {
    signal.throwIfAborted()
    const root = job.storageRoot ?? this.root
    if (job.storageRoot) this.storage?.ensure(root)
    const final = this.snapshotPath(job)
    folder(dirname(final))
    const alreadyPublished = await optionalStat(final)
    if (alreadyPublished) {
      folder(final)
      await this.importable(job, final, signal, true)
      return
    }
    const work = folder(join(root, 'in-progress', job.id))
    const snapshot = folder(join(work, 'snapshot'))
    const transfers = folder(join(work, 'files'))
    const partials = job.files.map((_, index) => join(transfers, String(index)))
    const prepared = job.files.map(file => join(snapshot, ...file.path.split('/')))
    let remainingBytes = 0
    for (const [index, file] of job.files.entries()) {
      signal.throwIfAborted()
      folder(dirname(prepared[index]))
      const saved = await regularFile(prepared[index]) ?? await regularFile(partials[index])
      if (saved && saved.size > file.size) fail('本地分片大于发布清单', 'MODEL_DOWNLOAD_SIZE', 409)
      remainingBytes += file.size - (saved?.size ?? 0)
    }
    const disk = await statfs(work, { bigint: true }).catch(error => {
      if (['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) return null
      throw error
    })
    if (disk && disk.bavail * disk.bsize < BigInt(remainingBytes)) {
      fail('模型下载目录的可用空间不足', 'MODEL_DOWNLOAD_DISK_SPACE', 409)
    }
    let verifiedBytes = 0
    this.update(job, { status: 'downloading', filesDone: 0, bytesDone: job.bytesTotal - remainingBytes })
    for (const [index, file] of job.files.entries()) {
      signal.throwIfAborted()
      const output = prepared[index], partial = partials[index]
      if (!await regularFile(output)) {
        this.update(job, { status: 'downloading' })
        await this.transfer(job, file, partial, verifiedBytes, signal)
        this.update(job, { status: 'verifying' })
        try { await verifyFile(partial, file, signal) }
        catch (error) {
          if (error.code === 'MODEL_DOWNLOAD_CHECKSUM') {
            const handle = await open(partial, constants.O_WRONLY | noFollow)
            try { await handle.truncate(0) } finally { await handle.close() }
            this.update(job, { bytesDone: verifiedBytes })
          }
          throw error
        }
        signal.throwIfAborted()
        renameSync(partial, output)
      } else {
        this.update(job, { status: 'verifying' })
        await verifyFile(output, file, signal)
      }
      verifiedBytes += file.size
      this.update(job, { filesDone: index + 1, bytesDone: verifiedBytes })
    }
    signal.throwIfAborted()
    if (await optionalStat(final)) fail('下载目标目录已被占用', 'MODEL_DOWNLOAD_FILE_CONFLICT', 409)
    renameSync(snapshot, final)
    await this.importable(job, final, signal)
  }

  async transfer(job, file, partial, verifiedBytes, signal) {
    let offset = (await regularFile(partial))?.size ?? 0
    if (!file.size && !await regularFile(partial)) {
      const empty = await open(partial, 'wx', 0o600)
      await empty.close()
    }
    while (offset < file.size) {
      signal.throwIfAborted()
      const response = await this.openSource(file.url, {
        network: job.network, signal, headers: offset ? { range: `bytes=${offset}-` } : {},
      })
      const { start, length } = responseRange(response, offset, file.size)
      const flags = constants.O_CREAT | constants.O_WRONLY | noFollow | (start ? constants.O_APPEND : constants.O_TRUNC)
      let handle, received = 0
      try {
        handle = await open(partial, flags, 0o600)
        const stat = await handle.stat()
        if (!stat.isFile() || stat.nlink !== 1 || stat.size !== start) {
          fail('下载期间本地分片发生变化', 'MODEL_DOWNLOAD_FILE_CONFLICT', 409)
        }
        const meter = new Transform({ transform: (chunk, _, next) => {
          received += chunk.length
          if (received > length) return next(new ModelDownloadError('来源发送的文件超过预览大小', 'MODEL_DOWNLOAD_SIZE', 502))
          this.update(job, { bytesDone: verifiedBytes + start + received })
          next(null, chunk)
        } })
        await pipeline(response, meter, handle.createWriteStream(), { signal })
      } finally {
        response.destroy()
        await handle?.close()
        const saved = await regularFile(partial)
        this.update(job, { bytesDone: verifiedBytes + (saved?.size ?? 0) })
      }
      if (received !== length) fail('模型文件传输未完成，可以续传', 'MODEL_DOWNLOAD_INCOMPLETE', 502)
      offset = start + received
    }
  }

  async importable(job, path, signal, recover = false) {
    if (recover) {
      this.update(job, { status: 'verifying' })
      for (const file of job.files) {
        signal.throwIfAborted()
        const filePath = join(path, ...file.path.split('/'))
        if (realpathSync(filePath) !== filePath) fail('已下载模型的文件路径已变更', 'MODEL_DOWNLOAD_PATH', 409)
        await verifyFile(filePath, file, signal)
      }
    }
    const inventory = await this.scan({ roots: [path], signal }).catch(() => null)
    const importPaths = [...new Set((inventory?.entries ?? [])
      .filter(entry => entry.available && entry.kind === 'main' && entry.compatibleBackends?.length)
      .map(entry => entry.path))]
    this.update(job, { status: 'completed', path, importPaths, bytesDone: job.bytesTotal, filesDone: job.filesTotal, error: null })
  }

  async close() {
    this.closed = true
    for (const job of this.jobs.values()) {
      if (job.status === 'queued') this.update(job, { status: 'paused', error: null })
    }
    if (this.active) {
      this.active.controller.abort()
      await this.active.promise
    } else if ([...this.jobs.values()].some(job => job.status === 'paused') && !this.persistenceBlocked) {
      writeJobHistory(this.history, [...this.jobs.values()])
    }
  }
}
