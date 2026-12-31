#!/usr/bin/python3 -I
"""Scripted CLI responses for the browser consent test. No credentials or network."""
import json
import sys

if sys.argv[1] == "auth":
    print(json.dumps({"loggedIn": True}))
elif sys.argv[1] == "--help":
    print("--safe-mode --restricted --strict-mcp-config --tools")
else:
    assert "--restricted" in sys.argv and "--safe-mode" in sys.argv
    assert sys.argv[sys.argv.index("--tools") + 1] == ""
    message = json.load(sys.stdin)["message"]["content"]
    last = message[-1]
    text = last.get("text", "")
    if last["type"] == "image":
        parts = ["Blue"]
    elif "Call read_cell" in text:
        parts = ['WINDOWLLM_CALL {"name":"read_cell","arguments":{"cell":"B2"}}']
    elif "remembered code" in text:
        assert "89778" in str(message) and "GOLD-247" in str(message)
        parts = ["GOLD-247 ", "89778"]
    elif "liveBridgeResult" in text and "BRONZE-913" in text:
        parts = ["BRONZE-913"]
    elif "personal_task_stamp" in text:
        parts = ['WINDOWLLM_CALL {"name":"personal_task_stamp","arguments":{}}']
    else:
        raise ValueError("Unexpected test input")
    for part in parts:
        print(json.dumps({"type": "stream_event", "event": {"delta": {"type": "text_delta", "text": part}}}))
    print(json.dumps({"type": "result", "result": "".join(parts)}))
