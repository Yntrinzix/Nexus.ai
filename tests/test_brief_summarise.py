import importlib.util
import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
BRIEF = ROOT / "brief"
FIXTURES = ROOT / "tests" / "fixtures" / "brief"
LAUNCH_VARS = {"NEXUS_PREVIOUS_SESSION", "NEXUS_LINK_KIND", "NEXUS_SESSION_TITLE"}
NOW = "2026-12-01T08:30:00"
ALLOW_FLAGS = ("allow-tool", "allow-all", "--yolo", "bypass", "dangerously", "allow_tool")


def load(name):
    spec = importlib.util.spec_from_file_location("brief_" + name, BRIEF / ("%s.py" % name))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def facts(**over):
    f = {
        "generated_at": NOW,
        "sources": [
            {"name": "progress", "ok": True, "reason": "", "ms": 3, "items": [
                {"client": "Zespri", "ticket": "MCS27-110", "state": "in-progress", "next": "Fix tooltip copy"}]},
            {"name": "gh", "ok": False, "reason": "auth expired", "ms": 12, "items": []},
        ],
    }
    f.update(over)
    return f


class FakeRunner:
    """Scripted stand-in for subprocess; maps argv[0] to (rc, stdout, stderr)."""

    def __init__(self, script):
        self.script = script
        self.calls = []

    def __call__(self, argv, timeout_s):
        self.calls.append(argv)
        out = self.script.get(argv[0], (127, "", "not scripted"))
        if isinstance(out, Exception):
            raise out
        return out


