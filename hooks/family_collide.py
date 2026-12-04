#!/usr/bin/env python3
"""Collision warning: two live sessions editing the same file, or sharing one checkout.

A family.py tool provider. On each PreToolUse that names a file it records {toplevel, file, sid, at} in
$NEXUS_HOME/writes/<sid>.json (0600, last WRITES_MAX), then compares with other live sessions' writes.
Same file in the same checkout: one line back to the agent and a warn chip on both cards. Same checkout
only: a softer info chip. Alerts are rebuilt from scratch each time, so a closed session's go away.
"""

import json
import os
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import family_store  # noqa: E402

WRITES_MAX = 200
PATH_KEYS = ("file_path", "path", "filePath")  # same keys as status.py's doc_paths
SOURCE = "collisions"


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


def toplevel(path):
    """(git toplevel, file relative to it), or (None, None) outside a repo."""
    folder = path if path.is_dir() else path.parent
    while not folder.exists() and folder != folder.parent:
        folder = folder.parent  # a file (or folder) about to be created
    try:
        out = subprocess.run(
            ["git", "-C", str(folder), "rev-parse", "--show-toplevel"], capture_output=True, text=True, timeout=1
        )
    except (OSError, subprocess.SubprocessError):
        return None, None
    top = out.stdout.strip()
    if out.returncode or not top:
        return None, None
    real_top, real_path = os.path.realpath(top), os.path.realpath(str(path))
    rel = os.path.relpath(real_path, real_top)
    return (real_top, rel) if not rel.startswith("..") else (None, None)


def writes_file(sid):
    return family_store.home() / "writes" / ("%s.json" % sid)


def writes(sid):
    return [w for w in family_store._json(writes_file(sid), []) if isinstance(w, dict)]


def record(sid, top, rel, now):
    kept = [w for w in writes(sid) if not (w.get("toplevel") == top and w.get("file") == rel)]
    kept.append({"toplevel": top, "file": rel, "sid": sid, "at": now})
    family_store._write_json(writes_file(sid), kept[-WRITES_MAX:])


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


def live_sessions():
    """{sid: session record} for sessions whose file exists and whose agent pid still runs."""
    found = {}
    folder = family_store.home() / "sessions"
    for path in folder.glob("*.json") if folder.is_dir() else []:
        rec = family_store._json(path, {})
        sid = str(rec.get("sessionId") or path.stem)
        if family_store.SESSION_ID.match(sid) and alive(rec.get("pid")):
            found[sid] = rec
    return found


def name(rec, sid):
    return "%s (%s)" % (family_store.clean(rec.get("title") or rec.get("repo") or "a session")[:50], sid[:8])


def ago(at_ms, now_ms):
    secs = max(0, (now_ms - int(at_ms or 0)) // 1000)
    if secs < 60:
        return "just now"
    if secs < 3600:
        return "%dm ago" % (secs // 60)
    return "%dh ago" % (secs // 3600)


def overlaps(sid, live, now_ms):
    """(same-file hits, shared-checkout sids) for `sid` against the other live sessions."""
    mine = writes(sid)
    my_files = {(w.get("toplevel"), w.get("file")) for w in mine}
    my_tops = {w.get("toplevel") for w in mine}
    hits, shared = [], []
    for other, rec in sorted(live.items()):
        if other == sid:
            continue
        theirs = writes(other)
        tops = {w.get("toplevel") for w in theirs}
        cwd = os.path.realpath(str(rec.get("cwd") or "")) if rec.get("cwd") else ""
        tops |= {t for t in my_tops if t and cwd and (cwd == t or cwd.startswith(t + os.sep))}
        if my_tops & tops:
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
    path = target(payload)
    top, rel = toplevel(path) if path is not None else (None, None)
    if not top:
        if has_chips(sid):
            refresh(sid, live_sessions(), now_ms)  # a session that closed since stops showing here
        return []
    live = live_sessions()
    record(sid, top, rel, now_ms)
    refresh(sid, live, now_ms)
    _, shared = overlaps(sid, live, now_ms)
    for other in shared:
        refresh(other, live, now_ms)  # both cards show it
    lines = []
    for other in sorted(live):
        if other == sid:
            continue
        for w in writes(other):
            if w.get("toplevel") == top and w.get("file") == rel:
                lines.append("⚠ %s was also edited by %s %s" % (rel, name(live[other], other), ago(w.get("at"), now_ms)))
    return lines[:3]


PROVIDES = {"tool": on_tool}
