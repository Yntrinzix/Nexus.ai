#!/usr/bin/env python3
"""Threads: two sessions talk through the notes inbox without Archangel carrying messages.

A thread is $NEXUS_HOME/threads/<t-hex>.json (members, seq, log, state). Each message is a normal note
(kind "thread", plus thread and seq) delivered once by hooks/family.py; a note is only delivered when its sender
and receiver are the thread's two members (family_store.unread). Closing moves the record to threads/_archive/
with a mandatory resolution. Prompt provider: a throttled sweep closes orphaned threads and reaps old archives.
Pure stdlib, 0700/0600.
"""

import os
import re
import secrets
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import family_store as store  # noqa: E402

TURN_CAP = 10  # messages between two resumes; past it the thread waits for Archangel
LOG_MAX = 200
MAX_OPEN = 3  # open threads per session
IDLE_S = 24 * 3600
ARCHIVE_TTL_S = 7 * 24 * 3600
SWEEP_EVERY_S = 600
RESOLUTION_MAX = 500
# The Nexus app types this into an idle terminal to start its next turn (app/src/core/wake.ts keeps the same text).
WAKE_PREFIX = re.compile(r"^\[nexus-wake t-[0-9a-f]{6}\]")


def folder():
    return store.home() / "threads"


def path(tid):
    return folder() / ("%s.json" % tid)


def archive_dir():
    return folder() / "_archive"


def archive_path(tid):
    return archive_dir() / ("%s.json" % tid)


def _ms(now):
    return int((now if now is not None else time.time()) * 1000)


def _valid(rec):
    members = rec.get("members")
    return (
        store.THREAD_ID.match(str(rec.get("id", "")))
        and isinstance(members, list) and len(members) == 2 and all(store.SESSION_ID.match(str(m)) for m in members)
    )


def load(tid):
    """The thread record, open or archived; None when missing or unreadable."""
    if not store.THREAD_ID.match(tid or ""):
        return None
    for where in (path(tid), archive_path(tid)):
        rec = store._json(where, {})
        if _valid(rec):
            return rec
    return None


def _open_threads():
    found = []
    for where in sorted(folder().glob("t-*.json")) if folder().is_dir() else []:
        rec = store._json(where, {})
        if _valid(rec) and rec.get("state") == "open":
            found.append(rec)
    return found


def _require_open(tid, me=None):
    rec = store._json(path(tid), {}) if store.THREAD_ID.match(tid or "") else {}
    if not _valid(rec) or rec.get("state") != "open":
        raise ValueError("no open thread %s" % tid)
    if me is not None and me not in rec["members"]:
        raise ValueError("you are not in thread %s" % tid)
    return rec


def _other(rec, me):
    return next(m for m in rec["members"] if m != me)


def refresh_alerts(sid):
    """The card chips: one per open thread, amber while it waits for Archangel."""
    items = []
    for rec in _open_threads():
        if sid in rec["members"]:
            paused = rec.get("since", 0) >= TURN_CAP
            items.append({
                "level": "warn" if paused else "info",
                "text": ("Thread %s paused after %d messages: nexus-fork thread resume %s" % (rec["id"], TURN_CAP, rec["id"]))
                if paused else "Thread %s with %s" % (rec["id"], store.title(_other(rec, sid)) or _other(rec, sid)[:8]),
            })
    store.set_alerts(sid, "threads", items)


def open_thread(me, other, now=None, wake=True):
    if not store.SESSION_ID.match(me or "") or not store.SESSION_ID.match(other or "") or me == other:
        raise ValueError("a thread needs two different valid session ids")
    with store._store_lock():
        mine = [r for r in _open_threads() if me in r["members"]]
        if any(other in r["members"] for r in mine):
            raise ValueError("thread %s is already open with that session" % next(r["id"] for r in mine if other in r["members"]))
        if len(mine) >= MAX_OPEN or sum(other in r["members"] for r in _open_threads()) >= MAX_OPEN:
            raise ValueError("a session can have at most %d open threads; close one first" % MAX_OPEN)
        tid = "t-" + secrets.token_hex(3)
        while path(tid).exists() or archive_path(tid).exists():
            tid = "t-" + secrets.token_hex(3)
        rec = {"id": tid, "members": [me, other], "opener": me, "createdAt": _ms(now), "updatedAt": _ms(now),
               "state": "open", "seq": 0, "since": 0, "wake": bool(wake), "log": []}
        store._write_json(path(tid), rec)
    for sid in rec["members"]:
        refresh_alerts(sid)
    return rec


def say(tid, me, text, now=None):
    """Send one message to the other member; returns its seq."""
    body = store.clean(text)
    if not body:
        raise ValueError("empty message")
    with store._store_lock():
        rec = _require_open(tid, me)
        if rec.get("since", 0) >= TURN_CAP:
            raise ValueError("thread %s is paused after %d messages; Archangel resumes it with nexus-fork thread resume %s" % (tid, TURN_CAP, tid))
        rec["seq"] += 1
        rec["since"] = rec.get("since", 0) + 1
        rec["updatedAt"] = _ms(now)
        rec["log"] = (rec.get("log", []) + [{"seq": rec["seq"], "from": me, "at": rec["updatedAt"], "text": body}])[-LOG_MAX:]
        store._write_json(path(tid), rec)
    other = _other(rec, me)
    store.send(other, me, store.title(me), body, kind="thread", now=now, extra={"thread": tid, "seq": rec["seq"]})
    for sid in rec["members"]:
        refresh_alerts(sid)
    return rec["seq"]


