import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { ConfigStore } from '../lib/config.js'
import { DeploymentManager } from '../lib/deployments.js'

const python = '/usr/bin/python3'
const linux = { skip: process.platform !== 'linux' || !existsSync(python), timeout: 15000 }
const id = 'managed-recipe'
const json = file => JSON.parse(readFileSync(file, 'utf8'))
const save = (file, data) => writeFileSync(file, JSON.stringify(data))
const changes = async (predicate, label) => {
  const end = Date.now() + 6000
  while (!predicate()) { assert(Date.now() < end, label); await delay(30) }
}

// No sockets, network, GPU or external adapters. The fixture creates only a
// receipt, and refuses a stop outside the real admission lock.
const controller = String.raw`import contextlib, fcntl, hashlib, json, os, sys, time
from pathlib import Path
base = Path(__file__).resolve().parent
root = base / 'deployment-state'
def load_model(path, name): return {'id':name,'fingerprint':'v1'}
@contextlib.contextmanager
def lock_file(path):
    with path.open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield
class Controller:
    def __init__(self, model, directory, require_manager):
        assert not require_manager
        self.id = model['id']
        self.cancelled = False
        self.lock_path = directory/(self.id+'-control.lock')
        self.path = directory/(self.id+'-runtime.json')
        self.state = json.loads(self.path.read_text()) if self.path.exists() else {}
    def _stop_tensorfold_rank(self, probe): pass
    def heartbeat(self):
        if self.cancelled: (root/'cancelled').touch()
    def start(self):
        if (root/'race').exists():
            self.path.write_text(json.dumps({'resources':{'containers':{'local':{'id':'other'}}}}))
        with lock_file(self.lock_path):
            if (root/'transition').exists(): return self.launch_tensorfold_ranks()
            return create(self, self.id)
    def launch_tensorfold_ranks(self):
        (root/'creating').touch()
        until=time.monotonic()+4
        while not (root/'finish').exists() and time.monotonic()<until: time.sleep(.02)
        self.heartbeat()
        if self.cancelled: raise RuntimeError('lost the rank receipt')
        return create(self, self.id)
    def stop(self):
        with (root/(self.id+'-control.lock')).open() as lock:
            try: fcntl.flock(lock, fcntl.LOCK_EX|fcntl.LOCK_NB)
            except BlockingIOError: pass
            else: raise RuntimeError('stop must hold the controller lock')
        with (root/'stops').open('a') as fp: fp.write(self.id+'\n')
        self.state['status'] = 'stopped'
def main(argv):
    assert argv[0]=='start'
    return Controller({'id':argv[1]},root,False).start()
def create(self,name):
        if (root/'slow').exists(): time.sleep(.35)
        self.heartbeat()
        identity = dict(pid=os.getpid(), startTicks=Path('/proc/self/stat').read_text().rsplit(') ',1)[1].split()[19],
          bootId=Path('/proc/sys/kernel/random/boot_id').read_text().strip(),
          commandHash=hashlib.sha256(Path('/proc/self/cmdline').read_bytes()).hexdigest())
        if (root/'replaced').exists(): identity['startTicks']='different'
        value = dict(id=name, status='running', controllerIdentity=identity, operation='start', planFingerprint='v1',
          ownerId='reused-owner', resources={'containers':{'local':{'id':str(os.getpid()),'startedAt':'now'}}})
        if (root/'race').exists(): value['resources']=json.loads(self.path.read_text())['resources']
        self.path.write_text(json.dumps(value))
        return 1 if (root/'race').exists() or (root/'failed').exists() else 0
`

