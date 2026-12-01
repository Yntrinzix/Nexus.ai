import fcntl
import io
import json
import os
import plistlib
import shutil
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
INSTALL = ROOT / "install.py"
LAUNCH_VARS = {"NEXUS_PREVIOUS_SESSION", "NEXUS_LINK_KIND", "NEXUS_SESSION_TITLE"}
LABEL = "ai.nexus.brief"
# Keys that would stop launchd from running a missed calendar job on wake, or replace the calendar
BLOCKING_KEYS = {"StartInterval", "LaunchOnlyOnce", "Disabled", "KeepAlive", "RunAtLoad"}


class Homes:
    """Throwaway LaunchAgents/CORTEX/COPILOT homes; real ~/Library is never touched and launchctl is never run."""

    def __init__(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.agents = base / "LaunchAgents"
        self.agents.mkdir()
        (base / "copilot" / "hooks").mkdir(parents=True)
        (base / "cortex").mkdir()
        inherited = {k: v for k, v in os.environ.items() if k not in LAUNCH_VARS}
        self.env = dict(inherited, NEXUS_LAUNCHAGENTS=str(self.agents), NEXUS_NO_LAUNCHCTL="1",
                        COPILOT_HOME=str(base / "copilot"), CORTEX_HOME=str(base / "cortex"),
                        NEXUS_HOME=str(base / "nexus"), NEXUS_AI_HOME=str(base / "ai"))

    def run(self, *args):
        r = subprocess.run([sys.executable, str(INSTALL), *args], capture_output=True, text=True, env=self.env, timeout=20)
        assert r.returncode == 0, (r.returncode, r.stdout, r.stderr)
        return r.stdout

    @property
    def plist(self):
        return self.agents / ("%s.plist" % LABEL)


class BriefInstall(unittest.TestCase):
    def setUp(self):
        self.h = Homes()

    def tearDown(self):
        self.h.tmp.cleanup()

    # Risk: job fires at the wrong time or on weekends
    def test_AC12_plist_schedules_weekdays_0830(self):
        self.h.run("--brief")
        data = plistlib.loads(self.h.plist.read_bytes())
        self.assertEqual(data["Label"], LABEL)
        cal = data["StartCalendarInterval"]
        self.assertIsInstance(cal, list)
        self.assertEqual(sorted(e["Weekday"] for e in cal), [1, 2, 3, 4, 5])
        for e in cal:
            self.assertEqual((e["Hour"], e["Minute"]), (8, 30))
            self.assertEqual(set(e), {"Weekday", "Hour", "Minute"})

    # Risk: plist points at a script that doesn't exist, so launchd silently fails every day
    def test_AC12_program_runs_brief_run_py(self):
        self.h.run("--brief")
        data = plistlib.loads(self.h.plist.read_bytes())
        args = data["ProgramArguments"]
        script = next(a for a in args if a.endswith("run.py"))
        self.assertEqual(Path(script), ROOT / "brief" / "run.py")

    # Risk: a malformed plist is rejected by launchd with no visible error
    @unittest.skipUnless(shutil.which("plutil"), "plutil not available")
    def test_AC12_plist_passes_plutil_lint(self):
        self.h.run("--brief")
        r = subprocess.run(["plutil", "-lint", str(self.h.plist)], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

    # Risk: dry run installs the job anyway
    def test_AC12_dry_run_writes_nothing_and_shows_plist(self):
        out = self.h.run("--brief", "--dry-run")
        self.assertFalse(self.h.plist.exists())
        self.assertIn("StartCalendarInterval", out)
        self.assertIn(LABEL, out)

    # Risk: uninstall leaves the job behind, so it keeps running after removal
    def test_AC12_uninstall_removes_plist(self):
        self.h.run("--brief")
        self.assertTrue(self.h.plist.exists())
        self.h.run("--brief", "--uninstall")
        self.assertFalse(self.h.plist.exists())

    # Risk: uninstalling when nothing is installed errors out
    def test_AC12_uninstall_when_absent_is_noop(self):
        self.h.run("--brief", "--uninstall")
        self.assertFalse(self.h.plist.exists())

    # Risk: reinstall duplicates or corrupts the plist
    def test_AC12_install_is_idempotent(self):
        self.h.run("--brief")
        first = self.h.plist.read_bytes()
        self.h.run("--brief")
        self.assertEqual(plistlib.loads(self.h.plist.read_bytes()), plistlib.loads(first))

    # Risk: with no config, every brief opens with a "No config" warning; and reinstall must never clobber choices
    def test_AC5_install_seeds_facts_only_config_once(self):
        cfg = Path(self.h.env["NEXUS_AI_HOME"]) / "Briefs" / "config.json"
        self.h.run("--brief", "--dry-run")
        self.assertFalse(cfg.exists())
        self.h.run("--brief")
        data = json.loads(cfg.read_text())
        self.assertEqual(data["provider"], "none")
        cfg.write_text(json.dumps({"provider": "copilot", "fallback": ["none"]}))
        self.h.run("--brief")
        self.assertEqual(json.loads(cfg.read_text())["provider"], "copilot")

    # Risk: Mac asleep at 08:30 and a blocking key means the brief never catches up
    def test_AC13_no_keys_that_block_catch_up(self):
        self.h.run("--brief")
        data = plistlib.loads(self.h.plist.read_bytes())
        self.assertEqual(BLOCKING_KEYS & set(data), set(), data)


class RunLock(unittest.TestCase):
    """AC14 lives here with the scheduling ACs: launchd catch-up plus Run now can overlap."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.ai = Path(self.tmp.name) / "ai"
        (self.ai / "Briefs").mkdir(parents=True)
        self.saved = dict(os.environ)
        for k in LAUNCH_VARS:
            os.environ.pop(k, None)
        os.environ.update(NEXUS_AI_HOME=str(self.ai), NEXUS_PROJECTS=str(Path(self.tmp.name) / "Projects"),
                          NEXUS_BRIEF_NOW="2026-12-01T08:30:00")
        import importlib.util
        spec = importlib.util.spec_from_file_location("brief_run", ROOT / "brief" / "run.py")
        self.run_mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.run_mod)

    def tearDown(self):
        os.environ.clear()
        os.environ.update(self.saved)
        self.tmp.cleanup()

    # Risk: two overlapping runs interleave writes to the brief and telemetry
    def test_AC14_second_concurrent_run_exits_0_already_running(self):
        lock = self.ai / "Briefs" / ".lock"
        with open(lock, "w") as held:
            fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = self.run_mod.main([])
        self.assertEqual(rc, 0)
        self.assertIn("already running", buf.getvalue())
        self.assertFalse((self.ai / "Briefs" / "2026-12-01.md").exists())

    # Risk: a crashed run leaves .lock behind and every later brief is skipped forever
    def test_AC14_stale_lock_file_without_holder_does_not_block(self):
        (self.ai / "Briefs" / ".lock").write_text("12345")
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = self.run_mod.main([])
        self.assertEqual(rc, 0)
        self.assertNotIn("already running", buf.getvalue())
        self.assertTrue((self.ai / "Briefs" / "2026-12-01.md").exists())


if __name__ == "__main__":
    unittest.main()
