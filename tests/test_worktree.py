import importlib.machinery
import importlib.util
import io
import os
import subprocess
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "bin" / "nexus-worktree"

loader = importlib.machinery.SourceFileLoader("nexus_worktree", str(SCRIPT))
spec = importlib.util.spec_from_loader("nexus_worktree", loader)
wt = importlib.util.module_from_spec(spec)
loader.exec_module(wt)

fork_loader = importlib.machinery.SourceFileLoader("nexus_fork_wt", str(ROOT / "bin" / "nexus-fork"))
fork_spec = importlib.util.spec_from_loader("nexus_fork_wt", fork_loader)
fork = importlib.util.module_from_spec(fork_spec)
fork_loader.exec_module(fork)

SID = "c1a0f77c-3d41-420e-8dfa-ee39197d8efc"
AT = "2026-12-04T04:34:28.675Z"
GIT_ENV = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"}


def sh(cwd, *args):
    return subprocess.run(["git", "-C", str(cwd), *args], check=True, capture_output=True, text=True,
                          env={**os.environ, **GIT_ENV}).stdout.strip()


class Sandbox(unittest.TestCase):
    """A real repo `myrepo` with one commit, and a private worktree root."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(os.path.realpath(self.tmp.name))
        self.repo = base / "myrepo"
        self.root = base / "Worktrees"
        (self.repo / "sub").mkdir(parents=True)
        sh(self.repo, "init", "-q", "-b", "main")
        (self.repo / "sub" / "a.txt").write_text("one\n")
        sh(self.repo, "add", ".")
        sh(self.repo, "commit", "-q", "-m", "first")
        self.env = mock.patch.dict(os.environ, {"NEXUS_WORKTREES": str(self.root), **GIT_ENV})
        self.env.start()

    def tearDown(self):
        self.env.stop()
        self.tmp.cleanup()

    def run_main(self, *args):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = wt.main(list(args))
        return code, out.getvalue().strip(), err.getvalue()


class Worktree(Sandbox):
    # Risk: two branches share a checkout again, which is the bug this exists to stop.
    def test_creates_worktree_from_head_on_its_own_branch(self):
        code, out, err = self.run_main(str(self.repo), "auth-branch-2")
        dest = self.root / "myrepo" / "nexus" / "auth-branch-2"
        self.assertEqual((code, out), (0, str(dest)))
        self.assertEqual(sh(dest, "rev-parse", "--abbrev-ref", "HEAD"), "nexus/auth-branch-2")
        self.assertEqual(sh(dest, "rev-parse", "HEAD"), sh(self.repo, "rev-parse", "HEAD"))
        self.assertEqual(sh(self.repo, "rev-parse", "--abbrev-ref", "HEAD"), "main")  # parent untouched
        self.assertNotIn("uncommitted", err)

    # Risk: Archangel thinks his unsaved edits came along; they did not.
    def test_uncommitted_changes_warned_and_not_copied(self):
        (self.repo / "sub" / "a.txt").write_text("edited\n")
        (self.repo / "new.txt").write_text("x\n")
        _, out, err = self.run_main(str(self.repo), "dirty")
        self.assertIn("2 uncommitted file(s)", err)
        self.assertEqual((Path(out) / "sub" / "a.txt").read_text(), "one\n")
        self.assertFalse((Path(out) / "new.txt").exists())
        self.assertEqual((self.repo / "sub" / "a.txt").read_text(), "edited\n")

    def test_taken_names_get_a_number(self):
        first = self.run_main(str(self.repo), "same")[1]
        second = self.run_main(str(self.repo), "same")[1]
        sh(self.repo, "branch", "nexus/same-3")  # a branch with no folder still counts as taken
        third = self.run_main(str(self.repo), "same")[1]
        self.assertEqual([Path(p).name for p in (first, second, third)], ["same", "same-2", "same-4"])

    def test_keeps_the_subfolder(self):
        _, out, _ = self.run_main(str(self.repo / "sub"), "deep")
        self.assertEqual(out, str(self.root / "myrepo" / "nexus" / "deep" / "sub"))

    # Risk: a branch of a branch nests under the worktree's folder name instead of the repo's.
    def test_branch_of_a_worktree_files_under_the_main_repo(self):
        first = self.run_main(str(self.repo), "one")[1]
        _, out, _ = self.run_main(first, "two")
        self.assertEqual(out, str(self.root / "myrepo" / "nexus" / "two"))

    def test_outside_git_prints_cwd_and_makes_nothing(self):
        plain = Path(self.tmp.name) / "plain"
        plain.mkdir()
        self.assertEqual(self.run_main(str(plain), "x")[1], str(plain))
        self.assertFalse(self.root.exists())

    def test_repo_with_no_commits_prints_cwd(self):
        empty = Path(self.tmp.name) / "empty"
        empty.mkdir()
        sh(empty, "init", "-q")
        self.assertEqual(self.run_main(str(empty), "x")[1], str(empty))

    def test_git_failure_falls_back_to_cwd(self):
        self.root.mkdir()
        (self.root / "myrepo").write_text("a file where the folder should go")
        code, out, err = self.run_main(str(self.repo), "x")
        self.assertEqual((code, out), (0, str(self.repo)))
        self.assertIn("failed", err)

    # Risk: a crafted slug escapes the worktree root or becomes a git option.
    def test_unsafe_slugs_rejected(self):
        for slug in ("../escape", "-b", "a/b", "", "A", "x" * 41, "$(id)"):
            with self.subTest(slug=slug):
                self.assertEqual(self.run_main(str(self.repo), slug)[1], str(self.repo))
        self.assertFalse(self.root.exists())

    def test_never_removes_a_worktree(self):
        source = SCRIPT.read_text()
        self.assertNotIn('"remove"', source)
        self.assertNotIn('"prune"', source)


class Slug(unittest.TestCase):
    def test_slugs_are_safe_for_the_helper(self):
        for name, parent in [("Nexus Enhancement (branch 2)", SID), ("Bob's \"MCS27-18\" $(id) (branch 2)", SID),
                             ("((( )))", "ABCDEF12-0000"), ("é" * 60, SID), ("x" * 80, SID)]:
            with self.subTest(name=name):
                self.assertRegex(fork.worktree_slug(name, parent), wt.SLUG.pattern)

    def test_examples(self):
        self.assertEqual(fork.worktree_slug("Nexus Enhancement (branch 2)", SID), "nexus-enhancement-branch-2")
        self.assertEqual(fork.worktree_slug("((( )))", "ABCDEF12-0000"), "abcdef12")


class EndToEnd(Sandbox):
    """Runs the exact command a card button types, with a fake agent, through a real shell."""

    def command_cwd(self, worktree, helper=True):
        home = Path(self.tmp.name) / "home"
        (home / ".nexus" / "bin").mkdir(parents=True, exist_ok=True)
        if helper and not (home / ".nexus" / "bin" / "nexus-worktree").exists():
            os.symlink(SCRIPT, home / ".nexus" / "bin" / "nexus-worktree")
        fake = Path(self.tmp.name) / "fakebin"
        fake.mkdir(exist_ok=True)
        (fake / "cortex").write_text("#!/bin/sh\npwd -P\n")
        (fake / "cortex").chmod(0o755)
        command = fork.branch_command("cortex", str(self.repo), SID, "Auth", AT, "Auth (branch 1)", worktree)
        done = subprocess.run(["/bin/bash", "-c", command], capture_output=True, text=True, cwd=str(home),
                              env={**os.environ, "HOME": str(home), "PATH": "%s:%s" % (fake, os.environ["PATH"])})
        return done.stdout.strip(), done.stderr

    def test_button_command_starts_agent_in_new_worktree(self):
        out, err = self.command_cwd(True)
        self.assertEqual(out, str(self.root / "myrepo" / "nexus" / "auth-branch-1"))
        self.assertIn("new worktree", err)

    def test_opt_out_starts_agent_in_parent_folder(self):
        self.assertEqual(self.command_cwd(False)[0], str(self.repo))
        self.assertFalse(self.root.exists())

    # Risk: Nexus updated but install.py not re-run; the branch must still open where it used to.
    def test_missing_helper_falls_back_to_parent_folder(self):
        self.assertEqual(self.command_cwd(True, helper=False)[0], str(self.repo))


if __name__ == "__main__":
    unittest.main()
