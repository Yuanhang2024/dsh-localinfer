import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { estimateResources, inspectResourceMetadata, kvBytesPerTokenHead, parseResourceLogs, RESOURCE_LIMITS, RESOURCE_SHORTCUTS } from '../lib/resources.js'

const MiB=1024**2, GiB=1024**3
const hardware={name:'NVIDIA GB10',memoryTotalBytes:121*GiB,memoryAvailableBytes:100*GiB,cudaTotalBytes:121*GiB,cudaFreeBytes:110*GiB}
const config={architectures:['Qwen3_5ForCausalLM'],model_type:'qwen3_5_text',hidden_size:128,vocab_size:1024,
  num_hidden_layers:4,layer_types:['linear_attention','full_attention','linear_attention','full_attention'],max_position_embeddings:262144,
  num_attention_heads:4,num_key_value_heads:2,head_dim:256,linear_num_key_heads:1,linear_key_head_dim:128,
  linear_num_value_heads:2,linear_value_head_dim:128,linear_conv_kernel_dim:4,intermediate_size:512}
function model(patch={}){
  return {id:'test',enabled:true,modelConfig:config,options:{'max-context':131072,'max-concurrency':1,'prefill-chunk':128,
    'kvmem-budget':128,'kvmem-gen-reserve':64,'kvmem-host-mib':1,'kv-dtype':'int8',spec:'','no-cuda-graph':true},
    resourceEstimates:{weightsBytes:1024,workspaceBytes:0,otherBytes:0},...patch}
}
const estimate=m=>estimateResources({models:[m],hardware}).models[0]
function temporary(t){
  const directory=mkdtempSync(join(tmpdir(),'ninfer-resource-test-'))
  t.after(()=>{const target=resolve(directory);assert.equal(target,directory);assert.ok(target.startsWith(join(tmpdir(),'ninfer-resource-test-')));rmSync(target,{recursive:true,force:true})})
  return directory
}
function artifact(path,directory){
  const json=Buffer.from(JSON.stringify(directory)),offset=Math.ceil((32+json.length)/4096)*4096
  const payload=directory.files[0].payload_bytes,buffer=Buffer.alloc(offset+payload)
  Buffer.from([78,73,78,70,69,82,0,3]).copy(buffer);buffer.writeBigUInt64LE(BigInt(json.length),8);json.copy(buffer,32);writeFileSync(path,buffer)
}
function weightDirectory(){
  const specs=[['target',1024,'tensor'],['mtp',256,'tensor'],['vision',512,'tensor'],['draft',128,'tensor'],['rotation',32,'tensor'],['tokenizer',2048,'resource']]
  let offset=0
  const objects=specs.map(([id,bytes,kind])=>{const out={id,offset,bytes,kind,shape:[bytes/2],format:'bf16',layout:'contiguous_le_v1'};offset+=bytes;return out})
  return {components:{text:{config},mtp:{config:{}},vision:{config:{}},dflash2:{config:{layer_types:['sliding_attention'],num_key_value_heads:2,head_dim:128,sliding_window:2048,max_position_embeddings:262144}}},
    files:[{path:null,payload_bytes:offset}],objects,
    bindings:{'text/token_embedding':{object:'target'},'text/output_head':{object:'target'},'text/partitioned':{parts:[{object:'target',begin:0,end:4},{object:'target',begin:4,end:8}]},'mtp/layer':{object:'mtp'},'vision/layer':{object:'vision'},'dflash2/layer':{object:'draft'}},
    uses:[{parameter:'text/output_head',input:'text/final_hidden',auxiliaries:{hadamard_signs:{object:'rotation'}}}]}
}
const u32=n=>{const b=Buffer.alloc(4);b.writeUInt32LE(n);return b}
const u64=n=>{const b=Buffer.alloc(8);b.writeBigUInt64LE(BigInt(n));return b}
const string=s=>{const b=Buffer.from(s);return Buffer.concat([u64(b.length),b])}
function gguf(path,entries,tensors=[{name:'blk.0.weight',shape:[32,1],type:8,offset:0,bytes:34},{name:'output.weight',shape:[32,1],type:8,offset:64,bytes:34}]){
  const fields=entries.map(([key,value,type])=>Buffer.concat([string(key),u32(type??(typeof value==='string'?8:4)),
    type===9?value:typeof value==='string'?string(value):u32(value)]))
  const infos=tensors.map(t=>Buffer.concat([string(t.name),u32(t.shape.length),...t.shape.map(u64),u32(t.type),u64(t.offset)]))
  const header=Buffer.concat([Buffer.from('GGUF'),u32(3),u64(tensors.length),u64(fields.length),...fields,...infos])
  const dataOffset=Math.ceil(header.length/32)*32,payload=Math.max(0,...tensors.map(t=>t.offset+t.bytes))
  const buffer=Buffer.alloc(dataOffset+payload);header.copy(buffer);writeFileSync(path,buffer)
}
const ggufMetadata=arch=>[
  ['general.architecture',arch],[`${arch}.block_count`,8],[`${arch}.embedding_length`,1024],[`${arch}.context_length`,262144],
  [`${arch}.attention.head_count`,8],[`${arch}.attention.head_count_kv`,2],[`${arch}.attention.key_length`,256],
  [`${arch}.attention.value_length`,256],[`${arch}.full_attention_interval`,4],[`${arch}.ssm.group_count`,2],
  [`${arch}.ssm.state_size`,128],[`${arch}.ssm.time_step_rank`,8],[`${arch}.ssm.inner_size`,1024],[`${arch}.ssm.conv_kernel`,4],
  [`${arch}.expert_count`,256],[`${arch}.expert_used_count`,8],
]

