# Unit: Desktop control tools (Node app and Desktop app)

Files: `dotnet/Foxwarm.NodePrimitives/NodeHostTools.cs`, `dotnet/Foxwarm.NodePrimitives/Desktop/DesktopDriver.cs`, `dotnet/Foxwarm.NodePrimitives/Desktop/DesktopGeometry.cs`, `dotnet/Foxwarm.NodePrimitives/Desktop/DesktopKeys.cs`, `dotnet/Foxwarm.NodePrimitives/Desktop/DesktopActions.cs`, `dotnet/Foxwarm.NodePrimitives/Desktop/DesktopAnnotations.cs`, `dotnet/Foxwarm.NodePrimitives/Desktop/DesktopTools.cs`, `dotnet/Foxwarm.NodePrimitives/Desktop/DesktopToolCopy.cs`, `dotnet/Foxwarm.WindowsShell/WindowsDesktop.cs`, `dotnet/Foxwarm.WindowsShell/WindowsAnnotations.cs`, `dotnet/Foxwarm.WindowsShell/WindowsImageEncoder.cs`, `dotnet/Foxwarm.WindowsShell/WindowsDesktopNative.cs`
Secondary files: `dotnet/Foxwarm/Tools/ToolRegistry.cs`, `dotnet/Foxwarm/DesktopInstances.cs`, `dotnet/Foxwarm/MainHost.cs`, `dotnet/Foxwarm.Desktop/DesktopShell.cs`, `dotnet/Foxwarm.Desktop/DesktopNative.cs`, `dotnet/Foxwarm.Desktop.Mac/DesktopApplication.Local.cs`
Tests: `dotnet/Foxwarm.Tests/NodeApp/DesktopToolsTests.cs`, `dotnet/Foxwarm.Tests/NodeApp/DesktopLocalToolsTests.cs`, `dotnet/Foxwarm.Tests/Channels/DesktopInstancesTests.cs`

## Purpose and boundaries

The Foxwarm Node app lets Agents observe and operate the desktop of the computer it runs on through four ordinary Node tools: `desktop_status`, `desktop_screenshot`, `desktop_action` and `desktop_annotate`. The Desktop app offers the same tools on its local instance's `master` ([D-desktop-local-desktop-tools](#d-desktop-local-desktop-tools)). They are discoverable, default-hidden Node capabilities called as `node:<id>/desktop_*`, normally from `run_script`, so one script can act and return the next screenshot in the same model turn. Authorization is the generic custom Node tool operation (`env.tool`), images use the ordinary tool image carrier, and default tool declarations, ToolScript's bare-name list and the CLI are untouched. For a web page, the tab-scoped `browser_*` tools remain the better fit.

