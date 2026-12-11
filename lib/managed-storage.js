import { lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

const kinds = new Set(['weights', 'runtimes'])

export class ManagedStorageError extends Error {
  constructor(message, code, status = 400) {
    super(message)
    this.code = code
    this.status = status
  }
}

export function normalizeManagedDirectory(input) {
  if (typeof input !== 'string' || input.length > 4096 || /[\x00-\x1f\x7f]/.test(input)) {
    throw new ManagedStorageError('请输入有效的本机绝对目录路径。', 'INVALID_MANAGED_DIRECTORY')
  }
  const path = input.trim()
  if (!path) return ''
  if (!isAbsolute(path)) throw new ManagedStorageError('请输入有效的本机绝对目录路径。', 'INVALID_MANAGED_DIRECTORY')
  return resolve(path)
}

/** Resolve the existing ancestor without creating any part of the path. */
function inspectDirectory(path) {
  let ancestor = path
  const suffix = []
  for (;;) {
    try {
      lstatSync(ancestor)
      break
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw new ManagedStorageError(`无法访问管理目录 ${ancestor}。`, 'MANAGED_DIRECTORY_UNAVAILABLE', 409)
      }
      const parent = dirname(ancestor)
      if (parent === ancestor) throw new ManagedStorageError(`无法访问管理目录 ${path}。`, 'MANAGED_DIRECTORY_UNAVAILABLE', 409)
      suffix.unshift(basename(ancestor))
      ancestor = parent
    }
  }
  let diskPath
  try {
    diskPath = realpathSync(ancestor)
    if (!statSync(diskPath).isDirectory()) throw new Error('Expected a directory')
  } catch {
    throw new ManagedStorageError(`路径 ${ancestor} 不是可访问的目录。`, 'MANAGED_DIRECTORY_UNAVAILABLE', 409)
  }
  return { root: join(diskPath, ...suffix), diskPath }
}

export function resolveManagedDirectory(input) {
  const path = normalizeManagedDirectory(input)
  return path ? inspectDirectory(path).root : ''
}

export class ManagedStorage {
  constructor(store) {
    this.store = store
  }

  get path() {
    return this.store.value.settings.managedDirectory ?? ''
  }

  roots(kind) {
    if (!kinds.has(kind)) throw new TypeError('Unknown managed storage kind')
    const locations = new Set([this.path, ...(this.store.value.settings.managedDirectoryHistory ?? [])])
    const roots = []
    for (const location of locations) {
      if (!location) continue
      const root = join(location, kind)
      try {
        if (inspectDirectory(root).diskPath === root) roots.push(root)
      } catch { /* A configured location can be temporarily unavailable. */ }
    }
    return roots
  }

  weightRoots() {
    return this.roots('weights').map(root => join(root, 'snapshots')).filter(root => {
      try { return inspectDirectory(root).diskPath === root } catch { return false }
    })
  }

  plan(kind) {
    if (!kinds.has(kind)) throw new TypeError('Unknown managed storage kind')
    if (!this.path) throw new ManagedStorageError('请先设置 LocalInfer 管理目录。', 'MANAGED_STORAGE_REQUIRED', 409)
    const root = join(this.path, kind)
    const planned = inspectDirectory(root)
    if (planned.root !== root) throw this.changed(root)
    return planned
  }

  changed(path) {
    return new ManagedStorageError(`管理目录 ${path} 的位置已变更，请重新检查任务或目录。`, 'MANAGED_STORAGE_CHANGED', 409)
  }

  ensure(root) {
    if (!isAbsolute(root) || !kinds.has(basename(root)) || inspectDirectory(root).root !== root) throw this.changed(root)
    try { mkdirSync(root, { recursive: true, mode: 0o700 }) }
    catch { throw new ManagedStorageError(`无法创建管理目录 ${root}，请检查路径和写入权限。`, 'MANAGED_DIRECTORY_CREATE_FAILED', 409) }
    if (inspectDirectory(root).root !== root) throw this.changed(root)
    return root
  }
}
