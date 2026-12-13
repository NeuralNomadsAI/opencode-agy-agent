// OpenCode sessions mapped to agy sessions in one shared `agy acp` process, subagents included.
// OpenCode's tools reach agy through an MCP server. When agy calls one, the OpenCode step ends with that tool call
// while agy's turn waits; the next step hands OpenCode's result back and keeps reading the same turn.
import { createHash, randomUUID } from "node:crypto"
import http from "node:http"
import os from "node:os"
import { fileURLToPath } from "node:url"
import { Agy } from "./acp.js"
import * as History from "./history.js"

export const IDLE_MS = 5 * 60_000
// agy refreshes its Google token into the OS keyring it shares with `agy` and Antigravity, so a long-lived process
// writes its account back over a newer sign-in. It restarts between turns once this old.
export const MAX_AGE_MS = 15 * 60_000
// agy times out ACP MCP tool calls after 180s. Pause the waiting agy turn before that so `question`, permission
// prompts and long tools can wait indefinitely and resume the same agy conversation with their real results.
export const TOOL_WAIT_MS = 150_000
// agy reports these as the turn's only text. A restart picks up an account switched since it started.
const REFUSAL = /^\s*⚠\uFE0F?\s*(?:Individual quota reached\b|(?:You are )?not logged into Antigravity\b)/i
const RETRY = Symbol("retry")
const NO_REPLY = Symbol("no-reply")
const RESTARTED = "agy restarted to pick up the Antigravity account signed in with agy; send the message again"
// Tool calls that arrive this close together end the same OpenCode step.
const QUIET_MS = 150
const PREFIX = "mcp_oc_"
const BRIDGE = fileURLToPath(new URL("./bridge.js", import.meta.url))
const CANCELLED = { content: [{ type: "text", text: "Cancelled by user." }], isError: true }

const RUNTIME =
  "<runtime_info>You are running in oc through the Antigravity CLI. Mention this only when asked.</runtime_info>"
// agy's built-in tools cannot be switched off over ACP, so they are ruled out here, like Claude Agent removes them.
const toolsRule = (prefix) =>
  `Your built-in tools (read_file, write_file, edit_file, run_command, search_web, invoke_subagent and the others) are unavailable here: never call them. Use only the tools whose names start with ${prefix}. They are oc's tools and run with the user's permissions.`
const SIDE_RULE = "Do not use any tool. Answer with text only."

// Per-session MCP server name: agy shares MCP names across sessions in one process and keeps old names on
// session/resume, so a fixed server name causes resumed sessions to see another session's bridge.
export function serverName(sessionID) {
  return `oc_${createHash("sha256").update(sessionID).digest("hex").slice(0, 8)}`
}

export function toolPrefix(sessionID) {
  return `mcp_${serverName(sessionID)}_`
}

export function toolName(name, prefix = PREFIX) {
  const limit = 64 - prefix.length
  if (name.length <= limit && /^[a-zA-Z0-9_-]+$/.test(name)) return name
  const digest = createHash("sha256").update(name).digest("hex").slice(0, 10)
  return name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, limit - 11) + "_" + digest
}

// agy names an eager MCP tool `mcp_<server>_<tool>`; with many tools it calls them through its lazy
// `call_mcp_tool` wrapper, which names the server (`<server>/<tool>`, or `ServerName` in its input)
// instead. The server name is unique to this session. Later updates may carry only the call ID.
const isOwnTool = (update, entry) => {
  if (!entry.prefix) return false
  const own = [update.name, update.title].some((value) => value?.includes(entry.prefix)) ||
    JSON.stringify(update).includes(entry.server)
  if (own && update.toolCallId) entry.ownCalls.add(update.toolCallId)
  return own || entry.ownCalls.has(update.toolCallId)
}

class Turn {
  events = []
  #wake

  push(event) {
    this.events.push(event)
    this.#wake?.()
  }

  // The next event, undefined after `timeout` ms of silence, or { kind: "abort" }.
  next(timeout, signal) {
    if (this.events.length > 0) return Promise.resolve(this.events.shift())
    if (signal?.aborted) return Promise.resolve({ kind: "abort" })
    return new Promise((resolve) => {
      const done = (event) => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", abort)
        this.#wake = undefined
        resolve(event)
      }
      const abort = () => done({ kind: "abort" })
      const timer = timeout === undefined ? undefined : setTimeout(() => done(undefined), timeout)
      this.#wake = () => done(this.events.shift())
      signal?.addEventListener("abort", abort, { once: true })
    })
  }
}

