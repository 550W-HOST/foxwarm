# Unit: ACP Agent entry

Files: `dotnet/Foxwarm/Sessions/AcpBinding.cs`

Bridge: `dotnet/Foxwarm.NodePrimitives/AcpWire.cs`, `dotnet/Foxwarm.CliNode/Acp/AcpBridge.cs`, `dotnet/Foxwarm.CliNode/Acp/AcpProfile.cs`, `dotnet/Foxwarm.CliNode/Acp/AcpProject.cs`, `dotnet/Foxwarm.CliNode/Acp/AcpMcp.cs`

## Editor bridge

`Foxwarm.CliNode acp login --profile NAME --url BASE_URL` reads a dedicated Bearer credential on stdin, verifies it over the prefixed `/acp_ws` route, and atomically installs a private user profile. Only loopback allows cleartext HTTP. `acp --profile NAME --agent ID` speaks newline-delimited ACP v1 on stdio; `--live-updates` enables out-of-turn text for clients such as Zed. Initialization is local and negotiates only list and load beyond the required baseline. `acp disconnect --profile NAME` ends active bridges of that user profile.

The versioned private socket separates editor RPC from per-attachment project requests and receipts. A project worker re-enters the CLI on a private pipe so abrupt bridge death closes its input. The local workspace supplies the primary cwd for `NodeFileTools` and a private `NodeExecManager` registry. Only editor-provided stdio MCP commands, arguments and environment reach `AcpMcp`; Main receives tool declarations and results. Losing the pipe ends these servers and stops tracked commands best-effort. The bridge never writes diagnostics on protocol stdout.

## Enrollment and Session authority

The [dedicated access identity](./dotnet-access-identities.md#d-config-shared-access-identities) can create native Sessions in the configured Agents and reopen only the projects it enrolled. `CreateNamedAsync` saves `acpBinding` (grant ID, primary cwd, stable workspace Node ID) together with the initial placement. The random Node suffix identifies the project on the wire. `SessionCatalog.AcpRows` pages the file catalog by that suffix, filtered by grant, current Agent and optional exact project root. A missing projection confers no access.

Renaming within an Agent preserves the binding. A cross-Agent move removes it from authority and catalog. Clear retains the binding. Fresh child and fork creation do not copy it. Execution rights follow the current parent chain independently of the right to open a Session.