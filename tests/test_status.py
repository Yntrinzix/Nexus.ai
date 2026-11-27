import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "hooks" / "status.py"
FIXTURES = ROOT / "tests" / "fixtures"

spec = importlib.util.spec_from_file_location("status", SCRIPT)
status = importlib.util.module_from_spec(spec)
spec.loader.exec_module(status)


class HookRun:
    """Runs status.py exactly as an agent would, against a throwaway NEXUS_HOME."""

    def __init__(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        self.env = dict(os.environ, NEXUS_HOME=str(self.home), NEXUS_TAB_TITLE="0")

    def fire(self, agent, event, payload, stdin=None):
        data = stdin if stdin is not None else json.dumps(payload)
        return subprocess.run(
            [sys.executable, str(SCRIPT), event, "--agent", agent],
            input=data, capture_output=True, text=True, env=self.env, timeout=20,
        )

    def record(self, sid):
        path = self.home / "sessions" / ("%s.json" % sid)
        return json.loads(path.read_text()) if path.exists() else None

    def files(self):
        d = self.home / "sessions"
        return sorted(p.name for p in d.iterdir()) if d.exists() else []


def replay(run, agent, name):
    """Fire each fixture event and collect the state after it."""
    events = json.loads((FIXTURES / name).read_text())
    seen = []
    for e in events:
        r = run.fire(agent, e["event"], e["payload"])
        assert r.returncode == 0 and r.stdout == "", (r.returncode, r.stdout, r.stderr)
        sid = e["payload"].get("sessionId") or e["payload"].get("session_id")
        rec = run.record(sid)
        seen.append((e["event"], rec and rec["state"], rec and rec.get("waitingFor", "")))
    return seen


class RealSessions(unittest.TestCase):
    def setUp(self):
        self.run = HookRun()

    def tearDown(self):
        self.run.tmp.cleanup()

    def test_copilot_live_session_maps_every_state(self):
        seen = replay(self.run, "copilot", "copilot-session.json")
        self.assertEqual(
            seen,
            [
                ("userPromptSubmitted", "thinking", ""),
                ("sessionStart", "thinking", ""),  # arrives after the prompt; must not reset to idle
                ("permissionRequest", "thinking", ""),  # Copilot fires this for auto-approved tools too
                ("notification", "needs-you", "Path permission needed: /Users/t828819"),
                ("agentStop", "done", ""),
                ("userPromptSubmitted", "thinking", ""),
                ("notification", "needs-you", "Question for you"),  # generic "Information requested" replaced
                ("agentStop", "done", ""),
                ("sessionEnd", None, None),
            ],
        )
        sid = json.loads((FIXTURES / "copilot-session.json").read_text())[0]["payload"]["sessionId"]
        self.assertLessEqual(set(self.run.files()), {".%s.lock" % sid}, "session end removes the record; only the lock may stay")

    def test_cortex_live_session_maps_every_state(self):
        seen = replay(self.run, "cortex", "cortex-session.json")
        self.assertEqual(
            seen,
            [
                ("SessionStart", "idle", ""),
                ("UserPromptSubmit", "thinking", ""),
                ("Stop", "done", ""),
                ("UserPromptSubmit", "thinking", ""),
                ("Notification", "needs-you", "Which colour do you prefer?"),
                ("Stop", "done", ""),
                ("SessionEnd", None, None),
            ],
        )
        sid = json.loads((FIXTURES / "cortex-session.json").read_text())[0]["payload"]["session_id"]
        self.assertLessEqual(set(self.run.files()), {".%s.lock" % sid})

    def test_title_comes_from_first_prompt_and_sticks(self):
        events = json.loads((FIXTURES / "copilot-session.json").read_text())[:6]
        for e in events:
            self.run.fire("copilot", e["event"], e["payload"])
        rec = self.run.record(events[0]["payload"]["sessionId"])
        self.assertEqual(rec["title"], "run ls ~ and tell me the count")
        self.assertEqual(rec["agent"], "copilot")
        self.assertEqual(rec["repo"], "nexus-fixture")  # outside git: folder name
        self.assertEqual(rec["branch"], "")


class Robustness(unittest.TestCase):
    def setUp(self):
        self.run = HookRun()

    def tearDown(self):
        self.run.tmp.cleanup()

    def test_bad_input_never_fails_the_agent(self):
        for stdin in ["", "not json", "[1,2]", '{"cwd":"/tmp"}', '{"sessionId":"../../etc/passwd"}']:
            r = self.run.fire("cortex", "Stop", None, stdin=stdin)
            self.assertEqual((r.returncode, r.stdout), (0, ""), stdin)
        self.assertEqual(self.run.files(), [], "nothing written for unusable payloads")

    def test_unknown_event_is_ignored(self):
        r = self.run.fire("cortex", "Setup", {"session_id": "s1", "cwd": "/tmp"})
        self.assertEqual(r.returncode, 0)
        self.assertIsNone(self.run.record("s1"))

    def test_end_for_unknown_session_writes_nothing(self):
        self.run.fire("copilot", "sessionEnd", {"sessionId": "ghost", "cwd": "/tmp"})
        self.assertLessEqual(set(self.run.files()), {".ghost.lock"})

    def test_answered_prompt_flips_back_to_thinking_on_next_tool(self):
        p = {"sessionId": "s2", "cwd": "/tmp"}
        self.run.fire("copilot", "userPromptSubmitted", dict(p, prompt="go"))
        self.run.fire("copilot", "notification", dict(p, notification_type="permission_prompt", message="Run npm test?"))
        self.assertEqual(self.run.record("s2")["state"], "needs-you")
        self.run.fire("copilot", "postToolUse", dict(p, toolName="bash"))
        rec = self.run.record("s2")
        self.assertEqual((rec["state"], rec["waitingFor"]), ("thinking", ""))
        self.assertNotIn("needsYouSince", rec)

    def test_tool_event_does_not_wake_a_finished_session(self):
        p = {"sessionId": "s3", "cwd": "/tmp"}
        self.run.fire("copilot", "userPromptSubmitted", dict(p, prompt="go"))
        self.run.fire("copilot", "agentStop", p)
        self.run.fire("copilot", "postToolUse", dict(p, toolName="bash"))  # e.g. a late background shell
        self.assertEqual(self.run.record("s3")["state"], "done")

    def test_parallel_events_keep_a_valid_file(self):
        p = {"session_id": "s4", "cwd": "/tmp"}
        self.run.fire("cortex", "UserPromptSubmit", dict(p, prompt="go"))
        procs = [
            subprocess.Popen([sys.executable, str(SCRIPT), "PostToolUse", "--agent", "cortex"],
                             stdin=subprocess.PIPE, text=True, env=self.run.env)
            for _ in range(8)
        ]
        for pr in procs:
            pr.communicate(json.dumps(dict(p, tool_name="Read")), timeout=20)
        self.assertEqual(self.run.record("s4")["state"], "thinking")
        self.assertEqual(self.run.files(), [".s4.lock", "s4.json"])


class Task1LocksAndPermissions(unittest.TestCase):
    """Task 1 (design H1, H2): keep lock files, sweep orphan locks, private permissions."""

    def setUp(self):
        self.run = HookRun()
        self.sessions = self.run.home / "sessions"
        self._old_sessions = status.SESSIONS
        status.SESSIONS = self.sessions  # sweep_locks reads the module-level path

    def tearDown(self):
        status.SESSIONS = self._old_sessions
        self.run.tmp.cleanup()

    def mode(self, path):
        return os.stat(path).st_mode & 0o777

    def lock(self, sid, age_h, with_json=False):
        self.sessions.mkdir(parents=True, exist_ok=True)
        f = self.sessions / (".%s.lock" % sid)
        f.touch()
        t = time.time() - age_h * 3600
        os.utime(f, (t, t))
        if with_json:
            (self.sessions / ("%s.json" % sid)).write_text("{}")
        return f

    # Risk: unlinking a lock another hook still holds lets a third process lock a fresh inode and race it (H1)
    def test_T1_AC1_lock_survives_session_end(self):
        p = {"session_id": "e1", "cwd": "/tmp"}
        self.run.fire("cortex", "SessionStart", p)
        self.assertEqual(self.run.files(), [".e1.lock", "e1.json"])
        r = self.run.fire("cortex", "SessionEnd", p)
        self.assertEqual((r.returncode, r.stdout), (0, ""))
        self.assertEqual(self.run.files(), [".e1.lock"])

    # Risk: kept locks accumulate forever in sessions/ unless stale orphans are swept
    def test_T1_AC2_sweep_deletes_old_orphan_only(self):
        old_orphan = self.lock("old", 25)
        old_live = self.lock("live", 25, with_json=True)
        young = self.lock("young", 1)
        status.sweep_locks(time.time())
        self.assertFalse(old_orphan.exists())
        self.assertTrue(old_live.exists(), "lock with a session json must stay")
        self.assertTrue(young.exists(), "orphan younger than a day must stay")

    # Risk: sweeping a lock a live hook holds reintroduces the fresh-inode race H1 prevents
    def test_T1_AC2_sweep_keeps_lock_held_by_another_process(self):
        held = self.lock("held", 25)
        child = subprocess.Popen(
            [sys.executable, "-c",
             "import fcntl,sys,time; f=open(sys.argv[1]); fcntl.flock(f,fcntl.LOCK_EX); "
             "print('locked',flush=True); time.sleep(30)", str(held)],
            stdout=subprocess.PIPE, text=True)
        try:
            self.assertEqual(child.stdout.readline().strip(), "locked")
            self.assertGreater(time.time() - held.stat().st_mtime, status.LOCK_MAX_AGE)
            status.sweep_locks(time.time())
            self.assertTrue(held.exists(), "held lock must not be swept")
        finally:
            child.kill()
            child.wait()
            child.stdout.close()
        status.sweep_locks(time.time())
        self.assertFalse(held.exists(), "once released, the orphan is swept")

    # Risk: a first-ever session start (no sessions/ yet) must not crash or create anything
    def test_T1_AC3_sweep_on_missing_dir_is_noop(self):
        self.assertFalse(self.sessions.exists())
        status.sweep_locks(time.time())
        self.assertFalse(self.sessions.exists())

    # Risk: session titles/cwds leak to other local users through world-readable files (H2)
    def test_T1_AC4_fresh_home_is_private(self):
        self.run.home.rmdir()  # truly fresh: hook must create NEXUS_HOME itself
        old = os.umask(0o000)  # wide-open umask: only explicit modes in the hook can yield 0700/0600
        try:
            self.run.fire("cortex", "UserPromptSubmit", {"session_id": "p1", "cwd": "/tmp", "prompt": "go"})
        finally:
            os.umask(old)
        self.assertEqual(self.mode(self.run.home), 0o700)
        self.assertEqual(self.mode(self.sessions), 0o700)
        self.assertEqual(self.mode(self.sessions / "p1.json"), 0o600)
        self.assertEqual(self.mode(self.sessions / ".p1.lock"), 0o600)

    # Risk: users upgrading from the old hook keep a world-readable 0755 sessions/ forever.
    # QA-003 decision: a pre-existing user-supplied NEXUS_HOME is never chmodded (it may be shared/intentional).
    def test_T1_AC5_existing_0755_sessions_tightened(self):
        self.sessions.mkdir()
        os.chmod(self.sessions, 0o755)
        os.chmod(self.run.home, 0o755)
        self.run.fire("copilot", "agentStop", {"sessionId": "p2", "cwd": "/tmp"})
        self.assertEqual(self.mode(self.sessions), 0o700)
        self.assertEqual(self.mode(self.run.home), 0o755, "QA-003: user-supplied NEXUS_HOME left as-is")

    # Risk: the default ~/.nexus created by the old hook stays 0755 and leaks the session listing
    def test_T1_AC5_default_home_is_tightened(self):
        with tempfile.TemporaryDirectory() as fake_home:
            nexus = Path(fake_home) / ".nexus"
            nexus.mkdir()
            os.chmod(nexus, 0o755)
            env = {k: v for k, v in self.run.env.items() if k != "NEXUS_HOME"}
            env["HOME"] = fake_home  # Path.home() resolves here; the real ~/.nexus is never touched
            r = subprocess.run([sys.executable, str(SCRIPT), "agentStop", "--agent", "copilot"],
                               input='{"sessionId": "d1", "cwd": "/tmp"}', capture_output=True,
                               text=True, env=env, timeout=20)
            self.assertEqual((r.returncode, r.stdout), (0, ""), r.stderr)
            self.assertTrue((nexus / "sessions" / "d1.json").exists(), "hook must have used $HOME/.nexus")
            self.assertEqual(self.mode(nexus), 0o700)

    # Risk (QA-004): sweep_locks is correct in isolation but never wired in, or runs on every event
    def test_T1_AC2_sweep_runs_on_session_start_only(self):
        orphan = self.lock("orphan", 48)
        self.run.fire("cortex", "UserPromptSubmit", {"session_id": "w1", "cwd": "/tmp", "prompt": "go"})
        self.assertTrue(orphan.exists(), "non-start events must not sweep")
        self.run.fire("cortex", "SessionStart", {"session_id": "w2", "cwd": "/tmp"})
        self.assertFalse(orphan.exists(), "SessionStart must sweep orphan locks")

    # Risk (QA-005): files left 0644 by the old hook keep leaking because O_CREAT mode only applies to new files
    def test_T1_AC4_preexisting_0644_lock_and_tmp_are_tightened(self):
        self.sessions.mkdir()
        lock, tmp = self.sessions / ".p3.lock", self.sessions / ".p3.tmp"
        for f in (lock, tmp):
            f.write_text("")
            os.chmod(f, 0o644)
        self.run.fire("cortex", "UserPromptSubmit", {"session_id": "p3", "cwd": "/tmp", "prompt": "go"})
        self.assertEqual(self.mode(lock), 0o600)
        self.assertEqual(self.mode(self.sessions / "p3.json"), 0o600)

    # Risk: a hook that prints or exits non-zero breaks or pollutes the agent session
    def test_T1_AC6_garbage_and_odd_states_stay_silent(self):
        cases = [("SessionStart", "\x00\xff garbage"), ("SessionStart", '{"session_id": 5}'),
                 ("SessionEnd", '{"session_id": "z"}'), ("SessionStart", '{"session_id": "z", "cwd": "/nonexistent"}')]
        self.lock("stale", 48)
        for event, stdin in cases:
            r = self.run.fire("cortex", event, None, stdin=stdin)
            self.assertEqual((r.returncode, r.stdout), (0, ""), stdin)
        # unreadable-as-dir sessions path: hook must still exit 0 silently
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "sessions").write_text("not a dir")
            r = subprocess.run([sys.executable, str(SCRIPT), "SessionStart", "--agent", "cortex"],
                               input='{"session_id": "q"}', capture_output=True, text=True,
                               env=dict(self.run.env, NEXUS_HOME=d), timeout=20)
            self.assertEqual((r.returncode, r.stdout), (0, ""))


