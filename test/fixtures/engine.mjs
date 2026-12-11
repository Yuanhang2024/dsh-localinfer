#!/usr/bin/env node
import {createServer} from 'node:http'
const args=process.argv.slice(2),options={}
for(let i=0;i<args.length;i++){if(!args[i].startsWith('--'))continue;const key=args[i].slice(2);options[key]=args[i+1]&&!args[i+1].startsWith('--')?args[++i]:true}
const id=options['model-id']||options.alias||'fixture'
const server=createServer(async(req,res)=>{
 if(options['api-key']&&req.headers.authorization!=='Bearer '+options['api-key']){res.writeHead(401);res.end('{}');return}
 if(req.url==='/v1/models'){res.setHeader('content-type','application/json');res.end(JSON.stringify({data:[{id}]}));return}
 if(req.url==='/v1/chat/completions'){
  let body='';for await(const c of req)body+=c
  const value=JSON.parse(body)
  if(value.messages?.some(m=>String(m.content).includes('wait')))await new Promise(r=>setTimeout(r,250))
  if(value.stream){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: '+JSON.stringify({id:'fixture',choices:[{index:0,delta:{role:'assistant',content:'42'}}]})+'\n\n');res.end('data: '+JSON.stringify({id:'fixture',choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:12,completion_tokens:1,total_tokens:13}})+'\n\ndata: [DONE]\n\n')}
  else{res.setHeader('content-type','application/json');res.end(JSON.stringify({choices:[{message:{content:'42'},finish_reason:'stop'}],usage:{prompt_tokens:12,completion_tokens:1},timings:{predicted_per_second:40}}))}
  return
 }
 res.writeHead(404);res.end('{}')
})
server.listen(Number(options.port),options.host||'127.0.0.1',()=>console.log('fixture engine ready'))
process.on('SIGTERM',()=>server.close(()=>process.exit(0)))
