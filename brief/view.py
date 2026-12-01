"""High-level view of the facts: what needs me, what's in flight, and what I've deferred (AC50–54, AC57–58, AC60–62).

Facts keep everything; this decides what's worth a line. Git only shows when work has sat for days, PRs by whose
move it is, tickets by Jira status when Jira answered (a ticket Jira calls Done is dropped) and otherwise by the
local note, flagged when that note is old. Every line has a stable id and a sig, so a deferral can say "hide this
until it changes" and come back on its own.
"""

import datetime
import hashlib
import json
import re
from pathlib import Path

ATTENTION_DAYS = 3
STALE_NOTE_DAYS = 7  # a daily brief: a week-old note is already suspect
STATUS_MAX = 60
INFLIGHT_MAX = 5
BLOCKED_LONG_DAYS = 14
APPROVED_STALE_DAYS = 3
TICKET = re.compile(r"(?<![A-Za-z0-9])([A-Z][A-Z0-9]+-\d+)(?![0-9])")  # same as gather.TICKET
MODES = ("change", "week", "forever")


def sig(*parts):
    return hashlib.sha1(json.dumps(parts, sort_keys=True, default=str).encode()).hexdigest()[:12]


def days_since(date_text, now):
    try:
        return max(0, (now.date() - datetime.date.fromisoformat(str(date_text)[:10])).days)
    except ValueError:
        return None


def glance(text):
    text = " ".join((text or "").split())
    return text if len(text) <= STATUS_MAX else text[:STATUS_MAX - 1].rstrip() + "…"


def line(id, sig_, client, ticket, text, age=0, url=""):
    return {"id": id, "sig": sig_, "client": client or "Unassigned", "ticket": ticket or "No ticket",
            "text": text, "url": url, "age": age or 0}


def ticket_lines(notes, jira, now):
    """(needs, inflight) for tickets: Jira status wins over the note, Done drops the ticket."""
    needs, inflight = [], []
    keys = list(dict.fromkeys([n["ticket"] for n in notes] + [j["ticket"] for j in jira]))
    by_note = {n["ticket"]: n for n in notes}
    by_jira = {j["ticket"]: j for j in jira}
    for key in keys:
        n, j = by_note.get(key, {}), by_jira.get(key)
        if j and j.get("jira_category") == "done":
            continue
        client = (j or n).get("client")
        title = glance((j or {}).get("summary") or n.get("title") or "")
        if j:
            status = glance(j.get("jira_status")) or "?"
        else:
            status = glance(n.get("state")) or "?"
            age = days_since(n.get("updated"), now)
            if age is not None and age >= STALE_NOTE_DAYS:
                status += " · notes %dd old" % age
        text = " · ".join(b for b in (key, title, status) if b)
        url = (j or {}).get("url", "")
        blocked = (n.get("blocked_on") or "").strip()
        s = sig((j or {}).get("jira_status"), n.get("state"), blocked)
        if blocked and not blocked.lower().startswith("nothing"):
            age = days_since(n.get("updated"), now) or 0
            needs.append(line("ticket:" + key, s, client, key, "%s · blocked: %s" % (key + (" · " + title if title else ""), blocked), age, url))
        else:
            inflight.append(line("ticket:" + key, s, client, key, text, days_since(n.get("updated"), now) or 0, url))
    return needs, inflight


def pr_line(p, now):
    review = (p.get("review") or "").upper()
    age = days_since(p.get("updated_at"), now) or 0
    head = "%s PR #%s %s" % (p.get("repo"), p.get("number"), p.get("title") or "")
    s = sig(review, p.get("updated_at"), p.get("role"))
    mk = lambda what: line("pr:%s#%s" % (p.get("repo"), p.get("number")), s, p.get("client"), p.get("ticket"),
                           "%s · %s" % (head, what), age, p.get("url", ""))
    if p.get("role") == "review requested":
        return "needs", mk("waiting on your review")
    if review == "CHANGES_REQUESTED":
        return "needs", mk("changes requested")
    if review == "APPROVED":
        return "needs", mk("approved, ready to merge")
    return "inflight", mk("awaiting review")


def git_line(g):
    bits, age = [], 0
    if g.get("dirty") and (g.get("last_change_days") or 0) > ATTENTION_DAYS:
        bits.append("uncommitted work, %sd old" % g["last_change_days"])
        age = g["last_change_days"]
    if (g.get("ahead") or 0) > 0 and (g.get("last_commit_days") or 0) > ATTENTION_DAYS:
        bits.append("%s unpushed commit%s, %sd old" % (g["ahead"], "" if g["ahead"] == 1 else "s", g["last_commit_days"]))
        age = max(age, g["last_commit_days"])
    if not bits:
        return None
    name = g.get("repo")
    rid = "%s/%s" % (g.get("parent"), name) if g.get("worktree") and g.get("parent") else name  # worktree names repeat
    # The newest edit's time, not its age: new edits bring a deferral back, a day passing doesn't
    s = sig(g.get("head"), g.get("dirty"), g.get("ahead"), g.get("last_change_ts"))
    return line("repo:" + rid, s, g.get("client"), g.get("ticket"),
                "%s `%s` · %s" % (name, g.get("branch"), " · ".join(bits)), age)


