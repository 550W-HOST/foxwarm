# Unit: Node app shared layer

Files: `dotnet/Foxwarm.NodeApp.Shared/Foxwarm.NodeApp.Shared.csproj`, `dotnet/Foxwarm.NodeApp.Shared/AssemblyInfo.cs`, `dotnet/Foxwarm.NodeApp.Shared/NodePairingLink.cs`, `dotnet/Foxwarm.NodeApp.Shared/NodeAppStrings.cs`, `dotnet/Foxwarm.NodeApp.Shared/NodeAppText.cs`, `dotnet/Foxwarm.NodeApp.Shared/NodeAppPaths.cs`, `dotnet/Foxwarm.NodeApp.Shared/NodeAppSettings.cs`, `dotnet/Foxwarm.NodeApp.Shared/NodeAppState.cs`, `dotnet/Foxwarm.NodeApp.Shared/NodeAppMenu.cs`, `dotnet/Foxwarm.NodeApp.Shared/NodeAppDialogs.cs`, `dotnet/Foxwarm.NodeApp.Shared/NodeAppPlatform.cs`, `dotnet/Foxwarm.NodeApp.Shared/NodeAppLog.cs`, `dotnet/Foxwarm.NodeApp.Shared/NodeAppController.cs`, `dotnet/Foxwarm.NodeApp.Shared/NodeAppFoxGlyph.cs`, `dotnet/Foxwarm.NodeApp.Shared/NodeAppIconParts.cs`
Tests: `dotnet/Foxwarm.Tests/NodeApp/NodePairingLinkTests.cs`, `dotnet/Foxwarm.Tests/NodeApp/NodeAppControllerTests.cs`, `dotnet/Foxwarm.Tests/NodeApp/NodeAppFoxGlyphTests.cs`, `dotnet/Foxwarm.Tests/NodeApp/NodeAppIconTests.cs`

## Purpose and boundaries

Foxwarm Node is a tray (Windows) and menu-bar (macOS) app that embeds the [Node core](./dotnet-node-core.md) and connects one computer to one Foxwarm server as a `cli-node` with launch method `app`. `Foxwarm.NodeApp.Shared` is its UI-neutral layer: everything both hosts must do identically. The hosts render it natively and own the process: helper dispatch, the instance lock, the URL handoff, the tray or status item, native dialogs, the credential store implementation, login start and crash restart.

- Namespace `Foxwarm.NodeApp`; internals are visible to the [Windows host](./node-app-windows.md), the [macOS host](./node-app-macos.md) (both assemblies are named `FoxwarmNode`) and `Foxwarm.Tests`.
- AOT- and single-file-analyzed like the core; it references the core and NodePrimitives and nothing UI-specific, so its tests run on Linux.
- Release builds pass `FoxwarmBuild` (the commit time in seconds), recorded as assembly metadata; `NodeAppVersion.Current` reads it with the package version. Development builds carry build 0 and skip the daily update check.

## Pairing link

`foxwarm-node://pair?p=<base64url(UTF-8 JSON of androidPairing)>` is both the deep link the WebUI opens and the code the tray's Paste pairing code reads. `NodePairingLink.Parse` is exact:

- Whitespace around the text is ignored; the scheme is case-insensitive; a `/` before the query and base64 padding (raw or `%3D`) are tolerated. Nothing else may follow the payload, and the link is at most 8,192 characters.
- The payload is a JSON object, strict UTF-8, without duplicate properties. `type` must be `foxwarm-node`. `version` must be the number 1; a larger integer is `UpdateRequired` ("Update Foxwarm Node to use this pairing code"), anything else invalid.
- `baseUrl` follows Main's onboarding address rule: absolute `http`/`https`, a host, no user info, query, fragment, backslash or control characters, at most 2,048 characters; it is normalized as Main normalizes it (no trailing slash). `nodeId` matches `^[A-Za-z0-9_-]+$` and is not `master`. `authToken` is 1 to 256 printable ASCII characters without spaces. Unknown properties are ignored.
- Every other input is `Invalid`; the message never echoes it and the log records only the result class.

`NodePairing.DisplayHost` is the server named in the confirmation and menus: the IDN host in its ASCII (punycode) form, with the port when it isn't the default. `Unencrypted` is plain `http` to a host that isn't loopback.

## Controller

`NodeAppController` owns the one connection. The host supplies `NodeAppOptions`: paths, an `INodeCredentialStore` (DPAPI on Windows, the owner-only file on macOS), `INodeAppLoginStart`, the platform, the strings, the log, and optional base environment, change and notice callbacks and `NodeAppUpdateFeed`. Callbacks run on any thread; hosts marshal them.

