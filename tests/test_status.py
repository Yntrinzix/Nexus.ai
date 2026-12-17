import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "hooks" / "status.py"
FIXTURES = ROOT / "tests" / "fixtures"
LAUNCH_VARS = {"NEXUS_PREVIOUS_SESSION", "NEXUS_LINK_KIND", "NEXUS_SESSION_TITLE", "NEXUS_LAUNCH"}

spec = importlib.util.spec_from_file_location("status", SCRIPT)
status = importlib.util.module_from_spec(spec)
spec.loader.exec_module(status)


class HookRun:
    """Runs status.py exactly as an agent would, against a throwaway NEXUS_HOME."""

    def __init__(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        inherited = {k: v for k, v in os.environ.items() if k not in LAUNCH_VARS}  # a Nexus-launched shell sets these
        self.env = dict(inherited, NEXUS_HOME=str(self.home), NEXUS_TAB_TITLE="0")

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


class DeliveryWarning(unittest.TestCase):
    """status.py runs in every session, even one too old for the family hook, so it spots stuck notes."""

    def setUp(self):
        self.run = HookRun()

    def tearDown(self):
        self.run.tmp.cleanup()

    def alerts(self, sid):
        path = self.run.home / "alerts" / ("%s.json" % sid)
        return json.loads(path.read_text()) if path.exists() else {}

    def prompt(self, sid):
        r = self.run.fire("cortex", "UserPromptSubmit", {"session_id": sid, "prompt": "go", "cwd": "/tmp"})
        self.assertEqual((r.returncode, r.stdout), (0, ""))

    # Risk: the parent's card said "15 unread" for days while it read every note by hand.
    def test_notes_surviving_a_prompt_warn_on_the_card(self):
        sid = "c1a0f77c-3d41-420e-8dfa-ee39197d8efc"
        self.prompt(sid)
        inbox = self.run.home / "inbox" / sid
        inbox.mkdir(parents=True)
        (inbox / "0000000001000-branch-000a-abc123.json").write_text(
            json.dumps({"from": "branch-000a", "fromTitle": "B", "kind": "note", "text": "x", "at": 1000}))
        self.assertNotIn("delivery", self.alerts(sid))  # one prompt is not proof of anything
        self.prompt(sid)
        self.assertIn("Notes aren't reaching this session", self.alerts(sid)["delivery"][0]["text"])
        rec = self.run.record(sid)
        self.assertLess(rec["previousPromptAt"], rec["promptAt"] + 1)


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

    def test_subagent_events_never_make_a_session_or_touch_the_parent(self):
        parent = {"sessionId": "parent", "cwd": "/tmp"}
        self.run.fire("copilot", "sessionStart", parent)
        self.run.fire("copilot", "userPromptSubmitted", dict(parent, prompt="real work"))
        before = self.run.record("parent")
        sub = {"sessionId": "child", "cwd": "/tmp", "agentId": "child", "agentType": "explore", "parentAgentId": "parent"}
        for event in ["userPromptSubmitted", "postToolUse", "agentStop", "sessionEnd"]:
            self.run.fire("copilot", event, dict(sub, prompt="Review the last commit"))
        snake = {"session_id": "child2", "cwd": "/tmp", "agent_id": "child2", "parent_agent_id": "parent"}
        self.run.fire("copilot", "userPromptSubmitted", dict(snake, prompt="x"))
        self.assertIsNone(self.run.record("child"))
        self.assertIsNone(self.run.record("child2"))
        self.assertEqual(self.run.record("parent"), before)

    def test_unknown_event_is_ignored(self):
        r = self.run.fire("cortex", "Setup", {"session_id": "s1", "cwd": "/tmp"})
        self.assertEqual(r.returncode, 0)
        self.assertIsNone(self.run.record("s1"))

    def test_continued_session_records_its_parent_once(self):
        self.run.env["NEXUS_PREVIOUS_SESSION"] = "parent-1"
        self.run.env["NEXUS_SESSION_TITLE"] = "Activate Overlord Feature (cont.)"
        p = {"sessionId": "child-1", "cwd": "/tmp"}
        self.run.fire("copilot", "userPromptSubmitted", dict(p, prompt="go"))
        self.assertEqual(self.run.record("child-1")["previousSessionId"], "parent-1")
        self.assertEqual(self.run.record("child-1")["title"], "Activate Overlord Feature (cont.)")
        self.run.env["NEXUS_PREVIOUS_SESSION"] = "someone-else"  # later events never rewrite it
        self.run.fire("copilot", "agentStop", p)
        self.assertEqual(self.run.record("child-1")["previousSessionId"], "parent-1")

    def test_branch_is_marked_as_a_branch(self):
        self.run.env.update(NEXUS_PREVIOUS_SESSION="parent-1", NEXUS_LINK_KIND="branch")
        self.run.fire("copilot", "userPromptSubmitted", {"sessionId": "b-1", "cwd": "/tmp", "prompt": "go"})
        self.assertEqual(self.run.record("b-1")["linkKind"], "branch")
        self.run.env.pop("NEXUS_LINK_KIND")
        self.run.fire("copilot", "userPromptSubmitted", {"sessionId": "c-1", "cwd": "/tmp", "prompt": "go"})
        self.assertNotIn("linkKind", self.run.record("c-1"))

    def test_ac1_children_inheriting_the_launch_env_do_not_get_the_title_or_link(self):
        self.run.env.update(NEXUS_PREVIOUS_SESSION="parent-1", NEXUS_LINK_KIND="branch",
                            NEXUS_SESSION_TITLE="Nexus link (branch 3)", NEXUS_LAUNCH="abcdef0123456789")
        for sid in ("main-1", "child-1", "child-2"):
            self.run.fire("copilot", "userPromptSubmitted", {"sessionId": sid, "cwd": "/tmp", "prompt": "go"})
        main = self.run.record("main-1")
        self.assertEqual((main["title"], main["previousSessionId"], main["linkKind"]),
                         ("Nexus link (branch 3)", "parent-1", "branch"))
        for sid in ("child-1", "child-2"):
            child = self.run.record(sid)
            self.assertNotIn("previousSessionId", child)
            self.assertNotIn("linkKind", child)
            self.assertNotEqual(child["title"], "Nexus link (branch 3)")

    def test_samepid_a_codeless_launch_is_claimed_once_per_agent_process(self):
        self.run.env.update(NEXUS_PREVIOUS_SESSION="parent-1", NEXUS_LINK_KIND="branch", NEXUS_SESSION_TITLE="Linked")
        for sid in ("first", "after-new"):  # same agent pid: /new keeps the process and its inherited env
            self.run.fire("copilot", "userPromptSubmitted", {"sessionId": sid, "cwd": "/tmp", "prompt": "go"})
        self.assertEqual(self.run.record("first")["previousSessionId"], "parent-1")
        second = self.run.record("after-new")
        self.assertNotIn("previousSessionId", second)
        self.assertNotEqual(second["title"], "Linked")

    def test_samepid_a_session_recorded_before_the_fix_blocks_a_later_claim(self):
        self.run.fire("copilot", "userPromptSubmitted", {"sessionId": "old", "cwd": "/tmp", "prompt": "go"})  # no env: nothing claimed, no marker
        self.run.env.update(NEXUS_PREVIOUS_SESSION="parent-1", NEXUS_SESSION_TITLE="Linked")
        self.run.fire("copilot", "userPromptSubmitted", {"sessionId": "new", "cwd": "/tmp", "prompt": "go"})
        self.assertNotIn("previousSessionId", self.run.record("new"))

    def test_samepid_other_processes_still_claim(self):
        with mock.patch.object(status, "pid_has_other_record", return_value=False):
            with tempfile.TemporaryDirectory() as t, mock.patch.object(status, "CLAIMS", Path(t) / "claims"):
                self.assertTrue(status.claim_launch("", 111, "a"))
                self.assertFalse(status.claim_launch("", 111, "b"))
                self.assertTrue(status.claim_launch("", 222, "c"))

    def test_ac1_a_malformed_launch_code_claims_nothing(self):
        self.run.env.update(NEXUS_PREVIOUS_SESSION="parent-1", NEXUS_LAUNCH="../x")
        self.run.fire("copilot", "userPromptSubmitted", {"sessionId": "m-1", "cwd": "/tmp", "prompt": "go"})
        self.assertNotIn("previousSessionId", self.run.record("m-1"))

    def test_ac2_headless_runs_are_recognised_from_the_agent_command_line(self):
        for args in ("copilot -p hi", "copilot --allow-all -p hi", "copilot --prompt hi", "copilot --prompt=hi"):
            self.assertTrue(status.is_headless(args), args)
        for args in ("copilot", "copilot -i hi", "copilot --resume abc", "cortex hello -p-not-a-flag", ""):
            self.assertFalse(status.is_headless(args), args)

    def test_ac2_headless_records_are_marked(self):
        with mock.patch.object(status, "agent_args", return_value="copilot -p hi"):
            self.assertTrue(status.headless_pid(1234))
        with mock.patch.object(status, "agent_args", return_value="copilot -i hi"):
            self.assertFalse(status.headless_pid(1234))

    def test_bad_or_self_parent_is_ignored(self):
        for parent, sid in (("../x", "c2"), ("c3", "c3")):
            self.run.env["NEXUS_PREVIOUS_SESSION"] = parent
            self.run.fire("copilot", "userPromptSubmitted", {"sessionId": sid, "cwd": "/tmp", "prompt": "go"})
            self.assertNotIn("previousSessionId", self.run.record(sid))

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


class OwnedSessions(unittest.TestCase):
    def setUp(self):
        self.run = HookRun()
        self.payload = {"sessionId": "own-1", "cwd": "/tmp"}

    def tearDown(self):
        self.run.tmp.cleanup()

    def start(self):
        r = self.run.fire("copilot", "sessionStart", self.payload)
        self.assertEqual((r.returncode, r.stdout), (0, ""))
        return self.run.record("own-1")

    def test_AC_O1_valid_nexus_session_is_recorded(self):
        self.run.env["NEXUS_SESSION"] = "nx-0123abcd"
        self.assertEqual(self.start()["nexusSession"], "nx-0123abcd")

    def test_AC_O2_invalid_nexus_session_is_ignored(self):
        for bad in ["", "nx-123", "nx-0123ABCD", "nx-0123abcd\n", "nx-0123abcd; rm -rf /", "<b>x</b>", "x" * 500, "../nx-0123abcd"]:
            self.run.env["NEXUS_SESSION"] = bad
            self.run.tmp.cleanup()
            self.run = HookRun()
            self.run.env["NEXUS_SESSION"] = bad
            self.assertNotIn("nexusSession", self.start(), repr(bad))

    def test_AC_O3_owned_session_never_records_a_terminal_tab(self):
        self.run.env.update(NEXUS_SESSION="nx-0123abcd", TERM_SESSION_ID="w0t0p0:ABC", TTY="/dev/ttys009")
        rec = self.start()
        self.assertEqual((rec["tty"], rec["termSessionId"]), ("", ""))
        self.assertNotIn("innerTty", rec)

    def test_AC_O4_owned_start_skips_the_ancestor_walk(self):
        with mock.patch.dict(os.environ, {"NEXUS_SESSION": "nx-0123abcd"}), mock.patch.object(
            status, "ttys", side_effect=AssertionError("walked")
        ):
            self.assertEqual(status.session_ttys(1234), ("", ""))

    def test_AC_O5_unowned_start_still_walks(self):
        env = {k: v for k, v in os.environ.items() if k != "NEXUS_SESSION"}
        with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(
            status, "ttys", return_value=("/dev/ttys004", "/dev/ttys005")
        ) as walk:
            self.assertEqual(status.session_ttys(1234), ("/dev/ttys004", "/dev/ttys005"))
        walk.assert_called_once_with(1234)

    def test_AC_O5_invalid_env_does_not_skip_the_walk(self):
        with mock.patch.dict(os.environ, {"NEXUS_SESSION": "bogus"}), mock.patch.object(
            status, "ttys", return_value=("/dev/ttys004", "")
        ) as walk:
            status.session_ttys(1234)
        walk.assert_called_once_with(1234)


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

    def test_state_since_moves_only_when_the_state_changes(self):
        rec = status.apply({}, "prompt", {"prompt": "go"}, 100)
        self.assertEqual((rec["state"], rec["stateSince"]), ("thinking", 100))
        rec = status.apply(rec, "tool", {}, 200)  # tool calls mid-turn keep the clock
        self.assertEqual((rec["stateSince"], rec["updated"]), (100, 200))
        rec = status.apply(rec, "notification", {"notification_type": "permission_prompt"}, 300)
        self.assertEqual((rec["state"], rec["stateSince"], rec["needsYouSince"]), ("needs-you", 300, 300))
        rec = status.apply(rec, "tool", {}, 400)
        self.assertEqual((rec["state"], rec["stateSince"]), ("thinking", 400))
        rec = status.apply(rec, "prompt", {"prompt": "again"}, 500)  # thinking → thinking: same turn clock
        self.assertEqual(rec["stateSince"], 400)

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


def ps_table(rows):
    """Canned `ps -A -o pid=,ppid=,tty=` stdout from (pid, ppid, tty) rows."""
    return "".join("%5d %5d %s\n" % r for r in rows)


class TtyDetection(unittest.TestCase):
    """ttys(pid) must find the Terminal tab's device, not a wrapper's nested pty. ps is always canned."""

    def ps(self, out=None, exc=None):
        def fake(cmd, **kw):
            assert cmd[:2] == ["ps", "-A"], cmd  # only the single ps call is faked
            if exc:
                raise exc
            return subprocess.CompletedProcess(cmd, 0, stdout=out, stderr="")
        return mock.patch.object(status.subprocess, "run", side_effect=fake)

    def env_tty(self, value):
        env = {k: v for k, v in os.environ.items() if k != "TTY"}
        if value is not None:
            env["TTY"] = value
        return mock.patch.dict(os.environ, env, clear=True)

    NESTED = [
        (1, 0, "??"),
        (500, 1, "ttys026"),       # login
        (600, 500, "ttys026"),     # kiro-cli-term wrapper on the tab's pty
        (700, 600, "ttys027"),     # zsh on the nested pty
        (70076, 700, "ttys027"),   # agent
    ]

    # Risk: hook records the nested pty, so Nexus can't focus/title the tab (the original bug).
    # Revert-proof: the old agent-pid-only lookup returned the agent's own tty, /dev/ttys027, for this tree.
    def test_TTY_nested_pty_returns_outer_tab_and_inner(self):
        with self.ps(ps_table(self.NESTED)):
            self.assertEqual(status.ttys(70076), ("/dev/ttys026", "/dev/ttys027"))
            self.assertEqual(status.tty_name(70076), "/dev/ttys026")

    # Risk: a plain tab gets a spurious innerTty or a different tty than it really has.
    def test_TTY_plain_tab_outer_equals_inner(self):
        rows = [(1, 0, "??"), (500, 1, "ttys021"), (700, 500, "ttys021"), (800, 700, "ttys021")]
        with self.ps(ps_table(rows)):
            self.assertEqual(status.ttys(800), ("/dev/ttys021", "/dev/ttys021"))

    # Risk: tmux/screen server ('??') above the pane wipes the tty to '' or picks a detached ancestor.
    def test_TTY_detached_ancestors_are_skipped(self):
        rows = [(1, 0, "??"), (300, 1, "??"), (310, 300, "-"), (400, 310, "ttys030"), (410, 400, "ttys030")]
        with self.ps(ps_table(rows)):
            self.assertEqual(status.ttys(410), ("/dev/ttys030", "/dev/ttys030"))

    # Risk: a ppid cycle or very deep tree hangs the hook and stalls the agent.
    def test_TTY_walk_is_bounded_on_cycle_and_deep_chain(self):
        cycle = [(10, 11, "ttys005"), (11, 10, "ttys005")]
        with self.ps(ps_table(cycle)):
            self.assertEqual(status.ttys(10), ("/dev/ttys005", "/dev/ttys005"))
        # 40-deep chain: outermost tty is far beyond 12 hops, so the walk must stop before reaching it
        deep = [(1, 0, "??"), (100, 1, "ttys001")] + [(100 + i, 100 + i - 1, "ttys009") for i in range(1, 40)]
        with self.ps(ps_table(deep)):
            outer, inner = status.ttys(139)
        self.assertEqual((outer, inner), ("/dev/ttys009", "/dev/ttys009"))

    # Risk: ps failing raises out of the hook or records junk instead of using $TTY.
    def test_TTY_ps_failure_falls_back_to_env(self):
        for kw in ({"exc": OSError("no ps")}, {"exc": subprocess.TimeoutExpired("ps", 3)}, {"out": "garbage line\nx y z\n"}):
            with self.subTest(**{k: repr(v) for k, v in kw.items()}), self.ps(**kw):
                with self.env_tty("/dev/ttys044"):
                    self.assertEqual(status.ttys(70076), ("/dev/ttys044", "/dev/ttys044"))
                with self.env_tty("/dev/tty"):  # Cortex hooks only see the generic device
                    self.assertEqual(status.ttys(70076), ("", ""))
                with self.env_tty(None):
                    self.assertEqual(status.ttys(70076), ("", ""))

    # Risk: pid missing from ps output (exited) yields '' instead of the env fallback.
    def test_TTY_unknown_pid_falls_back_to_env(self):
        with self.ps(ps_table(self.NESTED)), self.env_tty("/dev/ttys050"):
            self.assertEqual(status.ttys(99999), ("/dev/ttys050", "/dev/ttys050"))

    def run_main(self, rows):
        with tempfile.TemporaryDirectory() as d, self.ps(ps_table(rows)), \
                mock.patch.object(status, "HOME", Path(d)), mock.patch.object(status, "SESSIONS", Path(d) / "sessions"), \
                mock.patch.object(status, "agent_pid", return_value=rows[-1][0]), \
                mock.patch.object(status, "where", return_value=("nexus", "", "")), \
                mock.patch.object(sys, "stdin", io.StringIO(json.dumps({"sessionId": "tty-1", "cwd": d}))), \
                mock.patch.dict(os.environ, {"NEXUS_TAB_TITLE": "0"}):
            status.main(["sessionStart", "--agent", "cortex"])
            return json.loads((Path(d) / "sessions" / "tty-1.json").read_text())

    # Risk: the session file Nexus reads still carries the nested pty as tty.
    def test_TTY_main_writes_outer_tty_and_inner_when_nested(self):
        rec = self.run_main(self.NESTED)
        self.assertEqual((rec["tty"], rec.get("innerTty")), ("/dev/ttys026", "/dev/ttys027"))

    # Risk (QA round 2): a resumed session keeps its first pid, so collision checks think it closed.
    def test_TTY_resume_refreshes_pid_and_tty(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(status, "HOME", Path(d)), \
                mock.patch.object(status, "SESSIONS", Path(d) / "sessions"), \
                mock.patch.object(status, "where", return_value=("nexus", "", "")), \
                mock.patch.dict(os.environ, {"NEXUS_TAB_TITLE": "0"}):
            for pid, tty in ((800, "ttys021"), (900, "ttys030")):
                rows = [(1, 0, "??"), (pid - 300, 1, tty), (pid, pid - 300, tty)]
                with self.ps(ps_table(rows)), mock.patch.object(status, "agent_pid", return_value=pid), \
                        mock.patch.object(sys, "stdin", io.StringIO(json.dumps({"sessionId": "re-1", "cwd": d}))):
                    status.main(["sessionStart", "--agent", "cortex"])
            rec = json.loads((Path(d) / "sessions" / "re-1.json").read_text())
        self.assertEqual((rec["pid"], rec["tty"]), (900, "/dev/ttys030"))

    # Risk: plain tabs grow a redundant innerTty field consumers may misread.
    def test_TTY_main_plain_tab_has_no_inner_tty(self):
        rec = self.run_main([(1, 0, "??"), (500, 1, "ttys021"), (800, 500, "ttys021")])
        self.assertEqual(rec["tty"], "/dev/ttys021")
        self.assertNotIn("innerTty", rec)





class DocFreshness(unittest.TestCase):
    """A save counts only when a ~/.ai file the tool event names changed just now."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.old_ai = status.AI
        status.AI = Path(self.tmp.name).resolve()
        self.addCleanup(setattr, status, "AI", self.old_ai)
        (status.AI / "Knowledge" / "projects").mkdir(parents=True)
        (status.AI / "Tickets" / "Z" / "X-1").mkdir(parents=True)
        self.k = status.AI / "Knowledge" / "projects" / "a.md"
        self.t = status.AI / "Tickets" / "Z" / "X-1" / "progress.md"
        self.k.write_text("k")
        self.t.write_text("t")
        self.now = int(time.time() * 1000)

    def edit(self, path, tool="edit"):
        return {"tool_name": tool, "tool_input": {"file_path": str(path)}}

    def test_write_tools_stamp_their_area(self):
        self.assertEqual(status.doc_stamps(self.edit(self.k), self.now), {"knowledgeSavedAt": self.now})
        self.assertEqual(status.doc_stamps(self.edit(self.t), self.now), {"docsUpdatedAt": self.now})

    def test_reading_an_old_file_never_counts(self):
        old = time.time() - 600
        os.utime(self.k, (old, old))
        self.assertEqual(status.doc_stamps(self.edit(self.k, "read"), self.now), {})

    def test_shell_command_counts_only_paths_that_changed(self):
        old = time.time() - 600
        os.utime(self.t, (old, old))
        cmd = "cat >> %s <<EOF\nx\nEOF\ngrep -n state %s" % (self.k, self.t)
        p = {"tool_name": "bash", "tool_input": {"command": cmd}}
        self.assertEqual(status.doc_stamps(p, self.now), {"knowledgeSavedAt": self.now})

    def test_copilot_string_tool_args_and_brain_mcp(self):
        p = {"toolName": "bash", "toolArgs": json.dumps({"command": "echo x > %s" % self.t})}
        self.assertEqual(status.doc_stamps(p, self.now), {"docsUpdatedAt": self.now})
        self.assertEqual(status.doc_stamps({"toolName": "brain-knowledge_add"}, self.now), {"knowledgeSavedAt": self.now})

    def test_outside_ai_and_missing_files_are_ignored(self):
        other = Path(self.tmp.name) / "elsewhere.md"
        other.write_text("x")
        self.assertEqual(status.doc_stamps(self.edit(other), self.now), {})
        self.assertEqual(status.doc_stamps(self.edit(status.AI / "Knowledge" / "gone.md"), self.now), {})
        self.assertEqual(status.doc_stamps({"tool_input": "not json"}, self.now), {})


    def test_doc_touches_split_writes_from_reads_and_skip_non_md(self):
        old = time.time() - 600
        os.utime(self.t, (old, old))
        (status.AI / "Knowledge" / "notes.txt").write_text("x")
        cmd = "cat >> %s <<EOF\nx\nEOF; grep -n state %s; cat %s" % (self.k, self.t, status.AI / "Knowledge" / "notes.txt")
        touches = status.doc_touches({"tool_name": "bash", "tool_input": {"command": cmd}}, self.now)
        self.assertEqual(touches, [(str(self.k), "wrote"), (str(self.t), "read")])

    def test_remember_docs_keeps_newest_first_and_never_downgrades_a_write(self):
        docs = status.remember_docs([], [("/a.md", "wrote"), ("/b.md", "read")], 1)
        docs = status.remember_docs(docs, [("/a.md", "read")], 2)
        self.assertEqual([(d["path"], d["kind"], d["at"]) for d in docs], [("/a.md", "wrote", 2), ("/b.md", "read", 1)])
        many = status.remember_docs([], [("/%d.md" % i, "read") for i in range(60)], 3)
        self.assertEqual(len(many), status.DOCS_MAX)
        self.assertEqual(status.remember_docs([{"bad": 1}, "x"], [], 4), [])


if __name__ == "__main__":
    unittest.main()