class Sandbox(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.ai = Path(self.tmp.name) / "ai"
        (self.ai / "Briefs").mkdir(parents=True)
        inherited = {k: v for k, v in os.environ.items() if k not in LAUNCH_VARS}
        self.env_patch = mock.patch.dict(os.environ, dict(inherited, NEXUS_AI_HOME=str(self.ai), NEXUS_BRIEF_NOW=NOW), clear=True)
        self.env_patch.start()
        self.summarise = load("summarise")
        self.providers = load("providers")

    def tearDown(self):
        self.env_patch.stop()
        self.tmp.cleanup()

    def config(self, cfg):
        (self.ai / "Briefs" / "config.json").write_text(json.dumps(cfg))
        return self.summarise.load_config(self.ai)

    def brief_text(self, result):
        return Path(result["path"]).read_text()


class LoadConfig(Sandbox):
    # Risk: no config file crashes the unattended run instead of degrading to plain facts
    def test_AC5_missing_config_is_none_with_warning(self):
        cfg = self.summarise.load_config(self.ai)
        self.assertEqual(cfg["provider"], "none")
        self.assertTrue(cfg["warnings"])

    # Risk: a half-saved config.json (malformed JSON) takes the brief down
    def test_AC5_malformed_json_is_none_with_warning(self):
        shutil.copy(FIXTURES / "config-malformed.json", self.ai / "Briefs" / "config.json")
        cfg = self.summarise.load_config(self.ai)
        self.assertEqual(cfg["provider"], "none")
        self.assertTrue(cfg["warnings"])

    # Risk: an unknown provider name is passed to subprocess as a binary
    def test_AC5_unknown_provider_is_none_with_warning(self):
        cfg = self.config({"provider": "rm -rf", "fallback": []})
        self.assertEqual(cfg["provider"], "none")
        self.assertTrue(cfg["warnings"])

    # Risk: valid config is rejected and the user's choice ignored
    def test_AC5_valid_config_respected(self):
        cfg = self.config({"provider": "copilot", "fallback": ["cortex", "none"]})
        self.assertEqual(cfg["provider"], "copilot")
        self.assertEqual(cfg["fallback"], ["cortex", "none"])
        self.assertFalse(cfg.get("warnings"))

    # Risk: config that is valid JSON but not an object (list/str) crashes .get()
    def test_AC5_non_object_json_is_none_with_warning(self):
        (self.ai / "Briefs" / "config.json").write_text("[1, 2]")
        cfg = self.summarise.load_config(self.ai)
        self.assertEqual(cfg["provider"], "none")
        self.assertTrue(cfg["warnings"])

    # Risk: the config warning is computed but never shown, so the user doesn't know AI is off
    def test_AC5_warning_appears_in_brief(self):
        cfg = self.summarise.load_config(self.ai)
        res = self.summarise.summarise(facts(), cfg, self.ai, FakeRunner({}))
        self.assertIn(cfg["warnings"][0], self.brief_text(res))


class Providers(Sandbox):
    # Risk: an unattended AI run is granted tools and acts (pushes, edits) with nobody watching
    def test_AC8_no_allow_tool_flags_in_argv(self):
        for p in ("cortex", "copilot"):
            argv = self.providers.build_argv(p, "PROMPT")
            self.assertIsInstance(argv, list)
            joined = " ".join(argv).lower()
            for flag in ALLOW_FLAGS:
                self.assertNotIn(flag, joined, (p, argv))

    # Risk: facts are lost from the prompt, or prompt is shell-interpolated
    def test_AC8_prompt_passed_as_single_argv_element(self):
        prompt = 'facts: {"a": "$(touch /tmp/pwn)"}'
        for p in ("cortex", "copilot"):
            self.assertIn(prompt, self.providers.build_argv(p, prompt))

    # Risk: crashing CLI is reported as success with stderr as the brief
    def test_AC6_nonzero_exit_fails(self):
        r = self.providers.call("cortex", "p", FakeRunner({"cortex": (1, "partial", "boom")}))
        self.assertFalse(r["ok"])
        self.assertTrue(r["reason"])

    # Risk: an empty brief is written as if summarised
    def test_AC6_empty_output_fails(self):
        for out in ("", "   \n\n"):
            r = self.providers.call("cortex", "p", FakeRunner({"cortex": (0, out, "")}))
            self.assertFalse(r["ok"], repr(out))

    # Risk: AI asks permission instead of summarising, and that question becomes the brief
    def test_AC6_falls_back_when_provider_asks_a_question(self):
        for tail in ("Do you want me to proceed?", "Shall I confirm these changes?", "Want me to open the PRs?"):
            out = "Here is what I found.\n" + tail + "\n"
            r = self.providers.call("copilot", "p", FakeRunner({"copilot": (0, out, "")}))
            self.assertFalse(r["ok"], tail)

    # Risk: a legitimate summary containing a question mark is wrongly rejected
    def test_AC6_question_mark_without_ask_words_is_ok(self):
        out = "## Zespri\n- MCS27-110: why is the tooltip wrong? Fix copy.\n- All good.\n"
        r = self.providers.call("cortex", "p", FakeRunner({"cortex": (0, out, "")}))
        self.assertTrue(r["ok"])
        self.assertIn("MCS27-110", r["text"])

    # Risk: a hung CLI (TimeoutExpired) escapes and kills the run
    def test_AC6_runner_timeout_fails_cleanly(self):
        import subprocess
        r = self.providers.call("cortex", "p", FakeRunner({"cortex": subprocess.TimeoutExpired("cortex", 1)}))
        self.assertFalse(r["ok"])
        self.assertIn("timeout", r["reason"].lower())

    # Risk: `none` shells out and can fail, breaking the guaranteed last resort
    def test_AC6_none_never_calls_runner(self):
        runner = FakeRunner({})
        r = self.providers.call("none", "p", runner)
        self.assertTrue(r["ok"])
        self.assertEqual(runner.calls, [])


class Summarise(Sandbox):
    # Risk: primary fails and no fallback is attempted
    def test_AC6_AC7_fallback_chain_and_footer(self):
        cfg = self.config({"provider": "cortex", "fallback": ["copilot", "none"]})
        runner = FakeRunner({"cortex": (2, "", "auth"), "copilot": (0, "## Zespri\nSummary body\n", "")})
        res = self.summarise.summarise(facts(), cfg, self.ai, runner)
        self.assertEqual(res["provider_used"], "copilot")
        self.assertEqual([f["provider"] for f in res["failures"]], ["cortex"])
        self.assertEqual(Path(res["path"]), self.ai / "Briefs" / "2026-12-01.md")
        text = self.brief_text(res)
        self.assertIn("Summary body", text)
        footer = text.strip().splitlines()[-1]
        self.assertIn("copilot", footer)
        self.assertIn("cortex", footer)

    # Risk: all AIs down at 08:30 means no brief at all
    def test_AC6_all_providers_fail_none_still_writes(self):
        cfg = self.config({"provider": "cortex", "fallback": ["copilot"]})
        runner = FakeRunner({"cortex": (0, "", ""), "copilot": (0, "Proceed? Want me to proceed?", "")})
        res = self.summarise.summarise(facts(), cfg, self.ai, runner)
        self.assertEqual(res["provider_used"], "none")
        self.assertEqual({f["provider"] for f in res["failures"]}, {"cortex", "copilot"})
        text = self.brief_text(res)
        self.assertIn("MCS27-110", text)  # facts rendered as markdown
        self.assertIn("✗", text)  # failing gh source is visible
        self.assertIn("auth expired", text)

    # Risk: footer hides why earlier providers failed, so the user can't fix auth
    def test_AC7_footer_includes_failure_reason(self):
        cfg = self.config({"provider": "cortex", "fallback": ["none"]})
        res = self.summarise.summarise(facts(), cfg, self.ai, FakeRunner({"cortex": (3, "", "token revoked")}))
        self.assertTrue(res["failures"][0]["reason"])
        self.assertIn(res["failures"][0]["reason"], self.brief_text(res))

    # Risk: unchanged facts burn AI tokens every morning
    def test_AC9_unchanged_facts_skip_ai(self):
        prev = facts(generated_at="2026-11-30T08:30:00")
        (self.ai / "Briefs" / "2026-11-30.facts.json").write_text(json.dumps(prev))
        (self.ai / "Briefs" / "2026-11-30.md").write_text("old brief")
        cfg = self.config({"provider": "cortex", "fallback": ["none"]})
        runner = FakeRunner({"cortex": (0, "should not be used", "")})
        res = self.summarise.summarise(facts(), cfg, self.ai, runner)
        self.assertEqual(runner.calls, [])
        self.assertIn("No changes since 2026-11-30", self.brief_text(res))

    # Risk: change detection is too eager and skips the AI when items actually changed
    def test_AC9_changed_facts_call_ai(self):
        prev = facts(generated_at="2026-11-30T08:30:00")
        prev["sources"][0]["items"][0]["state"] = "blocked"
        (self.ai / "Briefs" / "2026-11-30.facts.json").write_text(json.dumps(prev))
        cfg = self.config({"provider": "cortex", "fallback": ["none"]})
        runner = FakeRunner({"cortex": (0, "Fresh summary\n", "")})
        res = self.summarise.summarise(facts(), cfg, self.ai, runner)
        self.assertEqual(len(runner.calls), 1)
        self.assertNotIn("No changes since", self.brief_text(res))

    # Risk: no telemetry means cost regressions (AC11's 117k tokens) go unseen
    def test_AC10_appends_brief_run_event(self):
        log = self.ai / "telemetry" / "events.jsonl"
        log.parent.mkdir(parents=True)
        log.write_text(json.dumps({"event": "other"}) + "\n")
        cfg = self.config({"provider": "cortex", "fallback": ["none"]})
        self.summarise.summarise(facts(), cfg, self.ai, FakeRunner({"cortex": (0, "ok summary\n", "")}))
        self.summarise.summarise(facts(), cfg, self.ai, FakeRunner({"cortex": (1, "", "x")}))
        lines = [json.loads(l) for l in log.read_text().splitlines()]
        self.assertEqual(lines[0], {"event": "other"})  # appended, not overwritten
        runs = [l for l in lines if l.get("event") == "brief.run"]
        self.assertEqual(len(runs), 2)
        for r in runs:
            self.assertTrue({"provider", "ok", "duration_ms"} <= set(r))
            self.assertIsInstance(r["duration_ms"], int)


class RenderGrouped(Sandbox):
    ITEMS = [
        {"client": "Zespri", "ticket": "MCS27-110", "text": "zespri-one"},
        {"client": "QriousLabs", "ticket": "QGPT-7", "text": "qrious-one"},
        {"client": "Zespri", "ticket": "No ticket", "text": "zespri-loose"},
        {"client": "Unassigned", "ticket": "No ticket", "text": "orphan"},
        {"client": "Zespri", "ticket": "MCS27-110", "text": "zespri-two"},
    ]

    def sections(self, md):
        out, client = {}, None
        for line in md.splitlines():
            if line.startswith("## "):
                client = line[3:].strip()
                self.assertNotIn(client, out, "client heading repeated")
                out[client] = []
            elif client:
                out[client].append(line)
        return out

    # Risk: a Zespri item shows under the Qrious heading, leaking client work into the wrong context
    def test_AC23_items_never_under_another_clients_heading(self):
        md = self.summarise.render_grouped(self.ITEMS)
        secs = self.sections(md)
        self.assertEqual(set(secs), {"Zespri", "QriousLabs", "Unassigned"})
        for item in self.ITEMS:
            for client, lines in secs.items():
                present = any(item["text"] in l for l in lines)
                self.assertEqual(present, client == item["client"], (item, client))

    # Risk: tickets aren't sub-grouped, so same-ticket items scatter
    def test_AC23_ticket_subheadings_within_client(self):
        secs = self.sections(self.summarise.render_grouped(self.ITEMS))
        z = secs["Zespri"]
        self.assertEqual(sum(1 for l in z if l.strip() == "### MCS27-110"), 1)
        self.assertIn("### No ticket", [l.strip() for l in z])

    # Risk: empty input crashes rendering on a quiet morning
    def test_AC23_empty_items_render(self):
        self.assertIsInstance(self.summarise.render_grouped([]), str)


if __name__ == "__main__":
    unittest.main()
