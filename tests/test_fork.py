import importlib.machinery
import importlib.util
import io
import json
import os
import re
import subprocess
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "bin" / "nexus-fork"
GOLDEN = json.loads((ROOT / "tests" / "fixtures" / "fork-golden.json").read_text())

loader = importlib.machinery.SourceFileLoader("nexus_fork", str(SCRIPT))
spec = importlib.util.spec_from_loader("nexus_fork", loader)
fork = importlib.util.module_from_spec(spec)
loader.exec_module(fork)

SID = "c1a0f77c-3d41-420e-8dfa-ee39197d8efc"
AT = "2026-12-04T04:34:28.675Z"


class Home:
    """A throwaway NEXUS_HOME with session records and a lineage ledger."""

    def __init__(self, records=(), ledger=None, titles=None):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        (self.home / "sessions").mkdir()
        for r in records:
            (self.home / "sessions" / ("%s.json" % r["sessionId"])).write_text(json.dumps(r))
        (self.home / "lineage.json").write_text(json.dumps(ledger or {}))
        self.settings = self.home / "settings.json"  # never Archangel's real Nexus settings
        if titles is not None:
            self.settings.write_text(json.dumps({"keepOnTop": False, "titles": titles}))
        self.patch = mock.patch.dict(os.environ, {"NEXUS_HOME": str(self.home), "NEXUS_SETTINGS": str(self.settings)})

    def __enter__(self):
        self.patch.start()
        return self

    def __exit__(self, *exc):
        self.patch.stop()
        self.tmp.cleanup()


def record(**over):
    base = {"agent": "cortex", "sessionId": SID, "cwd": "/tmp/repo", "title": "Nexus Enhancement", "pid": 4242}
    base.update(over)
    return base


def run(argv):
    out, err = io.StringIO(), io.StringIO()
    with redirect_stdout(out), redirect_stderr(err):
        code = fork.main(argv)
    return code, out.getvalue(), err.getvalue()


class GoldenParity(unittest.TestCase):
    # Risk: CLI and app buttons drift; a chat-made branch would lose its lineage or recall pin.
    def test_matches_app_output(self):
        for c in GOLDEN:
            with self.subTest(agent=c["agent"], title=c["title"]):
                nolaunch = lambda cmd: re.sub(r"NEXUS_LAUNCH=[0-9a-f]{16} ", "", cmd)  # random per launch
                self.assertEqual(nolaunch(fork.branch_command(c["agent"], c["cwd"], c["id"], c["title"], c["at"], c["name"])), c["branch"])
                self.assertEqual(nolaunch(fork.branch_command(c["agent"], c["cwd"], c["id"], c["title"], c["at"], c["name"], False)), c["branchHere"])
                self.assertEqual(nolaunch(fork.continue_command(c["agent"], c["cwd"], c["id"], c["title"])), c["continue"])

    def test_refuses_unsafe_inputs(self):
        self.assertIsNone(fork.branch_command("cortex", "/tmp", "bad id; rm", "", AT, "x"))
        self.assertIsNone(fork.branch_command("bash", "/tmp", SID, "", AT, "x"))
        self.assertIsNone(fork.branch_command("cortex", "/tmp", SID, "", "yesterday", "x"))
        self.assertIsNone(fork.continue_command("cortex", "", SID, ""))


class FindSession(unittest.TestCase):
    def test_cortex_env_id(self):
        with Home([record()]):
            self.assertEqual(fork.find_session({"CORTEX_SESSION_ID": SID})["sessionId"], SID)

    def test_copilot_walks_up_to_known_pid(self):
        rec = record(agent="copilot", sessionId="943dca35", pid=300)
        chain = {500: 400, 400: 300, 300: 1}
        with Home([rec]):
            found = fork.find_session({}, start_pid=500, ppid=chain.get)
        self.assertEqual(found["sessionId"], "943dca35")

    def test_none_when_unknown(self):
        with Home([record(pid=999)]):
            self.assertIsNone(fork.find_session({}, start_pid=500, ppid={500: 1}.get))


