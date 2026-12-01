"""AI adapters for the brief summary. Each builds an argv and runs it through an injectable runner.

The summary call never gets tools: no allow-tool, allow-all or bypass flags. The facts are in the prompt, so
there is nothing for the agent to go and do, and an unattended run can't act on anything.
"""

import re
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import procs  # noqa: E402

PROVIDERS = ("cortex", "copilot", "none")
ASKING = re.compile(r"\b(proceed|confirm|want me to|shall i|should i)\b", re.I)
# Probed 2026-12-01 with a canary file: Bash..Task (cortex) and shell/write (copilot) were refused.
# Skill and SqlExecute names for cortex are unverified; the facts-only default (D4) makes no AI call at all.
CORTEX_DENY = "Bash,Read,Write,Edit,Glob,Grep,WebFetch,Task,Skill,SqlExecute"
COPILOT_DENY = ("shell", "write")


def build_argv(provider, prompt):
    # Slim flags cut the harness context each call carries (measured 2026-12-01: copilot 117k -> 33k input tokens)
    if provider == "cortex":
        return ["cortex", "-p", prompt, "--no-mcp", "--disallowed-tools", CORTEX_DENY]
    if provider == "copilot":
        deny = [f for tool in COPILOT_DENY for f in ("--deny-tool", tool)]
        return ["copilot", "-p", prompt, "--no-ask-user", "--no-custom-instructions", "--disable-builtin-mcps", *deny]
    raise ValueError("no argv for provider %r" % provider)


def default_runner(cwd):
    def run(argv, timeout_s):
        return procs.run(argv, cwd, timeout_s)
    return run


def asks_instead_of_answering(text):
    last = next((line for line in reversed(text.strip().splitlines()) if line.strip()), "")
    return "?" in last and bool(ASKING.search(last))


def call(provider, prompt, runner, timeout_s=180):
    """{ok, text, reason, usage}. `none` always succeeds without running anything: the caller renders the facts."""
    if provider == "none":
        return {"ok": True, "text": "", "reason": "", "usage": None}
    try:
        rc, out, err = runner(build_argv(provider, prompt), timeout_s)
    except subprocess.TimeoutExpired:
        return {"ok": False, "text": "", "reason": "timeout after %ss" % timeout_s, "usage": None}
    except FileNotFoundError:
        return {"ok": False, "text": "", "reason": "%s not installed" % provider, "usage": None}
    except Exception as e:
        return {"ok": False, "text": "", "reason": "%s: %s" % (type(e).__name__, e), "usage": None}
    out = out or ""
    if rc != 0:
        detail = (err or out or "").strip().splitlines()
        reason = "exit %s: %s" % (rc, detail[-1] if detail else "no output")
        return {"ok": False, "text": "", "reason": procs.redact(reason), "usage": None}
    if not out.strip():
        return {"ok": False, "text": "", "reason": "empty output", "usage": None}
    if asks_instead_of_answering(out):
        return {"ok": False, "text": "", "reason": "asked a question instead of summarising", "usage": None}
    return {"ok": True, "text": out.strip(), "reason": "", "usage": None}
