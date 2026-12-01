"""Collect the morning brief's facts. No AI here: every source is plain local reads or CLI calls.

Each source runs in its own thread with a hard timeout, so one hung or broken source (expired auth, no network,
missing CLI) becomes a ✗ entry in the facts instead of stopping the run. Items are tagged with a client and a
ticket so the brief can group them without ever mixing one client's work into another's.
"""

import datetime
import fnmatch
import json
import os
import re
import subprocess
import threading
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import jira  # noqa: E402
import procs  # noqa: E402

# Uppercase project key, so version-ish branches (node-22, vite-5) aren't read as tickets; stricter than handover.py
TICKET = re.compile(r"(?<![A-Za-z0-9])([A-Z][A-Z0-9]+-\d+)(?![0-9])")
FIELDS = ("title", "state", "next", "blocked_on", "updated")
FIELD_MAX = 240  # progress.md fields can be paragraphs; the brief and the AI prompt only need the gist
CLOSED = {"done", "cancelled", "canceled", "closed", "resolved", "rejected"}
CMD_TIMEOUT = 10  # per command; each_repo stops starting repos at half the source budget, so it fits
DEADLINE_SHARE = 0.5
SYNC_TIMEOUT = 25  # inside the 30 s source budget


def ai_home():
    return Path(os.environ.get("NEXUS_AI_HOME") or Path.home() / ".ai")


def projects_home():
    return Path(os.environ.get("NEXUS_PROJECTS") or Path.home() / "Projects")


def now():
    fixed = os.environ.get("NEXUS_BRIEF_NOW")
    return datetime.datetime.fromisoformat(fixed) if fixed else datetime.datetime.now().replace(microsecond=0)


def run_source(name, fn, timeout_s, cfg=None):
    """{name, ok, reason, items, ms}; never raises. The worker is a daemon, so a hung source can't hold the exit."""
    box = {}

    def work():
        try:
            got = fn(cfg)
            box["reason"] = procs.redact("; ".join(getattr(got, "errors", None) or []))
            box["items"] = list(got)
        except Exception as e:  # any failure is data for the brief, not a crash
            box["error"] = procs.redact("%s: %s" % (type(e).__name__, e) if str(e) else type(e).__name__)

    start = time.monotonic()
    t = threading.Thread(target=work, daemon=True)
    t.start()
    t.join(timeout_s)
    ms = int((time.monotonic() - start) * 1000)
    if t.is_alive():
        return {"name": name, "ok": False, "reason": "timeout after %ss" % timeout_s, "items": [], "ms": ms}
    if "error" in box:
        return {"name": name, "ok": False, "reason": box["error"], "items": [], "ms": ms}
    return {"name": name, "ok": True, "reason": box.get("reason", ""), "items": box["items"], "ms": ms}


def discover_repos(projects_dir):
    """Git repos directly under ~/Projects, plus Worktrees/<project>/<branch> tagged with their parent."""
    root = Path(projects_dir)
    if not root.is_dir():
        return []
    repos, seen = [], set()
    # Real dirs before symlinks, so an alias (agent-board -> nexus) collapses into the repo it points at
    for d in sorted(root.iterdir(), key=lambda p: (p.is_symlink(), p.name)):
        if d.name == "Worktrees" or not d.is_dir():
            continue
        if (d / ".git").exists() and d.resolve() not in seen:
            seen.add(d.resolve())
            repos.append({"name": d.name, "path": str(d), "worktree": False, "parent": None})
    repos.sort(key=lambda r: r["name"])
    wt_root = root / "Worktrees"
    if wt_root.is_dir():
        for project in sorted(p for p in wt_root.iterdir() if p.is_dir()):
            for wt in sorted(w for w in project.iterdir() if w.is_dir()):
                if (wt / ".git").exists():
                    repos.append({"name": wt.name, "path": str(wt), "worktree": True, "parent": project.name})
    return repos


