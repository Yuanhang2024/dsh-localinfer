import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { NetworkTopology } from '../lib/network-topology.js'

function setup() {
  const manager = new EventEmitter()
  manager.store = {
    value: {
      nodes: [{ id:'local', name:'Workstation', kind:'local' }, { id:'worker', name:'Compute', kind:'ssh', host:'worker.test', apiKey:'private' }],
      models: [
        { id:'service', name:'Service', connectMode:'endpoint', remoteModelId:'remote', baseUrl:'https://example.test', apiKey:'secret' },
        { id:'cpu', engineType:'llamacpp', connectMode:'managed' },
        { id:'bound', deploymentId:'pinned', connectMode:'endpoint' },
      ],
    },
    update(fn) { const next = structuredClone(this.value); fn(next); this.value = next },
  }
  manager.cluster = { list: () => [
    { ...manager.store.value.nodes[0], hardware:{ platform:'darwin', architecture:'arm64', gpus:[{ name:'Apple GPU' }] } },
    { ...manager.store.value.nodes[1], hardware:{ platform:'linux', architecture:'x64', gpus:[{ name:'AMD Radeon' }] } },
  ] }
  return manager
}

test('controller-free layout saves heterogeneous machines, switch links and endpoint placement without changing operations', () => {
  const manager = setup(), original = structuredClone(manager.store.value)
  const api = new NetworkTopology(manager)
  const { layout, revision } = api.source()
  layout.devices.push({ id:'leaf', kind:'switch', name:'Leaf', machineModel:'32 ports' }, { id:'other', kind:'computer', name:'CPU server' })
  layout.links.push({ id:'access', from:'worker', to:'leaf', medium:'fiber', speedGbps:100 },
    { id:'link', from:'local', to:'leaf', medium:'ethernet', speedGbps:2.5 },
    { id:'control', from:'local', to:'other', medium:'management', transport:'SSH' })
  layout.placements.push({ modelId:'service', nodeIds:['other','worker','local'] })
  const result = api.update({ action:'save', revision, layout })
  const reopened = new NetworkTopology(manager)
  const snapshot = reopened.describe({ configured:false, models:[] })
  assert.equal(snapshot.network.revision, result.revision)
  assert.deepEqual(snapshot.topology.nodes.map(node=>node.hardware?.platform), ['darwin','linux',undefined])
  assert.deepEqual(snapshot.topology.links.map(link=>link.direct), [false, false])
  assert.equal(snapshot.topology.managementLinks[0].transport, 'SSH')
  assert.equal(snapshot.topology.switches[0].name, 'Leaf')
  assert.doesNotMatch(JSON.stringify(snapshot), /private|secret|example\.test/)
  assert.deepEqual(manager.store.value.nodes, original.nodes)
  assert.deepEqual(manager.store.value.models, original.models)
  const publicProfiles = structuredClone(original.models)
  reopened.attachProfiles(publicProfiles)
  assert.deepEqual(publicProfiles[0].nodeIds,['other','worker','local'])
  const changed = [{ ...original.models[0], baseUrl:'https://other.test' }]
  reopened.attachProfiles(changed)
  assert.equal(changed[0].nodeIds,undefined)
  assert.throws(() => api.update({ action:'reset', revision }), { code:'TOPOLOGY_CHANGED' })
  api.update({ action:'reset', revision:result.revision })
  assert.deepEqual(manager.store.value, original)
})