export class Sessions {
  #createAgy
  toolWaitMs = TOOL_WAIT_MS
  parkMs = IDLE_MS
  #entries = new Map()
  #busy = new Set()
  #idle
  #token = randomUUID()
  #server
  #port

  constructor(storage, createAgy = () => new Agy()) {
    this.storage = storage
    this.#createAgy = createAgy
    this.agy = createAgy()
    this.#server = http.createServer((request, response) => this.#http(request, response))
    this.#server.requestTimeout = 0
    this.listening = new Promise((resolve) =>
      this.#server.listen(0, "127.0.0.1", () => {
        this.#port = this.#server.address().port
        resolve()
      }),
    )
  }

  close() {
    clearTimeout(this.#idle)
    for (const entry of this.#entries.values()) {
      clearTimeout(entry.waiting)
      clearTimeout(entry.parking)
      for (const resolve of entry.calls.values()) resolve(NO_REPLY)
      entry.calls.clear()
    }
    for (const agy of new Set([this.agy, ...[...this.#busy].map((entry) => entry.agy)])) agy.stop()
    this.#server.close()
    this.#server.closeAllConnections?.()
  }

  // One model step for an OpenCode session. `request.emit` receives AI SDK stream parts and ends with a finish part.
  async run(request) {
    const entry = request.sessionID ? await this.#entry(request) : this.#sideEntry(request)
    if (entry.legacy) return entry.legacy.run(request)
    clearTimeout(this.#idle)
    entry.tools = request.tools
    const messages = History.conversation(request.prompt)
    const context = History.hash([entry.directory, History.system(request.prompt)])
    try {
      clearTimeout(entry.waiting)
      clearTimeout(entry.parking)
      await entry.closing
      await entry.pausing
      // Older checkpoints have no context fingerprint. Resume once and stamp it on the next save.
      if (entry.state?.context !== undefined && entry.state.context !== context) await this.#forget(entry)
      entry.context = context
      if (entry.turn && !this.#continue(entry, messages)) {
        if (!(await this.#cancel(entry))) await this.#forget(entry)
      }
      if (entry.turn) return await this.#step(entry, request, messages)
      this.#release(entry)
      await this.#acquire(entry)
      await this.#begin(entry, request, messages)
      if ((await this.#step(entry, request, messages, true)) !== RETRY) return
      // Reopen the last accepted checkpoint on the new process, even for long histories.
      if (entry.side) await this.#forget(entry)
      else await this.#park(entry)
      this.#release(entry)
      await this.#acquire(entry, entry.agy === this.agy)
      await this.#begin(entry, request, messages)
      await this.#step(entry, request, messages)
    } finally {
      if (entry.side) await this.#forget(entry)
      else if (!entry.turn) this.#armPark(entry)
      if (!entry.turn) this.#release(entry)
      this.#armIdle()
    }
  }

  // The model options agy offers the signed-in account, read from a session that never prompts a model.
  async models() {
    clearTimeout(this.#idle)
    const probe = {}
    try {
      await this.#acquire(probe)
      const session = await probe.agy.request("session/new", { cwd: os.homedir(), mcpServers: [] })
      await probe.agy.request("session/close", { sessionId: session.sessionId }).catch(() => {})
      if (probe.agy !== this.agy || probe.agy.outdated) return this.models()
      return session.configOptions
    } finally {
      this.#release(probe)
      this.#armIdle()
    }
  }

  // Pin a process from session setup through the last tool result, including one-off requests.
  async #acquire(entry, retry = false) {
    if (retry || this.agy.outdated || this.agy.age > MAX_AGE_MS) {
      if (this.#inUse(this.agy)) this.agy = this.#createAgy()
      else this.agy.stop(retry ? RESTARTED : undefined)
    }
    if (entry.live && entry.agy !== this.agy) await this.#park(entry)
    clearTimeout(this.#idle)
    entry.agy = this.agy
    this.#busy.add(entry)
    await entry.agy.start()
  }

  #inUse(agy) {
    return [...this.#busy].some((entry) => entry.agy === agy)
  }

  get busy() {
    return this.#busy.size > 0
  }

  hasTurn(sessionID) {
    const entry = this.#entries.get(sessionID)
    return Boolean(entry?.turn || entry?.pausing)
  }

  #release(entry) {
    if (!this.#busy.delete(entry)) return
    if (entry.agy !== this.agy && !this.#inUse(entry.agy)) entry.agy.stop()
  }

  // OpenCode stopped running the session, so a turn waiting for tool results will not get them.
  async idle(sessionID) {
    const entry = this.#entries.get(sessionID)
    if (entry?.pausing) await entry.pausing
    if (entry?.turn) {
      if (!(await this.#cancel(entry))) await this.#forget(entry)
      this.#release(entry)
    }
    this.#armIdle()
  }

  async remove(sessionID) {
    const entry = this.#entries.get(sessionID)
    this.#entries.delete(sessionID)
    if (entry) {
      await entry.pausing
      await this.#forget(entry)
      this.#release(entry)
    }
    await this.storage?.remove(key(sessionID))
  }

  async #entry(request) {
    let entry = this.#entries.get(request.sessionID)
    if (!entry) {
      // A tool result can cross a hot upgrade. Release its old MCP call before resuming the checkpoint.
      let state = await this.#load(request.sessionID)
      if (state?.pending && this.previous) {
        for (let old = this.previous; old; old = old.previous) {
          // In 0.1.16 only run() waits for an in-flight pause without deleting its checkpoint.
          if (!old.hasTurn && old.agy.listeners.has(state.agyID)) return { legacy: old }
          if (old.hasTurn?.(request.sessionID)) {
            await old.idle(request.sessionID)
            state = await this.#load(request.sessionID)
            break
          }
        }
      }
      entry = {
        id: request.sessionID,
        server: serverName(request.sessionID),
        prefix: toolPrefix(request.sessionID),
        calls: new Map(),
        ownCalls: new Set(),
        state,
      }
      this.#entries.set(request.sessionID, entry)
    }
    entry.directory = request.directory ?? entry.directory ?? os.homedir()
    return entry
  }

  #sideEntry(request) {
    return { id: `side-${randomUUID()}`, side: true, calls: new Map(), directory: request.directory ?? os.homedir() }
  }

  async #load(sessionID) {
    const saved = await this.storage?.get(key(sessionID))
    return saved && typeof saved.agyID === "string" ? saved : undefined
  }

  // Hands OpenCode's tool results to the waiting MCP calls. False when a user message arrived mid-turn,
  // earlier history changed, results are missing, or agy's turn already ended.
  #continue(entry, messages) {
    if (entry.calls.size === 0 || entry.turn?.done) return false
    if (History.unseen(messages, entry.state) === undefined) return false
    if (History.hasUserMessage(messages, entry.mark ?? 0)) return false
    const results = History.toolResults(messages, entry.mark ?? 0)
    if ([...entry.calls.keys()].some((id) => !results.has(id))) return false
    for (const [id, resolve] of entry.calls) resolve(results.get(id))
    entry.calls.clear()
    return true
  }

  #armWait(entry) {
    clearTimeout(entry.waiting)
    if (!entry.turn || entry.calls.size === 0 || this.toolWaitMs <= 0) return
    const turn = entry.turn
    entry.waiting = setTimeout(() => {
      if (entry.turn === turn) void this.#pause(entry)
    }, this.toolWaitMs)
    entry.waiting.unref?.()
  }

  // Cancels agy's waiting turn before its 180s MCP timeout, keeping the agy session so tool results can resume it later.
  #pause(entry) {
    if (!entry.turn) return
    const work = (async () => {
      const clean = await this.#cancel(entry)
      // If agy had already finished or timed out on its own, drop the polluted conversation so OpenCode's history wins.
      if (!clean) await this.#forget(entry)
      else this.#armPark(entry)
      this.#release(entry)
      this.#armIdle()
    })().finally(() => {
      if (entry.pausing === work) entry.pausing = undefined
    })
    entry.pausing = work
    return work
  }

  // Cancels agy's active turn before releasing parked MCP calls with 204 so agy never sees a synthetic tool error.
  // Returns true when no turn was active or agy stopped cleanly with `cancelled`.
  async #cancel(entry) {
    clearTimeout(entry.waiting)
    const turn = entry.turn
    entry.turn = undefined
    const calls = [...entry.calls.values()]
    entry.calls.clear()
    const alreadyDone = Boolean(turn?.done)
    if (turn && !alreadyDone && entry.live && entry.state?.agyID) {
      entry.agy.notify("session/cancel", { sessionId: entry.state.agyID })
      await this.#settle(turn.finished)
    }
    for (const resolve of calls) resolve(NO_REPLY)
    return !turn || (!alreadyDone && turn.stopReason === "cancelled")
  }

  #settle(promise) {
    let timer
    return Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(resolve, 10_000)
        timer.unref?.()
      }),
    ]).finally(() => clearTimeout(timer))
  }

  async #save(entry, messages, pending = false) {
    if (entry.side || !entry.state?.agyID) return
    entry.state = { agyID: entry.state.agyID, context: entry.context, seen: messages.length, hash: History.hash(messages), pending }
    await this.storage?.set(key(entry.id), entry.state)
  }

  async #forget(entry) {
    await this.#cancel(entry)
    const agyID = entry.state?.agyID
    if (agyID && entry.live) {
      entry.agy.listeners.delete(agyID)
      await entry.agy.request("session/close", { sessionId: agyID }).catch(() => {})
    }
    entry.live = false
    entry.state = undefined
    entry.config = undefined
    if (!entry.side) await this.storage?.remove(key(entry.id))
  }

  async #begin(entry, request, messages) {
    let start = History.unseen(messages, entry.state)
    // agy's conversation no longer matches OpenCode's: start a new one with the whole history as a checkpoint.
    if (start === undefined && entry.state) await this.#forget(entry)
    if (await this.#open(entry, request)) start = 0
    let blocks = entry.side ? History.transcript(messages) : History.content(messages.slice(start ?? 0))
    if (blocks.length === 0) blocks = [{ type: "text", text: "Continue." }]
    const turn = new Turn()
    entry.turn = turn
    turn.finished = entry.agy
      .request("session/prompt", { sessionId: entry.state.agyID, prompt: blocks })
      .then(
        (result) => {
          turn.done = true
          turn.stopReason = result?.stopReason
          turn.push({ kind: "end", result })
        },
        (error) => {
          turn.done = true
          turn.push({ kind: "fail", error })
        },
      )
  }

  // Starts agy, then resumes or creates this session's agy conversation and applies the model settings.
  // True when agy starts a new conversation, which needs the whole history.
  async #open(entry, request) {
    await this.listening
    let created = false
    if (!entry.live) {
      const params = {
        cwd: entry.directory,
        mcpServers: entry.side ? [] : [this.#mcpServer(entry)],
        _meta: { antigravity: { systemPrompt: { append: this.#system(entry, request) } } },
      }
      const resumed =
        entry.state &&
        (await entry.agy.request("session/resume", { ...params, sessionId: entry.state.agyID }).then(
          () => true,
          () => false,
        ))
      if (!resumed) {
        const session = await entry.agy.request("session/new", params)
        entry.state = { agyID: session.sessionId, seen: 0, hash: "" }
        created = true
        if (entry.agy === this.agy) Promise.resolve(this.onModels?.(session.configOptions)).catch(() => {})
      }
      entry.live = true
      entry.config = {}
      this.#listen(entry)
    }
    await this.#configure(entry, "model", request.model)
    // Models without thought levels refuse this option; agy then keeps its default.
    await this.#configure(entry, "thought_level", request.thought ?? "high").catch(() => {})
    return created
  }

  async #configure(entry, configId, value) {
    if (entry.config[configId] === value) return
    await entry.agy.request("session/set_config_option", { sessionId: entry.state.agyID, configId, value })
    entry.config[configId] = value
  }

  #system(entry, request) {
    const own = History.system(request.prompt)
    return [RUNTIME, entry.side ? SIDE_RULE : toolsRule(entry.prefix), own].filter(Boolean).join("\n\n")
  }

  #listen(entry) {
    entry.agy.listeners.set(entry.state.agyID, {
      update: (update) => {
        // Register own call IDs now: agy can ask permission for a call before this turn consumes its update.
        if (update.sessionUpdate?.startsWith("tool_call")) isOwnTool(update, entry)
        entry.turn?.push({ kind: "update", update })
      },
      // OpenCode asks its own permissions when it runs its tools.
      permission: (params) => {
        if (isOwnTool({ ...params, ...params.toolCall }, entry)) return "allow_once"
        console.error(`opencode-agy-agent: rejected agy tool permission ${JSON.stringify(params).slice(0, 600)}`)
        return "reject_once"
      },
      exit: (error) => {
        clearTimeout(entry.waiting)
        entry.live = false
        entry.turn?.push({ kind: "fail", error })
        for (const resolve of entry.calls.values()) resolve(CANCELLED)
        entry.calls.clear()
      },
    })
  }

  #mcpServer(entry) {
    const env = [{ name: "AGY_BRIDGE_URL", value: `http://127.0.0.1:${this.#port}/${this.#token}/${encodeURIComponent(entry.id)}` }]
    // A compiled Bun binary such as opencode.exe runs scripts as `bun` with this variable.
    if (process.versions.bun) env.push({ name: "BUN_BE_BUN", value: "1" })
    return { name: entry.server, command: process.execPath, args: [BRIDGE], env }
  }

  // RETRY, without emitting anything, when `retry` allows it and agy refused the whole turn for its account.
  async #step(entry, request, messages, retry = false) {
    const turn = entry.turn
    const stream = output(request.emit)
    let called = false
    let refusal
    const account = () => {
      const name = entry.agy.account
      return name
        ? `\n\n(Antigravity account: ${name}. To switch accounts, sign in with another account in Antigravity CLI.)`
        : ""
    }
    while (true) {
      const event = await turn.next(called ? QUIET_MS : undefined, request.signal)
      const text = event?.kind === "update" && event.update.sessionUpdate === "agent_message_chunk" &&
        event.update.content?.type === "text" ? event.update.content.text : undefined
      if (text !== undefined && !stream.started && refusal === undefined && REFUSAL.test(text)) {
        refusal = text
        continue
      }
      if (refusal !== undefined && event?.kind !== "end") {
        stream.text(refusal)
        refusal = undefined
      }
      if (event === undefined) {
        // agy waits for these results; OpenCode runs the tools and calls the model again.
        entry.mark = messages.length
        await this.#save(entry, messages, true)
        this.#armWait(entry)
        stream.finish({ unified: "tool-calls", raw: "tool_use" }, usage(entry.used))
        return
      }
      if (event.kind === "abort") {
        if (!(await this.#cancel(entry))) await this.#forget(entry)
        else await this.#save(entry, messages)
        return
      }
      if (event.kind === "fail") {
        entry.turn = undefined
        const message = event.error?.message ?? ""
        if (stream.started || !(REFUSAL.test(message) || REFUSAL.test(`⚠ ${message}`))) throw event.error
        if (retry) return RETRY
        throw new Error(event.error.message + account())
      }
      if (event.kind === "end") {
        entry.turn = undefined
        if (refusal !== undefined) {
          if (retry) return RETRY
          stream.text(refusal + account())
        } else await this.#save(entry, messages)
        const reason = event.result?.stopReason
        stream.finish(
          { unified: reason === "max_tokens" ? "length" : reason === "refusal" ? "content-filter" : "stop", raw: reason },
          usage(entry.used, event.result?.usage),
        )
        return
      }
      if (event.kind === "call") {
        called = true
        entry.calls.set(event.id, event.resolve)
        stream.call(event)
        continue
      }
      const update = event.update
      if (update.sessionUpdate === "usage_update") entry.used = update.used
      else if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text")
        stream.text(update.content.text)
      else if (update.sessionUpdate === "agent_thought_chunk" && update.content?.type === "text")
        stream.reasoning(update.content.text)
      else if (update.sessionUpdate.startsWith("tool_call") && !isOwnTool(update, entry)) stream.native(update)
    }
  }

  async #http(request, response) {
    const [, token, sessionID] = (request.url ?? "").split("/")
    const entry = this.#entries.get(decodeURIComponent(sessionID ?? ""))
    if (token !== this.#token || request.method !== "POST") return response.writeHead(404).end()
    let body = ""
    for await (const chunk of request) body += chunk
    let message
    try {
      message = JSON.parse(body)
    } catch {
      return response.writeHead(400).end()
    }
    if (message.id === undefined) return response.writeHead(204).end()
    const result = await this.#mcp(entry, message)
    if (result === NO_REPLY) return response.writeHead(204).end()
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }))
  }

  #mcp(entry, message) {
    const tools = entry?.tools ?? []
    switch (message.method) {
      case "initialize":
        return {
          protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: entry?.server ?? "oc", version: "1.0.0" },
        }
      case "tools/list":
        return {
          tools: tools.map((tool) => ({
            name: toolName(tool.name, entry?.prefix),
            description: tool.description ?? "",
            inputSchema: tool.inputSchema,
          })),
        }
      case "tools/call": {
        const tool = tools.find((item) => toolName(item.name, entry?.prefix) === message.params?.name)
        if (!tool) return { content: [{ type: "text", text: "This tool is no longer available." }], isError: true }
        if (!entry?.turn) return CANCELLED
        return new Promise((resolve) =>
          entry.turn.push({ kind: "call", id: `agy-${randomUUID()}`, name: tool.name, input: message.params.arguments ?? {}, resolve }),
        )
      }
      default:
        return {}
    }
  }

  // agy keeps one MCP bridge process per open conversation, so a session idle for IDLE_MS closes its agy
  // conversation; the saved agy ID resumes it on the next step.
  #armPark(entry) {
    clearTimeout(entry.parking)
    if (entry.side || !entry.live) return
    entry.parking = setTimeout(() => void this.#park(entry), this.parkMs)
    entry.parking.unref?.()
  }

  async #park(entry) {
    if (entry.turn || entry.pausing || entry.calls.size > 0 || !entry.live) return
    const agyID = entry.state?.agyID
    entry.live = false
    entry.config = {}
    if (!agyID) return
    entry.agy.listeners.delete(agyID)
    entry.closing = entry.agy.request("session/close", { sessionId: agyID }).catch(() => {})
    await entry.closing
  }

  #armIdle() {
    clearTimeout(this.#idle)
    if (this.#inUse(this.agy)) return
    this.#idle = setTimeout(() => this.agy.stop(), IDLE_MS)
    this.#idle.unref?.()
  }
}

