# Unit: .NET Node core library

Files: `dotnet/Foxwarm.NodeCore/Foxwarm.NodeCore.csproj`, `dotnet/Foxwarm.NodeCore/AssemblyInfo.cs`, `dotnet/Foxwarm.NodeCore/NodeHost.cs`, `dotnet/Foxwarm.Tests/NodeCoreTestHost.cs`

## Purpose and boundaries

`Foxwarm.NodeCore` is the class library that runs a resident Node: the authenticated WebSocket client (`NodeClient` and its partials), native file tools and transfers, persistent exec (`NodeExecManager`), the fixed Code and terminal services, the browser-tool adapter, proxy selection, path roots, the loopback trigger and its same-executable helper, and the embedded capability declaration. Its behavior is documented by the [.NET CLI Node unit](./dotnet-cli-node.md), which keeps owning those contracts.

`Foxwarm.CliNode` is a thin host executable over the library: argument parsing, signals, the interactive console (`ConsoleNode`, `InteractiveNode`), the stdio service mode (`NodeStdioHost`) and the browser host bundle beside the executable. Other host executables can embed the same core.

- The library keeps the `Foxwarm.CliNode` namespace and the `Foxwarm.CliNode.Capabilities.json` resource name, so callers and tests are unchanged.
- Internals are visible to the CLI host and `Foxwarm.Tests`; a new host executable adds its own `InternalsVisibleTo` entry. NodePrimitives grants the library the same internal access the CLI had.
- The library is AOT- and single-file-analyzed and RID-specific, like NodePrimitives, so a host's runtime identifier reaches the native PTY resources.

## Host executable contract

Every host dispatches the same-executable helper modes before any other startup, in this order: `NativeHelperEntry.TryRunAsync` (`--code-helper`), `LocalTriggerHelper.TryRun` (`--local-trigger-helper`), `ExecNative.Helper` (`--exec-paths`, `--exec-launch`, `--exec-launch-windows`). Detached exec launchers, the trigger script and the `code` wrapper re-enter the running executable.

`NodeHost.Executable` names the managed executable that Windows exec launches re-enter. It is null for host executables (the entry assembly is the host). A process whose entry assembly is not a Node host, such as the test runner, sets it; `Foxwarm.Tests` sets it to the CLI assembly in a module initializer, which keeps the launch path the tests used before the split.