class Pure(unittest.TestCase):
    def test_titles(self):
        self.assertEqual(status.title_from_prompt("  fix   the\nlogin  "), "fix the login")
        self.assertEqual(status.title_from_prompt("/plan"), "")
        self.assertEqual(status.title_from_prompt(None), "")
        long = status.title_from_prompt("x " * 100)
        self.assertEqual(len(long), status.TITLE_MAX)
        self.assertTrue(long.endswith("…"))

    def test_titles_redact_secrets(self):
        t = status.title_from_prompt("use token=abc123 and key sk_live_0123456789abcdefghijklmnopqrstuv")
        self.assertNotIn("abc123", t)
        self.assertNotIn("sk_live", t)

    def test_ticket_branch_becomes_title(self):
        with tempfile.TemporaryDirectory() as d:
            subprocess.run(["git", "-C", d, "init", "-q", "-b", "feat/zmcs-412-grower-login"], check=True)
            repo, branch, ticket = status.where(d)
            self.assertEqual((branch, ticket), ("feat/zmcs-412-grower-login", "ZMCS-412"))
            self.assertEqual(repo, Path(d).name)

    def test_cortex_permission_counts_copilot_does_not(self):
        p = {"tool_name": "Bash"}
        self.assertEqual(status.apply({"agent": "cortex", "state": "thinking"}, "permission", p, 1)["state"], "needs-you")
        self.assertEqual(status.apply({"agent": "copilot", "state": "thinking"}, "permission", p, 1)["state"], "thinking")

    def test_other_notifications_ignored(self):
        rec = status.apply({"state": "thinking"}, "notification", {"notification_type": "shell_completed"}, 1)
        self.assertEqual(rec["state"], "thinking")

    def test_first_sight_mid_turn_is_thinking(self):
        self.assertEqual(status.apply({}, "tool", {}, 1)["state"], "thinking")
        self.assertEqual(status.apply({}, "notification", {"notification_type": "shell_completed"}, 1)["state"], "idle")

    def test_generic_dev_tty_is_never_stored(self):
        # Cortex hooks see TTY=/dev/tty, which names no tab; a dead pid forces the env fallback.
        old = os.environ.get("TTY")
        try:
            os.environ["TTY"] = "/dev/tty"
            self.assertEqual(status.tty_name(999999), "")
            os.environ["TTY"] = "/dev/ttys021"
            self.assertEqual(status.tty_name(999999), "/dev/ttys021")
        finally:
            if old is None:
                os.environ.pop("TTY", None)
            else:
                os.environ["TTY"] = old

    def test_recoverable_error_mid_turn_keeps_state(self):
        err = {"error": {"message": "rate limited"}, "recoverable": True}
        self.assertEqual(status.apply({"state": "thinking"}, "error", err, 1)["state"], "thinking")
        fatal = dict(err, recoverable=False)
        rec = status.apply({"state": "thinking"}, "error", fatal, 1)
        self.assertEqual((rec["state"], rec["waitingFor"]), ("error", "rate limited"))


if __name__ == "__main__":
    unittest.main()
