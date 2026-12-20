import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as next } from 'node:timers/promises'
import { createPreviewTasks } from '../lib/preview-tasks.js'

function controlled(t, leaseMs) {
  const discarded = [], closed = []
  const tasks = createPreviewTasks({leaseMs,discard:plan => discarded.push(plan.planId),factory:({onProgress}) => ({
    onProgress, pause:() => true, resume:() => true, close() {closed.push(this)},
  })})
  t.after(() => tasks.clear())
  function begin(valid = () => true) {
    const result = Promise.withResolvers(), run = {}
    const {task:{id}} = tasks.start('token',valid,(verifier,signal) => {
      Object.assign(run,{signal,report:(status,bytesDone) => verifier.onProgress({status,bytesDone,bytesTotal:10})})
      return result.promise
    })
    return Object.assign(run,{control:(command='status')=>tasks.control('token',id,command),
      finish:() => result.resolve({plan:{planId:id}}), reject:result.reject, id})
  }
  return {begin,discarded,closed,tasks}
}

test('single concurrency, pause at last block, resume, result pickup and replay resistance',async t=>{
  const {begin,closed,discarded} = controlled(t)
  const job = begin()
  assert.throws(()=>begin(),{code:'RECIPE_CHECK_BUSY'})
  await next()
  job.report('running',8)
  assert.equal(job.control('pause').task.status,'pausing')
  job.report('paused',10)
  assert.equal(job.control().task.status,'paused')
  assert.equal(job.control('resume').task.status,'resuming')
  job.report('running',10)
  assert.equal(job.control().task.status,'finalizing')
  job.finish(); await next()
  assert.equal(job.control('pause').plan,undefined)
  assert.equal(job.control().plan.planId,job.id)
  assert.throws(()=>job.control(),{code:'RECIPE_STALE'})
  assert.equal(closed.length,1)
  assert.deepEqual(discarded,[])
})

test('an admitted catalog change revokes a paused worker before claiming the slot', async t=>{
  const {begin,tasks} = controlled(t)
  const job = begin();await next()
  job.report('paused',7)
  tasks.start('new-token',()=>true,async()=>({plan:{planId:'new'}}))
  assert.equal(job.signal.aborted,true)
  assert.throws(()=>job.control('resume'),{code:'RECIPE_STALE'})
  job.finish();await next()
})

test('cancel, invalidation, unload and expiration revoke even late plans; failures do not repeat',async t=>{
  const {begin,closed,discarded,tasks} = controlled(t,120000)
  t.mock.timers.enable({apis:['setTimeout']})
  for (const action of ['cancel','invalidate','unload','expire']) {
    let valid = true
    const job = begin(() => valid); await next()
    if (action === 'cancel') assert.equal(job.control('cancel').task.status,'cancelled')
    if (action === 'invalidate') valid = false
    if (action === 'unload') await tasks.clear()
    if (action === 'expire') {
      t.mock.timers.tick(119990); job.control()
      t.mock.timers.tick(119990); assert.equal(job.signal.aborted,false)
      t.mock.timers.tick(11)
    }
    assert.throws(()=>job.control(),{code:'RECIPE_STALE'})
    assert(job.signal.aborted)
    job.finish(); await next()
    assert.equal(discarded.at(-1),job.id)
  }
  const failed = begin(); await next()
  failed.reject(new Error('check failed')); await next()
  assert.throws(()=>failed.control(),/check failed/)
  assert.throws(()=>failed.control(),{code:'RECIPE_STALE'})
  const done = begin(); done.finish(); await next()
  assert.equal(done.control('cancel').task.status,'cancelled')
  assert.equal(discarded.at(-1),done.id)
  assert.equal(closed.length,6)
})
