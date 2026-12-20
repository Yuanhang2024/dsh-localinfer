import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs'
import { parentPort, workerData } from 'node:worker_threads'

async function verify({file, expected}) {
  const current = stat => stat.isFile() && `${stat.dev}:${stat.ino}` === file.identity &&
    stat.size === file.size && stat.mtimeNs === file.mtime && stat.ctimeNs === file.ctime
  const pinned = fd => current(fstatSync(fd, {bigint: true})) && realpathSync(file.path) === file.real &&
    current(statSync(file.path, {bigint: true}))
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  const fd = openSync(file.real, flags)
  try {
    if (!pinned(fd)) return 'stale'
    const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(1024 * 1024)
    const length = Number(file.size)
    let offset = 0, deadline = 0
    // Exactly one buffer and one SHA state, regardless of the file size. All
    // synchronous work is confined to this worker. The first block, the last
    // block and at most four intermediate checkpoints per second go to Host.
    while (offset < length) {
      const n = readSync(fd, buffer, 0, Math.min(buffer.length, length - offset), offset)
      if (!n) return 'stale'
      hash.update(buffer.subarray(0, n))
      offset += n
      if (offset < length && performance.now() < deadline) continue
      // Awaiting the acknowledgement also parks the worker without polling
      // while paused. Revalidate the descriptor AND the selection on resume,
      // before even reporting that reading may continue at the saved offset.
      let command
      do {
        parentPort.postMessage(offset)
        command = (await once(parentPort, 'message'))[0]
        if (command === 'resume' && !pinned(fd)) return 'stale'
      } while (command === 'resume')
      if (command !== 'read') return 'unavailable'
      deadline = performance.now() + 250
    }
    if (!pinned(fd)) return 'stale'
    return hash.digest('hex') === expected ? 'ok' : 'mismatch'
  } finally { closeSync(fd) }
}

if (parentPort && workerData?.file) {
  verify(workerData).then(result => parentPort.postMessage(result), () => parentPort.postMessage('unavailable'))
}
