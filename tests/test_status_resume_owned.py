"""QA-003 (AC12): a resumed session's record follows the pane it now runs in."""
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_status import status  # noqa: E402  (loads hooks/status.py the way the other tests do)

OWNED = "nx-0123abcd"


class ResumeBranch(unittest.TestCase):
    def fire(self, d, env, pid):
        full = {"NEXUS_TAB_TITLE": "0", **env}
        base = {k: v for k, v in os.environ.items() if k not in ("NEXUS_SESSION", "TERM_SESSION_ID", "NEXUS_PREVIOUS_SESSION", "NEXUS_LINK_KIND", "NEXUS_SESSION_TITLE", "NEXUS_ROLE")}
        with mock.patch.dict(os.environ, {**base, **full}, clear=True), \
                mock.patch.object(status, "HOME", Path(d)), \
                mock.patch.object(status, "SESSIONS", Path(d) / "sessions"), \
                mock.patch.object(status, "where", return_value=("nexus", "", "")), \
                mock.patch.object(status, "agent_pid", return_value=pid), \
                mock.patch.object(status, "ttys", return_value=("/dev/ttys021", "/dev/ttys021")), \
                mock.patch.object(sys, "stdin", io.StringIO(json.dumps({"sessionId": "re-1", "cwd": d}))):
            status.main(["sessionStart", "--agent", "cortex"])
        return json.loads((Path(d) / "sessions" / "re-1.json").read_text())

    def test_AC12_QA003_resume_inside_tmux_makes_the_record_owned(self):
        with tempfile.TemporaryDirectory() as d:
            first = self.fire(d, {"TERM_SESSION_ID": "w0t0p0:ABC"}, 800)
            self.assertNotIn("nexusSession", first)
            rec = self.fire(d, {"NEXUS_SESSION": OWNED, "TERM_SESSION_ID": "w0t0p0:ABC"}, 900)
        self.assertEqual(rec["nexusSession"], OWNED)
        self.assertEqual(rec["termSessionId"], "")
        self.assertEqual(rec["tty"], "")

    def test_AC12_QA003_resume_outside_tmux_drops_a_stale_owner(self):
        with tempfile.TemporaryDirectory() as d:
            first = self.fire(d, {"NEXUS_SESSION": OWNED}, 800)
            self.assertEqual(first["nexusSession"], OWNED)
            rec = self.fire(d, {"TERM_SESSION_ID": "w0t0p0:XYZ"}, 900)
        self.assertNotIn("nexusSession", rec)
        self.assertEqual(rec["termSessionId"], "w0t0p0:XYZ")

    def test_AC12_QA003_invalid_session_name_on_resume_is_not_recorded(self):
        with tempfile.TemporaryDirectory() as d:
            self.fire(d, {"TERM_SESSION_ID": "w0t0p0:ABC"}, 800)
            rec = self.fire(d, {"NEXUS_SESSION": "nx-0123ABCD"}, 900)
        self.assertNotIn("nexusSession", rec)

    def test_AC12_QA003_same_process_start_changes_nothing(self):
        with tempfile.TemporaryDirectory() as d:
            self.fire(d, {"NEXUS_SESSION": OWNED}, 800)
            rec = self.fire(d, {"NEXUS_SESSION": OWNED}, 800)
        self.assertEqual(rec["nexusSession"], OWNED)


if __name__ == "__main__":
    unittest.main()
