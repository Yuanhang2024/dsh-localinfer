import { randomUUID, createHash } from 'node:crypto'

// The catalog is still accepted by older clients. The Studio requests the
// compact form only at bootstrap, on configuration changes or explicit refresh.
export function compactCatalog(value) {
  const schemas = [], index = new Map()
  const models = value.models.map(model => {
    if (!Array.isArray(model.schema)) return model
    const { schema, ...row } = model
    const signature = JSON.stringify(schema)
    if (!index.has(signature)) { index.set(signature, schemas.length); schemas.push(schema) }
    return { ...row, schemaIndex: index.get(signature) }
  })
  return { ...value, models, sharedModelSchemas: schemas }
}

// A small read-only projection of the other queues for the shared task bar.
// Never copy a plan, command, URL, credential, worker log, path or error text.
// An installation may own a nested build; it has only one user-visible task.
export function studioActivities({sourceBuilds,engineSetup,modelDownloads,setupJob = row => row}) {
  const result = [], nested = new Set()
  const report = (scope, job) => {
    const {id,backendId,startedAt,createdAt,updatedAt} = job
    let status = job.status
    if (scope === 'install' && status === 'succeeded') {
      if (job.registration?.status === 'pending') status = 'registering'
      if (job.registration?.status === 'error') status = 'failed'
    }
    if (!['queued','starting','running','registering','cancelling','downloading','verifying','paused','failed','error','interrupted'].includes(status)) return
    const row = {scope,id,status,startedAt,createdAt,updatedAt,backendId}
    if (scope === 'download') {
      // The repo is a validated owner/name, never the source URL.
      if (/^[\w.-]+\/[\w.-]+$/.test(job.repo)) row.repo = job.repo
      if (Number.isSafeInteger(job.bytesDone) && job.bytesDone >= 0 && Number.isSafeInteger(job.bytesTotal) && job.bytesTotal > 0) {
        row.bytesDone=job.bytesDone; row.bytesTotal=job.bytesTotal
      }
    }
    result.push(row)
  }
  for (const row of engineSetup.jobs.values()) {
    if (row.sourceBuildJobId) nested.add(row.sourceBuildJobId)
    if (row.sourceFetchJobId) nested.add(row.sourceFetchJobId)
    report('install',setupJob(row))
  }
  for (const row of sourceBuilds.jobs.values()) if (!nested.has(row.id)) report('build',row)
  // Do not create or restore the downloads subsystem merely to paint a header.
  if (modelDownloads) for (const row of modelDownloads.jobs.values()) report('download',row)
  result.sort((a,b) => (Date.parse(b.createdAt)||0) - (Date.parse(a.createdAt)||0))
  const finished = new Set(['failed','interrupted','paused','error'])
  let recent = 0
  return result.filter(row => !finished.has(row.status) || ++recent <= 8)
}

// Send only invalidations over the long-lived channel. Every data request
// still goes through the Host's original loopback and session authorization.
export class StudioEvents {
  constructor() {
    this.clients = new Set()
    this.hints = new Set()
    this.sequence = 0
    this.versions = { catalog: 0, deployments: 0, jobs: 0, nodes: 0, preferences: 0, runtime: 0 }
    this.instance = randomUUID()
    this.closed = false
  }
  status() { return { instance: this.instance, sequence: this.sequence, versions: { ...this.versions } } }
  notify(topic) {
    if (this.closed || !['catalog', 'deployments', 'jobs', 'nodes', 'preferences', 'runtime', 'logs'].includes(topic)) return
    if (Object.hasOwn(this.versions, topic)) this.versions[topic]++
    if (!this.clients.size) return
    this.hints.add(topic)
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      if (!this.hints.size) return
      const topics = [...this.hints]
      this.hints.clear()
      const event = `id: ${++this.sequence}\ndata: ${JSON.stringify(topics)}\n\n`
      for (const client of this.clients) this.write(client, event)
    }, 100)
    this.flushTimer.unref?.()
  }
  write(client, chunk) {
    try {
      if (client.destroyed || client.writableEnded || !client.write(chunk)) this.drop(client)
      else client.flush?.()
    } catch { this.drop(client) }
  }
  drop(client) {
    this.clients.delete(client)
    if (!this.clients.size) { clearInterval(this.keepalive); this.keepalive = null }
    if (!client.destroyed && !client.writableEnded) client.end()
  }
  subscribe(res) {
    if (this.closed || this.clients.size >= 12) {
      res.writeHead(503, { 'cache-control':'no-store', 'retry-after':'15' }); res.end(); return
    }
    res.writeHead(200, { 'content-type':'text/event-stream; charset=utf-8', 'cache-control':'no-store, no-transform',
      'x-content-type-options':'nosniff', 'x-accel-buffering':'no' })
    this.clients.add(res)
    res.once('close', () => this.drop(res))
    res.once('error', () => this.drop(res))
    if (!this.keepalive) {
      this.keepalive = setInterval(() => { for (const client of this.clients) this.write(client, ': active\n\n') }, 15000)
      this.keepalive.unref?.()
    }
    this.write(res, 'retry: 5000\ndata: ["sync"]\n\n')
  }
  close() {
    this.closed = true
    clearTimeout(this.flushTimer); clearInterval(this.keepalive)
    for (const client of this.clients) this.drop(client)
    this.hints.clear()
  }
}

// Cursors are scoped to the particular in-memory log ring, not just a length
// or date. Handle a replaced model, reconnect or the ring rolling over.
const rings = new WeakMap()
export function logDelta(entry, cursor, remote, previousRemote) {
  if (!rings.has(entry)) rings.set(entry, randomUUID())
  const epoch = rings.get(entry), items = entry.logs ?? []
  const next = entry.logCursor ?? items.length
  const offset = typeof cursor === 'string' && cursor.startsWith(epoch + ':') ? Number(cursor.slice(epoch.length + 1)) : -1
  const reset = !Number.isSafeInteger(offset) || offset < next - items.length || offset > next
  const result = { cursor: `${epoch}:${next}`, reset, logs: reset ? [...items] : items.slice(items.length - (next - offset)) }
  if (remote) {
    const tail = remote.slice(-80)
    result.remoteCursor = createHash('sha256').update(JSON.stringify(tail)).digest('hex').slice(0, 24)
    if (reset || result.remoteCursor !== previousRemote) result.remoteLogs = tail
  }
  return result
}

export function installLiveChannels({ manager, cluster, events, sourceBuilds, engineSetup }) {
  const hooks = []
  function listen(obj, name, topic) {
    const listener = () => events.notify(topic)
    obj.on(name, listener)
    hooks.push(() => obj.off(name, listener))
  }
  listen(manager, 'model-log', 'logs')
  listen(manager, 'deployment-snapshot', 'deployments')
  listen(manager, 'catalog', 'runtime')
  listen(manager, 'change', 'runtime')
  listen(cluster, 'change', 'nodes')
  listen(sourceBuilds, 'change', 'runtime')
  listen(engineSetup, 'change', 'runtime')
  return () => { for (const remove of hooks) remove(); events.close() }
}
