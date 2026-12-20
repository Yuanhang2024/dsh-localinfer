import { readFileSync } from 'node:fs'
import { getBuildProfile, getSourcePin } from './build-profiles.js'

export const name = 'localinfer-recipes'
export const provide = ['localinferRecipes']

function requireValid(ok, part) {
  if (!ok) throw new Error(`Invalid bundled LocalInfer recipe: ${part}`)
}

function exact(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

function buildTemplate(item) {
  requireValid(exact(item, ['backendId', 'builder', 'source', 'accelerator', 'jobs']), 'build fields')
  const { backendId, builder, source, accelerator, jobs } = item
  const profile = getBuildProfile(backendId)
  requireValid(profile && profile.buildSystem === builder && ['pinned', 'local'].includes(source) &&
    (accelerator === 'auto' || profile.accelerators.includes(accelerator)) &&
    Number.isSafeInteger(jobs) && jobs >= 1 && jobs <= 8, 'build target')
  const pin = source === 'pinned' ? getSourcePin(backendId) : null
  requireValid(source === 'local' || pin?.repository === profile.officialRepository, 'source pin')
  return { ...item, pin, repository: profile.officialRepository }
}

const commit = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)
const repo = value => typeof value === 'string' && /^[\w-]+\/[\w-][\w.-]*$/.test(value)
const counts = ['CONTEXT', 'POOL_TOKENS', 'PARALLEL', 'MAX_TOKENS']
const switches = ['VISION', 'SESSIONS']

function deploymentTemplate(item) {
  requireValid(exact(item, ['id', 'title', 'kind', 'recipe', 'version', 'recipeCommit', 'engineCommit', 'repo', 'revision', 'values']), 'deployment fields')
  const { id, title, kind, recipe, version, recipeCommit, engineCommit, repo: checkpoint, revision, values } = item
  requireValid(typeof id === 'string' && /^[a-z0-9-]{1,80}$/.test(id) && typeof title === 'string' && /^[\w .-]{1,80}$/.test(title) &&
    kind === 'mia-tensorfold-tp2' && typeof version === 'string' && /^v\d+\.\d+\.\d+$/.test(version) &&
    [recipeCommit, engineCommit, revision].every(commit) && repo(recipe) && repo(checkpoint), 'deployment binding')
  requireValid(exact(values, [...counts, ...switches]) && counts.every(key => Number.isSafeInteger(values[key]) && values[key] > 0) &&
    switches.every(key => typeof values[key] === 'boolean') && values.POOL_TOKENS >= values.CONTEXT &&
    values.CONTEXT >= values.MAX_TOKENS, 'deployment tuning')
  return structuredClone(item)
}

// Match metadata only. No controller, SSH, filesystem scan or runtime probe. The
// registered deployment remains authoritative for settings and launch admission.
function matches(row, template) {
  return row.kind === template.kind && row.repo === template.repo && row.revision === template.revision &&
    row.recipe === template.recipe && row.version === template.version && row.recipeCommit === template.recipeCommit &&
    row.engineCommit === template.engineCommit && row.tp === 2
}

export function createRecipeBook(input = JSON.parse(readFileSync(new URL('../recipes/catalog.json', import.meta.url), 'utf8'))) {
  requireValid(exact(input, ['formatVersion', 'builds', 'deployments']) && input.formatVersion === 1 &&
    Array.isArray(input.builds) && Array.isArray(input.deployments), 'catalog')
  const builds = input.builds.map(buildTemplate)
  const deployments = input.deployments.map(deploymentTemplate)
  requireValid(new Set(builds.map(row => row.backendId)).size === builds.length &&
    new Set(deployments.map(row => row.id)).size === deployments.length, 'duplicate template')
  return {
    snapshot(bindings = []) {
      const book = structuredClone({ formatVersion: 1, builds, deployments })
      for (const row of book.deployments) row.targets = bindings.filter(binding => matches(binding, row)).map(binding => binding.id)
      return book
    },
  }
}

export function apply(ctx) {
  ctx.provide('localinferRecipes', createRecipeBook())
}
