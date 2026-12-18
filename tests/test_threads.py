import json
import os
import subprocess
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_family import A, B, HOOK, P, X, Home, store  # noqa: E402

import family_thread as threads  # noqa: E402

NOW = 1_800_000_000.0


def live(home, sid):
    (home / "sessions" / ("%s.json" % sid)).write_text(json.dumps({"sessionId": sid, "pid": os.getpid()}))


class Threads(Home):
    def setUp(self):
        super().setUp()
        live(self.home, A)
        live(self.home, B)

    def open(self, me=A, other=B):
        return threads.open_thread(me, other, now=NOW)["id"]

    def archived(self, tid):
        return self.home / "threads" / "_archive" / ("%s.json" % tid)


class Open(Threads):
    def test_AC1_open_creates_private_thread_between_two_sessions(self):
        record = threads.open_thread(A, B, now=NOW)
        self.assertRegex(record["id"], r"^t-[0-9a-f]{6}$")
        self.assertEqual(sorted(record["members"]), sorted([A, B]))
        path = self.home / "threads" / ("%s.json" % record["id"])
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)  # AC10
        self.assertEqual(path.parent.stat().st_mode & 0o777, 0o700)

    def test_AC1_open_refuses_self_bad_ids_and_duplicate_pair(self):
        for args in ((A, A), ("../x", B), (A, "a b")):
            with self.assertRaises(ValueError):
                threads.open_thread(*args, now=NOW)
        self.open()
        with self.assertRaises(ValueError):
            threads.open_thread(B, A, now=NOW)

    def test_AC1_open_refuses_a_fourth_open_thread_for_one_session(self):
        for other in (B, X, P):
            self.open(A, other)
        with self.assertRaises(ValueError):
            threads.open_thread(A, "extra-0001", now=NOW)

    def test_AC1_cli_open_resolves_a_title_and_rejects_a_group(self):
        code, out, _ = self.cli(A, "thread", "open", "Branch B")
        self.assertEqual(code, 0)
        self.assertRegex(out, r"t-[0-9a-f]{6}")
        code, _, err = self.cli(A, "thread", "open", "family")  # parent + sibling: more than one
        self.assertEqual(code, 2)
        self.assertIn("one session", err)


class Say(Threads):
    def test_AC2_say_sends_numbered_notes_to_the_other_side_only(self):
        tid = self.open()
        self.assertEqual(threads.say(tid, A, "first", now=NOW), 1)
        self.assertEqual(threads.say(tid, A, "second token=abc123", now=NOW), 2)
        got = store.unread(B)
        self.assertEqual([(n["kind"], n["thread"], n["seq"]) for n in got], [("thread", tid, 1), ("thread", tid, 2)])
        self.assertIn("[redacted]", got[1]["text"])
        self.assertEqual(store.unread(A), [])

    def test_AC2_say_refuses_outsiders_missing_and_empty(self):
        tid = self.open()
        for args in ((tid, X, "hi"), ("t-ffffff", A, "hi"), (tid, A, "   "), ("../x", A, "hi")):
            with self.assertRaises(ValueError):
                threads.say(*args, now=NOW)

    def test_AC2_log_keeps_the_last_200_messages(self):
        tid = self.open()
        for n in range(threads.LOG_MAX + 5):
            if n and n % threads.TURN_CAP == 0:
                threads.resume(tid, A)
            threads.say(tid, A if n % 2 == 0 else B, "m%d" % n, now=NOW)
        log = threads.load(tid)["log"]
        self.assertEqual(len(log), threads.LOG_MAX)
        self.assertEqual(log[-1]["text"], "m%d" % (threads.LOG_MAX + 4))


class Delivery(Threads):
    def test_AC3_hook_delivers_once_inside_the_fence(self):
        tid = self.open()
        threads.say(tid, A, "can you check the migration?", now=NOW)
        first = self.hook("userpromptsubmit", "cortex", B).stdout
        self.assertIn("Thread %s #1 from Branch A" % tid, first)
        self.assertIn(store.OPEN, first)
        self.assertEqual(self.hook("userpromptsubmit", "cortex", B).stdout, "")

    def test_AC3_forged_and_unknown_thread_notes_are_not_delivered(self):
        tid = self.open()
        store.send(B, X, "Other", "forged", kind="thread", extra={"thread": tid, "seq": 1})  # X is not a member
        store.send(B, A, "Branch A", "ghost", kind="thread", extra={"thread": "t-ffffff", "seq": 1})
        self.assertEqual(store.unread(B), [])
        self.assertEqual(self.hook("userpromptsubmit", "cortex", B).stdout, "")


