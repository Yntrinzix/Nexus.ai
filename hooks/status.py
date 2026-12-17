#!/usr/bin/env python3
"""Nexus status hook for Copilot CLI and Cortex Code.

  status.py <event> --agent copilot|cortex      reads the hook payload on stdin

Keeps one file per live session at $NEXUS_HOME/sessions/<sessionId>.json (default ~/.nexus) so the
Nexus app can show what every terminal tab is doing. Works with both payload styles (camelCase and
snake_case). Never fails its caller: any error exits 0 silently, and nothing is printed to stdout.

States: idle (session open, no prompt yet), thinking, needs-you (permission prompt or question), done (turn
finished, your move), error. The file is removed when the session ends; its lock file is kept (another hook
process may still hold it) and orphans older than a day are swept on session start. Everything is private (0700/0600).
"""

import fcntl
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

HOME = Path(os.environ.get("NEXUS_HOME") or Path.home() / ".nexus")
SESSIONS = HOME / "sessions"
CLAIMS = HOME / "claims"
TITLE_MAX = 60
TICKET = re.compile(r"([A-Za-z][A-Za-z0-9]*-\d+)")
SECRETISH = re.compile(
    r"(?i)(password|passwd|secret|token|api[_-]?key|bearer)\s*[:=]?\s*\S+|[A-Za-z0-9_\-]{32,}|eyJ[\w-]+\.[\w-]+\.[\w-]+"
)
NEEDS_YOU = {"permission_prompt", "elicitation_dialog", "ask_user_question"}
GENERIC_QUESTION = {"", "information requested"}
SHELLS = {"sh", "bash", "zsh", "dash", "python", "python3", "env"}
LOCK_MAX_AGE = 24 * 3600

# Doc freshness: a tool event counts as a save only if a ~/.ai file it names changed just now. Reading a file
# doesn't move its mtime, so reads never count. The window covers the tool's own run time.
AI = Path(os.environ.get("NEXUS_AI_HOME") or Path.home() / ".ai")
DOC_AREAS = (("knowledgeSavedAt", ("Knowledge",)), ("docsUpdatedAt", ("Tickets", "docs")))
DOC_WINDOW_S = 15
DOC_PATH = re.compile(
    r"(?:~|\$HOME|\$\{HOME\}|/Users/[^/\s]+)/(?:\.ai/(?:Knowledge|Tickets|docs)|\.snowflake/cortex/knowledge|\.copilot/knowledge)"
    r"(?:/[^\s'\"`;|&<>()]*)?"
)
KNOWLEDGE_LINKS = (".snowflake/cortex/knowledge", ".copilot/knowledge")  # symlinks to ~/.ai/Knowledge


def event_kind(event):
    """Normalise both agents' event names to one vocabulary."""
    e = event.lower()
    return {
        "sessionstart": "start",
        "userpromptsubmit": "prompt",
        "userpromptsubmitted": "prompt",
        "notification": "notification",
        "permissionrequest": "permission",
        "pretooluse": "tool",
        "posttooluse": "tool",
        "posttoolusefailure": "tool",
        "stop": "stop",
        "agentstop": "stop",
        "erroroccurred": "error",
        "sessionend": "end",
    }.get(e, "")


def field(p, *names):
    for n in names:
        v = p.get(n)
        if v not in (None, ""):
            return v
    return None


def redact(text):
    return SECRETISH.sub("[redacted]", text)


def title_from_prompt(prompt):
    if not isinstance(prompt, str):
        return ""
    line = " ".join(prompt.split())
    if not line or line.startswith("/"):  # slash commands make poor titles
        return ""
    line = redact(line)
    return line if len(line) <= TITLE_MAX else line[: TITLE_MAX - 1].rstrip() + "…"


def git(cwd, *args):
    try:
        p = subprocess.run(["git", "-C", cwd, *args], capture_output=True, text=True, timeout=3)
        return p.stdout.strip() if p.returncode == 0 else ""
    except (OSError, subprocess.TimeoutExpired):
        return ""


