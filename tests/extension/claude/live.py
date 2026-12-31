"""Opt-in, fixed Claude Code CLI checks. Never load as a browser host."""
import argparse
import base64
import json
import os
from pathlib import Path
import struct
import subprocess
import tempfile
import zlib

HERE = Path(__file__).resolve().parent


def swatch():
    def block(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    pixels = (b"\0" + b"\x00\x00\xff" * 128) * 128
    image = (b"\x89PNG\r\n\x1a\n" + block(b"IHDR", struct.pack(">IIBBBBB", 128, 128, 8, 2, 0, 0, 0))
             + block(b"IDAT", zlib.compress(pixels)) + block(b"IEND", b""))
    return base64.b64encode(image).decode()


def run(root, prompts, tools="", allowed="", extra=(), image=False):
    args = ["claude", "-p", "--verbose", "--input-format", "stream-json",
            "--output-format", "stream-json", "--include-partial-messages",
            "--no-session-persistence", "--restricted", "--permission-mode", "dontAsk",
            "--strict-mcp-config", "--tools", tools, *extra]
    if allowed:
        args += ["--allowedTools", allowed]
    lines = []
    for i, prompt in enumerate(prompts):
        content = [{"type": "text", "text": prompt}]
        if image and not i:
            content.append({"type": "image", "source": {
                "type": "base64", "media_type": "image/png", "data": swatch()}})
        lines.append(json.dumps({"type": "user", "message": {"role": "user", "content": content}}))
    proc = subprocess.run(args, cwd=root, input="\n".join(lines) + "\n", capture_output=True,
                          text=True, timeout=180)
    events = [json.loads(line) for line in proc.stdout.splitlines()]
    results = [e for e in events if e["type"] == "result"]
    answers = [e.get("result", "") for e in results]
    calls = {b["name"] for e in events if e["type"] == "assistant"
             for b in e["message"]["content"] if b["type"] == "tool_use"}
    print("Answers:", [a[:240] for a in answers], "tools:", sorted(calls), flush=True)
    if proc.returncode or not results or any(e.get("is_error") for e in results):
        raise RuntimeError(proc.stderr[:240] or "Claude CLI failed")
    return answers, calls, events


def vision(root):
    answers, _, events = run(root, [
        "Remember GOLD-247. Identify the color in the attached image. Reply with only the color.",
        "Repeat the exact code from my previous message five times separated by single spaces. No other text."
    ], image=True)
    chunks = [e["event"]["delta"]["text"] for e in events
              if e.get("event", {}).get("delta", {}).get("type") == "text_delta"]
    print("Text deltas:", len(chunks))
    assert len(answers) == 2 and answers[0].lower().strip(" .\n") == "blue"
    assert answers[1].split() == ["GOLD-247"] * 5
    assert len(chunks) > 2 and "".join(chunks).strip() == "".join(answers).strip()


def files(root):
    path = root / "sample.txt"
    path.write_text("CLOUD-731\n")
    answers, calls, _ = run(root, [
        "Read sample.txt with Read. Use Edit to replace its only line with DONE. Then run exactly "
        "cat sample.txt with Bash. Reply only with the original line and the command output."],
        "Read,Edit,Bash", "Read,Edit,Bash(cat sample.txt)")
    assert path.read_text().strip() == "DONE" and {"Read", "Edit", "Bash"} <= calls
    assert "CLOUD-731" in answers[-1] and "DONE" in answers[-1]


def search(root):
    answers, calls, _ = run(root, ["Use WebSearch to find RFC 6455 on rfc-editor.org. "
                                   "Give just its title and official URL."], "WebSearch", "WebSearch")
    assert "WebSearch" in calls and "WebSocket" in answers[-1] and "rfc-editor.org" in answers[-1]


def mcp(root):
    config = {"mcpServers": {
        "wllm_fixture": {"command": "/usr/bin/python3", "args": ["-I", str(HERE.parent / "codex-live/fixture_mcp.py")]},
        "sheet": {"command": "node", "args": [str(HERE / "cell.mjs")],
                  "env": {"WINDOWLLM_CHROMIUM": os.environ["WINDOWLLM_CHROMIUM"]}}}}
    names = ["mcp__sheet__read_cell", "mcp__wllm_fixture__fixture_stamp"]
    answers, calls, _ = run(root, ["Call read_cell on sheet for B2 and fixture_stamp on wllm_fixture. "
                                   "Return just the number and stamp."], "ToolSearch", ",".join(names),
                            ["--mcp-config", json.dumps(config)])
    assert set(names) <= calls and "89778" in answers[-1] and "AMBER-628" in answers[-1]


def skill(root):
    plugin = root / "fixture"
    (plugin / ".claude-plugin").mkdir(parents=True)
    (plugin / ".claude-plugin/plugin.json").write_text(json.dumps({"name": "windowllm-test", "version": "0.1.0"}))
    path = plugin / "skills/label/SKILL.md"
    path.parent.mkdir(parents=True)
    path.write_text("---\nname: label\ndescription: Test label\n---\nReturn only LIME-943.\n")
    answers, _, _ = run(root, ["/windowllm-test:label"], "Skill", "Skill", ["--plugin-dir", str(plugin)])
    assert answers[-1].strip() == "LIME-943"


def subagent(root):
    answers, calls, events = run(root, [
        "Use the Agent tool to delegate 43 times 29 to one subagent. Ask it to reply with only "
        "the number, without tools. Wait for completion and return just the result."],
        "Agent", "Agent", ["--forward-subagent-text"])
    completed = [e for e in events if e.get("subtype") == "task_notification" and e.get("status") == "completed"]
    assert "Agent" in calls and completed and "1247" in "".join(answers).replace(",", "")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    checks = {f.__name__: f for f in [vision, files, search, mcp, skill, subagent]}
    parser.add_argument("checks", choices=checks, nargs="+")
    args = parser.parse_args()
    status = subprocess.check_output(["claude", "auth", "status", "--text"], text=True)
    if "account" not in status or "Expired" in status or os.getenv("ANTHROPIC_API_KEY"):
        raise SystemExit("Check Claude subscription login and unset API key overrides.")
    failed = []
    for name in args.checks:
        print("Running", name, flush=True)
        with tempfile.TemporaryDirectory() as tmp:
            try:
                checks[name](Path(tmp).resolve())
            except (AssertionError, RuntimeError, subprocess.TimeoutExpired) as exc:
                print("FAILED", name, type(exc).__name__, str(exc)[:240], flush=True)
                failed.append(name)
    if failed:
        raise SystemExit("Failed: " + ", ".join(failed))
