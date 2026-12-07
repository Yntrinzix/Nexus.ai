#!/usr/bin/env python3
"""Register the Nexus status hook with Copilot CLI and Cortex Code.

  python3 install.py              add the hooks (safe to re-run)
  python3 install.py --dry-run    show exactly what would change, write nothing
  python3 install.py --uninstall  remove only the Nexus hooks
  python3 install.py --brief      schedule the morning brief (08:30 Mon–Fri); add --dry-run or --uninstall

Copilot gets its own file ($COPILOT_HOME/hooks/nexus.json, default ~/.copilot), so no existing Copilot hook
file is touched. Cortex has one config ($CORTEX_HOME/hooks.json, default ~/.snowflake/cortex): our entries are
appended next to whatever is already there, and a timestamped backup is written before every change.
Our entries are recognised by their command (status.py ... --agent), so moving the repo and re-running is fine.
"""

import difflib
import json
import os
import plistlib
import shutil
import subprocess
import sys
import time
from pathlib import Path

STATUS = Path(__file__).resolve().parent / "hooks" / "status.py"
FAMILY = Path(__file__).resolve().parent / "hooks" / "family.py"
RECALL = Path(__file__).resolve().parent / "hooks" / "recall.py"
BRIEF_RUN = Path(__file__).resolve().parent / "brief" / "run.py"
NEXUS_STATUS = Path(__file__).resolve().parent / "bin" / "nexus-status"
NEXUS_FORK = Path(__file__).resolve().parent / "bin" / "nexus-fork"
NEXUS_WORKTREE = Path(__file__).resolve().parent / "bin" / "nexus-worktree"
BRIEF_LABEL = "ai.nexus.brief"
COPILOT_EVENTS = ["sessionStart", "userPromptSubmitted", "notification", "postToolUse", "agentStop", "errorOccurred", "sessionEnd"]
CORTEX_EVENTS = ["SessionStart", "UserPromptSubmit", "Notification", "PermissionRequest", "PostToolUse", "Stop", "SessionEnd"]
TOOL_EVENTS = {"PostToolUse", "PreToolUse"}  # Cortex tool events need a matcher
# family.py: notes, links and collisions from other sessions; prints only when it has something.
COPILOT_FAMILY_EVENTS = ["userPromptSubmitted", "preToolUse"]
CORTEX_FAMILY_EVENTS = ["UserPromptSubmit", "PreToolUse"]


def copilot_home():
    return Path(os.environ.get("COPILOT_HOME") or Path.home() / ".copilot")


def cortex_home():
    return Path(os.environ.get("CORTEX_HOME") or Path.home() / ".snowflake" / "cortex")


def command(event, agent, script=STATUS):
    return 'python3 "%s" %s --agent %s' % (script, event, agent)


def is_ours(cmd, agent):
    return isinstance(cmd, str) and ("status.py" in cmd or "family.py" in cmd) and ("--agent %s" % agent) in cmd


