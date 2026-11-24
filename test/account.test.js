import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { signedInAccount } from "../src/acp.js"
import { MAX_AGE_MS, Sessions } from "../src/sessions.js"

const QUOTA = "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 143h.\n"

// An agy that refuses every prompt for its first `refusals` processes, then answers "hello".
class FakeAgy {
  listeners = new Map()
  stops = []
  processes = 0
  running = false
  age = 0
  account = "old@example.com"
  constructor(refusals) {
    this.refusals = refusals
  }
  async start() {
    if (!this.running) this.processes++
    this.running = true
  }
  notify() {}
  stop(reason) {
    if (!this.running) return
    this.stops.push(reason)
    this.running = false
    for (const listener of this.listeners.values()) listener.exit(new Error(reason))
    this.listeners.clear()
  }
  async request(method, params) {
    if (method === "session/new") return { sessionId: `agy-${this.processes}` }
    if (method !== "session/prompt") return {}
    const text = this.processes <= this.refusals ? QUOTA : "hello"
    this.listeners.get(params.sessionId).update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
    return { stopReason: "end_turn" }
  }
}

async function run(agy) {
  const sessions = new Sessions()
  sessions.agy = agy
  const parts = []
  await sessions.run({
    sessionID: "ses_test",
    prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    tools: [],
    model: "gemini-4-neon",
    directory: os.tmpdir(),
    emit: (part) => parts.push(part),
  })
  sessions.close()
  return parts.filter((part) => part.type === "text-delta").map((part) => part.delta).join("")
}

test("a quota refusal restarts agy once and the retried turn shows only the new answer", async () => {
  const agy = new FakeAgy(1)
  assert.equal(await run(agy), "hello")
  assert.equal(agy.processes, 2)
  assert.match(agy.stops[0], /pick up the Antigravity account/)
})

test("a refusal that survives the restart is shown once, with the signed-in account", async () => {
  const agy = new FakeAgy(2)
  const text = await run(agy)
  assert.equal(agy.processes, 2)
  assert.equal(text.split("Individual quota reached").length, 2)
  assert.match(text, /Antigravity account: old@example\.com/)
})

test("an agy process older than MAX_AGE_MS restarts before a new turn", async () => {
  const agy = new FakeAgy(0)
  await agy.start()
  agy.age = MAX_AGE_MS + 1
  assert.equal(await run(agy), "hello")
  assert.equal(agy.processes, 2)
})

test("signedInAccount reads the last sign-in from this process's own log", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-log-"))
  fs.writeFileSync(path.join(dir, "acp-server-20261124_234107-6028.log"),
    "OAuth: authenticated successfully as old@example.com\nOAuth: authenticated successfully as new@example.com\n")
  fs.writeFileSync(path.join(dir, "acp-server-20261124_234107-7000.log"), "OAuth: authenticated successfully as other@example.com\n")
  assert.equal(signedInAccount(6028, dir), "new@example.com")
  assert.equal(signedInAccount(1, dir), undefined)
  fs.rmSync(dir, { recursive: true })
})
