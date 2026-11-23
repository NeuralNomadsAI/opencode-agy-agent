// stdio MCP server that agy starts for each session. It forwards every JSON-RPC message to the plugin's
// local HTTP endpoint and writes back the answer, because agy only accepts stdio MCP servers over ACP.
import http from "node:http"

const url = new URL(process.env.AGY_BRIDGE_URL)
let buffer = ""

function forward(line) {
  const request = http.request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    // OpenCode tools such as subagents can run for hours.
    timeout: 0,
  })
  request.on("response", (response) => {
    let body = ""
    response.setEncoding("utf8")
    response.on("data", (chunk) => (body += chunk))
    response.on("end", () => {
      if (body.trim()) process.stdout.write(body.trim() + "\n")
    })
  })
  request.on("error", (error) => {
    const message = JSON.parse(line)
    if (message.id === undefined) return
    process.stdout.write(
      JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: `OpenCode is unreachable: ${error.message}` } }) + "\n",
    )
  })
  request.end(line)
}

process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => {
  buffer += chunk
  let end
  while ((end = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, end).trim()
    buffer = buffer.slice(end + 1)
    if (line) forward(line)
  }
})
process.stdin.on("end", () => process.exit(0))