class TurnCap(Threads):
    def test_AC4_say_pauses_at_the_cap_and_resume_clears_it(self):
        tid = self.open()
        for n in range(threads.TURN_CAP):
            threads.say(tid, A if n % 2 == 0 else B, "m", now=NOW)
        with self.assertRaisesRegex(ValueError, "paused"):
            threads.say(tid, A, "one more", now=NOW)
        for sid in (A, B):
            self.assertIn('"warn"', store.alerts_file(sid).read_text())
        threads.resume(tid, B)
        self.assertEqual(threads.say(tid, A, "again", now=NOW), threads.TURN_CAP + 1)
        self.assertNotIn('"warn"', store.alerts_file(A).read_text())


class Close(Threads):
    def test_AC5_close_archives_notifies_drops_unread_and_unlinks(self):
        tid = self.open()
        store.link(A, B)
        threads.say(tid, A, "pending", now=NOW)
        threads.close(tid, A, "agreed: ship it", now=NOW)
        self.assertFalse((self.home / "threads" / ("%s.json" % tid)).exists())
        record = json.loads(self.archived(tid).read_text())
        self.assertEqual((record["state"], record["resolution"]), ("closed", "agreed: ship it"))
        self.assertEqual(self.archived(tid).stat().st_mode & 0o777, 0o600)
        got = store.unread(B)
        self.assertEqual([n["kind"] for n in got], ["thread-close"])  # the pending message was dropped
        self.assertIn("closed by Branch A", store.note_line(got[0]))
        self.assertIn("agreed: ship it", store.note_line(got[0]))
        self.assertEqual((store.linked(A), store.linked(B)), ([], []))
        with self.assertRaises(ValueError):
            threads.say(tid, B, "late", now=NOW)

    def test_AC5_close_needs_a_resolution_and_a_participant(self):
        tid = self.open()
        for who, text in ((A, "  "), (X, "done")):
            with self.assertRaises(ValueError):
                threads.close(tid, who, text, now=NOW)
        self.assertTrue((self.home / "threads" / ("%s.json" % tid)).exists())

    def test_AC8_chip_while_open_and_gone_when_closed(self):
        tid = self.open()
        self.assertIn("Thread %s with Branch B" % tid, store.alerts_file(A).read_text())
        threads.close(tid, A, "done", now=NOW)
        self.assertNotIn("Thread", store.alerts_file(A).read_text() if store.alerts_file(A).exists() else "")


class Sweep(Threads):
    def test_AC6_idle_thread_is_auto_closed_with_a_resolution(self):
        tid = self.open()
        threads.sweep(now=NOW + threads.IDLE_S + 1)
        self.assertIn("auto-closed", json.loads(self.archived(tid).read_text())["resolution"])

    def test_AC6_thread_with_no_live_participant_is_auto_closed(self):
        tid = self.open()
        for sid in (A, B):
            (self.home / "sessions" / ("%s.json" % sid)).unlink()
        threads.sweep(now=NOW + 60)
        self.assertTrue(self.archived(tid).exists())

    def test_AC6_recent_thread_with_a_live_participant_stays(self):
        tid = self.open()
        (self.home / "sessions" / ("%s.json" % A + "")).unlink()
        threads.sweep(now=NOW + 60)
        self.assertTrue((self.home / "threads" / ("%s.json" % tid)).exists())

    def test_AC7_reaper_deletes_only_old_archived_threads_with_a_resolution(self):
        old, young, bare = self.open(A, B), self.open(A, X), self.open(A, P)
        for tid in (old, young, bare):
            threads.close(tid, A, "done", now=NOW)
        stripped = json.loads(self.archived(bare).read_text())
        stripped["resolution"] = ""
        self.archived(bare).write_text(json.dumps(stripped))
        stray = self.home / "threads" / "keep.json"
        stray.write_text("{}")
        os.utime(self.archived(young), None)
        later = NOW + threads.ARCHIVE_TTL_S + 10
        record = json.loads(self.archived(young).read_text())
        record["closedAt"] = int((later - 60) * 1000)
        self.archived(young).write_text(json.dumps(record))
        threads.sweep(now=later)
        self.assertFalse(self.archived(old).exists())
        self.assertTrue(self.archived(young).exists())
        self.assertTrue(self.archived(bare).exists())
        self.assertTrue(stray.exists())
        self.assertIn(old, (self.home / "threads" / "reaped.log").read_text())


