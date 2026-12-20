import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as next } from 'node:timers/promises'
import { Script } from 'node:vm'
import { ClusterManager, sanitizeHardware } from '../lib/cluster.js'
import { parseNvidiaCsv } from '../lib/hardware.js'
import { GPU_DEVICES, GPU_PROCESSES, LEGACY_GPU_DEVICES, LEGACY_GPU_PROCESSES, OccupancyMonitor } from '../lib/occupancy.js'
import { DashboardTelemetry } from '../lib/telemetry.js'
import { sampleCpu } from '../lib/telemetry-samples.js'

const MiB = 1024 ** 2
const machine = { architecture:'arm64', memoryKind:'unified', memoryTotalBytes:100,
  memoryAvailableBytes:75, systemUsedBytes:25, gpus:[{name:'NVIDIA GB10',vendor:'nvidia'}] }
const peer = { id:'demo-peer-b',kind:'ssh',host:'peer.test',agentPath:'/fixture/agent.mjs',
  baseURL:'https://peer.test/v1',hardwareURL:'https://peer.test/info',apiKey:'never-transmit' }
const remoteReading = () => ({stdout:JSON.stringify({ok:true,hardware:{...machine,physicalNodeId:'machine-b',
  cpuUtilization:0,gpus:[{name:'NVIDIA GB10',vendor:'nvidia',temperature:48,utilization:89,memoryTotalBytes:100}],
  private:'discard',apiKey:'discard'},models:['discard']})})
const params = (...ids) => new URLSearchParams(ids.map(id => ['peer',id]))
const selection = (cluster,id = peer.id) => id + ':' + cluster.list().find(node => node.id === id).resource.telemetryId

// No real utilities, procfs reads, SSH, network, persistent state, or servers.
function fixture(t, {hardware = machine, models = [], nodes = [], system, query, ssh} = {}) {
  let clock = Date.parse('2026-01-02T03:04:05Z')
  const now = () => clock
  const calls = {system:[],query:[],ssh:[],forbidden:[]}
  const forbidden = () => { calls.forbidden.push(true); throw new Error('not a telemetry operation') }
  const store = {value:{nodes,models:[]},update:fn => fn(store.value)}
  const cluster = new ClusterManager({store,fetchImpl:forbidden,sshRunner:forbidden})
  cluster.cache.set('local',{hardware:{...hardware,physicalNodeId:'machine-local'}})
  cluster.probe = forbidden
  const manager = {hardware,config:{models},liveStatus:() => ({models}),hardwareInfo:forbidden,dashboardHardware:forbidden}
  const probes = {
    system:async (pids,signal) => {
      calls.system.push({pids,signal})
      return system ? system(pids,signal) : {cpuUtilization:41.2,memoryTotalBytes:100,memoryAvailableBytes:12,processes:new Map()}
    },
    query:async (file,args,options) => {
      calls.query.push({file,args,options})
      return query ? query(args[0],options) : {stdout:'0, NVIDIA GB10, [N/A], [N/A], [N/A], 53, 0\n'}
    },
    ssh:async (spec,options) => {
      calls.ssh.push({spec,options})
      return ssh ? ssh(spec,options) : remoteReading()
    },
  }
  const occupancy = new OccupancyMonitor({query:probes.query,now,sampleMs:1500})
  const telemetry = new DashboardTelemetry({manager,cluster,occupancy,probes,now})
  t.after(() => { telemetry.close(); assert.deepEqual(calls.forbidden,[]) })
  return {calls,cluster,manager,telemetry,occupancy,now,advance:ms => {clock += ms}}
}

test('CPU uses actual deltas across cores, preserving idle zero and rejecting missing/reset counters',async () => {
  const cpu = (idle,user) => ({times:{user,nice:0,sys:0,idle,irq:0}})
  const load = (...values) => sampleCpu(() => values.shift(),async () => {})
  const ticks = [[cpu(80,20),cpu(50,50)],[cpu(90,30),cpu(50,70)]]
  assert.equal(await sampleCpu(() => ticks.shift(),async () => {}),75)
  const idle = [[cpu(0,20)],[cpu(10,20)]]
  assert.equal(await sampleCpu(() => idle.shift(),async () => {}),0)
  assert.equal(await load([],[]),null)
  assert.equal(await load([cpu(10,20)],[cpu(10,30),cpu(5,20)]),null)
  assert.equal(await load([cpu(10,20)],[cpu(10,20)]),null)
  const reset = [[cpu(100,20)],[cpu(10,30)]]
  assert.equal(await sampleCpu(() => reset.shift(),async () => {}),null)
  assert.equal(await sampleCpu(() => { throw new Error('unsupported') }),null)
})

