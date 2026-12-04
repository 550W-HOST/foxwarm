using System.Runtime.CompilerServices;
using Foxwarm.CliNode;

namespace Foxwarm.Tests;

internal static class NodeCoreTestHost
{
    // The test runner is not a Node host executable. Node exec launches re-enter the CLI
    // executable, as they did when the core was compiled into it.
#pragma warning disable CA2255
    [ModuleInitializer]
#pragma warning restore CA2255
    internal static void Initialize() => NodeHost.Executable = typeof(Foxwarm.CliNode.Program).Assembly;
}
