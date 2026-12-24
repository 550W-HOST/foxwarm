using System.Text.Json.Nodes;
using Foxwarm.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tools;

// How one Node compares paths, and where the directories the policy names are on it. A directory
// with a null location contains no path there (it is not absolute on that Node); a directory that
// is missing could not be resolved. These are rule-side values, re-read whenever a request is
// assessed, so an approval binds the resolved paths and not these.
internal sealed record NodePathFacts(
    string Node,
    char Separator,
    bool IgnoreCase,
    IReadOnlyDictionary<string, string?> Roots
);

// Directory rules over paths on other Nodes. Only the Node can say where a path is, so Main asks
// it for the paths and the rule directories together, and only when a rule needs it.
internal static class RemotePaths
{
    // A path on a Node whose filesystem Main does not see.
    internal static bool IsRemote(string node) => node != "master" && node != AgentStorePaths.Endpoint;

    // A directory a Node could contain. Agent and workspace variables name directories of the
    // Main server, and a relative directory is relative to Main.
    internal static bool Literal(string root) =>
        !root.Contains("${", StringComparison.Ordinal)
        && (NodePathText.IsAbsolute(root) || root.StartsWith(@"\\", StringComparison.Ordinal));

    // Whether a remote path is inside a rule directory; null when that could not be established.
    // Callers let a null satisfy deny and ask rules, and never an allow rule.
    internal static bool? Inside(AuthorizationPath path, string root, ToolAuthorizationRequest request) =>
        Contains(root, path, request, reversed: false);

    // Whether a rule directory is inside a remote path: part of a copied tree.
    internal static bool? Holds(AuthorizationPath path, string root, ToolAuthorizationRequest request) =>
        Contains(root, path, request, reversed: true);

    private static bool? Contains(string root, AuthorizationPath path, ToolAuthorizationRequest request, bool reversed)
    {
        if (!Literal(root))
            return false;
        if (
            request.NodePaths?.FirstOrDefault(facts => facts.Node == path.Node) is not { } node
            || !node.Roots.TryGetValue(root, out var directory)
        )
            return null;
        if (directory is null)
            return false;
        if (path.Resolved is not { } resolved)
            return null;
        var (outer, inner) = reversed ? (resolved, directory) : (directory, resolved);
        if (Within(inner, outer, node.Separator, StringComparison.Ordinal))
            return true;
        // Names that differ only in case may or may not be the same file there.
        return node.IgnoreCase && Within(inner, outer, node.Separator, StringComparison.OrdinalIgnoreCase)
            ? null
            : false;
    }

    private static bool Within(string path, string root, char separator, StringComparison comparison) =>
        path.Equals(root, comparison)
        || path.StartsWith(root.EndsWith(separator) ? root : root + separator, comparison);

    // A whole-call rule selects paths by argument. An operation rule selects an endpoint
    // through the operation on it (for example, only the source of a copy for env.read).
    private static IEnumerable<string> Roots(
        IEnumerable<ToolAuthorizationPolicy> policies,
        ToolAuthorizationRequest request,
        string node
    )
    {
        IReadOnlyList<AuthorizationOperation>? operations = null;
        foreach (var policy in policies)
        foreach (var rule in policy.Value["rules"]!.AsArray().OfType<JsonObject>())
        {
            if (!rule["enabled"]!.GetValue<bool>())
                continue;
            JsonObject selector;
            if (rule["resources"]?["path"] is JsonObject resource)
            {
                if (!ToolAuthorizationEvaluation.Identity(rule["match"]!.AsObject(), request)
                    || rule["resources"]!["node"] is { } target && !ToolAuthorizationEvaluation.NodeMatches(target, node, request))
                    continue;
                operations ??= OperationEvaluation.Operations(request);
                if (!operations.Any(op => op.Path?.Node == node && OperationRules.Covers(rule, op.Op)))
                    continue;
                selector = resource;
            }
            else if (rule["match"]?["path"] is JsonObject path && ToolAuthorizationEvaluation.SelectsNodePath(rule, request, node))
                selector = path;
            else
                continue;
            foreach (var (key, value) in selector)
                if (key != "arg" && SessionWait.Text(value) is { } root && Literal(root))
                    yield return root;
        }
    }

    /// <summary>
    /// The request with its remote paths and the rule directories resolved on their Nodes. A Node
    /// is asked only when a directory rule can match the request; without an answer the facts
    /// stay unknown. `defaultCwd` is an exec's unnamed working directory, resolved alongside.
    /// Paths that already carry a resolved location keep it.
    /// </summary>
    internal static async Task<(ToolAuthorizationRequest Request, AuthorizationPath? DefaultCwd)> ResolveAsync(
        NodeConnectionHub hub,
        IEnumerable<ToolAuthorizationPolicy> policies,
        ToolAuthorizationRequest request,
        Func<string, string?> cwd,
        CancellationToken token,
        AuthorizationPath? defaultCwd = null
    )
    {
        var nodes = request.Paths
            .Concat(defaultCwd is null ? [] : [defaultCwd])
            .Select(path => path.Node)
            .Where(IsRemote)
            .Distinct(StringComparer.Ordinal)
            .ToArray();
        if (nodes.Length == 0)
            return (request, defaultCwd);
        var layers = policies.ToArray();
        var paths = request.Paths.ToArray();
        var facts = (request.NodePaths ?? []).ToList();
        foreach (var node in nodes)
        {
            var roots = Roots(layers, request, node).Distinct(StringComparer.Ordinal).ToArray();
            if (roots.Length == 0)
                continue;
            var asked = Enumerable.Range(0, paths.Length)
                .Where(index => paths[index].Node == node && paths[index].Resolved is null)
                .ToArray();
            var askCwd = defaultCwd is { Resolved: null } && defaultCwd.Node == node;
            var items = asked
                .Select(index => (Cwd: paths[index].Arg == "cwd", paths[index].Raw))
                .Concat(askCwd ? [(Cwd: true, Raw: "")] : [])
                .ToArray();
            if (await AuthorizationPaths.RemoteAsync(hub, node, request.Agent, cwd(node), items, roots, token) is not { } answer)
                continue;
            for (var index = 0; index < asked.Length; index++)
                paths[asked[index]] = paths[asked[index]] with { Resolved = answer.Paths[index] };
            if (askCwd)
                defaultCwd = defaultCwd! with { Resolved = answer.Paths[^1] };
            facts.RemoveAll(item => item.Node == node);
            facts.Add(answer.Facts);
        }
        return facts.Count == 0 ? (request, defaultCwd) : (request with { Paths = paths, NodePaths = facts }, defaultCwd);
    }
}
