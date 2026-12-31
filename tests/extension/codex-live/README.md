# Live Codex capability tests

For these developer tests, check out the [agent plugins](https://github.com/windowllm/agent-plugins)
in `../agent-plugins` next to the WindowLLM checkout.

These opt-in experiments use the signed-in Codex CLI and consume ChatGPT
subscription quota. They are separate from the regular test suite. Run from
the repository root. Tested on macOS with Codex CLI 0.179.0.

## Website integration

After the Codex extension build, run the real plugin through `window.llm`:

```sh
node tests/extension/codex-live/windowllm.mjs
node tests/extension/codex-live/windowllm.mjs actions codex
```

Use `node tests/extension/codex-live/windowllm.mjs all claude-fixture` to
test Claude consent without using a subscription. This uses real plugin installation
and registration, then substitutes scripted CLI responses in the temporary profile.

The actions mode checks exact shell approval and result release. With an
authorized Claude Code configuration, pass `all claude` or `actions claude`
instead. These modes use the local Claude login and check that ordinary site
requests open no review windows. Claude actions also run the fixture MCP server.
See the [authentication restrictions](https://github.com/windowllm/agent-plugins).

The test uses a disposable profile and plugin installation, with your existing
signed-in Codex home for inference. It allows one of two fixture origins,
tests vision, site tools, session history and streaming, and denies then
approves an exact local printf task before approving release of its output.
Finally it revokes access. Pass `chat` or `personal` to run one section.
The browser driver clicks the test decisions only in the disposable profile.

## Browser experiment

Build the [prototype](https://github.com/windowllm/agent-plugins) first.

```sh
npm run build:codex -w @windowllm/extension
node tests/extension/codex-live/browser.mjs
```

Set WINDOWLLM_CHROMIUM to a Chrome for Testing executable if needed.
Only the temporary plugin installation gets probe.py in place of host.py.
The extension page uses a persistent Native Messaging port for two turns in
one isolated ephemeral thread. The test checks a PNG, recall, tool output
and streamed deltas. Playwright relays a single B2 lookup to a local fixture
page. This does not exercise website consent or the public window.llm API.

## Stock app-server experiment

```sh
python3 -B tests/extension/codex-live/agent.py
```

Pass any subset of files, search, mcp, skill or subagent to limit live turns.
Pass discovery alone for a signed-out plugin discovery check without inference.

The agent test runs directly over stdio, outside the browser, with a temporary
workspace and workspace-write permissions. It asks Codex to read and patch a
sample file, search for a public RFC, call a test-only read-only MCP tool,
use a fixture skill and delegate arithmetic. The fixture tool alone receives an
explicit approval override for this process. The signed-out profile loads the
test plugin. The signed-in process disables plugins and hooks, supplies the
installed skill directory explicitly and uses the user's existing Codex
configuration. The temporary working directory is not a VM or a separate OS
account. Never register agent.py as a browser host.
