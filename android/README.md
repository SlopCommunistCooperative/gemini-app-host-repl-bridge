# Host REPL Bridge — Android Agent

Two ways to run the zero-dependency Go reverse-tunnel agent (`agent-go/`) on Android without Termux or Node.js:

| | Rooted (Magisk / KernelSU / APatch) | Shizuku (root not required) |
|---|---|---|
| Artifact | `dist/host-repl-agent-magisk-<arch>.zip` | `dist/host-repl-agent-shizuku-<arch>.apk` |
| Runs as | root (uid 0) | Shizuku shell (uid 2000), or root if Shizuku runs as root |
| Starts after reboot | automatic (module service) | foreground service; waits for Shizuku to be started |
| Config | `/data/adb/host-repl-agent/config.env` | in-app form (stored in app-private SharedPreferences) |

Both packages bundle the same `agent-go/` binary and expose the same tools:

- `shell_exec` (persistent `session_id` cwd/env, process-group timeout kill, output truncation)
- `shell_session_reset`
- `shell_bg_start` / `shell_bg_status` / `shell_bg_input` / `shell_bg_kill` (including PTY jobs when supported)
- `read_image` (native image blocks up to 20 MiB)
- `host_status` (Android model, brand, version, SDK via `getprop`)

`js_eval` / `js_reset` are intentionally omitted on Go nodes and return a clear error.

## Hub Configuration

Add an `agent` node entry to your Hub's `nodes.json` and reload/restart the Hub:

```json
{
  "id": "phone",
  "type": "agent",
  "token": "<generate-a-strong-random-token>",
  "description": "Android phone via native Go reverse-tunnel agent",
  "tags": ["android", "arm64", "mobile"]
}
```

The Go agent uses this static node token (`HOST_REPL_NODE_TOKEN`); it does not implement dynamic enrollment.

## Rooted: Magisk / KernelSU / APatch

### Build the module zip

Requires Go 1.22+ and `zip`:

```bash
./android/build-magisk-zip.sh arm64   # or: arm, x86_64
```

Output: `dist/host-repl-agent-magisk-arm64.zip`

### Install on the phone

1. Flash `dist/host-repl-agent-magisk-arm64.zip` in Magisk / KernelSU / APatch Manager.
2. Edit `/data/adb/host-repl-agent/config.env` (created automatically on first install):
   ```env
   HOST_REPL_HUB_URL=https://your-hub.example.com
   HOST_REPL_NODE_TOKEN=<same-token-as-hub>
   HOST_REPL_NODE_ID=phone
   ```
3. Reboot, or tap the module's **Action** button in Magisk / KernelSU / APatch Manager to start immediately.
4. Tap **Action** again to stop the running agent (useful after editing `config.env`). Disable the module in the manager to stop auto-start. Logs are written to `/data/adb/host-repl-agent/agent.log`.

## Shizuku (no root required)

The Shizuku flavor is a Jetpack Compose Material 3 Android app (`android/shizuku/`, min SDK 26) that asks Shizuku to run a user service as the shell user (uid 2000, or uid 0 when Shizuku runs as root). Its UI follows the Shizuku app style with dynamic color, edge-to-edge layout, an adaptive two-pane layout on tablets, and a dedicated output page. That user service extracts the bundled Go binary to `/data/local/tmp/host-repl-agent`, runs it, restarts it if it exits, and exposes its status and logs to the app. The app keeps a foreground service with an ongoing notification alive so the agent stays connected to the Hub.

### Prerequisites on the phone

1. Install the [Shizuku](https://shizuku.rikka.app/) app.
2. Start Shizuku:
   - Android 11+: enable Developer options → Wireless debugging and start Shizuku from its own app (no computer needed).
   - Android 8–10: start Shizuku with `adb` from a computer.
   - Rooted devices can also start Shizuku as root (or use Sui / a Magisk module) so it is available at boot.
3. The Shizuku binder must be running before the agent can start. On unrooted devices Shizuku has to be started again after every reboot; the app's boot receiver starts its foreground service and connects as soon as Shizuku comes back.

### Build the APK

Requires Go 1.22+, JDK 17+, and an Android SDK with platform 37.1 and build tools (36+). Set `JAVA_HOME` and `ANDROID_HOME` if they are not already on your environment (`$HOME/Android/Sdk` is auto-detected for `ANDROID_HOME`).

```bash
./android/build-shizuku-apk.sh arm64   # or: arm, x86_64
```

The script builds the Go agent statically for Android, injects it into the APK as `assets/host-repl-agent`, runs Gradle (`assembleRelease`), and writes:

```text
dist/host-repl-agent-shizuku-arm64.apk
```

When `SIGNING_KEYSTORE_PATH`, `SIGNING_KEYSTORE_PASSWORD`, `SIGNING_KEY_ALIAS`, and `SIGNING_KEY_PASSWORD` are set (as in GitHub Actions releases), the release APK is signed with that fixed release keystore; local builds without those variables fall back to the Android debug keystore.

### Install on the phone

1. Install the APK, for example:
   ```bash
   adb install -r dist/host-repl-agent-shizuku-arm64.apk
   ```
   or copy the APK to the phone and open it (allow installing from unknown sources).
2. Open **Host REPL Agent**.
3. Enter the Hub URL, the node token from `nodes.json`, and optionally the node ID.
4. Tap the start/stop toggle button under the connection fields to start. When Shizuku is running, the app asks for Shizuku permission and (on Android 13+) notification permission; approve both.
5. The status card shows `Started` once the agent is running, with the Shizuku version and uid shown below it. The agent logs stream into the in-app log view (and `/data/local/tmp/host-repl-agent.log` on the device).

### How it runs

- **Identity:** the Go agent runs as Shizuku's uid: `2000` (ADB shell) or `0` (root Shizuku/Sui). With ADB shell identity it can run normal shell commands, `pm`, `am`, `settings`, `screencap`, `input`, and read/write `/sdcard` and `/data/local/tmp`, but it cannot read other apps' private data or write `/data/adb`.
- **Process:** `AgentService` (foreground service, `specialUse` type) binds to the Shizuku user service `HostReplUserService`. The user service deploys `/data/local/tmp/host-repl-agent` from the APK asset when the asset changes, runs it with the Hub URL and token passed through environment variables, and auto-restarts it after 2 seconds if it exits.
- **Persistence:** if the app process is killed, the user service (daemon mode) and its agent child keep running. After a reboot the app's `BOOT_COMPLETED` receiver re-starts the foreground service, which waits for Shizuku and reconnects automatically. Toggling it off stops the agent, forgets the run request (so boot will not restart it), and releases the Shizuku user service.
- **Logs:** in-app log view (last 200 lines polled every 2 seconds) and `/data/local/tmp/host-repl-agent.log`.

### Limits

- Not root unless Shizuku itself runs as root; `shell_exec` has ADB shell permissions.
- No dynamic Hub enrollment on the Go agent; use the static node token.
- `js_eval` / `js_reset` are not available on Go nodes.
- PTY background jobs depend on `/dev/ptmx` access from the shell SELinux domain; if a device blocks it, use non-PTY jobs.