const mia = `set -euo pipefail
[[ $1 == --start && $2 == 'literal ; $name' ]]
exec 9>>runtime/state/start.lock
flock -n 9
if [[ -e refuse ]]; then exit 2; fi
support="$PWD/localinfer_recipe.py"
if [[ -e delay ]]; then sleep .45; fi
/usr/bin/python3 -I "$support" lifecycle replace 30 10 || exit 2
printf mine > runtime/state/generation
if [[ -e smoke-failure ]]; then exit 2; fi
`
const support = String.raw`import fcntl, os
from dataclasses import dataclass
from pathlib import Path
BINDING = {'id':'managed-recipe'}
STATE_DIR = Path.cwd()/'runtime/state'
@dataclass(frozen=True)
class Item:
    status:str
    id:str
    env:tuple=()
def observe_service(expected=None):
    with (STATE_DIR/'start.lock').open() as lock:
        try: fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError: pass
        else: raise AssertionError('not holding the lock')
    prefix = (STATE_DIR/'generation').read_text()
    return [Item('stopped' if (STATE_DIR/('stopped'+str(i))).exists() else 'running',prefix+str(i)) for i in range(3)]
def fence_observations(before,after):
    return [value if old.id == value.id else Item('unknown','') for old,value in zip(before,after)]
def guarded_action(rank,item,operation,timeout):
    assert operation=='stop' and item.id.startswith('mine')
    index=item.id[-1]
    if index=='2': assert all((STATE_DIR/('stopped'+str(i))).is_file() for i in (0,1))
    (STATE_DIR/('stopped'+index)).write_text(item.id)
    return not (STATE_DIR/'natural-exit').exists()
def watchdog(rank, expected=''): return 'absent'
`

function fixture(t, kind = 'controller') {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'localinfer-exit-fixture-'))
  const cluster = join(root, 'cluster'), state = join(cluster, 'deployment-state'), source = join(cluster, 'deployment-plan.json')
  const stage = join(cluster, 'stage'), runtime = join(stage, 'runtime/state')
  mkdirSync(state, { recursive: true })
  mkdirSync(runtime, { recursive: true })
  writeFileSync(join(cluster, 'deployment_control.py'), controller)
  writeFileSync(join(stage, 'launch_localinfer.sh'), mia)
  writeFileSync(join(stage, 'localinfer_recipe.py'), support)
  writeFileSync(join(stage, 'localinfer-recipe.json'), '{}')
  const row = { id, port: 18075, repo: 'fixture/local', revision: 'one', engine: 'TensorFold TP2', modelCapabilities: {}, files: [] }
  if (kind === 'mia') Object.assign(row, { lifecycleBackend: 'external-endpoint', launchRecipe: { kind: 'mia-tensorfold-tp2', root: 'stage' } })
  const plan = { version: 1, models: [row] }
  save(source, plan)
  const dataDir = join(root, 'settings')
  const store = new ConfigStore({ dataDir })
  const notices = [], manager = { store, log: (_, text) => notices.push(text), get config() { return store.value } }
  const d = new DeploymentManager({ root, manager, execImpl: () => assert.fail('no live checks') })
  const binding = () => d.catalog.binding(plan, row)
  const policy = (value, revision = binding().catalogRevision) => d.action({ id, action:'set-exit-policy', revision, stopWithPlugin: value })
  const command = kind === 'mia' ? { argv:['/usr/bin/bash', join(stage, 'launch_localinfer.sh'), '--start', 'literal ; $name'], cwd:stage, env:{PATH:'/usr/bin:/bin'} }
    : { argv:d.controllerArgv(row, d.controlScript), cwd:cluster, env:d.controllerEnv(d.controlScript) }
  const launch = async () => {
    const job = {operation:'start', status:'starting'}
    const started = d.launchEditor.spawnJob(row, command, job, () => { job.status = 'running' })
    const [{ worker }] = [...d.exit.leases].slice(-1)
    const ended = once(worker, 'close')
    await started
    return {job, worker, ended}
  }
  const stopFile = join(state, 'stops'), receipt = join(state, id+'-runtime.json')
  t.after(async () => {
    const pending = [...d.exit.leases].map(({worker}) => once(worker, 'close'))
    d.close()
    await Promise.allSettled(pending)
    assert.equal(realpathSync(root), resolve(root))
    assert(root.startsWith(join(realpathSync(tmpdir()), 'localinfer-exit-fixture-')))
    rmSync(root, { recursive:true, force:true })
  })
  return { root, cluster, row, plan, source, stage, runtime, dataDir, state, store, d, policy, binding, notices, launch, stopFile, receipt }
}

