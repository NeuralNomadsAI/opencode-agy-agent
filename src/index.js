// Antigravity Agent: an OpenCode provider that runs your signed-in `agy` CLI over ACP, the way Claude Agent runs
// `claude`. agy keeps its own system prompt and conversation; OpenCode adds its instructions and tools.
import { Model, Plugin } from "@opencode/plugin"
import { loginCommand } from "./acp.js"
import { DIRECTORY_HEADER, KIND_HEADER, PROVIDER_ID, RUNTIME, SESSION_HEADER, isGeminiModel } from "./model.js"
import { Sessions } from "./sessions.js"
import { USAGE_RPC, Usage } from "./usage.js"

const PACKAGE = "aisdk:" + new URL("./model.js", import.meta.url).href
const CATALOG_KEY = "models"
// Only for the first launch: agy 1.5.24's Gemini list for a Google AI Ultra account. The first agy session replaces
// it with the list agy reports for the signed-in account.
const DEFAULT_CATALOG = [
  ["gemini-4-neon", "Gemini 4 Neon"],
  ["gemini-4-carbon", "Gemini 4 Carbon"],
  ["gemini-4-hydrogen", "Gemini 4 Hydrogen"],
  ["gemini-pro-orchestrator-neon", "Gemini Pro Orchestrator Neon"],
  ["gemini-pro-orchestrator", "Gemini Pro Orchestrator"],
  ["gemini-pro-orchestrator-argon", "Gemini Pro Orchestrator Argon"],
].map(([id, name]) => ({ id, name }))
const geminiOnly = (models) => models.filter((model) => isGeminiModel(model?.id))
const THOUGHT_LEVELS = ["low", "medium", "high", "xhigh"]
const CONTEXT = 1_048_576
// A hot reload can briefly leave the shared runtime without a plugin instance.
const UNLOAD_GRACE_MS = 30_000

export default Plugin.define({
  id: "opencode-agy-agent",
  async setup(ctx) {
    // Shared with every location and every loaded version of this plugin, through `globalThis`.
    const sessions = (globalThis[RUNTIME] ??= new Sessions(ctx.storage))
    const usage = (sessions.usage ??= new Usage())
    clearTimeout(sessions.unloading)
    sessions.owners = (sessions.owners ?? 0) + 1
    const saved = await ctx.storage.get(CATALOG_KEY)
    let catalog = geminiOnly(Array.isArray(saved) ? saved : [])
    if (catalog.length === 0) catalog = DEFAULT_CATALOG

    // Every new agy session lists the account's models, which keeps the picker current without a separate check.
    sessions.onModels = async (options) => {
      const listed = options?.find((option) => option.id === "model")?.options
      const next = geminiOnly((listed ?? []).map((option) => ({ id: option.value, name: option.name ?? option.value })))
      if (next.length === 0) return
      if (JSON.stringify(next) === JSON.stringify(catalog)) return
      catalog = next
      await ctx.storage.set(CATALOG_KEY, catalog)
      await ctx.provider.reload()
    }

    // Connecting signs in with Google through agy, which every agy process, `agy` and Antigravity share.
    await ctx.integration.transform((editor) => {
      editor.update(PROVIDER_ID, (integration) => {
        integration.name = "Antigravity Agent"
      })
      editor.method.update({
        integrationID: PROVIDER_ID,
        method: { id: "agy-login", type: "command", label: "Sign in with Google (agy)", command: loginCommand() },
      })
    })
    await ctx.provider.transform((editor) => {
      editor.add({
        info: { id: PROVIDER_ID, name: "Antigravity Agent", activation: "auto", package: PACKAGE },
        models: catalog.map(toModel),
      })
    })
    if (ctx.rpc?.register) {
      await ctx.rpc.register(USAGE_RPC, {
        read: (input, call) => usage.read({ modelId: input?.modelId, catalog, signal: call.signal }),
      })
    }

    const scope = { providerID: PROVIDER_ID }
    await ctx.session.hook(
      "model.request",
      async (event) => {
        event.headers[KIND_HEADER] = event.kind
        event.headers[SESSION_HEADER] = event.sessionID
        const session = await ctx.session.get({ sessionID: event.sessionID }).catch(() => undefined)
        const info = session?.data ?? session
        event.headers[DIRECTORY_HEADER] = info?.location?.directory ?? info?.directory ?? ctx.location.directory
      },
      scope,
    )
    // agy retries its own API failures; replaying the whole turn would repeat its tool calls.
    await ctx.session.hook(
      "retry",
      (event) => {
        event.decision = { retry: false }
      },
      scope,
    )

    const events = ctx.event.subscribe({
      types: ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.deleted"],
    })
    ;(async () => {
      for await (const event of events) {
        const sessionID = event.data?.sessionID
        if (!sessionID) continue
        if (event.type === "session.deleted") await sessions.remove(sessionID)
        else await sessions.idle(sessionID)
      }
    })().catch(() => {})

    return async () => {
      await events[Symbol.asyncIterator]?.().return?.()
      if (--sessions.owners > 0) return
      sessions.unloading = setTimeout(() => {
        if (sessions.owners > 0) return
        usage.clear()
        sessions.close()
        if (globalThis[RUNTIME] === sessions) delete globalThis[RUNTIME]
      }, UNLOAD_GRACE_MS)
      sessions.unloading.unref?.()
    }
  },
})

function toModel(entry) {
  const defaults = Model.Info.default(PROVIDER_ID, Model.ID.make(entry.id))
  return {
    ...defaults,
    name: entry.name,
    // agy reports a 1M-token context; output limits are its own. 0 means unknown in OpenCode.
    limit: { context: CONTEXT, output: 0 },
    capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
    variants: THOUGHT_LEVELS.map((level) => ({ id: Model.VariantID.make(level), settings: { thoughtLevel: level } })),
    // The Google AI subscription covers usage.
    cost: [],
  }
}
