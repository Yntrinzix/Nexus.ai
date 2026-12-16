import importlib.machinery
import importlib.util
import io
import json
import os
import stat
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
loader = importlib.machinery.SourceFileLoader("nexus_fork_tmux", str(ROOT / "bin" / "nexus-fork"))
spec = importlib.util.spec_from_loader("nexus_fork_tmux", loader)
fork = importlib.util.module_from_spec(spec)
loader.exec_module(fork)

SID = "c1a0f77c-3d41-420e-8dfa-ee39197d8efc"
REC = {"agent": "copilot", "sessionId": SID, "cwd": "/tmp/repo", "title": "Fix bug", "pid": 4242}


class Env:
    def __init__(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        (self.home / "sessions").mkdir()
        (self.home / "sessions" / ("%s.json" % SID)).write_text(json.dumps(REC))
        (self.home / "lineage.json").write_text("{}")
        self.settings = self.home / "settings.json"
        self.patch = mock.patch.dict(os.environ, {"NEXUS_HOME": str(self.home), "NEXUS_SETTINGS": str(self.settings), "CORTEX_SESSION_ID": SID})
        self.requests = self.home / "requests"

    def __enter__(self):
        self.patch.start()
        return self

    def __exit__(self, *exc):
        self.patch.stop()
        self.tmp.cleanup()

    def app_up(self, pid=None):
        self.requests.mkdir(mode=0o700, exist_ok=True)
        (self.requests / ".app").write_text(str(pid or os.getpid()))

    def pending(self):
        return sorted(p for p in self.requests.glob("*.json")) if self.requests.exists() else []


def answer(path, status):
    """The app's result file: private, like the real one."""
    path.write_text(json.dumps({"status": status}))
    path.chmod(0o600)


def body(**over):
    base = fork.request_body("branch", "copilot", SID, 2, True, "/tmp/repo")
    base.update(over)
    return base


def run(argv):
    out, err = io.StringIO(), io.StringIO()
    with redirect_stdout(out), redirect_stderr(err):
        code = fork.main(argv)
    return code, out.getvalue(), err.getvalue()


class AppAlive(unittest.TestCase):
    def test_AC4_no_marker_means_not_running(self):
        with Env():
            self.assertFalse(fork.app_alive())

    def test_AC4_live_pid_means_running(self):
        with Env() as e:
            e.app_up()
            self.assertTrue(fork.app_alive())

    def test_AC4_dead_or_garbage_pid_means_not_running(self):
        with Env() as e:
            for text in ("999999999", "abc", "", "-1", "0"):
                e.requests.mkdir(mode=0o700, exist_ok=True)
                (e.requests / ".app").write_text(text)
                self.assertFalse(fork.app_alive(), text)


class RequestBody(unittest.TestCase):
    def test_AC5_carries_only_the_allowed_keys(self):
        b = fork.request_body("branch", "copilot", SID, 3, False, "/tmp/repo")
        self.assertEqual(set(b), {"v", "id", "kind", "agent", "parent", "number", "worktree", "cwd"})
        self.assertEqual((b["v"], b["kind"], b["agent"], b["parent"], b["number"], b["worktree"], b["cwd"]),
                         (1, "branch", "copilot", SID, 3, False, "/tmp/repo"))
        self.assertRegex(b["id"], r"^[A-Za-z0-9-]{8,64}$")

    def test_AC5_ids_are_unique(self):
        ids = {fork.request_body("branch", "copilot", SID, 1, True, "/tmp")["id"] for _ in range(50)}
        self.assertEqual(len(ids), 50)

    def test_AC5_handover_has_no_number(self):
        b = fork.request_body("handover", "cortex", SID, None, False, "/tmp/repo")
        self.assertNotIn("number", b)


class Submit(unittest.TestCase):
    def reply(self, e, status, claim=True):
        """Plays the app: claims the pending request and writes its result file."""
        def sleep(_):
            for p in e.pending():
                if claim:
                    p.rename(p.with_suffix(".claimed"))
                answer(e.requests / (p.stem + ".result"), status)
        return sleep

    def test_AC1_writes_a_private_atomic_request_and_returns_tmux_when_opened(self):
        with Env() as e:
            e.app_up()
            seen = {}
            inner = self.reply(e, "opened")

            def sleep(s):
                for p in e.pending():
                    seen["mode"] = stat.S_IMODE(p.lstat().st_mode)
                    seen["dir"] = stat.S_IMODE(e.requests.stat().st_mode)
                    seen["body"] = json.loads(p.read_text())
                inner(s)

            self.assertEqual(fork.submit_request(body(), sleep=sleep), "tmux")
            self.assertEqual(seen["mode"], 0o600)
            self.assertEqual(seen["dir"], 0o700)
            self.assertEqual(seen["body"]["parent"], SID)
            self.assertEqual(list(e.requests.glob("*.tmp")), [])

    def test_AC1_cleans_up_request_and_result_files(self):
        with Env() as e:
            e.app_up()
            fork.submit_request(body(), sleep=self.reply(e, "opened"))
            self.assertEqual([p.name for p in e.requests.iterdir()], [".app"])

    def test_AC4_unavailable_reply_falls_back(self):
        with Env() as e:
            e.app_up()
            self.assertIsNone(fork.submit_request(body(), sleep=self.reply(e, "unavailable")))

    def test_AC11_error_reply_is_an_error_not_a_fallback(self):
        with Env() as e:
            e.app_up()
            self.assertEqual(fork.submit_request(body(), sleep=self.reply(e, "error")), "error")

    def test_AC4_refused_reply_falls_back(self):
        with Env() as e:
            e.app_up()
            self.assertIsNone(fork.submit_request(body(), sleep=self.reply(e, "refused")))

    def test_AC4_no_reply_in_five_seconds_falls_back_and_removes_the_request(self):
        with Env() as e:
            e.app_up()
            clock = {"t": 0.0}

            def sleep(s):
                clock["t"] += s

            self.assertIsNone(fork.submit_request(body(), sleep=sleep, clock=lambda: clock["t"]))
            self.assertGreaterEqual(clock["t"], 5.0)
            self.assertLess(clock["t"], 6.0)
            self.assertEqual(e.pending(), [])

    def test_AC14_a_claimed_request_is_waited_for_never_launched_twice(self):
        with Env() as e:
            e.app_up()
            clock = {"t": 0.0}

            def sleep(s):
                clock["t"] += s
                if clock["t"] > 0.1:  # the app claims at once but only answers after 12 s
                    for p in e.pending():
                        p.rename(p.with_suffix(".claimed"))
                if clock["t"] >= 12:
                    for p in e.requests.glob("*.claimed"):
                        answer(e.requests / (p.stem + ".result"), "opened")

            self.assertEqual(fork.submit_request(body(), sleep=sleep, clock=lambda: clock["t"]), "tmux")

    def test_AC14_a_claimed_request_that_never_answers_is_an_error_not_a_second_launch(self):
        with Env() as e:
            e.app_up()
            clock = {"t": 0.0}

            def sleep(s):
                clock["t"] += s
                for p in e.pending():
                    p.rename(p.with_suffix(".claimed"))

            self.assertEqual(fork.submit_request(body(), sleep=sleep, clock=lambda: clock["t"]), "error")
            self.assertLessEqual(clock["t"], 36.0)

    def test_AC6_a_result_file_that_is_not_ours_is_not_trusted(self):
        with Env() as e:
            e.app_up()
            clock = {"t": 0.0}

            def sleep(s):
                clock["t"] += s
                for p in e.pending():
                    link = e.requests / (p.stem + ".result")
                    if not link.exists():
                        link.symlink_to("/etc/hosts")

            self.assertIsNone(fork.submit_request(body(), sleep=sleep, clock=lambda: clock["t"]))


class Main(unittest.TestCase):
    def test_AC1_branch_goes_to_tmux_and_opens_no_terminal(self):
        with Env() as e, mock.patch.object(fork, "open_terminal") as term, \
                mock.patch.object(fork, "app_alive", return_value=True), \
                mock.patch.object(fork, "submit_request", return_value="tmux") as sub:
            code, out, _ = run(["branch"])
            self.assertEqual(code, 0)
            term.assert_not_called()
            self.assertEqual(sub.call_count, 1)
            sent = sub.call_args[0][0]
            self.assertEqual((sent["kind"], sent["parent"], sent["agent"], sent["number"]), ("branch", SID, "copilot", 1))
            self.assertIn("tmux", out)

    def test_AC2_branch_n_sends_n_requests_with_consecutive_numbers(self):
        with Env(), mock.patch.object(fork, "open_terminal") as term, \
                mock.patch.object(fork, "app_alive", return_value=True), \
                mock.patch.object(fork, "submit_request", return_value="tmux") as sub:
            run(["branch", "3"])
            numbers = [c[0][0]["number"] for c in sub.call_args_list]
            self.assertEqual(numbers, [numbers[0], numbers[0] + 1, numbers[0] + 2])
            term.assert_not_called()

    def test_AC3_handover_writes_the_handover_then_requests_tmux(self):
        order = []
        with Env(), mock.patch.object(fork, "open_terminal") as term, \
                mock.patch.object(fork, "app_alive", return_value=True), \
                mock.patch.object(fork, "write_handover", side_effect=lambda r: order.append("handover")), \
                mock.patch.object(fork, "submit_request", side_effect=lambda b, **k: order.append(b["kind"]) or "tmux"):
            run(["handover"])
            self.assertEqual(order, ["handover", "handover"])
            term.assert_not_called()

    def test_AC4_app_not_running_uses_terminal_without_writing_a_request(self):
        with Env() as e, mock.patch.object(fork, "open_terminal", return_value="opened") as term, \
                mock.patch.object(fork, "submit_request") as sub:
            code, out, _ = run(["branch"])
            self.assertEqual(code, 0)
            sub.assert_not_called()
            term.assert_called_once()
            self.assertIn("terminal", out)
            self.assertEqual(e.pending(), [])

    def test_AC4_fallback_per_launch_when_the_app_does_not_answer(self):
        with Env(), mock.patch.object(fork, "open_terminal", return_value="opened") as term, \
                mock.patch.object(fork, "app_alive", return_value=True), \
                mock.patch.object(fork, "submit_request", return_value=None):
            run(["branch", "2"])
            self.assertEqual(term.call_count, 2)

    def test_AC11_a_failed_tmux_start_opens_no_terminal_and_exits_nonzero(self):
        with Env(), mock.patch.object(fork, "open_terminal") as term, \
                mock.patch.object(fork, "app_alive", return_value=True), \
                mock.patch.object(fork, "submit_request", return_value="error"):
            code, _, err = run(["branch"])
            term.assert_not_called()
            self.assertNotEqual(code, 0)
            self.assertIn("tmux", err)

    def test_AC8_here_and_cwd_send_worktree_false(self):
        with Env(), tempfile.TemporaryDirectory() as other, mock.patch.object(fork, "open_terminal"), \
                mock.patch.object(fork, "app_alive", return_value=True), \
                mock.patch.object(fork, "submit_request", return_value="tmux") as sub:
            run(["branch", "--here"])
            run(["branch", "--cwd", other])
            run(["branch"])
            flags = [c[0][0]["worktree"] for c in sub.call_args_list]
            self.assertEqual(flags, [False, False, True])
            self.assertEqual(sub.call_args_list[1][0][0]["cwd"], os.path.abspath(other))

    def test_AC12_dry_run_prints_path_and_body_and_writes_nothing(self):
        with Env() as e, mock.patch.object(fork, "open_terminal") as term, \
                mock.patch.object(fork, "app_alive", return_value=True), \
                mock.patch.object(fork, "submit_request") as sub:
            code, out, err = run(["branch", "--dry-run"])
            self.assertEqual(code, 0)
            sub.assert_not_called()
            term.assert_not_called()
            self.assertIn("path: tmux", err)
            line = [l for l in err.splitlines() if l.startswith("request: ")][0]
            self.assertEqual(json.loads(line[len("request: "):])["parent"], SID)
            self.assertEqual(e.pending(), [])
            self.assertTrue(out.startswith("cd "))  # stdout is still just the Terminal.app commands

    def test_AC12_dry_run_says_terminal_when_the_app_is_down(self):
        with Env():
            _, _, err = run(["branch", "--dry-run"])
            self.assertIn("path: terminal", err)


if __name__ == "__main__":
    unittest.main()
