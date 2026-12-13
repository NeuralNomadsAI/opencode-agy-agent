# opencode-agy-agent

Use Google Antigravity's Gemini models in [OpenCode](https://opencode.ai) with your Google AI plan.

The plugin runs Google's unmodified Antigravity CLI (`agy`) through its documented
[Agent Client Protocol (ACP)](https://antigravity.google/docs/ide/extensions/acp/) server, the interface Google
documents for Zed, JetBrains IDEs, Xcode and other ACP clients. It is not affiliated with Google.

## Install

1. Install the [Antigravity CLI](https://antigravity.google/docs/getting-started/) and check that `agy acp --help` works.
2. Add the plugin to your OpenCode configuration:

   ```jsonc
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": ["git+https://github.com/NeuralNomadsAI/opencode-agy-agent.git#main"]
   }
   ```

3. In OpenCode, connect **Antigravity Agent** and choose **Sign in with Google (agy)**. `agy` reuses its signed-in
   account or opens Google sign-in in the browser on the machine running `agy`.

To switch accounts, run `agy acp --login --app-data-dir opencode-agent` in a terminal on that machine and follow
the prompts. Reconnecting in OpenCode alone does not force an account picker.

## How it works

- The plugin starts `agy acp` and talks to it over ACP (JSON-RPC on stdio). `agy` keeps its own agent loop, system
  prompt, sign-in and conversation.
- OpenCode's tools reach `agy` through an MCP server, and OpenCode's instructions through `agy`'s system prompt
  extension. OpenCode runs the tools `agy` calls, with your OpenCode permissions.
- The plugin never reads, stores or forwards Google credentials. Sign-in and token refresh stay inside `agy`.
- The usage panel reads your quota with `agy -p "/usage"`, the CLI's headless mode.

## Models: Gemini only

Antigravity Agent lists the Gemini models `agy` reports for your account, and nothing else. Claude and GPT-OSS models
are never listed, and a request for one is refused, even when your Google AI plan includes them. Google's
[ACP documentation](https://antigravity.google/docs/ide/extensions/acp/) reserves them for a few named clients:

> Gemini models are available in every client. Third-party models are only offered to JetBrains IDEs (including
> JetBrains Air), Android Studio, Android Performance Analyzer, Zed, and Xcode.

## Google's terms

Section 6 of the [Google Antigravity Additional Terms of Service](https://antigravity.google/terms), as read on
December 5, 2026, permits:

> running the unmodified Antigravity harness through its supported interfaces—such as wrapping it with a third-party
> user interface (e.g., via agent client protocol), calling it as a tool or subagent from another harness, using the
> Antigravity CLI in headless mode, or configuring it through supported customization and extension mechanisms (such
> as custom agents, MCP servers, skills, rules, hooks, plugins, or supported prompt extensions)

The same section prohibits using Antigravity credentials outside the official runtime, modifying or bypassing the
runtime, repurposing the harness as a raw model proxy, and sharing entitlements across users. The plugin is built
around those lines: it uses only `agy`'s documented interfaces, runs the `agy` binary unmodified, keeps credentials inside `agy`, and
serves the one account signed in on your machine.

## License

MIT
