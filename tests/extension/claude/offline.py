"""Real Claude CLI with scripted local model output. Never use the user's login."""
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import subprocess
import tempfile
import threading


HERE = Path(__file__).resolve().parent
PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2NgYPj/HwADAgH/5ncLrgAAAABJRU5ErkJggg=="
# All commands and model outputs are fixed. Never execute caller-supplied actions.
ACTIONS = [
    ("Read", {"file_path": "sample.txt"}),
    ("Edit", {"file_path": "sample.txt", "old_string": "CLOUD-731", "new_string": "DONE"}),
    ("Bash", {"command": "cat sample.txt"}),
    ("mcp__wllm_fixture__fixture_stamp", {}),
    ("mcp__sheet__read_cell", {"cell": "B2"}),
    ("Agent", {"description": "Test delegation", "prompt": "CHILD-TEST: state a color.", "subagent_type": "general-purpose"}),
]


class Model(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path.startswith("/v1/messages/count_tokens"):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"input_tokens":10}')
            return
        if not self.path.startswith("/v1/messages") or not data.get("stream"):
            self.send_error(404)
            return
        messages = json.dumps(data["messages"])
        tools = {t.get("name") for t in data.get("tools", [])}
        self.server.tools.update(tools)
        if PNG in messages:
            self.server.image = True
        if "TURN-TWO" in messages and "TURN-ONE" in messages and "Blue" in messages:
            self.server.memory = True
        action = None
        child = "CHILD-TEST" in messages and "toolu_probe_5" not in messages
        if "LIME-943" in messages:
            self.server.skill = True
        if child:
            self.server.child = True
        if "TOOLS-TEST" in messages and not child:
            for i, (tool, args) in enumerate(ACTIONS):
                if "toolu_probe_" + str(i) not in messages:
                    action = {"type": "tool_use", "id": "toolu_probe_" + str(i),
                              "name": tool, "input": {}}
                    break
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        def event(kind, **payload):
            body = json.dumps({"type": kind, **payload})
            self.wfile.write(f"event: {kind}\ndata: {body}\n\n".encode())

        event("message_start", message={"id": "msg_test", "type": "message", "role": "assistant",
              "model": data["model"], "content": [], "stop_reason": None, "stop_sequence": None,
              "usage": {"input_tokens": 5, "output_tokens": 1}})
        event("content_block_start", index=0, content_block=action or {"type": "text", "text": ""})
        if action:
            event("content_block_delta", index=0, delta={"type": "input_json_delta", "partial_json": json.dumps(args)})
        else:
            for chunk in (["Pur", "ple"] if child else ["Bl", "ue"]):
                event("content_block_delta", index=0, delta={"type": "text_delta", "text": chunk})
        event("content_block_stop", index=0)
        event("message_delta", delta={"stop_reason": "tool_use" if action else "end_turn",
                                      "stop_sequence": None}, usage={"output_tokens": 3})
        event("message_stop")


def exercise(root, server):
    env = dict(HOME=str(root), CLAUDE_CONFIG_DIR=str(root / ".claude"), PATH=os.environ["PATH"],
               ANTHROPIC_BASE_URL=f"http://127.0.0.1:{server.server_port}",
               ANTHROPIC_API_KEY="local-fixture-only", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1")
    base = ["claude", "-p", "--verbose", "--output-format", "stream-json", "--include-partial-messages",
            "--strict-mcp-config", "--no-session-persistence", "--restricted", "--permission-mode", "dontAsk"]
    turns = []
    for text in ["TURN-ONE", "TURN-TWO"]:
        content = [{"type": "text", "text": text}]
        if not turns:
            content.append({"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": PNG}})
        turns.append(json.dumps({"type": "user", "message": {"role": "user", "content": content}}) + "\n")
    result = subprocess.run(base + ["--input-format", "stream-json", "--tools", ""],
                            input="".join(turns), cwd=root, env=env, capture_output=True, text=True, timeout=40)
    events = [json.loads(line) for line in result.stdout.splitlines()]
    chunks = [e["event"]["delta"]["text"] for e in events if e.get("event", {}).get("delta", {}).get("type") == "text_delta"]
    print("Image forwarded:", server.image, "history:", server.memory, "chunks:", chunks, flush=True)
    if result.returncode:
        raise RuntimeError((result.stderr + result.stdout)[-700:])
    plugin = root / "fixture"
    (plugin / ".claude-plugin").mkdir(parents=True)
    (plugin / ".claude-plugin/plugin.json").write_text(json.dumps({"name": "windowllm-test", "version": "0.1.0"}))
    skill = plugin / "skills/label/SKILL.md"
    skill.parent.mkdir(parents=True)
    skill.write_text("---\nname: label\ndescription: Test label\n---\nReturn only LIME-943.\n")
    subprocess.run(base + ["--plugin-dir", str(plugin), "--tools", "Skill", "--", "/windowllm-test:label"],
                   cwd=root, env=env, stdin=subprocess.DEVNULL, capture_output=True, check=True, timeout=30)
    print("Skill expanded:", server.skill, flush=True)
    path = root / "sample.txt"
    path.write_text("CLOUD-731\n")
    mcp = {"mcpServers": {"wllm_fixture": {"command": "/usr/bin/python3",
           "args": ["-I", str(HERE.parent / "codex-live/fixture_mcp.py")]}}}
    mcp["mcpServers"]["sheet"] = {"command": "node", "args": [str(HERE / "cell.mjs")],
        "env": {"WINDOWLLM_CHROMIUM": os.environ["WINDOWLLM_CHROMIUM"]}}
    result = subprocess.run(base + ["--forward-subagent-text", "--mcp-config", json.dumps(mcp), "--tools", "Read,Edit,Bash,WebSearch,Agent",
                            "--allowedTools", "Read,Edit,Bash(cat sample.txt),mcp__wllm_fixture__fixture_stamp,mcp__sheet__read_cell,Agent",
                            "--", "TOOLS-TEST"], cwd=root, env=env, stdin=subprocess.DEVNULL,
                            capture_output=True, text=True, timeout=60)
    print("Tool inventory:", sorted(server.tools))
    outputs = {}
    delegated = False
    for line in result.stdout.splitlines():
        event = json.loads(line)
        if event.get("subtype") == "task_notification" and event.get("status") == "completed":
            delegated = event.get("summary") == "Purple"
        if event["type"] == "user":
            for block in event["message"]["content"]:
                if block["type"] == "tool_result":
                    outputs[block["tool_use_id"]] = block.get("content")
    print("Delegation:", server.child, "completion:", delegated)
    print("Tool results:", list(outputs))
    if result.returncode:
        raise RuntimeError((result.stderr + result.stdout)[-700:])
    assert server.image and server.memory and chunks == ["Bl", "ue"] * 2
    assert "CLOUD-731" in str(outputs["toolu_probe_0"])
    assert path.read_text().strip() == "DONE" and "DONE" in str(outputs["toolu_probe_2"])
    assert "AMBER-628" in str(outputs["toolu_probe_3"])
    assert "89778" in str(outputs["toolu_probe_4"])
    assert server.child and delegated and server.skill
    assert "WebSearch" in server.tools


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(("127.0.0.1", 0), Model) as server:
        server.skill = server.child = server.image = server.memory = False
        server.tools = set()
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            exercise(Path(tmp).resolve(), server)
        finally:
            server.shutdown()
