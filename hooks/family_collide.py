#!/usr/bin/env python3
"""Collision warning: two live sessions editing the same file, or sharing one checkout.

A family.py tool provider. On each PreToolUse that names a file it records {toplevel, file, sid, at} in
$NEXUS_HOME/writes/<sid>.json (0600, last WRITES_MAX), then compares with other live sessions' writes.
Same file in the same checkout: one line back to the agent and a warn chip on both cards. Same checkout
only: a softer info chip. Alerts are rebuilt from scratch each time, so a closed session's go away.
"""

import json
import os
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import family_store  # noqa: E402

WRITES_MAX = 200
PATH_KEYS = ("file_path", "path", "filePath")  # same keys as status.py's doc_paths
SOURCE = "collisions"
WINDOW_MS = 2 * 3600 * 1000  # an edit older than this no longer counts as "also editing"
# Only tools that change a file count; reads, greps and globs name paths too (Cortex and Copilot names).
WRITE_TOOLS = {"edit", "write", "multiedit", "notebookedit", "notebook_edit", "create", "str_replace",
               "str_replace_editor", "apply_patch", "insert"}


def is_write(payload):
    tool = str(payload.get("tool_name") or payload.get("toolName") or "").lower()
    return tool.rsplit("__", 1)[-1] in WRITE_TOOLS


def tool_args(payload):
    args = payload.get("tool_input") or payload.get("toolArgs") or {}
    if isinstance(args, str):
        try:
            args = json.loads(args)
        except ValueError:
            return {}
    return args if isinstance(args, dict) else {}


def target(payload):
    """Absolute path of the file this tool call names, or None."""
    args = tool_args(payload)
    for key in PATH_KEYS:
        value = args.get(key)
        if isinstance(value, str) and value.strip():
            path = Path(os.path.expanduser(value.strip()))
            if not path.is_absolute():
                path = Path(str(payload.get("cwd") or os.getcwd())) / path
            return Path(os.path.normpath(str(path)))
    return None


def find_top(folder):
    """The checkout root above `folder` (the first one holding .git, a dir or a worktree's file), or None.
    No git process: this runs on every write tool call."""
    folder = Path(os.path.realpath(str(folder)))
    while not folder.exists() and folder != folder.parent:
        folder = folder.parent  # a file (or folder) about to be created
    for candidate in [folder, *folder.parents]:
        if (candidate / ".git").exists():
            return str(candidate)
    return None


def toplevel(path):
    """(checkout root, file relative to it), or (None, None) outside a repo or for a folder."""
    if path.is_dir():
        return None, None
    top = find_top(path.parent)
    if not top:
        return None, None
    rel = os.path.relpath(os.path.realpath(str(path)), top)
    if rel in (".", "..") or rel.startswith(".." + os.sep):
        return None, None
    return top, rel


def writes_file(sid):
    return family_store.home() / "writes" / ("%s.json" % sid)


def writes(sid, now_ms=None):
    """This session's recorded edits, only those inside the window when `now_ms` is given."""
    found = [w for w in family_store._json(writes_file(sid), []) if isinstance(w, dict)]
    if now_ms is None:
        return found
    return [w for w in found if now_ms - int(w.get("at") or 0) < WINDOW_MS]


def record(sid, top, rel, now):
    with family_store._store_lock():
        kept = [w for w in writes(sid) if not (w.get("toplevel") == top and w.get("file") == rel)]
        kept.append({"toplevel": top, "file": rel, "sid": sid, "at": now})
        family_store._write_json(writes_file(sid), kept[-WRITES_MAX:])


def sent_file(sid):
    return family_store.home() / "writes" / ("%s.sent.json" % sid)


def unsent(sid, keys):
    """The keys not yet told to this session's agent; marks them told. A warning is paid for once."""
    with family_store._store_lock():
        told = set(family_store._json(sent_file(sid), []))
        new = [k for k in keys if k not in told]
        if new:
            family_store._write_json(sent_file(sid), sorted(told | set(new))[-WRITES_MAX:])
    return new


def alive(pid):
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return False
    if pid <= 1:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return True


STALE_MS = 12 * 3600 * 1000  # a record untouched this long is not trusted as live (its pid may be reused)


