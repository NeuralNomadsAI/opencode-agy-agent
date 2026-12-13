import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { LOGIN_MARKER, loginCommand, signIn, signedInAccount, signedInSince } from "../src/acp.js"
import { MAX_AGE_MS, Sessions } from "../src/sessions.js"

const QUOTA = "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 143h.\n"

const OPTIONS = [{ id: "model", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] }]

// An agy that refuses every prompt for its first `refusals` processes, then answers "hello".
class FakeAgy {
  listeners = new Map()
  stops = []
  processes = 0
  running = false
  age = 0
  outdated = false
  account = "old@example.com"
  constructor(refusals) {
    this.refusals = refusals
  }
  async start() {
    if (!this.running) {
      this.processes++
      this.outdated = false
      this.age = 0
    }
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
  closed = []
  async request(method, params) {
    if (method === "session/new") return { sessionId: `agy-${this.processes}`, configOptions: OPTIONS }
    if (method === "session/close") this.closed.push(params.sessionId)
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

test("a sign-in since agy started restarts it before a new turn", async () => {
  const agy = new FakeAgy(0)
  await agy.start()
  agy.outdated = true
  assert.equal(await run(agy), "hello")
  assert.equal(agy.processes, 2)
})

test("models() reads agy's list from a session it closes, on an agy restarted after a sign-in", async (t) => {
  const agy = new FakeAgy(0)
  await agy.start()
  agy.outdated = true
  const sessions = new Sessions()
  sessions.agy = agy
  t.after(() => sessions.close())
  const options = await sessions.models()
  assert.deepEqual(options, OPTIONS)
  assert.equal(agy.processes, 2)
  assert.deepEqual(agy.closed, ["agy-2"])
})

test("signedInSince recognizes a successful terminal sign-in, not just an attempt", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-log-"))
  t.after(() => fs.rmSync(dir, { recursive: true }))
  const login = path.join(dir, "acp-login-20261125_000000-1.log")
  fs.writeFileSync(path.join(dir, "acp-server-20261125_000000-2.log"), "")
  assert.equal(signedInSince(0, dir), false)
  fs.writeFileSync(login, "login cancelled: no authorization code was entered")
  assert.equal(signedInSince(0, dir), false)
  fs.writeFileSync(login, "OAuth: authenticated successfully as someone@example.com")
  const written = fs.statSync(login).mtimeMs
  assert.equal(signedInSince(written - 1, dir), true)
  assert.equal(signedInSince(written, dir), false)
})

test("an ACP rejection with a warning emoji still retries an individual quota refusal", async () => {
  const agy = new FakeAgy(0)
  const request = agy.request.bind(agy)
  agy.request = async (method, params) => {
    if (method === "session/prompt" && agy.processes === 1) throw new Error("⚠️ Individual quota reached.")
    return request(method, params)
  }
  assert.equal(await run(agy), "hello")
  assert.equal(agy.processes, 2)
})

test("the Connect command launches the browser sign-in helper, including under bundled OpenCode", () => {
  const [node, script] = loginCommand("/opt/my node/node", "linux", false)
  assert.equal(node, "/opt/my node/node")
  assert.equal(path.basename(script), "login.js")
  assert.deepEqual(loginCommand("/opt/my opencode/opencode", "linux", true), [
    "/usr/bin/env", "BUN_BE_BUN=1", "/opt/my opencode/opencode", script,
  ])
  const windows = loginCommand("C:\\Users\\O'Brien Smith\\opencode.exe", "win32", true)
  assert.deepEqual(windows.slice(0, 4), ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand"])
  const decoded = Buffer.from(windows[4], "base64").toString("utf16le")
  assert.match(decoded, /\$env:BUN_BE_BUN = '1'/)
  assert.match(decoded, /& 'C:\\Users\\O''Brien Smith\\opencode\.exe' '.*login\.js'/)
  assert.match(decoded, /exit \$LASTEXITCODE/)
})

test("browser sign-in uses ACP and only signals a connection after agy confirms it", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-log-"))
  t.after(() => fs.rmSync(dir, { recursive: true }))
  let stopCount = 0
  const agy = {
    start: async () => ({ authMethods: [{ id: "oauth-personal" }] }),
    stop: () => stopCount++,
    request: async (method, params) => {
      assert.equal(method, "authenticate")
      assert.deepEqual(params, { methodId: "oauth-personal" })
      assert.equal(signedInSince(0, dir), false)
      throw new Error("Sign-in was cancelled")
    },
  }
  await assert.rejects(signIn(agy, dir), /cancelled/)
  assert.equal(signedInSince(0, dir), false)
  assert.equal(stopCount, 1)
  agy.request = async () => ({})
  assert.equal(await signIn(agy, dir), LOGIN_MARKER)
  assert.equal(signedInSince(0, dir), true)
  assert.equal(stopCount, 2)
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
