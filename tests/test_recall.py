import importlib.util
import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parent.parent / "hooks" / "recall.py"
spec = importlib.util.spec_from_file_location("recall", SCRIPT)
recall = importlib.util.module_from_spec(spec)
spec.loader.exec_module(recall)

SID = "7ff424e1-7a20-4591-8f37-896cce02156c"


def event(kind, text, ts):
    return json.dumps({"type": kind, "timestamp": ts, "data": {"content": text}})


class Recall(unittest.TestCase):
    """Lazy recall over a fake Copilot log: small output, pinned in time, honest when nothing matches."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        home = Path(self.tmp.name)
        folder = home / ".copilot" / "session-state" / SID
        folder.mkdir(parents=True)
        lines = [
            event("user.message", "Plan the Jev rollout for Zespri", "2026-11-30T01:00:00Z"),
            event("assistant.message", "Jev rollout: three stages, start with PPE " + "x" * 2000, "2026-11-30T01:00:05Z"),
            event("tool.execution_start", "ignored", "2026-11-30T01:00:06Z"),
            event("user.message", "<system-reminder>noise</system-reminder> now cortex hooks", "2026-11-30T02:00:00Z"),
            event("user.message", "after the branch: Jev budget", "2026-11-30T05:00:00Z"),
        ]
        (folder / "events.jsonl").write_text("\n".join(lines + ["not json"]))
        patcher = mock.patch.object(recall.Path, "home", return_value=home)
        patcher.start()
        self.addCleanup(patcher.stop)

    def run_cli(self, *args):
        out = io.StringIO()
        with redirect_stdout(out):
            code = recall.main(list(args))
        return code, out.getvalue()

    def test_index_lists_only_my_messages_before_the_branch(self):
        code, out = self.run_cli("index", "copilot", SID, "--before", "2026-11-30T03:00:00Z")
        self.assertEqual(code, 0)
        self.assertIn("Plan the Jev rollout", out)
        self.assertIn("now cortex hooks", out)
        self.assertNotIn("noise", out)
        self.assertNotIn("Jev budget", out)  # pinned: written after the branch
        self.assertNotIn("three stages", out)  # the agent's replies aren't in the index

    def test_search_returns_capped_excerpts_and_respects_the_pin(self):
        code, out = self.run_cli("search", "copilot", SID, "jev rollout", "--before", "2026-11-30T03:00:00Z")
        self.assertEqual(code, 0)
        self.assertIn("three stages", out)
        self.assertNotIn("Jev budget", out)
        self.assertLess(len(out), recall.SEARCH_MAX + 200)

    def test_search_says_so_when_nothing_matches(self):
        _, out = self.run_cli("search", "copilot", SID, "kubernetes")
        self.assertIn("Nothing in the parent session matches", out)

    def test_rejects_bad_ids_and_agents(self):
        self.assertEqual(self.run_cli("index", "copilot", "../etc")[0], 2)
        self.assertEqual(self.run_cli("index", "kiro", SID)[0], 2)

    def test_cortex_reads_the_transcript_through_a_file_not_a_pipe(self):
        rows = [
            {"role": "user", "content": [{"type": "text", "text": "Jev question"}], "userSentTime": "2026-11-30T01:00:00Z"},
            {"role": "user", "content": [{"type": "tool_result", "tool_result": {}}], "userSentTime": "2026-11-30T01:00:01Z"},
            {"role": "assistant", "content": [{"type": "text", "text": "Jev answer"}]},
        ]

        def fake_run(args, stdout, **_kw):
            self.assertNotEqual(stdout, recall.subprocess.PIPE)
            stdout.write("\n".join(json.dumps(r) for r in rows))

        with mock.patch.object(recall.subprocess, "run", side_effect=fake_run):
            got = recall.messages("cortex", SID, "")
        self.assertEqual([(r[0], r[2]) for r in got], [("user", "Jev question"), ("assistant", "Jev answer")])


if __name__ == "__main__":
    unittest.main()
