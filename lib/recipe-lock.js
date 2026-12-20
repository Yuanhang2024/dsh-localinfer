import { createHash, randomUUID } from 'node:crypto'
import { compareRecipeVersions, recipeOptionKeys, validateRecipe, validateRecipeOptions } from './recipe-schema.js'

const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex')
const target = model => digest([model.id, model.engineType, model.nodeId ?? 'local', model.connectMode ?? 'managed',
  model.artifactPath || model.modelPath || model.sourcePath, model.engineRuntimeId || model.enginePath])
const currentOptions = model => {
  const options = { ...model.options }
  if (model.engineType === 'llamacpp') {
    options.temp ??= options.temperature
    options['n-gpu-layers'] ??= options['gpu-layers']
  }
  return options
}

// An export is a *new*, format-scoped draft. Never use model/preset names,
// local file names, node addresses, URLs, environment, raw args or paths as its metadata.
export function exportRecipe(model, presetName) {
  const preset = presetName === undefined ? null : model?.launchPresets?.find(row => row.name === presetName)
  if (!model || !['llamacpp', 'basalt'].includes(model.engineType) || model.connectMode === 'endpoint' ||
      model.deploymentId || model.remoteBinding || model.nodeId && model.nodeId !== 'local' ||
      (presetName !== undefined && (!preset || preset.kind === 'connection' || !preset.patch?.options ||
        preset.patch.engineType && preset.patch.engineType !== model.engineType))) {
    throw invalid('请选择本机 llama.cpp 或 Basalt 托管实例及其参数预设。')
  }
  const backendId = model.engineType, format = backendId === 'llamacpp' ? 'gguf' : 'basalt'
  const options = publicOptions(preset ? { engineType: backendId, options: preset.patch.options } : model)
  if (!Object.keys(options).length) throw invalid('当前配置没有可分享的数值调优项。')
  const recipe = validateRecipe({
    id: `draft/${format}-${digest(options).slice(0, 12)}`, version: '1.0.0', title: `${format.toUpperCase()} tuning`,
    backendId, format, presets: [{id:'custom', title:'Custom', options}],
  })
  return {formatVersion: 2, recipes: [recipe]}
}

function invalid(message) {
  return Object.assign(new Error(message), {code:'RECIPE_SETTINGS_INVALID', status:400})
}

function publicOptions(model) {
  const result = {}, options = currentOptions(model)
  for (const key of recipeOptionKeys(model.engineType)) {
    if (!Object.hasOwn(options, key)) continue
    try { Object.assign(result, validateRecipeOptions(model.engineType, {[key]:options[key]})) }
    catch { /* a private or out-of-protocol value is never sent to a catalog */ }
  }
  return result
}

// The receipt is provenance, NOT permission to execute. Regular starts always
// use the existing, validated model and runtime. Its identity is independent
// of a changing scan ID and its options may legitimately be re-tuned locally.
export function attachRecipeLock(model, selection) {
  const { sourceId, recipe, presetId, previous } = selection
  if (model.engineType !== recipe.backendId || !recipe.presets.some(row => row.id === presetId)) throw invalid('配方与目标实例不一致。')
  const pinned = validateRecipe(recipe)
  model.recipeLock = {
    kind:'localinfer.recipe.v2', receipt:randomUUID(), sourceId, recipe:pinned, presetId,
    target:target(model), content:digest(pinned),
    base:{ ...(previous?.base ?? publicOptions(model)), ...pinned.presets.find(row => row.id === presetId).options },
    ...(previous ? {parent:previous.receipt} : {}),
  }
}

function lockFor(model) {
  const lock = model.recipeLock
  if (lock?.kind !== 'localinfer.recipe.v2' || typeof lock.receipt !== 'string' || lock.target !== target(model) ||
      model.remoteBinding || model.deploymentId || model.rpcNodeIds?.length || model.options?.rpc ||
      !/^(?:builtin|(?:local|github)-[a-f0-9]{32})$/.test(lock.sourceId)) return null
  try {
    const recipe = validateRecipe(lock.recipe), base = validateRecipeOptions(recipe.backendId, lock.base)
    const preset = recipe.presets.find(row => row.id === lock.presetId)
    if (!preset || recipe.backendId !== model.engineType || lock.content !== digest(recipe)) return null
    return { ...lock, recipe, base, preset }
  } catch { return null } // A stale receipt never disables normal model editing.
}

export function installedRecipes(models, weights, recipes) {
  const byInstance = new Map(), byReceipt = new Map(), installs = [], superseded = new Set()
  for (const weight of weights) for (const id of weight.modelIds) byInstance.set(id, weight)
  const candidates = new Map(recipes.map(row => [`${row.sourceId}:${row.id}`, row]))
  for (const model of models) {
    const lock = lockFor(model), weight = byInstance.get(model.id)
    if (!lock || !weight) continue
    const {sourceId,recipe,preset} = lock
    const family = `${sourceId}:${recipe.id}`
    byReceipt.set(lock.receipt, {id:model.id, weight, family})
    const latest = candidates.get(family)
    const updateKey = latest && latest.backendId === recipe.backendId && weight.recipeKeys.includes(latest.key) &&
      compareRecipeVersions(latest.version, recipe.version) > 0 && latest.presets.some(row => row.id === preset.id) ? latest.key : null
    if (lock.parent) superseded.add(`${lock.parent}:${family}:${preset.id}:${weight.id}`)
    installs.push({lock, weight, family, model, latest, updateKey})
  }
  return installs.map(({lock, weight, family, model, updateKey}) => {
    const {recipe, preset, sourceId} = lock, parent = byReceipt.get(lock.parent)
    const updated = superseded.has(`${lock.receipt}:${family}:${preset.id}:${weight.id}`)
    return {modelId:model.id, weightId:weight.id, sourceId, recipeId:recipe.id, recipeTitle:recipe.title,
      version:recipe.version, presetId:preset.id, presetTitle:preset.title,
      ...(updateKey && !updated ? {updateKey} : {}),
      ...(parent && parent.family === family && parent.weight === weight ? {previousModelId:parent.id} : {}),
    }
  })
}

// Three-way migration is deliberately limited to the same source, recipe,
// preset and backend. Moving between presets is an explicit new selection.
// Pass only local overrides of *incoming* defaults. Every other option is
// already retained by normal instance-copy validation.
export function migrateRecipe(model, sourceId, recipe, preset) {
  const lock = model && lockFor(model)
  if (!lock || lock.sourceId !== sourceId || lock.recipe.id !== recipe.id || lock.recipe.backendId !== recipe.backendId ||
      lock.presetId !== preset.id || compareRecipeVersions(recipe.version, lock.recipe.version) <= 0) return {}
  const options = currentOptions(model), overrides = {}, changedKeys = []
  for (const [key, value] of Object.entries(preset.options)) {
    if (options[key] === value) continue
    if (options[key] !== lock.base[key]) {
      // An explicit deletion or value outside v2's safe bounds cannot be
      // represented by a recipe override. Never silently undo that edit.
      try { Object.assign(overrides, validateRecipeOptions(recipe.backendId, {[key]:options[key]})) }
      catch { throw invalid(`本机已修改 ${key}，无法安全迁移，请先在参数配置中核对。 / Review the local change to ${key} in parameter settings before migrating.`) }
    } else changedKeys.push(key)
  }
  return {previous:lock, overrides, migration:{previousVersion:lock.recipe.version, keptKeys:Object.keys(overrides), changedKeys}}
}
