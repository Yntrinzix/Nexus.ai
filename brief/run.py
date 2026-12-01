#!/usr/bin/env python3
"""Morning brief entry point (launchd runs this at 08:30 Mon–Fri; Nexus "Run now" kickstarts the same job).

Gather facts, write them, summarise, write the brief. One run at a time: a held flock on Briefs/.lock makes a
second run exit quietly, and a lock file left by a crashed run doesn't block, because nobody holds its flock.
"""

import fcntl
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import gather  # noqa: E402
import summarise  # noqa: E402


def main(argv):
    ai = gather.ai_home()
    briefs = ai / "Briefs"
    briefs.mkdir(parents=True, exist_ok=True)
    with open(briefs / ".lock", "a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print("brief: already running")
            return 0
        cfg = summarise.load_config(ai)
        facts = gather.gather(cfg)
        gather.write_facts(facts, ai)
        try:
            result = summarise.summarise(facts, cfg, ai)
        except OSError as e:
            print("brief: could not write the brief: %s" % e, file=sys.stderr)
            return 1
        print("brief: %s (%s)" % (result["path"], result["provider_used"]))
        return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