test('first read is synchronous, fresh hardware is coalesced and unified memory has exactly one pool',async t => {
  const {telemetry,calls,now,advance} = fixture(t)
  assert.deepEqual(calls.query,[])
  const first = telemetry.read()
  assert.equal(first.hardware.cpuUtilization,null)
  assert.equal(first.hardware.temperature,null)
  for(let i=0;i<20;i++)telemetry.read()
  await next()
  const {hardware,occupancy} = telemetry.read()
  assert.equal(hardware.sampledAt,new Date(now()).toISOString())
  assert.equal(hardware.cpuSampledAt,hardware.gpuSampledAt)
  assert.equal(hardware.cpuUtilization,41.2)
  assert.equal(hardware.gpuUtilization,0)
  assert.equal(hardware.temperature,53)
  assert.equal(hardware.systemAvailableBytes,12)
  assert.equal(hardware.systemUsedBytes,88)
  assert.equal(hardware.memoryUsedBytes,88)
  assert.deepEqual(occupancy.pools.map(p => [p.kind,p.usedBytes]),[['unified',88]])
  assert.deepEqual(calls.query.map(c => c.args[0]),[GPU_DEVICES])
  assert.equal(calls.query[0].file,'nvidia-smi')
  assert.ok(calls.query[0].options.timeout <= 2500)
  advance(1499); telemetry.read(); await next()
  assert.equal(calls.system.length,1); assert.equal(calls.query.length,1)
  advance(10000); await next()
  assert.equal(calls.query.length,1,'no demand, no retry')
  assert.equal(telemetry.read().hardware.gpuUtilization,null,'expired counters never look fresh')
  await next()
  assert.equal(calls.system.length,2); assert.equal(calls.query.length,2)
})

test('catalog and live strip share driver queries, PID attribution excludes external and remote PIDs',async t => {
  const models = [{id:'a',status:'running',pid:10},{id:'b',status:'running',pid:11,nodeId:'demo-peer-b'},
    {id:'c',status:'running',connectMode:'endpoint',pid:12}]
  const {calls,telemetry,occupancy} = fixture(t,{models,
    system:async () => ({memoryTotalBytes:100,memoryAvailableBytes:10,processes:new Map([[10,{pids:[10,20],rssBytes:13}]])}),
    query:async key => ({stdout:key === GPU_PROCESSES ? '10, 12\n20, 16\n11, 80\n' : '0, NVIDIA GB10, 320, 100, 220, 55, 22\n'})})
  telemetry.read()
  await occupancy.gpuViews()
  const result = telemetry.read()
  assert.deepEqual(calls.system[0].pids,[10])
  assert.equal(calls.query.length,2)
  assert.equal(result.hardware.gpus[0].memoryTotalBytes,null)
  assert.equal(result.occupancy.pools.length,1)
  assert.deepEqual(result.occupancy.models.map(m => [m.pid,m.rssBytes,m.gpuAllocationBytes,m.additive]),
    [[10,13,28*MiB,false],[null,null,null,false],[null,null,null,false]])
})

