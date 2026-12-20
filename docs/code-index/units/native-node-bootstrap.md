# Unit: Native-aware Node bootstrap

Files: `templates/node/run.sh`, `templates/node/run-interactive.sh`, `templates/node/run-docker.sh`, `templates/node/run.ps1`, `templates/node/docker-compose.yaml`, `scripts/start-sandbox-node.sh`, `dotnet/Foxwarm.Tests/scripts/qualify-native-onboarding.mjs`
Secondary/integration references: `dotnet/Foxwarm/Nodes/NodeBootstrap.cs`, `dotnet/Foxwarm/Nodes/NodeConnectionHub.cs`, `test/node-bootstrap/runSh.test.mjs`, `test/node-bootstrap/runPs1.test.mjs`, `dotnet/Foxwarm.Tests/Tools/NodeOnboardingHttpTests.cs`

## Selection and delivery

Main-generated WebUI, `/node` and bootstrap-info commands share the existing templates. Bare-metal foreground/background/systemd and interactive launchers select the full static native CLI for Linux x86-64 and the native osx-arm64 channel on Apple Silicon. PowerShell selects the native win-x64 channel on x64 Windows, including a 32-bit PowerShell host. Docker selection runs inside the target Linux build, so it follows the container architecture rather than the operator's machine. Other architectures retain the prebuilt JavaScript/source-build path. The independent Shell HTTP client keeps its existing implementation.

`NodeBootstrap` renders the public URL `https://foxwarm.net/downloads/native-cli-node-latest-v{n}.tar.gz` using `NodeConnectionHub.CurrentProtocolVersion`, the same owner used for Main negotiation. The [distribution lane](./native-cli-distribution.md) owns the complete package and channel retention. Clients download directly; Main does not compile, fetch, proxy or cache a release. Windows and macOS channels are `native-cli-node-win-x64-latest-v{n}.zip` and `native-cli-node-osx-arm64-latest-v{n}.tar.gz`. A 404 on these new channels means no published package and selects the existing JavaScript/source-build path; other HTTP, transport, extraction or missing-executable failures stop setup. The existing Linux download remains fail-closed. Native branches do not require Node.js/npm. PowerShell source fallback passes relative archive and destination paths to native tar. During extraction it sets both PowerShell's literal location and the process working directory to the owned source root, then restores both in `finally`. Native tools and in-process readers therefore resolve the same source layout without exposing Windows drive-qualified paths to GNU tar. Bracket, apostrophe and Unicode roots remain literal; extraction failure stops setup. Publication is gated by platform qualification and deployment approval, independently of template availability.

## Desktop app downloads

`NodeBootstrap.AppDownloads()` renders the Foxwarm Node desktop app's channel files from the same `CurrentProtocolVersion`, so a Main only links an app that speaks its protocol and the WebUI hard-codes no protocol. `POST /api/nodes/onboarding/commands` returns them as `appDownloads`:

- `windows`: `https://foxwarm.net/downloads/foxwarm-node-win-x64-setup-latest-v{n}.exe`
- `macos`: `https://foxwarm.net/downloads/foxwarm-node-osx-arm64-latest-v{n}.zip`

