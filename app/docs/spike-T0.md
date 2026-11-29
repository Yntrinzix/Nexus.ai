> Historical record of the T0 spike (2026-11-27). The spike code, `NEXUS_SPIKE_TTY` and `spike-T0.log` have since been removed; see the README for the real app.

# T0 spike: run sheet (⌨️ Archangel)

Evidence log: `app/docs/spike-T0.log`. Every notification show/failed/click/close, badge set and osascript result (exit code, stdout, stderr) is appended there with an ISO timestamp.

## Setup

1. Open a **Terminal.app** tab to be the target ("tab A") and run `tty`. Note the value, e.g. `/dev/ttys004`.
2. In a **different** Terminal tab or window ("tab B"):

```sh
cd /Users/t828819/Projects/nexus/app
osascript -e 'quit app "Nexus"' 2>/dev/null; true   # only if an old spike is running
tccutil reset AppleEvents nz.archangel.nexus
npm run build && npx electron-builder --mac --dir
codesign -dv dist/mac-arm64/Nexus.app
open --env NEXUS_SPIKE_TTY=/dev/ttysNNN dist/mac-arm64/Nexus.app   # tty from step 1
```

Use `open --env`, not `npm run app`. `open` does not pass your shell env through, so `npm run app` leaves the tty unset. Don't launch `Contents/MacOS/Nexus` directly from Terminal either: Terminal would become the TCC "responsible process" and the Automation prompt would name Terminal, not Nexus.

If the tray menu says `Focus tty (NEXUS_SPIKE_TTY unset/invalid)…`, the env var didn't arrive or didn't match `^/dev/ttys\d{1,4}$`.

## Steps and results

| # | AC | Do | Look for | Result |
|---|---|---|---|---|
| 1 | `codesign -dv` | Read the output from Setup | `Signature=adhoc`, `Identifier=nz.archangel.nexus` | |
| 2 | Notification attributed to Nexus, `failed` never fires | On launch, a notification fires automatically. If macOS asks to allow notifications, Allow, then tray → **Send test notification** | Banner/Notification Centre entry headed "Nexus". Log has `notification.show` and **no** `notification.failed` | |
| 3 | Dock badge "1" + menu bar `🔴1` | Look at the Dock and menu bar | Red "1" on the Nexus Dock icon, `🔴1` in the menu bar. Log `badge.set` shows `dockBadge:"1"`, `trayTitle:"🔴1"` | |
| 4 | Click fires `click` | Tray → **Send test notification**, then click the banner (or the entry in Notification Centre) | Log `notification.click`, window shows | |
| 5 | Automation prompt + focus | Select some other tab so tab A is **not** selected and Terminal isn't frontmost. Tray → **Focus tty /dev/ttysNNN…** | macOS prompt "“Nexus” wants access to control “Terminal”" with the usage text. Click **Allow**. Tab A is selected and Terminal is frontmost. Log `osascript.result` has `exitCode:0`, `stdout:"ok"` | |
| 6 | Denied → `-1743` | Tray → Quit. In tab B: `tccutil reset AppleEvents nz.archangel.nexus`, then the same `open --env …` line. Tray → **Focus tty…**, click **Don't Allow** | Log `osascript.result` has non-zero `exitCode`, `denied:true` and stderr containing `(-1743)`. Paste the line below | |
| 7 | AC31 renderer isolation | Tray → **Open DevTools**, Console: `typeof require` and `typeof process` | Both `'undefined'`. Window text says `Bridge: ok` | |
| 8 | lint + typecheck | `npm run lint && npm run typecheck` | exit 0 (already passed in the agent run, re-check is optional) | |

Captured `-1743` line:

```
```

Screenshot path (notification), optional:

## Gate

If step 2 logs `notification.failed`, or step 3 shows no badge, record the log lines above and **STOP**: don't start T2–T7. Report to Archangel.

## Results (2026-11-27, run with Archangel)

| AC | Result | Evidence |
|---|---|---|
| Packaged + ad-hoc signed | PASS | `codesign -dv`: `Identifier=nz.archangel.nexus`, `Signature=adhoc` |
| Notification shows, attributed to Nexus, `failed` never fires | PASS after Archangel allowed Nexus in System Settings → Notifications | log `notification.show` then `notification.click` at 02:54:47; no `failed` event |
| Dock badge "1" | PASS (seen by Archangel) | log `badge.set dockBadge:"1"` |
| Menu bar `🔴1` | NOT VISIBLE: set (log `trayTitle:"🔴1"`) but hidden behind the MacBook notch / full menu bar | Archangel: "no" |
| Automation prompt + focus by tty | PASS | first call granted (`denied:false`); `/dev/ttys024` gave `stdout:"ok"` in ~0.7 s and Archangel confirmed the window came forward |
| Unknown tty | handled | closed target `/dev/ttys026` gave `stdout:"not-found"`, exit 0 |
| Overlapping clicks | handled | log `focus.busy` |
| Don't Allow gives -1743 | DEFERRED to T7 manual checklist | |
| Notification click handler | PASS | log `notification.click` |
| Renderer has no `require`/`process` (AC31) | DEFERRED to T7 manual checklist | |

Findings for the build:
- The first notification arrives silently until notifications are allowed for Nexus. The first-run experience should point the user to System Settings → Notifications.
- The menu bar item can be invisible on notched Macs, so it can't be the only way to reach the window. The Dock icon and the window must be enough on their own.