const key = (sessionID) => `session/${sessionID}`

function usage(used, totals) {
  // agy counts thought tokens apart from output tokens.
  const text = totals?.outputTokens ?? 0
  const reasoning = totals?.thoughtTokens ?? 0
  return {
    // Context occupancy, not the sum of every model call in the turn.
    inputTokens: { total: used, noCache: used, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: text + reasoning, text, reasoning },
    raw: totals,
  }
}

// AI SDK stream parts for one step.
function output(write) {
  let open
  let count = 0
  let started = false
  const native = new Set()
  const emit = (part) => {
    started = true
    write(part)
  }
  const close = () => {
    if (!open) return
    emit({ type: `${open.type}-end`, id: open.id })
    open = undefined
  }
  const delta = (type, text) => {
    if (open?.type !== type) {
      close()
      open = { type, id: `${type}-${++count}` }
      emit({ type: `${type}-start`, id: open.id })
    }
    emit({ type: `${type}-delta`, id: open.id, delta: text })
  }
  return {
    get started() {
      return started
    },
    text: (text) => delta("text", text),
    reasoning: (text) => delta("reasoning", text),
    call(event) {
      close()
      emit({ type: "tool-call", toolCallId: event.id, toolName: event.name, input: JSON.stringify(event.input) })
    },
    // agy ran one of its own tools despite the rule; show it as a tool the provider executed.
    native(update) {
      const name = update.name ?? update.kind ?? "agy_tool"
      if (!native.has(update.toolCallId)) {
        native.add(update.toolCallId)
        close()
        emit({
          type: "tool-call",
          toolCallId: update.toolCallId,
          toolName: name,
          input: JSON.stringify(update.rawInput ?? update.args ?? {}),
          providerExecuted: true,
        })
      }
      if (update.status !== "completed" && update.status !== "failed") return
      const text = (update.content ?? []).map((item) => item.content?.text).filter(Boolean).join("\n")
      emit({
        type: "tool-result",
        toolCallId: update.toolCallId,
        toolName: name,
        result: update.rawOutput ?? text ?? update.status,
        isError: update.status === "failed",
        providerExecuted: true,
      })
    },
    finish(finishReason, usage) {
      close()
      emit({ type: "finish", finishReason, usage })
    },
  }
}