test('slow driver does not block CPU or memory, discrete GPUs stay separate; unsupported tools remain unknown',async t => {
  const slow = Promise.withResolvers()
  const hardware = {...machine,memoryKind:'discrete',gpus:[{vendor:'nvidia',name:'RTX A'}]}
  const {calls,telemetry,advance} = fixture(t,{hardware,query:() => slow.promise})
  telemetry.read(); await next()
  const interim = telemetry.read()
  assert.equal(interim.hardware.cpuUtilization,41.2); assert.equal(interim.hardware.temperature,null)
  advance(1550); telemetry.read(); await next()
  assert.equal(calls.query.length,1); assert.equal(calls.system.length,2)
  slow.resolve({stdout:'0, RTX A, 20, 10, 10, 65, 11\n1, "RTX A, sample", 30, 22, 8, 75, 91\n2, RTX B, [N/A], N/A, -, 999, 101\n'})
  await next()
  const result = telemetry.read()
  assert.equal(result.hardware.temperature,75)
  assert.equal(result.hardware.gpuUtilization,51)
  assert.equal(result.hardware.gpus[1].name,'RTX A, sample')
  assert.equal(result.hardware.gpus[2].utilization,null)
  assert.equal(result.hardware.gpus[2].temperature,null)
  assert.deepEqual(result.occupancy.pools.map(p => p.usedBytes),[88,10*MiB,8*MiB])
  const missing = fixture(t,{query:() => {throw new Error('unsupported')}})
  missing.telemetry.read(); await next()
  const cold = missing.telemetry.read().hardware
  assert.equal(cold.gpuSampledAt,null); assert.equal(cold.temperature,null); assert.equal(cold.gpuUtilization,null)
  assert.equal(missing.calls.query.length,1)
  const cpu = fixture(t,{hardware:{gpus:[{name:'Intel',vendor:'intel'}]}})
  cpu.telemetry.read(); await next(); assert.equal(cpu.calls.query.length,0)
})

test('SSH requires an exact enabled target opt-in, never calls agent or endpoint, and deduplicates aliases',async t => {
  const nodes = [peer,{...peer,id:'alias',host:'alias.test'},{...peer,id:'disabled',enabled:false},
    {id:'url-only',kind:'endpoint',baseURL:'https://other.test',hardwareURL:'https://other.test/mem'}]
  const {calls,telemetry,cluster,advance} = fixture(t,{nodes})
  const pair = selection(cluster), alias = selection(cluster,'alias')
  assert.match(pair,/^demo-peer-b:[0-9a-f]{24}$/)
  for(const id of ['local','url-only','disabled']) assert.equal(cluster.list().find(n => n.id===id).resource.telemetryId,undefined)
  for(const input of [undefined,params('demo-peer-b'),params('https://other.test'),params('demo-peer-b:'+'0'.repeat(24)),
    params(pair,pair,pair,pair,pair),params(pair.replace('demo-peer-b','disabled')),params(pair.replace('demo-peer-b','url-only'))]) {
    assert.deepEqual(telemetry.read(input).peers,[])
  }
  await next(); assert.equal(calls.ssh.length,0)
  for(const id of ['demo-peer-b','alias'])cluster.cache.set(id,{hardware:{physicalNodeId:'machine-b'}})
  const before = structuredClone(cluster.cache)
  const selected = params(pair,pair,alias)
  for(let i=0;i<10;i++) assert.equal(telemetry.read(selected).peers[0].sampling,true)
  await next()
  const result = telemetry.read(selected)
  assert.equal(calls.ssh.length,1); assert.equal(result.peers.length,1)
  const {spec,options} = calls.ssh[0]
  assert.equal(spec.file,'ssh'); assert.equal(options.timeoutMs,6000)
  for(const flag of ['StrictHostKeyChecking=yes','ForwardAgent=no','ClearAllForwardings=yes','BatchMode=yes','peer.test'])assert.ok(spec.args.includes(flag))
  assert.deepEqual(JSON.parse(spec.input),{action:'probe'})
  assert.doesNotMatch(JSON.stringify(spec),/agent\.mjs|never-transmit|https:|detectHardware/)
  const script = spec.args.at(-1).split(" --input-type=module -e '")[1].slice(0,-1).replaceAll("'\\''","'")
  assert.doesNotThrow(() => new Script(script)) // compile only, never execute the SSH probe
  const row = result.peers[0]
  assert.equal(row.hardware.cpuUtilization,0); assert.equal(row.hardware.gpuUtilization,89)
  assert.equal(row.hardware.temperature,48); assert.equal(row.physicalNodeId,'machine-b')
  assert.equal(row.hardware.gpus[0].memoryTotalBytes,null)
  assert.equal(row.error,null); assert.equal(row.sampling,false)
  assert.doesNotMatch(JSON.stringify(result),/discard|never-transmit/)
  assert.deepEqual(cluster.cache,before)
  advance(14999); telemetry.read(selected); await next(); assert.equal(calls.ssh.length,1)
  advance(30000); telemetry.read(); await next(); assert.equal(calls.ssh.length,1,'no opt-in, no SSH')
})

