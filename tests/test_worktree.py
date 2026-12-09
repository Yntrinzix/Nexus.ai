import importlib.machinery
import importlib.util
import io
import json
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

    def test_making_a_branch_never_removes_or_prunes(self):
        source = SCRIPT.read_text()
        self.assertNotIn('"prune"', source)
        self.assertNotIn("--force", source)
        self.assertNotIn('"branch", "-D"', source)


class Cleanup(Sandbox):
    """check/remove/list against a real bare origin, so fetch and branch --contains run for real."""

    def setUp(self):
        super().setUp()
        self.origin = Path(os.path.realpath(self.tmp.name)) / "origin.git"
        subprocess.run(["git", "init", "-q", "--bare", "-b", "main", str(self.origin)], check=True)
        sh(self.repo, "remote", "add", "origin", str(self.origin))
        sh(self.repo, "push", "-q", "-u", "origin", "main")
        self.dest = Path(self.run_main(str(self.repo), "done")[1])

    def verdict(self, *args):
        code, out, _ = self.run_main(*args)
        return code, json.loads(out)

    def reasons(self, path):
        return self.verdict("check", str(path))[1]["reasons"]

    def commit_in(self, where, name, text):
        (where / name).write_text(text)
        sh(where, "add", name)
        sh(where, "commit", "-q", "-m", name)

    def ignore(self, *patterns):
        (self.dest / ".gitignore").write_text("".join(p + "\n" for p in patterns))
        sh(self.dest, "add", ".gitignore")
        sh(self.dest, "commit", "-q", "-m", "ignore")
        sh(self.dest, "push", "-q", "origin", "nexus/done")

    def test_fresh_worktree_is_safe(self):
        code, v = self.verdict("check", str(self.dest))
        self.assertEqual((code, v["safe"], v["reasons"], v["branch"], v["nexus"]),
                         (0, True, [], "nexus/done", True))

    def test_check_from_a_subfolder_names_the_worktree(self):
        self.assertEqual(self.verdict("check", str(self.dest / "sub"))[1]["path"], str(self.dest))

    # Archangel's rule: pushed is enough; merged isn't required, the branch can be checked out again.
    def test_pushed_but_unmerged_branch_is_safe(self):
        self.commit_in(self.dest, "feature.txt", "x\n")
        sh(self.dest, "push", "-q", "origin", "nexus/done")
        self.assertEqual(self.reasons(self.dest), [])

    # Risk: deleting the only copy of committed work.
    def test_unpushed_commit_is_unsafe(self):
        self.commit_in(self.dest, "feature.txt", "x\n")
        code, v = self.verdict("check", str(self.dest))
        self.assertEqual((code, v["reasons"]), (1, ["has commits that aren't pushed to origin"]))

    # Risk: merged into local main only; origin (what a new PC gets) doesn't have it.
    def test_merged_locally_but_not_pushed_is_unsafe(self):
        self.commit_in(self.dest, "feature.txt", "x\n")
        sh(self.repo, "merge", "-q", "nexus/done")
        self.assertIn("has commits that aren't pushed to origin", self.reasons(self.dest))
        sh(self.repo, "push", "-q", "origin", "main")
        self.assertEqual(self.reasons(self.dest), [])

    def test_no_origin_is_unsafe(self):
        sh(self.repo, "remote", "remove", "origin")
        self.assertEqual(self.reasons(self.dest), ["no origin remote, so its commits exist only here"])

    # Risk: offline, the fetch fails and stale remote refs make unpushed work look pushed.
    def test_fetch_failure_is_unsafe(self):
        sh(self.repo, "remote", "set-url", "origin", str(self.origin) + "-missing")
        self.assertEqual(self.reasons(self.dest), ["couldn't fetch origin, so can't confirm its commits are pushed"])

    def test_untracked_and_modified_files_are_unsafe(self):
        (self.dest / "notes.txt").write_text("scratch\n")
        (self.dest / "sub" / "a.txt").write_text("edited\n")
        self.assertEqual(self.reasons(self.dest), ["2 uncommitted or untracked file(s)"])

    def test_build_output_and_caches_are_disposable(self):
        self.ignore("node_modules/", "dist/", "__pycache__/", "*.pyc", ".next/")
        for folder in ("node_modules/pkg", "dist", "app/__pycache__", ".next/cache"):
            (self.dest / folder).mkdir(parents=True)
            (self.dest / folder / "f").write_text("x")
        (self.dest / "mod.pyc").write_text("x")
        self.ignore("node_modules/", "dist/", "__pycache__/", "*.pyc", ".next/", "next-env.d.ts")
        (self.dest / "next-env.d.ts").write_text("x")  # Next.js rewrites it on every dev/build
        self.assertEqual(self.reasons(self.dest), [])

    # Found on the real board: every QriousGPT worktree was blocked by husky's generated hooks.
    def test_husky_generated_hooks_are_disposable(self):
        self.ignore("node_modules/")
        (self.dest / ".husky" / "_").mkdir(parents=True)
        (self.dest / ".husky" / "_" / ".gitignore").write_text("*\n")
        (self.dest / ".husky" / "_" / "pre-commit").write_text("x")
        self.assertEqual(self.reasons(self.dest), [])
        (self.dest / ".husky" / "notes").write_text("x")  # .husky itself is not disposable
        sh(self.dest, "add", "-f", ".husky/notes")
        self.assertEqual(self.reasons(self.dest), ["1 uncommitted or untracked file(s)"])

    # Risk: secrets that exist nowhere else vanish with the folder.
    def test_env_files_are_never_disposable(self):
        self.ignore(".env*", "node_modules/")
        (self.dest / ".env").write_text("SECRET=1\n")
        (self.dest / "sub" / ".env.local").write_text("SECRET=2\n")
        reasons = self.reasons(self.dest)
        self.assertEqual(len(reasons), 1)
        self.assertTrue(reasons[0].startswith("has .env file(s), never disposable: "))
        self.assertIn(".env", reasons[0])
        self.assertIn("sub/.env.local", reasons[0])

    # Packages ship their own .env files; a collapsed node_modules/ must not block every JS worktree.
    def test_env_inside_a_disposable_folder_is_not_listed(self):
        self.ignore("node_modules/")
        (self.dest / "node_modules").mkdir()
        (self.dest / "node_modules" / ".env").write_text("x")
        self.assertEqual(self.reasons(self.dest), [])

    def test_other_ignored_files_are_unsafe(self):
        self.ignore("*.sqlite", "local/")
        (self.dest / "data.sqlite").write_text("x")
        (self.dest / "local").mkdir()
        (self.dest / "local" / "notes.md").write_text("x")
        reasons = self.reasons(self.dest)
        self.assertEqual(len(reasons), 1)
        self.assertEqual(reasons[0], "2 ignored file(s) that may matter: data.sqlite, local/notes.md")

    # Risk: removing the folder out from under a running agent or shell.
    def test_process_inside_is_unsafe(self):
        sleeper = subprocess.Popen(["sleep", "30"], cwd=str(self.dest / "sub"))
        self.addCleanup(sleeper.wait)
        self.addCleanup(sleeper.kill)
        self.assertIn("still in use by process %d" % sleeper.pid, self.reasons(self.dest))

    def test_lsof_unavailable_is_unsafe(self):
        real = subprocess.run

        def no_lsof(cmd, **kw):
            if cmd[0] == "lsof":
                raise OSError("lsof not found")
            return real(cmd, **kw)

        with mock.patch.object(wt.subprocess, "run", side_effect=no_lsof):
            reasons = self.reasons(self.dest)
        self.assertIn("couldn't tell whether anything is running inside it", reasons)

    def test_main_checkout_and_outside_folders_never_qualify(self):
        self.assertTrue(self.reasons(self.repo)[0].startswith("outside "))
        own = Path(self.tmp.name) / "own"
        sh(self.repo, "worktree", "add", "-q", "-b", "nexus/own", str(own))
        self.assertTrue(self.reasons(own)[0].startswith("outside "))

    def test_gone_folder_is_unsafe(self):
        self.assertEqual(self.reasons(self.root / "nope"), ["folder is gone"])

    def test_remove_deletes_folder_and_keeps_branch(self):
        self.ignore("node_modules/")
        (self.dest / "node_modules").mkdir()
        (self.dest / "node_modules" / "f").write_text("x")
        code, v = self.verdict("remove", str(self.dest))
        self.assertEqual((code, v["removed"]), (0, True))
        self.assertFalse(self.dest.exists())
        self.assertEqual(sh(self.repo, "branch", "--list", "nexus/done"), "nexus/done")
        self.assertNotIn(str(self.dest), sh(self.repo, "worktree", "list"))

    # Risk: a caller skips check; remove must still refuse on its own.
    def test_remove_refuses_when_unsafe(self):
        (self.dest / "scratch.txt").write_text("keep me\n")
        code, v = self.verdict("remove", str(self.dest))
        self.assertEqual((code, v["removed"]), (1, False))
        self.assertEqual((self.dest / "scratch.txt").read_text(), "keep me\n")

    def foreign_worktree(self):
        other = self.root / "myrepo" / "feat-mine"
        sh(self.repo, "worktree", "add", "-q", "-b", "feat/mine", str(other))
        sh(other, "push", "-q", "origin", "feat/mine")
        return other

    # Risk: a hand-made worktree goes without the stronger confirm the app asks for.
    def test_foreign_worktree_needs_the_flag(self):
        other = self.foreign_worktree()
        code, v = self.verdict("check", str(other))
        self.assertEqual((code, v["safe"], v["nexus"]), (0, True, False))
        code, v = self.verdict("remove", str(other))
        self.assertEqual((code, v["removed"]), (1, False))
        self.assertIn("not made by Nexus; remove it with --foreign", v["reasons"])
        self.assertTrue(other.exists())
        code, v = self.verdict("remove", "--foreign", str(other))
        self.assertEqual((code, v["removed"]), (0, True))
        self.assertFalse(other.exists())

    def test_nexus_folder_on_another_branch_is_foreign(self):
        sh(self.dest, "switch", "-q", "-c", "feat/x", "--track", "origin/main")
        self.assertFalse(self.verdict("check", str(self.dest))[1]["nexus"])

    def test_list_covers_every_worktree_under_the_root(self):
        other = self.foreign_worktree()
        (self.dest / "scratch.txt").write_text("x")
        code, out, _ = self.run_main("list")
        rows = {row["path"]: row for row in json.loads(out)}
        self.assertEqual(code, 0)
        self.assertEqual(set(rows), {str(self.dest), str(other)})
        self.assertFalse(rows[str(self.dest)]["safe"])
        self.assertTrue(rows[str(other)]["safe"])

    def test_list_with_no_root_is_empty(self):
        with mock.patch.dict(os.environ, {"NEXUS_WORKTREES": str(self.root / "missing")}):
            self.assertEqual(self.run_main("list")[1], "[]")

    def test_check_with_foreign_flag_is_rejected(self):
        self.assertEqual(self.run_main("check", "--foreign", str(self.dest))[0], 2)