class Plan(unittest.TestCase):
    def test_three_branches_number_after_existing(self):
        ledger = {"a": {"parentId": SID, "kind": "branch"}, "b": {"parentId": SID, "kind": "branch"},
                  "c": {"parentId": SID}, "d": {"parentId": "other", "kind": "branch"}}
        with Home([record()], ledger):
            commands = fork.plan("branch", 3, record(), AT)
        self.assertEqual(len(commands), 3)
        for n, c in zip((3, 4, 5), commands):
            self.assertIn("NEXUS_SESSION_TITLE='Nexus Enhancement (branch %d)'" % n, c)
            self.assertIn("NEXUS_LINK_KIND=branch", c)

    def test_back_to_back_runs_get_distinct_numbers(self):
        # Seen live: three separate `branch --cwd` runs were all titled "(branch 1)".
        sent = []
        with Home([record()], {"a": {"parentId": SID, "kind": "branch"}}), \
                mock.patch.dict(os.environ, {"CORTEX_SESSION_ID": SID}), \
                mock.patch.object(fork, "open_terminal", side_effect=lambda c: sent.append(c) or "opened"):
            for _ in range(3):
                self.assertEqual(run(["branch"])[0], 0)
            self.assertEqual(run(["branch", "2"])[0], 0)
            run(["branch", "--dry-run"])  # a dry run never uses up a number
            self.assertEqual(run(["branch"])[0], 0)
        titles = [c.split("NEXUS_SESSION_TITLE='")[1].split("'")[0] for c in sent]
        self.assertEqual(titles, ["Nexus Enhancement (branch %d)" % n for n in (2, 3, 4, 5, 6, 7)])

    def test_ac1_every_launch_carries_its_own_code(self):
        with Home([record()]):
            commands = fork.plan("branch", 3, record(), AT) + fork.plan("handover", 1, record(), AT)
        codes = [re.search(r"NEXUS_LAUNCH=([0-9a-f]{16}) ", c).group(1) for c in commands]
        self.assertEqual(len(set(codes)), 4)

    def test_handover_is_one_continuation(self):
        with Home([record()]):
            commands = fork.plan("handover", 1, record(), AT)
        self.assertEqual(len(commands), 1)
        self.assertNotIn("NEXUS_LINK_KIND", commands[0])
        self.assertIn("(cont.)", commands[0])


class Launcher(unittest.TestCase):
    # Risk: a long command typed into several starting shells gets mangled (seen live: 3 of 4 stuck at `quote>`).
    def test_short_line_runs_exact_command_from_private_self_deleting_file(self):
        with Home() as h, tempfile.TemporaryDirectory() as out:
            marker = Path(out) / "env"
            hostile = "Bob's \"x\" $(id) `id`"
            command = "cd %s && NEXUS_SESSION_TITLE=%s sh -c 'printf %%s \"$NEXUS_SESSION_TITLE\" > %s'" % (
                fork.shell_quote(out), fork.shell_quote(hostile), marker)
            line = fork.launcher(command)
            self.assertLess(len(line), 120)
            path = Path(line[len("sh '"):-1])
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertEqual((h.home / "launch").stat().st_mode & 0o777, 0o700)
            subprocess.run(["/bin/sh", "-c", line], check=True, timeout=10)
            self.assertEqual(marker.read_text(), hostile)
            self.assertFalse(path.exists())

    def test_opens_each_window_with_the_short_line(self):
        sent = []
        with Home(), mock.patch.object(fork.subprocess, "run", side_effect=lambda a, **k: sent.append(a) or mock.Mock(returncode=0, stderr="")):
            self.assertEqual(fork.open_terminal("cd /tmp && echo " + "x" * 1200), "opened")
        self.assertTrue(sent[0][-1].startswith("sh '"))
        self.assertLess(len(sent[0][-1]), 120)


