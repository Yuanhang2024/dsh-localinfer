import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { loadModelToolSupport } from './host-compat.js'

// Skill instructions have no runtime dependency on the engine. Only the
// corresponding scoped tool comes and goes with the core's handoff service.
export function registerComponent(ctx, kind, spec) {
  const name = `localinfer-${kind}`
  const path = fileURLToPath(new URL(`../skills/${name}/SKILL.md`, import.meta.url))
  const match = /^---\r?\nname: ([\w-]+)\r?\ndescription: (.+)\r?\n---\r?\n([\s\S]+)$/.exec(readFileSync(path, 'utf8'))
  if (!match || match[1] !== name || !match[3].trim()) throw new Error(`Invalid LocalInfer skill: ${name}`)
  ctx.skills.register({ name, path, source: 'bundled', description: match[2].trim(), content: match[3].trim() })
  ctx.inject(['tools', 'localinferHandoff'], async child => {
    const service = child.localinferHandoff
    let active = true
    child.effect(() => () => {
      active = false
      service.withdraw?.(kind)
    }, `localinfer: ${kind} handoff lifecycle`)
    const support = await loadModelToolSupport()
    if (!active || !support) return
    child.tools.register(support.defineTool({
      ...spec,
      output: { schema: { type:'string' }, render: (_args, text) => [{ type:'text', text }] },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        exec.signal?.throwIfAborted()
        if (!active) throw new Error('LocalInfer handoff is unavailable')
        return JSON.stringify(await service[kind](args, exec.signal))
      },
    }))
    service.attach?.(kind)
  })
}
