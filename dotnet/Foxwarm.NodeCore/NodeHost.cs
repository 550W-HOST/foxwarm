namespace Foxwarm.CliNode;

internal static class NodeHost
{
    // The managed executable that dispatches the same-executable helper modes
    // (`--exec-launch-windows` and the others) before starting the Node. Null means the
    // process's entry assembly, which is right for every host executable. A process whose
    // entry is not such a host, such as a test runner, names the executable it re-enters.
    internal static System.Reflection.Assembly? Executable { get; set; }
}
