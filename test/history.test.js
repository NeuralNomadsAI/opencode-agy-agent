import assert from "node:assert/strict"
import test from "node:test"
import * as History from "../src/history.js"

const user = (text) => ({ role: "user", content: [{ type: "text", text }] })
const assistant = (text) => ({ role: "assistant", content: [{ type: "text", text }] })
const toolResult = (id, name, value) => ({
  role: "tool",
  content: [{ type: "tool-result", toolCallId: id, toolName: name, output: { type: "text", value } }],
})
const totalBytes = (blocks) =>
  blocks
    .filter((b) => b.type === "text")
    .reduce((sum, b, index) => sum + Buffer.byteLength(b.text, "utf8") + (index > 0 ? 1 : 0), 0)

test("keeps small checkpoint verbatim", () => {
  const blocks = History.content([user("first"), assistant("reply"), user("latest")])
  assert.equal(blocks.length, 1)
  assert.match(blocks[0].text, /<conversation-checkpoint>/)
  assert.match(blocks[0].text, /<user>\nfirst\n<\/user>/)
  assert.match(blocks[0].text, /<assistant>\nreply\n<\/assistant>/)
  assert.match(blocks[0].text, /<\/conversation-checkpoint>\nlatest$/)
})

test("compacts oversized tool results before dropping any message", () => {
  const messages = [
    user("start goal"),
    toolResult("t1", "read", "x".repeat(250_000)),
    assistant("done reading"),
    user("CURRENT_USER_PROMPT"),
  ]
  const blocks = History.content(messages)
  const text = blocks.map((b) => b.text).join("\n")
  assert.ok(totalBytes(blocks) <= History.MAX_PROMPT_BYTES)
  assert.match(text, /start goal/)
  assert.match(text, /done reading/)
  assert.match(text, /\[truncated \d+ bytes\]/)
  assert.doesNotMatch(text, /Earlier conversation history was omitted/)
  assert.ok(text.endsWith("CURRENT_USER_PROMPT"))
})

test("drops oldest messages first when compacted history still exceeds budget", () => {
  const messages = []
  for (let i = 0; i < 60; i++) {
    messages.push(user(`turn-${i}: ` + "é".repeat(2500)))
    messages.push(assistant(`reply-${i}: ` + "a".repeat(2500)))
  }
  messages.push(user("FINAL_QUESTION"))
  const blocks = History.content(messages)
  const text = blocks.map((b) => b.text).join("\n")
  assert.ok(totalBytes(blocks) <= History.MAX_PROMPT_BYTES)
  assert.match(text, /Earlier conversation history was omitted/)
  assert.doesNotMatch(text, /turn-0:/)
  assert.match(text, /reply-59:/)
  assert.ok(text.endsWith("FINAL_QUESTION"))
})

test("keeps the tail of an oversized single prior message and preserves user prompt", () => {
  const messages = [assistant("a".repeat(250_000) + "RECENT_DETAIL"), user("ASK_NOW")]
  const blocks = History.content(messages)
  const text = blocks.map((b) => b.text).join("\n")
  assert.ok(totalBytes(blocks) <= History.MAX_PROMPT_BYTES)
  assert.match(text, /RECENT_DETAIL/)
  assert.ok(text.endsWith("ASK_NOW"))
})

test("transcript also respects MAX_PROMPT_BYTES and preserves trailing instruction", () => {
  const messages = [
    user("early"),
    toolResult("t1", "shell", "z".repeat(250_000)),
    assistant("middle"),
    user("SUMMARIZE_THIS"),
  ]
  const blocks = History.transcript(messages)
  const text = blocks.map((b) => b.text).join("\n")
  assert.ok(totalBytes(blocks) <= History.MAX_PROMPT_BYTES)
  assert.match(text, /early/)
  assert.match(text, /middle/)
  assert.ok(text.includes("SUMMARIZE_THIS"))
})

test("unseen keeps pending tool results and content appends a continuation cue when no user turn follows", () => {
  const initial = [user("ask me")]
  const call = { role: "assistant", content: [{ type: "tool-call", toolCallId: "t1", toolName: "question", input: { q: "A or B?" } }] }
  const after = [...initial, call, toolResult("t1", "question", "B")]

  const normal = { agyID: "a1", seen: initial.length, hash: History.hash(initial), pending: false }
  assert.equal(History.unseen(after, normal), after.length)

  const paused = { ...normal, pending: true }
  assert.equal(History.unseen(after, paused), initial.length)
  assert.equal(History.unseen([...after, user("also note")], paused), initial.length)

  const blocks = History.content(after.slice(initial.length))
  const text = blocks.map((b) => b.text).join("\n")
  assert.match(text, /"name":"question"/)
  assert.match(text, /"value":"B"/)
  assert.match(text, /Continue from the tool results above/)
})
