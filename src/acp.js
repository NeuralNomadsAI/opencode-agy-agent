// One `agy acp` process for every OpenCode session, spoken to over ACP (JSON-RPC lines on stdio).
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import pkg from "../package.json" with { type: "json" }

// A separate app-data folder keeps agy's own CLI settings and history out of OpenCode's sessions. The Google
// sign-in is not in it: every agy process reads the same OS keyring entry, the one `agy` and Antigravity write.
export const APP_DATA_DIR = "opencode-agent"
const LOG_DIR = path.join(os.homedir(), ".gemini", APP_DATA_DIR, "log")

// Google sign-in in the browser; agy saves the account to the shared keyring, then exits. OpenCode stores a command's
// stdout as the connection's key and shows its stderr while waiting, so agy's own output goes to stderr and the key
// is a fixed marker.
export const LOGIN_MARKER = "agy-signed-in"
export function loginCommand(exe = executable(), platform = process.platform) {
  const args = `acp --login --app-data-dir ${APP_DATA_DIR}`
  if (platform !== "win32") return ["/bin/sh", "-c", `"$0" ${args} 1>&2 && echo ${LOGIN_MARKER}`, exe]
  const script = `& '${exe.replaceAll("'", "''")}' ${args} | ForEach-Object { [Console]::Error.WriteLine($_) }
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
'${LOGIN_MARKER}'`
  return ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]
}

// Whether `agy acp --login` signed someone in after `time` (it logs to `acp-login-<time>-<pid>.log`).
export function signedInSince(time, dir = LOG_DIR) {
  try {
    return fs.readdirSync(dir).some((name) => name.startsWith("acp-login-") && fs.statSync(path.join(dir, name)).mtimeMs > time)
  } catch {
    return false
  }
}

// The account an agy process signed in with, from its own log `acp-server-<time>-<pid>.log`.
export function signedInAccount(pid, dir = LOG_DIR) {
  try {
    const file = fs.readdirSync(dir).find((name) => name.endsWith(`-${pid}.log`))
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
