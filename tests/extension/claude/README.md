# Claude Code compatibility experiments

For these developer tests, check out the [agent plugins](https://github.com/windowllm/agent-plugins)
in `../agent-plugins` next to the WindowLLM checkout.

Run from the repository root on macOS with the [prototype extension](https://github.com/windowllm/agent-plugins)
built and Claude Code on PATH. Tested with Claude Code 2.1.306. Set
`WINDOWLLM_CHROMIUM` to the absolute path of a Chrome for Testing executable.

```sh
node tests/extension/claude/browser.mjs
python3 -B tests/extension/claude/offline.py
```

The first test creates a temporary marketplace, installs a fixture plugin, checks
skill discovery, and runs Claude's initialization without inference. The real
SessionStart hook registers the native host. By default, the extension page asks that host to
run only `claude --version`. The local marketplace can resolve hooks to its
source directory, so keep the source in place while testing.

The second test runs the unmodified CLI in a separate temporary home with a
scripted loopback HTTP server and a dummy key. No subscription is used. It checks
image bytes, turn history, streaming events, a fixture skill, reading and editing
a temporary file, a fixed shell command, two MCP tools and completion of a
subagent task. One MCP tool reads B2 from a Chromium fixture page. The test only
checks WebSearch availability. The scripted server cannot verify live web search,
image recognition, model decisions, or subscription access.

These are separate experiments. The normal extension has no Claude provider.
The browser fixture cannot submit website prompts to a Claude account. Review
[Anthropic's authentication rules](https://code.claude.com/docs/en/legal-and-compliance)
before designing a user-facing integration.

## Opt-in subscription tests

These commands use real Claude Code subscription quota. The browser diagnostic
uses a fixed arithmetic prompt in the disposable host. It accepts no prompt or
tool definitions from the extension. The other tests run directly through the
CLI, each in its own temporary directory with an explicit tool list.

```sh
node tests/extension/claude/browser.mjs --live
python3 -B tests/extension/claude/live.py vision files search mcp skill subagent
```

Choose a subset by listing only the desired check names. The vision check
includes recall and streaming. The MCP check reads a fixture cell from Chromium
and a stamp from a local test server. The file check uses Read, Edit and
`cat sample.txt`. Search asks for the official RFC 6455 page. The subagent
check requires a completion event. Responses can vary between runs.
