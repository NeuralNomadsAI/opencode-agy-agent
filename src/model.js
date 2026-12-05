// AI SDK provider factory. OpenCode imports this file by URL (the provider's package is `aisdk:file://…/model.js`)
// and calls the first `create…` export; the running plugin shares its sessions through `globalThis`.
export const PROVIDER_ID = "agy-agent"
export const RUNTIME = Symbol.for("opencode-agy-agent.sessions")
export const KIND_HEADER = "x-agy-agent-kind"
export const SESSION_HEADER = "x-agy-agent-session"
export const DIRECTORY_HEADER = "x-agy-agent-directory"
const THOUGHT_LEVELS = ["low", "medium", "high", "xhigh"]

// Google's ACP documentation offers third-party models (Claude, GPT-OSS) only to a few named clients, and Gemini
// models to every client. Listing only Gemini also keeps "Opus" from ever resolving to the Antigravity quota.
export const isGeminiModel = (id) => typeof id === "string" && id.startsWith("gemini-")

// opencode spreads the model's settings (here a variant's `thoughtLevel`) into these options.
export function createAgyAgent(options = {}) {
  return { languageModel: (modelID) => new AgyAgentModel(modelID, options) }
}

class AgyAgentModel {
  specificationVersion = "v3"
  provider = PROVIDER_ID
  supportedUrls = {}

  constructor(modelId, options) {
    if (!isGeminiModel(modelId)) throw new Error(`Antigravity Agent only runs Gemini models, not ${modelId}`)
    this.modelId = modelId
    const thought = options.thoughtLevel
    if (thought !== undefined && !THOUGHT_LEVELS.includes(thought))
      throw new Error(`Antigravity thought level must be one of ${THOUGHT_LEVELS.join(", ")}`)
    this.thought = thought
  }

  async doGenerate() {
    throw new Error("Antigravity Agent models only support streaming")
  }

  async doStream(options) {
    const sessions = globalThis[RUNTIME]
    if (!sessions) throw new Error("The opencode-agy-agent plugin is not loaded")
    const abort = new AbortController()
    const signal = options.abortSignal ? AbortSignal.any([abort.signal, options.abortSignal]) : abort.signal
    const headers = options.headers ?? {}
    const primary = headers[KIND_HEADER] === "primary"
    const tools =
      primary && options.toolChoice?.type !== "none"
        ? (options.tools ?? []).filter((tool) => tool.type === "function")
        : []
    let cancelled = false
    let task
    const stream = new ReadableStream({
      start: (controller) => {
        controller.enqueue({ type: "stream-start", warnings: [] })
        task = sessions
          .run({
            // Titles, summaries and other side requests run in a throwaway agy session.
            sessionID: primary ? headers[SESSION_HEADER] : undefined,
            directory: headers[DIRECTORY_HEADER],
            model: this.modelId,
            thought: this.thought,
            prompt: options.prompt,
            tools,
            signal,
            emit: (part) => {
              if (!cancelled) controller.enqueue(part)
            },
          })
          .then(
            () => !cancelled && controller.close(),
            (error) => !cancelled && controller.error(error),
          )
      },
      cancel: () => {
        cancelled = true
        abort.abort()
        return task
      },
    })
    return { stream }
  }
}
