import { ENGRAM_CPU_OVERRIDE, isLlamaBackend, managedArgument } from './backends.js'

export const MANAGED_KEY = '<managed>'
export const MAX_PRESETS = 24
export const LAUNCH_PATCH_FIELDS = Object.freeze([
  'name', 'enabled', 'engineType', 'enginePath', 'engineRuntimeId', 'sourcePath', 'artifactPath', 'modelPath',
  'draftPath', 'engramPath', 'port', 'options', 'env', 'extraArgs', 'deviceBinding', 'rpcNodeIds', 'reasoningMode',
  'reasoningEfforts', 'defaultReasoningEffort', 'nodeId', 'remoteModelId', 'connectMode', 'baseUrl', 'laneContexts',
])
const SAFE_WORD = /^[A-Za-z0-9_./:@%+=,-]+$/
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/
const MAX_SCRIPT_BYTES = 65536
const MAX_WORDS = 1024
const NUMBER_WORD = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i
const CLI_FLAG = /^(?:--[a-z][a-z0-9_-]*|-[a-zA-Z][a-zA-Z0-9-]*)$/
const REFUSED_FLAGS = new Set(['help', 'version', 'list-devices', 'list-flags', 'open'])
const LLAMA_ALIASES = new Map(Object.entries({
  '-m': 'model', '-a': 'alias', '-md': 'spec-draft-model', '-mu': 'model-url', '-mmu': 'mmproj-url',
  '-hf': 'hf-repo', '-hff': 'hf-file', '-hft': 'hf-token', '-hfd': 'spec-draft-hf-repo',
  '-c': 'ctx-size', '-n': 'n-predict', '-b': 'batch-size', '-ub': 'ubatch-size', '-t': 'threads',
  '-tb': 'threads-batch', '-ngl': 'n-gpu-layers', '-ngld': 'spec-draft-n-gpu-layers', '-np': 'parallel',
  '-fa': 'flash-attn', '-ctk': 'cache-type-k', '-ctv': 'cache-type-v', '-ot': 'override-tensor',
  '-otd': 'spec-draft-override-tensor', '-lzm': 'lazy-mode', '-lm': 'load-mode', '-s': 'seed',
  '-sm': 'split-mode', '-ts': 'tensor-split', '-mg': 'main-gpu', '-p': 'prompt', '-mm': 'mmproj',
  '--ctx-size': 'ctx-size', '--gpu-layers': 'n-gpu-layers', '--predict': 'n-predict',
  '--shard': 'ple', '--speculative-type': 'spec-type', '--model-draft': 'spec-draft-model',
  '--override-tensor-draft': 'spec-draft-override-tensor',
}))

export function launchError(message, code = 'INVALID_LAUNCH_SCRIPT', status = 400) {
  return Object.assign(new Error(message), { code, status })
}

export function presetName(name) {
  if (typeof name !== 'string' || !name.trim() || name.length > 80 || /[\x00-\x1f\x7f]/.test(name)) {
    throw launchError('预设名称需要 1–80 个可显示字符', 'INVALID_LAUNCH_PRESET')
  }
  return name.trim()
}

/** Render a literal argv vector for editing. No shell is used to read or execute it. */
export function formatLaunchScript(argv) {
  return argv.map(word => {
    if (typeof word !== 'string' || CONTROL.test(word)) throw launchError('启动参数包含控制字符')
    // Keep the editable script on a single line. A newline in a literal model
    // template is encoded as ONE exact token fragment, not generic shell syntax.
    return SAFE_WORD.test(word) ? word : "'" + word.replaceAll("'", "'\"'\"'").replaceAll('\n',()=>"'$'\\n''") + "'"
  }).join(' ')
}

/** One command, with optional backslash line continuations and literal quoted words. */
export function tokenizeLaunchScript(script) {
  if (typeof script !== 'string' || Buffer.byteLength(script) > MAX_SCRIPT_BYTES) throw launchError('启动脚本需要有效文本（最多 64 KiB）')
  const text = script.replaceAll('\r\n', '\n').replace(/^[ \t\n]+|[ \t\n]+$/g, '')
  if (!text || CONTROL.test(text)) throw launchError('启动脚本为空或包含控制字符')
  const words = []
  let word = '', started = false, quote = ''
  const append = char => { word += char; started = true }
  const flush = () => { if (started) words.push(word); word = ''; started = false }
  for (let index = 0; index < text.length; index++) {
    const char = text[index], next = text[index + 1]
    if (quote === "'") {
      if (char === "'") quote = ''
      else if (char === '\n') throw launchError('引号内的参数不能包含换行')
      else append(char)
    } else if (quote === '"') {
      if (char === '"') quote = ''
      else if (char === '$' || char === '`') throw launchError('请使用单引号或转义，使 $ 和反引号按原样传入')
      else if (char === '\\' && next === '\n') index++
      else if (char === '\\' && next && '\\"$`'.includes(next)) { append(next); index++ }
      else if (char === '\n') throw launchError('引号内的参数不能包含换行')
      else append(char)
    } else if (char === '$' && started && text[index-1] === "'" && text.startsWith("$'\\n''", index)) {
      append('\n'); index += 4
    } else if (char === "'" || char === '"') {
      quote = char
      started = true
    } else if (char === ' ' || char === '\t') flush()
    else if (char === '\\' && next === '\n') index++
    else if (char === '\n') throw launchError('只能输入一条启动命令，折行需要行末反斜杠')
    else if (SAFE_WORD.test(char)) append(char)
    else throw launchError(`未加引号的字符 ${JSON.stringify(char)} 不受支持`)
  }
  if (quote) throw launchError('启动脚本的引号未闭合')
  flush()
  if (!words.length || words.length > MAX_WORDS) throw launchError('启动脚本缺少命令或参数过多')
  return words
}

