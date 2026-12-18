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

## Phase 2: auto wake-up (Nexus app)

The Nexus app watches for thread messages waiting for a session that runs in a Nexus tmux terminal and
starts its turn, so nobody types "go". Threads wake by default; `thread open --no-wake` turns it off.

- **AC11:** `thread open` stores `wake` (default true); `--no-wake` stores false.
- **AC12:** the turn cap counts turns without Archangel. A prompt that is not a wake prompt resets the
  count for that session's open threads; a wake prompt (`[nexus-wake t-xxxxxx] ...`), or a payload with
  no prompt text, does not.
- **AC13:** the app sends only when the agent is `idle`/`done` (not thinking, not asking), its record is
  older than 5 s, nobody typed in the pane in the last 60 s, and the message was not already nudged
  within 45 s. After 3 unanswered nudges it stops and puts a warn chip on the card.
- **AC14:** only a message from the other member of an open thread with wake on counts.
- **AC15:** the nudge is one fixed printable-ASCII line typed with `send-keys -l --` into an
  `nx-xxxxxxxx` session; nothing from a message body is ever typed.
- **AC16:** before typing, two pane captures 400 ms apart must match. Sessions outside the Nexus tmux
  (Terminal.app tabs) are never woken; they keep the manual path.
- Known gap: a draft typed more than 60 s ago and left unsent cannot be seen and would get the nudge
  appended. Use `--no-wake` for a thread whose receiver you are working in.

## Phase 3: the Tree shows who is talking

- AC17: an open thread with a message in the last 30s is "talking"; direction is the last sender to the other member.
- AC18: quiet, closed or malformed threads are not talking, and no message text is ever sent to the window.
- AC19: Branches view: a family line between two talkers animates dashes from sender to receiver (reversed via CSS when the sender is the edge target).
- AC20: talkers with no line get a temporary line while they talk; Linked view animates both spokes (sender's runs toward the hub). Reduced motion shows a static coloured line.

## Phase 4: draw and delete links in the Tree

- AC21: `nexus-fork pair link <id> <id>` links two sessions both ways without a session record of its own.
- AC22: `nexus-fork pair unlink <id> [<id>]` drops one link, or all of one session's links; nothing to drop is not an error.
- AC23: bad ids, self-links and malformed usage exit 2 and change nothing; a session already at 4 links exits 3.
- AC24-AC26: the app's `setLink` and `unlinkSession` IPC maps exit 0, 3 and others to `ok`, `full` and `error`; bad or equal ids never reach the script.
- AC27-AC29: Linked view only. Dragging from a card's dot onto another card links them; selecting a card's line and pressing Backspace removes all of that card's links. Hubs, self-drops, talk lines and family lines are ignored.
