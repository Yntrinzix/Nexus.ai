import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "hooks"))
import family_link  # noqa: E402
import family_store as store  # noqa: E402

ME, Y, Z = "me-00000001", "linked-0000y", "other-00000z"
NOW = 1_800_000_000.0


class Links(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        self.env = mock.patch.dict(os.environ, {"NEXUS_HOME": str(self.home)})
        self.env.start()
        (self.home / "sessions").mkdir()
        (self.home / "lineage.json").write_text(json.dumps({Y: {"agent": "copilot", "title": "Ledger Y"}}))

    def tearDown(self):
        self.env.stop()
        self.tmp.cleanup()

    def live(self, sid, **over):
        rec = {"agent": "cortex", "sessionId": sid, "title": "Session Y", "repo": "nexus", "branch": "feat/x",
               "state": "thinking", "updated": 1, **over}
        (self.home / "sessions" / ("%s.json" % sid)).write_text(json.dumps(rec))

    def lines(self, at=NOW):
        return family_link.prompt(ME, {}, now=at)

    def test_AC_C1_line_only_when_the_linked_session_changed(self):
        self.live(Y)
        store.link(ME, Y)
        first = self.lines()
        self.assertEqual(len(first), 1)
        self.assertTrue(first[0].startswith("Linked Ledger Y: working · nexus/feat/x"))
        self.assertEqual(self.lines(), [])
        self.live(Y, state="done")
        self.assertEqual(self.lines(), [], "thinking/done flicker of a busy session is not news (QA-009)")
        self.live(Y, state="needs-you")
        self.assertEqual(self.lines(), ["Linked Ledger Y: waiting on Archangel · nexus/feat/x"])
        self.assertEqual(self.lines(), [])

    def test_AC_C2_first_line_after_linking_says_how_to_search_without_a_cutoff(self):
        self.live(Y)
        store.link(ME, Y)
        first = self.lines()[0]
        self.assertIn('recall.py search cortex %s "<words>"' % Y, first)
        self.assertNotIn("--before", first)
        self.assertLess(first.index("saved docs"), first.index("recall.py"), "docs first, recall as fallback")
        self.live(Y, state="needs-you")
        self.assertNotIn("recall.py", self.lines()[0])

    def test_AC_C3_unlinked_sessions_are_never_mentioned(self):
        self.live(Y)
        self.live(Z, title="Unrelated")
        self.assertEqual(self.lines(), [])
        store.link(ME, Y)
        self.assertNotIn("Unrelated", " ".join(self.lines()))
        store.unlink(ME, Y)
        self.live(Y, state="done")
        self.assertEqual(self.lines(), [])
        self.assertEqual(json.loads(family_link.seen_file(ME).read_text()), {})

    def test_AC_C4_fingerprint_is_stable_across_identical_records_and_the_clock(self):
        self.live(Y, docs=[{"path": "/h/.ai/Knowledge/a.md", "kind": "wrote", "at": 1}])
        store.link(ME, Y)
        self.lines()
        self.live(Y, docs=[{"path": "/h/.ai/Knowledge/a.md", "kind": "wrote", "at": 1}], updated=999)
        self.assertEqual(self.lines(at=NOW + 3600), [])
        a = family_link.fingerprint(family_link.snapshot({"state": "done", "repo": "r", "branch": "b"}))
        b = family_link.fingerprint(family_link.snapshot({"branch": "b", "repo": "r", "state": "done", "updated": 5}))
        self.assertEqual(a, b)

    def test_AC_C5_closed_linked_session_says_closed_with_ledger_title(self):
        store.link(ME, Y)
        first = self.lines()[0]
        self.assertTrue(first.startswith("Linked Ledger Y: closed"))
        self.assertIn("recall.py search copilot %s" % Y, first)
        self.assertEqual(self.lines(), [])

    def test_names_the_newest_written_doc_and_how_long_ago(self):
        at = int(NOW * 1000) - 3 * 60000
        self.live(Y, docs=[{"path": "/k/old.md", "kind": "wrote", "at": at - 9},
                           {"path": "/k/new.md", "kind": "wrote", "at": at},
                           {"path": "/k/read.md", "kind": "read", "at": at + 9}])
        store.link(ME, Y)
        self.assertIn("last wrote new.md 3m ago", self.lines()[0])

    def test_silent_and_writes_nothing_without_links(self):
        self.assertEqual(self.lines(), [])
        self.assertFalse(family_link.seen_file(ME).exists())

    def test_a_record_for_another_session_id_counts_as_closed(self):
        (self.home / "sessions" / ("%s.json" % Y)).write_text(json.dumps({"sessionId": Z, "state": "done"}))
        store.link(ME, Y)
        self.assertIn(": closed", self.lines()[0])


if __name__ == "__main__":
    unittest.main()


class LinkLimit(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.env = mock.patch.dict(os.environ, {"NEXUS_HOME": self.tmp.name})
        self.env.start()
        self.others = ["peer-0000000%d" % i for i in range(6)]

    def tearDown(self):
        self.env.stop()
        self.tmp.cleanup()

    def test_a_session_takes_up_to_four_links_and_refuses_a_fifth(self):
        for other in self.others[:4]:
            store.link(ME, other)
        with self.assertRaisesRegex(ValueError, "this session already has 4 links"):
            store.link(ME, self.others[4])
        self.assertEqual(store.linked(ME), sorted(self.others[:4]))
        self.assertEqual(store.linked(self.others[4]), [])

    def test_the_limit_applies_to_the_other_side_too(self):
        for other in self.others[:4]:
            store.link(Y, other)
        with self.assertRaisesRegex(ValueError, "that session already has 4 links"):
            store.link(ME, Y)
        self.assertEqual(store.linked(ME), [])

    def test_relinking_an_existing_pair_at_the_limit_is_fine(self):
        for other in self.others[:4]:
            store.link(ME, other)
        store.link(ME, self.others[0])
        self.assertEqual(len(store.linked(ME)), 4)

    def test_unlinking_frees_a_slot(self):
        for other in self.others[:4]:
            store.link(ME, other)
        store.unlink(ME, self.others[0])
        store.link(ME, self.others[4])
        self.assertIn(self.others[4], store.linked(ME))
