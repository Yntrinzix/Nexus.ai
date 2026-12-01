import importlib.util
import json
import os
import shutil
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
BRIEF = ROOT / "brief"
FIXTURES = ROOT / "tests" / "fixtures" / "brief"
LAUNCH_VARS = {"NEXUS_PREVIOUS_SESSION", "NEXUS_LINK_KIND", "NEXUS_SESSION_TITLE"}
NOW = "2026-12-01T08:30:00"


def load(name):
    spec = importlib.util.spec_from_file_location("brief_" + name, BRIEF / ("%s.py" % name))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def git(cwd, *args):
    subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True,
                   env=dict(os.environ, GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@t", GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@t"))


def make_repo(path, branch="main"):
    path.mkdir(parents=True)
    git(path, "init", "-q", "-b", branch)
    (path / "a.txt").write_text("a")
    git(path, "add", ".")
    git(path, "commit", "-qm", "init")
    return path


class Sandbox(unittest.TestCase):
    """Throwaway NEXUS_AI_HOME and NEXUS_PROJECTS with a fixed clock; real ~/.ai and ~/Projects untouched."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.ai = base / "ai"
        self.projects = base / "Projects"
        self.ai.mkdir()
        self.projects.mkdir()
        shutil.copytree(FIXTURES / "Tickets", self.ai / "Tickets")
        inherited = {k: v for k, v in os.environ.items() if k not in LAUNCH_VARS}
        env = dict(inherited, NEXUS_AI_HOME=str(self.ai), NEXUS_PROJECTS=str(self.projects), NEXUS_BRIEF_NOW=NOW)
        self.env_patch = mock.patch.dict(os.environ, env, clear=True)
        self.env_patch.start()
        self.gather = load("gather")

    def tearDown(self):
        self.env_patch.stop()
        self.tmp.cleanup()

    def cfg(self, **extra):
        cfg = {"timeout_s": 5, "ticket_sources": [], "repo_clients": {}}
        cfg.update(extra)
        return cfg


class RunSource(Sandbox):
    # Risk: one source with expired auth crashes the whole run and no brief is written at 08:30
    def test_AC1_exception_in_source_becomes_failed_result_not_raise(self):
        def boom(cfg):
            raise RuntimeError("auth expired")
        r = self.gather.run_source("gh", boom, 5)
        self.assertEqual(r["name"], "gh")
        self.assertFalse(r["ok"])
        self.assertIn("auth expired", r["reason"])
        self.assertEqual(r["items"], [])
        self.assertIsInstance(r["ms"], int)

    # Risk: a successful source's items get lost or mislabelled by the wrapper
    def test_AC1_successful_source_reports_items_and_duration(self):
        r = self.gather.run_source("ok", lambda cfg: [{"x": 1}], 5)
        self.assertTrue(r["ok"])
        self.assertEqual(r["items"], [{"x": 1}])
        self.assertGreaterEqual(r["ms"], 0)

    # Risk: a hung network call (macOS has no `timeout`) blocks the unattended job forever
    def test_AC3_hung_source_times_out_within_budget(self):
        def hang(cfg):
            time.sleep(10)
            return []
        t0 = time.monotonic()
        r = self.gather.run_source("slow", hang, 0.3)
        self.assertLess(time.monotonic() - t0, 3)
        self.assertFalse(r["ok"])
        self.assertIn("timeout", r["reason"].lower())

    # Risk: failures surface as a blank reason, so the card can't say what broke
    def test_AC1_failure_reason_is_never_empty(self):
        def boom(cfg):
            raise ValueError()
        r = self.gather.run_source("x", boom, 5)
        self.assertFalse(r["ok"])
        self.assertTrue(r["reason"].strip())


class DiscoverRepos(Sandbox):
    # Risk: a repo added after install is silently left out of the brief (D3)
    def test_AC2_finds_direct_git_children_and_picks_up_new_ones(self):
        make_repo(self.projects / "nexus")
        (self.projects / "notes").mkdir()  # not a git repo
        names = {r["name"] for r in self.gather.discover_repos(self.projects)}
        self.assertEqual(names, {"nexus"})
        make_repo(self.projects / "qriousgpt")
        names = {r["name"] for r in self.gather.discover_repos(self.projects)}
        self.assertEqual(names, {"nexus", "qriousgpt"})

    # Risk: worktrees are missed or mis-tagged, so their client attribution breaks
    def test_AC2_worktrees_tagged_with_parent(self):
        make_repo(self.projects / "zespri-mcs-api")
        wt = self.projects / "Worktrees" / "zespri-mcs-api" / "feat-x"
        wt.parent.mkdir(parents=True)
        git(self.projects / "zespri-mcs-api", "worktree", "add", "-q", "-b", "feat/MCS27-5-x", str(wt))
        repos = {r["path"]: r for r in self.gather.discover_repos(self.projects)}
        w = repos[str(wt)]
        self.assertTrue(w["worktree"])
        self.assertEqual(w["parent"], "zespri-mcs-api")
        main = repos[str(self.projects / "zespri-mcs-api")]
        self.assertFalse(main["worktree"])
        self.assertIsNone(main["parent"])
        self.assertNotIn("Worktrees", {r["name"] for r in repos.values()})

    # Risk: a missing ~/Projects crashes discovery instead of yielding nothing
    def test_AC2_missing_projects_dir_returns_empty(self):
        self.assertEqual(self.gather.discover_repos(self.projects / "nope"), [])

    # Risk: a symlinked alias of a repo (agent-board -> nexus) is reported twice
    def test_AC2_symlinked_alias_is_not_a_second_repo(self):
        make_repo(self.projects / "nexus")
        (self.projects / "agent-board").symlink_to(self.projects / "nexus")
        self.assertEqual([r["name"] for r in self.gather.discover_repos(self.projects)], ["nexus"])


class Gather(Sandbox):
    # Risk: a repo with no commits makes git fail, and the repo silently vanishes from the brief
    def test_AC1_repo_failure_is_reported_not_dropped(self):
        make_repo(self.projects / "nexus")
        (self.projects / "empty").mkdir()
        git(self.projects / "empty", "init", "-q")
        facts = self.gather.gather(self.cfg())
        src = next(s for s in facts["sources"] if s["name"] == "git")
        self.assertTrue(src["ok"])
        self.assertIn("empty", src["reason"])
        names = {i["repo"] for i in src["items"]}
        self.assertIn("nexus", names)

    # Risk: closed tickets drown the open ones, and every brief is mostly noise
    def test_AC2_closed_tickets_are_left_out(self):
        closed = self.ai / "Tickets" / "Zespri" / "MCS27-1"
        closed.mkdir()
        (closed / "progress.md").write_text("---\nid: MCS27-1\nstate: done\nupdated: 2026-11-01\n---\n")
        gone = self.ai / "Tickets" / "Zespri" / "MCS27-2"
        gone.mkdir()
        (gone / "progress.md").write_text("---\nid: MCS27-2\nstate: Cancelled\n---\n")
        facts = self.gather.gather(self.cfg())
        # The internal `closed` source exists only for the done-but-unpushed check (AC67); it never shows as a line
        tickets = {i["ticket"] for s in facts["sources"] if s["name"] != "closed" for i in s["items"]}
        self.assertIn("MCS27-110", tickets)
        self.assertNotIn("MCS27-1", tickets)
        self.assertNotIn("MCS27-2", tickets)

    # Risk: a paragraph-long progress field bloats the brief and the AI prompt (tokens)
    def test_AC2_long_progress_fields_are_capped(self):
        t = self.ai / "Tickets" / "Zespri" / "MCS27-3"
        t.mkdir()
        (t / "progress.md").write_text("---\nid: MCS27-3\nstate: %s\nnext: short\n---\n" % ("deployed to tst " * 150))
        facts = self.gather.gather(self.cfg())
        item = next(i for s in facts["sources"] for i in s["items"] if i.get("ticket") == "MCS27-3")
        self.assertLessEqual(len(item["state"]), self.gather.FIELD_MAX)
        self.assertTrue(item["state"].endswith("…"))
        self.assertEqual(item["next"], "short")

    # Risk: a broken source (e.g. no gh on PATH) stops the others and the facts file
    def test_AC1_AC4_failing_source_isolated_and_facts_written(self):
        make_repo(self.projects / "nexus")
        os.environ["PATH"] = "/nonexistent"  # gh/git unavailable -> those sources fail
        facts = self.gather.gather(self.cfg())
        self.assertTrue(facts["generated_at"].startswith("2026-12-01"))
        by = {s["name"]: s for s in facts["sources"]}
        self.assertTrue(any(not s["ok"] for s in by.values()))
        progress = [s for s in by.values() if s["ok"] and any("MCS27-110" in json.dumps(i) for i in s["items"])]
        self.assertTrue(progress, "local progress.md source should still succeed")
        path = self.gather.write_facts(facts, self.ai)
        self.assertEqual(Path(path), self.ai / "Briefs" / "2026-12-01.facts.json")
        saved = json.loads(Path(path).read_text())
        for s in saved["sources"]:
            self.assertTrue({"name", "ok", "reason", "items", "ms"} <= set(s))

    # Risk: progress.md fields (state/next/blocked_on/updated) not surfaced; _sessions mistaken for a client
    def test_AC2_progress_items_carry_fields_and_skip_sessions_dir(self):
        facts = self.gather.gather(self.cfg())
        items = [i for s in facts["sources"] for i in s["items"]]
        mcs = [i for i in items if i.get("ticket") == "MCS27-110"]
        self.assertTrue(mcs)
        self.assertEqual(mcs[0]["state"], "in-progress")
        self.assertEqual(mcs[0]["blocked_on"], "design sign-off")
        self.assertEqual(mcs[0]["updated"], "2026-11-30")
        self.assertIn("next", mcs[0])
        self.assertNotIn("_sessions", {i.get("client") for i in items})

    # Risk: git source omits ahead/behind or dirty state, so unpushed work goes unnoticed
    def test_AC2_git_items_report_branch_and_dirty(self):
        repo = make_repo(self.projects / "nexus", branch="feat/NEX-9-brief")
        (repo / "b.txt").write_text("dirty")
        facts = self.gather.gather(self.cfg())
        items = [i for s in facts["sources"] if s["ok"] for i in s["items"] if i.get("repo") == "nexus"]
        self.assertTrue(items)
        it = items[0]
        self.assertEqual(it["branch"], "feat/NEX-9-brief")
        self.assertTrue(it["dirty"])
        self.assertIn("ahead", it)
        self.assertIn("behind", it)

    # Risk: a typo'd ticket_source type kills all remote and local gathering
    def test_AC20_unknown_ticket_source_type_is_unsupported_others_run(self):
        cfg = self.cfg(ticket_sources=[
            {"client": "Zespri", "type": "carrier-pigeon", "credential": "x"},
            {"client": "Qrious", "type": "also-bogus", "credential": "y"},
        ])
        facts = self.gather.gather(cfg)
        bad = [s for s in facts["sources"] if "unsupported" in s["reason"].lower()]
        self.assertEqual(len(bad), 2)
        self.assertTrue(all(not s["ok"] for s in bad))
        self.assertTrue(any(s["ok"] for s in facts["sources"]))

    # Risk: secrets in config leak into the facts file shipped to the AI prompt
    def test_AC20_credential_value_never_written_to_facts(self):
        cfg = self.cfg(ticket_sources=[{"client": "Z", "type": "jira", "credential": "SECRET-TOKEN-123"}])
        facts = self.gather.gather(cfg)
        path = self.gather.write_facts(facts, self.ai)
        self.assertNotIn("SECRET-TOKEN-123", Path(path).read_text())


class Attribute(Sandbox):
    CLIENTS = {"zespri-mcs-*": "Zespri", "qriousgpt": "Qrious", "nexus|agent-board|hand-swipe": "Personal"}

    def attr(self, item):
        return self.gather.attribute(item, self.cfg(repo_clients=self.CLIENTS))

    # Risk: folder-derived client loses casing ("QriousLabs" -> "qriouslabs"), splitting headings
    def test_AC22_client_and_ticket_from_folder_casing_preserved(self):
        p = self.ai / "Tickets" / "QriousLabs" / "QGPT-7" / "progress.md"
        it = self.attr({"source": "progress", "path": str(p)})
        self.assertEqual(it["client"], "QriousLabs")
        self.assertEqual(it["ticket"], "QGPT-7")

    # Risk: folder and repo map disagree and the repo map wins, filing work under the wrong client
    def test_AC22_folder_beats_repo_clients(self):
        p = self.ai / "Tickets" / "QriousLabs" / "QGPT-7" / "progress.md"
        it = self.attr({"source": "progress", "path": str(p), "repo": "zespri-mcs-api"})
        self.assertEqual(it["client"], "QriousLabs")

    # Risk: glob patterns don't match, so all Zespri repos land in Unassigned
    def test_AC22_repo_clients_glob_match(self):
        it = self.attr({"repo": "zespri-mcs-api", "branch": "main", "worktree": False, "parent": None})
        self.assertEqual(it["client"], "Zespri")

    # Risk: the `a|b|c` alternation in defaults is treated as a literal name
    def test_AC22_repo_clients_alternation(self):
        for name in ("nexus", "agent-board", "hand-swipe"):
            self.assertEqual(self.attr({"repo": name, "branch": "main"})["client"], "Personal")

    # Risk: worktree named after its branch dir isn't attributed to its parent's client
    def test_AC22_worktree_uses_parent_repo(self):
        it = self.attr({"repo": "feat-x", "branch": "feat/x", "worktree": True, "parent": "zespri-mcs-ui"})
        self.assertEqual(it["client"], "Zespri")

    # Risk: ticket ID in branch name not extracted the same way handover.py does
    def test_AC22_ticket_from_branch_regex(self):
        it = self.attr({"repo": "zespri-mcs-api", "branch": "feat/MCS27-119-rs-tooltip"})
        self.assertEqual(it["ticket"], "MCS27-119")

    # Risk: unmatched repo gets None/missing client and crashes grouping
    def test_AC21_unmatched_repo_is_unassigned(self):
        it = self.attr({"repo": "random-thing", "branch": "main"})
        self.assertEqual(it["client"], "Unassigned")

    # Risk: branch without an ID gets a bogus ticket (e.g. "main") or None
    def test_AC21_branch_without_ticket_is_no_ticket(self):
        for branch in ("main", "feat/brief", "", None):
            self.assertEqual(self.attr({"repo": "nexus", "branch": branch})["ticket"], "No ticket")

    # Risk: glob over-matches (substring), pulling an unrelated repo into a client
    def test_AC22_glob_is_anchored(self):
        self.assertEqual(self.attr({"repo": "old-qriousgpt-fork", "branch": "main"})["client"], "Unassigned")


if __name__ == "__main__":
    unittest.main()
