import assert from "node:assert/strict"
import test from "node:test"
import { USAGE_RPC, Usage, parseUsageOutput, selectWindows } from "../src/usage.js"

const CATALOG = [
  { id: "gemini-4-neon", name: "Gemini 4 Neon" },
  { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
  { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
  { id: "gpt-oss-120b-medium", name: "GPT-OSS 120B" },
]

const SAMPLE_GROUPS = [
  {
    name: "Gemini Models",
    description: "Models within this group: Gemini 4 Neon, Orchestrator (Neon), Gemini 3.8 Flash",
    buckets: [
      { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.9764, reset_time: "2026-11-30T21:43:35Z" },
      { id: "gemini-5h", window: "5h", remaining_fraction: 0.9058, reset_time: "2026-11-24T02:43:35Z" },
    ],
  },
  {
    name: "Claude and GPT models",
    description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5, GPT-OSS 120B",
    buckets: [
      { id: "3p-weekly", window: "weekly", remaining_fraction: 0.9901, reset_time: "2026-11-30T19:15:01Z" },
      { id: "3p-5h", window: "5h", remaining_fraction: 0.9802, reset_time: "2026-11-24T00:15:01Z" },
    ],
  },
]

test("parseUsageOutput parses valid agy /usage JSON and classifies errors", () => {
  const ok = parseUsageOutput(JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: SAMPLE_GROUPS } } }), "", 0)
  assert.equal(ok.configured, true)
  assert.equal(ok.ok, true)
  assert.equal(ok.groups.length, 2)

  const unauth = parseUsageOutput("", "You are not logged into Antigravity.", 1)
  assert.equal(unauth.configured, false)
  assert.equal(unauth.ok, false)

  const err = parseUsageOutput("not json", "temporary failure", 1)
  assert.equal(err.configured, true)
  assert.equal(err.ok, false)
})

test("selectWindows selects the active model's group and orders 5h before weekly", () => {
  const gemini = selectWindows(SAMPLE_GROUPS, "gemini-4-neon", CATALOG)
  assert.deepEqual(Object.keys(gemini), ["5h", "weekly"])
  assert.equal(gemini["5h"].remainingPercent, 90.58)
  assert.equal(gemini["5h"].usedPercent, 9.42)
  assert.equal(gemini["5h"].windowSeconds, 18_000)
  assert.equal(gemini["5h"].resetAt, Date.parse("2026-11-24T02:43:35Z"))
  assert.equal(gemini.weekly.windowSeconds, 604_800)

  const orchestrator = selectWindows(SAMPLE_GROUPS, "gemini-pro-orchestrator-neon", CATALOG)
  assert.equal(orchestrator["5h"].remainingPercent, 90.58)

  const claude = selectWindows(SAMPLE_GROUPS, "claude-opus-5-5-high", CATALOG)
  assert.deepEqual(Object.keys(claude), ["5h", "weekly"])
  assert.equal(claude["5h"].remainingPercent, 98.02)

  const gpt = selectWindows(SAMPLE_GROUPS, "gpt-oss-120b-medium", CATALOG)
  assert.equal(gpt["5h"].remainingPercent, 98.02)
})

test("selectWindows returns scoped windows when modelId is omitted or unknown", () => {
  const all = selectWindows(SAMPLE_GROUPS, undefined, CATALOG)
  assert.deepEqual(Object.keys(all), [
    "5h:Gemini Models",
    "weekly:Gemini Models",
    "5h:Claude and GPT models",
    "weekly:Claude and GPT models",
  ])

  const single = selectWindows([SAMPLE_GROUPS[0]], undefined, CATALOG)
  assert.deepEqual(Object.keys(single), ["5h", "weekly"])
})

test("Usage caches snapshots across models, deduplicates in-flight reads and respects caller aborts", async () => {
  let time = 1_000_000
  let calls = 0
  let release
  const usage = new Usage({
    now: () => time,
    fetch: () => {
      calls++
      return new Promise((resolve) => {
        release = () => resolve({ configured: true, ok: true, groups: SAMPLE_GROUPS })
      })
    },
  })

  const aborted = new AbortController()
  const p1 = usage.read({ modelId: "gemini-4-neon", catalog: CATALOG, signal: aborted.signal })
  const p2 = usage.read({ modelId: "claude-opus-5-5", catalog: CATALOG })
  aborted.abort()
  await assert.rejects(p1, { name: "AbortError" })
  release()
  const r2 = await p2
  assert.equal(calls, 1)
  assert.equal(r2.ok, true)
  assert.equal(r2.windows["5h"].remainingPercent, 98.02)

  // Cached for 60s even when switching to another model group.
  time += 30_000
  const r3 = await usage.read({ modelId: "gemini-4-neon", catalog: CATALOG })
  assert.equal(calls, 1)
  assert.equal(r3.windows["5h"].remainingPercent, 90.58)

  // Expires after 60s.
  time += 31_000
  const p4 = usage.read({ modelId: "gemini-4-neon", catalog: CATALOG })
  release()
  await p4
  assert.equal(calls, 2)
})

test("a late usage read cannot restore the previous account after a switch", async () => {
  let release
  let calls = 0
  const usage = new Usage({ fetch: () => ++calls === 1
    ? new Promise((resolve) => (release = resolve))
    : { configured: true, ok: true, groups: SAMPLE_GROUPS } })
  const previous = usage.read()
  usage.clear()
  const current = await usage.read()
  release({ configured: false, ok: false })
  assert.equal(current.ok, true)
  assert.deepEqual(await previous, current)
  assert.deepEqual(await usage.read(), current)
  assert.equal(calls, 2)
})

test("USAGE_RPC definition follows the generic contract without JSON Schema pattern keywords", () => {
  assert.equal(USAGE_RPC.id, "provider-usage.agy-agent")
  assert.ok(USAGE_RPC.methods.read)
  assert.equal(JSON.stringify(USAGE_RPC).includes('"pattern"'), false)
})
