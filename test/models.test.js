import assert from "node:assert/strict"
import test from "node:test"
import plugin from "../src/index.js"
import { RUNTIME, createAgyAgent } from "../src/model.js"

const MIXED = [
  { id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
  { id: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
  { id: "gpt-oss-120b-medium", name: "GPT-OSS 120B" },
  { id: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
]
const GEMINI = ["gemini-4-neon-high", "gemini-pro-orchestrator"]
const reported = (models) => [{ id: "model", options: models.map((model) => ({ value: model.id, name: model.name })) }]
const settle = () => new Promise((resolve) => setTimeout(resolve, 10))

// One location's plugin instance: what it offers, what it saved, and the events it receives.
function location(saved) {
  const values = new Map(saved ? [["models", saved]] : [])
  const state = { values, offered: undefined, reloads: 0, events: [], wake: undefined }
  const add = (provider) => (state.offered = provider.models.map((model) => model.id))
  let transform
  state.emit = (event) => (state.events.push(event), state.wake?.())
  state.ctx = {
    storage: { get: async (key) => values.get(key), set: async (key, value) => values.set(key, value), remove: async () => {} },
    integration: { transform: async () => {} },
    provider: { transform: async (callback) => (transform = callback)({ add }), reload: async () => (state.reloads++, transform({ add })) },
    session: { hook: async () => {}, get: async () => undefined },
    event: {
      subscribe: () => ({
        async *[Symbol.asyncIterator]() {
          while (true) {
            while (state.events.length) yield state.events.shift()
            await new Promise((resolve) => (state.wake = resolve))
          }
        },
      }),
    },
    location: { directory: "/repo" },
  }
  return state
}

// The shared runtime, with an agy whose answers the test decides.
function runtime(t, models) {
  const sessions = { reads: 0, models: () => (sessions.reads++, models()), close() {}, remove: async () => {}, idle: async () => {} }
  globalThis[RUNTIME] = sessions
  t.after(() => {
    clearTimeout(sessions.unloading)
    delete globalThis[RUNTIME]
  })
  return sessions
}

test("only Gemini models are offered, from a saved list and from the list agy reports", async (t) => {
  const sessions = runtime(t, async () => assert.fail("a saved list needs no read at load"))
  const here = location(MIXED)
  t.after(await plugin.setup(here.ctx))
  assert.deepEqual(here.offered, GEMINI)

  await sessions.onModels(reported([{ id: "gemini-4-carbon-low" }, ...MIXED]))
  assert.equal(here.reloads, 1)
  assert.deepEqual(here.offered, ["gemini-4-carbon-low", ...GEMINI])
  assert.deepEqual(here.values.get("models").map((model) => model.id), ["gemini-4-carbon-low", ...GEMINI])
})

test("with no saved list, every location gets agy's list from one read at load", async (t) => {
  let answer
  const sessions = runtime(t, () => new Promise((resolve) => (answer = resolve)))
  const [here, there] = [location(), location()]
  t.after(await plugin.setup(here.ctx))
  t.after(await plugin.setup(there.ctx))
  assert.deepEqual([here.offered, there.offered], [[], []])

  answer(reported(MIXED))
  await settle()
  assert.equal(sessions.reads, 1)
  assert.deepEqual([here.offered, there.offered], [GEMINI, GEMINI])
})

test("agy missing or signed out leaves no models until a sign-in for this integration", async (t) => {
  let signedIn = false
  const sessions = runtime(t, async () => {
    if (!signedIn) throw new Error("Authentication required")
    return reported(MIXED)
  })
  const here = location()
  t.after(await plugin.setup(here.ctx))
  await settle()
  assert.deepEqual(here.offered, [])

  signedIn = true
  here.emit({ type: "credential.updated", data: { integrationID: "openai" } })
  await settle()
  assert.equal(sessions.reads, 1)
  here.emit({ type: "credential.updated", data: { integrationID: "agy-agent" } })
  await settle()
  assert.equal(sessions.reads, 2)
  assert.deepEqual(here.offered, GEMINI)
})

test("a model that is not Gemini is refused even when something else names it", () => {
  const provider = createAgyAgent()
  assert.equal(provider.languageModel("gemini-4-neon-high").modelId, "gemini-4-neon-high")
  for (const id of ["claude-opus-5-5", "claude-sonnet-5-5-high", "gpt-oss-120b-medium", undefined]) {
    assert.throws(() => provider.languageModel(id), /only runs Gemini models/)
  }
})
