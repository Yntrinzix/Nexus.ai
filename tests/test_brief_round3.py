"""Round 3: Worth a look (AC66–67), `nexus status` (AC68) and the Overlord role (AC69). Temp dirs only."""

import datetime
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
BRIEF = ROOT / "brief"
LAUNCH_VARS = {"NEXUS_PREVIOUS_SESSION", "NEXUS_LINK_KIND", "NEXUS_SESSION_TITLE", "NEXUS_ROLE"}
NOW = "2026-12-01T08:30:00"
NOW_DT = datetime.datetime.fromisoformat(NOW)


def load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def days_ago(n):
    return (NOW_DT - datetime.timedelta(days=n)).date().isoformat()


def src(name, items):
    return {"name": name, "ok": True, "reason": "", "ms": 1, "items": items}


def facts(*sources):
    return {"generated_at": NOW, "sources": list(sources)}


def git(repo, branch, ahead=0, dirty=False, client="Zespri"):
    return {"source": "git", "repo": repo, "worktree": False, "parent": None, "client": client, "ticket": "No ticket",
            "branch": branch, "dirty": dirty, "ahead": ahead, "behind": 0, "head": "h",
            "last_change_days": 0 if dirty else None, "last_commit_days": 0, "last_change_ts": 1}


class Sandbox(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.ai = Path(self.tmp.name) / "ai"
        (self.ai / "Briefs").mkdir(parents=True)
        self.nexus = Path(self.tmp.name) / "nexus"
        (self.nexus / "sessions").mkdir(parents=True)
        inherited = {k: v for k, v in os.environ.items() if k not in LAUNCH_VARS}
        self.env = dict(inherited, NEXUS_AI_HOME=str(self.ai), NEXUS_HOME=str(self.nexus),
                        NEXUS_PROJECTS=str(Path(self.tmp.name) / "P"), NEXUS_BRIEF_NOW=NOW)
        self.env_patch = mock.patch.dict(os.environ, self.env, clear=True)
        self.env_patch.start()
        self.view = load(BRIEF / "view.py", "brief_view")

    def tearDown(self):
        self.env_patch.stop()
        self.tmp.cleanup()

    def worth(self, f, deferred=None):
        return {i["id"]: i for i in self.view.build(f, NOW_DT, deferred or {})["worth"]}


class WorthALook(Sandbox):
    # Risk: Jira closes a ticket while its branch still has unpushed work, and the work is silently lost
    def test_AC66_done_in_jira_but_unpushed(self):
        jira = {"source": "jira", "client": "Zespri", "ticket": "MCS27-5", "jira_status": "Done", "jira_category": "done",
                "summary": "S", "url": ""}
        w = self.worth(facts(src("tickets:Zespri:jira", [jira]), src("git", [git("zespri-mcs-ui", "fix/MCS27-5-x", ahead=2)])))
        self.assertIn("worth:done-unpushed:MCS27-5:zespri-mcs-ui", w)
        self.assertIn("zespri-mcs-ui", w["worth:done-unpushed:MCS27-5:zespri-mcs-ui"]["text"])

    # Risk: orch marks the note done, the brief drops it, and the unpushed branch is never mentioned again
    def test_AC67_locally_closed_ticket_with_dirty_branch_is_flagged(self):
        closed = {"source": "closed", "client": "Zespri", "ticket": "MCS27-6", "state": "done"}
        w = self.worth(facts(src("closed", [closed]), src("git", [git("zespri-mcs-api", "feat/MCS27-6-y", dirty=True)])))
        self.assertIn("worth:done-unpushed:MCS27-6:zespri-mcs-api", w)

    def test_AC66_done_and_clean_is_not_flagged(self):
        closed = {"source": "closed", "client": "Zespri", "ticket": "MCS27-6", "state": "done"}
        self.assertEqual(self.worth(facts(src("closed", [closed]), src("git", [git("r", "feat/MCS27-6-y")]))), {})

    def test_AC66_blocked_for_14_days(self):
        def note(key, days):
            return {"source": "progress", "client": "Zespri", "ticket": key, "state": "blocked",
                    "blocked_on": "Ops sign-off", "updated": days_ago(days), "path": "/x/%s/progress.md" % key}
        w = self.worth(facts(src("progress", [note("A-1", 14), note("A-2", 13)])))
        self.assertEqual(list(w), ["worth:blocked-long:A-1"])
        self.assertIn("still true", w["worth:blocked-long:A-1"]["text"])

    def test_AC66_approved_but_unmerged_for_3_days(self):
        def pr(n, days, review="APPROVED"):
            return {"source": "pr", "repo": "api", "client": "Zespri", "ticket": "No ticket", "number": n, "title": "T",
                    "role": "yours", "review": review, "url": "https://github.com/o/api/pull/%d" % n,
                    "updated_at": days_ago(days) + "T00:00:00Z", "worktree": False, "parent": None}
        w = self.worth(facts(src("prs", [pr(1, 3), pr(2, 2), pr(3, 5, review="REVIEW_REQUIRED")])))
        self.assertEqual(list(w), ["worth:approved-unmerged:api#1"])
        self.assertEqual(w["worth:approved-unmerged:api#1"]["url"], "https://github.com/o/api/pull/1")

    # QA-005: two repos on one done ticket must not share an id
    def test_AC66_done_unpushed_ids_include_the_repo(self):
        closed = {"source": "closed", "client": "Zespri", "ticket": "MCS27-6", "state": "done"}
        w = self.worth(facts(src("closed", [closed]), src("git", [git("zespri-mcs-ui", "feat/MCS27-6-a", ahead=1),
                                                                   git("zespri-mcs-api", "feat/MCS27-6-b", ahead=1)])))
        self.assertEqual(sorted(w), ["worth:done-unpushed:MCS27-6:zespri-mcs-api", "worth:done-unpushed:MCS27-6:zespri-mcs-ui"])

    # QA-008: a branch in another client's repo that happens to carry the same key
    def test_AC66_done_unpushed_matches_the_client(self):
        closed = {"source": "closed", "client": "Zespri", "ticket": "MCS27-6", "state": "done"}
        other = git("qriousgpt", "feat/MCS27-6-x", ahead=1, client="Qrious")
        self.assertEqual(self.worth(facts(src("closed", [closed]), src("git", [other]))), {})

    # QA-006: updated_at is last activity, not approval time; say so
    def test_AC66_approved_wording_says_no_activity(self):
        p = {"source": "pr", "repo": "api", "client": "Zespri", "ticket": "No ticket", "number": 1, "title": "T",
             "role": "yours", "review": "APPROVED", "url": "", "updated_at": days_ago(4) + "T00:00:00Z",
             "worktree": False, "parent": None}
        text = self.worth(facts(src("prs", [p])))["worth:approved-unmerged:api#1"]["text"]
        self.assertIn("approved, no activity for 4d", text)

    def test_AC66_missing_linked_doc(self):
        n = {"source": "progress", "client": "Zespri", "ticket": "MCS27-7", "state": "in-review", "updated": days_ago(1),
             "path": "/x/MCS27-7/progress.md", "docs_missing": ["~/.ai/docs/Zespri/gone.md"]}
        w = self.worth(facts(src("progress", [n])))
        self.assertIn("worth:doc-missing:MCS27-7", w)
        self.assertIn("gone.md", w["worth:doc-missing:MCS27-7"]["text"])

    # Risk: a worth item can't be dismissed, so Overlord is asked about it every morning
    def test_AC67_worth_items_can_be_deferred(self):
        n = {"source": "progress", "client": "Zespri", "ticket": "MCS27-7", "state": "x", "updated": days_ago(1),
             "path": "/x/MCS27-7/progress.md", "docs_missing": ["a.md"]}
        v = self.view.build(facts(src("progress", [n])), NOW_DT, {"worth:doc-missing:MCS27-7": {"mode": "forever"}})
        self.assertEqual(v["worth"], [])
        self.assertEqual([(i["id"], i["section"]) for i in v["deferred"]], [("worth:doc-missing:MCS27-7", "worth")])

    def test_AC67_markdown_has_worth_section(self):
        n = {"source": "progress", "client": "Zespri", "ticket": "MCS27-7", "state": "x", "updated": days_ago(1),
             "path": "/x/MCS27-7/progress.md", "docs_missing": ["a.md"]}
        v = self.view.build(facts(src("progress", [n])), NOW_DT, {})
        self.assertIn("## Worth a look (1)", self.view.render(v, facts()))


class GatherForWorth(Sandbox):
    def gather(self):
        return load(BRIEF / "gather.py", "brief_gather")

    def ticket(self, client, key, front):
        d = self.ai / "Tickets" / client / key
        d.mkdir(parents=True)
        (d / "progress.md").write_text("---\n%s\n---\n" % front)
        return d

    # Risk: the docs check misreads relative or ~ paths and flags every doc as missing
    def test_AC66_docs_missing_resolves_relative_and_home_paths(self):
        d = self.ticket("Zespri", "MCS27-9", "state: in-review\ndocs: [../MCS27-9.md, ~/nope-%s.md, here.md]" % os.getpid())
        (d.parent / "MCS27-9.md").write_text("x")
        (d / "here.md").write_text("x")
        items = [i for s in self.gather().gather({"timeout_s": 5, "repo_clients": {}, "ticket_sources": []})["sources"]
                 for i in s["items"] if i.get("ticket") == "MCS27-9" and i.get("source") == "progress"]
        self.assertEqual(items[0]["docs_missing"], ["~/nope-%s.md" % os.getpid()])

    # QA-004: URLs, quoted entries and commas inside quotes are not missing files
    def test_AC66_docs_urls_quotes_and_commas(self):
        d = self.ticket("Zespri", "MCS27-8", 'state: x\ndocs: [https://zespriqa.atlassian.net/wiki/x, "a, b.md", \'q.md\', gone.md]')
        (d / "a, b.md").write_text("x")
        (d / "q.md").write_text("x")
        items = [i for s in self.gather().gather({"timeout_s": 5, "repo_clients": {}, "ticket_sources": []})["sources"]
                 for i in s["items"] if i.get("ticket") == "MCS27-8" and i.get("source") == "progress"]
        self.assertEqual(items[0]["docs_missing"], ["gone.md"])

    def test_AC67_closed_source_lists_closed_tickets(self):
        self.ticket("Zespri", "MCS27-1", "state: done")
        self.ticket("Zespri", "MCS27-2", "state: in-review")
        facts_ = self.gather().gather({"timeout_s": 5, "repo_clients": {}, "ticket_sources": []})
        closed = next(s for s in facts_["sources"] if s["name"] == "closed")
        self.assertEqual([(i["client"], i["ticket"]) for i in closed["items"]], [("Zespri", "MCS27-1")])


class NexusStatus(Sandbox):
    SCRIPT = ROOT / "bin" / "nexus-status"

    def run_status(self, *args):
        return subprocess.run([sys.executable, str(self.SCRIPT), *args], capture_output=True, text=True, env=self.env, timeout=20)

    def session(self, sid, **over):
        rec = {"sessionId": sid, "agent": "cortex", "state": "needs-you", "title": "T " + sid, "repo": "nexus",
               "branch": "main", "ticket": "", "updated": 1}
        rec.update(over)
        (self.nexus / "sessions" / ("%s.json" % sid)).write_text(json.dumps(rec))

    # Risk: an agent asked to look at "the bigger picture" has to scrape five folders by hand
    def test_AC68_summary_lists_sessions_and_brief(self):
        self.session("s1", title="Node upgrade", state="needs-you")
        self.session("s2", title="Overlord", role="overlord", state="thinking")
        (self.ai / "Briefs" / "2026-12-01.brief.json").write_text(json.dumps({
            "needs": [{"id": "pr:a#1", "client": "Zespri", "text": "api PR #1 · waiting on your review"}],
            "inflight": [{"id": "ticket:A-1", "client": "Zespri", "text": "A-1 · UAT"}], "more": 0,
            "worth": [{"id": "worth:doc-missing:A-1", "client": "Zespri", "text": "A-1 · linked doc missing"}],
            "deferred": [], "generated_at": NOW}))
        (self.ai / "Briefs" / "2026-12-01.facts.json").write_text(json.dumps({"sources": [{"name": "prs", "ok": False, "reason": "gh down"}]}))
        r = self.run_status()
        self.assertEqual(r.returncode, 0, r.stderr)
        for text in ("Node upgrade", "waiting on you", "Overlord", "waiting on your review", "linked doc missing", "gh down"):
            self.assertIn(text, r.stdout)

    def test_AC68_json_and_empty_state(self):
        r = self.run_status("--json")
        self.assertEqual(r.returncode, 0, r.stderr)
        data = json.loads(r.stdout)
        self.assertEqual(data["sessions"], [])
        self.assertIsNone(data["brief"])

    def test_AC68_malformed_files_never_crash_and_nothing_is_written(self):
        (self.nexus / "sessions" / "bad.json").write_text("{nope")
        (self.ai / "Briefs" / "2026-12-01.brief.json").write_text("[1]")
        before = sorted(p.name for p in self.ai.rglob("*")) + sorted(p.name for p in self.nexus.rglob("*"))
        r = self.run_status("--json")
        self.assertEqual(r.returncode, 0, r.stderr)
        after = sorted(p.name for p in self.ai.rglob("*")) + sorted(p.name for p in self.nexus.rglob("*"))
        self.assertEqual(before, after)

    # QA-009: a bad clock override must not break "never fatal"
    def test_AC68_bad_clock_override_falls_back_to_now(self):
        self.env["NEXUS_BRIEF_NOW"] = "not-a-date"
        (self.ai / "Briefs" / "2026-12-01.brief.json").write_text(json.dumps({"needs": []}))  # so today() is read
        r = self.run_status("--json")
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_AC68_install_links_nexus_status(self):
        with tempfile.TemporaryDirectory() as agents:
            env = dict(self.env, NEXUS_LAUNCHAGENTS=agents, NEXUS_NO_LAUNCHCTL="1")
            subprocess.run([sys.executable, str(ROOT / "install.py"), "--brief"], env=env, check=True, capture_output=True)
        link = self.nexus / "bin" / "nexus-status"
        self.assertTrue(link.is_symlink())
        self.assertEqual(link.resolve(), self.SCRIPT.resolve())


class OverlordRole(unittest.TestCase):
    """AC69: the status hook tags the Overlord session so Nexus can pin it."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        self.base = {k: v for k, v in os.environ.items() if k not in LAUNCH_VARS}
        self.base.update(NEXUS_HOME=str(self.home), NEXUS_TAB_TITLE="0")

    def tearDown(self):
        self.tmp.cleanup()

    def fire(self, sid, **env):
        payload = {"session_id": sid, "cwd": str(self.home), "hook_event_name": "SessionStart"}
        subprocess.run([sys.executable, str(ROOT / "hooks" / "status.py"), "SessionStart", "--agent", "cortex"],
                       input=json.dumps(payload), capture_output=True, text=True, env=dict(self.base, **env), timeout=20)
        return json.loads((self.home / "sessions" / ("%s.json" % sid)).read_text())

    def launch_code(self, code="c0ffee1234"):
        (self.home / "overlord.launch").write_text(code)
        return "overlord:" + code

    def test_AC69_overlord_role_is_recorded_and_titled(self):
        rec = self.fire("ov1", NEXUS_ROLE=self.launch_code())
        self.assertEqual(rec.get("role"), "overlord")
        self.assertEqual(rec.get("title"), "Overlord")
        self.assertFalse((self.home / "overlord.launch").exists(), "the code is one-time")

    # QA-003: agents Overlord starts inherit NEXUS_ROLE; they must not become "Overlord" and vanish from the board
    def test_AC69_inherited_role_is_ignored_once_the_code_is_used(self):
        role = self.launch_code()
        self.assertEqual(self.fire("ov1", NEXUS_ROLE=role).get("role"), "overlord")
        child = self.fire("child", NEXUS_ROLE=role)
        self.assertNotIn("role", child)
        self.assertNotEqual(child.get("title"), "Overlord")

    def test_AC69_other_values_are_ignored(self):
        self.launch_code("abcdef1234")
        for value in ("overlord", "Overlord", "admin", "overlord:wrongcode1", "overlord:abcdef1234; rm -rf /"):
            rec = self.fire("x-%d" % abs(hash(value)), NEXUS_ROLE=value)
            self.assertNotIn("role", rec, value)


if __name__ == "__main__":
    unittest.main()
