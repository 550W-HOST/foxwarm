# Module: Nodes and executable providers

Main-owned generic registry, executable-provider file/process primitives, Session placement, persistent administrator-approved trust, credential-authenticated WebSocket and exec-only Shell HTTP connections, ordinary native remote tools, exec and authenticated Session events.

## Boundaries

This module connects existing CLI/browser/Android Node protocol clients to the .NET host. Optional lifecycle requests go to configured providers; Core itself supplies no provisioning driver or OS isolation. Fixed Code/PTY services use advertised capabilities of authenticated resident Nodes or the optional persistent service channel of an admitted executable-Provider Node, routed by `NodeProviderRegistry`; neither is model-tool dispatch. Whole-file consumers use the generic registry, retaining the existing CLI transfer protocol for resident Nodes. Remote exec authority is transient and bounded; the client owns its process and pending replay. [Remote Node integration](../threads/remote-node-compatibility.md#net-external-node-integration) owns the canonical connected contract and remaining phase boundaries.

Main-owned [authorization forests](../behaviors/nodes-workspaces-and-permissions.md#node-authorization-forests) connect native registry and configured provider ancestry without expanding incoming Node access. Executable registry/files, persistent provider exec and optional lifecycle are connected. Discovery and lifecycle authority are canonical in [provider lifecycle](../threads/tool-dispatch-node-execution.md#d-dispatch-node-provider-lifecycle). Session Worker hosting and managed controllers remain excluded; see [delivery scope](../overview.md#d-dotnet-delivery-scope).

## Units

- [Node development workflow](../units/node-development-workflow.md) — portable provisioning, source/material transfer, Task-linked assignment, committed/evidence-only delivery and explicit release example.
- [Native-aware Node bootstrap](../units/native-node-bootstrap.md) — generated platform selection, state/service paths and public download channel.
- [.NET CLI Node](../units/dotnet-cli-node.md) — separate authenticated file/exec, fixed Code/optional terminal services, loopback trigger and Session client API executable.
- [Temporary ACP workspace Nodes](../units/acp-agent.md#temporary-execution-authority) — editor-local execution and stdio MCP over an authenticated project attachment.
- [.NET Node core library](../units/dotnet-node-core.md) — the embeddable Node core under the CLI and other host executables, and its host options.
- [Node app shared layer](../units/node-app-shared.md) — the UI-neutral layer of the Foxwarm Node desktop apps: pairing links, settings, connection-state presentation, en/zh-CN strings and the controller over the Node core.
- [Foxwarm Node for Windows](../units/node-app-windows.md) — the NativeAOT tray app, its Windows integration, per-user installer and qualification.
- [Desktop control tools](../units/node-app-desktop.md) — `desktop_status`, `desktop_windows`, `desktop_screenshot`, `desktop_action` and `desktop_annotate` of the Node app and of the Desktop app's local `master`: the host-tool seam, frames and coordinates, validated serialized input, click-through guidance, the Allow desktop control toggle and the Windows and macOS drivers.
- [Foxwarm Node for macOS](../units/node-app-macos.md) — the NativeAOT menu-bar app bundle, its LaunchAgent, login-shell environment, Uninstall item, zip and qualification.
- [Native CLI interactive entry](../units/dotnet-cli-interactive.md) — explicit console mode with bounded Session history/message input and ordinary-tool approval.
- [Managed browser host](../units/browser-host.md) — hidden `browser_*` capabilities hosted by Main on `master` and by the CLI Node on its own Node, backed by one JavaScript host.
- [Shared native primitives](../units/dotnet-node-primitives.md) — the narrow Main/CLI algorithm library.

- [.NET executable Node registry and files](../units/dotnet-node-providers.md)

- [External Shell HTTP exec transport](../units/external-shell-http.md)
- [External Node trust and ordinary tools](../units/external-nodes.md)
- [External Node Code service transport](../units/external-node-services.md)
- [Node HTTP previews](../units/node-previews.md) — `port-tunnel`, the preview proxy, hostnames, grants and the port tools.
- [External Node file consumers](../units/external-node-files.md)
- [External exec authority and Node Session events](../units/remote-exec.md)
- [Unified tools and Session tool execution](../units/tools-registry.md)
- [Tool authorization](../units/tool-authorization.md)
- [Remote directory rules](../units/remote-directory-rules.md)
- [Node list visibility](../units/node-list-visibility.md)

The System Nodes administrator APIs also expose credential-free restart suggestions, explicit token reissue and confirmed native subtree deletion; see [administrator maintenance](../units/external-nodes.md#administrator-node-maintenance).

## Design decisions

### D-node-isolation-boundary

**Governing distinction; directly selected.** Environment isolation and [tool authorization](../behaviors/nodes-workspaces-and-permissions.md#authority-has-several-independent-boundaries) solve different problems. A Node/Provider supplies the execution environment; an Agent flag, role label or selected Node alone cannot prove an OS/network sandbox.

`currentNode` is execution routing. An Agent's `defaultNode` only places new sessions; the legacy `agent.isolatedNode` binding was retired in R2 ([isolation migration](../units/isolation-migration.md#r2-startup-migration)). Pairing/binding does not imply node exclusivity or environment virtualization.

### D-node-agent-designed-sandboxes

**User decision (2026-12-24).** A higher-privileged Agent designs the sandbox a lower-privileged Agent works in. Needs differ too much between uses (filesystem, network, credentials, lifetime, resources) for one built-in sandbox to fit, so Foxwarm doesn't ship one. It supplies the parts an Agent can set up itself: the CLI Node, the executable Node Provider protocol (`docs/executable-node-provider-protocol.md`), Agent-local tool rules that keep a worker on its assigned Node, and a container Provider template in the `node-setup` skill. Improve these parts and their guidance before proposing a built-in sandbox.

The operator still grants the authority: registering a Provider is administrator opt-in, and access to a container engine can amount to control of its host. The isolation is whatever the resulting environment enforces ([D-node-isolation-boundary](#d-node-isolation-boundary)).

## Tests and callers

The external Node unit maps the persistent registry/save-lane tests and real host/official-client qualification. The ordinary Node path uses the existing Session owner and tool authorization; Main-owned observation and history remain available offline.
