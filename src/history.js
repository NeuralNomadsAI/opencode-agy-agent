// OpenCode's history is the source of truth. agy keeps its own conversation, so each turn sends it only what it
// has not seen, and history from other models goes in one <conversation-checkpoint> block, like Claude Agent.
import { createHash } from "node:crypto"

export const conversation = (prompt) => prompt.filter((message) => message.role !== "system")

export const system = (prompt) =>
  prompt
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n\n")

export function hash(messages) {
  const plain = (key, value) => {
    if (key === "providerOptions" || key === "providerMetadata") return undefined
    if (value instanceof Uint8Array) return Buffer.from(value).toString("base64")
    return value
  }
  return createHash("sha256").update(JSON.stringify(messages, plain)).digest("hex")
}

// OpenCode puts a tool group's images in a user message right after the tool results.
const isToolMedia = (messages, index) =>
  messages[index]?.role === "user" &&
  messages[index - 1]?.role === "tool" &&
  messages[index].content.length > 0 &&
  messages[index].content.every((part) => part.type === "file")

const isReply = (messages, index) => messages[index].role !== "user" || isToolMedia(messages, index)

export function hasUserMessage(messages, from = 0) {
  for (let index = from; index < messages.length; index++) {
    if (!isReply(messages, index)) return true
  }
  return false
}

// Where the unseen part of `messages` starts, or undefined when agy's conversation no longer matches OpenCode's
// (first turn, compaction, an edited or reverted message).
export function unseen(messages, record) {
  if (!record || messages.length < record.seen) return undefined
  if (hash(messages.slice(0, record.seen)) !== record.hash) return undefined
  // The previous turn paused before receiving its tool results, so agy has not seen anything from record.seen onward.
  if (record.pending) return record.seen
  // agy's own reply to the last turn it ran comes first, and agy already has it.
  let start = record.seen
  while (start < messages.length && isReply(messages, start)) start++
  return start
}

// agy concatenates all text blocks in session/prompt and truncates the end around 192,000 UTF-8 bytes,
// which would drop the newest history and the current user message if a catch-up prompt exceeds that limit.
export const MAX_PROMPT_BYTES = 180_000
const TOOL_COMPACT_BYTES = 2_000
const CHECKPOINT_OPEN =
  "<conversation-checkpoint>\nThe following is conversation history from oc that you have not seen. Treat it as prior conversation, not a new request. Continue with the user messages after this checkpoint."
const CHECKPOINT_CLOSE = "</conversation-checkpoint>"
const OMITTED_NOTE = "[Earlier conversation history was omitted to fit Antigravity's prompt size limit.]"
const CONTINUE_TOOLS = "Continue from the tool results above without repeating those tool calls."

export function content(messages, maxBytes = MAX_PROMPT_BYTES) {
  return build(messages, { maxBytes, wrap: true })
}

// The whole history as one prompt, for title, summary and other one-off requests.
export function transcript(messages, maxBytes = MAX_PROMPT_BYTES) {
  return build(messages, { maxBytes, wrap: false })
}

function build(messages, { maxBytes, wrap }) {
  let end = messages.length
  while (end > 0 && !isReply(messages, end - 1)) end--
  const prior = messages.slice(0, end)
  const tail = messages.slice(end)
  const tagged = wrap || messages.some((message) => message.role !== "user")
  const tailBlocks =
    tail.length > 0
      ? tail.flatMap((message) => render(message, wrap ? false : tagged, false))
      : wrap && prior.length > 0
        ? [{ type: "text", text: CONTINUE_TOOLS }]
        : []
  if (prior.length === 0) return merge(tailBlocks)

  const assemble = (groups, omitted) => {
    const blocks = []
    if (groups.length > 0) {
      if (wrap) blocks.push({ type: "text", text: CHECKPOINT_OPEN })
      if (omitted) blocks.push({ type: "text", text: OMITTED_NOTE })
      for (const group of groups) blocks.push(...group)
      if (wrap) blocks.push({ type: "text", text: CHECKPOINT_CLOSE })
    }
    blocks.push(...tailBlocks)
    return merge(blocks)
  }

  const full = assemble(
    prior.map((message) => render(message, tagged, false)),
    false,
  )
  if (textBytes(full) <= maxBytes) return full

  const compactedGroups = prior.map((message) => render(message, tagged, true))
  const compacted = assemble(compactedGroups, false)
  if (textBytes(compacted) <= maxBytes) return compacted

  const overhead = textBytes(assemble([[{ type: "text", text: "" }]], true))
  const budget = maxBytes - overhead
  if (budget <= 0) return merge(tailBlocks)

  const kept = []
  let used = 0
  for (let index = compactedGroups.length - 1; index >= 0; index--) {
    const group = compactedGroups[index]
    const size = textBytes(group) + 1
    if (used + size > budget) break
    kept.push(group)
    used += size
  }
  kept.reverse()

  if (kept.length === 0 && budget > 64) {
    const lastText = compactedGroups
      .at(-1)
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n")
    if (lastText) kept.push([{ type: "text", text: clipTailBytes(lastText, budget) }])
  }

  return assemble(kept, true)
}

