import assert from "node:assert/strict"
import http from "node:http"
import test from "node:test"
import { Sessions, serverName, toolName, toolPrefix } from "../src/sessions.js"

const user = (text) => ({ role: "user", content: [{ type: "text", text }] })
const toolResult = (id, name, value) => ({
  role: "tool",
  content: [{ type: "tool-result", toolCallId: id, toolName: name, output: { type: "text", value } }],
})
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function postJson(url, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: "POST", headers: { "content-type": "application/json" } }, (res) => {
      let data = ""
      res.setEncoding("utf8")
      res.on("data", (chunk) => (data += chunk))
      res.on("end", () => resolve({ status: res.statusCode, body: data }))
    })
    req.on("error", reject)
    req.end(JSON.stringify(body))
  })
}

// Fake Agy driving the plugin's real local MCP HTTP endpoint for tool calls.
class FakeToolAgy {
  listeners = new Map()
  prompts = []
  resumes = []
  cancels = []
  closed = []
  #next = 0
  #bridgeUrl = new Map()
  #turns = new Map()
  handler

  async start() {}
  stop() {}
  get age() {
    return 0
  }
  get outdated() {
    return false
  }
  async request(method, params) {
    if (method === "session/new") {
      const sessionId = `agy-${++this.#next}`
      const url = params.mcpServers?.[0]?.env?.find((item) => item.name === "AGY_BRIDGE_URL")?.value
      if (url) this.#bridgeUrl.set(sessionId, url)
      return { sessionId, configOptions: [] }
    }
    if (method === "session/resume") {
      this.resumes.push(params.sessionId)
      const url = params.mcpServers?.[0]?.env?.find((item) => item.name === "AGY_BRIDGE_URL")?.value
      if (url) this.#bridgeUrl.set(params.sessionId, url)
      return {}
    }
    if (method === "session/close") {
      this.closed.push(params.sessionId)
      return {}
    }
    if (method === "session/set_config_option") return {}
    if (method === "session/prompt") {
      this.prompts.push({
        sessionId: params.sessionId,
        blocks: params.prompt,
        text: params.prompt.map((b) => b.text ?? "").join("\n"),
      })
      return new Promise((resolve) => {
        const ctx = {
          sessionId: params.sessionId,
          bridgeUrl: this.#bridgeUrl.get(params.sessionId),
          emitText: (text) =>
            this.listeners.get(params.sessionId)?.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }),
          finish: (result) => {
            this.#turns.delete(params.sessionId)
            resolve(result)
          },
          callTool: (id, name, args) =>
            postJson(this.#bridgeUrl.get(params.sessionId), { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
        }
        this.#turns.set(params.sessionId, ctx)
        void this.handler(ctx, this.prompts.length)
      })
    }
    return {}
  }
  notify(method, params) {
    if (method === "session/cancel") {
      this.cancels.push(params.sessionId)
      this.#turns.get(params.sessionId)?.finish({ stopReason: "cancelled" })
    }
  }
}

function memoryStorage() {
  const map = new Map()
  return {
    map,
    get: async (k) => map.get(k),
    set: async (k, v) => map.set(k, v),
    remove: async (k) => map.delete(k),
  }
}

async function runStep(sessions, sessionID, prompt) {
  const parts = []
  await sessions.run({
    sessionID,
    directory: "/repo",
    model: "gemini-4-neon",
    prompt,
    tools: [{ name: "question", description: "Ask user", inputSchema: { type: "object", properties: {} } }],
    emit: (part) => parts.push(part),
  })
  return parts
}

test("serverName and toolPrefix are deterministic and unique per session", () => {
  const a = serverName("ses_alpha")
  const b = serverName("ses_beta")
  assert.equal(a, serverName("ses_alpha"))
  assert.notEqual(a, b)
  assert.match(a, /^oc_[0-9a-f]{8}$/)
  assert.equal(toolPrefix("ses_alpha"), `mcp_${a}_`)
})