- The host-tool seam is `INodeHostTools` (definitions, `Handles`, `Execute`) in NodePrimitives. A failure throws `HostToolException`, whose code is delivered as `code: message`. The Node core takes it through `NodeClientOptions.HostTools` ([Node core](./dotnet-node-core.md#host-options)); Main takes it from the host that embeds it (`MainHost.CreateAsync(hostTools:)`) and `ToolRegistry.RegisterHostTools` adds each tool to `master`, like the [browser tools](./browser-host.md#hosting).
- The shared layer (`DesktopTools`, namespace `Foxwarm.DesktopControl`, in NodePrimitives so that both the Node apps and Main's Desktop hosts use it) owns the tool contract, validation, frames, the input lane, cancellation and the toggle's effect. It is platform-neutral and tested on Linux with a fake driver.
- A host supplies an `IDesktopDriver` (OS state, monitors, capture, input): the Node app through `NodeAppOptions.Desktop`, the Desktop app through `DesktopInstances.CreateDesktopTools`. The Windows driver lives in `Foxwarm.WindowsShell`, compiled into both Windows apps. macOS has no driver yet, so neither macOS app advertises desktop tools or shows a toggle.

## D-node-app-desktop-control

[2026-12-12] User decision. Desktop tools are on by default, like the rest of the app's full access; pairing already lets Agents run arbitrary commands on the computer. The tray menu has one toggle, **Allow desktop control** (checked by default, persisted as `desktopControl` in `settings.json`), that turns off only these tools, for when the person wants to use the computer undisturbed. Global Pause is unchanged and also stops them. (Since [D-node-app-connections](./node-app-shared.md#d-node-app-connections) Pause is per connection and stops that connection's calls; the toggle stays global.) There are no View/Control modes, operator lease, automatic revocation on disconnect, lock or session switch, floating stop strip or emergency shortcut, per-step focus checks or approval-staleness machinery. Correctness requirements stay: frames that carry the image-to-screen transform, whole-group validation before the first input, serialized input, cancellation through the normal tool cancel, and honest status and errors when there is no usable desktop.

## D-desktop-local-desktop-tools

[2026-12-14] User decision. When the Desktop app runs its local Main, that Main's `master` Node offers the same desktop tools for the computer the app runs on, with the same implementation (frames, coordinates, validation, input). The local Main runs inside the Desktop process, in the person's interactive session, so the driver captures and injects input from there.

- **Toggle.** **Allow desktop control** in the Desktop app's tray menu, like the Node app's: only these tools, no modes or leases. It is on by default and persisted as `desktopControl` in `desktop-settings.json` ([D-desktop-instances](./desktop-instances.md)); an older file without it means on. Turning it off stops a running action and holds while local Main restarts. The tools stay registered either way, and status reports `off`.
- **Only the Desktop host.** Main registers desktop tools only when the host that embeds it supplies them. A plain server install (Linux, Docker, the CLI) and the Main a remote instance runs offer none. A remote instance shown in Desktop never reaches this computer through the app; that stays the Node app's job.
- **macOS.** The user chose Windows first for computer use, and there is no macOS desktop driver. Desktop.Mac has the same wiring point (`CreateDesktopTools`, passed to its local Main), but without a driver its `master` offers no desktop tools and its menu has no toggle, like the macOS Node app. The macOS driver, with its Screen Recording and Accessibility permissions, is the existing later phase and will serve both apps.

## D-desktop-annotations

[2026-12-21] User decision. Agents can point things out to a person on the desktop through `desktop_annotate`. The marks use a screenshot's frame, take no focus and pass clicks through to the application underneath. The desktop control switch also stops these visible interruptions: turning it off removes the marks and cancels pending draws.

## Tools

The descriptions in `DesktopToolCopy` are model-facing copy owned by the coordinator (approved 2026-12-21); names and schemas are the contract. The global skill `skills/desktop-control` teaches models the discovery and the `run_script` look-act-look loop. Definitions are registered at every connection whether the toggle is on or not, so the advertised schema never depends on local state; readiness is reported per call.

| Tool | Arguments | Result |
|---|---|---|
| `desktop_status` | none | `platform`, `enabled` (the toggle), `ready` (false also when no display is present, reported as `no_interactive_desktop`), and when not ready `reason` (`off`, `no_interactive_desktop`, `disconnected`, `locked`, `secure_desktop`) with `message`; unless off, `displays[]` with `id`, `primary`, `left`, `top`, `width`, `height` in screen pixels. |
| `desktop_screenshot` | `display?` (default the primary, `d1`), `delayMs?` 0–1000 | The image carrier (`output`, `mimeType`, `inlineData`) plus `frame`, `display`, `width`, `height` of the image and `cursor` in image pixels when the pointer is on that display. |
| `desktop_action` | `frame`, `actions[]` (1–8) | `frame` and `performed` (the number of actions completed). No implicit screenshot. |
| `desktop_annotate` | `frame` (except to clear), `marks[]` (0–8) | `shown`, the number of marks. Replaces the app's overlay across all displays and connections; `[]` clears without a frame. |

Actions: `move {x,y}`; `click` and `double_click {x,y,button?,modifiers?}`; `drag {x,y,toX,toY,button?,modifiers?}`; `scroll {x,y,direction,amount?}` (wheel notches 1–20, default 3); `keypress {keys}` (1–5 names, modifiers first, only the last may be a non-modifier; pressed in order, released in reverse); `type {text}` (literal Unicode, at most 1,024 UTF-16 units per group, no control characters: Enter and Tab are keypresses); `wait {ms}` (1–2,000, at most 5,000 per group). Modifiers are `ctrl`, `alt`, `shift`, `win`; `DesktopKeys` lists the named keys and aliases, and a single printable character names the key that produces it on the current layout.

Marks: `circle {x,y}` rings the point, `box {x,y,toX,toY}` spans opposite corners, `arrow {x,y,toX,toY}` points to the second point, `text {x,y,text}` places a single line (up to 48 UTF-16 units) at the given top left, shifted in to fit at an edge. `DesktopAnnotations.Parse` validates the entire set before replacement, uses the same `ToScreen` as input and makes points local to the monitor. `DesktopOverlay` posts to the app's UI thread, and the tool returns after drawing. A set expires after 60 seconds, allowing time for the Agent's reply to arrive. An old expiry cannot close a newer set.

Display IDs are `d1`, `d2`, … in the order primary, then left to right and top to bottom; they are short-lived and only meaningful against the current layout.

## Frames and coordinates

A screenshot is reduced, never enlarged, to at most 1,600 pixels on the long edge and 1.6 MP (`DesktopImageSize`), keeping the aspect ratio. The exact delivered image is the coordinate space: zero-based, origin top left, fractional input floored. `DesktopFrame` maps image pixel (x, y) to the screen pixel under its center, `left + floor((x + 0.5) × W / w)` and likewise for y, with W the display's width in screen pixels and w the image's. No DPI factor is guessed. Points outside the image are rejected.

Frames have random IDs (`f` and six hex digits); the last eight of each scope stay usable. `DesktopTools.Scope()` gives another caller of the same desktop (each Node app connection) its own frames over the shared lane and toggle, so one server's screenshots don't expire another's frames and a frame can't be used through another server's connection. An action group or nonempty annotation set checks before input or drawing that its frame's display still exists with the same device, rectangle and primary flag (`display_changed` otherwise). Turning the toggle off forgets the frames of every scope.

## Execution

- **Validation first.** `DesktopActions.Parse` checks the whole group (fields per type, ranges, points inside the frame, key names the driver can press, text) and raises `invalid_arguments` naming the first bad `actions[i]` before any input. An optional field defaults only when absent; any other type, including null, is an error. `Plan` turns each action into low-level steps (moves, button and key transitions, wheel notches, text chunks of at most 16 UTF-16 units that never split a surrogate pair) with short pauses between them.
- **One lane.** Screenshots, mark replacements and action groups of all scopes share one `SemaphoreSlim`; a second call waits, so input never interleaves, also between servers. Status doesn't take the lane.
- **Readiness** (`Off`, then the driver's `Check()`) is checked inside the lane before capture or the first input.
- **Failure and release.** A refused event stops the group with `input_blocked`, naming the action and the actions already performed. Whatever ends a group (success, refusal, cancellation, the toggle), buttons and keys it still holds are released; a refused key-down counts as held, since the driver may have inserted part of it (the shift a layout character needs).
- **Cancellation.** The Node core links Main's `tool_call_cancel`, Pause and the connection's close into the call token; on the Desktop app's `master` it is the call's own Stop. The toggle adds its own. A cancelled call ends as a cancellation; the toggle ends a group with `desktop_off` and the count already performed.
- **Errors** are `HostToolException` codes, delivered as `code: message` by the Node core and by Main's `master` alike: `desktop_off`, `desktop_unavailable`, `desktop_disconnected`, `desktop_locked`, `secure_desktop`, `invalid_arguments`, `frame_expired`, `display_changed`, `input_blocked`.

In the Node app, while a desktop call runs, the tray tooltip reads "An Agent is using the desktop" instead of the state line (the activity snapshot already lists the call), and the app log records only toggle changes, never pixels, typed text or window titles. The Desktop app's tray keeps its tooltip; the Session shows the call.

## Windows driver

`WindowsDesktop` relies on the app's PerMonitorV2 manifest (both Windows apps declare it): monitor rectangles (`EnumDisplayMonitors`/`GetMonitorInfo`), the cursor and absolute input are physical pixels of the virtual screen, including negative origins.

- **State.** Session 0 (`ProcessIdToSessionId`) is `NoInteractiveDesktop`. `WTSQuerySessionInformation(WTSSessionInfoEx)` gives `Disconnected` for a session that isn't active and `Locked` for the lock flag. An input desktop that can't be opened or isn't `Default` is `SecureDesktop` (UAC, sign-in or lock screens).
- **Capture.** GDI `BitBlt` (with `CAPTUREBLT`) of the monitor from the screen DC into a 32-bit top-down DIB, converted to 24-bit BGR; WIC scales with Fant interpolation and encodes PNG, falling back to JPEG at decreasing quality when the PNG exceeds 2 MiB. WIC is called through vtable slots, since NativeAOT has no built-in COM interop. Protected content may capture black.
- **Marks.** `WindowsAnnotations` draws anti-aliased strokes and Unicode labels into a premultiplied DIB with GDI+, then uploads it with `UpdateLayeredWindow`. A topmost `WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE` popup covers the monitor and passes input through even on painted pixels. Both hosts use their existing UI thread.
- **Input.** `SendInput`. Absolute moves are normalized over the whole virtual screen with a rounding that lands on the intended pixel; the position is verified and corrected with `SetCursorPos` once the move has been processed, and a pointer that still isn't there (confined by `ClipCursor`) fails the move as a refusal, so no button event follows. Named keys map to virtual keys (extended where Windows requires) with their scan codes; a single character uses `VkKeyScanW` on the current layout and presses the shift, ctrl or alt state it needs. Text is sent as `KEYEVENTF_UNICODE` packets, one down and up per UTF-16 unit, in one `SendInput` call per chunk. A short write is a refusal: UIPI drops input to windows of higher integrity (an elevated app) without any other indication.

Both apps keep `asInvoker` and `uiAccess=false`; UAC prompts, sign-in and unlock are left to the person.

## Validation

`DesktopToolsTests` cover marks on a scaled second display, validation before replacement, cross-scope clearing and cancellation before a queued draw, image sizes, display ordering, pixel-center mapping across negative origins and scaled frames, key normalization, status for each unavailable state without capture, the screenshot carrier and cursor mapping, planning of every action type through a frame on a second display, rejection of invalid groups before any input, expired frames and layout changes, refused input with release of held modifiers, the toggle stopping a running group, cancellation releasing a held button, serialized concurrent groups, scopes with their own frames but one toggle and one lane, stable definitions, registration and dispatch through the Node core with `tool_call_cancel`, and the persisted menu toggle. `DesktopLocalToolsTests` cover the Desktop host: the tools registered as default-hidden `master` Node capabilities that resolve as `node:master/desktop_*`, dispatch with `code: message` errors, the toggle as read from the settings, and a Main without a desktop host (or a host without a driver) offering none. `DesktopInstancesTests` cover `desktopControl` in the settings file.

The Windows driver is qualified on a real interactive desktop by driving Main's `run_script` against a purpose-built window that records the text, clicks, key chords and scroll position it received, with the returned screenshots checked for the window's visible state, and by toggling Allow desktop control from the tray menu. On the Desktop app, a Session of the local instance takes a screenshot and acts through `node:master/desktop_*` from `run_script` with real input.

## Open Questions

- An OpenAI-native `computer` adapter and the macOS driver are later phases.
- Region recapture at native resolution, if small text on large displays proves unreadable at 1,600 pixels.