test('policy defaults on per binding, survives reopen, and cannot adopt external endpoints or stale revisions', linux, async t => {
  const f = fixture(t), { d, store, plan, row, policy, binding } = f
  const first = binding(), original = json(f.source)
  assert.equal(first.stopWithPlugin, true)
  assert.equal(d.exit.managed(first.identity), false)
  assert.deepEqual(await policy(false), { ok:true, id, stopWithPlugin:false })
  assert.equal(binding().stopWithPlugin, false)
  const reopened = new DeploymentManager({ root:f.root, manager: {store:new ConfigStore({dataDir:f.dataDir})} })
  assert.equal(reopened.catalog.binding(plan,row).stopWithPlugin,false)
  reopened.close()
  const revision = store.value.revision
  for (const value of [undefined, 'false', 0, null, {}]) await assert.rejects(policy(value), {status:400})
  await assert.rejects(policy(true,first.catalogRevision),{code:'DEPLOYMENT_CATALOG_CHANGED'})
  await assert.rejects(d.action({id,action:'set-exit-policy',revision:first.catalogRevision,stopWithPlugin:false,argv:['stop']}),{status:400})
  assert.equal(store.value.revision,revision)
  assert.deepEqual(json(f.source),original)
  row.revision = 'two'
  assert.equal(binding().stopWithPlugin,true)
  row.lifecycleBackend='external-endpoint';save(f.source,plan)
  assert.equal(d.exit.supports(row),false)
  await assert.rejects(policy(false),{status:409})
  assert.equal(d.exit.leases.size,0)
})

test('plugin close follows the last saved policy and does not wait on the rank controllers',linux,async t=>{
  for (const [first,last] of [[true,true],[true,false],[false,true],[false,false]]) {
    const f=fixture(t)
    if(!first) await f.policy(false)
    const { job,ended }=await f.launch()
    await changes(()=>job.status!=='starting','controller completed')
    assert.equal(job.status,'running',f.notices.join(' '))
    assert.equal(f.d.exit.managed(f.binding().identity),true)
    if(first!==last)await f.policy(last)
    assert(!existsSync(f.stopFile))
    f.d.close();f.d.close()
    assert.equal((await ended)[0],0)
    assert.equal(existsSync(f.stopFile),last)
    if(last)assert.equal(readFileSync(f.stopFile,'utf8'),id+'\n')
    await assert.rejects(f.policy(!last),{status:409})
  }
})

test('never stops a replacement, mismatched controller identity, changed plan/adapter, or released run',linux,async t=>{
  for (const mutation of ['other','birth','plan','adapter','release']) {
    const f=fixture(t)
    if(mutation==='birth') writeFileSync(join(f.state,'replaced'),'')
    const { job,ended }=await f.launch()
    await changes(()=>job.status!=='starting','receipt inspected')
    if(mutation==='other') {
      const record=json(f.receipt);record.resources.containers.local.startedAt='newer';save(f.receipt,record)
    } else if(mutation==='plan') save(f.source,{...f.plan,models:[{...f.row, revision:'replacement'}]})
    else if(mutation==='adapter') writeFileSync(f.d.controlScript,'raise SystemExit(1)')
    else if(mutation==='release') f.d.exit.release(id)
    f.d.close()
    assert.equal((await ended)[0],mutation==='release'?0:1,mutation)
    assert(!existsSync(f.stopFile),mutation)
  }
})

test('receipt is issued only inside the control lock; failed admission never borrows another launch',linux,async t=>{
  for (const mode of ['race','failed','other-row','cli-only']) {
    const f=fixture(t)
    if(mode==='cli-only') {
      writeFileSync(f.d.controlScript,'# third-party CLI only')
      assert.equal(f.d.exit.supports(f.row),false)
      continue
    }
    writeFileSync(join(f.state,mode),'')
    const {job,ended}=await f.launch()
    await changes(()=>job.status!=='starting','launcher completed')
    assert.equal(job.status,mode==='other-row'?'running':'error')
    if(mode==='other-row')save(f.source,{...f.plan,updatedAt:123,models:[f.row,{id:'other'}]})
    f.d.close();await ended
    assert.equal(existsSync(f.stopFile),mode!=='race',mode)
  }
})

