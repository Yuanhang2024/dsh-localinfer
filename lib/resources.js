import { openSync, readSync, closeSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { freemem, totalmem } from 'node:os'
import { DEFAULT_OPTIONS } from './config.js'
import { memoryKindFor } from './hardware.js'
import { deviceBudget, deviceBudgetInput } from './device-budget.js'

/**
 * Offline resource planning for Ninfer / llama.cpp. All sizes are bytes.
 *
 * estimateResources({ models, hardware, settings }) is synchronous and JSON-serializable.
 * Models are config/status rows; enabled defaults to true. Resident states are running,
 * starting, stopping, loading, ready, or active:true. Pass loadedModel / loadedOptions
 * to distinguish a running configuration from edits awaiting restart.
 *
 * row.breakdown / row.totals describe the saved plan. row.activeResources describes the
 * loaded snapshot, with optional row.memorySummary (native MemorySummary JSON),
 * row.resourceMeasurements (explicit component byte measurements), and row.logs.
 * Aggregates .planned and .active each contain modelIds, count, breakdown, components,
 * deviceBytes, hostBytes, physicalBytes, complete, and unknownComponents.
 *
 * Components are disjoint: weights, deviceKV, gdnState, workspace, hostKV, cudaGraph,
 * other. `other` includes fixed draft state, host checkpoint images, staging, statistics,
 * host weights and runtime allowance; .details exposes these subdivisions. A null
 * component means unknown; numeric totals then are known lower bounds (complete:false).
 * Plan hostKV is the archive capacity ceiling, NOT allocated occupancy. .observed holds
 * runtime gauges separately. OS usage already contains resident allocations; it is never
 * added to active estimates or to GPU usage. Only confirmed unified-memory devices share
 * physicalCapacityBytes with the host. Independent device capacities are never pooled.
 *
 * Formula authorities (local engine source, not measured occupancy):
 * core/paged_kv_storage.h; models/qwen3_5/program/planning/startup.cpp;
 * core/linear_attention_state.cpp; core/gdn_replay_records.cpp;
 * models/qwen3_5/state/state_image.cpp; program/storage/kvmem_window.cpp.
 * Workspace / driver overhead remain explicitly labeled estimates until engine gauges
 * are supplied. No allocation probe, model payload read, network call or GPU work occurs.
 */
export const RESOURCE_SHORTCUTS = Object.freeze({
  context: Object.freeze([131072, 262144, 1048576, 4194304]),
  concurrency: Object.freeze([1, 2, 4, 8]),
})
export const RESOURCE_LIMITS = Object.freeze({ directoryBytes:32*1024*1024, metadataBytes:32*1024*1024,
  records:200000, files:1024, arrayElements:2000000, stringBytes:1024*1024, logBytes:256*1024, logLines:700 })
const MiB=1024**2, GiB=1024**3, PAGE=64, MAX=Number.MAX_SAFE_INTEGER
const MAGIC=Buffer.from([78,73,78,70,69,82,0,3])
const KEYS=['weightsBytes','deviceKVBytes','gdnStateBytes','workspaceBytes','hostKVBytes','cudaGraphBytes','otherBytes']
const LABELS=['Model weights','Device KV pool','GDN state','Workspace','Host KV budget','CUDA Graph allowance','Other state / host / runtime']
const cache=new Map()
const obj=v=>v!==null&&typeof v==='object'&&!Array.isArray(v)
const number=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<=MAX?v:null
const first=(...values)=>values.find(v=>v!==null&&v!==undefined)
const numeric=(...values)=>first(...values.map(number))??null
const integer=(v,fallback=0)=>Number.isSafeInteger(Number(v))&&Number(v)>=0?Number(v):fallback
const align=(n,a=256)=>Math.ceil(n/a)*a
const plus=(...values)=>{const n=values.reduce((a,v)=>a+v,0);if(!Number.isSafeInteger(n)||n<0)throw new Error('resource arithmetic exceeds safe integer range');return n}
const mul=(...values)=>{const n=values.reduce((a,v)=>a*v,1);if(!Number.isSafeInteger(n)||n<0)throw new Error('resource arithmetic exceeds safe integer range');return n}
const sumKnown=values=>values.reduce((a,v)=>a+(number(v)??0),0)
const safeError=error=>String(error?.message??error).slice(0,250)
function checkCount(v,max,label){if(!Number.isSafeInteger(v)||v<0||v>max)throw new Error(`${label} exceeds parser bound`);return v}
function readExact(fd,size,position){const out=Buffer.alloc(size);if(readSync(fd,out,0,size,position)!==size)throw new Error('incomplete metadata');return out}
function refs(value,output,depth=0,budget={left:RESOURCE_LIMITS.records}){
  if(depth>12||--budget.left<0)throw new Error('binding references exceed parser bound')
  if(!obj(value))return
  if(typeof value.object==='string')output.add(value.object)
  if(Array.isArray(value.parts)){checkCount(value.parts.length,RESOURCE_LIMITS.records,'binding parts');for(const part of value.parts)refs(part,output,depth+1,budget)}
  if(obj(value.auxiliaries))for(const auxiliary of Object.values(value.auxiliaries))refs(auxiliary,output,depth+1,budget)
}
function parseNinfer(fd,path,stat){
  if(stat.size<32)throw new Error('incomplete Ninfer header')
  const head=readExact(fd,32,0)
  if(!head.subarray(0,8).equals(MAGIC))throw new Error('requires Ninfer v3 directory')
  const size=Number(head.readBigUInt64LE(8))
  if(!Number.isSafeInteger(size)||size<=0||size>RESOURCE_LIMITS.directoryBytes||size>stat.size-32)throw new Error('Ninfer directory exceeds parser bound or is incomplete')
  const d=JSON.parse(readExact(fd,size,32).toString('utf8'))
  if(!obj(d.components?.text)||!Array.isArray(d.objects)||!obj(d.bindings)||!Array.isArray(d.files)||!d.files.length)throw new Error('missing Ninfer text directory')
  checkCount(d.objects.length,RESOURCE_LIMITS.records,'objects');checkCount(Object.keys(d.bindings).length,RESOURCE_LIMITS.records,'bindings');checkCount(d.files.length,RESOURCE_LIMITS.files,'files')
  if(d.uses!==undefined&&(!Array.isArray(d.uses)||d.uses.length>RESOURCE_LIMITS.records))throw new Error('uses exceed parser bound')
  let diskBytes=0,payloadBytes=0
  for(const [i,file] of d.files.entries()){
    if(!Number.isSafeInteger(file.payload_bytes)||file.payload_bytes<=0)throw new Error('invalid artifact payload size')
    if(i&&(typeof file.path!=='string'||basename(file.path)!==file.path||['.','..'].includes(file.path)))throw new Error('invalid artifact shard path')
    const s=i?statSync(join(dirname(path),file.path)):stat
    const offset=i?4096:align(32+size,4096)
    if(!s.isFile()||s.size!==plus(offset,file.payload_bytes))throw new Error('incomplete artifact shard')
    diskBytes=plus(diskBytes,s.size);payloadBytes=plus(payloadBytes,file.payload_bytes)
  }
  const ids=new Set();let end=0
  for(const item of d.objects){
    if(typeof item.id!=='string'||ids.has(item.id)||!Number.isSafeInteger(item.offset)||item.offset<end||!Number.isSafeInteger(item.bytes)||item.bytes<=0||plus(item.offset,item.bytes)>payloadBytes)throw new Error('invalid artifact object geometry')
    ids.add(item.id);end=item.offset+item.bytes
  }
  return {format:'ninfer',diskBytes,payloadBytes,config:d.components.text.config??{},components:d.components,directory:d,source:'ninfer-v3-directory',fidelity:'metadata'}
}
// GGUF is parsed from a bounded prefix. Large tokenizer arrays are skipped without creating
// JS strings/arrays. Tensor payload is never read; only tensor headers and packed types count.
const GGUF_TYPES={0:[1,4],1:[1,2],2:[32,18],3:[32,20],6:[32,22],7:[32,24],8:[32,34],9:[32,40],10:[256,84],11:[256,110],12:[256,144],13:[256,176],14:[256,210],15:[256,292],16:[256,66],17:[256,74],18:[256,98],19:[256,50],20:[32,18],21:[256,110],22:[256,82],23:[256,136],24:[1,1],25:[1,2],26:[1,4],27:[1,8],28:[1,8],29:[256,56],30:[1,2],34:[256,54],35:[256,66]}
function parseGguf(fd,stat){
  const b=Buffer.alloc(Math.min(stat.size,RESOURCE_LIMITS.metadataBytes));let at=0
  const take=(n,read=true)=>{if(!Number.isSafeInteger(n)||n<0||at+n>b.length)throw new Error('GGUF metadata exceeds parser bound or is incomplete');const p=at;if(read&&n&&readSync(fd,b,p,n,p)!==n)throw new Error('incomplete GGUF metadata');at+=n;return p}
  const u32=()=>b.readUInt32LE(take(4))
  const u64=()=>{const n=Number(b.readBigUInt64LE(take(8)));if(!Number.isSafeInteger(n))throw new Error('GGUF integer exceeds safe range');return n}
  const str=(keep=true)=>{const n=u64();if(keep&&n>RESOURCE_LIMITS.stringBytes)throw new Error('GGUF string exceeds parser bound');const p=take(n,keep);if(keep)return b.toString('utf8',p,p+n)}
  const scalar=(type,keep=true,depth=0)=>{
    if(depth>2)throw new Error('nested GGUF arrays exceed parser bound')
    if(type===8)return str(keep)
    if(type===9){const kind=u32(),count=checkCount(u64(),RESOURCE_LIMITS.arrayElements,'GGUF array');if(kind===9)throw new Error('nested GGUF array');const widths={0:1,1:1,2:2,3:2,4:4,5:4,6:4,7:1,10:8,11:8,12:8};if(kind!==8){if(!widths[kind])throw new Error('unknown GGUF array type');take(mul(widths[kind],count),false);return undefined}for(let i=0;i<count;i++)str(false);return undefined}
    const widths={0:1,1:1,2:2,3:2,4:4,5:4,6:4,7:1,10:8,11:8,12:8};const p=take(widths[type]??NaN);if(!keep)return
    if(type===0||type===7)return b.readUInt8(p)
    if(type===1)return b.readInt8(p)
    if(type===2)return b.readUInt16LE(p)
    if(type===3)return b.readInt16LE(p)
    if(type===4)return b.readUInt32LE(p)
    if(type===5)return b.readInt32LE(p)
    if(type===6)return b.readFloatLE(p)
    if(type===10)return Number(b.readBigUInt64LE(p))
    if(type===11)return Number(b.readBigInt64LE(p))
    return b.readDoubleLE(p)
  }
  if(b.toString('ascii',take(4),4)!=='GGUF')throw new Error('invalid GGUF magic')
  const version=u32();if(version!==2&&version!==3)throw new Error('unsupported GGUF version')
  const tensorCount=checkCount(u64(),RESOURCE_LIMITS.records,'GGUF tensors'),metadataCount=checkCount(u64(),RESOURCE_LIMITS.records,'GGUF metadata')
  const metadata=Object.create(null)
  for(let i=0;i<metadataCount;i++){
    const key=str(),type=u32(),keep=!key.startsWith('tokenizer.')
    const value=scalar(type,keep)
    if(keep&&value!==undefined)metadata[key]=value
  }
  const tensors=[];let tensorBytes=0,packedKnown=true
  for(let i=0;i<tensorCount;i++){
    const name=str(),rank=checkCount(u32(),8,'GGUF tensor rank');if(!rank)throw new Error('invalid GGUF tensor rank')
    const shape=[];for(let j=0;j<rank;j++){const n=u64();if(!n)throw new Error('invalid GGUF dimension');shape.push(n)}
    const type=u32(),offset=u64(),geometry=GGUF_TYPES[type]
    let bytes=null
    if(geometry&&shape[0]%geometry[0]===0)bytes=mul(...shape)/geometry[0]*geometry[1]
    if(!Number.isSafeInteger(bytes)||bytes<0){bytes=null;packedKnown=false}else tensorBytes=plus(tensorBytes,bytes)
    tensors.push({name,shape,type,offset,bytes})
  }
  const alignment=integer(metadata['general.alignment'],32)
  if(!alignment||alignment>1048576||(alignment&(alignment-1)))throw new Error('invalid GGUF alignment')
  const dataOffset=align(at,alignment)
  const sorted=[...tensors].sort((a,c)=>a.offset-c.offset)
  for(let i=0;i<sorted.length;i++){
    const t=sorted[i],available=(i+1<sorted.length?sorted[i+1].offset:stat.size-dataOffset)-t.offset
    if(available<0||dataOffset+t.offset>stat.size||(t.bytes!==null&&t.bytes>available))throw new Error('GGUF tensor exceeds file bounds')
    if(t.bytes===null)t.upperBoundBytes=available
  }
  const arch=metadata['general.architecture']??'unknown',get=key=>metadata[`${arch}.${key}`]
  const layers=get('block_count'),heads=get('attention.head_count'),hidden=get('embedding_length')
  const config={architectures:[arch],model_type:arch,num_hidden_layers:layers,hidden_size:hidden,
    max_position_embeddings:get('context_length'),num_attention_heads:heads,num_key_value_heads:get('attention.head_count_kv')??heads,
    head_dim:get('attention.key_length')??(hidden&&heads?hidden/heads:undefined),value_head_dim:get('attention.value_length'),
    full_attention_interval:get('full_attention_interval'),intermediate_size:get('feed_forward_length'),
    num_experts:get('expert_count'),num_experts_per_tok:get('expert_used_count'),
    linear_num_key_heads:get('ssm.group_count'),linear_key_head_dim:get('ssm.state_size'),
    linear_num_value_heads:get('ssm.time_step_rank'),linear_conv_kernel_dim:get('ssm.conv_kernel')}
  const inner=get('ssm.inner_size')
  if(inner&&config.linear_num_value_heads)config.linear_value_head_dim=inner/config.linear_num_value_heads
  return {format:'gguf',diskBytes:stat.size,payloadBytes:Math.max(0,stat.size-dataOffset),tensorBytes:packedKnown?tensorBytes:null,
    tensors,metadata,config,components:{},source:'gguf-metadata-and-tensor-directory',fidelity:'metadata',splitCount:integer(metadata['split.count'],1)}
}
/** Strictly bounded, cached local metadata inspection; unavailable returns an error, never throws. */
export function inspectResourceMetadata(path){
  if(typeof path!=='string'||!path||path.includes('\0'))return {available:false,error:'no local model path'}
  let fd
  try{
    const absolute=resolve(path),s=statSync(absolute);if(!s.isFile())throw new Error('model path is not a file')
    const key=`${absolute}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`
    if(cache.has(key))return cache.get(key)
    fd=openSync(absolute,'r');const magic=readExact(fd,Math.min(8,s.size),0)
    const info=magic.subarray(0,8).equals(MAGIC)?parseNinfer(fd,absolute,s):magic.subarray(0,4).toString()==='GGUF'?parseGguf(fd,s):{format:'unknown',diskBytes:s.size,error:'unrecognized model container'}
    const out={available:!info.error,...info};cache.set(key,out);if(cache.size>128)cache.delete(cache.keys().next().value)
    return out
  }catch(error){return {available:false,error:safeError(error)}}finally{if(fd!==undefined)closeSync(fd)}
}
/** Closed Ninfer packed K+V payload, including scale planes, per token / KV head. */
export function kvBytesPerTokenHead(dtype,headDim=256){
  const name=String(dtype??'bf16').toLowerCase()
  if(['bf16','fp16','f16','bfloat16'].includes(name))return Number.isSafeInteger(headDim)&&headDim>0?headDim*4:null
  if(headDim!==256)return null
  return ({int8:528,'int8-g64':528,fp8:516,nvfp4:288,k8v4:402,rk8v4:408,rk4v4:280,'rk4v4-e8':280,'rk2v4-e8':216})[name]??null
}
function llamaVectorBytes(dtype,dim){
  const geometry=({f16:[1,2],fp16:[1,2],bf16:[1,2],f32:[1,4],q8_0:[32,34],q4_0:[32,18],q4_1:[32,20],q5_0:[32,22],q5_1:[32,24],iq4_nl:[32,18]})[String(dtype??'f16').toLowerCase()]
  return geometry&&dim%geometry[0]===0?dim/geometry[0]*geometry[1]:null
}
function fallbackConfig(model){
  const name=`${model.id??''} ${model.name??''} ${model.artifactPath??''} ${model.sourcePath??''}`
  // A machine-specific alias or quantization label alone does not identify a 27B layout.
  if(!/(?:qwen3[._-]?[568]|bonsai).*?[^0-9]27b(?![a-z0-9])/i.test(name))return null
  return {architectures:['Qwen3_5ForCausalLM'],model_type:'qwen3_5_text',hidden_size:5120,vocab_size:248320,num_hidden_layers:64,
    max_position_embeddings:262144,full_attention_interval:4,num_attention_heads:24,num_key_value_heads:4,head_dim:256,
    linear_num_key_heads:16,linear_key_head_dim:128,linear_num_value_heads:48,linear_value_head_dim:128,linear_conv_kernel_dim:4,intermediate_size:17408}
}
function configFor(model,metadata){
  let config=first(model.modelConfig,model.architectureConfig,model.artifact?.config,model.metadata?.config,metadata?.config)
  if(config?.text_config)config=config.text_config
  if(obj(config)&&Object.keys(config).length)return {config,source:metadata?.config===config?metadata.source:'provided-model-config',fallback:false}
  const fallback=fallbackConfig(model)
  return {config:fallback??{},source:fallback?'known-27b-layout-assumption':'unknown',fallback:!!fallback}
}
function transcodedBytes(record,bits){
  if(!/^row_split/.test(record.layout??'')||!Array.isArray(record.shape)||record.shape.length!==2)return null
  if(record.format===`q${bits}_g64_fp16`)return record.bytes
  if(record.format!=='q8_g32_fp16')return null
  const [rows,columns]=record.shape,groups=align(columns,128)/64
  return plus(align(mul(rows,groups,32)),align(mul(rows,groups,bits===6?16:0)),mul(rows,groups,2))
}
function selectedWeights(metadata,options,engine){
  if(metadata?.format==='ninfer'){
    const d=metadata.directory,device=new Set(),host=new Set(),selected=new Set(),transcodes=new Map(),spec=String(options.spec??'')
    const optimized=spec&&options['proposal-head']!=='full'&&obj(d.components.text.proposal)
    for(const [name,binding] of Object.entries(d.bindings)){
      const prefix=name.split('/')[0]
      if(prefix==='text'||prefix===spec||prefix==='proposal'&&optimized){
        selected.add(name);refs(binding,device)
        let bits=name==='text/token_embedding'?(options['embedding-q4']?4:options['embedding-q6']?6:0):name==='text/output_head'?(options['lm-head-q4']?4:options['lm-head-q6']?6:0):0
        if(prefix==='mtp'&&spec==='mtp'&&options['mtp-experts-q4']&&/\/experts\//.test(name))bits=/\/down$/.test(name)?6:4
        if(bits){const objects=new Set();refs(binding,objects);for(const id of objects){if(transcodes.has(id)&&transcodes.get(id)!==bits)return {deviceBytes:null,hostBytes:null,source:'conflicting-storage-trades',fidelity:'unknown'};transcodes.set(id,bits)}}
      }
      else if(prefix==='vision'&&options.vision){selected.add(name);refs(binding,['cpu','overlay'].includes(options['vision-residency'])?host:device)}
    }
    for(const use of d.uses??[])if(selected.has(use.parameter)&&(!use.input||['text',spec,'proposal',...(options.vision?['vision']:[])].includes(use.input.split('/')[0]))){
      const placement=use.parameter.startsWith('vision/')&&options['vision-residency']==='cpu'?host:device
      for(const [role,binding] of Object.entries(use.auxiliaries??{}))if(role==='hadamard_signs'||role==='input_columns')refs(binding,placement)
    }
    // CPU values can alias objects already uploaded; these tiny owning tables are covered by other.
    let deviceBytes=0,hostBytes=0,storedTensorBytes=0
    for(const record of d.objects){
      if(record.kind!=='tensor')continue
      storedTensorBytes=plus(storedTensorBytes,record.bytes)
      if(device.has(record.id)){
        const bytes=transcodes.has(record.id)?transcodedBytes(record,transcodes.get(record.id)):record.bytes
        if(bytes===null)return {deviceBytes:null,hostBytes:null,source:'unsupported-storage-trade-needs-engine-validation',fidelity:'unknown'}
        deviceBytes=plus(align(deviceBytes),bytes);device.delete(record.id)
      }
      else if(host.has(record.id)){hostBytes=plus(align(hostBytes),record.bytes)}
      host.delete(record.id)
    }
    if(device.size||host.size)return {deviceBytes:null,hostBytes:null,source:'unresolved-artifact-binding',fidelity:'unknown'}
    return {deviceBytes,hostBytes,storedTensorBytes,source:'selected-unique-artifact-tensors',fidelity:'estimated-layout'}
  }
  if(metadata?.format==='gguf'){
    if(metadata.splitCount>1)return {deviceBytes:null,hostBytes:null,source:'split-gguf-needs-all-shards',fidelity:'unknown'}
    const layers=integer(metadata.config.num_hidden_layers),ngl=first(options['n-gpu-layers'],options['gpu-layers'],options.ngl,-1)
    let deviceBytes=0,hostBytes=0,upper=false
    for(const tensor of metadata.tensors){
      const match=/^blk\.(\d+)\./.exec(tensor.name)
      const gpu=Number(ngl)<0||Number(ngl)>layers||Number(ngl)>0&&match&&Number(match[1])>=Math.max(0,layers-Number(ngl))
      const bytes=first(tensor.bytes,tensor.upperBoundBytes)
      if(bytes===null||bytes===undefined)return {deviceBytes:null,hostBytes:null,source:'unknown-gguf-tensor-size',fidelity:'unknown'}
      upper||=tensor.bytes===null
      if(gpu)deviceBytes=plus(deviceBytes,bytes);else hostBytes=plus(hostBytes,bytes)
    }
    return {deviceBytes,hostBytes,source:upper?'gguf-tensor-span-upper-bound':'gguf-packed-tensors',fidelity:'estimate',assumption:engine==='ninfer'?'GGUF source tensors are a conversion estimate; Ninfer upload layout requires the converted artifact.':'GGUF offload follows the planned layer count. Mapped file pages are counted once.'}
  }
  return {deviceBytes:null,hostBytes:null,source:'missing-tensor-directory',fidelity:'unknown'}
}
function parseByteUnit(value,unit){const n=Number(String(value).replaceAll(',',''));const factor=({B:1,KiB:1024,MiB,GiB,TiB:1024**4,KB:1000,MB:1e6,GB:1e9,TB:1e12})[unit];return number(Math.round(n*factor))}
/** Parse only bounded engine memory log lines; values are rounded log measurements. */
export function parseResourceLogs(input){
  let text=typeof input==='string'?input:''
  if (Array.isArray(input)) {
    // Never join the whole 700 × 16 KiB ring only to discard its prefix.
    const tail = []
    let left = RESOURCE_LIMITS.logBytes
    for (let i=input.length-1; i>=0 && tail.length<RESOURCE_LIMITS.logLines && left>0; i--) {
      const item = input[i]
      const line = (typeof item==='string'?item:typeof item?.message==='string'?item.message:'').slice(-Math.min(left,16384))
      tail.push(line)
      left -= line.length + 1
    }
    text = tail.reverse().join('\n')
  }
  text=text.slice(-RESOURCE_LIMITS.logBytes);let out={}
  const amount='([0-9][0-9,.]*)\\s*(B|KiB|MiB|GiB|TiB|KB|MB|GB|TB)'
  for(const line of text.split(/\r?\n/).slice(-RESOURCE_LIMITS.logLines)){
    if(/启动\s+.*(?:ninfer|llama).*serve|loading model\b/i.test(line))out={}
    const device=new RegExp(`device\\s+0\\s*\\|\\s*weights\\s+${amount}\\s*\\|\\s*state\\s+${amount}\\s*\\|\\s*workspace\\s+${amount}`,'i').exec(line)
    if(device){out.weightsBytes=parseByteUnit(device[1],device[2]);out.sequenceBytes=parseByteUnit(device[3],device[4]);out.workspaceBytes=parseByteUnit(device[5],device[6])}
    const graphs=new RegExp(`CUDA graphs\\s+${amount}\\s+allowed,\\s*${amount}\\s+used`,'i').exec(line)
    if(graphs){out.cudaGraphAllowanceBytes=parseByteUnit(graphs[1],graphs[2]);out.cudaGraphBytes=parseByteUnit(graphs[3],graphs[4])}
    const capacity=/capacity\s*\|\s*KV\s+([\d,]+)\s+tokens/i.exec(line)
    if(capacity)out.devicePoolTokens=number(Number(capacity[1].replaceAll(',','')))
  }
  return Object.keys(out).length?{...out,source:'engine-log-rounded',fidelity:'rounded-measurement'}:{}
}
const logReadings = new WeakMap()
function logMeasurements(logs,cursor) {
  if (!Array.isArray(logs) || !Number.isSafeInteger(cursor)) return parseResourceLogs(logs)
  const previous = logReadings.get(logs)
  if (previous?.cursor === cursor) return previous.value
  const value = parseResourceLogs(logs)
  logReadings.set(logs,{cursor,value})
  return value
}
function measurementsFor(model,cursor){
  const log=logMeasurements(model.logs??model.runtime?.logs,cursor)
  const m=model.memorySummary??model.runtime?.memorySummary??model.metrics?.memorySummary??{}
  const explicit=model.resourceMeasurements??model.runtime?.resourceMeasurements??{}
  const get=(camel,snake)=>numeric(explicit[camel],m[snake],m[camel],log[camel])
  const out={...log,source:Object.keys(explicit).length?'runtime-measurement':Object.keys(m).length?'engine-memory-summary':log.source,
    weightsBytes:numeric(explicit.weightsBytes,m.weights?.capacity_bytes,m.weights?.capacityBytes,log.weightsBytes),
    sequenceBytes:numeric(explicit.sequenceBytes,m.sequence?.capacity_bytes,m.sequence?.capacityBytes,log.sequenceBytes),
    workspaceBytes:numeric(explicit.workspaceBytes,m.workspace?.capacity_bytes,m.workspace?.capacityBytes,log.workspaceBytes),
    cudaGraphBytes:get('cudaGraphBytes','cuda_graph_measured_bytes'),deviceKVBytes:get('deviceKVBytes','kv_payload_bytes'),
    deviceBytes:get('deviceBytes','device_bytes'),hostBytes:get('hostBytes','host_bytes'),kvmem:model.load?.kvmem??m.kvmem??model.runtimeStats?.kvmem??null}
  for(const key of ['gdnStateBytes','hostKVBytes','otherBytes'])out[key]=number(explicit[key])
  const k=out.kvmem
  if(k)out.hostKVBytes=numeric(explicit.hostKVBytes,k.host_payload_bytes)
  out.fidelity=out.source==='engine-log-rounded'?'rounded-measurement':out.source?'measured':'unknown'
  return out
}
function component(key,bytes,deviceBytes,hostBytes,fidelity,source,assumptions=[]){return {key,label:LABELS[KEYS.indexOf(key)],bytes,deviceBytes,hostBytes,fidelity,source,assumptions}}
function finish(components){
  const breakdown=Object.fromEntries(components.map(c=>[c.key,c.bytes])),unknownComponents=components.filter(c=>c.bytes===null).map(c=>c.key)
  const deviceBytes=sumKnown(components.map(c=>c.deviceBytes)),hostBytes=sumKnown(components.map(c=>c.hostBytes))
  return {breakdown,components,totals:{deviceBytes,hostBytes,physicalBytes:deviceBytes+hostBytes,complete:!unknownComponents.length,unknownComponents,lowerBound:!!unknownComponents.length}}
}
function engineFor(model){const engine=first(typeof model.engine==='string'?model.engine:model.engine?.id,model.backend,model.engineType,'ninfer');return /llama/i.test(engine)?'llama.cpp':String(engine)}
function effectiveOptions(defaults,model){
  const options={...defaults,...model.options},args=Array.isArray(model.extraArgs)?model.extraArgs:[]
  if(args.length>512)throw new Error('extra arguments exceed parser bound')
  const aliases={'-c':'ctx-size','-np':'parallel','-ngl':'n-gpu-layers','-ctk':'cache-type-k','-ctv':'cache-type-v','-dev':'device','-nkvo':'no-kv-offload'}
  const booleans=new Set(['vision','no-context-cache','no-prefix-reuse','use-alt-prefix-caching','no-cuda-graph','no-kv-offload','gdn-state-fp16','kvmem-verify-transfers','embedding-q4','embedding-q6','lm-head-q4','lm-head-q6','mtp-experts-q4','auto-long-anchors'])
  for(let i=0;i<args.length;i++){
    if(typeof args[i]!=='string'||args[i].length>16384)throw new Error('extra argument exceeds parser bound')
    const match=/^--([a-z][a-z0-9-]*)(?:=(.*))?$/.exec(args[i]),key=match?.[1]==='gpu-layers'?'n-gpu-layers':match?.[1]??aliases[args[i]]
    if(!key)continue
    if(booleans.has(key)){options[key]=match?.[2]===undefined||!['false','0'].includes(match[2]);continue}
    const value=match?.[2]??args[i+1]
    if(value===undefined||/^--/.test(value))continue
    if(match?.[2]===undefined)i++
    options[key]=/^-?\d+(?:\.\d+)?$/.test(value)?Number(value):value
  }
  return options
}
function graphAllowance(options,window,concurrency,spec){
  if(options['no-cuda-graph'])return {bytes:0,source:'graphs-disabled',fidelity:'configured'}
  if(number(options['cuda-graph-allowance-mib'])!==null)return {bytes:mul(options['cuda-graph-allowance-mib'],MiB),source:'configured-graph-allowance',fidelity:'configured'}
  if(spec==='dflash2'){
    const ends=[96,511,2047,8191,32767,Math.max(0,window-1)];let total=0,begin=0
    const width=integer(options['draft-tokens'],4)
    for(const preferred of ends){if(begin>=window)break;const end=Math.min(preferred,window-1);if(end<begin)continue;total+=Math.min(window,end+width+1)<=4096?64*MiB:96*MiB;begin=end+1}
    // Ngram runs own a second graph family at its verification width.
    return {bytes:mul(total,concurrency,integer(options['ngram-draft-tokens'])?2:1),source:'ninfer-dflash2-topology-allowance',fidelity:'planned-allowance'}
  }
  return {bytes:mul(spec?192*MiB:24*MiB,concurrency,spec==='mtp'&&options['mtp-policy']==='adaptive'?Math.max(1,integer(options['draft-tokens'],4)-2):1),source:'graph-route-allowance-estimate',fidelity:'estimate'}
}
function estimateOtherBackend(model,{active=false,measurements}={}){
  const engine=engineFor(model),options=model.options??{},provided=model.resourceEstimates??{},observed=active?measurements??measurementsFor(model):{}
  const values=KEYS.map(key=>{
    const measured=active?number(observed[key]):null,value=measured??number(provided[key])
    return component(key,value,key==='hostKVBytes'?0:value,key==='hostKVBytes'?value:0,value===null?'unknown':measured!==null?'measured':'provided-estimate',value===null?'backend-allocation-unreported':measured!==null?observed.source??'runtime-measurement':'provided-estimate')
  })
  const output=finish(values),native=number(model.modelConfig?.max_position_embeddings??model.artifact?.contextWindow??model.contextWindow)
  const logical=number(first(options['max-model-len'],options['context-length'],options['max-context'],options['ctx-size'],native))
  return {...output,id:model.id??null,name:model.name??model.id??'',engine,architecture:model.modelConfig?.architectures?.[0]??model.modelConfig?.model_type??'unknown',diskBytes:number(model.artifact?.bytes??model.bytes),artifact:{format:model.artifact?.format??null,available:model.available??model.artifact?.available??false,diskBytes:number(model.artifact?.bytes??model.bytes),source:'backend-reported-or-local-directory'},context:{logicalTokens:logical,concurrency:integer(first(options['max-running-requests'],options['max-num-seqs'],options.parallel),1),nativeTokens:native,deviceWindowTokens:null,devicePoolTokens:null,devicePoolMode:'backend-managed',selectedTokens:0,reserveTokens:0,pageTokens:null,kvDtype:options['kv-cache-dtype']??null,validation:'engine-required'},details:{},observed,fidelity:output.totals.complete?'provided-component-estimate':'partial-estimate',configSource:'backend-managed',assumptions:['This backend manages its own allocator, KV pool, workspaces and graph cache. Other engines’ formulas are not reused.'],warnings:output.totals.complete?[]:['Backend allocation components are not fully reported; the plan is a known lower bound. Use the separate OS occupancy snapshot for actual machine usage.']}
}
function estimateModel(model,settings,{active=false,hardware,autoLaunch=false,measurements,bound=false}={}){
  if(model.connectMode==='endpoint'||!['ninfer','llama.cpp'].includes(engineFor(model)))return estimateOtherBackend(model,{active,measurements})
  const warnings=[],assumptions=[],engine=engineFor(model)
  // Automatic launches are exact snapshots, not patches over the editor's
  // speculative and KVMem defaults. The CLI represents an explicit pool as text.
  const defaults=autoLaunch?{}:engine==='ninfer'?{...DEFAULT_OPTIONS,...settings.resourceOptions}:{'ctx-size':262144,parallel:1,...settings.llamaResourceOptions}
  const options=effectiveOptions(defaults,model)
  if (engine==='ninfer' && typeof options['kv-capacity']==='string' && /^[1-9]\d*$/.test(options['kv-capacity']) && Number.isSafeInteger(Number(options['kv-capacity']))) options['kv-capacity']=Number(options['kv-capacity'])
  const offload=first(options['n-gpu-layers'],options['gpu-layers'],options.ngl)
  const automatic=offload===undefined||offload==='auto'||Number(offload)<0
  const cpuOnly=engine==='llama.cpp'&&(Number(offload)===0||options.device==='none'||automatic&&!bound&&hardware.cpuOnly!==false)
  const hostCache=cpuOnly||engine==='llama.cpp'&&options['no-kv-offload']===true
  if(cpuOnly){
    options['n-gpu-layers']=0
    assumptions.push('The CPU plan places weights, cache and workspace in host RAM. The runtime determines final residency.')
  }else if(engine==='llama.cpp'&&automatic){
    options['n-gpu-layers']=-1
    assumptions.push('Automatic layer placement is estimated with full offload. The runtime may place some or all layers in host RAM.')
  }
  let metadata=model.resourceMetadata??inspectResourceMetadata(model.artifactPath||model.sourcePath)
  if(!metadata.available&&model.sourcePath&&model.sourcePath!==model.artifactPath){const source=inspectResourceMetadata(model.sourcePath);if(source.available)metadata=source}
  const resolved=configFor(model,metadata),c=resolved.config
  if(!metadata.available&&metadata.error)warnings.push(`Metadata: ${metadata.error}`)
  if(resolved.fallback)assumptions.push('27B architecture dimensions use the known Qwen3.8/Bonsai family layout because local metadata is unavailable.')
  const logical=integer(engine==='llama.cpp'?first(options['ctx-size'],options['max-context'],model.contextWindow):first(options['max-context'],options['ctx-size'],model.contextWindow),262144)
  const concurrency=integer(engine==='llama.cpp'?first(options.parallel,options['max-concurrency']):first(options['max-concurrency'],options.parallel),1)
  const layers=integer(c.num_hidden_layers),types=Array.isArray(c.layer_types)?c.layer_types:null
  if(types&&types.length>RESOURCE_LIMITS.records)throw new Error('layer types exceed parser bound')
  const interval=integer(c.full_attention_interval)
  let full=types?types.filter(v=>v==='full_attention'||v==='attention').length:integer(c.full_attention_layers,-1)
  const hybrid=types?.includes('linear_attention')||!!c.linear_num_key_heads||/qwen3[._]?[56]|qwen35/i.test(c.model_type??'')
  if(full<0)full=layers?(interval?Math.floor(layers/interval):hybrid?-1:layers):-1
  const gdnUnknown=!!hybrid&&!types&&full<0
  const gdn=types?types.filter(v=>v==='linear_attention').length:integer(c.linear_attention_layers,full>=0?layers-full:0)
  const heads=integer(c.num_key_value_heads),dim=integer(c.head_dim),queryHeads=integer(c.num_attention_heads)
  const B=engine==='ninfer'?integer(options['kvmem-budget']):0,R=B?integer(options['kvmem-gen-reserve']):0
  const window=B?plus(B,R):logical,spec=engine==='ninfer'?String(options.spec??''):''
  const pageTokens=engine==='ninfer'?64:256
  let poolTokens,capacityMode
  if(B){poolTokens=mul(concurrency,align(window,PAGE));capacityMode='kvmem-window-per-lane'}
  else if(engine==='llama.cpp'){poolTokens=align(logical,pageTokens);capacityMode='shared-llama-context';assumptions.push('llama.cpp ctx-size is the shared KV pool; per-sequence context may be ctx-size / parallel. The selected engine reports its final slot size.')}
  else if(number(options['kv-capacity'])!==null){poolTokens=align(options['kv-capacity'],PAGE);capacityMode='explicit-shared-pool'}
  else if(options['kv-capacity']==='auto'||options['use-alt-prefix-caching']){poolTokens=align(logical,PAGE);capacityMode='automatic-minimum';assumptions.push('Automatic KV sizing uses the minimum pool here; the engine may spend additional free CUDA memory up to its planner limit.')}
  else {poolTokens=align(logical,PAGE);capacityMode='default-shared-pool'}
  let vector=engine==='ninfer'?kvBytesPerTokenHead(options['kv-dtype'],dim):null
  if(engine==='llama.cpp'){const k=llamaVectorBytes(first(options['cache-type-k'],options.ctk,'f16'),dim),v=llamaVectorBytes(first(options['cache-type-v'],options.ctv,'f16'),integer(c.value_head_dim,dim));if(k!==null&&v!==null)vector=k+v}
  const cacheLayoutUnverified=engine==='llama.cpp'&&(/deepseek|kimi|mla/i.test(`${c.architectures?.[0]} ${c.model_type}`)||!!c.kv_lora_rank||!!c.attention_kv_lora_rank)
  if(cacheLayoutUnverified){vector=null;warnings.push('This architecture may use compressed / latent attention; ordinary K+V geometry is not assumed. Supply a measured cache allocation from the alternate engine.')}
  const perToken=full>=0&&heads&&vector!==null?mul(full,heads,vector):null
  let kv=perToken!==null?mul(poolTokens,perToken):null,backendKV=0
  const draftConfig=metadata.components?.[spec]?.config
  if(spec==='mtp'&&vector!==null&&heads)backendKV=mul(poolTokens+concurrency*align(Math.max(0,integer(options['draft-tokens'],4)-1),PAGE),heads,vector)
  if(spec.startsWith('dflash')&&draftConfig){const fullDraft=(draftConfig.layer_types??[]).filter(v=>v==='full_attention').length;backendKV=mul(poolTokens,fullDraft,integer(draftConfig.num_key_value_heads),integer(draftConfig.head_dim),4)}
  if(kv!==null)kv=plus(kv,backendKV)
  const kh=integer(c.linear_num_key_heads),kd=integer(c.linear_key_head_dim),vh=integer(c.linear_num_value_heads),vd=integer(c.linear_value_head_dim),cw=integer(c.linear_conv_kernel_dim)
  const convChannels=kh&&kd&&vh&&vd?plus(mul(2,kh,kd),mul(vh,vd)):0
  const prefix=engine==='ninfer'&&!B&&!options['no-context-cache']&&!options['no-prefix-reuse']
  const hybridPrefix=prefix&&!!options['use-alt-prefix-caching']
  const stateSlots=concurrency+(prefix?integer(options['device-state-slots'],concurrency+(hybridPrefix?1:0)):0)
  const gdnPerImage=gdnUnknown?null:gdn===0?0:convChannels&&cw>0?mul(gdn,plus(mul(convChannels,cw-1,2),mul(kd,vd,vh,options['gdn-state-fp16']?2:4))):null
  const recurrent=gdnPerImage===null?null:mul(stateSlots,gdnPerImage)
  let draftState=0,draftUnknown=false
  if(spec.startsWith('dflash')){
    const d=draftConfig
    if(d){const local=(d.layer_types??[]).filter(v=>v==='sliding_attention').length;draftState=mul(local,align(integer(d.sliding_window),128),integer(d.num_key_value_heads),integer(d.head_dim),4)}
    else if(resolved.fallback){draftState=5*2048*8*128*4;assumptions.push('DFlash2 local state assumes the known five-layer / 2048-token draft; replace with draft metadata when available.')}
    else {draftUnknown=true;warnings.push('Selected draft configuration is unavailable; local draft state is incomplete.')}
  }
  const hidden=integer(c.hidden_size),vocab=integer(c.vocab_size),chunk=Math.min(window,integer(options['prefill-chunk'],256))
  const image=gdnPerImage===null?null:align(plus(gdnPerImage,hidden*2,draftState))
  let replay=0
  if(spec&&convChannels){const width=Math.max(integer(options['draft-tokens'],4),concurrency>1?Math.min(15,integer(options['ngram-draft-tokens'])):integer(options['ngram-draft-tokens']))+1;replay=mul(gdn,concurrency,width,plus(convChannels*2,kh*kd*2,vh*vd*2,vh*8))}
  const weights=selectedWeights(metadata,options,engine)
  if(metadata.format==='gguf'&&engine==='ninfer'&&spec.startsWith('dflash')){
    weights.sourceTensorBytes=weights.deviceBytes
    weights.deviceBytes=null;weights.fidelity='unknown';weights.source='converted-draft-upload-layout-unavailable'
    warnings.push('Source GGUF does not describe the selected converted draft tensors; uploaded weight total remains unknown until the Ninfer artifact is ready.')
  }
  if(weights.assumption)assumptions.push(weights.assumption)
  const provided=model.resourceEstimates??{}
  const weightBytes=numeric(provided.weightsBytes,cpuOnly?weights.hostBytes:weights.deviceBytes,cpuOnly?null:model.gpuWeightBytes)
  const workspace=numeric(provided.workspaceBytes,settings.workspaceBytes)??align(plus(256*MiB,mul(chunk,Math.max(hidden*8,convChannels*6,integer(c.intermediate_size||c.moe_intermediate_size)*4,1)),vocab*4*concurrency))
  const graph=engine==='ninfer'?graphAllowance(options,window,concurrency,spec):{bytes:cpuOnly||!hardware.cudaReported||options['no-cuda-graph']?0:64*MiB,source:'llama-graph-allowance-estimate',fidelity:'estimate'}
  const graphBytes=numeric(provided.cudaGraphBytes)??graph.bytes
  let hostKV=B?mul(integer(options['kvmem-host-mib']),MiB):prefix?mul(integer(options['host-kv-mib'],8192),MiB):0
  const histories=B?concurrency+integer(options['kvmem-sessions'],4):0
  let hostState=B&&image!==null?mul(image,4,histories):prefix&&image!==null?mul(image,integer(options['host-state-slots'],8)):0
  const hostCacheBudget=prefix&&(number(options['host-cache-mib'])!==null||hybridPrefix)?mul(integer(options['host-cache-mib'],8192),MiB):null
  if(hostCacheBudget!==null){
    if(hybridPrefix){hostKV=hostCacheBudget;hostState=0;assumptions.push('Alternate prefix cache uses one shared Host slab budget for KV and state images; state is included in that budget.')}
    else if(image!==null){
      const privateCount=integer(options['max-private-continuations'],2*concurrency),sharedCount=integer(options['max-shared-prefixes'],Math.max(concurrency,7))
      let anchors=integer(options['max-long-anchors-per-continuation'],options['auto-long-anchors']?4:2)
      const baseImages=(2+anchors)*privateCount+sharedCount,baseState=mul(baseImages,image)
      if(options['auto-long-anchors']&&anchors&&image&&perToken){
        const buybackPages=Math.max(1,Math.floor(image/(perToken*PAGE))),ceiling=Math.max(0,Math.floor(Math.ceil(logical/PAGE)/buybackPages)-2)
        const grown=anchors+Math.floor(Math.max(0,hostCacheBudget/2-baseState)/image/Math.max(1,privateCount))
        anchors=Math.min(Math.max(grown,anchors),Math.max(ceiling,anchors))
      }
      hostState=mul((2+anchors)*privateCount+sharedCount,image)
      if(hostState>hostCacheBudget/2)warnings.push('Configured Host cache budget is too small for the checkpoint inventory; the native planner will validate it.')
      hostKV=Math.max(0,hostCacheBudget-hostState)
    }else {hostKV=hostCacheBudget;hostState=0;warnings.push('Host cache state split requires known state-image geometry.')}
  }
  if(B)assumptions.push('Host checkpoint bound allows four native checkpoint kinds per active/retained history; buffers and archive records grow lazily. Statistics are a logical-ceiling payload estimate; CPU container overhead is covered by the host allowance.')
  const mainHistoryPerToken=perToken===null?null:plus(perToken,spec==='mtp'&&heads&&vector!==null?heads*vector:0)
  const staging=B&&mainHistoryPerToken!==null?mul(align(window,PAGE),mainHistoryPerToken):0
  const disk=B?mul(integer(options['kvmem-disk-mib']),MiB):0
  const diskStaging=disk?plus(mul(staging,2,concurrency),image??0):0
  const statistics=B&&full>=0&&dim&&heads?mul(histories,full,dim,heads,Math.ceil(logical/PAGE)+1,4):0
  const stateHidden=mul(hidden,2,stateSlots)
  const fixedDevice=plus(mul(draftState,stateSlots),replay,stateHidden,mul(Math.ceil(window/pageTokens),concurrency,4,spec==='mtp'?2:1))
  const overhead=numeric(provided.otherDeviceBytes,settings.runtimeOverheadBytes)??(cpuOnly?0:512*MiB)
  const hostOverhead=numeric(provided.otherHostBytes,settings.hostOverheadBytes)??128*MiB
  if(weightBytes===null)warnings.push(`Weight residency is unknown (${weights.source}). The artifact file size alone cannot establish memory use.`)
  if(options.vision&&options['vision-residency']==='cpu')assumptions.push('CPU Vision may expand packed tensors while preparing its host representation; the packed host-weight count requires an engine load measurement for final RAM sizing.')
  const otherDevice=plus(fixedDevice,overhead),otherHost=plus(hostState,staging,diskStaging,statistics,cpuOnly?0:weights.hostBytes??0,hostOverhead)
  const observations=active?measurements??measurementsFor(model):{}
  const choose=(key,fallback)=>active?numeric(observations[key],fallback):fallback
  const finalKV=choose('deviceKVBytes',kv),finalGdn=choose('gdnStateBytes',recurrent),finalWeights=choose('weightsBytes',weightBytes),finalWorkspace=choose('workspaceBytes',workspace),finalGraph=choose('cudaGraphBytes',graphBytes)
  let finalOtherDevice=otherDevice,finalOtherHost=otherHost
  if(active&&observations.sequenceBytes!==null&&observations.sequenceBytes!==undefined){
    const rest=observations.sequenceBytes-sumKnown([finalKV,finalGdn])
    if(rest>=0)finalOtherDevice=plus(rest,overhead)
    else warnings.push('Runtime sequence bytes differ from the component estimate; the measured total remains in observed.sequenceBytes.')
  }
  let finalHost=hostCache?finalKV:hostKV
  if(active&&number(observations.hostKVBytes)!==null){
    finalHost=observations.hostKVBytes
    const k=observations.kvmem
    if(k)finalOtherHost=plus(integer(k.checkpoint_bytes),integer(k.transfer_staging_bytes),integer(k.statistics_bytes),integer(k.statistics_staging_bytes),weights.hostBytes??0,hostOverhead)
  }
  if(number(provided.otherBytes)!==null){finalOtherDevice=provided.otherBytes;finalOtherHost=0;assumptions.push('resourceEstimates.otherBytes overrides the entire other category.')}
  if(active&&number(observations.otherBytes)!==null){finalOtherDevice=observations.otherBytes;finalOtherHost=0;assumptions.push('resourceMeasurements.otherBytes reports the entire other category.')}
  if(cpuOnly){finalOtherHost=plus(finalOtherDevice,finalOtherHost);finalOtherDevice=0}
  const externalEngram=engine==='llama.cpp'&&Boolean(model.engramPath)
  const otherUnknown=(draftUnknown||externalEngram)&&number(provided.otherBytes)===null&&number(observations.otherBytes)===null
  if(externalEngram&&otherUnknown)warnings.push('External Engram residency is unknown and depends on the runtime I/O mode.')
  const observedFidelity=observations.fidelity??'measured'
  const comp=(key,value,device,host,fidelity,source,notes=[])=>component(key,value,cpuOnly?0:device,cpuOnly&&key!=='otherBytes'?value:host,active&&number(observations[key])!==null?observedFidelity:fidelity,active&&number(observations[key])!==null?observations.source:source,notes)
  const output=finish([
    comp('weightsBytes',finalWeights,finalWeights,0,weightBytes===null?'unknown':number(provided.weightsBytes)!==null?'provided-estimate':weights.fidelity,number(provided.weightsBytes)!==null?'provided-weight-estimate':weights.source,['Packed tensor bytes estimate residency. Alignment and transcoding may change the allocation.']),
    hostCache?component('deviceKVBytes',0,0,0,'configured','host-cache-placement'):comp('deviceKVBytes',finalKV,finalKV,0,kv===null?'unknown':engine==='ninfer'?'formula':'estimate',engine==='ninfer'?'native-packed-64-token-pages':'llama-packed-cache-estimate'),
    comp('gdnStateBytes',finalGdn,finalGdn,0,recurrent===null?'unknown':engine==='ninfer'?'formula':'estimate','gdn-convolution-and-recurrent-matrix'),
    comp('workspaceBytes',finalWorkspace,finalWorkspace,0,number(provided.workspaceBytes)!==null?'provided-estimate':'estimate','workspace-allowance',['Execution kernels and bound quantization determine the native workspace; use engine MemorySummary for allocation bytes.']),
    hostCache?comp('hostKVBytes',finalHost,0,finalHost,finalHost===null?'unknown':'estimate','llama-host-cache-estimate'):comp('hostKVBytes',finalHost,0,finalHost,active&&number(observations.hostKVBytes)!==null?'measured':'budget',B?'host-archive-capacity':'native-host-cache-capacity',[hybridPrefix?'Shared Host slab ceiling includes prefix KV and checkpoint images.':B?'Capacity ceiling; archive payload is allocated lazily and excludes checkpoint/state/statistics/staging.':'Native Host KV pool capacity; separate Host state images are included in other.']),
    comp('cudaGraphBytes',finalGraph,finalGraph,0,graph.fidelity,graph.source,['Planning allowance, not measured driver occupancy unless runtime gauge supplied.']),
    comp('otherBytes',otherUnknown?null:plus(finalOtherDevice,finalOtherHost),finalOtherDevice,finalOtherHost,otherUnknown?'partial-estimate':'estimate','fixed-state-staging-and-runtime-allowance'),
  ])
  const native=integer(c.max_position_embeddings,integer(model.contextWindow))||null
  let engineLimit=engine==='ninfer'&&/Qwen3_5|qwen3[._]?[56]|qwen35/.test(`${c.architectures?.[0]} ${c.model_type}`)&&native?native*4:null
  if(engineLimit&&draftConfig?.max_position_embeddings)engineLimit=Math.min(engineLimit,draftConfig.max_position_embeddings*4)
  if(native&&logical>native)warnings.push(`Requested context ${logical} exceeds native trained context ${native}; position extension and quality require engine/model validation.`)
  if(engineLimit&&logical>engineLimit)warnings.push(`Requested context ${logical} exceeds this Ninfer planner's position limit ${engineLimit}; the shortcut is retained for planning and the engine must validate it.`)
  if(B&&(B%64||R%64||B<128||R<64||window<256||window>logical||chunk>R||!hostKV))warnings.push('KVMem B/R alignment or window/prefill relationship requires engine validation.')
  if(engine==='ninfer'&&!B&&(integer(options['kvmem-gen-reserve'])||integer(options['kvmem-host-mib'])))warnings.push('KVMem auxiliary budgets require a nonzero history budget B; this plan still shows the requested native cache geometry.')
  if(engine==='ninfer'&&(concurrency<1||concurrency>8))warnings.push('This Ninfer source supports startup concurrency 1–8; the requested value has not been clamped.')
  const historyBytes=mainHistoryPerToken===null?null:mul(align(logical,PAGE),mainHistoryPerToken,concurrency)
  const hostSufficient=B&&historyBytes!==null?historyBytes<=hostKV+Math.max(0,disk-staging*concurrency):null
  if(hostSufficient===false)warnings.push('Host/SSD history budget cannot cover every lane at the requested logical ceiling; actual legal request histories are checked by engine admission.')
  if(engine!=='ninfer'&&B)warnings.push('KVMem options do not apply to the selected alternate engine.')
  if(metadata.format==='gguf'&&engine==='ninfer')warnings.push('Source GGUF is not a Ninfer upload artifact; conversion may change tensor packing and selected components.')
  if(gdn>0&&engine==='llama.cpp')assumptions.push('Hybrid recurrent state uses the Ninfer GDN geometry as an estimate; llama.cpp recurrent slots and storage must be confirmed by its load report.')
  assumptions.push('Total demand includes each device and host allocation once. Disk storage and reclaimable file-cache copies are excluded.')
  return {...output,id:model.id??null,name:model.name??model.id??'',engine,architecture:c.architectures?.[0]??c.model_type??'unknown',
    diskBytes:numeric(metadata.diskBytes,model.bytes,model.artifact?.bytes),artifact:{format:metadata.format??null,available:metadata.available??false,diskBytes:metadata.diskBytes??null,storedTensorBytes:weights.storedTensorBytes??metadata.tensorBytes??null,sourceTensorBytes:weights.sourceTensorBytes??null,source:metadata.source??null,error:metadata.error??null},
    context:{logicalTokens:logical,concurrency,nativeTokens:native,engineLimitTokens:engineLimit,deviceWindowTokens:window,devicePoolTokens:poolTokens,devicePoolMode:capacityMode,selectedTokens:B,reserveTokens:R,pageTokens,
      kvDtype:engine==='ninfer'?options['kv-dtype']:`${first(options['cache-type-k'],options.ctk,'f16')}/${first(options['cache-type-v'],options.ctv,'f16')}`,bytesPerTokenHead:vector,mainBytesPerToken:perToken,
      fullAttentionLayers:full<0?null:full,gdnLayers:gdn,kvHeads:heads||null,headDim:dim||null,hostHistoryBytesAtLogicalCeiling:historyBytes,
      hostHistoryTokensAtBudget:B&&mainHistoryPerToken?Math.floor(hostKV/(mainHistoryPerToken*PAGE))*PAGE:null,hostAdmissionSufficient:hostSufficient,validation:'engine-required',exceedsNative:!!native&&logical>native,exceedsEngineLimit:!!engineLimit&&logical>engineLimit},
    details:{backendKVBytes:backendKV,gdnBytesPerImage:gdnPerImage,stateSlots,draftStateBytes:mul(draftState,stateSlots),gdnReplayBytes:replay,stateImageBytes:image,hostStateBytes:hostState,hostStagingBytes:staging+diskStaging,hostStatisticsBytes:statistics,hostWeightsBytes:weights.hostBytes??null,otherDeviceBytes:finalOtherDevice,otherHostBytes:finalOtherHost,hostArchiveBudgetBytes:B?hostKV:0,hostCacheBudgetBytes:hostCacheBudget,diskKVCapacityBytes:disk},
    observed:observations,fidelity:output.totals.complete?'estimate-with-component-fidelity':'partial-estimate',configSource:resolved.source,assumptions,warnings}
}
function aggregate(rows){
  const components=KEYS.map(key=>{
    const values=rows.map(r=>r.components.find(c=>c.key===key))
    const missing=values.some(c=>c.bytes===null)
    return component(key,missing?null:sumKnown(values.map(c=>c.bytes)),sumKnown(values.map(c=>c.deviceBytes)),sumKnown(values.map(c=>c.hostBytes)),'aggregate','sum-of-model-allocations')
  })
  const output=finish(components)
  return {modelIds:rows.map(r=>r.id),count:rows.length,...output,...output.totals}
}
function memoryView(totalBytes,freeBytes,usedBytes){
  if(totalBytes!==null){
    if(freeBytes!==null)freeBytes=Math.min(totalBytes,freeBytes)
    if(usedBytes===null&&freeBytes!==null)usedBytes=totalBytes-freeBytes
    if(freeBytes===null&&usedBytes!==null)freeBytes=Math.max(0,totalBytes-usedBytes)
  }
  return {totalBytes,freeBytes,usedBytes}
}
function hardwareView(hardware={},settings,local){
  // A partial remote report must never inherit this process's host capacity or free RAM.
  const memory=hardware.memory??{}
  const system=memoryView(numeric(hardware.memoryTotalBytes,hardware.systemTotalBytes,hardware.totalBytes,memory.physicalTotalBytes,memory.totalBytes,local?totalmem():null),
    numeric(hardware.memoryAvailableBytes,hardware.systemAvailableBytes,hardware.freeBytes,memory.availableBytes,local?freemem():null),
    numeric(hardware.memoryUsedBytes,hardware.systemUsedBytes,memory.usedBytes))
  const observed=memoryKindFor(hardware)
  const kind=observed==='unknown'&&typeof settings.unifiedMemory==='boolean'?(settings.unifiedMemory?'unified':'discrete'):observed
  const unified=kind==='unified'?true:kind==='discrete'?false:null
  const gpus=hardware.gpus??[],single=gpus.length===1?gpus[0]:null
  const gpu=hardware.gpuMemory??{},cuda=hardware.cudaMemory??{}
  const device=memoryView(numeric(gpu.totalBytes,hardware.gpuMemoryTotalBytes,hardware.gpuTotalBytes,single?.memoryTotalBytes,cuda.totalBytes,hardware.cudaTotalBytes),
    numeric(gpu.freeBytes,hardware.gpuMemoryFreeBytes,hardware.gpuFreeBytes,single?.memoryAvailableBytes,single?.memoryFreeBytes,cuda.freeBytes,hardware.cudaFreeBytes),
    numeric(gpu.usedBytes,hardware.gpuMemoryUsedBytes,hardware.gpuUsedBytes,single?.memoryUsedBytes,cuda.usedBytes,hardware.cudaUsedBytes))
  const cudaReported=gpus.some(g=>g.vendor==='nvidia')||/\b(?:NVIDIA|GB10)\b/i.test(hardware.name??'')||!!hardware.cudaMemory||numeric(hardware.cudaTotalBytes,hardware.cudaUsedBytes,hardware.cudaFreeBytes)!==null
  const cudaView=single?.vendor==='nvidia'?device:memoryView(numeric(cuda.totalBytes,hardware.cudaTotalBytes),numeric(cuda.freeBytes,hardware.cudaFreeBytes),numeric(cuda.usedBytes,hardware.cudaUsedBytes))
  const cpuOnly=gpus.length||cudaReported||device.totalBytes!==null||unified===true?false:Array.isArray(hardware.gpus)?true:null
  return {name:hardware.name||hardware.family?.name||hardware.machineModel||hardware.cpu?.model||hardware.hostname||'Host',memoryKind:kind,unifiedMemory:unified,cpuOnly,cudaReported,
    physicalCapacityBytes:system.totalBytes,systemTotalBytes:system.totalBytes,systemAvailableBytes:system.freeBytes,systemUsedBytes:system.usedBytes,
    systemSource:local?'node:os':'provided-os-snapshot',fidelity:system.totalBytes===null?'unknown':'measured-system-snapshot',
    device:{...device,count:Array.isArray(hardware.gpus)?gpus.length:null,overlapsSystemMemory:unified},
    cuda:{...cudaView,source:cudaView.totalBytes!==null||cudaView.usedBytes!==null?'provided-cuda-snapshot':'unavailable',overlapsSystemMemory:cudaReported?unified:null},
    capacityAccounting:unified?'one-shared-physical-pool':unified===false?'separate-device-memory':'system-pool-only',
    assumptions:['System usage includes all processes. GPU driver measurements are separate views and are never added to it.']}
}
const isResident = model => model.active===true||['running','starting','stopping','loading','ready'].includes(model.status)
const loadedProfile = model => model.loadedModel??(model.loadedOptions?{...model,options:model.loadedOptions}:model)
const withObservations = (model,snapshot) => ({...snapshot,id:model.id,logs:model.logs??snapshot.logs,memorySummary:model.memorySummary??snapshot.memorySummary,resourceMeasurements:model.resourceMeasurements??snapshot.resourceMeasurements,runtime:model.runtime??snapshot.runtime})

// Worker inputs are positive selections. Never clone a model, engine environment,
// extra argv, raw logs, endpoint settings, or untrusted metadata into a worker.
const resourceKeys = [
  'ctx-size','max-context','context-length','max-model-len','max-running-requests','max-num-seqs','parallel','max-concurrency',
  'device','n-gpu-layers','gpu-layers','ngl','no-kv-offload','kv-cache-dtype','cache-type-k','cache-type-v','ctk','ctv',
  'kv-dtype','kv-capacity','kvmem-budget','kvmem-gen-reserve','kvmem-host-mib','kvmem-disk-mib','kvmem-sessions',
  'spec','draft-tokens','ngram-draft-tokens','mtp-policy','proposal-head','embedding-q4','embedding-q6','lm-head-q4','lm-head-q6',
  'mtp-experts-q4','vision','vision-residency','no-cuda-graph','cuda-graph-allowance-mib','prefill-chunk','gdn-state-fp16',
  'no-context-cache','no-prefix-reuse','use-alt-prefix-caching','device-state-slots','host-kv-mib','host-state-slots',
  'host-cache-mib','max-private-continuations','max-shared-prefixes','max-long-anchors-per-continuation','auto-long-anchors',
]
const dimensions = [
  'model_type','max_position_embeddings','num_hidden_layers','full_attention_interval','full_attention_layers','linear_attention_layers',
  'num_key_value_heads','num_attention_heads','head_dim','value_head_dim','kv_lora_rank','attention_kv_lora_rank','linear_num_key_heads',
  'linear_key_head_dim','linear_num_value_heads','linear_value_head_dim','linear_conv_kernel_dim','hidden_size','vocab_size',
  'intermediate_size','moe_intermediate_size',
]
function scalars(input,keys) {
  const result = {}
  if (input) for (const key of keys) {
    const value = input[key]
    if (value === null || ['string','number','boolean'].includes(typeof value)) result[key] = value
  }
  return result
}
function projectModel(model) {
  const engine = engineFor(model), native = model.connectMode !== 'endpoint' && ['ninfer','llama.cpp'].includes(engine)
  const config = native ? model.modelConfig ?? model.architectureConfig ?? model.artifact?.config ?? model.metadata?.config : model.modelConfig
  const text = native ? config?.text_config ?? config : config
  const result = {
    ...scalars(model,['id','name','status','enabled','active','contextWindow','bytes','gpuWeightBytes','available','activeLaunchMode','connectMode']),
    engine, engramPath:Boolean(model.engramPath), artifact:scalars(model.artifact,['format','available','bytes','contextWindow']),
    resourceEstimates:scalars(model.resourceEstimates,[...KEYS,'otherDeviceBytes','otherHostBytes']),
  }
  if (native) Object.assign(result,scalars(model,['sourcePath','artifactPath']))
  if (text) {
    result.modelConfig = scalars(text,native ? dimensions : ['model_type','max_position_embeddings'])
    if (typeof text.architectures?.[0] === 'string') result.modelConfig.architectures = [text.architectures[0]]
    if (native && Array.isArray(text.layer_types)) result.modelConfig.layer_types = text.layer_types.slice(0,RESOURCE_LIMITS.records+1).map(type =>
      ['full_attention','attention','linear_attention'].includes(type) ? type : null)
  }
  try { result.options = scalars(native ? effectiveOptions({},model) : model.options,resourceKeys) }
  catch { // Keep the normal estimator's invalid-input result without sending the bad argument.
    result.options = scalars(model.options,resourceKeys)
    result.argumentError = model.extraArgs?.length > 512 ? 'extra arguments exceed parser bound' : 'extra argument exceeds parser bound'
  }
  if (result.options.device !== 'none') delete result.options.device
  return result
}

function deviceInputs(models, hardware) {
  return models.map(model => ({
    planned:deviceBudgetInput(model, hardware),
    loaded:isResident(model) ? deviceBudgetInput(loadedProfile(model), hardware) : null,
  }))
}

export function resourceProjection({models,hardware,settings={}}) {
  const observations = []
  const rows = models.map((model,index) => {
    const row = projectModel(model)
    if (isResident(model)) {
      const snapshot = loadedProfile(model)
      if (snapshot !== model) row.loadedModel = projectModel(snapshot)
      const measured = measurementsFor(withObservations(model,snapshot),model.logCursor)
      if (measured.kvmem) measured.kvmem = scalars(measured.kvmem,['host_payload_bytes','checkpoint_bytes','transfer_staging_bytes','statistics_bytes','statistics_staging_bytes'])
      observations[index] = measured
    }
    return row
  })
  const view = hardwareView(hardware??{},settings,hardware===undefined)
  if (typeof view.name !== 'string') view.name = 'Host'
  return {
    models:rows, observations, hardware:view, devices:deviceInputs(models,hardware),
    settings:{...scalars(settings,['workspaceBytes','runtimeOverheadBytes','hostOverheadBytes']),
      resourceOptions:scalars(settings.resourceOptions,resourceKeys), llamaResourceOptions:scalars(settings.llamaResourceOptions,resourceKeys)},
  }
}

/** See module-level API documentation. Shortcuts are advisory and never clamp the requested context. */
export function estimateResources({models=[],hardware,settings={}}={}){
  return estimateProjection({models,hardware:hardwareView(hardware??{},settings,hardware===undefined),settings,devices:deviceInputs(models,hardware)})
}
export function estimateProjection({models,hardware:h,settings,observations,devices}) {
  const estimate = (model,options) => {
    if (observations && model.argumentError) throw new Error(model.argumentError)
    return estimateModel(model,settings,options)
  }
  const rows=models.map((model,index)=>{
    const enabled=model.enabled!==false,active=isResident(model)
    let plan
    const selection = devices?.[index]
    try{plan=estimate(model,{hardware:h,bound:!!selection?.planned})}catch(error){plan={id:model.id??null,name:model.name??model.id??'',...finish(KEYS.map(key=>component(key,null,null,null,'unknown','invalid-resource-input'))),context:{logicalTokens:first(model.options?.['max-context'],model.options?.['ctx-size'],null)},details:{},observed:{},warnings:[safeError(error)],assumptions:[],fidelity:'unknown'}}
    let loaded=null
    if(active){
      const snapshot=loadedProfile(model)
      try{loaded=estimate(withObservations(model,snapshot),{active:true,hardware:h,autoLaunch:model.activeLaunchMode==='auto',measurements:observations?.[index],bound:!!selection?.loaded})}
      catch(error){loaded={...plan,warnings:[...plan.warnings,`Active estimate: ${safeError(error)}`]}}
      if (selection?.loaded) loaded.deviceBudget = deviceBudget(selection.loaded, loaded)
      if(!model.loadedModel&&!model.loadedOptions)loaded.assumptions.push('Active estimate uses current saved options; no loaded-configuration snapshot was supplied.')
    }
    if (selection?.planned) plan.deviceBudget = deviceBudget(selection.planned, plan)
    return {...plan,enabled,active,status:model.status??'stopped',activeResources:loaded}
  })
  const planned=aggregate(rows.filter(r=>r.enabled)),active=aggregate(rows.filter(r=>r.active).map(r=>r.activeResources))
  // Existing resident allocations already appear in OS usage. Only additional planned demand
  // is projected on top of it; never OS-used + planned-total or OS-used + CUDA-used.
  const demand=key=>rows.filter(r=>r.enabled).reduce((n,r)=>n+Math.max(0,r.totals[key]-(r.active?r.activeResources.totals[key]:0)),0)
  const additional=demand(h.unifiedMemory?'physicalBytes':'hostBytes'),additionalDevice=demand('deviceBytes')
  const projected=h.systemUsedBytes===null?null:h.systemUsedBytes+additional
  const unresolved=rows.some(row=>[row.enabled&&row,row.activeResources].some(item=>item?.deviceBudget?.distribution==='unavailable'))
  const projectedDevice=!unresolved&&h.unifiedMemory===false&&h.device.usedBytes!==null&&!(h.device.count>1)?h.device.usedBytes+additionalDevice:null
  const systemKnown=projected!==null&&h.physicalCapacityBytes!==null
  const deviceKnown=projectedDevice!==null&&h.device.totalBytes!==null
  const hostMeasured=rows.filter(r=>r.active&&r.enabled&&r.context.selectedTokens).every(r=>number(r.activeResources.observed?.hostKVBytes)!==null)
  const projectionComplete=!unresolved&&planned.complete&&active.complete&&hostMeasured&&systemKnown&&(!planned.deviceBytes||h.unifiedMemory===true||deviceKnown)
  return {version:1,unit:'bytes',hardware:h,models:rows,planned,active,shortcuts:RESOURCE_SHORTCUTS,
    capacity:{physicalCapacityBytes:h.physicalCapacityBytes,systemUsedBytes:h.systemUsedBytes,systemAvailableBytes:h.systemAvailableBytes,
      plannedAllocationBytes:planned.physicalBytes,activeAllocationEstimateBytes:active.physicalBytes,additionalPlannedBytes:additional,
      projectedUsedBytes:projected,projectedAvailableBytes:systemKnown?Math.max(0,h.physicalCapacityBytes-projected):null,overCapacityBytes:systemKnown?Math.max(0,projected-h.physicalCapacityBytes):null,
      additionalDeviceBytes:additionalDevice,projectedDeviceUsedBytes:projectedDevice,deviceOverCapacityBytes:deviceKnown?Math.max(0,projectedDevice-h.device.totalBytes):null,
      complete:planned.complete&&active.complete,projectionComplete,fidelity:'planning-estimate',source:'os-snapshot-plus-additional-estimated-demand',
      assumptions:['Active allocations already counted by the OS are not added again. Lazy host archive/checkpoint budgets in plans are capacity ceilings, so this is a planning projection, not occupancy or an admission guarantee.',
        ...(!hostMeasured?['Running host cache gauges are unavailable. Lazy allocations may reduce future headroom.']:[])]},
    warnings:[...(!planned.complete?['Some component sizes are unknown. Displayed aggregate allocation is a known lower bound.']:[]),...(!hostMeasured?['Running host cache occupancy is unavailable. The projection may omit future growth.']:[]),
      ...(!systemKnown?['The system memory snapshot is incomplete.']:[]),
      ...(planned.deviceBytes&&h.unifiedMemory===null?['Device memory sharing is unknown. The system projection includes only identified host allocations.']:[]),
      ...(planned.deviceBytes&&h.unifiedMemory===false&&!deviceKnown?['Check capacity per device. A single device memory snapshot is unavailable.']:[]),
      ...(deviceKnown&&projectedDevice>h.device.totalBytes?['Planned device allocations exceed available device memory.']:[])]}
}
