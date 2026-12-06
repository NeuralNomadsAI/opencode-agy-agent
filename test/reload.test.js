import assert from "node:assert/strict"
import test from "node:test"
import plugin from "../src/index.js"
import { RUNTIME } from "../src/model.js"

function context() {
  // A saved list, so loading does not ask a real agy for one.
  const values = new Map([["models", [{ id: "gemini-4-neon", name: "Gemini 4 Neon" }]]])
  return {
    storage: { get: async (key) => values.get(key), set: async (key, value) => values.set(key, value), remove: async () => {} },
    integration: { transform: async () => {} },
    provider: { transform: async () => {}, reload: async () => {} },
    session: { hook: async () => {}, get: async () => undefined },
    event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
    location: { directory: "/repo" },
  }
}

test("a plugin reload in every location keeps agy, and only a lasting unload stops it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const [a, b] = [await plugin.setup(context()), await plugin.setup(context())]
  const sessions = globalThis[RUNTIME]
  await sessions.listening
  const runtimes = new Set([sessions])
  t.after(() => {
    for (const runtime of runtimes) {
      clearTimeout(runtime.unloading)
      runtime.close()
    }
    delete globalThis[RUNTIME]
  })
  let stops = 0
  sessions.agy.stop = () => stops++

  await a()
  await b()
  const { default: replacement } = await import("../src/index.js?reloaded")
  const reloaded = await replacement.setup(context())
  runtimes.add(globalThis[RUNTIME])
  await globalThis[RUNTIME].listening
  t.mock.timers.tick(30_000)
  assert.equal(stops, 0)
  assert.equal(globalThis[RUNTIME], sessions)

  await reloaded()
  t.mock.timers.tick(30_000)
  assert.equal(stops, 1)
  assert.equal(globalThis[RUNTIME], undefined)
})
