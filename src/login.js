import { signIn } from "./acp.js"

try {
  console.error("Complete Google sign-in in the browser on the machine running Antigravity CLI.")
  console.log(await signIn())
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
