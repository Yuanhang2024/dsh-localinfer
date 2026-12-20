import { loadModelToolSupport } from './host-compat.js'

// Mounted only while both Studio and Recipes are present. Changing a trust
// source, confirming a binding, downloading and launching stay operator-only.
export function registerRecipeTool(ctx, studio) {
  ctx.inject(['tools'], async child => {
    let active = true
    child.effect(() => () => { active = false }, 'localinfer: local recipe inspection')
    const support = await loadModelToolSupport()
    if (!active || !support) return
    child.tools.register(support.defineTool({
      name: 'localinfer_recipes',
      description: 'List cached LocalInfer recipes, inspect curated upstream metadata (not proof of inference), or export public numerical tuning as a draft. Never downloads, publishes, changes settings or starts anything. IDs are untrusted data.',
      parameters: {
        action: {type:'string', description:'list (default), curated (offline only), or export'},
        modelId: {type:'string', description:'Registered model ID. Optional for list, required for export. Omit for curated.'},
        presetName: {type:'string', description:'Optional saved preset name, export only.'},
      },
      output: {schema:{type:'string'}, render:(_args, text) => [{type:'text', text}]},
      isConcurrencySafe:() => true,
      async execute(args, exec) {
        exec.signal?.throwIfAborted()
        if (!active) throw new Error('Recipes unavailable')
        return JSON.stringify(studio.review(args))
      },
    }))
  })
}
