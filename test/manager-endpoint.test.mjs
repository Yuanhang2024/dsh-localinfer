import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,readdirSync,statSync,rmSync,realpathSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {recordManagerEndpoint} from '../lib/manager-endpoint.js'

test('authorized deployment wiring records the current port atomically, without old-port fallback',t=>{
 const root=mkdtempSync(join(tmpdir(),'localinfer-manager-port-'))
 t.after(()=>{const target=realpathSync(root);assert(target.startsWith(resolve(tmpdir())+'/localinfer-manager-port-'));rmSync(target,{recursive:true,force:true})})
 const one=recordManagerEndpoint(root,45805);assert.equal(one.apiRoot,'http://127.0.0.1:45805/plugins/dsh-localinfer')
 const two=recordManagerEndpoint(root,34923);assert.equal(two.apiRoot,'http://127.0.0.1:34923/plugins/dsh-localinfer')
 assert.deepEqual(JSON.parse(readFileSync(join(root,'manager-endpoint.json'),'utf8')),two)
 assert.deepEqual(readdirSync(root),['manager-endpoint.json'])
 assert.equal(statSync(join(root,'manager-endpoint.json')).mode&0o777,0o600)
 for(const port of [0,-1,65536,1.5,'45805',null])assert.throws(()=>recordManagerEndpoint(root,port),{code:'MANAGER_ENDPOINT'})
 assert.deepEqual(JSON.parse(readFileSync(join(root,'manager-endpoint.json'),'utf8')),two)
})