test("toolName stays within 64 characters including the per-session prefix", () => {
  const prefix = toolPrefix("ses_alpha")
  const short = toolName("read", prefix)
  assert.equal(short, "read")
  assert.ok(prefix.length + short.length <= 64)

  const long = toolName("mcp_some_very_long_server_name_with_a_really_long_tool_name", prefix)
  assert.ok(prefix.length + long.length <= 64)
  assert.match(long, /^[a-zA-Z0-9_-]+$/)
})

test("allows the session's own oc tools, eager or through call_mcp_tool, and rejects agy's built-ins", async (t) => {
  const sessions = new Sessions(memoryStorage())
  const agy = new FakeToolAgy()
  sessions.agy = agy
  t.after(() => sessions.close())

  const server = serverName("ses_perm")
  let answers
  agy.handler = async (ctx) => {
    const ask = (toolCall) => agy.listeners.get(ctx.sessionId).permission({ toolCall })
    answers = [
      ask({ toolCallId: "1", title: `${toolPrefix("ses_perm")}shell` }),
      ask({ toolCallId: "2", title: "call_mcp_tool", rawInput: { ServerName: server, ToolName: "shell", Arguments: {} } }),
      ask({ toolCallId: "5", title: `${server}/read` }),
      (agy.listeners.get(ctx.sessionId).update({ sessionUpdate: "tool_call", toolCallId: "6", title: "call_mcp_tool", rawInput: { ServerName: server, ToolName: "edit" } }),
      ask({ toolCallId: "6", title: "call_mcp_tool" })),
      ask({ toolCallId: "3", title: "call_mcp_tool", rawInput: { ServerName: serverName("ses_other"), ToolName: "shell" } }),
      ask({ toolCallId: "4", title: "run_command", rawInput: { CommandLine: "dir" } }),
    ]
    ctx.finish({ stopReason: "end_turn" })
  }

  await runStep(sessions, "ses_perm", [user("go")])
  assert.deepEqual(answers, ["allow_once", "allow_once", "allow_once", "allow_once", "reject_once", "reject_once"])
})

test("closes an idle session's agy conversation and resumes it on the next step", async (t) => {
  const sessions = new Sessions(memoryStorage())
  sessions.parkMs = 30
  const agy = new FakeToolAgy()
  sessions.agy = agy
  t.after(() => sessions.close())
  agy.handler = async (ctx) => {
    ctx.emitText("ok")
    ctx.finish({ stopReason: "end_turn" })
  }

  const first = [user("one")]
  await runStep(sessions, "ses_park", first)
  await wait(80)
  assert.deepEqual(agy.closed, ["agy-1"])

  await runStep(sessions, "ses_park", [...first, { role: "assistant", content: [{ type: "text", text: "ok" }] }, user("two")])
  assert.deepEqual(agy.resumes, ["agy-1"])
  assert.equal(agy.prompts.at(-1).sessionId, "agy-1")
})
test("pauses a waiting question turn before agy's MCP timeout and resumes the same agy session with the answer", async (t) => {
  const storage = memoryStorage()
  const sessions = new Sessions(storage)
  sessions.toolWaitMs = 40
  const agy = new FakeToolAgy()
  sessions.agy = agy
  t.after(() => sessions.close())

  let bridgeReply
  agy.handler = async (ctx, turnIndex) => {
    if (turnIndex === 1) {
      bridgeReply = ctx.callTool(1, "question", { q: "A or B?" })
      return
    }
    ctx.emitText("Got your choice: Option B")
    ctx.finish({ stopReason: "end_turn" })
  }

  const prompt1 = [user("Ask me first")]
  const step1 = await runStep(sessions, "ses_q1", prompt1)
  const call = step1.find((p) => p.type === "tool-call")
  assert.equal(call?.toolName, "question")

  // Wait past toolWaitMs so the plugin pauses agy cleanly before agy's 180s MCP timeout.
  const reply = await bridgeReply
  assert.equal(reply.status, 204)
  assert.deepEqual(agy.cancels, ["agy-1"])

  // Later (could be hours), the user answers the question.
  const prompt2 = [
    ...prompt1,
    { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "question", input: { q: "A or B?" } }] },
    toolResult(call.toolCallId, "question", "Option B"),
  ]
  const step2 = await runStep(sessions, "ses_q1", prompt2)
  const text = step2.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")
  assert.equal(text, "Got your choice: Option B")
  // Same agy conversation was kept (never closed or recreated) and received the user's answer.
  assert.deepEqual(agy.closed, [])
  assert.equal(agy.prompts.length, 2)
  assert.equal(agy.prompts[1].sessionId, "agy-1")
  assert.match(agy.prompts[1].text, /Option B/)
})

