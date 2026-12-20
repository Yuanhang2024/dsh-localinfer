import { randomUUID } from 'node:crypto'
import { closeSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

export function writeJobHistory(path, jobs) {
  const data = JSON.stringify({ version: 1, jobs })
  const temporary = `${path}.${randomUUID()}.tmp`
  const handle = openSync(temporary, 'wx', 0o600)
  try {
    try { writeFileSync(handle, data) } finally { closeSync(handle) }
    renameSync(temporary, path)
  } catch (error) {
    try { unlinkSync(temporary) } catch { /* Preserve the error that prevented saving. */ }
    throw error
  }
}

export function readJobHistory(path, {recover = true} = {}) {
  const name = basename(path)
  let original
  try {
    if (!lstatSync(path).isFile()) throw new Error('Expected a regular history file.')
    original = readFileSync(path)
  } catch (error) {
    if (error.code === 'ENOENT') return { jobs: [] }
    return { jobs: [], blocked: true, warning: `无法读取 ${name}。任务记录需修复后才能保存新任务。` }
  }
  try {
    const saved = JSON.parse(original.toString('utf8'))
    if (!Array.isArray(saved?.jobs) || (saved.version !== undefined && saved.version !== 1)) {
      throw new Error('Unsupported job history structure.')
    }
    return { jobs: saved.jobs }
  } catch {
    if (!recover) return { jobs: [], blocked: true, warning: `无法解析 ${name}，未更改原记录。` }
    let backup
    try {
      const directory = realpathSync(dirname(path))
      if (realpathSync(path) !== join(directory, name) || !readFileSync(path).equals(original)) {
        throw new Error('History changed during recovery.')
      }
      const destination = join(directory, `${name}.invalid-${randomUUID()}`)
      writeFileSync(destination, original, { flag: 'wx', mode: 0o600 })
      backup = destination
      writeJobHistory(join(directory, name), [])
      return { jobs: [], warning: `任务记录 ${name} 无法解析，已从空记录恢复。原件保存在 ${backup}` }
    } catch {
      return { jobs: [], blocked: true, warning: backup
        ? `无法重建 ${name}。已保留原件 ${backup}，修复任务记录后可保存新任务。`
        : `无法备份损坏的 ${name}。修复任务记录后可保存新任务。` }
    }
  }
}