These are the exact names the [native CLI distribution](./native-cli-distribution.md#website-and-publication-boundaries) deploys to the downloads Worker, beside the native CLI channels and with the same channel-retention rule, together with their `.sha256` sidecars and the channel manifest `foxwarm-node-latest-v{n}.json`. Main does not fetch or check them. Until a channel is published they return 404, so the dialog's app method is released only after the first publication.

## Existing caller effects

The [external Node unit](./external-nodes.md#bootstrap-address-ownership) owns configured/browser/explicit addresses, deployment prefixes, file-mode request-derived defaults, hosted tenant template URLs and validation before credential creation. Native selection does not change those rules or pairing versus direct-auth command generation. The CLI receives the same host, ID, pairing/auth token and credential-file arguments. Existing credential files remain readable; credential persistence and reconnect remain CLI-owned.

Bare-metal installation requires `--dir`. Generated commands single-quote it, so `run.sh` itself expands a leading `~` or `~/` to `$HOME` on the Node's machine (stopping if `HOME` is unset); other `~` forms stay literal. Main's Linux and macOS commands use `~/foxwarm-node` unless the caller gives a directory, so the command needs no sudo and a non-root `--install` creates a user systemd service. [2026-12-18, user-approved] Linux used `/opt/foxwarm-node` before; reconnecting a Node that never reported launch facts still suggests that directory (`EarlierLinuxInstallDirectory`), because it was installed there. Its runtime, generated launcher, credentials, logs, PID/mode, environment file and systemd unit remain under that root. The process cwd remains `<dir>/foxwarm-node`, retaining existing Agent path resolution. Foreground is the default, background prefers tmux then nohup, and systemd invokes the same foreground launcher without another daemon layer.

Interactive startup preserves its source/state directory flags, approval pattern/deadline and caller cwd. Its native branch attaches `/dev/tty` before entering `--interactive`, because the generated curl pipeline uses stdin for the shell script. A controlling terminal is required. Native console behavior is owned by the [interactive unit](./dotnet-cli-interactive.md).

Docker retains the existing utility-rich Node base image and non-x64 JavaScript fallback. On x64 it downloads the native package and Main's public `/node/start-sandbox-node.sh` instead of the source archive. That shared startup script preserves direct-token/stored-credential/pairing-file precedence and readiness polling, then executes the installed native client or retained JavaScript entry. Compose adds an Agent bind mount from `${NODE_DATA_DIR:-./data}/agents` to `/app/agents`, preserving the existing in-container Agent path, `/app` startup cwd and `/data` credential mount. Before replacing an existing container, copy its previously unmounted `/app/agents` contents into the host data directory's `agents` subdirectory. No automatic migration or container provisioning service is added.

## Reported launch facts

Official launchers set `FOXWARM_NODE_LAUNCH_*` non-secret environment fields consumed by both native and JavaScript `NodeClient` registration. Bare-metal generated launchers retain installation root, foreground/background/systemd method and service scope. Interactive launchers report caller cwd and absolute data/source paths. Windows reports script cwd, absolute paths and interactive mode. The desktop app reports method `app`, its platform and release `version` through the Node core's launch-facts option. The Docker wrapper writes host project/data/Compose/environment paths into its existing environment file; Compose passes them to the client instead of reporting in-container paths as host installation paths. Its actual up/log operations use the selected Compose/environment files. Manual Compose and older launchers may omit host paths and use editable administrator defaults.

The reported fields only drive [administrator restart suggestions](./external-nodes.md#administrator-node-maintenance); clients retain their existing credential-file and runtime ownership. Ordinary restart commands contain no token, while explicit recovery returns a new-token setup command once.

## Design decisions

### D-node-bootstrap-bundle

Bootstrap distributes one minimal dynamic source archive with prebuilt CLI bundles when available, plus an explicit build fallback and separately installed optional PTY runtime.

Generic Node/provider ownership is canonical in [D-dispatch-generic-node-providers](../threads/tool-dispatch-node-execution.md#d-dispatch-generic-node-providers).

Android on-device delivery and replacement of the ADB host client are canonical in [D-node-android-on-device](./android-node-app.md#d-node-android-on-device).

## Tests and limits

`qualify-native-onboarding.mjs --archive <qualified-complete-release>` starts an owned normal Main and local model peer. It requires the real built WebUI assets in Main's output because Docker startup waits on the public login page. Credential checks wait for client persistence separately from Main's online publication. Only its curl fixture redirects the exact canonical asset URL to a local archive server; production has no test download override. It executes generated precreated-token and shared-pairing commands, asserts native process identity without CLR/Node mappings, private credential persistence, deployment prefixes, native ordinary exec, background startup, saved-credential restart and cold Main reconnect. The generated interactive curl pipeline runs in a real PTY, manually approves selection, auto-approves an exec call, reads its bound Session history and restores terminal state on quit.

The same fixture parses generated Compose with the real offline Compose CLI and runs the exact public Docker startup script with the supplied executable and owned state. It does not claim a container build/run. Systemd effects are mocked while checking generated service/launcher and enable/restart calls. The shell suite verifies pairing and direct credentials across foreground, systemd, interactive, and Docker startup, real fallback source execution and Apple Silicon package selection, missing-package fallback and HTTP failure. The Windows regression launches from a different directory and verifies the script installation root still owns working directory and Agent storage. The hosted `bootstrap-windows.test.mjs` uses the actual archived executable through PowerShell with no Node on PATH, plus unpublished/unsupported source fallback and server-error controls. Native package availability, container execution and public-domain cutover require separate rollout evidence.