test("never replays a stale agy timeout message when agy ended while a tool was still waiting", async (t) => {
  const storage = memoryStorage()
  const sessions = new Sessions(storage)
  sessions.toolWaitMs = 0 // Simulate agy timing out on its own before the proactive pause.
  const agy = new FakeToolAgy()
  sessions.agy = agy
  t.after(() => sessions.close())

  agy.handler = async (ctx, turnIndex) => {
    if (turnIndex === 1) {
      ctx.callTool(1, "question", { q: "Continue?" }).catch(() => {})
      await wait(200)
      // Simulate agy's 3m0s timeout: agy finishes the turn with a bogus expiration message while OpenCode still waits.
      ctx.emitText("La question a expiré après 3 minutes.")
      ctx.finish({ stopReason: "end_turn" })
      return
    }
    ctx.emitText("Real answer received: Yes")
    ctx.finish({ stopReason: "end_turn" })
  }

  const prompt1 = [user("Ask to continue")]
  const step1 = await runStep(sessions, "ses_q2", prompt1)
  const call = step1.find((p) => p.type === "tool-call")
  assert.equal(call?.toolName, "question")

  // Wait for agy's simulated 3m0s timeout turn to finish.
  await wait(120)

  const prompt2 = [
    ...prompt1,
    { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "question", input: { q: "Continue?" } }] },
    toolResult(call.toolCallId, "question", "Yes"),
  ]
  const step2 = await runStep(sessions, "ses_q2", prompt2)
  const text = step2.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")
  assert.equal(text, "Real answer received: Yes")
  assert.doesNotMatch(text, /expiré/)
  // Polluted agy-1 was discarded and a clean agy-2 received OpenCode's true history including the real answer.
  assert.deepEqual(agy.closed, ["agy-1"])
  assert.equal(agy.prompts[1].sessionId, "agy-2")
  assert.match(agy.prompts[1].text, /"value":"Yes"/)
})

test("delivers a pending question answer after a plugin/OpenCode restart via session/resume", async (t) => {
  const storage = memoryStorage()
  const first = new Sessions(storage)
  first.toolWaitMs = 0
  const agy1 = new FakeToolAgy()
  first.agy = agy1
  agy1.handler = async (ctx) => {
    ctx.callTool(1, "question", { q: "Ship?" }).catch(() => {})
  }

  const prompt1 = [user("Ask before shipping")]
  const step1 = await runStep(first, "ses_q3", prompt1)
  const call = step1.find((p) => p.type === "tool-call")
  assert.equal(call?.toolName, "question")
  first.close()

  // Fresh Sessions instance simulates an OpenCode restart while the question was still open.
  const second = new Sessions(storage)
  const agy2 = new FakeToolAgy()
  second.agy = agy2
  t.after(() => second.close())
  agy2.handler = async (ctx) => {
    ctx.emitText("Shipping now!")
    ctx.finish({ stopReason: "end_turn" })
  }

  const prompt2 = [
    ...prompt1,
    { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "question", input: { q: "Ship?" } }] },
    toolResult(call.toolCallId, "question", "Go ahead"),
  ]
  const step2 = await runStep(second, "ses_q3", prompt2)
  const text = step2.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")
  assert.equal(text, "Shipping now!")
  assert.deepEqual(agy2.resumes, ["agy-1"])
  assert.match(agy2.prompts[0].text, /Go ahead/)
})

