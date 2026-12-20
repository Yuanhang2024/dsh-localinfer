// A catalog record can point to an existing, plugin-owned parameter template.
// It can never supply any of that template's options, target IDs or commands.
function matches(entry, template) {
  const [weights] = entry.weights
  return entry.id === `localinfer/${template.id}` && ['curated', 'author'].includes(entry.source) &&
    entry.adapter === 'mia-tensorfold-tp2' && template.kind === entry.adapter && entry.level === 4 &&
    entry.hardware.platform === 'dgx-spark' && entry.hardware.nodes === 2 && entry.hardware.tp === 2 &&
    entry.upstream.repo === template.recipe && entry.upstream.commit === template.recipeCommit &&
    entry.upstream.tag === template.version && entry.runtime.engine === 'tensorfold' &&
    entry.runtime.commit === template.engineCommit && entry.weights.length === 1 && weights.format === 'EXL3' &&
    weights.repo === template.repo && weights.revision === template.revision
}

export function curatedView({catalog, origin, warning}, templates) {
  const entries = catalog.entries.filter(row => !row.retired).map(entry => {
    // A fallback snapshot after corruption could predate a withdrawal.
    const template = !warning && templates.find(row => matches(entry, row))
    return template ? {...entry, templateId:template.id, targets:[...new Set(template.targets)]} : {...entry, targets:[]}
  })
  return {formatVersion:3, origin, ...(warning ? {warning} : {}), entries}
}

// Public facts only. Do not feed titles, prose, local deployment names or
// controller handles into the model; the UI handles links and attribution.
export function curatedSummary({origin, warning, entries}) {
  return {origin, ...(warning ? {warning} : {}), total:entries.length, entries:entries.slice(0, 32).map(row => ({
    id:row.id, version:row.version, source:row.source, repo:row.upstream.repo, commit:row.upstream.commit,
    license:row.upstream.license, checkedAt:row.checkedAt, engine:row.runtime.engine, nodes:row.hardware.nodes,
    level:row.level, evidence:row.evidence, template:Boolean(row.templateId), matched:row.targets.length > 0,
  }))}
}