def resume(tid, me):
    with store._store_lock():
        rec = _require_open(tid, me)
        rec["since"] = 0
        store._write_json(path(tid), rec)
    for sid in rec["members"]:
        refresh_alerts(sid)


def _drop_unread(sid, tid):
    folder_ = store.inbox(sid)
    for note_path in folder_.glob("*.json") if folder_.is_dir() else []:
        note = store._read(note_path)
        if note and note.get("kind") == "thread" and note.get("thread") == tid:
            try:
                note_path.unlink()
            except OSError:
                pass


def close(tid, me, resolution, now=None, notify=None):
    """Close and archive the thread. `me` is None for a sweep. `notify`: members to tell (default: the other one)."""
    resolution = store.clean(resolution)[:RESOLUTION_MAX]
    if not resolution:
        raise ValueError("closing needs a resolution: what was decided or learned")
    with store._store_lock():
        rec = _require_open(tid, me)
        rec.update(state="closed", closedBy=me or "nexus", closedAt=_ms(now), resolution=resolution)
        store.private_dir(archive_dir())
        store._write_json(archive_path(tid), rec)
        path(tid).unlink()
    a, b = rec["members"]
    for sid in (a, b):
        _drop_unread(sid, tid)
    for to in notify if notify is not None else [_other(rec, me)]:
        sender = me if me else _other(rec, to)
        try:
            store.send(to, sender, store.title(sender), resolution, kind="thread-close", now=now, extra={"thread": tid})
        except (OSError, ValueError):
            pass
    if b in store.linked(a):
        store.unlink(a, b)
        for sid in (a, b):
            store.refresh_link_alerts(sid, {i: store.title(i) for i in (a, b)})
    for sid in (a, b):
        refresh_alerts(sid)
    return rec


def _alive(sid):
    rec = store._json(store.home() / "sessions" / ("%s.json" % sid), {})
    if rec.get("sessionId") != sid:
        return False
    pid = rec.get("pid")
    if not isinstance(pid, int) or pid <= 0:
        return True
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except OSError:
        pass  # alive, just not ours
    return True


def sweep(now=None):
    """Close orphaned threads, then delete archives past retention. Returns {"closed": [ids], "reaped": [ids]}."""
    at = now if now is not None else time.time()
    out = {"closed": [], "reaped": []}
    for rec in _open_threads():
        idle = at - rec.get("updatedAt", 0) / 1000 >= IDLE_S
        live = [m for m in rec["members"] if _alive(m)]
        if not idle and live:
            continue
        why = "idle %dh" % (IDLE_S // 3600) if idle else "no live session"
        try:
            close(rec["id"], None, "auto-closed: %s" % why, now=at, notify=live)
            out["closed"].append(rec["id"])
        except (OSError, ValueError):
            continue
    for where in sorted(archive_dir().glob("t-*.json")) if archive_dir().is_dir() else []:
        rec = store._json(where, {})
        if not _valid(rec) or not rec.get("resolution") or at - rec.get("closedAt", at * 1000) / 1000 < ARCHIVE_TTL_S:
            continue
        try:
            where.unlink()
        except OSError:
            continue
        out["reaped"].append(rec["id"])
        fd = os.open(str(folder() / "reaped.log"), os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        with os.fdopen(fd, "a", encoding="utf-8") as log:
            log.write("%s reaped %s\n" % (time.strftime("%Y-%m-%d %H:%M", time.localtime(at)), rec["id"]))
    return out


def threads_for(sid):
    return [r for r in _open_threads() if sid in r["members"]]


def reset_turns(sid):
    """A human prompt in `sid` clears the turn count of its open threads: the cap counts turns without Archangel."""
    if not any(r.get("since", 0) for r in threads_for(sid)):
        return
    touched = set()
    with store._store_lock():
        for rec in threads_for(sid):
            if rec.get("since", 0):
                rec["since"] = 0
                store._write_json(path(rec["id"]), rec)
                touched.update(rec["members"])
    for member in touched:
        refresh_alerts(member)


def _on_prompt(sid, payload):
    prompt = payload.get("prompt")
    if isinstance(prompt, str) and prompt.strip() and not WAKE_PREFIX.match(prompt.lstrip()):
        reset_turns(sid)
    return _throttled_sweep(sid, payload)


def _throttled_sweep(sid, payload):
    marker = folder() / ".sweep"
    try:
        if time.time() - marker.stat().st_mtime < SWEEP_EVERY_S:
            return []
    except OSError:
        pass
    store.private_dir(folder())
    marker.touch(mode=0o600)
    os.utime(marker)
    sweep()
    return []


PROVIDES = {"prompt": _on_prompt}