def where(cwd):
    """(repo, branch, ticket). Outside git the repo is the folder name and branch is empty."""
    top = git(cwd, "rev-parse", "--show-toplevel")
    if not top:
        return Path(cwd).name or cwd, "", ""
    common = git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")
    repo = Path(common).parent.name if common.endswith(".git") else Path(top).name  # worktrees report the main repo
    branch = git(cwd, "branch", "--show-current")
    m = TICKET.search(branch.replace("/", " "))
    return repo, branch, (m.group(1).upper() if m else "")


def agent_pid():
    """The agent process: first ancestor that isn't a shell or interpreter wrapping this hook."""
    pid = os.getppid()
    for _ in range(6):
        try:
            out = subprocess.run(["ps", "-o", "ppid=,comm=", "-p", str(pid)], capture_output=True, text=True, timeout=2)
            ppid, comm = out.stdout.strip().split(None, 1)
        except (OSError, ValueError, subprocess.TimeoutExpired):
            return pid
        if Path(comm).name.lower() not in SHELLS:
            return pid
        pid = int(ppid)
    return pid


def dev(t):
    """ps tty column as a device path, or "" when the process has none."""
    if not t or t in ("??", "-"):
        return ""
    return t if t.startswith("/dev/") else "/dev/" + t


def ttys(pid):
    """(outer, inner): the tab's terminal device and the agent's own. Wrappers like kiro-cli-term run the shell on
    a nested pty Terminal.app doesn't know, so the tab is the highest ancestor with a tty. One ps call for all."""
    try:
        out = subprocess.run(["ps", "-A", "-o", "pid=,ppid=,tty="], capture_output=True, text=True, timeout=3).stdout
        procs = {}
        for line in out.splitlines():
            parts = line.split()
            if len(parts) >= 2:
                procs[int(parts[0])] = (int(parts[1]), dev(parts[2]) if len(parts) > 2 else "")
        inner = procs[pid][1] if pid in procs else ""
        outer, cur = inner, pid
        for _ in range(12):  # bounded: a cycle or deep tree can't hang the hook
            if cur <= 1 or cur not in procs:
                break
            ppid, t = procs[cur]
            if t:
                outer = t
            cur = ppid
        if outer:
            return outer, inner
    except (OSError, ValueError, subprocess.TimeoutExpired):
        pass
    t = os.environ.get("TTY", "")
    t = t if t.startswith("/dev/tty") and t != "/dev/tty" else ""  # Cortex hooks only see /dev/tty
    return t, t


def nexus_session():
    """The Nexus-owned tmux session name from the launch env, or "" when absent or malformed."""
    name = os.environ.get("NEXUS_SESSION", "")
    return name if re.fullmatch(r"nx-[0-9a-f]{8}", name) else ""


def session_ttys(pid):
    """Owned sessions run under tmux, so the ancestor walk would only find the terminal Nexus was launched from."""
    return ("", "") if nexus_session() else ttys(pid)


def tty_name(pid):
    """The tab's real terminal device."""
    return ttys(pid)[0]


def tool_args(p):
    """The tool's arguments as a dict, whichever way the agent sends them (same rules as guard.py)."""
    args = field(p, "tool_input", "toolArgs") or {}
    if isinstance(args, str):
        try:
            args = json.loads(args)
        except ValueError:
            args = {"command": args}
    return args if isinstance(args, dict) else {}


def doc_paths(p):
    """Paths this tool event names: its file argument, and any ~/.ai path written into a shell command."""
    args = tool_args(p)
    paths = [str(args[k]) for k in ("file_path", "path", "filePath") if isinstance(args.get(k), str)]
    command = str(args.get("command") or "")
    # The configured ~/.ai may live elsewhere (NEXUS_AI_HOME), so match its absolute path too.
    own = re.compile(re.escape(str(AI)) + r"(?:/[^\s'\"`;|&<>()]*)?")
    return paths + DOC_PATH.findall(command) + own.findall(command)


