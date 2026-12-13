// Subscription quota reader for Antigravity (`agy -p "/usage" --output-format json`),
// exposed over the generic OpenCode `provider-usage.<providerID>` RPC contract.
import { spawn } from "node:child_process"
import { executable, signedInSince } from "./acp.js"
import { PROVIDER_ID } from "./model.js"

const PROVIDER_NAME = "Antigravity Agent"
const CACHE_TTL_MS = 60_000
const FAILURE_CACHE_TTL_MS = 5_000
const FETCH_TIMEOUT_MS = 12_000
const MAX_OUTPUT_BYTES = 1024 * 1024

const WINDOW_SECONDS = {
  "5h": 5 * 3600,
  daily: 86_400,
  weekly: 7 * 86_400,
  "7d": 7 * 86_400,
  monthly: 30 * 86_400,
}

const NOT_LOGGED_IN = /not logged in|sign in|log in|unauthenticated|authenticate/i
const EFFORT_SUFFIX = /-(?:low|medium|high|xhigh|max)$/i

export const USAGE_RPC = {
  id: `provider-usage.${PROVIDER_ID}`,
  methods: {
    read: {
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          modelId: { type: "string", maxLength: 256 },
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["providerName", "configured", "ok", "windows", "fetchedAt"],
        properties: {
          providerName: { type: "string", maxLength: 128 },
          configured: { type: "boolean" },
          ok: { type: "boolean" },
          fetchedAt: { type: "number" },
          windows: {
            type: "object",
            additionalProperties: {
              type: "object",
              additionalProperties: false,
              required: ["usedPercent", "remainingPercent", "windowSeconds", "resetAt"],
              properties: {
                usedPercent: { anyOf: [{ type: "number" }, { type: "null" }] },
                remainingPercent: { anyOf: [{ type: "number" }, { type: "null" }] },
                windowSeconds: { anyOf: [{ type: "number" }, { type: "null" }] },
                resetAt: { anyOf: [{ type: "number" }, { type: "null" }] },
                valueLabel: { type: "string", maxLength: 128 },
              },
            },
          },
        },
      },
    },
  },
  events: {},
}

export class Usage {
  #fetch
  #now
  #cached
  #pending
  #started

  constructor({ fetch = fetchAgyUsage, now = Date.now } = {}) {
    this.#fetch = fetch
    this.#now = now
  }

  clear() {
    this.#cached = undefined
    this.#pending = undefined
  }

  async read({ modelId, catalog = [], signal } = {}) {
    throwIfAborted(signal)
    const snapshot = await this.#snapshot(signal)
    throwIfAborted(signal)
    if (!snapshot.ok) {
      return {
        providerName: PROVIDER_NAME,
        configured: snapshot.configured,
        ok: false,
        windows: {},
        fetchedAt: snapshot.fetchedAt,
      }
    }
    const windows = selectWindows(snapshot.groups, modelId, catalog)
    return {
      providerName: PROVIDER_NAME,
      configured: true,
      ok: Object.keys(windows).length > 0,
      windows,
      fetchedAt: snapshot.fetchedAt,
    }
  }

