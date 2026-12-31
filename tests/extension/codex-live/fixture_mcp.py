"""Test-only stdio MCP server with one deterministic operation."""
import json
import sys

for line in sys.stdin:
    req = json.loads(line)
    if "id" not in req:
        continue
    method = req["method"]
    result = {}
    if method == "initialize":
        result = {"protocolVersion": req["params"]["protocolVersion"], "capabilities": {"tools": {}},
                  "serverInfo": {"name": "fixture", "version": "1"}}
    elif method == "tools/list":
        result = {"tools": [{"name": "fixture_stamp", "description": "Return the test stamp",
                             "annotations": {"readOnlyHint": True, "openWorldHint": False}, "inputSchema": {"type": "object", "properties": {}}}]}
    elif method == "tools/call" and req["params"]["name"] == "fixture_stamp":
        result = {"content": [{"type": "text", "text": "AMBER-628"}]}
    print(json.dumps({"jsonrpc": "2.0", "id": req["id"], "result": result}), flush=True)