def sh(argv, cwd):
    try:
        rc, out, err = procs.run(argv, cwd, CMD_TIMEOUT, env=dict(os.environ, GH_PROMPT_DISABLED="1", GIT_TERMINAL_PROMPT="0"))
    except subprocess.TimeoutExpired:
        raise RuntimeError("%s timed out after %ss" % (argv[0], CMD_TIMEOUT)) from None
    return rc, out.strip(), err.strip()


def frontmatter(text):
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return {}
    out = {}
    for line in lines[1:]:
        if line.strip() == "---":
            break
        key, sep, value = line.partition(":")
        if sep:
            out[key.strip()] = value.strip()
    return out


def cap(value):
    value = procs.redact(" ".join(value.split()))
    return value if len(value) <= FIELD_MAX else value[:FIELD_MAX - 1].rstrip() + "…"


def is_closed(state):
    words = state.lower().replace(":", " ").split()
    return bool(words) and words[0] in CLOSED


def notes():
    """(path, frontmatter) for every ticket note, skipping _sessions and other underscore dirs."""
    tickets = ai_home() / "Tickets"
    if not tickets.is_dir():
        return
    for client in sorted(c for c in tickets.iterdir() if c.is_dir() and not c.name.startswith("_")):
        for ticket in sorted(t for t in client.iterdir() if t.is_dir()):
            p = ticket / "progress.md"
            if p.is_file():
                yield p, frontmatter(p.read_text(errors="replace"))


DOC_ENTRY = re.compile(r'\s*(?:"([^"]*)"|\'([^\']*)\'|([^,]+))')  # quoted entries may hold commas
URL = re.compile(r"^[a-z][a-z0-9+.-]*://", re.I)


def missing_docs(note_path, raw):
    """`docs:` entries ([a, b]; ~/…, absolute, or relative to the ticket folder) that don't exist (AC66).

    URLs aren't files, so they're never "missing"; quoted entries keep any commas inside them.
    """
    out = []
    for m in DOC_ENTRY.finditer(raw.strip().strip("[]")):
        entry = next(g for g in m.groups() if g is not None).strip()
        if not entry or URL.match(entry):
            continue
        path = Path(os.path.expanduser(entry))
        if not path.is_absolute():
            path = note_path.parent / path
        if not path.exists():
            out.append(entry)
    return out


def source_progress(cfg):
    items = []
    for p, fm in notes():
        if not is_closed(fm.get("state", "")):
            items.append(dict({k: cap(fm.get(k, "")) for k in FIELDS}, source="progress", path=str(p),
                              docs_missing=missing_docs(p, fm.get("docs", ""))))
    return items


def source_closed(cfg):
    """Closed notes, for one check only: Done in Jira or locally, but a branch still has work on it (AC67)."""
    return [{"source": "closed", "path": str(p), "state": fm.get("state", "")} for p, fm in notes()
            if is_closed(fm.get("state", ""))]


class Partial(list):
    """Items from a source that partly failed; `errors` become the source's reason while it stays ok."""

    def __init__(self, items, errors):
        super().__init__(items)
        self.errors = errors


def each_repo(cfg, fn, include_worktrees=True):
    """Run fn per repo. A failing repo is named in the reason; the source only fails when every repo did."""
    items, errors = [], []
    repos = [r for r in discover_repos(projects_home()) if include_worktrees or not r["worktree"]]
    deadline = time.monotonic() + (cfg or {}).get("timeout_s", 30) * DEADLINE_SHARE
    for n, repo in enumerate(repos):
        if time.monotonic() > deadline:  # keep what we have rather than lose it all to the source timeout
            errors.append("out of time: skipped %s" % ", ".join(r["name"] for r in repos[n:]))
            break
        try:
            item = fn(repo)
            if item is not None:
                items.extend(item if isinstance(item, list) else [item])
        except Exception as e:
            errors.append("%s: %s" % (repo["name"], e))
    if errors and not items:
        raise RuntimeError("; ".join(errors))
    return Partial(items, errors)