test('a fallback architecture needs a family and size, not a private alias or quantization label',()=>{
  const probe = name => estimate(model({name,modelConfig:undefined})).configSource
  for (const name of ['demo-local','Bonsai-PQ2','Qwen3.5-127B']) assert.equal(probe(name),'unknown')
  for (const name of ['Bonsai 27B','Qwen3.5_27B_Q4']) assert.equal(probe(name),'known-27b-layout-assumption')
  assert.equal(estimate(model({name:'Bonsai 27B'})).configSource,'provided-model-config')
})

test('closed native KV profiles include asymmetric code and scale planes',()=>{
  // Independent physical inventories for D256: int8 K/V = (256 codes + 4*2 scales)*2.
  const expected={bf16:1024,int8:528,fp8:516,nvfp4:288,k8v4:402,rk8v4:408,rk4v4:280,'rk4v4-e8':280,'rk2v4-e8':216}
  for(const [dtype,bytes] of Object.entries(expected))assert.equal(kvBytesPerTokenHead(dtype,256),bytes,dtype)
  assert.equal(kvBytesPerTokenHead('bf16',128),512)
  assert.equal(kvBytesPerTokenHead('int8',128),null)
  assert.equal(kvBytesPerTokenHead('unknown',256),null)
})

test('B+R device window scales with concurrency rather than logical context',()=>{
  const m=model();m.options['max-concurrency']=4
  const result=estimate(m)
  const nativeKV=4*(128+64)*2*2*(256+8)*2
  const oneGdnLayer=(2*1*128+2*128)*(4-1)*2+128*128*2*4
  assert.equal(result.breakdown.deviceKVBytes,nativeKV)
  assert.equal(result.breakdown.gdnStateBytes,4*2*oneGdnLayer)
  assert.equal(result.context.devicePoolTokens,4*192)
  assert.equal(result.context.logicalTokens,131072)
  assert.equal(result.context.deviceWindowTokens,192)
  assert.equal(result.totals.physicalBytes,1024+nativeKV+4*2*oneGdnLayer+MiB)
  assert.equal(result.totals.physicalBytes,result.totals.deviceBytes+result.totals.hostBytes)
})

test('GDN fp16 changes only recurrent matrices, not convolution state',()=>{
  const fp32=estimate(model()),m=model();m.options['gdn-state-fp16']=true
  const fp16=estimate(m)
  const matrices=2*128*128*2*4
  assert.equal(fp32.breakdown.gdnStateBytes-fp16.breakdown.gdnStateBytes,matrices/2)
  assert.equal(fp32.breakdown.deviceKVBytes,fp16.breakdown.deviceKVBytes)
})

