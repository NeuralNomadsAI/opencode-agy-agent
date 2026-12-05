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

test("only Gemini models are offered, from a saved list and from the list agy reports", async (t) => {
  const values = new Map([["models", MIXED]])
  let offered
  let reloads = 0
  const add = (provider) => (offered = provider.models.map((model) => model.id))
  let transform
  const cleanup = await plugin.setup({
    storage: { get: async (key) => values.get(key), set: async (key, value) => values.set(key, value), remove: async () => {} },
    integration: { transform: async () => {} },
    provider: { transform: async (callback) => (transform = callback)({ add }), reload: async () => (reloads++, transform({ add })) },
    session: { hook: async () => {}, get: async () => undefined },
    event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
    location: { directory: "/repo" },
  })
  const sessions = globalThis[RUNTIME]
  await sessions.listening
  t.after(async () => {
    await cleanup()
    clearTimeout(sessions.unloading)
    sessions.close()
    delete globalThis[RUNTIME]
  })
  assert.deepEqual(offered, GEMINI)

  const reported = [{ id: "gemini-4-carbon-low" }, ...MIXED].map((model) => ({ value: model.id, name: model.name }))
  await sessions.onModels([{ id: "model", options: reported }])
  assert.equal(reloads, 1)
  assert.deepEqual(offered, ["gemini-4-carbon-low", ...GEMINI])
  assert.deepEqual(values.get("models").map((model) => model.id), ["gemini-4-carbon-low", ...GEMINI])
})

test("a model that is not Gemini is refused even when something else names it", () => {
  const provider = createAgyAgent()
  assert.equal(provider.languageModel("gemini-4-neon-high").modelId, "gemini-4-neon-high")
  for (const id of ["claude-opus-5-5", "claude-sonnet-5-5-high", "gpt-oss-120b-medium", undefined]) {
    assert.throws(() => provider.languageModel(id), /only runs Gemini models/)
  }
})
