using System.Text.Json.Nodes;
using Foxwarm.Code;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Nodes;

// What a Node answered: each asked path's location (null when it could not be resolved there),
// and the rule directories.
internal sealed record NodePathAnswer(IReadOnlyList<string?> Paths, NodePathFacts Facts);

internal sealed partial class NodeConnectionHub
{
    internal bool ResolvesPaths(string node)
    {
        lock (gate)
            return nodes.TryGetValue(node, out var connection)
                && !connection.Retired
                && connection.Open
                && ResolvesPaths(connection);
    }

    private static bool ResolvesPaths(Connection connection) =>
        ServiceVersion(connection, NodePathProtocol.Service) >= NodePathProtocol.Version;

    // Asks a Node where paths and rule directories are. Null when it cannot say: offline, a
    // client or Provider without the service, no answer in time, or a malformed answer.
    internal async Task<NodePathAnswer?> ResolvePathsAsync(
        string node,
        string? agent,
        string? cwd,
        IReadOnlyList<(bool Cwd, string Raw)> items,
        IReadOnlyList<string> roots,
        CancellationToken token
    )
    {
        if (!ResolvesPaths(node) || items.Count + roots.Count > NodePathProtocol.MaxItems)
            return null;
        var args = new JsonObject
        {
            ["paths"] = new JsonArray(
                items
                    .Select(item =>
                        (JsonNode?)new JsonObject { ["kind"] = item.Cwd ? "cwd" : "file", ["path"] = item.Raw }
                    )
                    .ToArray()
            ),
            ["roots"] = new JsonArray(roots.Select(root => (JsonNode?)root).ToArray()),
        };
        if (agent is not null)
            args["agentName"] = agent;
        AddSessionCwd(args, cwd);
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(token);
        limit.CancelAfter(TimeSpan.FromSeconds(10));
        JsonObject reply;
        try
        {
            reply = await RequestServiceAsync(
                node,
                NodePathProtocol.Service,
                NodePathProtocol.Resolve,
                args,
                limit.Token,
                NodePathProtocol.Version
            );
        }
        catch (Exception error)
            when (!token.IsCancellationRequested
                && error
                    is CodeServiceException
                        or InvalidOperationException
                        or IOException
                        or OperationCanceledException
                        or System.Net.WebSockets.WebSocketException
                        or ObjectDisposedException
            )
        {
            return null;
        }
        if (
            SessionWait.Text(reply["separator"]) is not { Length: 1 } separator
            || reply["ignoreCase"] is not JsonValue flag
            || !flag.TryGetValue<bool>(out var ignoreCase)
            || reply["paths"] is not JsonArray paths
            || paths.Count != items.Count
            || reply["roots"] is not JsonArray directories
            || directories.Count != roots.Count
        )
            return null;
        static string? Resolved(JsonNode? item) =>
            SessionWait.Text((item as JsonObject)?["resolved"]) is { Length: > 0 } text ? text : null;
        var known = new Dictionary<string, string?>(StringComparer.Ordinal);
        for (var index = 0; index < roots.Count; index++)
            if (Resolved(directories[index]) is { } directory)
                known[roots[index]] = directory;
            else if ((directories[index] as JsonObject)?["outside"] is not null)
                known[roots[index]] = null;
        return new(
            paths.Select(Resolved).ToArray(),
            new NodePathFacts(node, separator[0], ignoreCase, known)
        );
    }

    // The locations authorized for the paths of this call, which the Node checks again right
    // before the effect. A replaced connection that cannot check them never receives the call.
    private static void ExpectPaths(
        JsonObject request,
        Connection connection,
        string tool,
        JsonObject args,
        SessionOwner? owner
    )
    {
        if (owner is null || ToolApprovalScope.Current is not { } scope || !ReferenceEquals(scope.Owner, owner))
            return;
        var effect = tool == "apply_patch" ? "edit" : tool;
        if (tool == "exec")
        {
            if (scope.AdmittedPath(connection.Id!, effect, SessionWait.Text(args["cwd"]) ?? "") is { } directory)
            {
                RequireResolver(connection);
                request["expectedCwd"] = directory;
            }
            return;
        }
        if (tool is not ("read" or "write" or "edit" or "apply_patch"))
            return;
        var patch = SessionWait.Text(args[tool == "apply_patch" ? "input" : "apply_patch"]);
        ExpectPaths(
            request,
            connection,
            (patch is null ? [SessionWait.Text(args["filePath"]) ?? ""] : WorkspacePatch.Parse(patch).Select(item => item.Path))
                .Select(raw => (raw, scope.AdmittedPath(connection.Id!, effect, raw)))
        );
    }

    private static void ExpectPaths(
        JsonObject request,
        Connection connection,
        IEnumerable<(string Raw, string? Resolved)> paths
    )
    {
        var expected = new JsonArray();
        foreach (var (raw, resolved) in paths.Distinct())
            if (resolved is not null)
                expected.Add((JsonNode)new JsonObject { ["path"] = raw, ["resolved"] = resolved });
        if (expected.Count == 0)
            return;
        RequireResolver(connection);
        request["expectedPaths"] = expected;
    }

    private static void ExpectPath(JsonObject request, Connection connection, SessionOwner owner, string effect, string path)
    {
        if (
            ToolApprovalScope.Current is not { } scope
            || !ReferenceEquals(scope.Owner, owner)
            || scope.AdmittedPath(connection.Id!, effect, path) is not { } expected
        )
            return;
        RequireResolver(connection);
        request["expectedPath"] = expected;
    }

    private static void RequireResolver(Connection connection)
    {
        if (!ResolvesPaths(connection))
            throw new IOException(
                "The Node connection was replaced by a client that cannot check authorized paths. Nothing was sent."
            );
    }
}
