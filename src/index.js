// Antigravity Agent: an OpenCode provider that runs your signed-in `agy` CLI over ACP, the way Claude Agent runs
// `claude`. agy keeps its own system prompt and conversation; OpenCode adds its instructions and tools.
import { Model, Plugin } from "@opencode/plugin"
import { loginCommand } from "./acp.js"
import { DIRECTORY_HEADER, KIND_HEADER, PROVIDER_ID, RUNTIME, SESSION_HEADER, isGeminiModel } from "./model.js"
import { Sessions } from "./sessions.js"
import { USAGE_RPC, Usage } from "./usage.js"
import pkg from "../package.json" with { type: "json" }

const PACKAGE = "aisdk:" + new URL("./model.js", import.meta.url).href
const CATALOG_KEY = "models"
const geminiOnly = (models) => models.filter((model) => isGeminiModel(model?.id))
const THOUGHT_LEVELS = ["low", "medium", "high", "xhigh"]
const CONTEXT = 1_048_576
// A hot reload can briefly leave the shared runtime without a plugin instance.
const UNLOAD_GRACE_MS = 30_000

// Earlier versions close their process 30s after unload, even mid-generation.
// Hold one owner until the old process has stopped itself after its last turn.
function retire(previous, current) {
  current.previous = previous
  clearTimeout(previous.unloading)
  previous.owners = (previous.owners ?? 0) + 1
  const drain = () => {
    if (previous.owners > 1 || previous.agy.running || previous.busy) {
      setTimeout(drain, UNLOAD_GRACE_MS).unref?.()
      return
    }
    previous.owners--
    previous.close()
    current.previous = undefined
  }
  drain()
}

export default Plugin.define({
  id: "opencode-agy-agent",
  async setup(ctx) {
    let sessions = globalThis[RUNTIME]
    if (!sessions || (sessions.agy && sessions.version !== pkg.version)) {
      const previous = sessions
      sessions = globalThis[RUNTIME] = new Sessions(ctx.storage)
      if (previous) retire(previous, sessions)
    }
    sessions.version = pkg.version
    const usage = (sessions.usage ??= new Usage())
    clearTimeout(sessions.unloading)
    sessions.owners = (sessions.owners ?? 0) + 1
    const saved = await ctx.storage.get(CATALOG_KEY)
    // The models come from agy alone: the list it last reported for the signed-in account, or none yet.
    let catalog = geminiOnly(Array.isArray(saved) ? saved : [])

    // Every new agy session lists the account's models, which keeps the picker current in every location.
    const update = async (options) => {
      const listed = options?.find((option) => option.id === "model")?.options
      const next = geminiOnly((listed ?? []).map((option) => ({ id: option.value, name: option.name ?? option.value })))
      if (next.length === 0) return
      if (JSON.stringify(next) === JSON.stringify(catalog)) return
      catalog = next
      await ctx.storage.set(CATALOG_KEY, catalog)
      await ctx.provider.reload()
    }
    const listeners = (sessions.modelListeners ??= new Set())
    listeners.add(update)
    sessions.onModels = (options) => Promise.all([...listeners].map((listener) => listener(options)))
    // Asks agy for the list without a conversation: one read for every location asking at the same time. With agy
    // missing or signed out, there are no models until the next sign-in.
    const refresh = () =>
      (sessions.loading ??= sessions
        .models()
        .then((options) => sessions.onModels(options))
        .catch(() => {})
        .finally(() => delete sessions.loading))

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
      types: [
        "session.execution.succeeded",
        "session.execution.failed",
        "session.execution.interrupted",
        "session.deleted",
        "credential.updated",
        "credential.switched",
      ],
    })
    ;(async () => {
      for await (const event of events) {
        // A sign-in or an account switch can change the plan, and with it the models.
        if (event.type.startsWith("credential.")) {
          if (event.data?.integrationID === PROVIDER_ID) {
            usage.clear()
            refresh()
          }
          continue
        }
        const sessionID = event.data?.sessionID
        if (!sessionID) continue
        if (event.type === "session.deleted") await sessions.remove(sessionID)
        else await sessions.idle(sessionID)
      }
    })().catch(() => {})
    if (catalog.length === 0) refresh()

    return async () => {
      listeners.delete(update)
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