test('unprobed opt-in shows a fresh machine ID; failure keeps an explicitly stale reading and no diagnostics',async t => {
  let good = true
  const {calls,telemetry,cluster,advance} = fixture(t,{nodes:[peer],ssh:() => {
    if (good) return remoteReading()
    throw new Error('sensitive SSH diagnostics')
  }})
  const selected = params(selection(cluster))
  assert.equal(telemetry.read(selected).peers[0].hardware,null)
  await next()
  const prior = telemetry.read(selected).peers[0]
  assert.equal(prior.physicalNodeId,'machine-b')
  good = false; advance(15000); telemetry.read(selected); await next()
  const row = telemetry.read(selected).peers[0]
  assert.ok(row.offline && row.stale); assert.equal(row.error,'unavailable')
  assert.equal(row.hardware.sampledAt,prior.hardware.sampledAt)
  assert.notEqual(row.checkedAt,prior.checkedAt); assert.doesNotMatch(JSON.stringify(row),/sensitive/)
  assert.equal(calls.ssh.length,2)
  assert.equal(cluster.cache.has('demo-peer-b'),false)
})

test('unknown SSH alias of this host is observed only once, never repeatedly rediscovered',async t => {
  const {calls,telemetry,cluster,advance} = fixture(t,{nodes:[peer],ssh:() => ({
    stdout:JSON.stringify({ok:true,hardware:{...machine,physicalNodeId:'machine-local'}})})})
  const selected = params(selection(cluster))
  telemetry.read(selected); await next()
  for(let i=0;i<5;i++) {
    advance(15000)
    const observation = telemetry.read(selected)
    assert.deepEqual(observation.peers,[])
    assert.deepEqual(observation.aliases,[{nodeId:'demo-peer-b',telemetryId:cluster.telemetryId(cluster.node('demo-peer-b')),aliasOf:'local'}])
    await next()
  }
  assert.equal(calls.ssh.length,1)
})

test('different windows share a four-start budget; no queued SSH work runs without a new request',async t => {
  const nodes = Array.from({length:6},(_,i) => ({id:'n'+i,host:'n'+i+'.test',kind:'ssh'}))
  const {calls,telemetry,cluster,advance} = fixture(t,{nodes,ssh:spec => ({stdout:JSON.stringify({
    ok:true,hardware:{...machine,physicalNodeId:'machine-'+spec.args.at(-2)}})})})
  const selected = nodes.map(node => selection(cluster,node.id))
  for(const choice of selected){ telemetry.read(params(choice)); await next() }
  assert.equal(calls.ssh.length,4)
  advance(16000); await next(); assert.equal(calls.ssh.length,4)
  telemetry.read(params(selected[5])); await next(); assert.equal(calls.ssh.length,5)
})

test('changed connections invalidate selection; late work and disposal cannot start new probes',async t => {
  const slow = Promise.withResolvers()
  const {telemetry,cluster,calls,advance} = fixture(t,{nodes:[peer],ssh:() => slow.promise,
    query:() => slow.promise,system:() => slow.promise})
  const old = selection(cluster)
  telemetry.read(params(old)); await next()
  cluster.upsert({id:peer.id,host:'changed.test',apiKey:null})
  assert.notEqual(old,selection(cluster)); assert.deepEqual(telemetry.read(params(old)).peers,[])
  assert.ok(calls.ssh[0].options.signal.aborted)
  telemetry.read(params(selection(cluster))); await next()
  telemetry.close()
  assert.ok(calls.system[0].signal.aborted && calls.ssh[1].options.signal.aborted && calls.query[0].options.signal.aborted)
  slow.resolve(remoteReading()); await next(); advance(30000)
  assert.deepEqual(telemetry.read(params(selection(cluster))).peers,[])
  await next(); assert.equal(calls.ssh.length,2); assert.equal(calls.query.length,1)
})

const uuidA = 'GPU-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const uuidB = 'GPU-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
const busA = '00000000:02:00.0', busB = '0000:AB:00.0'
const twinCards = () => parseNvidiaCsv(
  `NVIDIA RTX, 580.1, 24576, 100, 8.6, 0, ${uuidA}, ${busA}, 0, 62, 32, 24400\n` +
  `NVIDIA RTX, 580.1, 24576, 200, 8.9, 2, ${uuidB}, ${busB}, 143.5, 42, 9, 24300\n`)