test('logical 128K/256K/1M/4M shortcuts stay selectable and never clamp',()=>{
  const results=RESOURCE_SHORTCUTS.context.map(context=>{const m=model();m.options['max-context']=context;return estimate(m)})
  assert.deepEqual(results.map(r=>r.context.logicalTokens),[131072,262144,1048576,4194304])
  assert.equal(new Set(results.map(r=>r.breakdown.deviceKVBytes)).size,1)
  assert.equal(results[3].context.engineLimitTokens,1048576)
  assert.equal(results[3].context.exceedsEngineLimit,true)
  assert.ok(results[3].warnings.some(s=>s.includes('position limit')))
  assert.equal(results[3].context.hostHistoryBytesAtLogicalCeiling/results[0].context.hostHistoryBytesAtLogicalCeiling,32)
  assert.deepEqual(RESOURCE_SHORTCUTS.concurrency,[1,2,4,8])
})

test('MTP provisional lead receives a separate page per lane',()=>{
  const m=model();m.options={...m.options,spec:'mtp','draft-tokens':4,'max-concurrency':2}
  const r=estimate(m),main=2*192*2*2*528,mtp=2*(192+64)*2*528
  assert.equal(r.details.backendKVBytes,mtp)
  assert.equal(r.breakdown.deviceKVBytes,main+mtp)
})

test('native explicit pool rounds pages and does not multiply a shared capacity twice',()=>{
  const m=model();m.options={...m.options,'kvmem-budget':0,'kvmem-host-mib':0,'kvmem-gen-reserve':0,'max-context':1000,'kv-capacity':1500,'max-concurrency':4}
  const r=estimate(m)
  assert.equal(r.context.devicePoolTokens,1536)
  assert.equal(r.breakdown.deviceKVBytes,1536*2*2*528)
  assert.equal(r.context.devicePoolMode,'explicit-shared-pool')
})

test('extra arguments use actual final CLI settings without clamping shortcuts',()=>{
  const r=estimate(model({extraArgs:['--max-context=4194304','--max-concurrency','8','--kvmem-budget','256','--kv-dtype','nvfp4']}))
  assert.equal(r.context.logicalTokens,4194304)
  assert.equal(r.context.concurrency,8)
  assert.equal(r.context.selectedTokens,256)
  assert.equal(r.breakdown.deviceKVBytes,8*320*2*2*288)
})

test('selected Ninfer objects exclude resources/disabled components and count aliases once',t=>{
  const directory=temporary(t),path=join(directory,'selected.ninfer');artifact(path,weightDirectory())
  const metadata=inspectResourceMetadata(path);assert.equal(metadata.available,true)
  const m=model({artifactPath:path,resourceEstimates:{workspaceBytes:0,otherBytes:0}})
  const base=estimate(m)
  assert.equal(base.breakdown.weightsBytes,1056) // 1024 target + 32 auxiliary; shared embedding/head once.
  assert.ok(base.diskBytes>base.breakdown.weightsBytes)
  assert.equal(base.components.find(c=>c.key==='weightsBytes').fidelity,'estimated-layout')
  m.options={...m.options,spec:'dflash2','draft-tokens':4};const draft=estimate(m)
  assert.equal(draft.breakdown.weightsBytes,1312) // selected objects + native 256-byte alignment.
  assert.equal(draft.details.backendKVBytes,0)
  assert.equal(draft.details.draftStateBytes,2048*2*128*4)
  m.options.vision=true;const vision=estimate(m)
  assert.equal(vision.breakdown.weightsBytes,1824)
  assert.equal(vision.artifact.format,'ninfer')
})

test('native storage trades price the uploaded row-split representation once',t=>{
  const directory=temporary(t),path=join(directory,'transcode.ninfer'),bytes=128*128+128*4*2
  artifact(path,{components:{text:{config:{...config,vocab_size:128}}},files:[{path:null,payload_bytes:bytes}],
    objects:[{id:'tied',offset:0,bytes,kind:'tensor',shape:[128,128],format:'q8_g32_fp16',layout:'row_split_k128_v1'}],
    bindings:{'text/token_embedding':{object:'tied'},'text/output_head':{object:'tied'}},uses:[]})
  const m=model({artifactPath:path,resourceEstimates:{workspaceBytes:0,otherBytes:0}})
  assert.equal(estimate(m).breakdown.weightsBytes,17408)
  m.options['embedding-q4']=true
  assert.equal(estimate(m).breakdown.weightsBytes,8704)
})

