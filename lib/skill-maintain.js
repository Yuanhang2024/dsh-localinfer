import { registerComponent } from './skill-component.js'

export const name = 'localinfer-maintain'
export const inject = ['skills']
export function apply(ctx) {
  registerComponent(ctx, 'maintain', {
    name: 'localinfer_review',
    description: 'List LocalInfer models, inspect a redacted summary, or suggest tuning for user review. No execution.',
    parameters: {
      id: { type:'string', description:'Exact model ID; omit to list.' },
      options: { type:'json', description:'Optional public tuning changes for one managed local model.' },
    },
  })
}