def doc_area(path):
    """The record key a path under ~/.ai belongs to, or None."""
    home = str(Path.home())
    raw = re.sub(r"^(~|\$HOME|\$\{HOME\})(?=/)", home, path.strip())
    for link in KNOWLEDGE_LINKS:
        raw = raw.replace("%s/%s" % (home, link), str(AI / "Knowledge"))
    try:
        rel = Path(os.path.abspath(raw)).relative_to(AI)
    except ValueError:
        return None
    if not rel.parts:
        return None
    for key, tops in DOC_AREAS:
        if rel.parts[0] in tops:
            return key
    return None


DOCS_MAX = 40


def resolve_doc(path):
    """Absolute path of a ~/.ai doc as written in a tool event (symlinks and ~/$HOME expanded)."""
    home = str(Path.home())
    raw = re.sub(r"^(~|\$HOME|\$\{HOME\})(?=/)", home, path.strip())
    for link in KNOWLEDGE_LINKS:
        raw = raw.replace("%s/%s" % (home, link), str(AI / "Knowledge"))
    return os.path.abspath(raw)


def doc_touches(p, now, mtime=lambda path: os.stat(path).st_mtime):
    """(.md path, "wrote"|"read") for each ~/.ai doc this event names that exists; changed just now = wrote."""
    touches = []
    for path in doc_paths(p):
        if not doc_area(path):
            continue
        full = resolve_doc(path)
        if not full.endswith(".md") or any(t[0] == full for t in touches):
            continue
        try:
            changed = mtime(full)
        except (OSError, ValueError):
            continue
        touches.append((full, "wrote" if changed * 1000 >= now - DOC_WINDOW_S * 1000 else "read"))
    return touches


def remember_docs(docs, touches, now):
    """Newest first, one entry per path; a write is never downgraded to a read."""
    old = {d.get("path"): d for d in docs if isinstance(d, dict) and isinstance(d.get("path"), str)}
    for path, kind in touches:
        prev = old.pop(path, None)
        if prev and prev.get("kind") == "wrote":
            kind = "wrote"
        old[path] = {"path": path, "kind": kind, "at": now}
    return sorted(old.values(), key=lambda d: -int(d.get("at") or 0))[:DOCS_MAX]


def doc_stamps(p, now, mtime=lambda path: os.stat(path).st_mtime):
    """Record keys to stamp with `now` (ms) for ~/.ai files this event changed within the window."""
    stamps = {}
    tool = str(field(p, "tool_name", "toolName") or "").lower()
    if "knowledge_add" in tool:  # Copilot's brain MCP writes ~/.ai/Knowledge itself
        stamps["knowledgeSavedAt"] = now
    for path in doc_paths(p):
        key = doc_area(path)
        if not key or key in stamps:
            continue
        try:
            changed = mtime(os.path.expanduser(path.replace("${HOME}", "~").replace("$HOME", "~")))
        except (OSError, ValueError):
            continue
        if changed * 1000 >= now - DOC_WINDOW_S * 1000:
            stamps[key] = now
    return stamps


