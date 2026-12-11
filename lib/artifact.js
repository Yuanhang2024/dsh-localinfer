import { openSync, readSync, closeSync, statSync } from 'node:fs'
import { dirname, join, basename } from 'node:path'

const MAGIC = Buffer.from([78,73,78,70,69,82,0,3])
/** Read only the v3 directory; incomplete conversion output never enters the model catalog. */
export function inspectArtifact(path) {
  let fd
  try {
    const stat = statSync(path)
    if (!stat.isFile() || stat.size < 32) throw new Error('推理产物尚未完成')
    fd = openSync(path, 'r')
    const head = Buffer.alloc(32)
    if (readSync(fd, head, 0, 32, 0) !== 32 || !head.subarray(0,8).equals(MAGIC)) throw new Error('需要 NInfer v3 格式的模型产物')
    const size = Number(head.readBigUInt64LE(8))
    if (!Number.isSafeInteger(size) || size <= 0 || size > 32 * 1024 * 1024 || size > stat.size - 32) throw new Error('产物目录不完整')
    const json = Buffer.alloc(size)
    if (readSync(fd,json,0,size,32) !== size) throw new Error('产物目录读取不完整')
    const directory = JSON.parse(json.toString('utf8'))
    if (!directory.components?.text || !Array.isArray(directory.files) || !directory.files.length) throw new Error('产物缺少文本组件')
    let totalBytes = 0
    for (const [index, file] of directory.files.entries()) {
      if (!Number.isSafeInteger(file.payload_bytes) || file.payload_bytes <= 0) throw new Error('产物分片长度无效')
      const offset = index === 0 ? Math.ceil((32+size)/4096)*4096 : 4096
      if (index && (typeof file.path !== 'string' || basename(file.path) !== file.path)) throw new Error('产物分片路径无效')
      const actual = index === 0 ? stat : statSync(join(dirname(path),file.path))
      if (actual.size !== offset + file.payload_bytes) throw new Error('产物正在生成或分片不完整')
      totalBytes += actual.size
    }
    const config = directory.components.text.config ?? {}
    return { available:true,bytes:totalBytes,components:Object.keys(directory.components),contextWindow:config.max_position_embeddings ?? 262144,name:directory.metadata?.name ?? null,mtimeMs:stat.mtimeMs }
  } catch (error) {
    return { available:false,error:error.code === 'ENOENT' ? '尚未生成 .ninfer 推理产物' : error.message }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}
