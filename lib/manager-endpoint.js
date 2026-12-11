import { mkdirSync, writeFileSync, renameSync } from 'node:fs'
import { resolve, join, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'

/** Written only for an authorized lifecycle request, never by GET/status. */
export function recordManagerEndpoint(stateRoot,port){
  if(!Number.isInteger(port)||port<1||port>65535)throw Object.assign(new Error('无法确定当前 DSH 服务端口'),{code:'MANAGER_ENDPOINT',status:503})
  const root=resolve(stateRoot),path=join(root,'manager-endpoint.json'),temporary=join(root,'.manager-endpoint-'+randomUUID()+'.tmp')
  if(dirname(resolve(path))!==root||dirname(resolve(temporary))!==root)throw new Error('Unexpected manager endpoint path')
  mkdirSync(root,{recursive:true,mode:0o700})
  const record={version:1,apiRoot:`http://127.0.0.1:${port}/plugins/dsh-localinfer`,observedAt:new Date().toISOString(),source:'authorized-localinfer-deployment-request'}
  writeFileSync(temporary,JSON.stringify(record,null,2)+'\n',{mode:0o600,flag:'wx'})
  renameSync(temporary,path)
  return record
}
