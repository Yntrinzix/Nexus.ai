import importlib.util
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
sys.path.insert(0, str(ROOT / "hooks"))
import family_store as store  # noqa: E402

spec = importlib.util.spec_from_file_location("family_collide", ROOT / "hooks" / "family_collide.py")
collide = importlib.util.module_from_spec(spec)
spec.loader.exec_module(collide)

A, B, C = "sess-000a", "sess-000b", "sess-000c"
NOW = 1_800_000_000.0


def git_repo(path):
    path.mkdir(parents=True)
    subprocess.run(["git", "init", "-q", str(path)], check=True)
    return Path(os.path.realpath(str(path)))


class Collide(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.home = base / "home"
        (self.home / "sessions").mkdir(parents=True)
        self.env = mock.patch.dict(os.environ, {"NEXUS_HOME": str(self.home)})
        self.env.start()
        self.repo = git_repo(base / "repo")
        self.other = git_repo(base / "worktree")
        self.live = {A, B, C}
        self.alive = mock.patch.object(collide, "alive", lambda pid: str(pid) in self.live)
        self.alive.start()
        for sid in (A, B, C):
            self.session(sid, cwd=str(base))

    def tearDown(self):
        self.alive.stop()
        self.env.stop()
        self.tmp.cleanup()

    def session(self, sid, cwd):
        rec = {"sessionId": sid, "pid": sid, "title": "Title %s" % sid[-1], "cwd": cwd, "updated": int(NOW * 1000)}
        (self.home / "sessions" / ("%s.json" % sid)).write_text(json.dumps(rec))

    def edit(self, sid, path, cwd=None, at=NOW, tool="Edit"):
        payload = {"tool_name": tool, "tool_input": {"file_path": str(path)}, "cwd": str(cwd or self.repo)}
        return collide.on_tool(sid, payload, now=at)

    def chips(self, sid):
        return store._json(store.alerts_file(sid), {}).get("collisions", [])

    def test_same_file_same_checkout_warns_both(self):
        self.assertEqual(self.edit(A, self.repo / "main.ts"), [])
        lines = self.edit(B, self.repo / "main.ts", at=NOW + 180)
        self.assertEqual(lines, ["⚠ main.ts was also edited by Title a (sess-000) 3m ago"])
        self.assertEqual(self.chips(A)[0]["level"], "warn")
        self.assertIn("Title b", self.chips(A)[0]["text"])
        self.assertEqual(self.chips(B)[0]["level"], "warn")

    def test_same_file_different_checkout_is_not_a_collision(self):
        self.edit(A, self.repo / "main.ts")
        self.assertEqual(self.edit(B, self.other / "main.ts"), [])
        self.assertEqual(self.chips(A), [])
        self.assertEqual(self.chips(B), [])

    def test_closed_session_does_not_count(self):
        self.edit(A, self.repo / "main.ts")
        self.live.discard(A)
        self.assertEqual(self.edit(B, self.repo / "main.ts"), [])
        self.assertEqual(self.chips(B), [])

    def test_no_output_without_overlap(self):
        self.assertEqual(self.edit(A, self.repo / "a.ts"), [])
        self.assertEqual(collide.on_tool(B, {"tool_input": {"command": "ls"}}, now=NOW), [])
        self.assertFalse(store.alerts_file(B).exists())

    def test_relative_and_absolute_paths_match(self):
        (self.repo / "src").mkdir()
        self.edit(A, self.repo / "src" / "x.ts")
        lines = self.edit(B, "x.ts", cwd=self.repo / "src")
        self.assertEqual(len(lines), 1)
        self.assertIn("src/x.ts", lines[0])

    def test_shared_checkout_is_a_soft_info(self):
        self.edit(A, self.repo / "a.ts")
        self.assertEqual(self.edit(B, self.repo / "b.ts"), [])
        self.assertEqual(self.chips(B), [{"level": "info", "text": "shares this checkout with Title a (sess-000), use a worktree"}])
        self.assertEqual(self.chips(A)[0]["level"], "info")

    def test_cwd_in_checkout_counts_as_sharing(self):
        self.session(C, cwd=str(self.repo))
        self.edit(A, self.repo / "a.ts")
        self.assertTrue(any("Title c" in c["text"] for c in self.chips(A)))

    def test_alerts_clear_when_other_session_closes(self):
        self.edit(A, self.repo / "main.ts")
        self.edit(B, self.repo / "main.ts")
        self.assertTrue(self.chips(A))
        self.live.discard(B)
        collide.on_tool(A, {"tool_input": {"command": "ls"}}, now=NOW + 60)
        self.assertEqual(self.chips(A), [])

    def test_writes_file_private_and_capped(self):
        for i in range(collide.WRITES_MAX + 20):
            self.edit(A, self.repo / ("f%d.ts" % i))
        path = collide.writes_file(A)
        self.assertEqual(len(json.loads(path.read_text())), collide.WRITES_MAX)
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)

    def test_outside_a_repo_is_silent(self):
        self.assertEqual(self.edit(A, Path(self.tmp.name) / "loose.txt"), [])
        self.assertFalse(collide.writes_file(A).exists())

    def test_new_file_in_new_folder_resolves(self):
        self.edit(A, self.repo / "new" / "deep" / "f.ts")
        self.assertEqual(len(self.edit(B, self.repo / "new" / "deep" / "f.ts")), 1)

    def test_listed_as_family_provider(self):
        self.assertIn("collide", __import__("family").PROVIDERS)
        self.assertTrue(callable(collide.PROVIDES["tool"]))


