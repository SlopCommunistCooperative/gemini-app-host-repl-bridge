# Host REPL Agent — Shizuku APK

Jetpack Compose + Material 3 Android app that runs the Go reverse-tunnel agent from `agent-go/` under Shizuku's shell or root identity. The UI follows Shizuku's card style with dynamic color, edge-to-edge insets, an adaptive two-pane tablet layout, and a separate output page. See [`android/README.md`](../README.md) for install and usage instructions and [`docs/content/docs/android-agent.mdx`](../../docs/content/docs/android-agent.mdx) for the documentation page.

## Layout

- `MainActivity.kt` — `ComponentActivity` with `enableEdgeToEdge()` and `setContent`.
- `Theme.kt` — Material 3 theme with dynamic color and light/dark fallback palettes.
- `AgentViewModel.kt` — binds `AgentService`, exposes `StateFlow` snapshots and Shizuku status to Compose, persists drafts/config.
- `AgentScreen.kt` / `AgentComponents.kt` — compact configuration screen, adaptive two-pane tablet layout (configuration + live output), dedicated output page, top app bar output icon, and start/stop toggle button.
- `AgentService.kt` — foreground service (`specialUse`) with notification Stop action; binds the Shizuku user service, polls status/logs, restores on boot/app reopen.
- `HostReplUserService.kt` — Shizuku user service (runs as uid 2000 / root in a separate process); extracts the Go binary from the APK asset to `/data/local/tmp/host-repl-agent`, supervises it, exposes `start`/`stop`/`status`/`logs` over AIDL.
- `AgentConfigStore.kt` — SharedPreferences persistence for Hub URL, token, node ID, transport, TLS flag, draft edits, and run-requested state.
- `BootReceiver.kt` — restarts the foreground service after boot so the agent reconnects when Shizuku is available.
- `app/src/main/aidl/.../IHostReplAgentService.aidl` — binder interface. `destroy()` uses Shizuku's reserved transaction id `16777114`.
- `app/src/main/AndroidManifest.xml` — declares the Shizuku provider, `specialUse` foreground service, boot receiver.

## Build

Use the repository script (also builds the Go binary for the phone architecture):

```bash
./android/build-shizuku-apk.sh arm64   # or arm, x86_64
```

For iterative Kotlin changes, run Gradle directly (the app compiles without the asset, but the agent cannot start until an asset is injected):

```bash
cd android/shizuku
./gradlew assembleRelease -PappVersionName=dev -PappVersionCode=1
```

Requires JDK 17+, Android SDK platform 37.1, and network access on the first build to fetch Shizuku API 13.1.5 (`dev.rikka.shizuku:api` / `dev.rikka.shizuku:provider`) and Gradle dependencies.