class Slug(unittest.TestCase):
    def test_slugs_are_safe_for_the_helper(self):
        for name, parent in [("Nexus Enhancement (branch 2)", SID), ("Bob's \"MCS27-18\" $(id) (branch 2)", SID),
                             ("((( )))", "ABCDEF12-0000"), ("é" * 60, SID), ("x" * 80, SID)]:
            with self.subTest(name=name):
                self.assertRegex(fork.worktree_slug(name, parent), wt.SLUG.pattern)

    def test_examples(self):
        self.assertEqual(fork.worktree_slug("Nexus Enhancement (branch 2)", SID), "nexus-enhancement-branch-2")
        self.assertEqual(fork.worktree_slug("((( )))", "ABCDEF12-0000"), "abcdef12")
        self.assertEqual(fork.worktree_slug("((( ))) (branch 2)", SID), "branch-2")

    # Risk: a long title cuts off "-branch-N", so every branch of a session gets the same name.
    def test_long_titles_keep_the_branch_number(self):
        long = "Read and follow ~/.ai/docs/Nexus/[redacted].md (handover from Archon)"
        slugs = [fork.worktree_slug("%s (branch %d)" % (long, n), SID) for n in (1, 13, 999)]
        self.assertEqual(slugs, ["read-and-follow-ai-docs-nexus-r-branch-1", "read-and-follow-ai-docs-nexus-branch-13",
                                 "read-and-follow-ai-docs-nexus-branch-999"])
        for slug in slugs:
            self.assertLessEqual(len(slug), 40)
            self.assertRegex(slug, wt.SLUG.pattern)

    def test_only_a_trailing_branch_marker_counts(self):
        self.assertEqual(fork.worktree_slug("Fix (branch 2) parser", SID), "fix-branch-2-parser")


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
