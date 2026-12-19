import { registerComponent } from './skill-component.js'

export const name = 'localinfer-deploy'
export const inject = ['skills']
export function apply(ctx) {
  registerComponent(ctx, 'deploy', {
    name: 'localinfer_handoff',
    description: 'List LocalInfer runtimes, or send a local import draft for user review. Does not save or start.',
    parameters: {
      engineType: { type:'string', description:'Backend ID. Pair with modelPath.' },
      modelPath: { type:'string', description:'Absolute local weights path, never an executable or URL.' },
      engineRuntimeId: { type:'string', description:'Matching registered runtime ID.' },
      name: { type:'string' }, port: { type:'integer' },
      options: { type:'json', description:'Public tuning object, e.g. {"ctx-size":8192,"parallel":2}.' },
    },
  })
}
