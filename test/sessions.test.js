import assert from "node:assert/strict"
import test from "node:test"
import { serverName, toolName, toolPrefix } from "../src/sessions.js"

test("serverName and toolPrefix are deterministic and unique per session", () => {
  const a = serverName("ses_alpha")
  const b = serverName("ses_beta")
  assert.equal(a, serverName("ses_alpha"))
  assert.notEqual(a, b)
  assert.match(a, /^opencode_[0-9a-f]{8}$/)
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
