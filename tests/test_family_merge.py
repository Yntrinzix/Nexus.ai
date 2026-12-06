import importlib.machinery
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "hooks"))
import family_merge as merge  # noqa: E402
import family_store as store  # noqa: E402

loader = importlib.machinery.SourceFileLoader("nexus_fork_merge", str(ROOT / "bin" / "nexus-fork"))
spec = importlib.util.spec_from_loader("nexus_fork_merge", loader)
fork = importlib.util.module_from_spec(spec)
loader.exec_module(fork)

P, A, B, X = "parent-0001", "branch-000a", "branch-000b", "other-0000x"
MIN = 60 * 1000


class Home(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        self.env = mock.patch.dict(os.environ, {"NEXUS_HOME": str(self.home)})
        self.env.start()
        (self.home / "sessions").mkdir()
        ledger = {
            P: {"agent": "cortex", "title": "Parent", "cwd": "/tmp"},
            A: {"agent": "cortex", "title": "Branch A", "cwd": "/tmp", "parentId": P, "kind": "branch"},
            B: {"agent": "cortex", "title": "Branch B", "cwd": "/tmp", "parentId": P, "kind": "branch"},
            X: {"agent": "cortex", "title": "Other", "cwd": "/tmp"},
        }
        (self.home / "lineage.json").write_text(json.dumps(ledger))

    def tearDown(self):
        self.env.stop()
        self.tmp.cleanup()

    def session(self, sid, **rec):
        (self.home / "sessions" / ("%s.json" % sid)).write_text(json.dumps(dict({"sessionId": sid}, **rec)))

    def merge_alert(self, sid):
        return store._json(store.alerts_file(sid), {}).get("merge")

    def report(self, me, text, cwd="/tmp"):
        rec = {"agent": "cortex", "sessionId": me, "cwd": cwd, "title": "Branch A" if me == A else "Branch B"}
        with mock.patch.object(fork, "find_session", return_value=rec), redirect_stdout(io.StringIO()), \
                redirect_stderr(io.StringIO()):
            return fork.main(["report", text])


class Nudge(Home):
    def test_nudge_only_with_unread_reports(self):
        self.assertEqual(merge.prompt(P, {}), [])
        store.send(P, A, "Branch A", "done A", kind="report")
        self.assertEqual(merge.prompt(P, {}), ["1 branch reported back. Its note is below."])
        store.send(P, B, "Branch B", "done B", kind="report")
        self.assertEqual(merge.prompt(P, {}), ["2 branches reported back. Their notes are below."])

    def test_silent_for_plain_notes_and_after_delivery(self):
        store.send(P, A, "Branch A", "just a note", kind="note")
        store.send(P, X, "Other", "not my branch", kind="report")
        self.assertEqual(merge.prompt(P, {}), [])
        store.send(P, A, "Branch A", "done", kind="report")
        store.take(P)
        self.assertEqual(merge.prompt(P, {}), [])

    def test_branch_itself_gets_no_nudge(self):
        store.send(A, B, "Branch B", "sibling report", kind="report")
        self.assertEqual(merge.prompt(A, {}), [])


class Idle(Home):
    def test_alert_set_then_cleared_by_report(self):
        now = 10_000 * MIN
        self.session(A, state="done", stateSince=now - 20 * MIN, cwd="/tmp")
        self.session(B, state="done", stateSince=now - 2 * MIN, cwd="/tmp")  # not idle long enough
        self.assertEqual(merge.prompt(P, {}, now=now / 1000), [])  # never agent text
        self.assertEqual(self.merge_alert(A), [{"level": "warn", "text": "hasn't reported back to Parent"}])
        self.assertIsNone(self.merge_alert(B))
        self.assertEqual(self.report(A, "all done"), 0)
        self.assertIsNone(self.merge_alert(A))
        merge.prompt(P, {}, now=now / 1000)
        self.assertIsNone(self.merge_alert(A))

    def test_thinking_branch_not_flagged_and_alert_clears_when_it_works_again(self):
        now = 10_000 * MIN
        self.session(A, state="done", stateSince=now - 30 * MIN, cwd="/tmp")
        merge.prompt(P, {}, now=now / 1000)
        self.assertTrue(self.merge_alert(A))
        merge.prompt(A, {}, now=now / 1000)  # the branch got a new prompt
        self.assertIsNone(self.merge_alert(A))
        self.session(A, state="thinking", stateSince=now - 30 * MIN, cwd="/tmp")
        merge.prompt(P, {}, now=now / 1000)
        self.assertIsNone(self.merge_alert(A))

    def test_report_sent_by_any_path_counts(self):
        now = 10_000 * MIN
        self.session(A, state="done", stateSince=now - 30 * MIN)
        store.send(P, A, "Branch A", "done", kind="report")
        store.take(P)  # already delivered to the parent
        merge.prompt(P, {}, now=now / 1000)
        self.assertIsNone(self.merge_alert(A))


class ReportBody(Home):
    def git_repo(self):
        repo = Path(self.tmp.name) / "repo"
        repo.mkdir()
        run = lambda *a: subprocess.run(["git", "-C", str(repo), *a], check=True, capture_output=True)  # noqa: E731
        run("init", "-q")
        run("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "start")
        return repo, run

    def test_report_has_title_and_changed_files(self):
        repo, run = self.git_repo()
        self.session(A, cwd=str(repo))
        merge.prompt(A, {})  # first prompt records the start commit
        (repo / "a.py").write_text("x")
        run("add", "a.py")
        run("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "a")
        (repo / "b.txt").write_text("y")  # untracked counts too
        self.assertEqual(self.report(A, "built it", cwd=str(repo)), 0)
        text = store.unread(P)[0]["text"]
        self.assertEqual(text.splitlines(), ["Branch: Branch A", "built it", "Files changed: a.py, b.txt"])

    def test_start_commit_never_moves(self):
        repo, run = self.git_repo()
        self.session(A, cwd=str(repo))
        merge.prompt(A, {})
        first = merge.load(A)["startCommit"]
        run("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "more")
        merge.prompt(A, {})
        self.assertEqual(merge.load(A)["startCommit"], first)

    def test_no_start_commit_means_no_files_line(self):
        self.assertEqual(merge.report_text(A, "Branch A", "summary"), "Branch: Branch A\nsummary")

    def test_still_capped_with_long_summary_and_many_files(self):
        files = ["dir/file_%03d.py" % i for i in range(200)]
        with mock.patch.object(merge, "changed_files", return_value=files):
            text = merge.report_text(A, "Branch A", "word " * 1000)
        self.assertLessEqual(len(store.clean(text)), store.NOTE_MAX)
        self.assertIn("(+180 more)", text)
        self.assertTrue(text.startswith("Branch: Branch A\n"))

    def test_hook_end_to_end(self):
        store.send(P, A, "Branch A", "done", kind="report")
        env = dict(os.environ, NEXUS_HOME=str(self.home))
        out = subprocess.run([sys.executable, str(ROOT / "hooks" / "family.py"), "UserPromptSubmit", "--agent", "cortex"],
                             input=json.dumps({"session_id": P}), capture_output=True, text=True, env=env, timeout=20).stdout
        lines = [l for l in out.splitlines() if l.startswith("- ")]
        self.assertEqual(lines[0], "- 1 branch reported back. Its note is below.")
        self.assertTrue(lines[1].startswith("- Report from Branch A"))


if __name__ == "__main__":
    unittest.main()
