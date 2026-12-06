import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { LOGIN_MARKER, loginCommand, signedInAccount, signedInSince } from "../src/acp.js"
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

test("signedInSince sees only login logs written after the given time", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-log-"))
  const login = path.join(dir, "acp-login-20261125_000000-1.log")
  fs.writeFileSync(path.join(dir, "acp-server-20261125_000000-2.log"), "")
  assert.equal(signedInSince(0, dir), false)
  fs.writeFileSync(login, "")
  const written = fs.statSync(login).mtimeMs
  assert.equal(signedInSince(written - 1, dir), true)
  assert.equal(signedInSince(written, dir), false)
  fs.rmSync(dir, { recursive: true })
})

test("loginCommand sends agy's output to stderr and prints only a marker, whatever the agy path", () => {
  const [sh, flag, script, exe] = loginCommand("/opt/my agy/agy", "linux")
  assert.deepEqual([sh, flag, exe], ["/bin/sh", "-c", "/opt/my agy/agy"])
  assert.equal(script, `"$0" acp --login --app-data-dir opencode-agent 1>&2 && echo ${LOGIN_MARKER}`)
  const windows = loginCommand("C:\\Users\\O'Brien Smith\\agy.exe", "win32")
  assert.deepEqual(windows.slice(0, 4), ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand"])
  const decoded = Buffer.from(windows[4], "base64").toString("utf16le")
  assert.match(decoded, /^& 'C:\\Users\\O''Brien Smith\\agy\.exe' acp --login --app-data-dir opencode-agent \|/)
  assert.match(decoded, /exit \$LASTEXITCODE/)
  assert.ok(decoded.endsWith(`'${LOGIN_MARKER}'`))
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
