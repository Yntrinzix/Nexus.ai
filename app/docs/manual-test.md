# Manual test checklist

Do one step at a time. Write ✅ or ❌ in the box, plus a note if something looked wrong.

Before you start: build with `npm run app` in `app/`. Have one Copilot tab and one Cortex tab open in Terminal.

## A. Window closed, app still working (AC13, AC15)

1. Close the Nexus window with the red button.
   Expected: the window goes away, the Nexus icon stays in the Dock.
   [ ]
2. In the Copilot tab, ask something that needs your approval (for example "run `ls`").
   Expected: the Dock icon shows a red 1, the menu bar shows 🔴1, and a notification appears.
   [ ]
3. Approve the request in the tab.
   Expected: the red 1 and 🔴1 go away.
   [ ]
4. Press Cmd+Q with Nexus selected.
   Expected: Nexus quits; its Dock icon is gone.
   [ ]

## B. Tray, Keep on Top, window position (AC14, AC16, AC17, AC18)

5. Open Nexus again. Close the window. Click the Nexus item in the menu bar (use the Dock icon if it's hidden by the notch).
   Expected: the window comes back.
   [ ]
6. Turn on Keep on Top (Nexus menu). Click on another app.
   Expected: Nexus stays above the other app.
   [ ]
7. Move and resize the window. Quit with Cmd+Q and open Nexus again.
   Expected: Keep on Top is still on, and the window opens where you left it, at the same size.
   [ ]

## C. Notifications and tabs (AC21, AC22)

8. Make the Copilot tab need you again, then switch to a different Terminal tab.
   Expected: a notification appears.
   [ ]
9. Click the notification.
   Expected: Terminal comes forward on the Copilot tab.
   [ ]
10. Stay on the Copilot tab and make it need you again.
    Expected: no notification (you are already looking at it). The badge still shows 1.
    [ ]
11. Switch to another tab, make the Copilot tab need you, wait for the notification, then approve in the tab and let the agent run a tool.
    Expected: the row changes from needs-you to thinking, and the notification disappears from Notification Centre.
    [ ]
12. Repeat steps 8 and 9 with the Cortex tab.
    Expected: same results.
    [ ]

## D. Terminal hidden or minimised (QA-T4-003)

Quitting Terminal ends every agent in it, so there's no live tab left to focus. That case doesn't need testing. These steps cover what really happens day to day.

13. Click on Terminal, then press Cmd+H to hide it. In Nexus, click the Copilot row.
    Expected: within about 5 seconds Terminal reappears on the Copilot tab. No "denied" banner.
    [ ]
14. Minimise the Cortex window (yellow button). In Nexus, click the Cortex row.
    Expected: the window comes back out of the Dock and is in front.
    [ ]

## E. Permission denied (T0 deferred)

15. In Terminal, run `tccutil reset AppleEvents nz.archangel.nexus`.
    Expected: no error.
    [ ]
16. Click a row in Nexus. When macOS asks to let Nexus control Terminal, click Don't Allow.
    Expected: a banner appears saying Nexus can't control Terminal, with a button to open settings.
    [ ]
17. Click the banner button and turn Terminal back on for Nexus. Click a row.
    Expected: the tab is focused and the banner goes away.
    [ ]

## F. Renderer locked down (AC31, dev build only)

18. In `app/`, run `npm run dev`. In the window, choose View > Toggle Developer Tools, open Console.
    Expected: DevTools opens.
    [ ]
19. Type `typeof require` and press Enter.
    Expected: `'undefined'`.
    [ ]
20. Type `typeof process` and press Enter.
    Expected: `'undefined'`.
    [ ]
21. Quit the dev build. Open the packaged `Nexus.app` and look at the menu bar.
    Expected: there is no View menu.
    [ ]

## G. Fresh clone (AC36)

22. (Done by Archon on 2026-11-30: fresh clone built and signed.) Quit Nexus first. Then run `git clone ~/Projects/nexus /tmp/nexus-clone && cd /tmp/nexus-clone/app && npm ci && npm run app`.
    Expected: the build finishes and Nexus opens.
    [ ]

## H. Dismissals survive a missing sessions folder (QA-X2-002)

23. Dismiss any row with ✕. Quit Nexus (Cmd+Q).
    Expected: the row disappears before Nexus quits.
    [ ]
24. In Terminal run `mv ~/.nexus/sessions ~/.nexus/sessions.off`, then open Nexus.
    Expected: the list is empty and nothing crashes.
    [ ]
25. Quit Nexus. Run `mv ~/.nexus/sessions.off ~/.nexus/sessions`, then open Nexus again.
    Expected: the row you dismissed is still hidden.
    [ ]

## I. Threads between two sessions (needs two live sessions, X and Y)

26. In X run `nexus-fork thread open "<Y's title>" "ping"`.
    Expected: it prints `opened with <Y>: t-xxxxxx`; both cards show a `Thread t-xxxxxx with ...` chip.
    [ ]
27. In Y send any prompt.
    Expected: Y's context shows `Thread t-xxxxxx #1 from <X>: ping`, once. Then `nexus-fork thread say t-xxxxxx "pong"` in Y, and a prompt in X shows `#2`.
    [ ]
28. Run `nexus-fork thread close t-xxxxxx "agreed to ping"` in X.
    Expected: the chips disappear, `~/.nexus/threads/_archive/t-xxxxxx.json` exists, and Y's next prompt shows `Thread t-xxxxxx closed by <X>: agreed to ping`.
    [ ]
29. Open a thread, send 10 messages, try an 11th.
    Expected: refused as paused, amber chip on both cards; `thread resume` lets it continue.
    [ ]

30. Restart Nexus on this build. With a child in a Nexus terminal sitting idle, run `nexus-fork thread open <child> "question"`. Do not touch the child. Within about 10s it types the `[nexus-wake t-...]` line and replies. Expect `wake.sent` in the app log.
31. Repeat with `--no-wake`: the child must stay idle.
32. Type half a prompt in the child, then open a thread to it: no nudge until you have been idle 60s.

## Results (2026-11-30, run by Archangel on Nexus.app, with real Copilot and Cortex tabs)

| Steps | Result | Notes |
|---|---|---|
| 1–4 (A) | ✅ | Badge and notification appear while Copilot waits; badge clears on approve; Cmd+Q quits. |
| 5–6 (B) | ✅ | Dock click restores the window; Keep on Top works. The menu bar icon is often hidden by the notch. |
| 7 (B) | ✅ position, ⚠️ size | Position and Keep on Top persist; size not restored on a secondary display. Logged as v1.1. |
| 8–12 (C) | ✅ | Notification click focuses the right tab for Copilot and Cortex. The first run failed (click lost after the banner auto-dismissed) and was fixed by keeping the Notification reference until Nexus closes it. Root cause unconfirmed: the OS `close` event was not seen in the log. No notification while you're looking at the tab. Notification cleared when the session left needs-you. |
| 13–14 (D) | ✅ | Hidden (Cmd+H) and minimised Terminal windows come back to the front. |
| 15–17 (E) | ✅ | Don't Allow shows the banner with [Open Automation Settings]; re-enabling clears it. The banner only appears after a tab switch is attempted. |
| 18–21 (F) | ✅ | Dev build: `typeof require` and `typeof process` are `'undefined'`. Packaged build has no View menu. |
| 22 (G) | ✅ | Fresh clone builds and signs (run by Archon). |
| 23–25 (H) | ✅ | A dismissal survives a missing sessions folder (1 entry kept). |