function flagParts(word, backend, runtime) {
  const equals = word.indexOf('=')
  const spelling = equals === -1 ? word : word.slice(0, equals)
  const inlineValue = equals === -1 ? undefined : word.slice(equals + 1)
  if (!CLI_FLAG.test(spelling)) throw launchError('发现意外位置参数。请为本地模型及值使用对应的参数名')
  const llama = isLlamaBackend(backend.id)
  let key = llama ? LLAMA_ALIASES.get(spelling) : undefined
  if (!key && backend.id === 'basalt' && spelling === '-m') key = 'model'
  if (!key && spelling.startsWith('--')) key = spelling.slice(2).replaceAll('_', '-')
  if (!key) throw launchError(`不支持参数别名 ${spelling}`)
  const available = runtime.flags ?? []
  const advertisedAlias = spelling.startsWith('--') && available.includes(spelling.slice(2))
  const output = advertisedAlias || llama && !spelling.startsWith('--') ? spelling : '--' + key
  return { key, output, inlineValue, spelling }
}

function valueAt(tokens, index, flag, required) {
  if (flag.inlineValue !== undefined) {
    if (CLI_FLAG.test(flag.inlineValue.split('=')[0]) || flag.inlineValue === '--') throw launchError(`${flag.spelling} 的值不能是另一个参数`)
    return { value: flag.inlineValue, next: index + 1 }
  }
  const word = tokens[index + 1]
  if (word === undefined || word.startsWith('-') && word !== '-' && !NUMBER_WORD.test(word)) {
    if (required) throw launchError(`${flag.spelling} 缺少值`)
    return { value: undefined, next: index + 1 }
  }
  return { value: word, next: index + 2 }
}

function requireLiteral(flag, value, expected) {
  if (value !== expected) throw launchError(`${flag.spelling} 由 LocalInfer 管理，请在可视化设置中修改`, 'MANAGED_LAUNCH_ARGUMENT')
}

function typedValue(flag, value, type) {
  if (type === 'boolean') {
    if (value === undefined) return true
    if (value === 'true') return true
    if (value === 'false') return false
    throw launchError(`${flag.spelling} 需要 true 或 false`)
  }
  if (type === 'number') {
    if (!NUMBER_WORD.test(value) || !Number.isFinite(Number(value))) throw launchError(`${flag.spelling} 需要有效数字`)
    return Number(value)
  }
  return value ?? true
}