class QaRound2(Collide):
    def test_reads_greps_and_folders_never_count(self):
        f = self.repo / "README.md"
        f.write_text("x")
        for tool in ("Read", "Grep", "Glob", "view"):
            self.assertEqual(self.edit(A, f, tool=tool), [], tool)
            self.assertEqual(self.edit(B, f, tool=tool), [], tool)
        self.assertEqual(self.edit(A, self.repo, tool="Write"), [])  # a folder, not a file
        self.assertEqual(self.chips(A), [])

    def test_copilot_and_mcp_write_tool_names_count(self):
        f = self.repo / "a.py"
        self.edit(A, f, tool="str_replace_editor")
        self.assertTrue(self.edit(B, f, tool="mcp__fs__write"))

    def test_warning_is_paid_for_once_per_new_edit(self):
        f = self.repo / "main.ts"
        self.edit(A, f)
        self.assertEqual(len(self.edit(B, f, at=NOW + 60)), 1)
        self.assertEqual(self.edit(B, f, at=NOW + 120), [])  # same overlap, already told
        self.edit(A, f, at=NOW + 180)  # A edits again: that is news
        self.assertEqual(len(self.edit(B, f, at=NOW + 240)), 1)

    def test_old_edits_age_out(self):
        f = self.repo / "old.ts"
        self.edit(A, f)
        self.assertEqual(self.edit(B, f, at=NOW + collide.WINDOW_MS / 1000 + 5), [])

    def test_shared_checkout_shows_on_a_session_that_has_not_edited(self):
        self.session(B, cwd=str(self.repo))
        self.edit(A, self.repo / "x.ts")
        self.assertIn("shares this checkout", json.dumps(self.chips(B)))

    def test_stale_record_with_a_reused_pid_is_not_live(self):
        rec = json.loads((self.home / "sessions" / ("%s.json" % B)).read_text())
        rec["updated"] = int(NOW * 1000) - collide.STALE_MS - 1
        (self.home / "sessions" / ("%s.json" % B)).write_text(json.dumps(rec))
        self.assertNotIn(B, collide.live_sessions(int(NOW * 1000)))

    def test_dotdot_named_file_is_inside_the_repo(self):
        self.assertEqual(collide.toplevel(self.repo / "..foo")[1], "..foo")


if __name__ == "__main__":
    unittest.main()
