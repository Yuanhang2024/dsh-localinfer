import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import { mkdtemp, readdir, realpath, rm, stat } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { releaseEngineKey, spawnEngineWithKey } from '../lib/engine-auth.js'

const key = 'synthetic-engine-key'
const probe = `
import { fstatSync, readFileSync, writeSync } from 'node:fs'
const [flag, argument] = process.argv.slice(1)
const fromFile = flag === '--api-key-file'
const value = fromFile ? readFileSync(argument, 'utf8').trimEnd() : argument
const descriptor = fromFile && /\\/fd\\/3$/.test(argument)
const info = descriptor ? fstatSync(3) : null
let writeError = null
if (info) {
  try { writeSync(3, 'x') } catch (error) { writeError = error.code }
}
console.log(JSON.stringify({ flag, argument: fromFile ? argument : null,
  accepted: value === 'synthetic-engine-key' || value === '#synthetic-engine-key',
  mode: info?.mode & 0o777, links: info?.nlink, writeError }))
process.stdin.resume()
`

async function scratch(t) {
  const parent = await realpath(os.tmpdir())
  const directory = await mkdtemp(join(parent, 'localinfer-auth-test-'))
  t.after(async () => {
    const target = await realpath(directory)
    assert.equal(target, directory)
    assert.equal(dirname(target), parent)
    assert(basename(target).startsWith('localinfer-auth-test-'))
    await rm(target, { recursive: true })
  })
  return directory
}

function withFixturePaths(t, directory, noDescriptor, run) {
  const temp = t.mock.method(os, 'tmpdir', () => directory)
  const exists = fs.existsSync
  const fdesc = noDescriptor ? t.mock.method(fs, 'existsSync', path => {
    if (path === '/proc/self/fd' || path === '/dev/fd') return false
    return exists(path)
  }) : null
  syncBuiltinESMExports()
  try {
    return run()
  } finally {
    fdesc?.mock.restore()
    temp.mock.restore()
    syncBuiltinESMExports()
  }
}

function request(apiKey = key, useKeyFile = true) {
  const args = ['--input-type=module', '-e', probe, '--', '--api-key', '[managed]']
  return { file: process.execPath, args, keyIndex: args.length - 1, apiKey, useKeyFile,
    options: { stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true } }
}

async function checkChild(child, verify) {
  const closed = new Promise(resolve => child.once('close', resolve))
  const reader = createInterface({ input: child.stdout })
  try {
    const [line] = await Promise.race([
      once(reader, 'line'),
      closed.then(code => { throw new Error(`Engine fixture exited before reporting results (${code}).`) }),
    ])
    assert.equal(child.spawnargs.some(arg => arg === '[managed]'), false)
    const result = JSON.parse(line)
    assert.equal(result.accepted, true)
    await verify(result)
  } finally {
    reader.close()
    child.stdin.end()
    await closed
  }
}

const descriptor = process.platform === 'linux' && fs.existsSync('/proc/self/fd') ? '/proc/self/fd/3'
  : process.platform !== 'win32' && fs.existsSync('/dev/fd') ? '/dev/fd/3' : null

test('file authentication passes an unlinked read-only POSIX descriptor', { skip: !descriptor, timeout: 8000 }, async t => {
  const directory = await scratch(t)
  const child = withFixturePaths(t, directory, false, () => spawnEngineWithKey(request()))
  await checkChild(child, async result => {
    assert.equal(result.flag, '--api-key-file')
    assert.equal(result.argument, descriptor)
    assert.equal(result.mode, 0o600)
    assert.equal(result.links, 0)
    assert.equal(result.writeError, 'EBADF')
    assert(!child.spawnargs.includes(key))
    assert.equal(releaseEngineKey(child), true)
    assert.deepEqual(await readdir(directory), [])
  })
})