test('legacy device readings with unquoted commas and SSH rows without indices remain unambiguous', () => {
  const [legacy] = parseNvidiaCsv('0, NVIDIA RTX, sample, 200, 180, 20, 42, 23',{query:GPU_DEVICES})
  assert.deepEqual([legacy.name,legacy.memoryUsedBytes,legacy.temperature,legacy.utilization],['NVIDIA RTX, sample',20*MiB,42,23])
  const [remote] = parseNvidiaCsv(`NVIDIA RTX, ${uuidA}, 580.1, 200, 180, 42, 23`,
    {query:'--query-gpu=name,uuid,driver_version,memory.total,memory.free,temperature.gpu,utilization.gpu,index,pci.bus_id,power.draw,memory.used'})
  assert.deepEqual([remote.uuid,remote.index,remote.powerWatts,remote.memoryAvailableBytes],[uuidA,undefined,null,180*MiB])
  const [stale] = sanitizeHardware({gpus:[{...twinCards()[0],measurementStale:true}]}).gpus
  assert.deepEqual([stale.uuid,stale.index,stale.powerWatts,stale.memoryUsedBytes,stale.memoryAvailableBytes],[uuidA,0,null,null,null])
})

test('profile and local cluster preserve reported IDs and use live counters when driver enumeration changes', async t => {
  const gpus = twinCards()
  assert.deepEqual(gpus.map(g => [g.uuid,g.index,g.pciBusId,g.powerWatts,g.memoryAvailableBytes]),
    [[uuidA,0,busA,0,24400*MiB],[uuidB,2,busB,143.5,24300*MiB]])
  const cluster = new ClusterManager({store:{value:{models:[],nodes:[]},update:() => assert.fail('read-only fixture')},
    hardwareInfo:async () => ({gpus,memoryKind:'discrete'}),
    probes:{local:async () => ({physicalNodeId:'machine-twins',gpus:[
      {vendor:'nvidia',name:'NVIDIA RTX',uuid:uuidB,index:0,powerWatts:12.5,memoryAvailableBytes:101},
      {vendor:'nvidia',name:'NVIDIA RTX',uuid:uuidA,index:1,powerWatts:0,memoryAvailableBytes:200},
    ]})}})
  t.after(() => cluster.close())
  const result = await cluster.probe('local')
  assert.deepEqual(result.node.hardware.gpus.map(g => [g.uuid,g.index,g.pciBusId,g.computeCapability,g.powerWatts,g.memoryAvailableBytes]),
    [[uuidB,0,busB,'8.9',12.5,101],[uuidA,1,busA,'8.6',0,200]])
  assert.equal(gpus[0].memoryAvailableBytes,24400*MiB)
})

test('per-card telemetry joins identical names by UUID, not position, and attributes only owned processes',async t => {
  const hardware = {...machine,memoryKind:'discrete',gpus:twinCards()}
  const models = [{id:'local',status:'running',pid:10},{id:'other',status:'running',pid:12},
    {id:'remote',status:'running',nodeId:'host-b',pid:10}]
  const {telemetry,calls,advance} = fixture(t,{hardware,models,
    system:async () => ({processes:new Map([[10,{pids:[10,11]}],[12,{pids:[12]}]])}),
    query:async key => ({stdout:key === GPU_PROCESSES ?
      `10, 8, ${uuidA}\n11, 5, ${uuidA}\n11, 0, ${uuidB}\n12, N/A, ${uuidB}\n99, 9, ${uuidA}` :
      `0, NVIDIA RTX, 24576, 500, 24000, 66, 94, ${uuidB}, ${busB}, 122.25\n` +
      `1, NVIDIA RTX, 24576, 1000, 23500, 55, 12, ${uuidA}, ${busA}, [N/A]`})})
  assert.equal(telemetry.read().hardware.gpus[0].powerWatts,null,'no cached sensors on the cold path')
  await next()
  const live = telemetry.read()
  assert.equal(calls.query.length,2)
  assert.deepEqual(live.hardware.gpus.map(g => [g.uuid,g.index,g.computeCapability,g.powerWatts,g.utilization,g.temperature]),
    [[uuidB,0,'8.9',122.25,94,66],[uuidA,1,'8.6',null,12,55]])
  assert.deepEqual(live.occupancy.pools.slice(1).map(p => [p.uuid,p.index,p.pciBusId,p.availableBytes]),
    [[uuidB,0,busB,500*MiB],[uuidA,1,busA,1000*MiB]])
  assert.deepEqual(live.occupancy.models.map(m => m.gpuAllocations),[
    [{uuid:uuidA,index:1,bytes:13*MiB},{uuid:uuidB,index:0,bytes:0}],[{uuid:uuidB,index:0,bytes:null}],[]])
  assert.deepEqual(live.occupancy.models.map(m => m.gpuAllocationBytes),[13*MiB,null,null])
  advance(6000)
  const expired = telemetry.read()
  assert.ok(expired.hardware.gpus.every(g => g.uuid && g.measurementStale && [g.temperature,g.powerWatts,g.utilization,g.memoryUsedBytes,g.memoryAvailableBytes].every(v => v === null)))
  assert.ok(expired.occupancy.models.every(m => m.gpuAllocationBytes === null && m.gpuAllocations.length === 0))
})