class HookSweep(Threads):
    def test_AC9_hook_sweeps_at_most_once_per_interval(self):
        first = self.open(A, B)
        (self.home / "threads" / ("%s.json" % first)).write_text(
            json.dumps(dict(threads.load(first), updatedAt=int((time.time() - 2 * threads.IDLE_S) * 1000))))
        self.hook("userpromptsubmit", "cortex", A)
        self.assertTrue(self.archived(first).exists())
        second = self.open(A, X)
        (self.home / "threads" / ("%s.json" % second)).write_text(
            json.dumps(dict(threads.load(second), updatedAt=int((time.time() - 2 * threads.IDLE_S) * 1000))))
        self.hook("userpromptsubmit", "cortex", A)
        self.assertFalse(self.archived(second).exists())  # throttled

    def test_AC9_a_broken_thread_file_never_fails_the_hook(self):
        (self.home / "threads").mkdir(exist_ok=True)
        (self.home / "threads" / "t-badbad.json").write_text("{not json")
        result = self.hook("userpromptsubmit", "cortex", A)
        self.assertEqual((result.returncode, result.stdout), (0, ""))


class Wake(Threads):
    def prompt(self, sid, text):
        env = dict(os.environ, NEXUS_HOME=str(self.home))
        return subprocess.run([sys.executable, str(HOOK), "userpromptsubmit", "--agent", "cortex"],
                              input=json.dumps({"session_id": sid, "prompt": text}), capture_output=True, text=True, env=env, timeout=20)

    def test_AC11_open_defaults_to_wake_and_no_wake_turns_it_off(self):
        self.assertTrue(threads.open_thread(A, B, now=NOW)["wake"])
        self.assertFalse(threads.open_thread(A, X, now=NOW, wake=False)["wake"])
        code, out, _ = self.cli(A, "thread", "open", "Parent", "--no-wake")
        self.assertEqual(code, 0)
        self.assertFalse(threads.load(out.split()[-1])["wake"])

    def test_AC12_a_human_prompt_resets_the_turn_count_a_wake_prompt_does_not(self):
        tid = self.open()
        for n in range(threads.TURN_CAP):
            threads.say(tid, A if n % 2 == 0 else B, "m", now=NOW)
        self.prompt(B, "[nexus-wake %s] New message on this thread" % tid)
        self.assertEqual(threads.load(tid)["since"], threads.TURN_CAP)
        self.prompt(B, "")  # no text: unknown, so it cannot count as a human
        self.assertEqual(threads.load(tid)["since"], threads.TURN_CAP)
        self.prompt(B, "carry on please")
        self.assertEqual(threads.load(tid)["since"], 0)
        self.assertNotIn('"warn"', store.alerts_file(A).read_text())


class Cli(Threads):
    def test_cli_flow_open_say_show_close(self):
        code, out, _ = self.cli(A, "thread", "open", B, "hello")
        self.assertEqual(code, 0)
        tid = out.split()[-1]
        self.assertEqual(self.cli(A, "thread", "say", tid, "more")[0], 0)
        self.assertIn("more", self.cli(A, "thread", "show", tid)[1])
        self.assertIn(tid, self.cli(B, "thread", "list")[1])
        self.assertEqual(self.cli(B, "thread", "close", tid, "")[0], 2)
        self.assertEqual(self.cli(B, "thread", "close", tid, "all good")[0], 0)
        self.assertEqual(self.cli(A, "thread", "say", tid, "late")[0], 2)
        self.assertEqual(self.cli(A, "thread", "bogus")[0], 2)


if __name__ == "__main__":
    unittest.main()