test('DFlash2 graph allowance follows device-window topology classes',t=>{
  const directory=temporary(t),path=join(directory,'graphs.ninfer');artifact(path,weightDirectory())
  const m=model({artifactPath:path});m.options={...m.options,spec:'dflash2','draft-tokens':4,'no-cuda-graph':false,'kvmem-budget':65536,'kvmem-gen-reserve':16384,'max-context':4194304,'max-concurrency':2}
  assert.equal(estimate(m).breakdown.cudaGraphBytes,2*(3*64+3*96)*MiB)
  m.options['cuda-graph-allowance-mib']=100
  assert.equal(estimate(m).breakdown.cudaGraphBytes,100*MiB)
})

test('native prefix Host budget splits KV and state without charging the budget twice',()=>{
  const m=model({resourceEstimates:{weightsBytes:1024,workspaceBytes:0,otherDeviceBytes:0,otherHostBytes:0}})
  m.options={...m.options,'kvmem-budget':0,'kvmem-gen-reserve':0,'kvmem-host-mib':0,'host-cache-mib':64}
  const r=estimate(m)
  assert.equal(r.breakdown.hostKVBytes+r.details.hostStateBytes,64*MiB)
  assert.equal(r.totals.hostBytes,64*MiB)
  assert.equal(r.context.devicePoolMode,'default-shared-pool')
  m.options['no-prefix-reuse']=true
  const disabled=estimate(m)
  assert.equal(disabled.breakdown.hostKVBytes,0)
  assert.equal(disabled.details.hostStateBytes,0)
  assert.equal(disabled.details.stateSlots,1)
})

test('native directory parser bounds lengths, counts, and shard paths',t=>{
  const directory=temporary(t),huge=join(directory,'huge.ninfer'),head=Buffer.alloc(32)
  Buffer.from([78,73,78,70,69,82,0,3]).copy(head);head.writeBigUInt64LE(BigInt(RESOURCE_LIMITS.directoryBytes+1),8);writeFileSync(huge,head)
  assert.match(inspectResourceMetadata(huge).error,/bound|incomplete/)
  const bad=weightDirectory();bad.files.push({path:'../escape',payload_bytes:1});const traversal=join(directory,'traversal.ninfer');artifact(traversal,bad)
  assert.match(inspectResourceMetadata(traversal).error,/shard path/)
  const duplicate=weightDirectory();duplicate.objects[1].id=duplicate.objects[0].id;const dup=join(directory,'duplicate.ninfer');artifact(dup,duplicate)
  assert.match(inspectResourceMetadata(dup).error,/object geometry/)
})

test('GGUF MoE metadata drives Qwen/Teal layouts, with all expert weights resident',t=>{
  const directory=temporary(t),path=join(directory,'teal.gguf')
  const tokenArray=Buffer.concat([u32(8),u64(3),string('a'),string('b'),string('c')])
  gguf(path,[...ggufMetadata('qwen35moe'),['tokenizer.ggml.tokens',tokenArray,9]])
  const info=inspectResourceMetadata(path)
  assert.equal(info.available,true);assert.equal(info.tensorBytes,68)
  assert.equal(info.config.num_experts,256);assert.equal(info.config.linear_value_head_dim,128)
  assert.equal(info.metadata['tokenizer.ggml.tokens'],undefined)
  const profile={id:'teal-coder',engine:'llama.cpp',sourcePath:path,options:{'ctx-size':8192,parallel:4,'cache-type-k':'q8_0','cache-type-v':'q8_0','n-gpu-layers':999}}
  const r=estimate(profile)
  const withEngram=estimate({...profile,engramPath:join(directory,'engram.gguf')})
  assert.equal(withEngram.totals.physicalBytes,r.totals.physicalBytes)
  assert.equal(withEngram.totals.complete,false)
  assert.ok(withEngram.totals.unknownComponents.includes('otherBytes'))
  assert.match(withEngram.warnings.join('\n'),/Engram residency is unknown/)
  assert.equal(r.breakdown.weightsBytes,68) // Not divided by active expert fraction 8/256.
  assert.equal(r.context.fullAttentionLayers,2)
  assert.equal(r.context.gdnLayers,6)
  assert.equal(r.breakdown.deviceKVBytes,8192*2*2*(256/32*34)*2)
  assert.equal(r.context.devicePoolMode,'shared-llama-context')
  assert.equal(r.context.devicePoolTokens,8192)
  assert.equal(r.context.concurrency,4)
})

