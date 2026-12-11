/** Read a scoped Host service only when the requested methods are available. */
export function hostService(ctx, name, methods = []) {
  try {
    const service = typeof ctx?.get === 'function' ? ctx.get(name) : ctx?.[name]
    if (service && methods.every(method => typeof service[method] === 'function')) return service
  } catch {
    // A Host or an inactive scope can refuse service lookup.
  }
  return undefined
}

const loadAdapter = () => import('@deepseek-ai/dsh-llm-pi-ai')
const loadOpenAICompletions = () => import('@earendil-works/pi-ai/api/openai-completions.lazy')
const loadLlm = () => import('@deepseek-ai/dsh-llm')
const loadTools = () => import('@deepseek-ai/dsh-tools')

async function optionalModule(load) {
  try {
    return await load()
  } catch {
    return undefined
  }
}

/** Load the native provider pieces when the Host offers the streaming API. */
export async function loadNativeProviderSupport({ adapter = loadAdapter, completions = loadOpenAICompletions, llm = loadLlm } = {}) {
  const [adapterModule, completionsModule] = await Promise.all([optionalModule(adapter), optionalModule(completions)])
  const PiAiAdapter = adapterModule?.PiAiAdapter
  const openAICompletionsApi = completionsModule?.openAICompletionsApi
  if (typeof PiAiAdapter !== 'function' || typeof openAICompletionsApi !== 'function') return undefined

  let api
  try {
    api = openAICompletionsApi()
  } catch {
    return undefined
  }
  if (typeof api?.stream !== 'function' || typeof api?.streamSimple !== 'function') return undefined

  const resolveImageAttachmentAccess = (await optionalModule(llm))?.resolveImageAttachmentAccess
  return {
    PiAiAdapter,
    openAICompletionsApi: () => api,
    ...(typeof resolveImageAttachmentAccess === 'function' ? { resolveImageAttachmentAccess } : {}),
  }
}

/** Tool registration can work independently of native model streaming. */
export async function loadModelToolSupport(load = loadTools) {
  const defineTool = (await optionalModule(load))?.defineTool
  return typeof defineTool === 'function' ? { defineTool } : undefined
}

export async function loadNativeTestSupport(load = loadLlm) {
  const createUserMessage = (await optionalModule(load))?.createUserMessage
  return typeof createUserMessage === 'function' ? { createUserMessage } : undefined
}