test('unsupported driver fields fall back once to bounded legacy queries without guessing a UUID or allocation',async t => {
  const models = [{id:'local',status:'running',pid:10}]
  const {telemetry,calls,advance} = fixture(t,{models,
    system:async () => ({processes:new Map([[10,{pids:[10]}]])}),
    query:async key => {
      if (key === GPU_PROCESSES || key === GPU_DEVICES) throw Object.assign(new Error('fixture'),{code:'GPU_QUERY_UNSUPPORTED'})
      return {stdout:key === LEGACY_GPU_PROCESSES ? '10, 5' : '0, NVIDIA GB10, 512, 250, 262, 30, 0'}
    }})
  telemetry.read(); await next()
  const result = telemetry.read()
  assert.equal(result.hardware.gpus[0].uuid,undefined)
  assert.equal(result.hardware.gpus[0].powerWatts,null)
  assert.equal(result.hardware.gpus[0].utilization,0)
  assert.equal(result.occupancy.pools.length,1)
  assert.equal(result.occupancy.models[0].gpuAllocationBytes,5*MiB)
  assert.deepEqual(result.occupancy.models[0].gpuAllocations,[])
  advance(1500); telemetry.read(); await next()
  assert.deepEqual(calls.query.map(q => q.args[0]),[GPU_DEVICES,GPU_PROCESSES,LEGACY_GPU_DEVICES,LEGACY_GPU_PROCESSES,LEGACY_GPU_DEVICES,LEGACY_GPU_PROCESSES])
})

test('SSH counter expiry preserves identity but not stale readings; remote IDs and counters are bounded',async t => {
  const bad = sanitizeHardware({gpus:[{name:'GPU',index:null,uuid:'GPU-dead\nbeef',pciBusId:'path/private',powerWatts:-1},
    {index:3.5,uuid:'0',pciBusId:'0000:0A:FF.9',powerWatts:'0'},
    {index:-1,uuid:'N/A',powerWatts:Infinity}]})
  assert.ok(bad.gpus.every(g => g.uuid === undefined && g.index === undefined && g.pciBusId === undefined && g.powerWatts === null))
  const {telemetry,cluster,advance,calls} = fixture(t,{nodes:[peer],ssh:async () => ({stdout:JSON.stringify({ok:true,
    hardware:{physicalNodeId:'machine-remote',memoryKind:'discrete',gpus:twinCards()}})})})
  const selected = params(selection(cluster))
  telemetry.read(selected); await next()
  assert.match(calls.ssh[0].spec.args.at(-1),/index,pci\.bus_id,power\.draw/)
  const before = telemetry.read(selected).peers[0].hardware
  assert.equal(before.gpus[1].powerWatts,143.5)
  advance(31000)
  const after = telemetry.read(selected).peers[0]
  assert.equal(after.stale,true)
  assert.equal(after.hardware.sampledAt,before.sampledAt)
  assert.equal(after.hardware.gpuSampledAt,null)
  assert.deepEqual(after.hardware.gpus.map(g => [g.uuid,g.index,g.pciBusId,g.powerWatts,g.memoryAvailableBytes]),
    [[uuidA,0,busA,null,null],[uuidB,2,busB,null,null]])
  assert.equal(before.gpus[1].powerWatts,143.5,'never mutate a prior snapshot')
})
