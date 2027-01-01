# Updating CabriCode

On web or desktop hover over **Update** in the sidebar to preview affected apps, servers and providers. Check active threads before confirming. Choose **Later** to postpone desktop restart.

Use **Settings → Environments** for a single server or **Settings → Providers → Update** for one agent. Running chats keep their CLI until the session ends. On mobile use **Update all** in either section. The mobile app itself isn't in an app store: [install the new one](./install.md#mobile-app) over it, or build it again. The macOS app [can't update itself](./install.md#open-an-unsigned-app) while it is unsigned.

## Switch between Stable and Nightly

In the desktop app, change **Settings → About → Update track** to switch connected machines together.

- Moving a background service to an older Stable release requires running `cabricode update --channel stable --allow-downgrade` on that host.
- A switch is blocked if the machine's database has schema changes the target track doesn't support yet. macOS desktop apps must switch on that Mac.

## Continue threads after restarts

**Settings → Maintenance → Continue threads after restarts** is enabled by default. After an update, crash, or reboot (once CabriCode starts again), supported active threads automatically resume—and threads waiting on subagents or monitors are woken and notified that background work stopped.

- Threads waiting for your approval/answer/secret—or archived, snoozed, or settled—are not auto-resumed.
- After 3 consecutive crash recoveries of an unfinished turn, the thread waits for your next message.

## Update a connected server manually

| Situation                                       | Action                                                                                                              |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Background service / desktop server             | Click **Update server** in **Settings → Environments** (desktop hosts relaunch automatically).                      |
| Installed `cabricode` command                   | Run `cabricode update <version>` on the host (then `cabricode service restart` if you declined the restart prompt). |
| [Run from source](./install.md#run-from-source) | Stop the server, then `git pull && vp i && vp run build:desktop`, and start it again.                               |

For agents that you installed with npm, Homebrew, or pnpm, each server looks for updates with its own registry and proxy settings. CabriCode itself comes only from [its GitHub releases](https://github.com/ElCabrii/CabriCode/releases).

## Troubleshooting

For a version mismatch, update the side named in the notice. Reload the web app. Check that only one server owns the CabriCode home. If desktop reports incompatible migrations, use the last build that wrote the database or a compatible update.

### Update refused: old service launcher

If the error gives a `cabricode service restart` command, run it on the host including any `--base-dir`, wait for reconnect and retry the app update. Otherwise, for an unverified launcher or database timeout directing you to update manually, follow these steps.

**Manual updates make no automatic database backup.** Work from a terminal outside CabriCode. Stopping the service closes integrated terminals.

1. Identify the home with `cabricode service status`. Check `T3CODE_HOME` in the systemd unit or macOS LaunchAgent, or `--base-dir` in Windows Task Scheduler. Substitute that path throughout.
2. Disconnect all desktop SSH environments for this home until recovery finishes. Stop the service without uninstalling it. Wait for both launcher and server to exit.
   - If you ran `__service-launcher` in the foreground, press `Ctrl-C` in its terminal.
   - Linux: `systemctl --user stop cabricode.service` then check `systemctl --user status cabricode.service` for inactive.
   - macOS: `launchctl bootout gui/$(id -u)/com.cabricode.desktop.service` then wait until `launchctl print gui/$(id -u)/com.cabricode.desktop.service` reports no service.
   - Windows: disable then end `cabricode-<domain>-<user>` in Task Scheduler. Verify no `t3.exe` for this home remains.
3. Copy the database and any `-wal` and `-shm` files to a **new directory**. Verify all copies before proceeding. If you copied data from a T3 Code version before 0.1.0, also copy `state.sqlite`. For the default home on Linux or macOS:

   ```sh
   mkdir -m 700 ~/cabricode-backup && cp ~/.cabricode/userdata/statev2.sqlite* ~/cabricode-backup/
   ```

   On Windows use PowerShell:

   ```powershell
   New-Item -ItemType Directory "$HOME\cabricode-backup" -ErrorAction Stop | Out-Null
   Copy-Item "$HOME\.cabricode\userdata\statev2.sqlite*" "$HOME\cabricode-backup\" -ErrorAction Stop
   ```

4. Run the host's update command, typically `cabricode update --yes --base-dir ~/.cabricode`. Use `"$HOME\.cabricode"` in PowerShell. Keep the correct home and add `--channel nightly` for Nightly. Follow database progress in `userdata/logs/boot-service.log`.
5. Check `cabricode service status --base-dir <home>`. If stopped, disabled or missing, run `cabricode service install --base-dir <home>` with the updated CLI. Reconnect SSH once running.

## Recover V1 threads

First launch copies `state.sqlite` to `statev2.sqlite`. Later changes don't sync. Messages carry over, live sessions and checkpoints don't. Repeat key constraints on the next turn.

CabriCode does not have a whole-thread export command. Before a major server update, stop the server and back up your `userdata` directory (`~/.cabricode/userdata` by default, or `<base-dir>/userdata`).

If a migrated transcript is missing, inspect your backup read-only without pointing a server at it:

```sh
sqlite3 -readonly /path/to/recovery-copy/state.sqlite
```

```sql
-- List legacy threads
.headers on
.mode tabs
SELECT thread_id, title, updated_at
FROM projection_threads
ORDER BY updated_at DESC;

-- Print one transcript
SELECT role, text, created_at
FROM projection_thread_messages
WHERE thread_id = '<thread-id>'
  AND role IN ('user', 'assistant')
ORDER BY created_at, message_id;
```