test("delivers a mid-turn user message with images instead of swallowing it during tool continuation", async (t) => {
  const storage = memoryStorage()
  const sessions = new Sessions(storage)
  sessions.toolWaitMs = 0
  const agy = new FakeToolAgy()
  sessions.agy = agy
  t.after(() => sessions.close())

  let bridgeReply
  agy.handler = async (ctx, turnIndex) => {
    if (turnIndex === 1) {
      bridgeReply = ctx.callTool(1, "question", { q: "Check status" })
      return
    }
    ctx.emitText("Saw both the tool result and your screenshot")
    ctx.finish({ stopReason: "end_turn" })
  }

  const prompt1 = [user("Start work")]
  const step1 = await runStep(sessions, "ses_mid", prompt1)
  const call = step1.find((p) => p.type === "tool-call")
  assert.equal(call?.toolName, "question")

  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47])
  const midTurnUser = {
    role: "user",
    content: [
      { type: "text", text: "Fix the New Tab UI [Image #1]" },
      { type: "file", mediaType: "image/png", filename: "clipboard.png", data: pngBytes },
    ],
  }
  const prompt2 = [
    ...prompt1,
    { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "question", input: { q: "Check status" } }] },
    toolResult(call.toolCallId, "question", "Tool output ok"),
    midTurnUser,
  ]

  const step2 = await runStep(sessions, "ses_mid", prompt2)
  const text = step2.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")
  assert.equal(text, "Saw both the tool result and your screenshot")

  const reply = await bridgeReply
  assert.equal(reply.status, 204)
  assert.deepEqual(agy.cancels, ["agy-1"])
  assert.deepEqual(agy.closed, [])
  assert.equal(agy.prompts.length, 2)
  assert.equal(agy.prompts[1].sessionId, "agy-1")
  assert.match(agy.prompts[1].text, /Tool output ok/)
  assert.match(agy.prompts[1].text, /Fix the New Tab UI/)
  const imageBlock = agy.prompts[1].blocks.find((b) => b.type === "image")
  assert.deepEqual(imageBlock, { type: "image", mimeType: "image/png", data: pngBytes.toString("base64") })
})

test("still continues the active MCP turn when only tool media follows a tool result", async (t) => {
  const storage = memoryStorage()
  const sessions = new Sessions(storage)
  sessions.toolWaitMs = 0
  const agy = new FakeToolAgy()
  sessions.agy = agy
  t.after(() => sessions.close())

  let mcpResponse
  agy.handler = async (ctx) => {
    mcpResponse = await ctx.callTool(1, "question", { q: "Take screenshot" })
    ctx.emitText("Got tool image")
    ctx.finish({ stopReason: "end_turn" })
  }

  const prompt1 = [user("Inspect screen")]
  const step1 = await runStep(sessions, "ses_media", prompt1)
  const call = step1.find((p) => p.type === "tool-call")
  assert.equal(call?.toolName, "question")

  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47])
  const prompt2 = [
    ...prompt1,
    { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "question", input: { q: "Take screenshot" } }] },
    toolResult(call.toolCallId, "question", "Captured"),
    { role: "user", content: [{ type: "file", mediaType: "image/png", data: pngBytes }] },
  ]

  const step2 = await runStep(sessions, "ses_media", prompt2)
  const text = step2.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")
  assert.equal(text, "Got tool image")
  assert.deepEqual(agy.cancels, [])
  assert.equal(agy.prompts.length, 1)
  const parsed = JSON.parse(mcpResponse.body)
  assert.equal(parsed.result.content[1].type, "image")
  assert.equal(parsed.result.content[1].data, pngBytes.toString("base64"))
})