def apply(rec, kind, p, now):
    """Pure state transition: returns the new record, or None to remove it."""
    if kind == "end":
        return None
    state = rec.get("state")
    if kind == "start":
        if not state:  # Copilot fires sessionStart after the first prompt; don't undo "thinking"
            rec["state"] = "idle"
        if not rec.get("title"):
            rec["title"] = title_from_prompt(field(p, "initialPrompt", "initial_prompt"))
    elif kind == "prompt":
        rec["previousPromptAt"], rec["promptAt"] = rec.get("promptAt"), now
        rec["state"] = "thinking"
        rec["waitingFor"] = ""
        if not rec.get("title"):
            rec["title"] = title_from_prompt(field(p, "prompt"))
    elif kind == "notification":
        ntype = field(p, "notification_type", "notificationType") or ""
        if ntype in NEEDS_YOU:  # shell/agent-completed notices don't change what the tab needs
            msg = " ".join(str(field(p, "message") or "").split())
            if msg.lower() in GENERIC_QUESTION:
                msg = "Question for you" if ntype != "permission_prompt" else "Permission needed"
            rec["state"] = "needs-you"
            rec["waitingFor"] = redact(msg)[:200]
            rec["needsYouSince"] = now
    elif kind == "permission":
        # Copilot fires permissionRequest even for auto-approved tools, so only Cortex's counts as waiting.
        if rec.get("agent") == "cortex":
            tool = field(p, "tool_name", "toolName") or "a tool"
            rec["state"] = "needs-you"
            rec["waitingFor"] = "Permission to run %s" % tool
            rec["needsYouSince"] = now
    elif kind == "tool":
        if state == "needs-you":  # a tool ran, so the prompt was answered
            rec["state"] = "thinking"
            rec["waitingFor"] = ""
    elif kind == "stop":
        rec["state"] = "done"
        rec["waitingFor"] = ""
    elif kind == "error":
        err = field(p, "error")
        msg = err.get("message", "") if isinstance(err, dict) else str(err or "")
        recoverable = p.get("recoverable")
        if recoverable is False or not state or state == "idle":
            rec["state"] = "error"
            rec["waitingFor"] = redact(" ".join(msg.split()))[:200]
    if not rec.get("state"):  # first sight of a session mid-turn (e.g. opened before install)
        rec["state"] = "thinking" if kind == "tool" else "idle"
    if rec.get("state") != "needs-you":
        rec.pop("needsYouSince", None)
    if rec.get("state") != state:  # only a real change restarts the clock, not every tool call
        rec["stateSince"] = now
    rec["updated"] = now
    return rec


def set_tab_title(tty, rec):
    if os.environ.get("NEXUS_TAB_TITLE", "1") == "0" or not tty.startswith("/dev/"):
        return
    icon = {"needs-you": "🔴", "thinking": "🟡", "done": "🟢", "error": "⚠️"}.get(rec.get("state"), "⚪")
    label = " · ".join(x for x in (rec.get("repo"), rec.get("title")) if x)
    safe = re.sub(r"[\x00-\x1f\x7f]", "", "%s %s" % (icon, label))
    try:
        with open(tty, "w") as t:
            t.write("\033]1;%s\007" % safe)  # OSC 1: tab title only, invisible in the TUI
    except OSError:
        pass


def forget(path):
    """Remove only the session file. The lock stays: unlinking it while another process holds the flock
    would let a third process lock a fresh inode and race it."""
    try:
        path.unlink()
    except OSError:
        pass


def private_dir(d, tighten=True):
    """Create d as 0700. An existing d is tightened only when tighten is set (i.e. it's ours to manage)."""
    existed = d.is_dir()
    d.mkdir(mode=0o700, parents=True, exist_ok=True)
    if (tighten or not existed) and d.stat().st_mode & 0o777 != 0o700:
        os.chmod(d, 0o700)


def open_private(path, flags):
    """Open (creating if needed) a 0600 file, tightening a pre-existing one."""
    fd = os.open(path, flags | os.O_CREAT, 0o600)
    try:
        if os.fstat(fd).st_mode & 0o777 != 0o600:
            os.fchmod(fd, 0o600)
    except OSError:
        os.close(fd)
        raise
    return fd


def sweep_locks(now):
    """Delete orphan .<id>.lock files: older than a day, no <id>.json, and not currently flocked. Never raises."""
    try:
        names = os.listdir(SESSIONS)
    except OSError:
        return
    for name in names:
        if not (name.startswith(".") and name.endswith(".lock")):
            continue
        try:
            f = SESSIONS / name
            if now - f.stat().st_mtime <= LOCK_MAX_AGE or (SESSIONS / (name[1:-5] + ".json")).exists():
                continue
            fd = os.open(f, os.O_RDONLY)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)  # held by a live hook: leave it
                if not (SESSIONS / (name[1:-5] + ".json")).exists():  # a hook may have written it meanwhile
                    f.unlink()
            except (BlockingIOError, OSError):
                pass
            finally:
                os.close(fd)
        except Exception:
            pass


