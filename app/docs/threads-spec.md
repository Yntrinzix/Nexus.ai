# Nexus threads: two sessions talk without Archangel as postman

Status: v1. A thread is a two-session conversation carried by the existing notes inbox
(`$NEXUS_HOME/inbox/<session>`), delivered once on the receiver's next prompt by `hooks/family.py`.
Nothing is typed into a terminal. Autonomous wake-up (`inbox --wait`, headless resume) is phase 2.

## Commands (`nexus-fork thread ...`)

| Command | Does |
|---|---|
| `open <who> ["<text>"]` | open a thread with one session (id, prefix or title), optional first message |
| `say <thread> "<text>"` | send a message to the other participant |
| `close <thread> "<resolution>"` | end it; the resolution is mandatory |
| `resume <thread>` | clear the turn-cap pause (Archangel's call) |
| `list` / `show <thread>` | open threads of this session / one thread's log and state |
| `sweep` | run the orphan sweep and the archive reaper now |

Identity is the session `nexus-fork` finds from its environment, never a flag.

## Acceptance criteria

- **AC1 open:** creates `threads/<t-hex>.json` between this session and exactly one other known session.
  Refused: self, an id that is not valid, a selector that matches several sessions, a second open thread
  for the same pair, or a session already in 3 open threads.
- **AC2 say:** only a participant, only on an open thread. Sends a note (`kind: thread`, `thread`, `seq`)
  to the other side; `seq` increases by one per message; the text is cleaned, redacted and capped like any
  note; the thread log keeps the last 200 messages.
- **AC3 delivery:** the receiver gets it once, inside the shared-data fence, as `Thread <id> #<seq> from <title>`.
  A thread note whose sender or receiver is not a participant, or whose thread does not exist, is never delivered.
- **AC4 turn cap:** after 10 messages since the last `resume`, `say` is refused and both cards show a warn
  chip. `resume` clears it and the count.
- **AC5 close:** needs a non-empty resolution and a participant. The record moves to `threads/_archive/` with
  the resolution; unread messages of that thread are dropped for both sides; the other side gets a
  `Thread <id> closed by <title>: <resolution>` note; the family link between the pair is removed; `say` on it is refused.
- **AC6 orphan sweep:** an open thread idle 24h, or whose two participants have no live session, is closed
  with an `auto-closed` resolution. A recent thread with a live participant is untouched.
- **AC7 reaper:** archived threads older than 7 days that carry a resolution are unlinked, one explicit path
  at a time, only inside `threads/_archive/`, and logged to `threads/reaped.log`. Younger ones, and ones
  without a resolution, stay.
- **AC8 card chip:** each participant's card shows `Thread <id> with <title>` while it is open; gone when closed.
- **AC9 hook:** the family hook runs the sweep at most once per 10 minutes and never fails or delays a prompt.
- **AC10 privacy:** folders 0700, files 0600.

## Input-space matrix (say)

| thread state | caller | under cap | result |
|---|---|---|---|
| open | participant | yes | sent (AC2) |
| open | participant | no | refused, paused (AC4) |
| open | not a participant | any | refused (AC2) |
| closed or archived | any | any | refused (AC5) |
| missing | any | any | refused (AC2) |

## Out of scope for v1 (with reason)

- tmux `send-keys` wake-up and a card Deliver button: the embedded terminal attaches one pane at a time, and
  typing into a pane cannot tell a permission prompt from a prompt. Phase 2 uses `inbox --wait`.
- Threads of 3 or more: every message would fan out into N-1 agent turns. Human relay for now.
- Writing the resolution into a ticket's `progress.md` or Knowledge: promotion stays Archangel's decision.
