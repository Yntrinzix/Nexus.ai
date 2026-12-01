#!/usr/bin/env python3
"""Lazy recall for Nexus branches: pull only the relevant bits of a parent session's history.

  recall.py index  <cortex|copilot> <session-id> [--before ISO]          your own messages, one line each
  recall.py search <cortex|copilot> <session-id> "<words>" [--before ISO] [--limit N]   best-matching excerpts

A branch starts without its parent's history (to save tokens) and calls this when a question may touch
earlier work. Output is capped so one lookup stays small. `--before` pins the branch to the moment it was
made, so the parent's later messages don't leak in. Read-only; nothing is written anywhere.
"""

import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

ID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
REMINDER = re.compile(r"<system-reminder>.*?</system-reminder>", re.S)
INDEX_LINE = 140
INDEX_MAX = 12000
EXCERPT = 700
SEARCH_MAX = 6000
STOP = {"the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "is", "are", "what", "how", "about", "with", "it", "so"}


def text_of(content):
    """Plain text of a message; tool calls and tool results are dropped (they are most of the bulk)."""
    if isinstance(content, str):
        try:
            parsed = json.loads(content)
        except ValueError:
            return content
        content = parsed if isinstance(parsed, (list, dict)) else content
        if isinstance(content, str):
            return content
    if isinstance(content, dict):
        content = [content]
    if isinstance(content, list):
        return " ".join(str(b.get("text", "")) for b in content if isinstance(b, dict) and b.get("type", "text") == "text")
    return ""


def clean(text):
    return " ".join(REMINDER.sub(" ", text).split())


def cortex_messages(sid):
    # Piped, `cortex conversations transcript` stops at 128 KB (verified 2026-11-30); a file gets all of it.
    with tempfile.TemporaryFile("w+", encoding="utf-8") as out:
        subprocess.run(
            ["cortex", "conversations", "transcript", "--output=json", sid],
            stdout=out, stderr=subprocess.DEVNULL, timeout=120,
        )
        out.seek(0)
        lines = out.read().splitlines()
    rows, last_time = [], ""
    for line in lines:
        try:
            r = json.loads(line)
        except ValueError:
            continue
        if not isinstance(r, dict):
            continue
        last_time = r.get("userSentTime") or last_time
        text = clean(text_of(r.get("content")))  # tool calls and results carry no "text" blocks
        if text:
            rows.append((r.get("role", ""), last_time, text))
    return rows


def copilot_messages(sid):
    path = Path.home() / ".copilot" / "session-state" / sid / "events.jsonl"
    rows = []
    for line in path.read_text(errors="replace").splitlines():
        try:
            r = json.loads(line)
        except ValueError:
            continue
        kind = r.get("type")
        if kind not in ("user.message", "assistant.message"):
            continue
        data = r.get("data") or {}
        text = clean(text_of(data.get("content", "")) if isinstance(data, dict) else "")
        if text:
            rows.append(("user" if kind == "user.message" else "assistant", r.get("timestamp", ""), text))
    return rows


def messages(agent, sid, before):
    rows = cortex_messages(sid) if agent == "cortex" else copilot_messages(sid)
    return [r for r in rows if not before or not r[1] or r[1] <= before]


def index(rows):
    lines, size = [], 0
    for n, (role, time, text) in enumerate(rows, 1):
        if role != "user" or text.startswith("<"):
            continue
        line = "#%d %s  %s" % (n, time[:16].replace("T", " "), text[:INDEX_LINE] + ("…" if len(text) > INDEX_LINE else ""))
        if size + len(line) > INDEX_MAX:
            lines.append("… (more; use search)")
            break
        lines.append(line)
        size += len(line) + 1
    return "\n".join(lines) or "(no messages from you before this point)"


def words(query):
    return [w for w in re.findall(r"[\w./-]{2,}", query.lower()) if w not in STOP]


def search(rows, query, limit):
    wanted = words(query)
    if not wanted:
        return "Give some keywords to search for."
    scored = []
    for n, (role, time, text) in enumerate(rows, 1):
        low = text.lower()
        hits = [w for w in wanted if w in low]
        if hits:
            scored.append((len(set(hits)), sum(low.count(w) for w in hits), n, role, time, text, low, hits))
    if not scored:
        return "Nothing in the parent session matches: %s. Try other words, or say it isn't there." % ", ".join(wanted)
    scored.sort(key=lambda s: (-s[0], -s[1], s[2]))
    out, size = [], 0
    for _, _, n, role, time, text, low, hits in scored[:limit]:
        at = low.find(hits[0])
        start = max(0, at - EXCERPT // 2)
        piece = ("…" if start else "") + text[start:start + EXCERPT] + ("…" if start + EXCERPT < len(text) else "")
        block = "#%d [%s, %s]\n%s" % (n, role, time[:16].replace("T", " "), piece)
        if size + len(block) > SEARCH_MAX:
            break
        out.append(block)
        size += len(block)
    return "\n\n".join(out)


def main(argv):
    args = list(argv)
    before = ""
    if "--before" in args:
        i = args.index("--before")
        before = args[i + 1] if i + 1 < len(args) else ""
        del args[i:i + 2]
    limit = 5
    if "--limit" in args:
        i = args.index("--limit")
        limit = max(1, min(10, int(args[i + 1]))) if i + 1 < len(args) and args[i + 1].isdigit() else 5
        del args[i:i + 2]
    if len(args) < 3 or args[0] not in ("index", "search") or args[1] not in ("cortex", "copilot") or not ID.match(args[2]):
        print(__doc__.strip())
        return 2
    try:
        rows = messages(args[1], args[2], before)
    except (OSError, subprocess.SubprocessError) as error:
        print("Couldn't read the parent session: %s" % error)
        return 1
    if args[0] == "index":
        print(index(rows))
    else:
        print(search(rows, " ".join(args[3:]), limit))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
