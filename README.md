# Nexus

Nexus is a small macOS app that shows every Copilot CLI and Cortex Code session running in your Terminal tabs, and which ones are waiting for you. A hook in each agent writes one status file per session to `~/.nexus/sessions`; the app watches that folder, shows a Dock badge and a menu bar count for sessions that need you, sends a notification when one starts waiting, and focuses the right Terminal tab when you click a card or the notification.

Sessions without a hook (started before the hooks were installed) are found from running processes every 30 seconds. They show as **Running** with their topic and folder, and clicking them still opens their tab, but Nexus can't tell when they're waiting for you until they're restarted. A Cortex session matched by folder and start time is marked **best guess**.

## Install on a new Mac

On a machine restored with the harness, `~/.ai/harness/bootstrap.sh` does this for you (see `~/.ai/harness/SETUP.md`). By hand:

```sh
gh repo clone Yntrinzix/Nexus.ai ~/Projects/nexus && cd ~/Projects/nexus
python3 install.py            # adds the hooks; --dry-run shows the changes first
cd app && npm ci && npm run app
```

- `install.py` writes `~/.copilot/hooks/nexus.json` for Copilot and appends Nexus entries to `~/.snowflake/cortex/hooks.json` for Cortex (a timestamped backup is written first). Re-running is safe. New agent sessions pick up the hooks; ones that were already open still show up (from their processes) but only report waiting once restarted. **Copy resume** on a card copies the command that reopens it.
- `npm run app` builds `app/dist/mac-arm64/Nexus.app` and opens it.
- Allow notifications: System Settings > Notifications > Nexus. macOS doesn't prompt for this, and notifications sent before you allow it are dropped silently (the Dock badge needs it too). Nexus shows this hint on first launch.
- The first time you click a card, macOS asks whether Nexus may control Terminal. Click OK. That permission is what lets Nexus switch tabs.

## Configuration

Environment variables, read once when the app starts:

| Variable | Default | Meaning |
|---|---|---|
| `NEXUS_HOME` | `~/.nexus` | Where session files live (`$NEXUS_HOME/sessions`). Set the same value for the hook and the app. |
| `NEXUS_TERMINAL` | `terminal-app` | Terminal adapter. Only `terminal-app` exists; anything else logs a warning and falls back. |
| `NEXUS_STALE_MIN` | `30` | Minutes without an update before a session moves to the stale group. |
| `NEXUS_REAP` | on | Deletes the files of sessions whose process has exited and whose tab is closed. Set `NEXUS_REAP=0` (or `false`/`off`/`no`) to keep them (they still show as "process gone"). |
| `NEXUS_TAB_TITLE` (hook) | on | The hook sets the Terminal tab title to the session's state and title. `NEXUS_TAB_TITLE=0` turns it off. |

## Uninstall

```sh
python3 install.py --uninstall   # removes only the Nexus hooks
rm -rf ~/.nexus                  # optional: session files
```

Then delete `Nexus.app`.

## Troubleshooting

- **Clicking a card does nothing, or a banner says Terminal access was denied.** Open System Settings > Privacy & Security > Automation and enable Terminal for Nexus. Rebuilding the app can reset this grant; to get the prompt again run `tccutil reset AppleEvents nz.archangel.nexus` and click a card.
- **No notifications or Dock badge after a rebuild.** Each ad-hoc signed rebuild can reset the notification permission too. `~/Library/Logs/Nexus/main.log` shows `notification.failed … not allowed`. Re-enable it in System Settings > Notifications > Nexus.
- **No menu bar count.** On MacBooks with a notch the icon can be hidden behind it. Use the Dock icon, or the Nexus menu (Show Nexus, Cmd+0).
- **Kiro (`kiro-cli-term`) and other wrappers that open their own pty** are handled: the hook records the outer tab's tty, which is the one Terminal knows.
- **Logs:** `~/Library/Logs/Nexus/main.log`.

## Privacy

Session files contain your prompt titles and repo names. They stay on this Mac, in folders and files readable only by you (0700/0600). Notifications show "<repo> needs you" / "Open Nexus" by default, so prompt text doesn't end up in Notification Centre. "Show Details in Notifications" (Nexus menu) adds what the agent is waiting for.

## Known limits

- macOS only, Terminal.app only.
- Starting at login is not built in yet (add `Nexus.app` under System Settings > General > Login Items).
- Per-tab labels managed by the app are planned for v1.1.

## Development

In `app/`: `npm run check` runs lint, typecheck and tests with coverage. `npm run dev` runs an unpackaged build with DevTools available under View.