def repo_item(repo, source, **extra):
    return dict({"source": source, "repo": repo["name"], "worktree": repo["worktree"], "parent": repo["parent"]}, **extra)


def age_days(ts):
    return max(0, (now() - datetime.datetime.fromtimestamp(ts)).days)


def newest_change(path, porcelain):
    """mtime of the newest uncommitted edit, or None."""
    newest = None
    for line in porcelain.splitlines():
        name = line[3:].split(" -> ")[-1].strip().strip('"')
        try:
            m = os.path.getmtime(os.path.join(path, name))
        except OSError:
            continue  # deleted files have no mtime
        newest = m if newest is None else max(newest, m)
    return newest


def git_state(repo):
    rc, branch, err = sh(["git", "rev-parse", "--abbrev-ref", "HEAD"], repo["path"])
    if rc:
        raise RuntimeError("no commits yet" if "unknown revision" in err else (err.splitlines() or ["git failed"])[0])
    _, porcelain, _ = sh(["git", "status", "--porcelain"], repo["path"])
    rc, counts, _ = sh(["git", "rev-list", "--left-right", "--count", "@{u}...HEAD"], repo["path"])
    behind, ahead = (int(n) for n in counts.split()) if rc == 0 and len(counts.split()) == 2 else (None, None)
    _, head, _ = sh(["git", "rev-parse", "--short", "HEAD"], repo["path"])
    rc, stamp, _ = sh(["git", "log", "-1", "--format=%ct"], repo["path"])
    changed = newest_change(repo["path"], porcelain) if porcelain else None
    return repo_item(repo, "git", branch=branch, dirty=bool(porcelain), ahead=ahead, behind=behind, head=head,
                     last_commit_days=age_days(int(stamp)) if rc == 0 and stamp.isdigit() else None,
                     last_change_days=(age_days(changed) if changed is not None else 0) if porcelain else None,
                     last_change_ts=int(changed) if changed is not None else None)


def verify_state(repo):
    _, out, err = sh(["verify", "--status"], repo["path"])
    return repo_item(repo, "verify", status=(out or err).splitlines()[0] if (out or err) else "unknown")


def pr_state(repo):
    rc, remote, _ = sh(["git", "remote", "get-url", "origin"], repo["path"])
    if rc or "github.com" not in remote:
        return None  # PRs only exist for GitHub remotes
    found = {}
    for role, query in (("yours", "author:@me"), ("review requested", "review-requested:@me")):
        rc, out, err = sh(["gh", "pr", "list", "--state", "open", "--search", query, "--limit", "50",
                           "--json", "number,title,headRefName,url,reviewDecision,updatedAt"], repo["path"])
        if rc:
            raise RuntimeError(err.splitlines()[0] if err else "gh failed")
        for p in json.loads(out or "[]"):
            found.setdefault(p.get("number"), repo_item(
                repo, "pr", branch=p.get("headRefName", ""), number=p.get("number"), title=cap(p.get("title", "")),
                url=p.get("url", ""), review=p.get("reviewDecision") or "", role=role, updated_at=p.get("updatedAt", "")))
    return list(found.values())


def jira_source(entry):
    def fn(cfg):
        # Only this client's open notes: another client's key makes the whole JQL fail with 400
        keys = [i["path"].split(os.sep)[-2] for i in source_progress(cfg)
                if i["path"].split(os.sep)[-3] == entry.get("client")]
        return jira.fetch(entry, keys)
    return fn


ADAPTERS = {"jira": jira_source}  # remote ticket systems, by `type`


def unsupported(entry):
    def fn(cfg):
        raise RuntimeError("unsupported ticket source type %r" % entry.get("type"))
    return fn