- **Start** loads `settings.json` and the credential. A credential without `baseUrl` means not paired. A paired start creates a `NodeClient` with the credential store, `LaunchFacts` `{method:"app", stateDir, version}` (`version` is `<package version>+<build>`), `NodePaths(startup, agents, state)`, the base environment and the app's reconnect policy; when the stored connection is paused it calls `Pause()` before `Run`, so the loopback trigger answers 503 and no connection is attempted.
- **Pairing**: `BeginPairing(text, pasted)` returns null while another pairing dialog is open or the app is quitting (the link is dropped); otherwise a `NodePairingRequest` whose dialog is the confirmation (with `Pairing` set) or a message: invalid, update required, empty clipboard, or "already connected" when the server, Node ID and stored token all match. `CompletePairing(request, answer)` ends the open dialog; on Connect it pauses and stops the current client (the replaced connection closes with `Paused on this computer`), clears the trigger token of a replaced connection, saves the credential `{baseUrl, nodeId, authToken, pairedAt}` and the connection settings (not paused) and starts a new client. Hosts clear the clipboard after an accepted paste if it still holds exactly that text.
- **Pause/Resume** persist `connection.paused` before calling the core's `Pause()`/`Resume()`; a restart or login start while paused stays paused.
- **Forget** runs the core's pause drain and close, stops the client, deletes the credential, the trigger token and metadata and the connection settings, and returns to Not paired. Agent files and the Node on the server stay.
- **Quit** is the CLI's normal shutdown (cancel `Run`; exec observers and persistence drain, detached commands keep running). Links are dropped from then on.
- **Reconnect policy**: ordinary failures use `NodeReconnect.Backoff()` (1 s doubling to 60 s, full jitter). A rejected, removed, renamed or reissued credential retries every 10 minutes; a replaced connection waits for Reconnect here (`Timeout.InfiniteTimeSpan` plus `Kick()`). `NetworkChanged()` (also used for wake) kicks only while Connecting or Removed, never while in use elsewhere.
- **Start at login**: after the first successful registration the controller calls `ApplyDefault()` once and records `loginStartDefaulted`. Windows does nothing there (the installer task applied the user's choice); macOS turns its LaunchAgent on.
- **Updates**: notify-only. `NodeAppUpdateFeed` GETs `https://foxwarm.net/downloads/foxwarm-node-latest-v<ProtocolMax>.json` with the user agent `FoxwarmNode/<version> (<rid>)` and nothing identifying; a manifest `build` above the app's build is an available update, whose platform `file` (a bare name) becomes the download URL. The daily check runs only in release builds and records `updateCheckedAt`; failures are silent. Check for updates returns the dialog to show.
- **Local stop**: `Stop(exec)` and `StopAll()` use the core's `StopLocally`.
- **Desktop tools**: with `NodeAppOptions.Desktop` (a platform driver) the controller creates one `DesktopTools`, passes it to every client as `HostTools`, applies the persisted `desktopControl` setting at Start and offers Allow desktop control (`SetDesktopControl`). While a desktop call runs, `Tooltip` reads "An Agent is using the desktop". Contract: [Desktop control tools](./node-app-desktop.md).
- **Uninstall** (macOS): `Uninstall(removeConnection)` is Quit's drain and then, when the user chose to remove the connection, deletes the credential and the whole state directory. The [macOS host](./node-app-macos.md) owns the rest of the sequence.

Events of a replaced or stopped client are ignored by generation, so Forget and replacement never flash Paused.

## State and menu

`NodeAppState` maps core events to the states of design 3.1. Transitions come only from core events and user actions:

| State | Entered by | Icon | First line |
|---|---|---|---|
| Not paired | no credential, Forget | dimmed | Not connected |
| Connecting | pairing, Resume, a loss after registration, Reconnect here | dimmed | Connecting to *host*…; after 3 failed attempts since the last registration, Can't reach *host* — retrying (*failure class*) |
| Connected | `Registered` | normal | Connected to *host* as *node* |
| Paused | `Paused` | paused | Paused — Agents can't use this computer |
| Removed | `CredentialsRejected`, `CredentialsRemoved`, `CredentialsReplaced`, `Renamed` | attention | the specific reason when Main named one, else Removed from Foxwarm, or its connection was replaced |
| In use elsewhere | `ConnectionReplaced` | attention | In use on another computer |
| Incompatible | `Incompatible` | attention | Update needed for *host* |

**Icon.** Foxwarm Node uses Foxwarm Desktop's icon, so every look carries the **Node badge**, a small monitor in the lower right, and the tray or menu-bar icon can't be taken for Desktop's. The badge doesn't change shape between states; the states use the other corners, and the badge never doubles as a state: the pause or attention badge sits in one upper corner (the two exclude each other), the activity dot in the other. `NodeAppIconParts.For(look, active)` is the composition both hosts draw from: the Node badge first in every look, then the pause or attention badge, then the activity dot; the base (tile or fox, faded or disabled) stays the host's. Windows draws the colored tile with a ringed monitor ([TrayIconArt](./node-app-windows.md#windows-integration)); macOS draws a one-color template of the fox mark, `NodeAppFoxGlyph` (the WebUI favicon's path data, parsed once into a unit square, checked against `favicon.svg`'s single path and viewBox by its test), with an outlined monitor ([status item](./node-app-macos.md#menu-bar-item-and-dialogs)).

Attention states and Paused don't fall back to Connecting on later `Connecting` or `ConnectionError` events (the background retry of Removed is silent); only registration or a user action leaves them. Entering an attention state raises one notice for the host's notification. The failure classes come from the core's `ConnectionError.Failure`.

`NodeAppMenu.Build` produces the menu as data (lines, actions, separators, a submenu per running command) from the state, the core's activity snapshot, Start at login and the update version: the state line; the state's own actions (Not paired: Paste pairing code, How to connect… (the install guide's section for the platform in the menu language, `NodeAppLinks.Guide`: `https://foxwarm.net[/zh]/docs/installing/#node-app-windows` or `#node-app-macos`); Connecting: Retry now; Removed: Paste pairing code, Open Foxwarm; In use elsewhere: Reconnect here; Incompatible: Download update); while paired, Running (n) or No commands running with one row per tracked exec (`<first line, 60 characters> — <Agent or external> · <elapsed>` with Stop), the terminal count and Stop all commands…, then Pause or Resume, Allow desktop control (checked while on; only on hosts with a desktop driver), Open Agent folder and Paste pairing code; finally Start at login, Open logs folder, Check for updates (current: version) or Update available (version), Forget this connection… (paired) and Quit Foxwarm Node. With `MoreSubmenu` (the controller sets it on macOS), Open logs folder moves into a More submenu with About and Uninstall Foxwarm Node…, placed before Quit. Hosts rebuild it each time the menu opens, so nothing is polled. `NodeAppController.Active` (any exec or call) drives the icon's activity dot.

`NodeAppDialogs` builds every confirmation and message as data (heading, body paragraphs, buttons, icon, default button). The pairing confirmation names the server and Node, states the access granted, adds the unencrypted line and names the connection it replaces; it defaults to Cancel, as do Stop, Stop all and Forget. Forget offers Open Foxwarm (the server's Nodes view through the WebUI popup route `?foxwarmPopup=nodes&foxwarmPopupVersion=1`). Quit asks only while commands run.

## Strings

`NodeAppText` holds the key constants and the English and Simplified Chinese tables; Chinese follows the WebUI glossary (`packages/webui/src/i18n/glossary.md`) and its spacing and punctuation rules. `NodeAppStrings.Format` substitutes `{name}` placeholders in one pass, so hosts, Node IDs and commands are inserted literally and never translated. The language follows the OS UI language: `zh-Hans`, `zh-Hans-*`, `zh-CN` and `zh-SG` select Chinese, everything else English, with no in-app switch; `FOXWARM_NODE_APP_LANGUAGE` (`en` or `zh-CN`) overrides it for qualification.

## Locations and log

`NodeAppPaths.ForCurrentUser()`: Windows state `%LOCALAPPDATA%\Foxwarm\Node` with `logs` below it; macOS state `~/Library/Application Support/Foxwarm/Node` and logs `~/Library/Logs/Foxwarm Node`; Agent files `~/Foxwarm/agents/<agent>` on both; the external-owner cwd is the user's home. `FOXWARM_NODE_APP_DIR` relocates all of them below one directory (`state`, `agents`, `logs`, `home`) for tests and qualification.

`settings.json` in the state directory holds `{connection:{baseUrl, nodeId, paused}, loginStartDefaulted, updateCheckedAt, desktopControl}` (`desktopControl` absent or true means on), written by atomic replace. One `connection` object keeps a later `connections[]` a read-old/write-new change. Unreadable settings read as defaults; the credential alone decides whether the app is paired, and settings for another connection are replaced.

`NodeAppLog` writes one UTF-8 file per day (`yyyy-MM-dd.log`) through NodePrimitives' append file, keeps seven days and stops at 5 MiB per file with one `log_limit_reached` line. It receives the core's status lines (bounded to 300 characters) and the controller's transitions and actions; neither contains tokens, links, credential-bearing URLs, file contents or command output.

## Validation

The managed tests exercise the WebUI pairing format and validation, and drive pairing, persisted Pause, Resume and Forget over an owned WebSocket peer. Native package workflows qualify the platform menu, installer and OS integration.