test('losing the host during a rank create defers cancellation until after the receipt', linux, async t => {
  const f = fixture(t)
  writeFileSync(join(f.state,'transition'),'')
  const {ended} = await f.launch()
  await changes(()=>existsSync(join(f.state,'creating')), 'controller creating ranks')
  f.d.close()
  // The launcher can heartbeat inside a remote create, before it has a container id.
  await delay(320)
  writeFileSync(join(f.state,'finish'),'')
  assert.equal((await ended)[0],0)
  assert(existsSync(join(f.state,'cancelled')))
  assert.equal(readFileSync(f.stopFile,'utf8'),id+'\n')
})

test('Mia seals both ranks and sidecar under the launch lock, and never adopts a replacement or failed preflight',linux,async t=>{
  for (const mode of ['stop','keep','replace','failed','smoke-failure','natural-exit','cancel']) {
    const f=fixture(t,'mia')
    if(mode==='failed')writeFileSync(join(f.stage,'refuse'),'')
    if(mode==='smoke-failure')writeFileSync(join(f.stage,mode),'')
    if(mode==='natural-exit')writeFileSync(join(f.runtime,mode),'')
    if(mode==='cancel')writeFileSync(join(f.stage,'delay'),'')
    const {job,ended}=await f.launch()
    if(mode==='cancel')f.d.close()
    await changes(()=>job.status!=='starting','Mia launcher completed')
    assert.equal(job.status,['failed','smoke-failure','cancel'].includes(mode)?'error':'running',mode+' '+f.notices.join(' '))
    if(mode==='replace')writeFileSync(join(f.runtime,'generation'),'other')
    if(mode==='cancel')assert(!existsSync(join(f.runtime,'generation')))
    if(mode==='keep')await f.policy(false)
    f.d.close()
    assert.equal((await ended)[0],mode==='replace'?1:0,mode)
    for(const rank of [0,1,2]) assert.equal(existsSync(join(f.runtime,'stopped'+rank)),['stop','smoke-failure','natural-exit'].includes(mode),mode)
  }
})

test('SIGKILL of a disposable Host during startup still follows the lease; keep-running opts out',linux,async t=>{
  for (const keep of [false,true]) {
    const f=fixture(t)
    if (keep) await f.policy(false)
    writeFileSync(join(f.state,'slow'),'')
    const script=`
      import { DeploymentManager } from '${new URL('../lib/deployments.js',import.meta.url)}'
      import { ConfigStore } from '${new URL('../lib/config.js',import.meta.url)}'
      const root=process.cwd(), manager={store:new ConfigStore({dataDir:root+'/settings'})}
      const d=new DeploymentManager({root,manager}), row=d.plan().models[0]
      const held=setInterval(()=>{},1000)
      const result=await d.launch(d.controlScript,d.controllerArgv(row,d.controlScript).slice(3),row.id,row)
      process.send({pid:[...d.exit.leases][0].worker.pid, status:result.status})
    `
    const host=spawn(process.execPath,['--input-type=module','-e',script],{cwd:f.root,stdio:['ignore','ignore','inherit','ipc'],timeout:8000})
    const exited=once(host,'exit')
    const [info]=await once(host,'message',{signal:AbortSignal.timeout(5000)})
    assert.equal(info.status,'accepted')
    host.kill('SIGKILL')
    assert.equal((await exited)[1],'SIGKILL')
    await changes(()=>!existsSync('/proc/'+info.pid)||/\) [ZX]/.test(readFileSync('/proc/'+info.pid+'/stat','utf8')),'guardian exited')
    assert(existsSync(f.receipt))
    assert.equal(existsSync(join(f.state,'cancelled')),!keep)
    assert.equal(existsSync(f.stopFile),!keep)
  }
})