def lock_session(lock_path, tries=3):
    """Open and flock the session lock, retrying if a sweep unlinked it under us (stranded inode)."""
    for attempt in range(tries):
        fd = open_private(lock_path, os.O_WRONLY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)  # tool events can arrive in parallel
            try:
                same = os.fstat(fd).st_ino == os.stat(lock_path).st_ino
            except FileNotFoundError:
                same = False
        except BaseException:
            os.close(fd)
            raise
        if same or attempt == tries - 1:
            return fd
        os.close(fd)
    return fd


def pid_has_other_record(pid, sid):
    """True when another session record already belongs to this agent process. Never raises."""
    if not pid:
        return False
    try:
        for f in SESSIONS.glob("*.json"):
            try:
                rec = json.loads(f.read_text())
            except (OSError, ValueError):
                continue
            if isinstance(rec, dict) and rec.get("pid") == pid and rec.get("sessionId") != sid:
                return True
    except OSError:
        pass
    return False


def claim_launch(code, pid=0, sid=""):
    """True for the one session that first presents this launch code.

    Nexus passes NEXUS_LAUNCH=<code> with the title and parent link. Agents the session starts (e.g. `copilot -p`)
    inherit all of it, so only the first claim may use it; the rest stay ordinary sessions.
    Older launchers set no code: the first session of an agent process claims, and any later session id in the
    same process (/new, /resume) is not the launched one.
    """
    if not code:
        if not pid:
            return True
        if pid_has_other_record(pid, sid):
            return False
        code = "pid-%d" % pid
    elif not re.fullmatch(r"[0-9a-f]{10,64}", code):
        return False
    try:
        private_dir(CLAIMS)
        os.close(os.open(CLAIMS / code, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
    except OSError:
        return False
    return True


def sweep_claims(now):
    """Launch claims only matter while their session starts; drop day-old ones. Never raises."""
    try:
        for f in CLAIMS.iterdir():
            if now - f.stat().st_mtime > LOCK_MAX_AGE:
                f.unlink()
    except OSError:
        pass


def agent_args(pid):
    try:
        out = subprocess.run(["ps", "-o", "args=", "-p", str(pid)], capture_output=True, text=True, timeout=2)
        return out.stdout.strip() if isinstance(out.stdout, str) else ""
    except Exception:  # a flag is a nicety; never lose the record over it
        return ""


def is_headless(args):
    """A one-shot run (`copilot -p <prompt>` / `--prompt`): no terminal session for a person to come back to."""
    return any(t in ("-p", "--prompt") or t.startswith("--prompt=") for t in args.split())


def headless_pid(pid):
    return bool(pid) and is_headless(agent_args(pid))


def overlord_launch(role):
    """True once for the session Nexus launched as Overlord.

    Nexus writes a one-time code to $NEXUS_HOME/overlord.launch and passes NEXUS_ROLE=overlord:<code>. The first
    session presenting it claims it and the file is removed, so agents Overlord starts (which inherit the variable)
    stay ordinary sessions instead of disappearing from the board.
    """
    m = re.fullmatch(r"overlord:([0-9a-f]{10,64})", role)
    path = HOME / "overlord.launch"
    if not m:
        return False
    try:
        if path.read_text().strip() != m.group(1):
            return False
        path.unlink()
    except OSError:
        return False
    return True


def main(argv):
    if len(argv) < 1:
        return
    event = argv[0]
    agent = argv[argv.index("--agent") + 1] if "--agent" in argv else "unknown"
    kind = event_kind(event)
    if not kind:
        return
    raw = sys.stdin.read() if not sys.stdin.isatty() else ""
    p = json.loads(raw) if raw.strip() else {}
    if not isinstance(p, dict):
        return
    sid = field(p, "sessionId", "session_id")
    if not sid or not re.fullmatch(r"[A-Za-z0-9._-]{1,128}", str(sid)):
        return
    if field(p, "agentId", "agent_id", "parentAgentId", "parent_agent_id"):
        return  # a subagent running inside the agent's own process: its work belongs to the parent card
    private_dir(HOME, tighten=not os.environ.get("NEXUS_HOME"))  # never chmod a user-supplied, pre-existing home
    private_dir(SESSIONS)
    path = SESSIONS / ("%s.json" % sid)
    now = int(time.time() * 1000)
    if kind == "start":
        try:
            sweep_locks(time.time())
            sweep_claims(time.time())
        except Exception:
            pass
    with os.fdopen(lock_session(SESSIONS / (".%s.lock" % sid)), "w"):
        try:
            rec = json.loads(path.read_text())
        except (OSError, ValueError):
            rec = {}
        if not rec:
            if kind == "end":
                forget(path)
                return
            cwd = field(p, "cwd") or os.getcwd()
            repo, branch, ticket = where(cwd)
            pid = agent_pid()
            tty, inner = session_ttys(pid)
            owned = nexus_session()
            rec = {
                "agent": agent,
                "sessionId": sid,
                "cwd": cwd,
                "repo": repo,
                "branch": branch,
                "ticket": ticket,
                "title": ticket,
                "tty": tty,
                "termSessionId": "" if owned else os.environ.get("TERM_SESSION_ID", ""),
                "pid": pid,
                "started": now,
            }
            if owned:
                rec["nexusSession"] = owned
            if inner and inner != tty:  # informational: the nested pty the agent actually runs on
                rec["innerTty"] = inner
            if overlord_launch(os.environ.get("NEXUS_ROLE", "")):  # Nexus "Activate Overlord": pinned, not listed
                rec["role"] = "overlord"
                rec["title"] = "Overlord"
            if headless_pid(pid):
                rec["headless"] = True
            parent = os.environ.get("NEXUS_PREVIOUS_SESSION", "")
            if re.fullmatch(r"[A-Za-z0-9._-]{1,128}", parent) and parent != sid and claim_launch(os.environ.get("NEXUS_LAUNCH", ""), pid, sid):  # set by Nexus "Continue"
                rec["previousSessionId"] = parent
                if os.environ.get("NEXUS_LINK_KIND") == "branch":  # a branch, not a continuation
                    rec["linkKind"] = "branch"
                title = " ".join(os.environ.get("NEXUS_SESSION_TITLE", "").split())  # parent's, set by Nexus
                if title:
                    rec["title"] = redact(title)[:TITLE_MAX]
        elif kind == "start":  # a resumed session runs under a new agent process
            pid = agent_pid()
            if pid and pid != rec.get("pid"):
                rec["pid"] = pid
                rec["tty"], inner = session_ttys(pid)
                if inner and inner != rec["tty"]:
                    rec["innerTty"] = inner
                owned = nexus_session()
                if owned:  # resumed inside Nexus's tmux: the record follows the pane
                    rec["nexusSession"] = owned
                    rec["termSessionId"] = ""
                else:  # resumed in Terminal: any earlier owner is stale
                    rec.pop("nexusSession", None)
                    rec["termSessionId"] = os.environ.get("TERM_SESSION_ID", "")
        new = apply(rec, kind, p, now)
        if new is None:
            forget(path)
            return
        if kind == "tool":
            try:
                new.update(doc_stamps(p, now))
                touches = doc_touches(p, now)
                if touches:
                    new["docs"] = remember_docs(new.get("docs") or [], touches, now)
            except Exception:  # freshness is a nicety; never lose the state update over it
                pass
        tmp = SESSIONS / (".%s.tmp" % sid)
        with os.fdopen(open_private(tmp, os.O_WRONLY | os.O_TRUNC), "w", encoding="utf-8") as t:
            t.write(json.dumps(new, ensure_ascii=False))
        os.replace(tmp, path)
    set_tab_title(new.get("tty", ""), new)
    if kind == "prompt" and not new.get("headless"):
        try:
            sys.path.insert(0, str(Path(__file__).resolve().parent))
            import family_store
            family_store.check_delivery(str(sid), new.get("previousPromptAt"), now)
        except Exception:  # a card warning is a nicety; never break the status hook over it
            pass


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except Exception:
        pass
    sys.exit(0)