test('POSIX named file authentication supports early release and retries failed cleanup', { skip: process.platform === 'win32', timeout: 8000 }, async t => {
  const directory = await scratch(t)
  const input = request()
  const child = withFixturePaths(t, directory, true, () => spawnEngineWithKey(input))
  await checkChild(child, async result => {
    assert.equal(result.flag, '--api-key-file')
    assert.equal(dirname(dirname(result.argument)), directory)
    assert.equal((await stat(dirname(result.argument))).mode & 0o777, 0o700)
    assert.equal((await stat(result.argument)).mode & 0o777, 0o600)
    assert(!child.spawnargs.includes(key))
    assert.equal(input.args.at(-1), '[managed]')

    const blocked = t.mock.method(fs, 'unlinkSync', () => { throw Object.assign(new Error('Fixture unlink failure'), { code: 'EBUSY' }) })
    syncBuiltinESMExports()
    try {
      assert.equal(releaseEngineKey(child), false)
      assert(fs.existsSync(result.argument))
    } finally {
      blocked.mock.restore()
      syncBuiltinESMExports()
    }
    assert.equal(releaseEngineKey(child), true)
    assert.equal(releaseEngineKey(child), true)
    assert.deepEqual(await readdir(directory), [])
  })
})

test('named-file cleanup runs after exit and both kinds of spawn failure', { skip: process.platform === 'win32', timeout: 8000 }, async t => {
  const directory = await scratch(t)
  const child = withFixturePaths(t, directory, true, () => spawnEngineWithKey(request()))
  await checkChild(child, result => {
    assert.equal(result.flag, '--api-key-file')
    assert(fs.existsSync(result.argument))
  })
  assert.deepEqual(await readdir(directory), [])

  const missing = withFixturePaths(t, directory, true, () => spawnEngineWithKey({ ...request(), file: join(directory, 'missing-engine') }))
  const closed = new Promise(resolve => missing.once('close', resolve))
  const error = await new Promise(resolve => missing.once('error', resolve))
  assert.equal(error.code, 'ENOENT')
  await closed
  assert.equal(releaseEngineKey(missing), true)
  assert.deepEqual(await readdir(directory), [])

  assert.throws(() => withFixturePaths(t, directory, true, () => spawnEngineWithKey({ ...request(), file: null })), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.deepEqual(await readdir(directory), [])
})

test('permission setup errors stop file authentication before spawning', { skip: process.platform === 'win32' }, async t => {
  const directory = await scratch(t)
  const permission = t.mock.method(fs, 'chmodSync', () => { throw Object.assign(new Error('Fixture permissions failure'), { code: 'EPERM' }) })
  syncBuiltinESMExports()
  try {
    assert.throws(() => withFixturePaths(t, directory, true, () => spawnEngineWithKey({ ...request(), file: null })),
      { code: 'ENGINE_KEY_FILE_UNAVAILABLE' })
  } finally {
    permission.mock.restore()
    syncBuiltinESMExports()
  }
  assert.deepEqual(await readdir(directory), [])
})

test('leading comment characters and engines without key-file support retain inline authentication', { timeout: 8000 }, async t => {
  for (const input of [request('#' + key), request(key, false)]) {
    const child = spawnEngineWithKey(input)
    await checkChild(child, result => {
      assert.equal(result.flag, '--api-key')
      assert.equal(child.spawnargs.at(-1), input.apiKey)
      assert.equal(releaseEngineKey(child), true)
    })
  }
})

test('Windows named engine keys inherit the protected current-user DACL', { skip: process.platform !== 'win32', timeout: 15000 }, async t => {
  const directory = await scratch(t)
  const child = withFixturePaths(t, directory, false, () => spawnEngineWithKey(request()))
  await checkChild(child, async result => {
    assert.equal(result.flag, '--api-key-file')
    assert.equal(dirname(dirname(result.argument)), directory)
    assert(!child.spawnargs.includes(key))
    const systemRoot = process.env.SystemRoot
    const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const query = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `
$ErrorActionPreference = 'Stop'
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$directory = [System.IO.Directory]::GetAccessControl($env:LOCALINFER_TEST_KEY_DIRECTORY)
$file = [System.IO.File]::GetAccessControl($env:LOCALINFER_TEST_KEY_FILE)
if (!$directory.AreAccessRulesProtected) { exit 1 }
foreach ($security in @($directory, $file)) {
  $rules = $security.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
  if ($rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $sid -or $rules[0].AccessControlType -ne 'Allow') { exit 2 }
}
`], {
      env: { SystemRoot: systemRoot, LOCALINFER_TEST_KEY_DIRECTORY: dirname(result.argument), LOCALINFER_TEST_KEY_FILE: result.argument },
      shell: false, windowsHide: true, stdio: 'ignore', timeout: 5000, killSignal: 'SIGKILL',
    })
    assert.equal(query.status, 0)
    assert.equal(releaseEngineKey(child), true)
    assert.deepEqual(await readdir(directory), [])
  })
})
