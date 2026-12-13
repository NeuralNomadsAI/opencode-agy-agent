// One `agy acp` process for every OpenCode session, spoken to over ACP (JSON-RPC lines on stdio).
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pkg from "../package.json" with { type: "json" }

// A separate app-data folder keeps agy's own CLI settings and history out of OpenCode's sessions. The Google
// sign-in is not in it: every agy process reads the same OS keyring entry, the one `agy` and Antigravity write.
export const APP_DATA_DIR = "opencode-agent"
const LOG_DIR = path.join(os.homedir(), ".gemini", APP_DATA_DIR, "log")

// OpenCode runs connection commands without a terminal and stores their stdout as a key.
export const LOGIN_MARKER = "agy-signed-in"
const LOGIN_SCRIPT = fileURLToPath(new URL("./login.js", import.meta.url))
export function loginCommand(runtime = process.execPath, platform = process.platform, bun = Boolean(process.versions.bun)) {
  if (!bun) return [runtime, LOGIN_SCRIPT]
  // With the bundled OpenCode binary, opt in to Bun's script runner.
  if (platform !== "win32") return ["/usr/bin/env", "BUN_BE_BUN=1", runtime, LOGIN_SCRIPT]
  const quote = (arg) => `'${arg.replaceAll("'", "''")}'`
  const script = `$env:BUN_BE_BUN = '1'
& ${quote(runtime)} ${quote(LOGIN_SCRIPT)}
exit $LASTEXITCODE`
  return ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]
}

// Browser sign-in records success explicitly. For terminal sign-in, read only recent agy login logs.
export function signedInSince(time, dir = LOG_DIR) {
  try {
    return fs.readdirSync(dir).some((name) => {
      if (name !== LOGIN_MARKER && !/^acp-login-.*\.log$/.test(name)) return false
      const file = path.join(dir, name)
      return fs.statSync(file).mtimeMs > time &&
        (name === LOGIN_MARKER || fs.readFileSync(file, "utf8").includes("authenticated successfully as "))
    })
  } catch {
    return false
  }
}

export async function signIn(agy = new Agy(), dir = LOG_DIR, signal = AbortSignal.timeout(5 * 60_000)) {
  const abort = () => agy.stop("Antigravity sign-in timed out. Try connecting again.")
  signal.throwIfAborted()
  signal.addEventListener("abort", abort, { once: true })
  try {
    const hello = await agy.start()
    if (!hello.authMethods?.some(({ id }) => id === "oauth-personal")) {
      throw new Error("This Antigravity CLI does not offer Google browser sign-in over ACP.")
    }
    await agy.request("authenticate", { methodId: "oauth-personal" })
    signal.throwIfAborted()
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, LOGIN_MARKER), "")
    return LOGIN_MARKER
  } finally {
    signal.removeEventListener("abort", abort)
    agy.stop()
  }
}

// The account an agy process signed in with, from its own log `acp-server-<time>-<pid>.log`.
export function signedInAccount(pid, dir = LOG_DIR) {
  try {
    const file = fs.readdirSync(dir).filter((name) => name.startsWith("acp-server-") && name.endsWith(`-${pid}.log`)).sort().at(-1)
    const text = file ? fs.readFileSync(path.join(dir, file), "utf8") : ""
    return [...text.matchAll(/authenticated successfully as (\S+)/g)].at(-1)?.[1]
  } catch {
    return undefined
  }
}

export function executable() {
  if (process.env.AGY_PATH) return process.env.AGY_PATH
  const installed =
    process.platform === "win32"
      ? path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"), "agy", "bin", "agy.exe")
      : path.join(os.homedir(), ".local", "bin", "agy")
  return fs.existsSync(installed) ? installed : "agy"
}

export class AcpError extends Error {
  constructor(error) {
    super(error?.message ?? String(error))
    this.code = error?.code
    this.data = error?.data
  }
}

export class Agy {
  #child
  #ready
  #started = 0
  #buffer = ""
  #next = 0
  #pending = new Map()
  // ACP session ID -> { update(update), permission(params) => optionKind, exit() }
  listeners = new Map()

  start() {
    if (this.#ready) return this.#ready
    const child = spawn(executable(), ["acp", "--app-data-dir", APP_DATA_DIR], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    })
    this.#child = child
    this.#started = Date.now()
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk) => this.#read(chunk))
    child.stderr.resume()
    const exited = new Promise((resolve) => child.once("exit", resolve))
    child.once("error", (error) => this.#exit(child, error))
    child.once("exit", (code) => this.#exit(child, new Error(`agy exited with code ${code}`)))
    this.#ready = Promise.race([
      this.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "oc-agy-agent", version: pkg.version },
      }),
      exited.then(() => {
        throw new Error("Install the Antigravity CLI (agy), then connect Antigravity Agent to sign in")
      }),
    ])
    this.#ready.catch(() => this.stop())
    return this.#ready
  }

  get running() {
    return this.#child !== undefined
  }

  get age() {
    return this.#child ? Date.now() - this.#started : 0
  }

  get account() {
    return this.#child && signedInAccount(this.#child.pid)
  }

  // A sign-in since this process started, which it would otherwise overwrite with its old account.
  get outdated() {
    return Boolean(this.#child) && signedInSince(this.#started)
  }

  request(method, params) {
    const child = this.#child
    if (!child) return Promise.reject(new Error("agy is not running"))
    const id = ++this.#next
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject })
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
    })
  }

  notify(method, params) {
    this.#child?.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n")
  }

  stop(reason = "agy was stopped") {
    const child = this.#child
    if (child) this.#exit(child, new Error(reason))
    child?.kill()
  }

  #exit(child, error) {
    if (this.#child !== child) return
    this.#child = undefined
    this.#ready = undefined
    this.#buffer = ""
    for (const pending of this.#pending.values()) pending.reject(error)
    this.#pending.clear()
    for (const listener of this.listeners.values()) listener.exit(error)
    this.listeners.clear()
  }

  #read(chunk) {
    this.#buffer += chunk
    let end
    while ((end = this.#buffer.indexOf("\n")) >= 0) {
      const line = this.#buffer.slice(0, end).trim()
      this.#buffer = this.#buffer.slice(end + 1)
      if (!line) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      this.#handle(message)
    }
  }

  #handle(message) {
    if (message.method === undefined) {
      const pending = this.#pending.get(message.id)
      if (!pending) return
      this.#pending.delete(message.id)
      if (message.error) pending.reject(new AcpError(message.error))
      else pending.resolve(message.result)
      return
    }
    const listener = this.listeners.get(message.params?.sessionId)
    if (message.method === "session/update") {
      listener?.update(message.params.update)
      return
    }
    if (message.id === undefined) return
    if (message.method === "session/request_permission") {
      const kind = listener?.permission(message.params) ?? "reject_once"
      const options = message.params.options ?? []
      const option = options.find((item) => item.kind === kind) ??
        options.find((item) => item.kind?.startsWith(kind.split("_")[0])) ?? options[0]
      this.#respond(message.id, { outcome: { outcome: "selected", optionId: option?.optionId } })
      return
    }
    this.#child?.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not supported" } }) + "\n",
    )
  }

  #respond(id, result) {
    this.#child?.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n")
  }
}
