import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { findExecutable } from './hardware.js'
import { deploymentEndpoint } from './deployment-model-defaults.js'

const exec = promisify(execFile)
const helperName = 'launch_localinfer.sh'
const invalid = message => Object.assign(new Error(message), { status: 400, code: 'DEPLOYMENT_RECIPE_INVALID_PARAMETER' })
const unavailable = message => Object.assign(new Error(message), { status: 503, code: 'DEPLOYMENT_RECIPE_UNAVAILABLE' })
const labelFor = key => key.toLowerCase().replaceAll('_', ' ').replace(/^./, first => first.toUpperCase())
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function literal(key, value, rule) {
  if (!['string', 'number', 'boolean'].includes(typeof value)) throw invalid(`${key} must have a scalar value`)
  if (rule.type === 'boolean') {
    if (value === true || value === 1 || value === 'true' || value === '1') return '1'
    if (value === false || value === 0 || value === 'false' || value === '0') return '0'
    throw invalid(`${key} must be 0 or 1`)
  }
  const text = String(value)
  if (text === '' && rule.optional) return text
  if (rule.type === 'integer' || rule.type === 'number') {
    const syntax = rule.type === 'integer' ? /^(0|[1-9][0-9]{0,9})$/ : /^(0|[1-9][0-9]{0,9})(\.[0-9]{1,9})?$/
    const n = Number(text)
    const inRange = (n === 0 && rule.zeroOk) || (n >= rule.min && n <= rule.max && (!rule.step || n % rule.step === 0))
    if (syntax.exec(text)?.[0] !== text || !inRange) {
      throw invalid(`${key} must be ${rule.type === 'integer' ? 'a whole number' : 'a number'} from ${rule.min} to ${rule.max}${rule.step ? ` in steps of ${rule.step}` : ''}${rule.zeroOk ? ' or 0' : ''}`)
    }
    return text
  }
  if (rule.type === 'enum') {
    if (rule.choices.includes(text)) return text
    throw invalid(`${key} must be one of ${rule.choices.map(choice => choice || '(empty)').join(', ')}`)
  }
  if (rule.pattern && new RegExp(`^(?:${rule.pattern})$`, 'u').exec(text)?.[0] === text) return text
  throw invalid(`${key} has unsupported characters or format`)
}

function extraFlags(args, rules) {
  if (!Array.isArray(args) || args.length > 48) throw invalid('Extra TensorFold args must be a list of up to 48 argv tokens')
  const seen = new Set()
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (typeof arg !== 'string' || arg.length > 80 || !/^--[a-z][a-z-]*(?:=[0-9.]+)?$/.test(arg)) {
      throw invalid('Extra TensorFold args must use allowlisted flags or their literal values')
    }
    const [flag, inline] = arg.split('=')
    if (!Object.hasOwn(rules, flag)) throw invalid(`Extra TensorFold flag ${flag} is protected or unsupported by this recipe`)
    if (seen.has(flag)) throw invalid(`Extra TensorFold flag ${flag} was provided more than once`)
    seen.add(flag)
    const rule = rules[flag]
    if (rule.type === 'flag') {
      if (inline !== undefined) throw invalid(`${flag} does not take a value`)
      continue
    }
    const value = inline ?? args[++i]
    if (typeof value !== 'string') throw invalid(`${flag} requires a literal number`)
    literal(flag, value, rule)
  }
  return args.slice()
}

