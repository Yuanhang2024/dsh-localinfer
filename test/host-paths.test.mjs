import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveTestHost } from '../scripts/test-host-paths.mjs'

function fixture(platform, files, options = {}) {
  const inspectFile = path => files.includes(path) ? path : null
  return resolveTestHost({ platform, inspectFile, env: {}, home: '/Users/fixture', currentElectron: null, ...options })
}

test('desktop tests find an installed macOS bundle in the user Applications directory', () => {
  const root = '/Users/fixture/Applications/DeepSeek Harness.app/Contents'
  const electron = `${root}/MacOS/DeepSeek Harness`
  const archive = `${root}/Resources/app.asar`
  assert.deepEqual(fixture('darwin', [electron, archive, '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness']), {
    electron, runtimeRoot: `${archive}/dsh`,
  })
})

test('desktop tests find the Windows runtime next to the user or system installation', () => {
  const env = { LOCALAPPDATA: 'C:\\Users\\Fixture User\\AppData\\Local', ProgramFiles: 'C:\\Program Files' }
  for (const root of [
    `${env.LOCALAPPDATA}\\Programs\\DeepSeek Harness`,
    `${env.ProgramFiles}\\deepseek-harness`,
  ]) {
    const electron = `${root}\\DeepSeek Harness.exe`
    const archive = `${root}\\resources\\app.asar`
    assert.deepEqual(fixture('win32', [electron, archive], { env }), { electron, runtimeRoot: `${archive}\\dsh` })
  }
})

test('desktop tests derive the missing path for a relocated installation', () => {
  const electron = '/mnt/Fixture Space/desktop/deepseek-harness'
  const archive = '/mnt/Fixture Space/desktop/resources/app.asar'
  const runtimeRoot = `${archive}/dsh`
  for (const env of [{ DSH_TEST_ELECTRON: electron }, { DSH_TEST_RUNTIME_ROOT: runtimeRoot }]) {
    assert.deepEqual(fixture('linux', [electron, archive], { env }), { electron, runtimeRoot })
  }
  assert.throws(() => fixture('linux', [electron], { env: { DSH_TEST_ELECTRON: electron } }), /DSH_TEST_RUNTIME_ROOT/)
})

test('host tests can use a prepared unbundled runtime', () => {
  const runtimeRoot = '/mnt/Fixture Space/prepared-runtime'
  assert.deepEqual(fixture('linux', [], { env: { DSH_TEST_RUNTIME_ROOT: runtimeRoot } }), { electron: null, runtimeRoot })
})