class CardTitle(unittest.TestCase):
    """Branches from chat use the title Archangel gave the card, as the buttons do."""

    def branch_out(self, **home):
        with Home([record(title="Read and follow ~/.ai/docs/Nexus/x.md (handover from Archon)")], **home), \
                mock.patch.dict(os.environ, {"CORTEX_SESSION_ID": SID}), mock.patch.object(fork, "open_terminal"):
            return run(["branch", "--dry-run"])[1]

    # Risk: chat branches keep the raw first prompt while the card shows Archangel's name.
    def test_card_title_wins(self):
        out = self.branch_out(titles={SID: "Nexus Backlog"})
        self.assertIn("NEXUS_SESSION_TITLE='Nexus Backlog (branch 1)'", out)
        self.assertIn("'nexus-backlog-branch-1'", out)

    def test_falls_back_to_the_record_title(self):
        for titles in (None, {}, {"other": "x"}, {SID: "   "}, {SID: 7}):
            with self.subTest(titles=titles):
                self.assertIn("(handover from Archon) (branch 1)'", self.branch_out(titles=titles))

    def test_broken_settings_falls_back(self):
        with Home([record()]) as home, mock.patch.dict(os.environ, {"CORTEX_SESSION_ID": SID}):
            for junk in ("not json", "[]", '{"titles": ["a"]}'):
                home.settings.write_text(junk)
                self.assertEqual(fork.card_title(SID), "")

    def test_bad_session_id_reads_nothing(self):
        with Home(titles={"../x": "evil"}):
            self.assertEqual(fork.card_title("../x"), "")


class Cli(unittest.TestCase):
    def test_counts_outside_1_to_5_refused_and_nothing_opens(self):
        with mock.patch.object(fork, "open_terminal") as opener:
            for bad in ("0", "6", "50", "-1", "three"):
                self.assertEqual(run(["branch", bad])[0], 2, bad)
            self.assertEqual(run(["handover", "2"])[0], 2)
            self.assertEqual(run([])[0], 2)
        opener.assert_not_called()

    def test_no_session_is_clear_error(self):
        with Home(), mock.patch.dict(os.environ, {"CORTEX_SESSION_ID": "nope"}), \
                mock.patch.object(fork, "parent_pid", return_value=1), mock.patch.object(fork, "open_terminal") as opener:
            code, _, err = run(["branch"])
        self.assertEqual(code, 1)
        self.assertIn("can't tell which session", err)
        opener.assert_not_called()

    def test_dry_run_prints_and_opens_nothing(self):
        with Home([record()]), mock.patch.dict(os.environ, {"CORTEX_SESSION_ID": SID}), \
                mock.patch.object(fork, "open_terminal") as opener:
            code, out, _ = run(["branch", "2", "--dry-run"])
        self.assertEqual(code, 0)
        self.assertEqual(len(out.strip().splitlines()), 2)
        opener.assert_not_called()

    def test_cwd_opens_branch_in_another_folder_and_rejects_missing(self):
        with Home([record()]), mock.patch.dict(os.environ, {"CORTEX_SESSION_ID": SID}), \
                mock.patch.object(fork, "open_terminal") as opener, tempfile.TemporaryDirectory() as other:
            code, out, _ = run(["branch", "--cwd", other, "--dry-run"])
            self.assertEqual(code, 0)
            self.assertTrue(out.startswith("cd %s && " % fork.shell_quote(os.path.abspath(other))))
            self.assertEqual(run(["branch", "--cwd", "/no/such/dir"])[0], 2)
            self.assertEqual(run(["branch", "--cwd"])[0], 2)
        opener.assert_not_called()

    # Risk: a branch opens in the shared checkout (the 2026-12-07 double build) or ignores an opt-out.
    def test_branch_uses_worktree_unless_here_or_cwd_and_handover_never(self):
        with Home([record()]), mock.patch.dict(os.environ, {"CORTEX_SESSION_ID": SID}), \
                mock.patch.object(fork, "open_terminal") as opener, tempfile.TemporaryDirectory() as other:
            wrapped = 'cd "$(%s ' % fork.WORKTREE
            self.assertTrue(run(["branch", "--dry-run"])[1].startswith(wrapped))
            self.assertTrue(run(["branch", "--here", "--dry-run"])[1].startswith("cd '/tmp/repo' && "))
            self.assertTrue(run(["branch", "--cwd", other, "--dry-run"])[1].startswith("cd '%s' && " % os.path.abspath(other)))
            self.assertTrue(run(["handover", "--dry-run"])[1].startswith("cd '/tmp/repo' && "))
        opener.assert_not_called()

    def test_handover_written_before_terminal_opens(self):
        order = []
        with Home([record()]), mock.patch.dict(os.environ, {"CORTEX_SESSION_ID": SID}), \
                mock.patch.object(fork, "write_handover", side_effect=lambda r: order.append("handover")), \
                mock.patch.object(fork, "open_terminal", side_effect=lambda c: order.append("open") or "opened"):
            self.assertEqual(run(["handover"])[0], 0)
        self.assertEqual(order, ["handover", "open"])

    def test_missing_handover_script_still_opens(self):
        with tempfile.TemporaryDirectory() as fake_home, mock.patch.object(Path, "home", return_value=Path(fake_home)):
            err = io.StringIO()
            with redirect_stderr(err):
                self.assertFalse(fork.write_handover(record()))
        self.assertIn("not found", err.getvalue())


