import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveTestHost } from './test-host-paths.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const host = ['discovery', 'host-compat', 'native-test', 'provider', 'skills-host'].map(name => `${name}.test.mjs`)
const deployment = ['mia-serving-control.test.mjs']

function testsIn(directory) {
  return readdirSync(join(root, directory), { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.test.mjs'))
    .map(entry => entry.name)
    .sort()
}

const suites = {
  core: [
    ...testsIn('test').filter(name => !host.includes(name) && !deployment.includes(name)).map(name => `test/${name}`),
    ...testsIn('test/backend').map(name => `test/backend/${name}`),
  ],
  host: host.map(name => `test/${name}`),
  deployment: deployment.map(name => `test/${name}`),
}
const [suite, ...options] = process.argv.slice(2)
if (!Object.hasOwn(suites, suite) || !suites[suite].length) {
  console.error('Choose a test suite: core, host, or deployment.')
  process.exit(2)
}

const env = { ...process.env }
let executable = process.execPath
if (suite === 'host') {
  try {
    const { runtimeRoot, electron } = resolveTestHost()
    env.DSH_TEST_RUNTIME_ROOT = runtimeRoot
    if (electron) {
      executable = electron
      env.ELECTRON_RUN_AS_NODE = '1'
    }
  } catch (error) {
    console.error(error.message)
    process.exit(2)
  }
}
if (suite === 'deployment' && !env.LOCALINFER_DEPLOYMENT_ROOT) {
  console.error('Set LOCALINFER_DEPLOYMENT_ROOT to the directory containing mia_serving_control.py.')
  process.exit(2)
}

const result = spawnSync(executable, ['--test', ...options, ...suites[suite]], { cwd: root, env, stdio: 'inherit' })
if (result.error) console.error(result.error.message)
if (result.signal) console.error(`Test runner exited on ${result.signal}.`)
process.exitCode = result.status ?? 1
