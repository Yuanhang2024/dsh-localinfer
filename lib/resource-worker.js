import { parentPort } from 'node:worker_threads'
import { estimateProjection } from './resources.js'
import { inspectCatalog } from './status-catalog.js'

parentPort?.on('message',({kind,input}) => {
  try {
    const result = kind === 'catalog' ? inspectCatalog(input) : input.map(estimateProjection)
    parentPort.postMessage({ok:true,result})
  } catch {
    // Unexpected parser failures can include local inputs or raw metadata.
    parentPort.postMessage({ok:false})
  }
})