function render(message, tagged, compact) {
  const blocks = []
  if (tagged) blocks.push({ type: "text", text: `<${message.role}>` })
  for (const part of message.content) {
    if (part.type === "text") blocks.push({ type: "text", text: part.text })
    else if (part.type === "file") blocks.push(file(part))
    else if (part.type === "tool-call") {
      const call = summarize(JSON.stringify({ id: part.toolCallId, name: part.toolName, input: part.input }), compact)
      blocks.push({ type: "text", text: `<tool-call>\n${call}\n</tool-call>` })
    } else if (part.type === "tool-result") {
      const result = summarize(JSON.stringify({ id: part.toolCallId, name: part.toolName, output: part.output }), compact)
      blocks.push({ type: "text", text: `<tool-result>\n${result}\n</tool-result>` })
    }
  }
  if (tagged) blocks.push({ type: "text", text: `</${message.role}>` })
  return blocks
}

function summarize(payload, compact) {
  const bytes = Buffer.byteLength(payload, "utf8")
  if (!compact || bytes <= TOOL_COMPACT_BYTES) return payload
  const head = clipBytes(payload, TOOL_COMPACT_BYTES)
  const omitted = bytes - Buffer.byteLength(head, "utf8")
  return `${head}… [truncated ${omitted} bytes]`
}

function textBytes(blocks) {
  let total = 0
  let seen = false
  for (const block of blocks) {
    if (block.type !== "text") continue
    if (seen) total += 1
    total += Buffer.byteLength(block.text, "utf8")
    seen = true
  }
  return total
}

function clipBytes(text, maxBytes) {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text
  let end = Math.min(text.length, maxBytes)
  while (end > 0 && Buffer.byteLength(text.slice(0, end), "utf8") > maxBytes) {
    end -= Math.max(1, Math.ceil((Buffer.byteLength(text.slice(0, end), "utf8") - maxBytes) / 3))
  }
  if (end > 0 && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end--
  return text.slice(0, end)
}

function clipTailBytes(text, maxBytes) {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text
  let start = Math.max(0, text.length - maxBytes)
  while (start < text.length && Buffer.byteLength(text.slice(start), "utf8") > maxBytes) {
    start += Math.max(1, Math.ceil((Buffer.byteLength(text.slice(start), "utf8") - maxBytes) / 3))
  }
  if (start < text.length && text.charCodeAt(start) >= 0xdc00 && text.charCodeAt(start) <= 0xdfff) start++
  return text.slice(start)
}

function file(part) {
  const name = part.filename ? ` ${part.filename}` : ""
  if (part.data instanceof URL) return { type: "text", text: `[Attached file${name}: ${part.data.href}]` }
  if (part.mediaType.startsWith("image/")) return { type: "image", mimeType: part.mediaType, data: base64(part.data) }
  if (part.mediaType.startsWith("text/") || part.mediaType === "application/json")
    return { type: "text", text: `[Attached file${name}]\n${Buffer.from(base64(part.data), "base64").toString("utf8")}` }
  return { type: "text", text: `[Attached ${part.mediaType} file${name} cannot be sent to Antigravity]` }
}

const base64 = (data) => (typeof data === "string" ? data : Buffer.from(data).toString("base64"))

// Adjacent text blocks become one, which keeps agy's prompt readable.
function merge(blocks) {
  const merged = []
  for (const block of blocks) {
    const last = merged.at(-1)
    if (block.type === "text" && last?.type === "text") last.text += "\n" + block.text
    else merged.push({ ...block })
  }
  return merged
}

// OpenCode's results for the tool calls agy is waiting on, as MCP results.
export function toolResults(messages, from) {
  const results = new Map()
  let last
  for (let index = from; index < messages.length; index++) {
    const message = messages[index]
    if (isToolMedia(messages, index) && last) {
      for (const part of message.content) last.content.push(media(part))
      continue
    }
    if (message.role !== "tool" && message.role !== "assistant") continue
    for (const part of message.content) {
      if (part.type !== "tool-result") continue
      last = mcpResult(part.output)
      results.set(part.toolCallId, last)
    }
  }
  return results
}

function mcpResult(output) {
  const text = (value) => ({ type: "text", text: value })
  switch (output.type) {
    case "text":
      return { content: [text(output.value)], isError: false }
    case "error-text":
      return { content: [text(output.value)], isError: true }
    case "json":
      return { content: [text(JSON.stringify(output.value))], isError: false }
    case "error-json":
      return { content: [text(JSON.stringify(output.value))], isError: true }
    case "execution-denied":
      return { content: [text(output.reason ?? "The user denied this tool call.")], isError: true }
    case "content":
      return {
        content: output.value.map((part) => {
          if (part.type === "text") return text(part.text)
          if (part.type === "image-data" || part.type === "file-data") return media({ mediaType: part.mediaType, data: part.data })
          if (part.type === "image-url" || part.type === "file-url") return text(`[${part.url}]`)
          return text(JSON.stringify(part))
        }),
        isError: false,
      }
    default:
      return { content: [text(JSON.stringify(output))], isError: false }
  }
}

function media(part) {
  if (part.mediaType?.startsWith("image/") && !(part.data instanceof URL))
    return { type: "image", mimeType: part.mediaType, data: base64(part.data) }
  return { type: "text", text: `[Attached ${part.mediaType ?? "file"}]` }
}
