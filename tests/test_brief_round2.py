"""Round 2: high-level brief (AC50–54), live Jira (AC55–59) and defer (AC60–62). No network, no real Keychain."""

import datetime
import importlib.util
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
BRIEF = ROOT / "brief"
LAUNCH_VARS = {"NEXUS_PREVIOUS_SESSION", "NEXUS_LINK_KIND", "NEXUS_SESSION_TITLE"}
NOW = "2026-12-01T08:30:00"
NOW_DT = datetime.datetime.fromisoformat(NOW)


def load(name):
    spec = importlib.util.spec_from_file_location("brief_" + name, BRIEF / ("%s.py" % name))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def days_ago(n):
    return (NOW_DT - datetime.timedelta(days=n)).date().isoformat()


def src(name, items, ok=True, reason=""):
    return {"name": name, "ok": ok, "reason": reason, "ms": 1, "items": items}


def note(key, client="Zespri", state="in-review", blocked="", updated=None, nxt=""):
    return {"source": "progress", "client": client, "ticket": key, "title": "T " + key, "state": state,
            "blocked_on": blocked, "next": nxt, "updated": updated or days_ago(1), "path": "/x/%s/progress.md" % key}


def pr(n, role="yours", review="", updated=None, repo="zespri-mcs-api", client="Zespri"):
    return {"source": "pr", "repo": repo, "worktree": False, "parent": None, "client": client, "ticket": "No ticket",
            "number": n, "title": "PR %s" % n, "role": role, "review": review, "branch": "b",
            "url": "https://github.com/o/%s/pull/%s" % (repo, n), "updated_at": (updated or days_ago(1)) + "T00:00:00Z"}


def git(repo, dirty=False, change_days=0, ahead=0, commit_days=0, client="Personal", head="abc"):
    return {"source": "git", "repo": repo, "worktree": False, "parent": None, "client": client, "ticket": "No ticket",
            "branch": "main", "dirty": dirty, "ahead": ahead, "behind": 0, "head": head,
            "last_change_days": change_days if dirty else None, "last_commit_days": commit_days}


def facts(*sources):
    return {"generated_at": NOW, "sources": list(sources)}


