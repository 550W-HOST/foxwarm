# Unit: Foxwarm Node for macOS

Files: `dotnet/Foxwarm.NodeApp.Mac/Foxwarm.NodeApp.Mac.csproj`, `dotnet/Foxwarm.NodeApp.Mac/Info.plist`, `dotnet/Foxwarm.NodeApp.Mac/Localization/en.lproj/InfoPlist.strings`, `dotnet/Foxwarm.NodeApp.Mac/Localization/zh-Hans.lproj/InfoPlist.strings`, `dotnet/Foxwarm.NodeApp.Mac/Program.cs`, `dotnet/Foxwarm.NodeApp.Mac/MacNodeApplication.cs`, `dotnet/Foxwarm.NodeApp.Mac/MacNodeApplication.Ui.cs`, `dotnet/Foxwarm.NodeApp.Shared/NodeAppLoginShell.cs`, `dotnet/Foxwarm.NodeApp.Shared/NodeAppLaunchAgent.cs`, `dotnet/Foxwarm.NodeApp.Shared/NodeAppMacDialogs.cs`, `scripts/release/node-app/package-macos.mjs`, `scripts/release/node-app/driver-macos.mjs`
Tests: `dotnet/Foxwarm.Tests/NodeApp/NodeAppMacOSTests.cs`, `dotnet/Foxwarm.Tests/NodeApp/NodeAppControllerTests.cs` (Uninstall)

## Purpose and boundaries

`Foxwarm Node.app` is the macOS host of the Foxwarm Node app: a NativeAOT menu-bar app for Apple silicon (`osx-arm64`, macOS 15 or later) that renders the [shared layer](./node-app-shared.md) with AppKit through `Microsoft.macOS`, the stack and build of [Foxwarm Desktop for macOS](./desktop-macos.md), and embeds the [Node core](./dotnet-node-core.md). Intel Macs use the command-line Node; an `osx-x64` build of the same sources exists only for OS-integration checks on test machines.

Everything both platforms do the same is in the shared controller. The macOS-specific pieces that need no AppKit (the login-shell environment, the LaunchAgent, the macOS dialogs) are in the shared layer too, so their tests run on every platform; this unit owns them. The project targets `net10.0-macos` and needs the `macos` workload, so it builds only on macOS and isn't part of `Foxwarm.sln`.

- Bundle `Foxwarm Node.app` (the Apple SDK names it after `ApplicationTitle`), executable and assembly `FoxwarmNode`, bundle ID `net.foxwarm.node`, `LSUIElement` (no Dock icon or app menu), `CFBundleURLTypes` for `foxwarm-node`, English and `zh-Hans` localizations of the display name (the same "Foxwarm Node"; they also let system-provided UI follow Chinese). `CFBundleShortVersionString` is the package version and `CFBundleVersion` the build number (`FoxwarmBuild`, the commit time; 1 in development builds). The icon is Foxwarm Desktop's.
- The core's native PTY library, its Darwin helper and the browser host bundle sit in `Contents/MonoBundle`, which the entry point makes `AppContext.BaseDirectory`, as in Desktop. `UseNativeHttpHandler` is off, so the connection uses the CLI's managed handler.

## Process

`Main` restores the launcher's original working directory, sets `APP_CONTEXT_BASE_DIRECTORY` and dispatches the core's same-executable helpers (`--code-helper`, `--local-trigger-helper`, `--exec-paths`/`--exec-launch`) before the lock or any AppKit work, so detached exec launchers, the trigger script and the `code` wrapper re-enter the bundle executable.

