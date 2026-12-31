#!/usr/bin/python3 -I
"""Opt-in Codex capability tests. No page-supplied prompts or commands."""
import json
import signal
import struct
import subprocess
import sys
import tempfile

if not __debug__:
    raise RuntimeError("Live tests require assertions")


def send(data):
    body = json.dumps(data).encode()
    sys.stdout.buffer.write(struct.pack("=I", len(body)) + body)
    sys.stdout.buffer.flush()


def read():
    size, = struct.unpack("=I", sys.stdin.buffer.read(4))
    assert 0 < size < 65536
    return json.loads(sys.stdin.buffer.read(size))


class Client:
    def __init__(self, proc, browser=False):
        self.proc = proc
        self.browser = browser
        self.counter = 0
        self.call("initialize", clientInfo={"name": "windowllm_test", "version": "1"},
                  capabilities={"experimentalApi": True})
        self.write({"method": "initialized"})

    def write(self, message):
        self.proc.stdin.write(json.dumps(message) + "\n")
        self.proc.stdin.flush()

    def next(self):
        obj = json.loads(self.proc.stdout.readline())
        if "id" in obj and "method" in obj:
            params = obj["params"]
            if (self.browser and obj["method"] == "item/tool/call"
                    and params["threadId"] == self.thread and params["tool"] == "read_cell"
                    and params["arguments"] == {"cell": "B2"}):
                send({"cell": "B2"})
                value = read()["value"]
                assert isinstance(value, int) and 0 <= value <= 99999
                result = {"success": True, "contentItems": [{"type": "inputText", "text": str(value)}]}
                self.write({"id": obj["id"], "result": result})
            else:
                raise RuntimeError("Unexpected request: " + obj["method"])
        return obj

    def call(self, method, **params):
        self.counter += 1
        self.write({"id": self.counter, "method": method, "params": params})
        while True:
            obj = self.next()
            if obj.get("id") == self.counter and "method" not in obj:
                if "error" in obj:
                    raise RuntimeError(method + " " + obj["error"]["message"][:250])
                return obj["result"]


class Session(Client):
    def __init__(self, proc, options, browser=False, skills=None):
        super().__init__(proc, browser)
        assert self.call("account/read", refreshToken=False)["account"]["type"] == "chatgpt"
        if skills:
            self.call("skills/extraRoots/set", extraRoots=[str(skills)])
        info = self.call("thread/start", ephemeral=True, modelProvider="openai",
                         baseInstructions="Carry out the requested capability test.",
                         developerInstructions="Only use the resources specified in the test.",
                         **options)
        self.thread = info["thread"]["id"]
        assert info["thread"]["ephemeral"] and info["modelProvider"] == "openai"
        if browser:
            assert info["isolatedDynamicTools"] and info["thread"]["environments"] == []
            assert info["sandbox"]["type"] == "readOnly"

    def turn(self, prompt, *extra):
        items = [{"type": "text", "text": prompt}, *extra]
        turn = self.call("turn/start", threadId=self.thread, input=items)["turn"]["id"]
        events, answer = [], ""
        while True:
            obj = self.next()
            data = obj.get("params", {})
            if data.get("threadId") != self.thread:
                continue
            method = obj.get("method")
            if method == "item/agentMessage/delta" and self.browser and data["turnId"] == turn:
                send({"delta": data["delta"], "item": data["itemId"]})
            if method == "item/completed" and data.get("turnId") == turn:
                item = data["item"]
                events.append((item["type"], item.get("status"), item.get("tool")))
                if item["type"] == "agentMessage" and item.get("phase") != "commentary":
                    answer = item["text"]
            if method == "turn/completed" and data["turn"]["id"] == turn:
                if data["turn"]["status"] != "completed":
                    raise RuntimeError(str(data["turn"].get("error"))[:200])
                return {"answer": answer, "events": events}


def browser_test(proc):
    image = read()["image"]
    assert image.startswith("data:image/png;base64,")
    tool = {"type": "function", "name": "read_cell", "description": "Read a spreadsheet cell",
            "inputSchema": {"type": "object", "properties": {"cell": {"type": "string"}},
                            "required": ["cell"], "additionalProperties": False}}
    session = Session(proc, dict(isolatedDynamicTools=True, dynamicTools=[tool], environments=[],
                                 sandbox="read-only", approvalPolicy="never"), browser=True)
    send(session.turn("Remember the code GOLD-247. What color is the rectangle in this picture? "
                      "Reply with the color only.", {"type": "image", "url": image}))
    send(session.turn("Call read_cell once for B2. Return the code from the first turn, a space, "
                      "and the exact number returned by the tool. No other text."))
    send({"done": True})


def run(test, args=()):
    with tempfile.TemporaryDirectory() as cwd:
        with subprocess.Popen(["codex", "app-server", "--disable", "hooks", "--disable", "plugins", *args],
                              cwd=cwd, text=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL) as proc:
            try:
                test(proc)
            finally:
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()


def timeout(*_):
    raise TimeoutError("Codex test timed out")


if __name__ == "__main__":
    signal.signal(signal.SIGALRM, timeout)
    signal.alarm(150)
    try:
        run(browser_test)
    except Exception as exc:
        send({"error": type(exc).__name__ + " " + str(exc)[:250]})