def live_sessions(now_ms=None):
    """{sid: session record} for sessions whose file exists, was updated recently and whose pid still runs."""
    now_ms = now_ms if now_ms is not None else int(time.time() * 1000)
    found = {}
    folder = family_store.home() / "sessions"
    for path in folder.glob("*.json") if folder.is_dir() else []:
        rec = family_store._json(path, {})
        sid = str(rec.get("sessionId") or path.stem)
        fresh = now_ms - int(rec.get("updated") or rec.get("started") or 0) < STALE_MS
        if family_store.SESSION_ID.match(sid) and fresh and alive(rec.get("pid")):
            found[sid] = rec
    return found


def name(rec, sid):
    return "%s (%s)" % (family_store.clean(family_store.title(sid, rec) or rec.get("repo") or "a session")[:50], sid[:8])


def ago(at_ms, now_ms):
    secs = max(0, (now_ms - int(at_ms or 0)) // 1000)
    if secs < 60:
        return "just now"
    if secs < 3600:
        return "%dm ago" % (secs // 60)
    return "%dh ago" % (secs // 3600)


def tops_of(sid, rec, now_ms):
    """Checkouts a session is in: where it edited recently, plus the one it runs in."""
    tops = {w.get("toplevel") for w in writes(sid, now_ms) if w.get("toplevel")}
    cwd = rec.get("cwd") if isinstance(rec, dict) else None
    here = find_top(cwd) if cwd and os.path.isdir(str(cwd)) else None
    return tops | ({here} if here else set())


def overlaps(sid, live, now_ms):
    """(same-file hits, shared-checkout sids) for `sid` against the other live sessions."""
    mine = writes(sid, now_ms)
    my_files = {(w.get("toplevel"), w.get("file")) for w in mine}
    my_tops = tops_of(sid, live.get(sid, {}), now_ms)
    hits, shared = [], []
    for other, rec in sorted(live.items()):
        if other == sid:
            continue
        theirs = writes(other, now_ms)
        if my_tops & tops_of(other, rec, now_ms):
            shared.append(other)
        for w in theirs:
            if (w.get("toplevel"), w.get("file")) in my_files:
                hits.append((other, w))
    return hits, shared


def refresh(sid, live, now_ms):
    """Rebuild `sid`'s collisions chips from the live picture. Returns its same-file hits."""
    hits, shared = overlaps(sid, live, now_ms)
    items = [
        {"level": "warn", "text": "also editing %s: %s, %s" % (w["file"], name(live[o], o), ago(w.get("at"), now_ms))}
        for o, w in sorted(hits, key=lambda h: -int(h[1].get("at") or 0))
    ]
    hit_sids = {o for o, _ in hits}
    items += [
        {"level": "info", "text": "shares this checkout with %s, use a worktree" % name(live[o], o)}
        for o in shared if o not in hit_sids
    ]
    family_store.set_alerts(sid, SOURCE, items)
    return hits


def has_chips(sid):
    return SOURCE in family_store._json(family_store.alerts_file(sid), {})


def on_tool(sid, payload, now=None):
    now_ms = int((now if now is not None else time.time()) * 1000)
    path = target(payload) if is_write(payload) else None
    top, rel = toplevel(path) if path is not None else (None, None)
    if not top:
        if has_chips(sid):
            refresh(sid, live_sessions(now_ms), now_ms)  # a session that closed since stops showing here
        return []
    live = live_sessions(now_ms)
    record(sid, top, rel, now_ms)
    refresh(sid, live, now_ms)
    _, shared = overlaps(sid, live, now_ms)
    for other in shared:
        refresh(other, live, now_ms)  # both cards show it
    found = {}
    for other in sorted(live):
        if other == sid:
            continue
        for w in writes(other, now_ms):
            if w.get("toplevel") == top and w.get("file") == rel:
                key = "%s|%s|%s|%s" % (other, top, rel, w.get("at"))
                found[key] = "⚠ %s was also edited by %s %s" % (rel, name(live[other], other), ago(w.get("at"), now_ms))
    return [found[k] for k in unsent(sid, sorted(found))][:3]


PROVIDES = {"tool": on_tool}