test('rejects commands, foreign endpoints, link loops and writes against changed registrations', () => {
  const manager = setup(), api = new NetworkTopology(manager)
  const { layout, revision } = api.source()
  const trySave = change => api.update({ action:'save', revision, layout:{...layout,...change} })
  for (const change of [
    { command:'anything' }, { devices:layout.devices.slice(1) },
    { devices:layout.devices.map(device=>({...device, kind:'switch'})) },
    { links:[{ id:'line', from:'local', to:'unknown', medium:'wifi' }] },
    { links:[{ id:'line', from:'local', to:'local', medium:'ethernet' }] },
    { links:[{ id:'line', from:'local', to:'worker', medium:'dac', speedGbps:-1 }] },
    { placements:[{ modelId:'service', nodeIds:['local','local'] }] },
    { placements:[{ modelId:'cpu', nodeIds:['local','worker'] }] },
    { placements:[{ modelId:'bound', nodeIds:['local','worker'] }] },
  ]) assert.throws(() => trySave(change), { code:'INVALID_TOPOLOGY' })
  manager.store.value.nodes[1].name='Changed'
  assert.throws(() => trySave({}), { code:'TOPOLOGY_CHANGED' })
  assert.equal(manager.store.value.networkLayout, undefined)
})

test('a model imported through an API node can be grouped and loses that association after its address changes', () => {
  const manager = setup()
  manager.store.value.nodes.push({ id:'api', kind:'endpoint', baseURL:'https://a.example', apiKey:'private' })
  manager.store.value.models.push({ id:'import', nodeId:'api', remoteModelId:'fast' })
  const topology = new NetworkTopology(manager)
  const { network } = topology.describe({})
  assert.deepEqual(network.endpointIds, ['service','import'])
  network.layout.placements.push({ modelId:'import', nodeIds:['local','worker'] })
  topology.update({ action:'save', revision:network.revision, layout:network.layout })
  const initial = [structuredClone(manager.store.value.models.at(-1))]
  topology.attachProfiles(initial)
  assert.deepEqual(initial[0].nodeIds,['local','worker'])
  manager.store.value.nodes.at(-1).baseURL='https://b.example'
  const changed = [structuredClone(manager.store.value.models.at(-1))]
  topology.attachProfiles(changed)
  assert.equal(changed[0].nodeIds,undefined)
  assert.deepEqual(topology.source().layout.placements,[])
})

test('controller metadata is inherited without allowing an edited link to inherit a historical measurement', () => {
  const manager = setup()
  const plan = { models:[{ id:'pinned', nodeIds:['local','worker'] }], topology:{
    nodes:manager.store.value.nodes.map(({id,name})=>({id,name})),
    links:[{id:'rail',from:'local',to:'worker',medium:'dac',speedGbps:200,direct:true,measuredGbps:98}],
  } }
  const api = new NetworkTopology(manager, { plan:() => plan })
  const { revision, layout } = api.source()
  layout.links[0].medium='thunderbolt'
  api.update({ action:'save', revision, layout })
  const updated = api.describe(structuredClone(plan))
  assert.equal(updated.topology.links[0].medium,'thunderbolt')
  assert.equal(updated.topology.links[0].direct,true)
  assert.equal(updated.topology.links[0].measuredGbps,undefined)
  assert.equal(plan.topology.links[0].medium,'dac')
  assert.deepEqual(updated.models, plan.models)
})

test('editing a device resolves plan aliases while preserving original link observations and indirect paths', () => {
  const manager = setup()
  const plan = { models:[{nodeIds:['local','dns-worker']}],topology:{
    nodes:[{id:'local', hostname:'head'}, {id:'worker', aliases:['dns-worker']}],
    links:[{id:'network',medium:'ethernet',from:'head',to:'dns-worker',direct:false, speedGbps:25,
      historicalMeasurement:{measuredGbps:19}, status:'historical'}],
  } }
  const api = new NetworkTopology(manager,{plan:()=>plan})
  const {layout,revision}=api.source()
  assert.deepEqual(layout.devices.map(device=>device.id),['local','worker'])
  assert.equal(layout.links[0].to,'worker')
  layout.devices[0].machineModel='New host name'
  api.update({action:'save',revision,layout})
  const link=api.describe(plan).topology.links[0]
  assert.equal(link.direct,false)
  assert.equal(link.historicalMeasurement.measuredGbps,19)
})