function checkCombination(v) {
  if (+v.POOL_TOKENS < +v.CONTEXT) throw invalid('POOL_TOKENS must cover CONTEXT')
  if (+v.MAX_TOKENS > +v.CONTEXT) throw invalid('MAX_TOKENS must fit within CONTEXT')
  if (v.VISION === '1' && v.IMAGES_MODE !== 'native') throw invalid('VISION requires IMAGES_MODE=native')
  if (v.KV_SPLIT === '1' && (+v.CONTEXT % 512 || +v.POOL_TOKENS % 512)) {
    throw invalid('KV_SPLIT requires CONTEXT and POOL_TOKENS to be multiples of 512')
  }
  if (v.DRAFT_CHAIN_CUDA === '1' && v.DRAFT_CHAIN !== '1') throw invalid('DRAFT_CHAIN_CUDA requires DRAFT_CHAIN=1')
  if (v.PREFILL_MODE === 'replay' && v.OWN_PREFILL !== '1') throw invalid('PREFILL_MODE=replay requires OWN_PREFILL=1')
  if (v.PF_4K === '1' && (v.PREFILL_MODE !== 'replay' || v.GM_V2 === '0')) throw invalid('PF_4K requires replay prefill and GM_V2=1 or split')
  if (v.PF_OVERLAP_SITE === '1' && +v.PF_OVERLAP < 2) throw invalid('PF_OVERLAP_SITE requires at least 2 PF_OVERLAP pieces')
  if (v.PF_TBO === '1' && v.PREFILL_MODE !== 'replay') throw invalid('PF_TBO requires replay prefill')
  if (+v.FLOOR_GIB < +v.FLOOR_HARD_GIB) throw invalid('FLOOR_GIB cannot be below FLOOR_HARD_GIB')
  if (+v.MEMGUARD_GIB && +v.MEMGUARD_GIB < +v.MEMGUARD_HARD_GIB) throw invalid('MEMGUARD_GIB cannot be below MEMGUARD_HARD_GIB')
  if (v.MIA1214_PHASES === '1' && [v.TF_DSV41_PHASES, v.TF_DSV41_DIAG].includes('0')) throw invalid('MIA1214_PHASES cannot be combined with explicitly disabled phase counters or diagnostics')
  if (+v.DSPARK_NARROW && +v.DSPARK_NARROW >= (+v.DSPARK_WIDTH || 5)) throw invalid('DSPARK_NARROW must be 0 or less than the effective DSPARK_WIDTH')
  for (const [minimum, maximum] of [['NCCL_MIN_CTAS', 'NCCL_MAX_CTAS'], ['NCCL_MIN_NCHANNELS', 'NCCL_MAX_NCHANNELS']]) {
    if (v[minimum] && v[maximum] && +v[minimum] > +v[maximum]) throw invalid(`${minimum} cannot be above ${maximum}`)
  }
}

function formDefault(raw, rule) {
  if (rule.readOnly || raw === '') return raw
  if (rule.type === 'boolean') return raw === '1'
  if (rule.type === 'integer' || rule.type === 'number') return Number(raw)
  return raw
}

function matchesProfile(profile, binding, row) {
  if (!isRecord(profile) || !profile.HOST || !profile.PORT || !profile.MODEL_DIR || !profile.WORKER_MODEL_DIR || !profile.SERVED_NAME) return false
  const host = profile.HOST.includes(':') && !profile.HOST.startsWith('[') ? `[${profile.HOST}]` : profile.HOST
  const endpoint = deploymentEndpoint({ endpoint: `http://${host}:${profile.PORT}` })
  return endpoint && row.endpoint && endpoint === deploymentEndpoint(row) && String(row.port) === profile.PORT &&
    row.downloadRoot === profile.MODEL_DIR && row.remoteRoot === profile.WORKER_MODEL_DIR && row.remoteModelId === profile.SERVED_NAME &&
    profile.CHECKPOINT_REPO === binding.repo && profile.CHECKPOINT_REVISION === binding.revision &&
    profile.IMAGE_ID === binding.imageId && profile.RECIPE_REVISION === binding.recipeRevision &&
    profile.HEAD_NODE === binding.head && profile.PEER_NODE === binding.peer
}