/** Translate known flags to a visual patch while keeping user argv ordering for spawn. */
export function parseLaunchArguments(script, { backend, model, runtime, bindings }) {
  const [file, ...tokens] = tokenizeLaunchScript(script)
  if (file !== runtime.path) throw launchError('启动脚本必须使用所选运行时的绝对可执行路径', 'LAUNCH_EXECUTABLE_MISMATCH')
  const args = [], extraArgs = [], seen = new Set(), fields = {}, options = {}, tuning = []
  const rows = new Map(backend.parameters.map(row => [row.key, row]))
  const runtimeArgs = runtime.extraArgs ?? []
  let runtimeArgsSeen = runtimeArgs.length === 0
  let modelIndex = -1, keyIndex = -1, cpuOverrideSeen = false, otherOverrideSeen = false
  let index = 0
  if (backend.module) {
    if (tokens[0] !== '-m' || tokens[1] !== backend.module) throw launchError('启动脚本必须使用所选后端的固定 Python 服务模块')
    args.push('-m', backend.module)
    index = 2
  }
  if (backend.launchSubcommand) {
    if (tokens[index++] !== backend.launchSubcommand) throw launchError(`启动脚本必须使用 ${backend.launchSubcommand} 子命令`)
    args.push(backend.launchSubcommand)
  }
  if ((!backend.modelFlag || backend.launchSubcommand) && tokens[index] && !tokens[index].startsWith('-')) {
    modelIndex = args.length
    args.push(tokens[index++])
    seen.add('model')
  }
  while (index < tokens.length) {
    if (!runtimeArgsSeen && runtimeArgs.every((word, offset) => word === tokens[index + offset])) {
      if (runtimeArgs.some(word => /^(?:-ot|--override[-_]tensor)(?:=|$)/.test(word))) otherOverrideSeen = true
      args.push(...runtimeArgs)
      index += runtimeArgs.length
      runtimeArgsSeen = true
      continue
    }
    const flag = flagParts(tokens[index], backend, runtime)
    const { key } = flag
    if (REFUSED_FLAGS.has(key) || flag.spelling === '-h') throw launchError(`${flag.spelling} 不是服务启动参数`)
    const isModel = key === backend.modelFlag
    const isId = key === backend.modelIdFlag
    const isDraft = isLlamaBackend(backend.id) && key === 'spec-draft-model'
    const isEngram = isLlamaBackend(backend.id) && key === 'ple'
    const fixed = Object.hasOwn(bindings, key)
    const fixedSwitch = fixed && typeof bindings[key] === 'boolean'
    if (!isModel && !isId && !isDraft && !isEngram && !fixed && managedArgument('--' + key)) {
      throw launchError(`${flag.spelling} 由 LocalInfer 管理`, 'MANAGED_LAUNCH_ARGUMENT')
    }
    const row = rows.get(key)
    const existing = Object.hasOwn(model.options, key) ? model.options[key] : undefined
    const type = row?.type ?? (existing == null ? undefined : typeof existing)
    const known = isModel || isId || isDraft || isEngram || fixed || Boolean(type)
    const valueRequired = isModel || isId || isDraft || isEngram || (fixed && !fixedSwitch) || type === 'number' || type === 'string'
    const bareSwitch = fixedSwitch || type === 'boolean' && !valueRequired
    const part = bareSwitch ? { value: flag.inlineValue, next: index + 1 } : valueAt(tokens, index, flag, valueRequired)
    index = part.next
    if ((key === 'override-tensor' && part.value === ENGRAM_CPU_OVERRIDE && !otherOverrideSeen && !cpuOverrideSeen) && isLlamaBackend(backend.id)) {
      cpuOverrideSeen = true
      args.push(flag.output, part.value)
      continue
    }
    if (key === 'override-tensor') otherOverrideSeen = true
    if (known && seen.has(isModel ? 'model' : key)) throw launchError(`${flag.spelling} 不能重复设置`)
    if (known) seen.add(isModel ? 'model' : key)
    if (fixed) requireLiteral(flag, fixedSwitch ? typedValue(flag, part.value, 'boolean') : part.value, bindings[key])
    if (isModel) modelIndex = args.length + 1
    if (key === 'api-key') keyIndex = args.length + 1
    if (isDraft) fields.draftPath = part.value
    if (isEngram) fields.engramPath = part.value
    if (isId) {
      if (['model-id', 'alias'].includes(key)) {
        if (!part.value || /[\x00-\x1f\x7f]/.test(part.value) || part.value.length > 4096) throw launchError(`${flag.spelling} 需要有效模型标识`)
        if (part.value !== model.id || Object.hasOwn(model.options, key)) options[key] = part.value
      } else requireLiteral(flag, part.value, model.id)
    }
    const output = isModel && backend.launchSubcommand ? '--' + backend.modelFlag : flag.output
    if (!isModel && !isId && !isDraft && !isEngram && !fixed) {
      const value = typedValue(flag, part.value, type)
      tuning.push({ key, spelling: output, active: value !== false })
      if (known) options[key] = value
      else extraArgs.push(output, ...(part.value === undefined ? [] : [part.value]))
      if (value === false) continue
    }
    args.push(output, ...(part.value === undefined || bareSwitch ? [] : [part.value]))
  }
  if (!runtimeArgsSeen) throw launchError('请保留注册运行时在命令中的固定参数', 'MANAGED_LAUNCH_ARGUMENT')
  if (modelIndex === -1) throw launchError('启动脚本缺少本地模型路径')
  if (!seen.has(backend.modelIdFlag)) throw launchError(`启动脚本缺少 --${backend.modelIdFlag}`)
  for (const [key, value] of Object.entries(bindings)) {
    if (value !== undefined && !seen.has(key)) throw launchError(`启动脚本缺少 LocalInfer 管理的 --${key}`, 'MANAGED_LAUNCH_ARGUMENT')
  }
  if (isLlamaBackend(backend.id)) {
    if (fields.engramPath && !cpuOverrideSeen) throw launchError(`Engram 需要 -ot ${ENGRAM_CPU_OVERRIDE}，它必须位于其他张量覆盖之前`)
    if (!fields.engramPath && cpuOverrideSeen) options['override-tensor'] = [ENGRAM_CPU_OVERRIDE, options['override-tensor']].filter(Boolean).join(',')
    fields.engramPath ??= ''
  }
  return { script: formatLaunchScript([file, ...args]), args, modelPath: args[modelIndex], modelIndex, keyIndex, fields, options, extraArgs, tuning }
}