def worth_lines(items, now):
    """Mismatches a script can spot but only judgement can settle; Overlord reviews these (AC66)."""
    out = []
    done = {j["ticket"]: j for j in items.get("jira", []) if j.get("jira_category") == "done"}
    done.update({c["ticket"]: c for c in items.get("closed", []) if c.get("ticket") not in done})
    for g in items.get("git", []):
        key = g.get("ticket")
        if key in (None, "", "No ticket"):
            m = TICKET.search(g.get("branch") or "")
            key = m.group(1) if m else None
        owner = (done.get(key) or {}).get("client")
        same_client = owner in (None, "", "Unassigned") or g.get("client") in (None, "", "Unassigned", owner)
        if key in done and same_client and ((g.get("ahead") or 0) > 0 or g.get("dirty")):
            work = "%s unpushed" % g["ahead"] if g.get("ahead") else "uncommitted work"
            repo = "%s/%s" % (g.get("parent"), g.get("repo")) if g.get("worktree") and g.get("parent") else g.get("repo")
            out.append(line("worth:done-unpushed:%s:%s" % (key, repo), sig(g.get("head"), g.get("ahead"), g.get("last_change_ts")),
                            g.get("client"), key, "%s is done, but %s `%s` still has %s" % (key, g.get("repo"), g.get("branch"), work),
                            g.get("last_commit_days") or 0))
    for n in items.get("progress", []):
        key, blocked = n.get("ticket"), (n.get("blocked_on") or "").strip()
        age = days_since(n.get("updated"), now)
        if blocked and not blocked.lower().startswith("nothing") and age is not None and age >= BLOCKED_LONG_DAYS:
            out.append(line("worth:blocked-long:" + key, sig(blocked, n.get("updated")), n.get("client"), key,
                            "%s · blocked on %s for %dd · still true?" % (key, glance(blocked), age), age))
        if n.get("docs_missing"):
            out.append(line("worth:doc-missing:" + key, sig(n["docs_missing"]), n.get("client"), key,
                            "%s · linked doc missing: %s" % (key, ", ".join(n["docs_missing"]))))
    for p in items.get("pr", []):
        age = days_since(p.get("updated_at"), now) or 0
        if p.get("role") != "review requested" and (p.get("review") or "").upper() == "APPROVED" and age >= APPROVED_STALE_DAYS:
            ref = "%s#%s" % (p.get("repo"), p.get("number"))
            out.append(line("worth:approved-unmerged:" + ref, sig(p.get("updated_at")), p.get("client"), p.get("ticket"),
                            "%s PR #%s approved, no activity for %dd, not merged" % (p.get("repo"), p.get("number"), age), age, p.get("url", "")))
    return out


def is_deferred(item, entry, now):
    if not isinstance(entry, dict) or entry.get("mode") not in MODES:
        return False
    if entry["mode"] == "forever":
        return True
    if entry["mode"] == "week":
        try:
            return datetime.date.fromisoformat(str(entry.get("until"))[:10]) > now.date()
        except ValueError:
            return False
    return entry.get("sig") == item["sig"]


def load_deferred(ai):
    try:
        data = json.loads((Path(ai) / "Briefs" / "deferred.json").read_text())
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def build(facts, now, deferred):
    items = {}
    for s in facts.get("sources", []):
        for i in s.get("items", []):
            items.setdefault(i.get("source") or ("progress" if i.get("ticket") else "other"), []).append(i)
    needs, inflight = ticket_lines(items.get("progress", []), items.get("jira", []), now)
    for p in items.get("pr", []):
        where, ln = pr_line(p, now)
        (needs if where == "needs" else inflight).append(ln)
    for g in items.get("git", []):
        ln = git_line(g)
        if ln:
            needs.append(ln)
    for v in items.get("verify", []):
        if "fail" in (v.get("status") or "").lower():
            needs.append(line("repo:%s:verify" % v.get("repo"), sig(v.get("status")), v.get("client"), v.get("ticket"),
                              "%s verify: %s" % (v.get("repo"), v.get("status"))))
    hidden = []
    deferred = deferred if isinstance(deferred, dict) else {}

    def keep(section, name):
        out = []
        for i in section:
            (hidden if is_deferred(i, deferred.get(i["id"]), now) else out).append(i)
            i["section"] = name  # so an Undefer in the card puts it back where it came from
        return out

    needs = sorted(keep(needs, "needs"), key=lambda i: -i["age"])
    worth = sorted(keep(worth_lines(items, now), "worth"), key=lambda i: -i["age"])
    inflight = sorted(keep(inflight, "inflight"), key=lambda i: -i["age"])  # oldest first, before the cap
    return {"needs": needs, "worth": worth, "inflight": inflight[:INFLIGHT_MAX],
            "more": max(0, len(inflight) - INFLIGHT_MAX), "deferred": hidden}


def render(view, facts):
    def item(i):
        return "- %s · %s" % (i["client"], i["text"])
    out = ["## Needs you (%d)" % len(view["needs"])]
    out += [item(i) for i in view["needs"]] or ["- Nothing waiting on you"]
    if view.get("worth"):
        out += ["", "## Worth a look (%d)" % len(view["worth"])]
        out += [item(i) for i in view["worth"]]
    out += ["", "## In flight (%d)" % (len(view["inflight"]) + view["more"])]
    out += [item(i) for i in view["inflight"]] or ["- Nothing in flight"]
    if view["more"]:
        out.append("- +%d more" % view["more"])
    out += ["", "%d deferred" % len(view["deferred"])]
    return "\n".join(out)