def jira_sync(clients):
    """`orch sync-jira` per client: refreshes progress.md state/next/jira/updated from Jira, before we read them (AC65)."""
    def fn(cfg):
        orch = ai_home() / "harness" / "bin" / "orch"
        if not orch.exists():
            raise RuntimeError("orch not found at %s" % orch)
        errors, done = [], []
        # Inside the source budget, so no orch is still rewriting notes once later sources read them
        deadline = time.monotonic() + (cfg or {}).get("timeout_s", 30) * 0.8
        for n, client in enumerate(clients):
            left = deadline - time.monotonic()
            if left <= 0.5:
                errors.append("out of time: skipped %s" % ", ".join(clients[n:]))
                break
            try:
                rc, out, err = procs.run([str(orch), "sync-jira", "--client", client], str(ai_home()), min(SYNC_TIMEOUT, left))
            except subprocess.TimeoutExpired:
                errors.append("%s: timed out after %ss" % (client, SYNC_TIMEOUT))
                continue
            if rc:
                errors.append("%s: %s" % (client, ((err or out).strip().splitlines() or ["exit %s" % rc])[-1]))
            else:
                done.append(client)
        if errors and not done:
            raise RuntimeError("; ".join(errors))
        return Partial([], errors)
    return fn


def sources(cfg):
    clients = sorted({e.get("client") for e in cfg.get("ticket_sources") or []
                      if isinstance(e, dict) and e.get("type") == "jira" and e.get("client")})
    out = [("jira sync", jira_sync(clients))] if clients else []
    out += [
        ("progress", source_progress),
        ("closed", source_closed),
        ("git", lambda c: each_repo(c, git_state)),
        ("verify", lambda c: each_repo(c, verify_state, include_worktrees=False)),
        ("prs", lambda c: each_repo(c, pr_state, include_worktrees=False)),
    ]
    for entry in cfg.get("ticket_sources") or []:
        if not isinstance(entry, dict):
            continue
        adapter = ADAPTERS.get(entry.get("type"))
        name = "tickets:%s:%s" % (entry.get("client", "?"), entry.get("type", "?"))  # never the credential
        out.append((name, adapter(entry) if adapter else unsupported(entry)))
    return out


def gather(cfg):
    timeout = cfg.get("timeout_s", 30)
    results = [run_source(name, fn, timeout, cfg) for name, fn in sources(cfg)]
    for r in results:
        r["items"] = [attribute(i, cfg) for i in r["items"]]
    return {"generated_at": now().isoformat(), "sources": results}


def write_facts(facts, ai):
    briefs = Path(ai) / "Briefs"
    briefs.mkdir(parents=True, exist_ok=True)
    path = briefs / ("%s.facts.json" % facts["generated_at"][:10])
    tmp = path.with_name("." + path.name + ".tmp")
    tmp.write_text(json.dumps(facts, indent=2) + "\n")
    os.replace(tmp, path)
    return str(path)


def client_for_repo(name, repo_clients):
    for pattern, client in (repo_clients or {}).items():
        if any(fnmatch.fnmatchcase(name, alt.strip()) for alt in pattern.split("|")):
            return client
    return None


def from_ticket_folder(path):
    """(client, ticket) when path is <ai>/Tickets/<client>/<ID>/..., else (None, None)."""
    try:
        rel = Path(path).resolve().relative_to((ai_home() / "Tickets").resolve()).parts
    except (ValueError, OSError):
        return None, None
    if len(rel) >= 2 and not rel[0].startswith("_"):
        return rel[0], rel[1]
    return None, None


def attribute(item, cfg):
    """Client: ticket folder, then repo_clients (worktrees use their parent). Ticket: folder, then branch name."""
    item = dict(item)
    client, ticket = from_ticket_folder(item["path"]) if item.get("path") else (None, None)
    if not client:
        name = item.get("parent") if item.get("worktree") else item.get("repo")
        client = client_for_repo(name, cfg.get("repo_clients")) if name else None
    client = client or (item.get("client") if item.get("client") not in (None, "", "Unassigned") else None)
    if not ticket:
        m = TICKET.search(item.get("branch") or "")
        ticket = m.group(1) if m else None
    ticket = ticket or (item.get("ticket") if item.get("ticket") not in (None, "", "No ticket") else None)
    item["client"] = client or "Unassigned"
    item["ticket"] = ticket or "No ticket"
    return item
