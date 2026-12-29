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

    // Keep the reason for unavailable locations so a directory decision can explain it.
    internal async Task<NodePathAnswer> ResolvePathsAsync(
        string node,
        string? agent,
        string? cwd,
        IReadOnlyList<(bool Cwd, string Raw)> items,
        IReadOnlyList<string> roots,
        CancellationToken token
    )
    {
        NodePathAnswer Unknown(string reason) => new(
            new string?[items.Count],
            new(node, '/', false, roots.ToDictionary(root => root, _ => (NodeDirectory?)null, StringComparer.Ordinal), reason)
        );
        if (!ResolvesPaths(node))
        {
            if (node.Contains('/'))
                return Unknown($"Node `{node}` does not support directory checks.");
            return Connected(node)
                ? Unknown($"Upgrade the client on Node `{node}` to check directory rules.")
                : Unknown($"Node is offline: {node}. Directory rules could not be checked.");
        }
        if (items.Count + roots.Count > NodePathProtocol.MaxItems)
            return Unknown($"Too many paths to check directory rules on Node `{node}`.");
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
            return Unknown(limit.IsCancellationRequested
                ? $"Directory check timed out on Node `{node}`."
                : $"Could not check directory rules on Node `{node}`.");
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
            return Unknown($"Node `{node}` returned an invalid directory check result.");
        static string? Resolved(JsonNode? item) =>
            SessionWait.Text((item as JsonObject)?["resolved"]) is { Length: > 0 } text ? text : null;
        var known = new Dictionary<string, NodeDirectory?>(StringComparer.Ordinal);
        for (var index = 0; index < roots.Count; index++)
        {
            var item = directories[index] as JsonObject;
            known[roots[index]] = Resolved(item) is { } directory ? new(directory)
                : SessionWait.Text(item?["partial"]) is { Length: > 0 } partial ? new(partial, Partial: true)
                : item?["outside"] is JsonValue outside && outside.TryGetValue<bool>(out var absent) && absent ? new(null)
                : null;
        }
        var locations = paths.Select(Resolved).ToArray();
        var problem = locations.Contains(null) ? $"Node `{node}` could not resolve a requested path."
            : known.Values.Contains(null) ? $"Node `{node}` could not resolve a directory in the rules."
            : known.Values.Any(root => root?.Partial == true) ? $"Node `{node}` cannot access a directory in the rules."
            : null;
        return new(locations, new NodePathFacts(node, separator[0], ignoreCase, known, problem));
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
