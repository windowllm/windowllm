#!/usr/bin/python3 -I
"""Fixed diagnostic for an isolated, signed-out Claude plugin installation."""
import json
import os
import tempfile
import struct
import subprocess
import sys

size, = struct.unpack("=I", sys.stdin.buffer.read(4))
if size > 64 or json.loads(sys.stdin.buffer.read(size)) != {"check": True}:
    sys.exit(1)
version = subprocess.check_output(["claude", "--version"], text=True, timeout=10).strip()
data = {"version": version}
if os.environ.get("WINDOWLLM_LIVE_CLAUDE_HOME"):
    env = {key: os.environ[key] for key in ("USER", "PATH", "TMPDIR")}
    env["HOME"] = os.environ["WINDOWLLM_LIVE_CLAUDE_HOME"]
    with tempfile.TemporaryDirectory() as cwd:
        result = subprocess.run([
            "claude", "-p", "--safe-mode", "--restricted", "--no-session-persistence",
            "--strict-mcp-config", "--tools", "", "--", "What is 317 times 23? Reply only with the number."
        ], stdin=subprocess.DEVNULL, env=env, cwd=cwd, text=True, capture_output=True, timeout=90)
        data["answer"] = result.stdout.strip() if not result.returncode else "Claude failed: " + (result.stderr or result.stdout)[:180]
reply = json.dumps(data).encode()
sys.stdout.buffer.write(struct.pack("=I", len(reply)) + reply)
