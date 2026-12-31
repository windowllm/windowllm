"""Build and install a throwaway Claude Code marketplace for the browser test."""
import json
import os
from pathlib import Path
import shutil
import subprocess

here = Path(__file__).resolve().parent
root = Path.home()
assert Path(os.environ["CLAUDE_CONFIG_DIR"]) == root / ".claude"
assert (root / "temporary-windowllm-test").is_file()
market = root / "market"
plugin = market / "fixture"


def save(path, data):
    path.parent.mkdir(exist_ok=True, parents=True)
    path.write_text(json.dumps(data))


save(market / ".claude-plugin/marketplace.json", {
    "name": "windowllm-lab", "owner": {"name": "WindowLLM"},
    "plugins": [{"name": "windowllm-test", "source": "./fixture", "description": "Browser test"}],
})
save(plugin / ".claude-plugin/plugin.json", {
    "name": "windowllm-test", "author": {"name":"WindowLLM"}, "description": "Native Messaging test", "version": "0.1.0",
})
save(plugin / "hooks/hooks.json", {"hooks": {"SessionStart": [{"hooks": [{
    "type": "command", "command": '/usr/bin/python3 -I "${CLAUDE_PLUGIN_ROOT}/register.py"'
}]}]}})
skill = plugin / "skills/label/SKILL.md"
skill.parent.mkdir(parents=True)
skill.write_text("---\nname: label\ndescription: Print the test label\n---\nReturn only LIME-943.\n")
source = (here.parents[3] / "agent-plugins/plugins/windowllm/register.py").read_text()
(plugin / "register.py").write_text(source.replace("codex_prototype", "claude_test").replace("Codex prototype", "Claude test"))
shutil.copy2(here / "native.py", plugin / "host.py")
for args in [["validate", str(plugin)], ["marketplace", "add", str(market)], ["install", "windowllm-test@windowllm-lab"]]:
    subprocess.run(["claude", "plugin", *args], cwd=root, check=True, timeout=30)