class Sandbox(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.ai = Path(self.tmp.name) / "ai"
        (self.ai / "Briefs").mkdir(parents=True)
        inherited = {k: v for k, v in os.environ.items() if k not in LAUNCH_VARS}
        env = dict(inherited, NEXUS_AI_HOME=str(self.ai), NEXUS_PROJECTS=str(Path(self.tmp.name) / "P"), NEXUS_BRIEF_NOW=NOW)
        self.env_patch = mock.patch.dict(os.environ, env, clear=True)
        self.env_patch.start()
        self.view = load("view")

    def tearDown(self):
        self.env_patch.stop()
        self.tmp.cleanup()

    def build(self, f, deferred=None):
        return self.view.build(f, NOW_DT, deferred or {})

    def ids(self, section):
        return [i["id"] for i in section]


class HighLevel(Sandbox):
    # Risk: the brief stays an inventory dump, and the one thing that needs you is buried
    def test_AC50_two_sections_and_no_inventory_lines(self):
        v = self.build(facts(src("git", [git("nexus"), git("qriousgpt", dirty=True, change_days=0)]),
                             src("verify", [{"source": "verify", "repo": "nexus", "status": "verified: ok", "client": "Personal", "ticket": "No ticket"}]),
                             src("progress", [note("MCS27-61")])))
        self.assertEqual(set(v), {"needs", "worth", "inflight", "more", "deferred"})  # worth: round 3, AC66
        self.assertEqual(self.ids(v["needs"]), [])
        self.assertEqual(self.ids(v["inflight"]), ["ticket:MCS27-61"])

    def test_AC50_markdown_has_sections_deferred_line_and_no_branch_lines(self):
        v = self.build(facts(src("git", [git("nexus")]), src("progress", [note("MCS27-61", blocked="ops")])))
        md = self.view.render(v, facts(src("git", [])))
        self.assertIn("## Needs you", md)
        self.assertIn("## In flight", md)
        self.assertIn("0 deferred", md)
        self.assertNotIn("nexus `main`", md)

    # Risk: fresh uncommitted work nags every morning; week-old forgotten work never shows
    def test_AC51_git_only_when_older_than_3_days(self):
        v = self.build(facts(src("git", [
            git("fresh", dirty=True, change_days=2),
            git("stale", dirty=True, change_days=4),
            git("unpushed", ahead=2, commit_days=5),
            git("recent-unpushed", ahead=1, commit_days=1),
        ])))
        self.assertEqual(sorted(self.ids(v["needs"])), ["repo:stale", "repo:unpushed"])
        text = " ".join(i["text"] for i in v["needs"])
        self.assertIn("uncommitted", text)
        self.assertIn("2 unpushed", text)

    def test_AC51_verify_only_when_failed(self):
        ok = {"source": "verify", "repo": "a", "status": "not verified for the current state of a", "client": "P", "ticket": "No ticket"}
        bad = dict(ok, repo="b", status="verify FAILED: exit 1")
        v = self.build(facts(src("verify", [ok, bad])))
        self.assertEqual(self.ids(v["needs"]), ["repo:b:verify"])

    # Risk: a PR waiting on your review reads the same as your own PR waiting on others
    def test_AC52_pr_classification(self):
        v = self.build(facts(src("prs", [
            pr(1, role="review requested"), pr(2, review="CHANGES_REQUESTED"),
            pr(3, review="APPROVED"), pr(4, review="REVIEW_REQUIRED"),
        ])))
        needs = {i["id"]: i["text"] for i in v["needs"]}
        self.assertIn("waiting on your review", needs["pr:zespri-mcs-api#1"])
        self.assertIn("changes requested", needs["pr:zespri-mcs-api#2"])
        self.assertIn("approved, ready to merge", needs["pr:zespri-mcs-api#3"])
        self.assertEqual(self.ids(v["inflight"]), ["pr:zespri-mcs-api#4"])

    def test_AC53_blocked_ticket_needs_you_and_nothing_is_not_blocked(self):
        v = self.build(facts(src("progress", [note("A-1", blocked="Ops sign-off"), note("A-2", blocked="nothing. all good")])))
        self.assertEqual(self.ids(v["needs"]), ["ticket:A-1"])
        self.assertIn("blocked: Ops sign-off", v["needs"][0]["text"])
        self.assertEqual(self.ids(v["inflight"]), ["ticket:A-2"])

    def test_AC54_needs_sorted_oldest_first_and_inflight_capped(self):
        v = self.build(facts(src("prs", [pr(1, role="review requested", updated=days_ago(1)),
                                         pr(2, role="review requested", updated=days_ago(6))]),
                             src("progress", [note("K-%d" % n) for n in range(1, 9)])))
        self.assertEqual(self.ids(v["needs"]), ["pr:zespri-mcs-api#2", "pr:zespri-mcs-api#1"])
        self.assertEqual(len(v["inflight"]), 5)
        self.assertEqual(v["more"], 3)
        self.assertIn("+3 more", self.view.render(v, facts()))

    # Risk: an AI-less brief loses facts entirely for items without a known source shape
    def test_AC50_bare_ticket_items_still_render(self):
        v = self.build(facts(src("progress", [{"client": "Zespri", "ticket": "MCS27-110", "state": "in-progress"}])))
        self.assertIn("MCS27-110", self.view.render(v, facts()))


class Stale(Sandbox):
    # Risk: two-week-old notes look current, the exact problem Archangel hit
    def test_AC58_old_note_flagged_when_jira_did_not_confirm(self):
        v = self.build(facts(src("progress", [note("MCS27-61", updated=days_ago(15)), note("MCS27-62", updated=days_ago(3))])))
        text = {i["id"]: i["text"] for i in v["inflight"]}
        self.assertIn("notes 15d old", text["ticket:MCS27-61"])
        self.assertNotIn("notes", text["ticket:MCS27-62"].split("·")[-1])

    # Risk: the real notes were exactly 14 days old and slipped past an "over 14" rule
    def test_AC58_flag_from_7_days(self):
        v = self.build(facts(src("progress", [note("A-1", updated=days_ago(7)), note("A-2", updated=days_ago(6))])))
        text = {i["id"]: i["text"] for i in v["inflight"]}
        self.assertIn("notes 7d old", text["ticket:A-1"])
        self.assertNotIn("notes", text["ticket:A-2"].split("·")[-1])

    # Risk: a paragraph-long note state turns one ticket into a wall of text
    def test_AC50_status_is_capped_to_a_glance(self):
        v = self.build(facts(src("progress", [note("A-1", state="PR merged into 61 branch. " * 20)])))
        status = v["inflight"][0]["text"].split(" · ")[2]
        self.assertLessEqual(len(status), self.view.STATUS_MAX)
        self.assertTrue(status.endswith("…"))

    def test_AC58_jira_confirmation_removes_stale_flag(self):
        jira = src("tickets:Zespri:jira", [{"source": "jira", "client": "Zespri", "ticket": "MCS27-61", "jira_status": "UAT in Progress",
                                            "jira_category": "indeterminate", "summary": "S", "url": "https://zespriqa.atlassian.net/browse/MCS27-61"}])
        v = self.build(facts(src("progress", [note("MCS27-61", updated=days_ago(15))]), jira))
        self.assertNotIn("notes", v["inflight"][0]["text"])
        self.assertIn("UAT in Progress", v["inflight"][0]["text"])


class JiraMerge(Sandbox):
    def jira(self, key, status, category="indeterminate", client="Zespri"):
        return {"source": "jira", "client": client, "ticket": key, "jira_status": status, "jira_category": category,
                "summary": "S " + key, "url": "https://zespriqa.atlassian.net/browse/" + key}

    # Risk: a ticket resolved in Jira keeps showing because the local note still says in-review
    def test_AC57_jira_done_hides_ticket_and_status_overrides_note(self):
        v = self.build(facts(src("progress", [note("MCS27-3"), note("MCS27-61")]),
                             src("tickets:Zespri:jira", [self.jira("MCS27-3", "Done", "done"), self.jira("MCS27-61", "SIT/QA in progress")])))
        self.assertEqual(self.ids(v["inflight"]), ["ticket:MCS27-61"])
        self.assertIn("SIT/QA in progress", v["inflight"][0]["text"])
        self.assertNotIn("in-review", v["inflight"][0]["text"])

    def test_AC57_jira_only_assigned_ticket_appears_under_its_client(self):
        v = self.build(facts(src("tickets:Zespri:jira", [self.jira("MCS27-200", "In Progress")])))
        self.assertEqual([(i["id"], i["client"]) for i in v["inflight"]], [("ticket:MCS27-200", "Zespri")])


class Defer(Sandbox):
    F = None

    def f(self, review="REVIEW_REQUIRED", role="review requested"):
        return facts(src("prs", [pr(9, role=role, review=review)]))

    # Risk: ids or sigs drift between runs, so a deferral silently stops matching
    def test_AC60_id_and_sig_are_stable_and_sig_tracks_change(self):
        a = self.build(self.f())["needs"][0]
        b = self.build(self.f())["needs"][0]
        c = self.build(self.f(review="CHANGES_REQUESTED"))["needs"][0]
        self.assertEqual(a["id"], "pr:zespri-mcs-api#9")
        self.assertEqual(a["sig"], b["sig"])
        self.assertNotEqual(a["sig"], c["sig"])

    def test_AC61_until_change_hides_until_sig_moves(self):
        item = self.build(self.f())["needs"][0]
        d = {item["id"]: {"mode": "change", "sig": item["sig"]}}
        v = self.build(self.f(), d)
        self.assertEqual(v["needs"], [])
        self.assertEqual(self.ids(v["deferred"]), [item["id"]])
        moved = self.build(self.f(review="CHANGES_REQUESTED"), d)
        self.assertEqual(self.ids(moved["needs"]), [item["id"]])

    def test_AC61_week_and_forever(self):
        item = self.build(self.f())["needs"][0]
        self.assertEqual(self.build(self.f(), {item["id"]: {"mode": "week", "until": days_ago(-2)}})["needs"], [])
        self.assertEqual(len(self.build(self.f(), {item["id"]: {"mode": "week", "until": days_ago(1)}})["needs"]), 1)
        self.assertEqual(self.build(self.f(review="APPROVED"), {item["id"]: {"mode": "forever"}})["needs"], [])

    def test_AC61_malformed_entries_hide_nothing(self):
        item = self.build(self.f())["needs"][0]
        for bad in ({item["id"]: "x"}, {item["id"]: {"mode": "maybe"}}, {item["id"]: {"mode": "week", "until": "soon"}}, []):
            self.assertEqual(len(self.build(self.f(), bad)["needs"]), 1, bad)

    def test_AC61_load_deferred_tolerates_bad_files(self):
        p = self.ai / "Briefs" / "deferred.json"
        self.assertEqual(self.view.load_deferred(self.ai), {})
        p.write_text("{broken")
        self.assertEqual(self.view.load_deferred(self.ai), {})
        p.write_text("[1]")
        self.assertEqual(self.view.load_deferred(self.ai), {})

    # Risk: the card can't tell which line is which, so Defer can't target an item
    def test_AC62_summarise_writes_brief_json_and_md_excludes_deferred(self):
        summarise = load("summarise")
        f = self.f()
        item = self.build(f)["needs"][0]
        (self.ai / "Briefs" / "deferred.json").write_text(json.dumps({item["id"]: {"mode": "forever"}}))
        cfg = {"provider": "none", "fallback": [], "warnings": []}
        res = summarise.summarise(f, cfg, self.ai, lambda argv, t: (1, "", ""))
        data = json.loads((self.ai / "Briefs" / "2026-12-01.brief.json").read_text())
        self.assertEqual([i["id"] for i in data["deferred"]], [item["id"]])
        self.assertEqual(data["needs"], [])
        self.assertTrue({"id", "sig", "client", "ticket", "text", "url"} <= set(data["deferred"][0]))
        md = Path(res["path"]).read_text()
        self.assertIn("1 deferred", md)
        self.assertNotIn("PR 9", md.split("1 deferred")[0])


class JiraAdapter(Sandbox):
    def setUp(self):
        super().setUp()
        self.jira = load("jira")
        self.entry = {"client": "Zespri", "type": "jira", "site": "zespriqa.atlassian.net", "credential": "nexus-brief-zespri-jira"}
        self.calls = []

    def http(self, status=200, body=None):
        payload = json.dumps(body if body is not None else {"issues": [
            {"key": "MCS27-61", "fields": {"summary": "S", "status": {"name": "SIT/QA", "statusCategory": {"key": "indeterminate"}}}},
            {"key": "MCS27-3", "fields": {"summary": "S", "status": {"name": "Done", "statusCategory": {"key": "done"}}}},
        ]})

        def fn(method, url, headers, timeout):
            self.calls.append((method, url, headers))
            return status, payload
        return fn

    def keychain(self, found=True):
        return lambda service: ("me@zespri.test", "TOKEN-VALUE-XYZ") if found else None

    # Risk: a missing Keychain item crashes the source instead of reading as ✗ no credential
    def test_AC55_missing_credential(self):
        with self.assertRaisesRegex(RuntimeError, "no credential"):
            self.jira.fetch(self.entry, ["MCS27-61"], http=self.http(), keychain=self.keychain(False))
        self.assertEqual(self.calls, [])

    # Risk: the token ends up in facts or logs
    def test_AC55_token_never_in_items_or_errors(self):
        items = self.jira.fetch(self.entry, ["MCS27-61"], http=self.http(), keychain=self.keychain())
        self.assertNotIn("TOKEN-VALUE-XYZ", json.dumps(items))
        with self.assertRaises(RuntimeError) as e:
            self.jira.fetch(self.entry, [], http=self.http(500, {"errorMessages": ["TOKEN-VALUE-XYZ bad"]}), keychain=self.keychain())
        self.assertNotIn("TOKEN-VALUE-XYZ", str(e.exception))

    # Risk: the adapter writes to Jira, or JQL is injectable through a ticket key
    def test_AC56_get_only_https_and_safe_jql(self):
        self.jira.fetch(self.entry, ["MCS27-61", 'X-1) OR project = SECRET', "bad"], http=self.http(), keychain=self.keychain())
        method, url, headers = self.calls[0]
        self.assertEqual(method, "GET")
        self.assertTrue(url.startswith("https://zespriqa.atlassian.net/rest/api/3/search/jql?"))
        self.assertIn("currentUser", url)
        self.assertIn("MCS27-61", url)
        self.assertNotIn("SECRET", url)
        self.assertTrue(headers["Authorization"].startswith("Basic "))

    def test_AC56_site_must_be_atlassian_host(self):
        for site in ("evil.example.com", "zespriqa.atlassian.net.evil.com", "http://zespriqa.atlassian.net"):
            with self.assertRaisesRegex(RuntimeError, "site"):
                self.jira.fetch(dict(self.entry, site=site), [], http=self.http(), keychain=self.keychain())

    def test_AC57_items_carry_status_category_and_client(self):
        items = {i["ticket"]: i for i in self.jira.fetch(self.entry, ["MCS27-61"], http=self.http(), keychain=self.keychain())}
        self.assertEqual(items["MCS27-61"]["jira_status"], "SIT/QA")
        self.assertEqual(items["MCS27-3"]["jira_category"], "done")
        self.assertEqual(items["MCS27-61"]["client"], "Zespri")
        self.assertEqual(items["MCS27-61"]["url"], "https://zespriqa.atlassian.net/browse/MCS27-61")

    # Risk: an expired token reads like a network blip, so nobody renews it
    def test_AC59_rejected_login(self):
        for code in (401, 403):
            with self.assertRaisesRegex(RuntimeError, "Jira login rejected"):
                self.jira.fetch(self.entry, [], http=self.http(code, {}), keychain=self.keychain())

    def test_AC59_network_error_is_a_reason(self):
        def boom(method, url, headers, timeout):
            raise OSError("network down")
        with self.assertRaisesRegex(RuntimeError, "network down"):
            self.jira.fetch(self.entry, [], http=boom, keychain=self.keychain())

    def test_AC20_jira_is_a_registered_adapter(self):
        gather = load("gather")
        self.assertIn("jira", gather.ADAPTERS)


class GitAges(Sandbox):
    # Risk: AC51 needs ages; without them every dirty repo looks fresh forever
    def test_AC51_git_state_reports_ages_and_head(self):
        gather = load("gather")
        repo = Path(self.tmp.name) / "r"
        repo.mkdir()
        env = dict(os.environ, GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@t", GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@t",
                   GIT_AUTHOR_DATE="2026-11-20T10:00:00", GIT_COMMITTER_DATE="2026-11-20T10:00:00")
        for args in (["init", "-q", "-b", "main"], ["commit", "-q", "--allow-empty", "-m", "x"]):
            subprocess.run(["git", *args], cwd=repo, env=env, check=True, capture_output=True)
        f = repo / "a.txt"
        f.write_text("dirty")
        old = (NOW_DT - datetime.timedelta(days=5)).timestamp()
        os.utime(f, (old, old))
        item = gather.git_state({"name": "r", "path": str(repo), "worktree": False, "parent": None})
        self.assertEqual(item["last_commit_days"], 10)  # 10 days 22.5 h: full days only
        self.assertEqual(item["last_change_days"], 5)
        self.assertTrue(item["head"])


class JiraSync(Sandbox):
    """AC65: `orch sync-jira` refreshes progress.md before the brief reads it."""

    def fake_orch(self, body):
        bin_ = self.ai / "harness" / "bin"
        bin_.mkdir(parents=True)
        orch = bin_ / "orch"
        orch.write_text("#!/bin/sh\n" + body)
        orch.chmod(0o755)
        return orch

    def cfg(self):
        return {"timeout_s": 5, "repo_clients": {}, "ticket_sources": [
            {"client": "Zespri", "type": "jira", "site": "zespriqa.atlassian.net", "credential": "orch-jira-Zespri"}]}

    # Risk: the brief reads notes before they're refreshed, so it shows yesterday's status
    def test_AC65_sync_runs_first_with_the_client(self):
        log = self.ai / "orch.log"
        self.fake_orch('echo "$@" > "%s"\necho "sync-jira: 3 ticket(s)"\n' % log)
        gather = load("gather")
        facts = gather.gather(self.cfg())
        self.assertEqual(facts["sources"][0]["name"], "jira sync")
        self.assertTrue(facts["sources"][0]["ok"])
        self.assertEqual(log.read_text().split(), ["sync-jira", "--client", "Zespri"])

    # Risk: an expired token in orch stops the whole brief
    def test_AC65_sync_failure_is_a_cross_and_the_brief_still_gathers(self):
        self.fake_orch('echo "no Jira credentials for Zespri" >&2\nexit 1\n')
        gather = load("gather")
        facts = gather.gather(self.cfg())
        sync = facts["sources"][0]
        self.assertFalse(sync["ok"])
        self.assertIn("no Jira credentials", sync["reason"])
        self.assertIn("progress", [s["name"] for s in facts["sources"]])

    def test_AC65_missing_orch_is_a_cross(self):
        gather = load("gather")
        sync = gather.gather(self.cfg())["sources"][0]
        self.assertFalse(sync["ok"])
        self.assertIn("orch", sync["reason"])

    def test_AC65_no_jira_source_means_no_sync(self):
        gather = load("gather")
        names = [s["name"] for s in gather.gather({"timeout_s": 5, "repo_clients": {}, "ticket_sources": []})["sources"]]
        self.assertNotIn("jira sync", names)


class QAFixes(Sandbox):
    """Round 2 QA: QA-002..QA-010."""

    # QA-002: another client's key (or a deleted one) in key in () makes Jira answer 400 and the source dies
    def test_AC56_only_this_clients_note_keys_are_queried(self):
        gather = load("gather")
        for client, key in (("Zespri", "MCS27-61"), ("QriousLabs", "QGPT-7")):
            d = self.ai / "Tickets" / client / key
            d.mkdir(parents=True)
            (d / "progress.md").write_text("---\nstate: in-review\n---\n")
        seen = []
        with mock.patch.object(gather.jira, "fetch", side_effect=lambda entry, keys: seen.append(sorted(keys)) or []):
            gather.jira_source({"client": "Zespri", "type": "jira"})({})
        self.assertEqual(seen, [["MCS27-61"]])

    def test_AC59_http_400_retries_with_assigned_only_and_says_so(self):
        jira = load("jira")
        calls = []

        def http(method, url, headers, timeout):
            calls.append(url)
            if "key+in" in url or "key%20in" in url:
                return 400, json.dumps({"errorMessages": ["An issue with key 'MCS27-1' does not exist"]})
            return 200, json.dumps({"issues": []})
        items = jira.fetch({"client": "Zespri", "site": "zespriqa.atlassian.net", "credential": "c"}, ["MCS27-1"],
                           http=http, keychain=lambda s: ("e", "t"))
        self.assertEqual(len(calls), 2)
        self.assertEqual(list(items), [])
        self.assertIn("unknown", " ".join(getattr(items, "errors", [])))

    # QA-004 / QA-006: a Keychain prompt under launchd, or an empty secret
    def test_AC55_keychain_timeout_is_a_clear_reason(self):
        jira = load("jira")
        with mock.patch.object(jira.subprocess, "run", side_effect=subprocess.TimeoutExpired("security", 10)):
            with self.assertRaisesRegex(RuntimeError, "Keychain"):
                jira.keychain("orch-jira-Zespri")

    def test_AC55_empty_secret_is_no_credential(self):
        jira = load("jira")
        meta = subprocess.CompletedProcess([], 0, stdout='    "acct"<blob>="me@x"\n', stderr="")
        empty = subprocess.CompletedProcess([], 0, stdout="\n", stderr="")
        with mock.patch.object(jira.subprocess, "run", side_effect=[meta, empty]):
            self.assertIsNone(jira.keychain("orch-jira-Zespri"))

    # QA-005: a 3xx must not carry the Basic auth header to another host
    def test_AC56_auth_header_is_not_redirected(self):
        jira = load("jira")
        seen = {}

        class Resp:
            status = 200
            def read(self):
                return b"{}"
            def __enter__(self):
                return self
            def __exit__(self, *a):
                return False

        def urlopen(req, timeout):
            seen["redirected"] = dict(req.headers)
            seen["unredirected"] = dict(req.unredirected_hdrs)
            return Resp()
        with mock.patch.object(jira.urllib.request, "urlopen", urlopen):
            jira.http("GET", "https://zespriqa.atlassian.net/x", {"Authorization": "Basic abc", "Accept": "a"}, 5)
        self.assertNotIn("Authorization", seen["redirected"])
        self.assertEqual(seen["unredirected"].get("Authorization"), "Basic abc")

    # QA-003: syncs must stop at the source deadline instead of writing notes while they're read
    def test_AC65_sync_respects_a_shared_deadline(self):
        gather = load("gather")
        bin_ = self.ai / "harness" / "bin"
        bin_.mkdir(parents=True)
        (bin_ / "orch").write_text("#!/bin/sh\nsleep 1.2\n")
        (bin_ / "orch").chmod(0o755)
        t0 = __import__("time").monotonic()
        r = gather.run_source("jira sync", gather.jira_sync(["A", "B", "C"]), 3, {"timeout_s": 2})
        self.assertLess(__import__("time").monotonic() - t0, 2.5)
        self.assertTrue(r["ok"])
        self.assertIn("out of time", r["reason"])

    # QA-008: two worktrees with the same folder name under different projects share an id
    def test_AC60_worktree_ids_include_the_parent(self):
        a = dict(git("feat-x", dirty=True, change_days=5), worktree=True, parent="zespri-mcs-ui")
        b = dict(git("feat-x", dirty=True, change_days=5), worktree=True, parent="qriousgpt")
        ids = self.ids(self.build(facts(src("git", [a, b])))["needs"])
        self.assertEqual(sorted(ids), ["repo:qriousgpt/feat-x", "repo:zespri-mcs-ui/feat-x"])

    # QA-009: the cap took arrival order, so older PRs were always the ones pushed into "+N more"
    def test_AC54_inflight_is_sorted_before_the_cap(self):
        notes = [note("K-%d" % n, updated=days_ago(0)) for n in range(1, 7)]
        v = self.build(facts(src("progress", notes), src("prs", [pr(5, review="REVIEW_REQUIRED", updated=days_ago(6))])))
        self.assertIn("pr:zespri-mcs-api#5", self.ids(v["inflight"]))

    # QA-010: new edits on an already-dirty repo must bring back an "until it changes" deferral
    def test_AC60_git_sig_moves_on_new_edits_not_on_age(self):
        base = git("r", dirty=True, change_days=5)
        s1 = self.build(facts(src("git", [dict(base, last_change_ts=100)])))["needs"][0]["sig"]
        older = self.build(facts(src("git", [dict(base, last_change_ts=100, last_change_days=6)])))["needs"][0]["sig"]
        edited = self.build(facts(src("git", [dict(base, last_change_ts=200)])))["needs"][0]["sig"]
        self.assertEqual(s1, older)
        self.assertNotEqual(s1, edited)

    # Electron QA-002: an undeferred item must go back to the section it came from
    def test_AC62_deferred_items_remember_their_section(self):
        f = facts(src("prs", [pr(1, role="review requested"), pr(2, review="REVIEW_REQUIRED")]))
        v = self.build(f)
        d = {i["id"]: {"mode": "forever"} for i in v["needs"] + v["inflight"]}
        hidden = {i["id"]: i["section"] for i in self.build(f, d)["deferred"]}
        self.assertEqual(hidden, {"pr:zespri-mcs-api#1": "needs", "pr:zespri-mcs-api#2": "inflight"})


if __name__ == "__main__":
    unittest.main()
