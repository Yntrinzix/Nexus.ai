#!/usr/bin/env python3
"""Merge back: branches report to their parent, and nobody forgets to.

Prompt provider (loaded by hooks/family.py):
  - a parent with unread reports gets one nudge line; the reports themselves follow via the built-in notes
  - a branch's start commit is recorded on its first prompt, so its report can list the files it changed
  - a branch that has sat done for IDLE_MS and never reported gets a `merge` card alert (never agent text)

`nexus-fork report` builds its text with report_text() and calls mark_reported(). State lives in
$NEXUS_HOME/merge/<sid>.json (0600). Pure stdlib.
"""

import json
import os
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import family_store as store  # noqa: E402

IDLE_MS = 15 * 60 * 1000
FILES_MAX = 20
GIT_TIMEOUT_S = 1


def state_file(sid):
    return store.home() / "merge" / ("%s.json" % sid)


def load(sid):
    return store._json(state_file(sid), {})


def save(sid, value):
    store._write_json(state_file(sid), value)


def session(sid):
    return store._json(store.home() / "sessions" / ("%s.json" % sid), {})


def titles(ids=None):
    """Titles for `ids` only (the ledger keeps growing; this runs on every prompt)."""
    ledger = store._json(store.home() / "lineage.json", {})
    wanted = set(ids) if ids is not None else set(ledger)
    out = {k: v.get("title") or "" for k, v in ledger.items() if isinstance(v, dict) and k in wanted}
    for sid in list(out):
        rec = session(sid) if store.SESSION_ID.match(sid) else {}
        if rec.get("title") and not out[sid]:  # the card's title (lineage) wins over the hook's guess
            out[sid] = rec["title"]
    return out


def name(sid, known):
    return store.clean(known.get(sid) or "")[:60] or sid[:8]


def git(cwd, *args):
    try:
        done = subprocess.run(["git", "-C", cwd, *args], capture_output=True, text=True, timeout=GIT_TIMEOUT_S)
    except (OSError, subprocess.SubprocessError):
        return None
    return done.stdout if done.returncode == 0 else None


def record_start(sid, cwd):
    """First sight of a branch: remember HEAD so its report can say what changed. Never overwrites."""
    state = load(sid)
    if state.get("startCommit") or not cwd or not os.path.isdir(cwd):
        return state
    head = (git(cwd, "rev-parse", "HEAD") or "").strip()
    if len(head) == 40:
        state.update(startCommit=head, cwd=cwd, at=int(time.time() * 1000))
        save(sid, state)
    return state


def changed_files(sid, cwd=None):
    """Files changed since the recorded start commit (committed, staged, unstaged, untracked), or None."""
    state = load(sid)
    start, cwd = state.get("startCommit"), cwd or state.get("cwd")
    if not start or not cwd or not os.path.isdir(cwd):
        return None
    tracked = git(cwd, "diff", "--name-only", start)
    if tracked is None:
        return None
    untracked = git(cwd, "ls-files", "--others", "--exclude-standard", "--full-name") or ""  # root-relative, like diff
    return sorted({f for f in (tracked + untracked).splitlines() if f.strip()})


def report_text(sid, title, summary, cwd=None):
    """The report body: title, summary, files changed. Summary is trimmed first so files always fit the cap."""
    head = "Branch: %s" % (store.clean(title)[:60] or sid[:8])
    files = changed_files(sid, cwd)
    tail = ""
    if files is not None:
        shown = files[:FILES_MAX]
        more = " (+%d more)" % (len(files) - len(shown)) if len(files) > len(shown) else ""
        tail = "Files changed: %s%s" % (", ".join(shown) or "none", more)
        tail = tail[: store.NOTE_MAX // 2]
    room = store.NOTE_MAX - len(head) - len(tail) - 4
    body = store.clean(summary)
    body = body if len(body) <= room else body[: max(room - 1, 0)] + "…"
    return "\n".join(x for x in (head, body, tail) if x)


def mark_reported(sid, now=None):
    state = load(sid)
    state["reportedAt"] = int((now if now is not None else time.time()) * 1000)
    save(sid, state)
    store.set_alerts(sid, "merge", [])


def reported(sid, parent):
    """True once `sid` sent `parent` a report (mark_reported, or a report file still in the parent's inbox)."""
    if load(sid).get("reportedAt"):
        return True
    folder = store.inbox(parent)
    for path in list(folder.glob("*-%s-*.json" % sid)) + list((folder / "read").glob("*-%s-*.json" % sid)):
        note = store._read(path)
        if note and note.get("kind") == "report" and note.get("from") == sid:
            return True
    return False


def check_idle(child, parent, known, now_ms):
    """Set or clear `child`'s merge alert."""
    rec = session(child)
    idle = rec.get("state") == "done" and now_ms - int(rec.get("stateSince") or now_ms) >= IDLE_MS
    if idle and not reported(child, parent):
        store.set_alerts(child, "merge", [{"level": "warn", "text": "hasn't reported back to %s" % name(parent, known)}])
    elif store._json(store.alerts_file(child), {}).get("merge"):
        store.set_alerts(child, "merge", [])


def prompt(sid, payload, now=None):
    now_ms = int((now if now is not None else time.time()) * 1000)
    fam = store.family(sid)
    known = titles([sid] + ([fam["parent"]] if fam["parent"] else []) + fam["children"])
    if fam["parent"]:
        record_start(sid, session(sid).get("cwd") or payload.get("cwd"))
        if store._json(store.alerts_file(sid), {}).get("merge"):
            store.set_alerts(sid, "merge", [])  # it's working again, so not idle
    for child in fam["children"]:
        check_idle(child, sid, known, now_ms)
    senders = {n.get("from") for n in store.unread(sid) if n.get("kind") == "report" and n.get("from") in fam["children"]}
    if not senders:
        return []
    n = len(senders)
    return ["%d branch%s reported back. %s below." % (n, "" if n == 1 else "es", "Its note is" if n == 1 else "Their notes are")]


PROVIDES = {"prompt": prompt}