test('GGUF source fallback is labeled a conversion estimate for Ninfer',t=>{
  const directory=temporary(t),path=join(directory,'source.gguf');gguf(path,ggufMetadata('qwen35moe'))
  const r=estimate({id:'qwen36-moe',artifactPath:join(directory,'not-converted.ninfer'),sourcePath:path,options:{spec:'','kvmem-budget':128,'kvmem-gen-reserve':64}})
  assert.equal(r.artifact.format,'gguf')
  assert.ok(r.warnings.some(s=>s.includes('conversion')||s.includes('packing')))
  assert.ok(r.assumptions.some(s=>s.includes('conversion estimate')))
  const withDraft=estimate({id:'qwen36-draft',artifactPath:join(directory,'not-converted.ninfer'),sourcePath:path,options:{spec:'dflash2'}})
  assert.equal(withDraft.breakdown.weightsBytes,null)
  assert.equal(withDraft.artifact.sourceTensorBytes,68)
  assert.equal(withDraft.totals.complete,false)
})

test('generic KAT-style GGUF uses declared architecture rather than 27B filename guesses',t=>{
  const directory=temporary(t),path=join(directory,'KATCoder2.5.gguf')
  gguf(path,[['general.architecture','deepseek2'],['deepseek2.block_count',12],['deepseek2.embedding_length',512],['deepseek2.attention.head_count',8],['deepseek2.attention.head_count_kv',2],['deepseek2.attention.key_length',64],['deepseek2.context_length',65536]])
  const r=estimate({id:'katcoder25',engine:'llama.cpp',sourcePath:path,options:{'ctx-size':4194304,parallel:2}})
  assert.equal(r.architecture,'deepseek2');assert.equal(r.context.fullAttentionLayers,12);assert.equal(r.context.logicalTokens,4194304)
  assert.equal(r.context.engineLimitTokens,null)
  assert.equal(r.context.gdnLayers,0)
  assert.equal(r.breakdown.deviceKVBytes,null)
  assert.equal(r.totals.complete,false)
  assert.ok(r.warnings.some(s=>s.includes('latent attention')))
})

test('bounded GGUF parser rejects declared huge metadata arrays and tensor inventories',t=>{
  const directory=temporary(t),arrayPath=join(directory,'array.gguf')
  const badArray=Buffer.concat([u32(8),u64(RESOURCE_LIMITS.arrayElements+1)])
  gguf(arrayPath,[['tokenizer.ggml.tokens',badArray,9]],[])
  assert.match(inspectResourceMetadata(arrayPath).error,/array.*bound/)
  const countPath=join(directory,'count.gguf');writeFileSync(countPath,Buffer.concat([Buffer.from('GGUF'),u32(3),u64(RESOURCE_LIMITS.records+1),u64(0)]))
  assert.match(inspectResourceMetadata(countPath).error,/tensors.*bound/)
})

test('planned enabled models and resident active snapshots aggregate independently',()=>{
  const a=model({id:'a',status:'running',loadedOptions:{...model().options,'max-concurrency':1}});a.options['max-concurrency']=2
  const b=model({id:'b',status:'stopped'}),disabled=model({id:'disabled',enabled:false,status:'running'})
  const result=estimateResources({models:[a,b,disabled],hardware})
  assert.deepEqual(result.planned.modelIds,['a','b'])
  assert.deepEqual(result.active.modelIds,['a','disabled'])
  assert.equal(result.models[0].context.concurrency,2)
  assert.equal(result.models[0].activeResources.context.concurrency,1)
  assert.equal(result.planned.physicalBytes,result.models[0].totals.physicalBytes+result.models[1].totals.physicalBytes)
  assert.equal(result.active.physicalBytes,result.models[0].activeResources.totals.physicalBytes+result.models[2].activeResources.totals.physicalBytes)
  assert.equal(result.hardware.physicalCapacityBytes,121*GiB)
  assert.equal(result.hardware.cuda.totalBytes,121*GiB)
  assert.equal(result.hardware.cuda.overlapsSystemMemory,true)
  assert.equal(result.capacity.projectedUsedBytes,result.hardware.systemUsedBytes+result.capacity.additionalPlannedBytes)
  for(const aggregate of [result.active,result.planned])assert.equal(aggregate.physicalBytes,aggregate.deviceBytes+aggregate.hostBytes)
})

