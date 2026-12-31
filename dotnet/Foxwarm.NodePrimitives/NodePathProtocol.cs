namespace Foxwarm.Nodes;

/// <summary>
/// The <c>path-resolution</c> Node service: Main asks where paths and policy directories really
/// are on the Node before it authorizes a call. A Node that advertises it also checks the
/// resolved paths Main sends back with the call (<c>expectedPaths</c>, <c>expectedCwd</c>,
/// <c>expectedPath</c>) right before each effect.
/// </summary>
internal static class NodePathProtocol
{
    internal const string Service = "path-resolution";
    internal const int Version = 1;
    internal const string Resolve = "resolve";

    /// <summary>Paths and directories in one request.</summary>
    internal const int MaxItems = 2000;

    /// <summary>The error code of an effect whose path no longer resolves as authorized.</summary>
    internal const string Changed = "PATH_CHANGED";
}
