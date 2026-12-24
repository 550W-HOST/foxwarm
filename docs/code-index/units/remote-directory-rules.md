# Unit: Remote directory rules

Files: `dotnet/Foxwarm/Tools/Authorization/RemotePaths.cs`, `dotnet/Foxwarm/Nodes/NodeConnectionHub.Paths.cs`, `dotnet/Foxwarm.NodeCore/NodePathPolicy.cs`, `dotnet/Foxwarm.NodePrimitives/CanonicalPaths.cs`, `dotnet/Foxwarm.NodePrimitives/NodePathProtocol.cs`, `dotnet/Foxwarm.Tests/Tools/RemotePathPolicyTests.cs`

## Purpose

Lets the directory conditions of [tool authorization](./tool-authorization.md) decide paths on Nodes whose filesystem Main can't see. The rule syntax is in `skills/access-control/references/tool-policy.md`.

## D-remote-directory-rules

[2026-12-24, user decision] Directory rules decide paths on other Nodes, for reads, writes, edits, patches and file transfers. There is no separate field to opt a rule in: a directory applies on the Node each path is on, and existing Node conditions narrow it. The user accepted that old unscoped rules now also apply on other Nodes.

- **Facts.** `RemotePaths.ResolveAsync` runs in `AssessToolAsync` and in the inbound MCP checks. It asks each Node only for literal absolute directories relevant to that endpoint. Whole-call rules filter by caller, tool, Node, arguments and selected path arguments. Operation rules use the declared operations on that Node, so an `env.read` root on the source of a copy is not sent to the destination. Directories with `${...}` name Main locations, so no remote path is inside them. Comparing text on Main is not enough: `..` and symlinks would leave the directory.
- **Unknown.** Without an answer the location is unknown. A restrictive rule then matches and a grant does not, in both rule versions. A case-only difference on a case-insensitive Node is unknown too. A denial and a pending approval summarize unavailable checks (offline Node, unsupported or outdated client, timeout or unresolved location). These diagnostics do not enter approval fingerprints.
- **Working directory.** Relative paths use the placement the invocation captured (`ToolApprovalScope.Placement`). `exec.cwd` uses the same facts; an operation rule also sees the directory of an exec without `cwd`, for internal callers.
- **Approvals.** The fingerprint contains each path's resolved location, so an approval doesn't cover a path that moved while it waited. It leaves out `NodePaths` (where the rules' directories are), which every check reads again, as for master directories.
- **Explanation.** A probe may ask the Node; its additional obligations only reuse what the probe asked (`PathInspectionRecord`). Replay distinguishes a directory queried with an unknown result from one never queried: the latter leaves the obligation unevaluated.

## Path resolution service

A resident Node offers `path-resolution` version 1 (`NodePathProtocol`). `NodePathPolicy.Resolve` uses the `NodePaths` rules of the tools themselves, then `CanonicalPaths.Potential`, which Main shares. It follows links as the filesystem does, including `..` after a link inside link text, and keeps missing components below the nearest existing parent. On Windows the existing part takes the name the filesystem reports; device paths and alternate data streams are not resolved. Provider Nodes and `--stdio` hosts don't offer the service, so their locations are unknown.

Only for a **rule directory**, if the Node account cannot traverse a component, the Node keeps the resolved prefix and appends the remaining components literally. It returns `partial` instead of `resolved`. Deny and ask compare that location with the known target; neither an inside nor an outside grant can use it. An inaccessible target itself stays unknown. A directory on an absent Windows drive is outside. A `partial` reply is unknown to readers that only understand `resolved` and `outside`.

## Recheck before the effect

`AuthorizeCallAsync` admits the final primary assessment after all required approvals, including on re-entry. `AuthorizeToolAsync` admits owner checks. `ToolApprovalScope` keeps the locations each check resolved, and the hub sends them with the effect: `expectedPaths` for file tools, `expectedCwd` for exec, `expectedPath` for transfers and the administrator read. The Node resolves again right before the effect and refuses with `PATH_CHANGED` on a difference. A patch checks all its paths before the first change; a streamed write checks again before the final rename. Effects that replace or delete the entry itself (transfer writes, patch deletes) also refuse a final symlink. If the connection was replaced by a client without the service, nothing is sent. The window between that check and the system call remains.

## Tests

`RemotePathPolicyTests` runs a real Node client: new files, `..`, symlinks, patches, per-endpoint resolution and staged copy approvals, delivery, exec directories, old and offline Nodes, and a directory replaced during an approval. It observes the wire fields for direct file and exec calls, `contentRef` retries and nested ToolScript calls, and changes a symlink at dispatch of a span edit. It also covers inaccessible directories, check failures, pending approval diagnostics and replay of an uninspected directory.