/** Only a plan-selected directory beneath the operator root can supply the fixed adapter. */
export async function loadMiaRecipe({ clusterRoot, row, upgrade = {}, readDefaultsImpl = exec }) {
  if (row?.launchRecipe?.kind !== 'mia-tensorfold-tp2') return null
  const root = row.launchRecipe.root
  if (typeof root !== 'string' || !root.trim() || /[\x00-\x1f\x7f]/.test(root) || root.split(/[\\/]/).includes('..')) {
    throw unavailable('Invalid local deployment recipe directory')
  }
  let stage, helper, manifest, rawDefaults, rawShortDefaults, runtimeEnv, shell, sourceFingerprint
  try {
    const cluster = await realpath(clusterRoot)
    const member = relative(clusterRoot, resolve(clusterRoot, root))
    if (!member || member === '..' || member.startsWith('..' + sep) || isAbsolute(member)) throw unavailable('Recipe is outside the cluster directory')
    stage = join(cluster, member)
    helper = join(stage, helperName)
    const path = join(stage, 'localinfer-recipe.json')
    if (await realpath(stage) !== stage || await realpath(helper) !== helper || await realpath(path) !== path ||
        !(await stat(helper)).isFile() || !(await stat(path)).isFile()) throw unavailable('Recipe paths must identify regular files in the pinned directory')
    const source = await readFile(path, 'utf8')
    manifest = JSON.parse(source)
    const binding = manifest?.binding
    if (manifest?.kind !== row.launchRecipe.kind || !isRecord(binding) ||
        ['id', 'repo', 'revision', 'imageId', 'recipeRevision', 'head', 'peer'].some(key => typeof binding[key] !== 'string' || !binding[key]) ||
        ['id', 'repo', 'revision'].some(key => binding[key] !== row[key]) ||
        [row.imageId, upgrade.imageId].some(pin => pin !== undefined && pin !== binding.imageId) ||
        upgrade.recipeCommit !== undefined && upgrade.recipeCommit !== binding.recipeRevision ||
        !Array.isArray(manifest.groups) || !isRecord(manifest.types) || !isRecord(manifest.extraArgs)) {
      throw unavailable('Recipe manifest does not match the operator deployment binding')
    }
    // Validate the manifest before executing even a read-only defaults request.
    sourceFingerprint = createHash('sha256').update(source).update(await readFile(helper)).digest('hex')
    shell = await findExecutable('bash', { absoluteOnly: true, extraPaths: ['/usr/bin', '/bin'] })
    if (!shell) throw unavailable('The local recipe requires Bash')
    runtimeEnv = { PATH: [...new Set([dirname(shell), '/usr/bin', '/bin'])].join(':'), LC_ALL: 'C' }
    const readDefaults = async mode => {
      const { stdout } = await readDefaultsImpl(shell, [helper, mode], { cwd: stage, env: runtimeEnv, timeout: 6000, maxBuffer: 128 * 1024 })
      return JSON.parse(stdout)
    }
    const profiles = await Promise.all([readDefaults('--defaults'), readDefaults('--defaults-32k')])
    if (!profiles.every(profile => matchesProfile(profile, binding, row))) throw unavailable('The deployment profiles differ from the pinned checkpoint, runtime, hosts or endpoint')
    rawDefaults = profiles[0]
    rawShortDefaults = profiles[1]
  } catch (err) {
    if (err.code === 'DEPLOYMENT_RECIPE_UNAVAILABLE') throw err
    throw unavailable(`Could not load the pinned deployment recipe (${err.code ?? 'invalid directory'})`)
  }
  const { types, groups, extraArgs: extraRules } = manifest
  const rules = new Map()
  const fields = groups.flatMap(group => group.fields.map(([key, type, label, description, requiresAssets]) => {
    const rule = types[type]
    const raw = rawDefaults[key]
    if (rules.has(key) || !rule || typeof raw !== 'string') throw unavailable(`Invalid pinned schema entry ${key}`)
    rules.set(key, rule)
    if (!rule.readOnly) literal(key, raw, rule)
    return {
      key, label: label ?? labelFor(key), group: group.name, advanced: group.advanced !== false,
      description: description || '', type: rule.type, default: formDefault(raw, rule),
      readOnly: Boolean(rule.readOnly), requiresAssets: Boolean(group.assets || requiresAssets), ...(rule.optional ? { optional: true } : {}),
      ...(rule.min !== undefined ? { min: rule.min, max: rule.max } : {}),
      ...(rule.step ? { step: rule.step } : {}), ...(rule.zeroOk ? { zeroOk: true } : {}),
      ...(rule.choices ? { choices: rule.choices.slice() } : {}),
    }
  }))
  const defaults = Object.fromEntries(fields.map(field => [field.key, field.default]))
  const command = (mode, ...args) => [shell, helper, mode, ...args]
  return {
    fields, defaults, sourceFingerprint, protectedExecutable: helper, extraArgFlags: Object.keys(extraRules),
    lifecycle: { cwd: stage, env: runtimeEnv, statusArgv: command('--status'), stopArgv: command('--stop') },
    compile(values = {}, extraArgs = []) {
      if (!isRecord(values)) throw invalid('Recipe values must be a settings object')
      const chosen = new Map()
      for (const [key, value] of Object.entries(values)) {
        const rule = rules.get(key)
        if (!rule) throw invalid('Unknown deployment recipe setting')
        if (rule.readOnly) {
          if (value !== defaults[key]) throw invalid(`${key} is a protected recipe setting`)
          continue
        }
        const text = literal(key, value, rule)
        const numeric = rule.type === 'number' || rule.type === 'integer'
        chosen.set(key, numeric && text && rawDefaults[key] && Number(text) === Number(rawDefaults[key]) ? rawDefaults[key] : text)
      }
      const short = chosen.get('CONTEXT') === rawShortDefaults.CONTEXT &&
        ['POOL_TOKENS', 'PARALLEL'].every(key => !chosen.has(key) || chosen.get(key) === rawShortDefaults[key])
      const profile = short ? rawShortDefaults : rawDefaults
      const effective = { ...profile, ...Object.fromEntries(chosen) }
      if (!chosen.has('MAX_TOKENS')) effective.MAX_TOKENS = String(Math.min(Number(profile.MAX_TOKENS), Number(effective.CONTEXT)))
      if (effective.REASONING_EFFORT === 'none') effective.THINKING = '0'
      checkCombination(effective)
      if (!chosen.has('ADAPT_BYPASS') || effective.ADAPT_BYPASS === '') effective.ADAPT_BYPASS = effective.EXPERT_TOPP === '' ? '4' : '0'
      if (effective.MIA1214_PHASES === '1') effective.TF_DSV41_DIAG = effective.TF_DSV41_PHASES = '1'
      const args = extraFlags(extraArgs, extraRules)
      const env = Object.fromEntries([...rules].filter(([, rule]) => !rule.readOnly).map(([key]) => [key, effective[key]]))
      const startupSettings = ['CONTEXT', 'PARALLEL', 'POOL_TOKENS', 'MAX_TOKENS', 'THINKING', 'REASONING_EFFORT', 'VISION', 'IMAGES_MODE', 'SESSIONS', 'SESSION_RAM_MIB', 'SESSION_DISK_GIB']
      const assignments = Object.entries(env)
        .filter(([key, value]) => startupSettings.includes(key) || chosen.has(key) || value !== profile[key])
        .flatMap(([key, value]) => ['--set', `${key}=${value}`])
      return {
        argv: command('--start', ...assignments, '--', ...args),
        previewArgv: command('--preview', ...assignments, '--', ...args), cwd: stage, env: runtimeEnv,
        context: Number(effective.CONTEXT), parallel: Number(effective.PARALLEL), poolTokens: Number(effective.POOL_TOKENS),
        thinking: effective.THINKING === '1', reasoningEffort: effective.REASONING_EFFORT,
        vision: effective.VISION === '1', defaultMaxTokens: Number(effective.MAX_TOKENS),
      }
    },
  }
}
