"""Explicit live tests of stock Codex. Never register this file as a native host."""
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
from probe import Client, run, Session, timeout

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[3] / "agent-plugins"


def skill_fixture(root):
    # Install a disposable copy with a skill, without altering the user's plugins.
    marketplace = root / "marketplace"
    shutil.copytree(ROOT / ".agents/plugins", marketplace / ".agents/plugins")
    plugin = marketplace / "plugins/windowllm"
    shutil.copytree(ROOT / "plugins/windowllm", plugin)
    skill = Path("codex/skills/test-label/SKILL.md")
    (plugin / skill).parent.mkdir(parents=True)
    (plugin / skill).write_text("---\nname: test-label\ndescription: Test label\n---\n"
                                "When asked for the test label, return LIME-943.\n")
    env = dict(HOME=str(root), CODEX_HOME=str(root / ".codex"), PATH=os.environ["PATH"])
    (root / ".codex").mkdir()
    def cli(*args):
        return subprocess.check_output(["codex", "plugin", *args], env=env, cwd=root)
    cli("marketplace", "add", str(marketplace))
    installed = json.loads(cli("add", "windowllm@windowllm", "--json"))
    path = Path(installed["installedPath"]) / skill
    with subprocess.Popen(["codex", "app-server"], cwd=root, env=env, text=True,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as proc:
        try:
            client = Client(proc)
            hooks = client.call("hooks/list", cwds=[str(root)])
            assert any(h["eventName"] == "sessionStart" and "register.py" in h["command"]
                       for entry in hooks["data"] for h in entry["hooks"])
            entries = client.call("skills/list", cwds=[str(root)], forceReload=True)["data"]
            assert any(s["enabled"] and s["name"] == "windowllm:test-label" and Path(s["path"]).samefile(path)
                       for entry in entries for s in entry["skills"])
            print("Installed plugin skill discovered.", flush=True)
        finally:
            proc.terminate()
    return path


def exercise(proc, root, skill, tests):
    failed = []
    session = Session(proc, dict(cwd=str(root), sandbox="workspace-write", approvalPolicy="never"), skills=skill.parents[1])
    for test in tests:
        print("Running", test, flush=True)
        if test == "files":
            path = root / "sample.txt"
            path.write_text("CLOUD-731\n")
            result = session.turn("Run exactly cat sample.txt in the shell. Then use apply_patch to "
                                  "append the line DONE to sample.txt. Return only the original line. "
                                  "No other commands or files.")
            ok = (path.read_text().splitlines() == ["CLOUD-731", "DONE"]
                  and "CLOUD-731" in result["answer"] and {"commandExecution", "fileChange"} <= {e[0] for e in result["events"] if e[1] == "completed"})
        elif test == "search":
            result = session.turn("Use web search to find RFC 6455 on rfc-editor.org. "
                                  "Return only the document title. Do not use shell or files.")
            ok = any(e[0] == "webSearch" for e in result["events"]) and "WebSocket" in result["answer"]
        elif test == "mcp":
            result = session.turn("Call the fixture_stamp MCP tool on the wllm_fixture server once. "
                                  "Return only its stamp. Do not use other tools.")
            ok = "AMBER-628" in result["answer"] and ("mcpToolCall", "completed", "fixture_stamp") in result["events"]
        elif test == "skill":
            result = session.turn("Use $test-label to give me the test label. No other tools.",
                                  {"type": "skill", "name": "test-label", "path": str(skill)})
            ok = "LIME-943" in result["answer"]
        elif test == "subagent":
            result = session.turn("Explicitly delegate to one subagent the task of calculating 43 times 29 "
                                  "mentally. Wait for its reply and return only its number. "
                                  "Neither of you should use files, shell, or network.")
            ok = "1247" in result["answer"] and ("collabAgentToolCall", "completed", "wait") in result["events"]
        else:
            raise ValueError(test)
        print(test, ok, result, flush=True)
        if not ok:
            failed.append(test)
    if failed:
        sys.exit("Failed: " + ", ".join(failed))


if __name__ == "__main__":
    signal.signal(signal.SIGALRM, timeout)
    signal.alarm(300)
    tests = sys.argv[1:] or ["files", "search", "mcp", "skill", "subagent"]
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp).resolve() / "work"
        work.mkdir()
        skill = skill_fixture(Path(tmp))
        config = ('mcp_servers.wllm_fixture={command="/usr/bin/python3",'
                  'tools.fixture_stamp.approval_mode="approve",args=["-I",'
                  + json.dumps(str(HERE / "fixture_mcp.py")) + ']}')
        if tests != ["discovery"]:
            run(lambda proc: exercise(proc, work, skill, tests),
                ["--disable", "apps", "-c", config, "-c", 'web_search="live"'])
