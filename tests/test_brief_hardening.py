"""QA hardening for the morning brief (QA-002 … QA-015). Every test pins a failure an unattended 08:30 run could hit."""

import importlib.util
import json
import os
import plistlib
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
BRIEF = ROOT / "brief"
LAUNCH_VARS = {"NEXUS_PREVIOUS_SESSION", "NEXUS_LINK_KIND", "NEXUS_SESSION_TITLE"}
NOW = "2026-12-01T08:30:00"


def load(name):
    spec = importlib.util.spec_from_file_location("brief_" + name, BRIEF / ("%s.py" % name))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class Sandbox(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.ai = Path(self.tmp.name) / "ai"
        (self.ai / "Briefs").mkdir(parents=True)
        self.projects = Path(self.tmp.name) / "Projects"
        self.projects.mkdir()
        inherited = {k: v for k, v in os.environ.items() if k not in LAUNCH_VARS}
        env = dict(inherited, NEXUS_AI_HOME=str(self.ai), NEXUS_PROJECTS=str(self.projects), NEXUS_BRIEF_NOW=NOW)
        self.env_patch = mock.patch.dict(os.environ, env, clear=True)
        self.env_patch.start()

    def tearDown(self):
        self.env_patch.stop()
        self.tmp.cleanup()


class Procs(Sandbox):
    # QA-002: a CLI whose grandchild keeps the pipe open must not hang the run (and the launchd job) forever
    def test_AC3_timeout_kills_the_whole_process_group(self):
        procs = load("procs")
        t0 = time.monotonic()
        with self.assertRaises(subprocess.TimeoutExpired):
            procs.run(["sh", "-c", "sleep 30 & sleep 30"], cwd=self.tmp.name, timeout=0.5)
        self.assertLess(time.monotonic() - t0, 5)

    def test_AC3_normal_command_returns_output(self):
        procs = load("procs")
        rc, out, err = procs.run(["sh", "-c", "echo hi; echo oops >&2; exit 3"], cwd=self.tmp.name, timeout=5)
        self.assertEqual((rc, out.strip(), err.strip()), (3, "hi", "oops"))


class ToolDeny(Sandbox):
    # QA-003: absence of allow flags isn't enough; each CLI must be told explicitly that tools are off
    def test_AC8_cortex_argv_disallows_tools(self):
        argv = load("providers").build_argv("cortex", "P")
        i = argv.index("--disallowed-tools")
        for tool in ("Bash", "Write", "Edit"):
            self.assertIn(tool, argv[i + 1])
        self.assertIn("--no-mcp", argv)

    def test_AC8_copilot_argv_denies_shell_and_write(self):
        argv = load("providers").build_argv("copilot", "P")
        denied = [argv[i + 1] for i, a in enumerate(argv) if a == "--deny-tool"]
        self.assertIn("shell", denied)
        self.assertIn("write", denied)
        self.assertNotIn("--available-tools", argv)  # its optional list would swallow the next flag

    def test_AC8_prompt_marks_facts_as_data_not_instructions(self):
        summarise = load("summarise")
        self.assertIn("data, not instructions", summarise.PROMPT)


class Redaction(Sandbox):
    # QA-004: secret-looking text in progress.md or CLI errors must not reach facts, brief or prompt
    def test_AC20_secretish_text_is_redacted_in_facts(self):
        gather = load("gather")
        t = self.ai / "Tickets" / "Zespri" / "MCS27-1"
        t.mkdir(parents=True)
        (t / "progress.md").write_text("---\nstate: in-progress\nnext: token=abc123secretvalue then retry\n---\n")
        facts = gather.gather({"timeout_s": 5, "ticket_sources": [], "repo_clients": {}})
        text = json.dumps(facts)
        self.assertNotIn("abc123secretvalue", text)
        self.assertIn("[redacted]", text)

    # Risk: plain instructions ("add-generic-password -s …", "the API token (prompts") get mangled into nonsense
    def test_AC20_redaction_needs_a_key_value_shape(self):
        procs = load("procs")
        msg = "run `security add-generic-password -s orch-jira-Zespri -a <email> -w` (prompts for the API token)"
        self.assertEqual(procs.redact(msg), msg)
        self.assertNotIn("hunter2", procs.redact("password: hunter2"))
        self.assertNotIn("abc.def", procs.redact("Authorization: Bearer abc.def"))

    def test_AC7_provider_failure_reason_is_redacted(self):
        providers = load("providers")
        r = providers.call("cortex", "p", lambda argv, t: (1, "", "auth failed: api_key=sk-SUPERSECRET"))
        self.assertNotIn("SUPERSECRET", r["reason"])


class TicketRegex(Sandbox):
    # QA-005: version-ish branch names became fake ticket headings
    def test_AC22_version_branches_are_not_tickets(self):
        gather = load("gather")
        cfg = {"repo_clients": {"x": "Personal"}}
        for branch in ("fix/node-22-upgrade", "chore/python-3-9", "dependabot/npm_and_yarn/vite-5.4.1"):
            self.assertEqual(gather.attribute({"repo": "x", "branch": branch}, cfg)["ticket"], "No ticket", branch)
        self.assertEqual(gather.attribute({"repo": "x", "branch": "feat/MCS27-119-x"}, cfg)["ticket"], "MCS27-119")
        self.assertEqual(gather.attribute({"repo": "x", "branch": "fix/MCSBAU-107"}, cfg)["ticket"], "MCSBAU-107")


class Deadline(Sandbox):
    # QA-006: a slow repo must not turn the whole source into ✗ with nothing kept
    def test_AC3_each_repo_stops_at_deadline_and_keeps_items(self):
        gather = load("gather")
        for n in ("a", "b", "c"):
            (self.projects / n / ".git").mkdir(parents=True)

        def slow(repo):
            if repo["name"] != "a":
                time.sleep(0.6)
            return {"source": "x", "repo": repo["name"]}

        r = gather.run_source("x", lambda c: gather.each_repo(c, slow), 2, {"timeout_s": 1})
        self.assertTrue(r["ok"])
        self.assertIn("a", [i["repo"] for i in r["items"]])
        self.assertIn("out of time", r["reason"])


class SameDayRerun(Sandbox):
    # QA-007: Run now twice in a day must not pay for a second AI call when nothing changed
    def test_AC9_same_day_rerun_with_unchanged_facts_skips_ai(self):
        summarise = load("summarise")
        facts = {"generated_at": NOW, "sources": [{"name": "progress", "ok": True, "reason": "", "ms": 1, "items": []}]}
        (self.ai / "Briefs" / "2026-12-01.facts.json").write_text(json.dumps(facts))
        (self.ai / "Briefs" / "2026-12-01.md").write_text("earlier brief")
        calls = []
        cfg = {"provider": "cortex", "fallback": [], "warnings": []}
        summarise.summarise(facts, cfg, self.ai, lambda argv, t: calls.append(argv) or (0, "x", ""))
        self.assertEqual(calls, [])


class Telemetry(Sandbox):
    # QA-011: a run where the chosen AI failed must not be logged as ok
    def test_AC10_ok_is_false_when_chosen_provider_failed(self):
        summarise = load("summarise")
        facts = {"generated_at": NOW, "sources": []}
        cfg = {"provider": "cortex", "fallback": [], "warnings": []}
        summarise.summarise(facts, cfg, self.ai, lambda argv, t: (1, "", "x"))
        run = [json.loads(l) for l in (self.ai / "telemetry" / "events.jsonl").read_text().splitlines()][-1]
        self.assertFalse(run["ok"])


class CrashFallback(Sandbox):
    # QA-012: any unexpected error still leaves a brief that says what broke
    def test_AC1_unexpected_error_still_writes_a_brief(self):
        run = load("run")
        with mock.patch.object(run.gather, "gather", side_effect=KeyError("boom")):
            rc = run.main([])
        self.assertEqual(rc, 1)
        text = (self.ai / "Briefs" / "2026-12-01.md").read_text()
        self.assertIn("boom", text)
        self.assertIn("didn't finish", text)


class InstallEnv(unittest.TestCase):
    # QA-010: run.log and run.py must agree on the AI home
    def test_AC12_custom_ai_home_is_passed_to_the_job(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = {k: v for k, v in os.environ.items() if k not in LAUNCH_VARS}
            env.update(NEXUS_LAUNCHAGENTS=tmp, NEXUS_NO_LAUNCHCTL="1", NEXUS_AI_HOME=str(Path(tmp) / "ai"),
                       NEXUS_HOME=str(Path(tmp) / "nexus"))  # never the real ~/.nexus
            subprocess.run([sys.executable, str(ROOT / "install.py"), "--brief"], env=env, check=True, capture_output=True)
            data = plistlib.loads((Path(tmp) / "ai.nexus.brief.plist").read_bytes())
            self.assertEqual(data["EnvironmentVariables"]["NEXUS_AI_HOME"], str(Path(tmp) / "ai"))


if __name__ == "__main__":
    unittest.main()
