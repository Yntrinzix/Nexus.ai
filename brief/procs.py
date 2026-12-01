"""Subprocess and redaction helpers shared by the brief's sources and AI adapters.

`run` starts each command in its own session, so a timeout kills the whole process group. Plain
`subprocess.run(timeout=)` only kills the direct child: a Node CLI's grandchildren keep the pipes open and the
read after the kill waits forever, holding the brief's lock, so launchd never starts the job again.
"""

import os
import re
import signal
import subprocess

# Key=value secrets, JWTs and long opaque runs (no hyphens, so ticket-style branch names survive)
SECRETISH = re.compile(r"(?i)\b(password|passwd|secret|token|api[_-]?key)\b\s*[:=]\s*\S+|\bbearer\s+\S+|eyJ[\w-]+\.[\w-]+\.[\w-]+|\b[A-Za-z0-9_]{32,}\b")


def redact(text):
    return SECRETISH.sub("[redacted]", text) if isinstance(text, str) else text


def run(argv, cwd, timeout, env=None):
    """(returncode, stdout, stderr); raises TimeoutExpired after killing the process group."""
    p = subprocess.Popen(argv, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                         stderr=subprocess.PIPE, text=True, start_new_session=True)
    try:
        out, err = p.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        try:
            p.communicate(timeout=2)
        except subprocess.TimeoutExpired:
            pass  # a process outside the group still holds a pipe; give up on its output
        raise subprocess.TimeoutExpired(argv, timeout) from None
    return p.returncode, out, err
