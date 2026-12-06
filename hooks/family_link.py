#!/usr/bin/env python3
"""Linked sessions: one line per linked session, only when it changed since this session last saw it.

"Linked <title>: thinking · repo/branch · last wrote <doc> 3m ago". The first line after a link is made
also says how to search the other transcript. The last-seen fingerprint per link lives in
$NEXUS_HOME/seen/<sid>.json; it covers state, place and newest written doc, never the clock, so an
unchanged session costs no tokens. A linked session with no live record is "closed".
"""

import hashlib
import json
import os
import time

import family_store

RECALL = "python3 ~/.nexus/bin/recall.py search %s %s \"<words>\""


def _record(sid):
    path = family_store.home() / "sessions" / ("%s.json" % sid)
    rec = family_store._json(path, {})
    return rec if rec.get("sessionId") == sid else None


def _ledger():
    return family_store._json(family_store.home() / "lineage.json", {})


def seen_file(sid):
    return family_store.home() / "seen" / ("%s.json" % sid)


def last_wrote(rec):
    docs = [d for d in rec.get("docs") or [] if isinstance(d, dict) and d.get("kind") == "wrote" and isinstance(d.get("path"), str)]
    return max(docs, key=lambda d: int(d.get("at") or 0)) if docs else None


def ago(ms):
    minutes = max(0, int(ms // 60000))
    if minutes < 1:
        return "just now"
    if minutes < 60:
        return "%dm ago" % minutes
    hours = minutes // 60
    return "%dh ago" % hours if hours < 24 else "%dd ago" % (hours // 24)


def snapshot(rec):
    """What a line reports, minus the clock and the thinking/done flicker of a busy session. None means closed."""
    if rec is None:
        return {"closed": True}
    doc = last_wrote(rec)
    state = str(rec.get("state") or "idle")
    return {
        "state": state if state in ("needs-you", "error") else "open",
        "where": "/".join(x for x in (str(rec.get("repo") or ""), str(rec.get("branch") or "")) if x),
        "doc": doc["path"] if doc else "",
        "docAt": int(doc.get("at") or 0) if doc else 0,
    }


def fingerprint(snap):
    return hashlib.sha256(json.dumps(snap, sort_keys=True).encode()).hexdigest()[:16]


def line(title, snap, now_ms):
    if snap.get("closed"):
        return "Linked %s: closed" % title
    parts = [{"open": "working", "needs-you": "waiting on Archangel"}.get(snap["state"], snap["state"])]
    if snap["where"]:
        parts.append(snap["where"])
    if snap["doc"]:
        parts.append("last wrote %s %s" % (os.path.basename(snap["doc"]), ago(now_ms - snap["docAt"])))
    return "Linked %s: %s" % (title, " · ".join(parts))


def prompt(sid, payload, now=None):
    now_ms = int((now if now is not None else time.time()) * 1000)
    others = family_store.linked(sid)
    seen = family_store._json(seen_file(sid), {})
    if not others and not seen:
        return []
    ledger = _ledger()
    lines, fresh = [], {}
    for other in others:
        rec = _record(other)
        meta = ledger.get(other) if isinstance(ledger.get(other), dict) else {}
        title = family_store.clean(meta.get("title") or (rec or {}).get("title") or "")[:60] or other[:8]
        snap = snapshot(rec)
        fp = fingerprint(snap)
        fresh[other] = fp
        if seen.get(other) == fp:
            continue
        text = line(title, snap, now_ms)
        agent = (rec or {}).get("agent") or meta.get("agent")
        if other not in seen and agent in ("cortex", "copilot"):
            text += ". Check its saved docs and ~/.ai/Knowledge first; if they don't answer, search it: " + RECALL % (agent, other)
        lines.append(text)
    if fresh != seen:
        with family_store._store_lock():
            family_store._write_json(seen_file(sid), fresh)  # unlinked sessions drop out here
    return lines


PROVIDES = {"prompt": prompt}