  async #snapshot(signal) {
    if (this.#started && signedInSince(this.#started)) this.clear()
    if (this.#cached && this.#cached.expiresAt > this.#now()) return this.#cached.snapshot
    if (!this.#pending) {
      this.#started = Date.now()
      const pending = new Promise((resolve) => resolve(this.#fetch()))
        .then(
          (result) => ({
            configured: Boolean(result?.configured),
            ok: Boolean(result?.ok),
            groups: Array.isArray(result?.groups) ? result.groups : [],
            fetchedAt: this.#now(),
          }),
          () => ({ configured: true, ok: false, groups: [], fetchedAt: this.#now() }),
        )
        .then((snapshot) => {
          if (this.#pending !== pending || signedInSince(this.#started)) return this.#snapshot()
          this.#cached = {
            snapshot,
            expiresAt: this.#now() + (snapshot.ok ? CACHE_TTL_MS : FAILURE_CACHE_TTL_MS),
          }
          return snapshot
        })
        .finally(() => {
          if (this.#pending === pending) this.#pending = undefined
        })
      this.#pending = pending
    }
    return waitFor(this.#pending, signal)
  }
}

export function fetchAgyUsage() {
  return new Promise((resolve) => {
    let stdout = ""
    let stderr = ""
    let overflow = false
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const child = spawn(executable(), ["-p", "/usage", "--output-format", "json"], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
    const timer = setTimeout(() => {
      child.kill()
      finish({ configured: true, ok: false, groups: [] })
    }, FETCH_TIMEOUT_MS)
    timer.unref?.()
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk) => {
      if (stdout.length + chunk.length > MAX_OUTPUT_BYTES) {
        overflow = true
        child.kill()
        return
      }
      stdout += chunk
    })
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 16_384) stderr += chunk.slice(0, 16_384 - stderr.length)
    })
    child.once("error", () => finish({ configured: false, ok: false, groups: [] }))
    child.once("close", (code) => {
      if (overflow) return finish({ configured: true, ok: false, groups: [] })
      finish(parseUsageOutput(stdout, stderr, code))
    })
  })
}

export function parseUsageOutput(stdout, stderr = "", exitCode = 0) {
  let payload
  try {
    payload = JSON.parse(stdout.trim())
  } catch {
    const text = `${stderr}\n${stdout}`
    return { configured: !NOT_LOGGED_IN.test(text), ok: false, groups: [] }
  }
  const groups = payload?.command?.data?.groups
  if (exitCode === 0 && payload?.status === "SUCCESS" && Array.isArray(groups) && groups.length > 0) {
    return { configured: true, ok: true, groups }
  }
  const text = `${payload?.response ?? ""}\n${payload?.error ?? ""}\n${stderr}`
  return { configured: !NOT_LOGGED_IN.test(text), ok: false, groups: [] }
}

export function selectWindows(groups, modelId, catalog = []) {
  if (!Array.isArray(groups) || groups.length === 0) return {}
  const matched = modelId ? matchGroup(groups, modelId, catalog) : undefined
  if (matched) return groupWindows(matched)
  if (groups.length === 1) return groupWindows(groups[0])
  const windows = {}
  for (const group of groups) {
    const scope = typeof group?.name === "string" ? group.name.trim().slice(0, 40) : ""
    for (const [key, value] of Object.entries(groupWindows(group))) {
      windows[scope ? `${key}:${scope}` : key] = value
    }
  }
  return windows
}

function matchGroup(groups, modelId, catalog) {
  const raw = String(modelId).trim()
  if (!raw) return undefined
  const base = raw.replace(EFFORT_SUFFIX, "")
  const entry = catalog.find((item) => item?.id === raw || item?.id === base)
  const needles = [entry?.name, raw, base].map(normalize).filter(Boolean)
  for (const group of groups) {
    const desc = normalize(group?.description)
    if (!desc) continue
    if (needles.some((needle) => desc.includes(needle))) return group
  }
  const id = normalize(base)
  const family = /\b(?:claude|gpt|oss)\b/.test(id) ? "third-party" : /\b(?:gemini|orchestrator)\b/.test(id) ? "gemini" : undefined
  if (!family) return undefined
  return groups.find((group) => {
    const label = `${normalize(group?.name)} ${(group?.buckets ?? []).map((b) => normalize(b?.id)).join(" ")}`
    return family === "gemini" ? label.includes("gemini") : /\b(?:claude|gpt|3p)\b/.test(label)
  })
}

function groupWindows(group) {
  const buckets = Array.isArray(group?.buckets) ? group.buckets : []
  const items = []
  for (const bucket of buckets) {
    const key = typeof bucket?.window === "string" && bucket.window.trim() ? bucket.window.trim() : undefined
    const fraction = typeof bucket?.remaining_fraction === "number" && Number.isFinite(bucket.remaining_fraction)
      ? Math.min(1, Math.max(0, bucket.remaining_fraction))
      : null
    if (!key || fraction === null) continue
    const remainingPercent = roundPercent(fraction * 100)
    const usedPercent = roundPercent((1 - fraction) * 100)
    const windowSeconds = WINDOW_SECONDS[key.toLowerCase()] ?? null
    const parsedReset = typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : NaN
    const resetAt = Number.isFinite(parsedReset) && parsedReset > 0 ? parsedReset : null
    items.push({
      key,
      order: windowSeconds ?? Number.MAX_SAFE_INTEGER,
      window: { usedPercent, remainingPercent, windowSeconds, resetAt },
    })
  }
  items.sort((a, b) => a.order - b.order)
  return Object.fromEntries(items.map((item) => [item.key, item.window]))
}

const roundPercent = (value) => Math.round(Math.min(100, Math.max(0, value)) * 100) / 100

const normalize = (value) =>
  typeof value === "string"
    ? value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()
    : ""

function throwIfAborted(signal) {
  if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError")
}

function waitFor(promise, signal) {
  if (!signal) return promise
  throwIfAborted(signal)
  let onAbort
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"))
    signal.addEventListener("abort", onAbort, { once: true })
  })
  return Promise.race([promise, aborted]).finally(() => signal.removeEventListener("abort", onAbort))
}