test('OS usage includes resident allocations and is never summed with CUDA usage',()=>{
  const a=model({status:'running'}),result=estimateResources({models:[a],hardware})
  assert.equal(result.capacity.additionalPlannedBytes,0)
  assert.equal(result.capacity.projectedUsedBytes,21*GiB)
  assert.equal(result.hardware.cuda.usedBytes,11*GiB)
  assert.equal(result.capacity.physicalCapacityBytes,121*GiB)
})

test('native summary measurements are active-only and do not become disk-size occupancy claims',()=>{
  const m=model({status:'running',resourceEstimates:{weightsBytes:1024,workspaceBytes:100,otherDeviceBytes:0,otherHostBytes:0},memorySummary:{
    weights:{capacity_bytes:2048},sequence:{capacity_bytes:10000000},workspace:{capacity_bytes:8192},cuda_graph_measured_bytes:4096,
    kvmem:{host_payload_bytes:1234,checkpoint_bytes:256,transfer_staging_bytes:512,statistics_bytes:128,statistics_staging_bytes:64},
  }})
  const r=estimate(m),a=r.activeResources
  assert.equal(r.breakdown.weightsBytes,1024)
  assert.equal(r.breakdown.hostKVBytes,MiB)
  assert.equal(a.breakdown.weightsBytes,2048)
  assert.equal(a.breakdown.workspaceBytes,8192)
  assert.equal(a.breakdown.cudaGraphBytes,4096)
  assert.equal(a.breakdown.hostKVBytes,1234)
  assert.equal(a.components.find(c=>c.key==='weightsBytes').fidelity,'measured')
  assert.equal(a.totals.deviceBytes,2048+10000000+8192+4096)
  assert.equal(a.totals.hostBytes,1234+256+512+128+64)
})

test('bounded startup-log parser distinguishes rounded measurements and latest load',()=>{
  const result=parseResourceLogs(['device 0 | weights 90 GiB | state 2 GiB | workspace 1 GiB','启动 ninfer-serve model.ninfer',
    'device 0 | weights 9.5 GiB | state 3 GiB | workspace 256 MiB',
    'memory ledger | CUDA graphs 480 MiB allowed, 121 MiB used','capacity | KV 81,920 tokens, INT8'])
  assert.equal(result.weightsBytes,9.5*GiB)
  assert.equal(result.cudaGraphBytes,121*MiB)
  assert.equal(result.cudaGraphAllowanceBytes,480*MiB)
  assert.equal(result.devicePoolTokens,81920)
  assert.equal(result.fidelity,'rounded-measurement')
  assert.deepEqual(parseResourceLogs(['device 0 | weights 1 GiB | state 2 GiB | workspace 3 GiB',...Array(RESOURCE_LIMITS.logLines).fill('x')]),{})
  assert.deepEqual(parseResourceLogs('x'.repeat(RESOURCE_LIMITS.logBytes+100)),{})
})

test('unknown geometry stays incomplete even when a weight size was supplied',()=>{
  const r=estimateResources({models:[{id:'unknown',resourceEstimates:{weightsBytes:1234}}],hardware})
  assert.equal(r.models[0].breakdown.deviceKVBytes,null)
  assert.equal(r.planned.complete,false)
  assert.ok(r.planned.unknownComponents.includes('deviceKVBytes'))
  assert.ok(r.warnings.length)
  assert.doesNotThrow(()=>JSON.stringify(r))
})

test('overflow or nonsensical dimensions return a partial estimate without unsafe numbers',()=>{
  const r=estimate(model({modelConfig:{...config,head_dim:Number.MAX_SAFE_INTEGER,num_key_value_heads:Number.MAX_SAFE_INTEGER},options:{...model().options,'kv-dtype':'bf16'}}))
  assert.equal(r.totals.complete,false)
  assert.ok(r.warnings.some(s=>s.includes('safe integer')))
  assert.doesNotThrow(()=>JSON.stringify(r))
})