class Pair(unittest.TestCase):
    """AC21-AC23: the app links two sessions for Archangel, with no session of its own to speak for."""

    A, B, C = "aaaaaaaa-0000-4000-8000-000000000001", "bbbbbbbb-0000-4000-8000-000000000002", "cccccccc-0000-4000-8000-000000000003"

    def links(self, home):
        return json.loads((home.home / "links.json").read_text())

    def test_AC21_pair_link_is_symmetric_and_needs_no_session_record(self):
        with Home(), mock.patch.object(fork, "find_session", side_effect=AssertionError("no session needed")):
            code, out, _ = run(["pair", "link", self.A, self.B])
            self.assertEqual(code, 0)
            self.assertIn("linked", out)
            home = Path(os.environ["NEXUS_HOME"])
            table = json.loads((home / "links.json").read_text())
        self.assertEqual(table, {self.A: [self.B], self.B: [self.A]})

    def test_AC22_pair_unlink_drops_one_link_or_all_of_a_sessions_links(self):
        with Home() as h:
            run(["pair", "link", self.A, self.B])
            run(["pair", "link", self.A, self.C])
            self.assertEqual(run(["pair", "unlink", self.A, self.B])[0], 0)
            self.assertEqual(self.links(h), {self.A: [self.C], self.C: [self.A]})
            self.assertEqual(run(["pair", "unlink", self.A])[0], 0)
            self.assertEqual(self.links(h), {})
            self.assertEqual(run(["pair", "unlink", self.A])[0], 0, "nothing to drop is not an error")

    def test_AC23_pair_refuses_bad_ids_self_links_and_a_full_session(self):
        with Home() as h:
            for argv in (["pair", "link", self.A, self.A], ["pair", "link", "../x", self.B], ["pair", "link", self.A],
                         ["pair", "nope", self.A, self.B], ["pair"]):
                self.assertEqual(run(argv)[0], 2, argv)
            self.assertFalse((h.home / "links.json").exists())
            for n in range(4):
                run(["pair", "link", self.A, "dddddddd-0000-4000-8000-00000000000%d" % n])
            code, _, err = run(["pair", "link", self.A, self.B])
            self.assertEqual(code, 3)
            self.assertIn("4 links", err)


if __name__ == "__main__":
    unittest.main()