def copilot_config():
    return {
        "version": 1,
        "hooks": {
            e: [{"type": "command", "bash": command(e, "copilot", script), "timeoutSec": 5}
                for script, events in ((STATUS, COPILOT_EVENTS), (FAMILY, COPILOT_FAMILY_EVENTS)) if e in events]
            for e in COPILOT_EVENTS + [x for x in COPILOT_FAMILY_EVENTS if x not in COPILOT_EVENTS]
        },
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
    for script, events in ((STATUS, CORTEX_EVENTS), (FAMILY, CORTEX_FAMILY_EVENTS)):
        for e in events:
            group = {"hooks": [{"type": "command", "command": command(e, "cortex", script), "timeout": 5}]}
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
    link_bin(RECALL, uninstall, dry)
    link_bin(NEXUS_FORK, uninstall, dry)  # `nexus-fork`: "branch 3" / "handover" from inside a session
    link_bin(NEXUS_WORKTREE, uninstall, dry)  # gives each branch its own git worktree


def link_bin(target, uninstall, dry):
    """$NEXUS_HOME/bin/<name> → this repo's copy; a real file of the same name is left alone."""
    link = Path(os.environ.get("NEXUS_HOME") or Path.home() / ".nexus") / "bin" / target.name
    current = link.resolve() if link.is_symlink() else None
    if uninstall:
        if current == target:
            print("%s %s" % ("would remove" if dry else "removed", link))
            if not dry:
                link.unlink()
        return
    if current == target:
        return
    if link.exists() and not link.is_symlink():
        print("left alone: %s is a real file, not our link" % link)
        return
    print("%s %s -> %s" % ("would link" if dry else "linked", link, target))
    if not dry:
        link.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        if link.is_symlink():
            link.unlink()
        link.symlink_to(target)


def brief_plist():
    home = Path.home()
    ai = Path(os.environ.get("NEXUS_AI_HOME") or home / ".ai")
    path = ":".join([str(home / ".local" / "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"])
    return {
        "Label": BRIEF_LABEL,
        "ProgramArguments": ["/usr/bin/python3", str(BRIEF_RUN)],
        # One entry per weekday; launchd runs a missed calendar job once on wake
        "StartCalendarInterval": [{"Weekday": d, "Hour": 8, "Minute": 30} for d in range(1, 6)],
        "EnvironmentVariables": dict({"PATH": path}, **({"NEXUS_AI_HOME": str(ai)} if os.environ.get("NEXUS_AI_HOME") else {})),
        "StandardOutPath": str(ai / "Briefs" / "run.log"),
        "StandardErrorPath": str(ai / "Briefs" / "run.log"),
    }


def launchctl(*args):
    """Return code of launchctl, or 0 under NEXUS_NO_LAUNCHCTL (tests)."""
    if os.environ.get("NEXUS_NO_LAUNCHCTL"):
        return 0
    return subprocess.run(["launchctl", *args], capture_output=True).returncode


def brief(uninstall, dry):
    """~/Library/LaunchAgents/ai.nexus.brief.plist: the 08:30 Mon–Fri morning brief."""
    agents = Path(os.environ.get("NEXUS_LAUNCHAGENTS") or Path.home() / "Library" / "LaunchAgents")
    target = agents / ("%s.plist" % BRIEF_LABEL)
    domain = "gui/%d" % os.getuid()
    link_bin(NEXUS_STATUS, uninstall, dry)  # `nexus-status`: the board + brief for any agent (AC68)
    if uninstall:
        if not target.exists():
            print("Nothing to change: the brief job is not installed.")
            return 0
        print("%s %s" % ("would remove" if dry else "removed", target))
        if not dry:
            launchctl("bootout", domain, str(target))
            target.unlink()
        return 0
    data = plistlib.dumps(brief_plist())
    config = Path(os.environ.get("NEXUS_AI_HOME") or Path.home() / ".ai") / "Briefs" / "config.json"
    if dry:
        sys.stdout.write(data.decode())
        if not config.exists():
            print("would write %s (facts only, no AI)" % config)
        print("Dry run: nothing written.")
        return 0
    if not config.exists():  # facts only until Archangel picks an AI; an existing choice is never overwritten
        write_atomic(config, json.dumps({"provider": "none", "fallback": []}, indent=2) + "\n")
        print("wrote %s (facts only, no AI)" % config)
    if target.exists() and target.read_bytes() == data:
        if launchctl("print", "%s/%s" % (domain, BRIEF_LABEL)) == 0:
            print("Nothing to change: the brief job is already installed.")
            return 0
        print("plist is current but the job isn't loaded: loading it")
        if launchctl("bootstrap", domain, str(target)):
            print("launchctl bootstrap failed: the brief won't run until it loads", file=sys.stderr)
            return 1
        print("loaded %s" % target)
        return 0
    agents.mkdir(parents=True, exist_ok=True)
    launchctl("bootout", domain, str(target))  # reload so a changed schedule takes effect
    tmp = target.with_name("." + target.name + ".nexus.tmp")
    tmp.write_bytes(data)
    os.replace(tmp, target)
    if launchctl("bootstrap", domain, str(target)):
        print("wrote %s but launchctl bootstrap failed: the brief won't run until it loads" % target, file=sys.stderr)
        return 1
    print("installed %s (08:30 Mon–Fri)" % target)
    return 0


def main(argv):
    uninstall = "--uninstall" in argv
    dry = "--dry-run" in argv
    if "--brief" in argv:
        return brief(uninstall, dry)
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
