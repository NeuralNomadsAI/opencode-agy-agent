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
  messages[index].content.every((part) => part.type === "file")

const isReply = (messages, index) => messages[index].role !== "user" || isToolMedia(messages, index)

// Where the unseen part of `messages` starts, or undefined when agy's conversation no longer matches OpenCode's
// (first turn, compaction, an edited or reverted message).
export function unseen(messages, record) {
  if (!record || messages.length < record.seen) return undefined
  if (hash(messages.slice(0, record.seen)) !== record.hash) return undefined
  // agy's own reply to the last turn it ran comes first, and agy already has it.
  let start = record.seen
  while (start < messages.length && isReply(messages, start)) start++
  return start
}

export function content(messages) {
  let end = messages.length
  while (end > 0 && !isReply(messages, end - 1)) end--
  const blocks = []
  if (end > 0) {
    blocks.push({
      type: "text",
      text: "<conversation-checkpoint>\nThe following is conversation history from OpenCode that you have not seen. Treat it as prior conversation, not a new request. Continue with the user messages after this checkpoint.",
    })
    for (const message of messages.slice(0, end)) blocks.push(...render(message, true))
    blocks.push({ type: "text", text: "</conversation-checkpoint>" })
  }
  for (const message of messages.slice(end)) blocks.push(...render(message, false))
  return merge(blocks)
}

// The whole history as one prompt, for title, summary and other one-off requests.
export function transcript(messages) {
  const tagged = messages.some((message) => message.role !== "user")
  return merge(messages.flatMap((message) => render(message, tagged)))
}

function render(message, tagged) {
  const blocks = []
  if (tagged) blocks.push({ type: "text", text: `<${message.role}>` })
  for (const part of message.content) {
    if (part.type === "text") blocks.push({ type: "text", text: part.text })
    else if (part.type === "file") blocks.push(file(part))
    else if (part.type === "tool-call") {
      const call = JSON.stringify({ id: part.toolCallId, name: part.toolName, input: part.input })
      blocks.push({ type: "text", text: `<tool-call>\n${call}\n</tool-call>` })
    } else if (part.type === "tool-result") {
      const result = JSON.stringify({ id: part.toolCallId, name: part.toolName, output: part.output })
      blocks.push({ type: "text", text: `<tool-result>\n${result}\n</tool-result>` })
    }
  }
  if (tagged) blocks.push({ type: "text", text: `</${message.role}>` })
  return blocks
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