- **Single instance per user** (per `FOXWARM_NODE_APP_DIR`): an exclusive `flock` on `instance.lock` in the state directory (NativeAOT's named mutex is process-local on Unix). A copy that loses it exits 0, so KeepAlive doesn't restart it; an ordinary start (not `--background`) first asks LaunchServices to open the running bundle, which sends it a reopen event. LaunchServices delivers links and reopen events of ordinary launches to the running instance by itself.
- The lock holder runs an accessory `NSApplication`. `MacNodeApplication` (the delegate) creates the controller with the owner-only credential file (`NodeCredentialFile`, `credential.json` in the state directory, mode 0600; design Q5), the LaunchAgent as `INodeAppLoginStart`, the update feed and the base environment. Controller callbacks are marshalled with `BeginInvokeOnMainThread`; `await`s resume on the AppKit synchronization context.
- **Links**: the GetURL Apple Event (`kAEGetURL`), registered in `applicationWillFinishLaunching` so the link that launched the app arrives too, never argv. Links wait until the controller has loaded the stored connection, then run the shared `BeginPairing`/`CompletePairing`. Paste pairing code reads the general pasteboard's string and clears the pasteboard after an accepted pairing if it still holds exactly that text.
- **Notice**: without `--background` (an ordinary start) and on reopen, a short popover under the status item says the app is running in the menu bar; attention states (removed, in use elsewhere, incompatible) use the same popover. It needs no notification permission, which an ad-hoc-signed app couldn't keep across updates.
- **Translocated start**: when the executable path contains `/AppTranslocation/` (a quarantined app started from Downloads), an ordinary start shows the move-to-Applications message, and Start at login refuses with the same message.
- **Quit** (menu, logout): `applicationShouldTerminate` answers later, runs the controller's drain and replies; the exit code is 0, which KeepAlive doesn't restart. Quit asks only while commands run (shared dialog).
- **Wake and network**: `NSWorkspaceDidWakeNotification` and `NetworkChange.NetworkAddressChanged` call the controller's `NetworkChanged()`.
- **Language**: `NSLocale.preferredLanguages` selects the shared strings.

## Menu-bar item and dialogs

- **Status item**: a square `NSStatusItem` with template images drawn from SF Symbols: `desktopcomputer`, with a pause badge (Paused) or an exclamation badge (attention states), and a dot while any call or command runs; Dimmed is the button's disabled appearance. Its tooltip and accessibility label are the controller's tooltip (`Foxwarm Node — <state line>`).
- **Menu**: an `NSMenu` whose delegate rebuilds the shared menu model in `menuNeedsUpdate:`, so nothing is polled. Information lines are disabled items, indented rows use the indentation level, running commands and More are submenus. Actions run after the menu's tracking loop ends. On macOS the shared model puts About, Open logs folder and Uninstall Foxwarm Node… in More (between Forget and Quit). About is the standard About panel (name, version and build from the bundle).
- **Dialogs**: `NSAlert` run modally after activating the app, one at a time (a later dialog waits for the earlier one). Buttons keep the shared order (the first rightmost); the shared default button answers Return, Cancel answers Escape, so the pairing confirmation, Stop, Forget and Uninstall default to Cancel. Accessibility exposes the heading, the body paragraphs and the buttons by name.

## Environment for commands

`NodeAppLoginShell` (design 2.6): at start and before every Resume the host resolves the login shell's environment off the main thread: `$SHELL -l -i -c 'env -0 > <file>'` with stdin closed, a 10-second limit and an owner-only temporary file, so output of startup files can't be mistaken for variables and a process a startup file leaves running can't delay the result. The shell's variables go over the process environment, without `PWD`, `OLDPWD`, `SHLVL` and `_`. On failure (no shell, timeout, nonzero exit, nothing written) the process environment is used with `/opt/homebrew/bin` and `/usr/local/bin` in front of PATH, and the log records the reason class. The result is the core's `BaseEnvironment`; a command started before resolution finishes waits for it.

## Start at login and crash restart

`NodeAppLaunchAgent` (design 3.4 and 2.5) is `~/Library/LaunchAgents/net.foxwarm.node.plist`: `ProgramArguments` = the bundle executable and `--background`, `RunAtLoad`, `KeepAlive = {SuccessfulExit = false}`, `LimitLoadToSessionType = Aqua`, `ProcessType = Interactive` and `AssociatedBundleIdentifiers` (Login Items shows the app's name and icon).

- On is a written plist; launchd loads it at the next login, and crash restart covers instances launchd started. Turning it on doesn't bootstrap the job: that would start a second copy, which would yield and exit.
- Off deletes the plist and boots out a loaded job unless that job is this process (booting it out would end it; it isn't loaded again at the next login).
- After the first successful pairing the controller calls `ApplyDefault()`, which turns it on (design Q11). A translocated app can't: the plist would name a random read-only path.
- At start, when the agent is on and its content differs (the app moved or was updated elsewhere), the plist is rewritten for this executable.
- With `FOXWARM_NODE_APP_DIR` the plist is `<dir>/LaunchAgents/<label>.plist` with the label `net.foxwarm.node.test-<first 8 hex digits of SHA-256 of the directory>`, and it passes `FOXWARM_NODE_APP_DIR` (and `FOXWARM_NODE_APP_LANGUAGE`) to the app, so tests never touch the user's agent.

## Uninstall

Dragging the app to the Trash would leave the LaunchAgent and the credential behind, so More has **Uninstall Foxwarm Node…** (design 5.2). After its confirmation (default Cancel; it says running commands keep running but can't report back) and, while paired, the question whether to remove this computer's connection (default Remove, design Q10), the host removes the status item, runs the controller's `Uninstall`: Quit's drain, then for Remove the credential and the whole state directory; the host then deletes the logs (for Remove), moves the bundle to the Trash with `NSWorkspace.recycleURLs` (a failure shows the bundle path to delete by hand), removes the LaunchAgent and exits 0. Removing the agent is last because booting out a job launchd started ends this process. `~/Foxwarm` is never removed. The scheme registration goes with the bundle.

## Package

`package-macos.mjs` runs on macOS: `dotnet publish -c Release -r osx-arm64 -p:PublishAot=true -p:StripSymbols=true -p:FoxwarmBuild=<commit time>`; the Apple SDK builds and ad-hoc signs the bundle in the project's output directory. Before zipping it checks the Info.plist keys and versions, the required bundle files (PTY library and executable helper, browser host bundle, icon, license, localizations), that no managed, debug, installer or state files are inside, `codesign --verify --deep --strict`, that the executable links only system and bundled runtime libraries (`otool -L`), that no bundled native depends on Homebrew, and the architecture (`lipo`). `ditto -c -k --keepParent` zips the copied bundle (signature, modes and extended attributes kept) as `foxwarm-node-osx-arm64-latest-v<ProtocolMax>.zip` with a `.sha256` sidecar; it fails above 26,214,400 bytes and records sizes in the `--summary` file.

Distribution is unsigned (design 5.3): Gatekeeper's Open Anyway or `xattr -dr com.apple.quarantine`, then moving the app to Applications, which also avoids App Translocation.

## Qualification

`.github/workflows/node-app.yml` job `macos` ("Node app osx-arm64", macos-15 arm64, Xcode 26.3 and the macos workload rollback pinned as in the release workflow's `macos-desktop` job) builds the browser host bundle, packages and checks the bundle, and runs the shared `qualify.mjs` against the zip with `driver-macos.mjs`. It uploads `node-app-osx-arm64-<sha>` (the channel file and sidecar, `build.log`, `size.json`, `qualification.json`), with `standalone-artifacts` also the zip unarchived, and `node-app-failed-osx-arm64-<sha>` on failure.

The macOS driver extracts the zip with `ditto` into a non-ASCII directory and registers it with `lsregister`; `qualify.mjs` checks that LaunchServices sends `foxwarm-node` links to it. The app is started from the bundle executable with an owned `FOXWARM_NODE_APP_DIR` (LaunchServices doesn't pass a caller's environment to an app it launches), links are opened with `open <link>` (a GetURL Apple Event to the running app), and the status item's menu and the alerts are read and pressed through System Events. Beyond the shared steps (pairing with Cancel and Connect, launch facts, files, exec, trigger, Pause, Stop, single instance, Quit and restart, Main stopped, replaced, removed, incompatible, Forget and Chinese), it checks the owner-only credential file, Start at login defaulted after the first pairing with the expected plist, commands seeing the login shell's environment (an owned zsh `ZDOTDIR` through `SHELL`), the More submenu, launchd starting the app from the owned plist, KeepAlive restarting it after `SIGKILL` and not after Quit, bootout, and Uninstall from the menu leaving no LaunchAgent, loaded job, bundle, scheme handler or process while keeping Agent files.

Not covered in CI: Gatekeeper and translocation with a quarantined download, Keychain prompts, TCC prompts, login at a real login session, Safari's protocol prompt and sleep/wake; they are the exact-machine checks of design 9.2.
