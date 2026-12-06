import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
INSTALL = ROOT / "install.py"
FIXTURES = ROOT / "tests" / "fixtures"


class Homes:
    """Throwaway COPILOT_HOME, CORTEX_HOME and NEXUS_HOME; the real ones are never touched."""

    def __init__(self, cortex_fixture="cortex-hooks.json"):
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.copilot = base / "copilot"
        self.cortex = base / "cortex"
        (self.copilot / "hooks").mkdir(parents=True)
        self.cortex.mkdir()
        shutil.copy(FIXTURES / "copilot-archangel.json", self.copilot / "hooks" / "archangel.json")
        if cortex_fixture:
            shutil.copy(FIXTURES / cortex_fixture, self.cortex / "hooks.json")
        self.nexus = base / "nexus"
        # NEXUS_HOME too: uninstall removes the $NEXUS_HOME/bin links, which would delete the real ~/.nexus ones.
        self.env = dict(os.environ, COPILOT_HOME=str(self.copilot), CORTEX_HOME=str(self.cortex),
                        NEXUS_HOME=str(self.nexus))

    def run(self, *args):
        r = subprocess.run([sys.executable, str(INSTALL), *args], capture_output=True, text=True, env=self.env, timeout=20)
        assert r.returncode == 0, r.stderr
        return r.stdout

    @property
    def cortex_hooks(self):
        return self.cortex / "hooks.json"

    @property
    def copilot_board(self):
        return self.copilot / "hooks" / "nexus.json"

    def backups(self):
        return sorted(p.name for p in list(self.cortex.iterdir()) + list((self.copilot / "hooks").iterdir()) if p.suffix == ".bak")


class Install(unittest.TestCase):
    def setUp(self):
        self.h = Homes()
        self.original_cortex = self.h.cortex_hooks.read_bytes()
        self.original_archangel = (self.h.copilot / "hooks" / "archangel.json").read_bytes()

    def tearDown(self):
        self.h.tmp.cleanup()

    def test_dry_run_writes_nothing(self):
        out = self.h.run("--dry-run")
        self.assertIn("Dry run: nothing written.", out)
        self.assertIn("+", out)
        self.assertEqual(self.h.cortex_hooks.read_bytes(), self.original_cortex)
        self.assertFalse(self.h.copilot_board.exists())
        self.assertEqual(self.h.backups(), [])

    def test_install_adds_every_event_and_keeps_existing_hooks(self):
        self.h.run()
        cfg = json.loads(self.h.cortex_hooks.read_text())
        before = json.loads(self.original_cortex)
        for event, groups in before["hooks"].items():
            self.assertEqual(cfg["hooks"][event][: len(groups)], groups, "existing %s hooks unchanged and first" % event)
        for event in ["SessionStart", "UserPromptSubmit", "Notification", "PermissionRequest", "PostToolUse", "Stop", "SessionEnd"]:
            cmds = [h["command"] for g in cfg["hooks"][event] for h in g["hooks"] if h.get("type") == "command"]
            self.assertEqual(sum("status.py\" %s --agent cortex" % event in c for c in cmds), 1, event)
        post = [g for g in cfg["hooks"]["PostToolUse"] if "status.py" in json.dumps(g)]
        self.assertEqual(post[0]["matcher"], ".*")
        for event in ["UserPromptSubmit", "PreToolUse"]:
            cmds = [h["command"] for g in cfg["hooks"][event] for h in g["hooks"] if h.get("type") == "command"]
            self.assertEqual(sum("family.py\" %s --agent cortex" % event in c for c in cmds), 1, event)

        board = json.loads(self.h.copilot_board.read_text())
        self.assertEqual(board["version"], 1)
        self.assertEqual(
            sorted(board["hooks"]),
            sorted(["sessionStart", "userPromptSubmitted", "notification", "postToolUse", "agentStop", "errorOccurred", "sessionEnd", "preToolUse"]),
        )
        self.assertIn("family.py", json.dumps(board["hooks"]["userPromptSubmitted"]))
        self.assertIn("status.py", json.dumps(board["hooks"]["userPromptSubmitted"]))
        self.assertNotIn("permissionRequest", board["hooks"], "fires for auto-approved tools; would show false needs-you")
        self.assertEqual((self.h.copilot / "hooks" / "archangel.json").read_bytes(), self.original_archangel)

    def test_install_backs_up_cortex_first(self):
        self.h.run()
        baks = self.h.backups()
        self.assertEqual(len(baks), 1)
        self.assertEqual((self.h.cortex / baks[0]).read_bytes(), self.original_cortex)

    def test_reinstall_changes_nothing(self):
        self.h.run()
        cortex, board = self.h.cortex_hooks.read_bytes(), self.h.copilot_board.read_bytes()
        out = self.h.run()
        self.assertIn("Nothing to change", out)
        self.assertEqual((self.h.cortex_hooks.read_bytes(), self.h.copilot_board.read_bytes()), (cortex, board))
        self.assertEqual(len(self.h.backups()), 1, "no extra backup when nothing changed")

    def test_uninstall_restores_byte_for_byte(self):
        self.h.run()
        self.h.run("--uninstall")
        self.assertEqual(self.h.cortex_hooks.read_bytes(), self.original_cortex)
        self.assertFalse(self.h.copilot_board.exists())
        self.assertEqual((self.h.copilot / "hooks" / "archangel.json").read_bytes(), self.original_archangel)
        self.assertIn("Nothing to change", self.h.run("--uninstall"))

    def test_moved_repo_replaces_old_entries_instead_of_duplicating(self):
        cfg = json.loads(self.original_cortex)
        cfg["hooks"].setdefault("Stop", []).append(
            {"hooks": [{"type": "command", "command": 'python3 "/old/place/hooks/status.py" Stop --agent cortex', "timeout": 5}]}
        )
        self.h.cortex_hooks.write_text(json.dumps(cfg, indent=2) + "\n")
        self.h.run()
        text = self.h.cortex_hooks.read_text()
        self.assertNotIn("/old/place", text)
        self.assertEqual(text.count("Stop --agent cortex"), 1)

    def test_installed_commands_point_at_this_repo(self):
        self.h.run()
        status = str(ROOT / "hooks" / "status.py")
        self.assertIn(status, self.h.cortex_hooks.read_text())
        self.assertIn(status, self.h.copilot_board.read_text())


class FreshMachine(unittest.TestCase):
    def test_no_cortex_config_yet(self):
        h = Homes(cortex_fixture=None)
        try:
            h.run()
            cfg = json.loads(h.cortex_hooks.read_text())
            self.assertEqual(len(cfg["hooks"]["Stop"]), 1)
            h.run("--uninstall")
            self.assertEqual(json.loads(h.cortex_hooks.read_text()), {"hooks": {}})
        finally:
            h.tmp.cleanup()


if __name__ == "__main__":
    unittest.main()
