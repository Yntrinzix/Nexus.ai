#!/usr/bin/env python3
"""Register the Nexus status hook with Copilot CLI and Cortex Code.

  python3 install.py              add the hooks (safe to re-run)
  python3 install.py --dry-run    show exactly what would change, write nothing
  python3 install.py --uninstall  remove only the Nexus hooks

Copilot gets its own file ($COPILOT_HOME/hooks/nexus.json, default ~/.copilot), so no existing Copilot hook
file is touched. Cortex has one config ($CORTEX_HOME/hooks.json, default ~/.snowflake/cortex): our entries are
appended next to whatever is already there, and a timestamped backup is written before every change.
Our entries are recognised by their command (status.py ... --agent), so moving the repo and re-running is fine.
"""

import difflib
import json
import os
import shutil
import sys
import time
from pathlib import Path

STATUS = Path(__file__).resolve().parent / "hooks" / "status.py"
RECALL = Path(__file__).resolve().parent / "hooks" / "recall.py"
COPILOT_EVENTS = ["sessionStart", "userPromptSubmitted", "notification", "postToolUse", "agentStop", "errorOccurred", "sessionEnd"]
CORTEX_EVENTS = ["SessionStart", "UserPromptSubmit", "Notification", "PermissionRequest", "PostToolUse", "Stop", "SessionEnd"]
TOOL_EVENTS = {"PostToolUse"}  # Cortex tool events need a matcher


def copilot_home():
    return Path(os.environ.get("COPILOT_HOME") or Path.home() / ".copilot")


def cortex_home():
    return Path(os.environ.get("CORTEX_HOME") or Path.home() / ".snowflake" / "cortex")


def command(event, agent):
    return 'python3 "%s" %s --agent %s' % (STATUS, event, agent)


def is_ours(cmd, agent):
    return isinstance(cmd, str) and "status.py" in cmd and ("--agent %s" % agent) in cmd


def copilot_config():
    return {
        "version": 1,
        "hooks": {e: [{"type": "command", "bash": command(e, "copilot"), "timeoutSec": 5}] for e in COPILOT_EVENTS},
    }


def strip_cortex(cfg):
    """Copy of the Cortex config with every Nexus entry removed (and event lists we emptied dropped)."""
    cfg = json.loads(json.dumps(cfg))
    hooks = cfg.get("hooks", {})
    for event in list(hooks):
        groups = hooks[event]
        if not isinstance(groups, list):
            continue
        kept = []
        for g in groups:
            inner = g.get("hooks") if isinstance(g, dict) else None
            if isinstance(inner, list) and inner and all(is_ours(h.get("command"), "cortex") for h in inner if isinstance(h, dict)):
                continue
            kept.append(g)
        if kept:
            hooks[event] = kept
        elif groups:
            del hooks[event]  # only ours were there
    return cfg


def add_cortex(cfg):
    cfg = strip_cortex(cfg)
    hooks = cfg.setdefault("hooks", {})
    for e in CORTEX_EVENTS:
        group = {"hooks": [{"type": "command", "command": command(e, "cortex"), "timeout": 5}]}
        if e in TOOL_EVENTS:
            group = dict(matcher=".*", **group)
        hooks.setdefault(e, []).append(group)
    return cfg


def dump(cfg):
    return json.dumps(cfg, indent=2) + "\n"


def write_atomic(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name("." + path.name + ".nexus.tmp")
    tmp.write_text(text)
    os.replace(tmp, path)


def plan(uninstall):
    """[(path, old text or None, new text or None)] for each file that would change."""
    changes = []
    cp = copilot_home() / "hooks" / "nexus.json"
    old = cp.read_text() if cp.exists() else None
    new = None if uninstall else dump(copilot_config())
    if old != new:
        changes.append((cp, old, new))

    xp = cortex_home() / "hooks.json"
    old = xp.read_text() if xp.exists() else None
    if old is None and uninstall:
        return changes
    cfg = json.loads(old) if old else {"hooks": {}}
    new = dump(strip_cortex(cfg) if uninstall else add_cortex(cfg))
    if old is not None and json.loads(old) == json.loads(new):
        new = old  # semantically unchanged: leave the bytes alone
    if old != new:
        changes.append((xp, old, new))
    return changes


def show(changes):
    for path, old, new in changes:
        diff = difflib.unified_diff((old or "").splitlines(True), (new or "").splitlines(True),
                                    str(path) if old is not None else "/dev/null",
                                    str(path) if new is not None else "/dev/null")
        sys.stdout.writelines(diff)
        print()


def link_recall(uninstall, dry):
    """$NEXUS_HOME/bin/recall.py → this repo's copy, so Nexus branches can name one short, stable path."""
    link = Path(os.environ.get("NEXUS_HOME") or Path.home() / ".nexus") / "bin" / "recall.py"
    current = link.resolve() if link.is_symlink() else None
    if uninstall:
        if current == RECALL:
            print("%s %s" % ("would remove" if dry else "removed", link))
            if not dry:
                link.unlink()
        return
    if current == RECALL:
        return
    if link.exists() and not link.is_symlink():
        print("left alone: %s is a real file, not our link" % link)
        return
    print("%s %s -> %s" % ("would link" if dry else "linked", link, RECALL))
    if not dry:
        link.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        if link.is_symlink():
            link.unlink()
        link.symlink_to(RECALL)


def main(argv):
    uninstall = "--uninstall" in argv
    dry = "--dry-run" in argv
    if not uninstall and not STATUS.exists():
        sys.exit("status hook not found at %s" % STATUS)
    link_recall(uninstall, dry)
    changes = plan(uninstall)
    if not changes:
        print("Nothing to change: Nexus hooks are already %s." % ("removed" if uninstall else "installed"))
        return 0
    show(changes)
    if dry:
        print("Dry run: nothing written.")
        return 0
    stamp = time.strftime("%Y%m%d-%H%M%S")
    for path, old, new in changes:
        if old is not None:
            shutil.copy2(path, path.with_name("%s.nexus-%s.bak" % (path.name, stamp)))
        if new is None:
            path.unlink()
        else:
            json.loads(new)  # never write invalid JSON
            write_atomic(path, new)
        print("%s %s" % ("removed" if new is None else "updated", path))
    print("Done. New agent sessions pick this up; already-open tabs keep their old hooks.")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
