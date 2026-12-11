import test from 'node:test'
import assert from 'node:assert/strict'
import {InferenceGateway,hasExternalMedia} from '../lib/gateway.js'

function setup(){
  const model={id:'example',nodeId:'deployment-deepseek41-flash-1017',engineType:'llamacpp',reasoningMode:'none',options:{alias:'example'}}
  let leases=0,forwards=0
  const manager={store:{token:'local-test-token'},config:{settings:{routerPort:0},models:[model]},log(){},catalog(){return[model]},
    async lease(){leases++;return {model,baseURL:'http://[::1]:1',apiKey:'',release(){}}},
    async fetch(){forwards++;return new Response(JSON.stringify({choices:[{message:{content:'ok'}}]}),{headers:{'content-type':'application/json'}})}}
  return {model,manager,gateway:new InferenceGateway(manager),counts:()=>({leases,forwards})}
}

test('deployment media detection distinguishes typed URLs from data attachments and ordinary text',()=>{
  for(const part of [{type:'image_url',image_url:{url:'https://example.invalid/image.png'}},{type:'input_image',image_url:'http://example.invalid/a'},{type:'video_url',video_url:{url:'https://example.invalid/a'}},{type:'image',source:{type:'url',url:'https://example.invalid/a'}},{type:'input_file',file_url:'https://example.invalid/a'}])assert.equal(hasExternalMedia({messages:[{content:[part]}]}),true)
  assert.equal(hasExternalMedia({messages:[{content:'Explain https://example.invalid/a'}]}),false)
  assert.equal(hasExternalMedia({messages:[{content:[{type:'image_url',image_url:{url:'data:image/png;base64,aGVsbG8='}}]}]}),false)
})

test('real IPv6 gateway blocks deployment media URL fetching before it leases or contacts a model',async t=>{
  const {manager,gateway,counts}=setup();await gateway.listen();t.after(()=>gateway.close())
  const url=`http://[::1]:${gateway.server.address().port}/v1/chat/completions`
  const response=await fetch(url,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+manager.store.token},body:JSON.stringify({model:'example',messages:[{role:'user',content:[{type:'image_url',image_url:{url:'https://example.invalid/a'}}]}]})})
  assert.equal(response.status,400)
  assert.equal((await response.json()).error.code,'MEDIA_DOWNLOAD_REQUIRES_IPV6')
  assert.deepEqual(counts(),{leases:0,forwards:0})
})

test('data media and text URLs retain the real gateway path, and existing independent models remain compatible',async t=>{
  const {model,manager,gateway,counts}=setup();await gateway.listen();t.after(()=>gateway.close())
  const url=`http://[::1]:${gateway.server.address().port}/v1/chat/completions`
  const request=async content=>fetch(url,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+manager.store.token},body:JSON.stringify({model:'example',messages:[{role:'user',content}]})})
  for(const content of ['Explain https://example.invalid/a',[{type:'image_url',image_url:{url:'data:image/png;base64,aGVsbG8='}}]]){const r=await request(content);assert.equal(r.status,200);await r.text()}
  model.nodeId='ordinary-existing-endpoint'
  const r=await request([{type:'image_url',image_url:{url:'https://example.invalid/a'}}]);assert.equal(r.status,200);await r.text()
  assert.deepEqual(counts(),{leases:3,forwards:3})
})

test('remote llama.cpp profiles keep the no-thinking setting across the gateway', async t => {
  const {model,manager,gateway} = setup()
  model.nodeId = 'ssh-peer'
  model.remoteBinding = {}
  let forwarded
  manager.fetch = async (_url, init) => {
    forwarded = JSON.parse(init.body)
    return new Response('{}', {headers:{'content-type':'application/json'}})
  }
  await gateway.listen()
  t.after(() => gateway.close())
  const url = `http://[::1]:${gateway.server.address().port}/v1/chat/completions`
  const response = await fetch(url, {
    method:'POST', headers:{'content-type':'application/json', authorization:'Bearer '+manager.store.token},
    body:JSON.stringify({model:model.id, chat_template_kwargs:{user_option:true}, reasoning_effort:'none'}),
  })
  assert.equal(response.status,200)
  await response.text()
  assert.equal(forwarded.reasoning_effort, undefined)
  assert.deepEqual(forwarded.chat_template_kwargs, {enable_thinking:false, reasoning_effort:'off', user_option:true})
})
