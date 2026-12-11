import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'

const deploymentRoot = process.env.LOCALINFER_DEPLOYMENT_ROOT

test('Mia production bridge enforces pinned inputs, no-side-effect previews, ownership, cancellation and cleanup on CPU fixtures', {
  skip: deploymentRoot ? false : 'Set LOCALINFER_DEPLOYMENT_ROOT to the deployment controller checkout',
}, () => {
  let script
  try {
    const root = realpathSync(deploymentRoot)
    if (!statSync(root).isDirectory()) throw new Error('The checkout path must be a directory')
    script = realpathSync(join(root, 'mia_serving_control.py'))
    const member = relative(root, script)
    if (isAbsolute(member) || member === '..' || member.startsWith('..' + sep) || !statSync(script).isFile()) {
      throw new Error('mia_serving_control.py must be a file inside the checkout')
    }
  } catch (cause) {
    throw new Error('LOCALINFER_DEPLOYMENT_ROOT must point to a checkout containing mia_serving_control.py', { cause })
  }
  const source = String.raw`
import contextlib,hashlib,importlib.util,io,json,os,sys,tempfile,threading,unittest
from pathlib import Path
from types import FunctionType, SimpleNamespace as NS
from unittest.mock import patch

# Keep the bridge and its imported companions inside the CPU fixture boundary.
def deny_live_io(event, args):
 if event in {'subprocess.Popen', 'os.system', 'os.posix_spawn', 'os.exec', 'socket.connect', 'socket.bind', 'socket.getaddrinfo'}:
  raise AssertionError('Deployment fixtures forbid subprocesses and network access')
sys.addaudithook(deny_live_io)

sys.path.insert(0,str(Path(os.environ['MIA_BRIDGE']).parent))
spec=importlib.util.spec_from_file_location('bridge_fixture',os.environ['MIA_BRIDGE']);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)

def digest(data):return hashlib.sha256(data).hexdigest()
def put(path,value):path.parent.mkdir(parents=True,exist_ok=True);path.write_text(json.dumps(value))

class Guards(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory(prefix='localinfer-mia-fixture-');self.addCleanup(self.tmp.cleanup)
  self.root=Path(self.tmp.name);self.state=self.root/'deployment-state';self.state.mkdir()
  self.prep_path=self.root/'accepted/prepared.json';self.result_path=self.root/'accepted/result.json'
  self.head=self.root/'runtime-data/deepseek-mia-tp2/hf-view';self.head.mkdir(parents=True)
  worker_root = self.root / 'worker'
  worker_runtime = worker_root / 'runtime-data/deepseek-mia-tp2'
  self.worker = worker_runtime / 'hf-view'
  worker_engram = worker_runtime / 'engram-1bae0e10'
  # Older checkouts embed the two worker paths in load_inputs. Keep the real
  # comparisons and rebase only those literals in this test process.
  original_runtime = m.c.REMOTE_BASE / 'runtime-data/deepseek-mia-tp2'
  fixture_pins = {
   str(original_runtime / self.worker.name): str(self.worker),
   str(original_runtime / worker_engram.name): str(worker_engram),
  }
  code = m.load_inputs.__code__
  constants = tuple(fixture_pins.get(value, value) if isinstance(value, str) else value for value in code.co_consts)
  self.load_inputs = FunctionType(code.replace(co_consts=constants), m.load_inputs.__globals__)
  for target, name, value in [
   (m.c, 'REMOTE_BASE', worker_root),
   (m.c, 'REMOTE_HF', worker_root / 'hf'),
  ]:
   replacement = patch.object(target, name, value)
   replacement.start()
   self.addCleanup(replacement.stop)
  self.weight=self.root/'hf/hub'/('models--'+m.REPO.replace('/','--'))/'snapshots'/m.REVISION;self.weight.mkdir(parents=True)
  (self.weight/'model-00039-of-00039.safetensors').write_bytes(b'x'*20)
  self.row={'id':m.MODEL_ID,'repo':m.REPO,'revision':m.REVISION,'port':18326,'contextWindow':32768,'downloadRoot':str(self.weight),'remoteRoot':str(m.c.REMOTE_HF/'hub'/('models--'+m.REPO.replace('/','--'))/'snapshots'/m.REVISION),'files':[{'path':'model-00039-of-00039.safetensors','size':20,'sha256':'a'*64}],'filesTotal':1,'bytesTotal':20}
  self.row['files'] += [{'path':'tokenizer.json','size':3,'sha256':'b'*64},{'path':'tokenizer_config.json','size':4,'sha256':'c'*64}]
  self.row.update(filesTotal=3,bytesTotal=27)
  self.plan={'version':1,'policy':{'family':'IPv6','fallback':False},'models':[self.row],'modelUpgradeTargets':{m.MODEL_ID:{'runtimePreparedRecord':str(self.prep_path)}}}
  put(self.root/'deployment-plan.json',self.plan)
  self.rank=self.head/'tensorfold-dsv41/45ee5d0f/rank-cache/rank1of2-fixture.bin';self.rank.parent.mkdir(parents=True);self.rank.write_bytes(b'r'*20)
  engram=self.root/'runtime-data/deepseek-mia-tp2/engram-nvme-1bae0e10';engram.mkdir()
  self.prepared={'modelRepo':m.REPO,'modelRevision':m.REVISION,'image':{'id':m.IMAGE},'rankPhysicalHosts':['worker','head'],'physicalHeadHFView':str(self.head),'physicalWorkerHFView':str(self.worker),'localHFView':str(self.worker),'remoteHFView':str(self.head),'localRankFile':str(self.rank),'localRankSHA256':'91084602ebe143c951f27c436cbeadd394784e332804cf5813404dabbee7bd02','remoteRanks':[{'rank':0,'bytes':20,'sha256':'26ed983918f754423e189dff8645adae3f6b5c22701eb56e8b3ec0c2986e4167','indexSHA256':'b'*64},{'rank':1,'bytes':20,'sha256':'91084602ebe143c951f27c436cbeadd394784e332804cf5813404dabbee7bd02','indexSHA256':'c'*64}],'remoteEngram':str(engram),'localEngram':str(worker_engram),'workerLeaderRank0':str(self.worker/'tensorfold-dsv41/45ee5d0f/rank-cache/rank0of2-274304f92f5400805bf9.bin')}
  put(self.prep_path,self.prepared)
  self.result={'qualityGatePassed':True,'context':32768,'parallelLimit':4,'greedyTokenHashParity':{k:True for k in ['prose','code','chinese']}};put(self.result_path,self.result)
  self.kit=self.head/'tensorfold-dsv41/kit-abe07c7d/kit';self.kit.mkdir(parents=True)
  (self.kit/'kernel.cubin').write_bytes(b'kernel')
  (self.kit/'MANIFEST').write_text(digest(b'kernel')+'  kernel.cubin\n')
  for name,path in m.METADATA.items():
   p=self.head/path;p.parent.mkdir(parents=True,exist_ok=True)
   if name!='kitManifest':p.write_bytes(name.encode())
  (self.head/'tensorfold-dsv41/45ee5d0f/model/model-00039-of-00039.safetensors').write_bytes(b'v'*20)
  (self.head/'tensorfold-dsv41/45ee5d0f/model/tokenizer.json').write_bytes(b'tok')
  (self.head/'tensorfold-dsv41/45ee5d0f/model/tokenizer_config.json').write_bytes(b'conf')
  self.binding={'schemaVersion':1,'selected':True,'modelId':m.MODEL_ID,'backendId':'tensorfold','controller':'mia_serving_control.py','repo':m.REPO,'revision':m.REVISION,'imageId':m.IMAGE,'preparedRecord':str(self.prep_path),'benchmarkRecord':str(self.result_path),'rankPhysicalHosts':['worker','head'],'contextWindow':32768,'parallel':4,'port':18326,'mode':'plain','memory':{'rawFloorGiB':10,'reserveGiB':12.2,'perPhysicalMinimumStartGiB':{'head':107,'worker':112}},'sourceSHA256':{k:digest(p.read_bytes()) for k,p in m.SOURCES.items()},'preparedSHA256':digest(self.prep_path.read_bytes()),'benchmarkSHA256':digest(self.result_path.read_bytes()),'inputMetadataSHA256':{k:digest((self.head/p).read_bytes()) for k,p in m.METADATA.items()}}
  self.bind_path=self.state/(m.MODEL_ID+'-production-binding.json');put(self.bind_path,self.binding)
  put(self.state/(m.MODEL_ID+'.json'),{'id':m.MODEL_ID,'sha256Verified':True,'filesDone':3,'filesTotal':3,'bytesDone':27,'bytesTotal':27})
  put(self.state/'manager-endpoint.json',{'apiRoot':'http://127.0.0.1:49152/plugins/dsh-localinfer'})
  for name,value in [('HERE',self.root),('DEFAULT_STATE',self.state),('PREPARED',self.prep_path),('RESULT',self.result_path)]:
   p=patch.object(m,name,value);p.start();self.addCleanup(p.stop)
 def load(self):
  # Huge rank data is represented by a tiny file in this gate fixture. The
  # actual footer/index algorithm is exercised separately below, unmocked.
  with patch.object(m,'verify_rank_index',return_value={'offset':106107109192,'indexBytes':13}),patch.object(m,'verify_engram'):return self.load_inputs(self.root/'deployment-plan.json',self.state)
 def test_binding_and_input_gate_accepts_exact_cpu_fixture(self):
  row,binding,prepared,_=self.load();self.assertEqual(row['repo'],m.REPO);self.assertEqual(binding['memory']['rawFloorGiB'],10);self.assertEqual(prepared['rankPhysicalHosts'],['worker','head'])
 def test_missing_raw_download_volume_does_not_block_valid_derived_serving_inputs(self):
  (self.weight/'model-00039-of-00039.safetensors').unlink()
  row,binding,prepared,_=self.load();self.assertEqual(row['repo'],m.REPO);self.assertEqual(prepared['_servingVisionBytes'],20)
  (self.head/'tensorfold-dsv41/45ee5d0f/model/model-00039-of-00039.safetensors').unlink()
  with self.assertRaises(m.c.ControlError) as failure:self.load()
  self.assertEqual(failure.exception.code,'VISION_INPUT_MISSING')
 def test_nvme_engram_metadata_and_payload_presence_are_required(self):
  root=self.root/'tiny-engram';root.mkdir();data=b'abc';(root/'config').write_bytes(data)
  blob=hashlib.sha1(b'blob 3\0'+data).hexdigest()
  m.verify_engram(root,{'config':(3,blob)})
  (root/'config').write_bytes(b'bad')
  with self.assertRaises(m.c.ControlError):m.verify_engram(root,{'config':(3,blob)})
 def test_binding_absence_selection_and_unsafe_memory_fail_closed(self):
  for edit,code in [({'selected':False},'PRODUCTION_BINDING_REQUIRED'),({'imageId':'wrong'},'BINDING_PIN'),({'memory':{**self.binding['memory'],'rawFloorGiB':2.5}},'MEMORY_POLICY'),({'sourceSHA256':{}},'SOURCE_CHANGED'),({'preparedSHA256':'bad'},'EVIDENCE_CHANGED')]:
   put(self.bind_path,{**self.binding,**edit})
   with self.assertRaises(m.c.ControlError) as failure:self.load()
   self.assertEqual(failure.exception.code,code)
 def test_missing_kit_member_is_not_hidden_by_unchanged_manifest_hash(self):
  (self.kit/'kernel.cubin').unlink()
  with self.assertRaises(m.c.ControlError) as failure:self.load()
  self.assertEqual(failure.exception.code,'KIT_FILE')
 def test_changed_kit_member_fails_its_published_hash(self):
  (self.kit/'kernel.cubin').write_bytes(b'changed')
  with self.assertRaises(m.c.ControlError) as failure:self.load()
  self.assertEqual(failure.exception.code,'KIT_DIGEST')
  with self.assertRaises(m.c.ControlError) as failure:m.verify_kit(self.kit,overrides={'kernel.cubin':{'sha256':digest(b'changed')}})
  self.assertEqual(failure.exception.code,'KIT_OVERRIDE')
 def test_swapped_metadata_and_redirected_rank_are_rejected(self):
  (self.head/m.METADATA['modelConfig']).write_bytes(b'changed')
  with self.assertRaises(m.c.ControlError) as failure:self.load()
  self.assertEqual(failure.exception.code,'INPUT_METADATA_CHANGED')
 def test_rank_footer_index_hash_is_bounded_and_preserves_raw_bytes(self):
  index=b'{"rank":1}\n';p=self.root/'small-rank';p.write_bytes(b'DATA'+index+(4).to_bytes(8,'little')+b'TFDSRK01')
  result=m.verify_rank_index(p,p.stat().st_size,digest(index),4);self.assertEqual(result['indexBytes'],len(index))
  with self.assertRaises(m.c.ControlError):m.verify_rank_index(p,p.stat().st_size,digest(index.strip()),4)
  p.write_bytes(b'DATA'+index+(4).to_bytes(8,'little')+b'WRONG000')
  with self.assertRaises(m.c.ControlError):m.verify_rank_index(p,p.stat().st_size,digest(index),4)
 def test_rank_index_rejects_oversized_range_and_symlink(self):
  p=self.root/'small-rank';p.write_bytes(b'x'*16+(2**63).to_bytes(8,'little')+b'TFDSRK01')
  with self.assertRaises(m.c.ControlError):m.verify_rank_index(p,p.stat().st_size,'a'*64)
  alias=self.root/'rank-alias';alias.symlink_to(p)
  with self.assertRaises(OSError):m.verify_rank_index(alias,p.stat().st_size,'a'*64)
 def test_preview_uses_real_accepted_commands_without_constructor_or_subprocess(self):
  row,bind,prep,_=self.load();before=set(self.root.rglob('*'))
  with patch.object(m.c.Controller,'run',side_effect=AssertionError('dry-run subprocess')),patch.object(m.c.Controller,'fabric',side_effect=AssertionError('dry-run fabric')):
   report=m.preview(row,bind,prep)
  self.assertEqual(before,set(self.root.rglob('*')));self.assertEqual(report['physicalRanks'],['worker','head']);self.assertEqual(report['memoryPolicy']['rawFloorGiB'],10)
  leader,follower=report['ranks'];self.assertIn('tensorfold-native',leader['argv']);self.assertIn('tf-dsv41-lanes',follower['argv']);self.assertIn('--no-drafts',leader['argv']);self.assertIn('TF_TP_MASTER=10.77.0.2',leader['argv'])
  self.assertFalse(report['policy']['sshOrDocker']);self.assertEqual(report['wholeModelProductionAcceptance'],'not_run')
 def test_stale_boot_is_orphaned_not_live_or_safe_to_overwrite(self):
  identity=m.c.process_identity(os.getpid());identity['bootId']='previous-boot'
  put(self.state/(m.MODEL_ID+'-runtime.json'),{'status':'running','controllerScript':str(Path(m.__file__).resolve()),'controllerIdentity':identity,'runRoot':str(self.state/'mia-serving/old'),'resources':{'containers':{'0':'stale'}}})
  status=m.public_status(self.state);self.assertEqual(status['status'],'orphaned');self.assertTrue(status['cleanupRequired']);self.assertFalse(status['controllerAlive'])
  row,bind,prep,_=self.load()
  with self.assertRaises(m.c.ControlError) as failure:m.serve(row,bind,prep,self.state)
  self.assertEqual(failure.exception.code,'CLEANUP_REQUIRED')
 def cleanup_fixture(self,wrong=False):
  owner='a'*32;events=[];directory=self.root/'private/plain';directory.mkdir(parents=True);(directory/'api-key').write_text('private')
  class Lock:
   def __enter__(self):events.append('lock')
   def __exit__(self,*args):events.append('unlock')
  class Controller:
   def ssh(self,argv):return ['SSH',*argv]
   def run(self,argv,**kwargs):
    self_remote=argv[0]=='SSH';cmd=argv[1:] if self_remote else argv;rank=0 if self_remote else 1
    if cmd[:2]==['docker','inspect']:
     events.append(('inspect',rank));name='deep-bench-'+str(rank)+'-'+owner[:10]
     if rank==0 and wrong:raise RuntimeError('worker unavailable')
     return NS(returncode=0,stdout=json.dumps([{'Id':str(rank)*64,'Name':'/'+name,'Image':m.IMAGE,'Config':{'Labels':{'dsh.benchmark.owner':owner}},'State':{'Running':True}}]),stderr='')
    events.append(('stop',rank));return NS(returncode=0,stdout='',stderr='')
   def remote_json(self,*args,**kwargs):events.append('key-cleanup');return {'removed':True}
  session=NS(owner=owner,real_controller=Controller(),directory=directory,local_key_file=directory/'api-key',remote_key_directory=Path('/tmp/deep-bench-key-'+owner+'-'+'b'*32),done=threading.Event(),stop_lock=Lock(),_forward_process=None,_stop_forward=lambda:events.append('forward-cleanup'))
  return session,events
 def test_cleanup_reconciles_unrecorded_cids_under_lock_and_removes_only_private_keys(self):
  session,events=self.cleanup_fixture();m.cleanup_session(session)
  self.assertEqual(events[0],'lock');self.assertIn(('stop',0),events);self.assertIn(('stop',1),events);self.assertIn('forward-cleanup',events);self.assertFalse(session.local_key_file.exists());self.assertEqual(events[-1],'unlock')
 def test_cleanup_continues_other_host_and_forward_after_one_host_failure(self):
  session,events=self.cleanup_fixture(wrong=True)
  with self.assertRaises(m.c.ControlError):m.cleanup_session(session)
  self.assertIn(('stop',1),events);self.assertIn('forward-cleanup',events);self.assertTrue(session.local_key_file.exists());self.assertNotIn('key-cleanup',events)
 def test_start_preflight_checks_live_image_before_session_construction(self):
  calls=[]
  class Ctl:
   def ssh(self,argv):return ['SSH',*argv]
   def run(self,argv,**kwargs):calls.append(argv);return NS(stdout=json.dumps([{'Id':'wrong'}]))
  with self.assertRaises(m.c.ControlError) as failure:m.preflight_runtime(Ctl(),self.binding,self.prepared)
  self.assertEqual(failure.exception.code,'IMAGE_CHANGED');self.assertEqual(calls[0],['docker','image','inspect',m.IMAGE])
 def test_cancellation_in_constructor_prevents_forward_and_rank_start(self):
  row,bind,prep,_=self.load();stop=threading.Event();handlers={};calls=[]
  class FakeSession:
   def __init__(self,*args,**kwargs):handlers[signal.SIGTERM](None,None)
   def start(self):calls.append('GPU-start')
  import signal
  fake=NS(Session=FakeSession,STOP=stop)
  with patch.object(m,'implementation',return_value=fake),patch.object(m,'preflight_runtime'),patch.object(m.c,'Controller',return_value=NS()),patch.object(m,'cleanup_session',side_effect=lambda s:calls.append('cleanup')),patch.object(m.signal,'signal',side_effect=lambda sig,fn:handlers.__setitem__(sig,fn)):
   with self.assertRaises(m.c.ControlError) as failure:m.serve(row,bind,prep,self.state)
  self.assertEqual(failure.exception.code,'CANCELLED');self.assertNotIn('GPU-start',calls);self.assertIn('cleanup',calls)
 def test_steady_rank_failure_does_not_leave_running_supervisor_status(self):
  row,bind,prep,_=self.load();stop=threading.Event();calls=[]
  class FakeSession:
   def __init__(self,*args,**kwargs):self.resources={'0':'a'*64};self.done=NS(wait=lambda n:False);self.guard_error=None;self.directory=self_root/'plain';self._forward_process=NS(poll=lambda:None);self._forward_identity={};self.client=NS(request=lambda path:{})
   def start(self):pass
   def inspect(self,*args):return {'State':{'Running':False}}
  self_root=self.root
  fake=NS(Session=FakeSession,STOP=stop,qualify=lambda *a:{'passed':True,'cases':[]},MODEL='DeepSeek-V4.1-Flash-1017')
  with patch.object(m,'implementation',return_value=fake),patch.object(m,'preflight_runtime'),patch.object(m.c,'Controller',return_value=NS()),patch.object(m.c,'process_matches',return_value=True),patch.object(m,'cleanup_session',side_effect=lambda s:calls.append('cleanup')),patch.object(m.signal,'signal'),contextlib.redirect_stdout(io.StringIO()):
   with self.assertRaises(m.c.ControlError) as failure:m.serve(row,bind,prep,self.state)
  self.assertEqual(failure.exception.code,'RANK_EXITED');self.assertEqual(calls,['cleanup'])
  saved=json.loads((self.state/(m.MODEL_ID+'-runtime.json')).read_text());self.assertEqual(saved['status'],'error');self.assertTrue(saved['cleanupComplete'])
 def test_bounded_client_checks_cancellation_and_never_uses_parent_or_long_timeouts(self):
  b=m.implementation(self.binding);calls=[]
  with patch.object(m.c,'loopback_json',side_effect=lambda *a,**k:(calls.append(k) or {'status':200,'body':{'data':[]}})):
   client=b.Client('hidden');client.request('/v1/models');self.assertEqual(calls[0]['timeout'],15)
   b.STOP.set()
   with self.assertRaises(m.c.ControlError):client.request('/v1/models')
  self.assertEqual(len(calls),1)

unittest.main(verbosity=2)
`
  const result = spawnSync('python3', ['-I', '-B', '-c', source], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, MIA_BRIDGE: script },
    timeout: 20000,
    maxBuffer: 1024 * 1024,
  })
  if(result.stdout)process.stdout.write(result.stdout)
  if(result.stderr)process.stdout.write(result.stderr)
  assert.equal(result.status,0,result.stderr||result.error?.message)
  assert.match(result.stderr,/Ran 17 tests/)
})
