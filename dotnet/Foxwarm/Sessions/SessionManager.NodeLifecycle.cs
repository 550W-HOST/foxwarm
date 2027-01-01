using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.Sessions;

internal sealed partial class SessionManager
{
    internal async Task<JsonObject> ExecuteNodeToolAsync(
        SessionOwner owner,
        JsonObject args,
        CancellationToken token,
        // The call's result reaches the model in a turn; see SessionToolExecutor.Attended.
        bool attended = false
    )
    {
        owner.Entry.RequireIdentityAuthority();
        if (!IsCurrentOwner(owner))
            throw new InvalidOperationException("Node tools require the current Session owner.");
        var action = ToolRegistry.Text(args, "action")?.Trim().ToLowerInvariant();
        if (action == "list")
        {
            ToolRegistry.Keys(args, ["action", "query", "availability"]);
            var filter = new NodeListFilter(
                ToolRegistry.Text(args, "query"),
                ToolRegistry.Text(args, "availability")
            );
            if (!filter.Valid)
                throw new InvalidDataException("Invalid Node availability.");
            // One caller snapshot decides every Node and Provider row of this list.
            var visibility = VisibilityFor(owner);
            var declared = await NodeProviders.ListProvidersAsync(token);
            var destroyProviders = declared
                .OfType<JsonObject>()
                .Where(value =>
                    value["lifecycle"]!.AsArray().Any(item => SessionWait.Text(item) == "destroy")
                )
                .Select(value => value["id"]!.GetValue<string>())
                .ToHashSet(StringComparer.Ordinal);
            var (nodes, visibleDestroy) = await ToolNodeTopologyAsync(
                visibility, destroyProviders, filter, token
            );
            var providers = new JsonArray();
            foreach (var provider in declared.OfType<JsonObject>())
            {
                var id = provider["id"]!.GetValue<string>();
                var actions = VisibleProviderActions(
                    visibility,
                    id,
                    provider["lifecycle"]!.AsArray(),
                    visibleDestroy.Contains(id),
                    provider["dynamicParent"]?.GetValue<bool>() == true
                );
                if (actions.Count == 0)
                    continue;
                var visible = (JsonObject)provider.DeepClone();
                visible["lifecycle"] = actions;
                providers.Add(visible);
            }
            // An absent parent is left out rather than listed as null.
            foreach (var node in nodes.OfType<JsonObject>())
                if (node["parentNode"] is null)
                    node.Remove("parentNode");
            return new JsonObject
            {
                // Without a master Node, master (the unset default) is no Node.
                ["currentNode"] =
                    visibility.CurrentNode == "master" && !Capabilities.MasterNode
                        ? null
                        : visibility.CurrentNode,
                ["nodes"] = nodes,
                ["providers"] = providers,
            };
        }
        if (action == "status")
        {
            ToolRegistry.Keys(args, ["action"]);
            var current = CurrentNode(owner);
            // Without a master Node, master (the unset default) is no Node.
            if (current == "master" && !Capabilities.MasterNode)
                return new JsonObject { ["currentNode"] = null, ["connected"] = false };
            var project = AcpProjects.GetValueOrDefault(current);
            if (project?.Includes(owner) != true)
                project = null;
            var status = new JsonObject
            {
                ["currentNode"] = current,
                ["connected"] = project is not null || NodeProviders.Connected(current),
            };
            // An unset Session cwd means commands start in the Node's default directory.
            var cwd = ExecutionPlacement(owner).Cwd;
            if (!string.IsNullOrWhiteSpace(cwd))
                status["cwd"] = cwd;
            var defaultCwd =
                current == "master" ? agents.AgentDirectory(owner.Agent) : project?.Binding.Cwd ?? NodeProviders.DefaultCwd(current);
            if (defaultCwd is not null)
                status["defaultCwd"] = defaultCwd;
            if (project?.Directories.Count > 0)
                status["additionalDirectories"] = project.Directories.DeepClone();
            return status;
        }
        if (action == "select")
        {
            ToolRegistry.Keys(args, ["action", "nodeId", "none"]);
            if (args["none"] is { } none)
            {
                if (none is not JsonValue value || !value.TryGetValue<bool>(out var clear))
                    throw new InvalidDataException("none must be a boolean.");
                if (clear)
                {
                    if (args.ContainsKey("nodeId"))
                        throw new InvalidDataException("select takes either nodeId or none, not both.");
                    return await ClearNodeSelectionAsync(owner, token);
                }
            }
            var id = RequiredNodeArgument(args, "nodeId", 193).Trim();
            // A model that reads this result needs no notice of the Node it selected.
            return await SelectNodeAsync(owner, id, token, own: attended);
        }
        if (action is not ("create" or "ensure" or "inspect" or "destroy"))
            throw new InvalidDataException(
                "node action must be list, status, select, create, ensure, inspect, or destroy."
            );
        ToolRegistry.Keys(
            args,
            action == "destroy"
                ? ["action", "nodeId", "parameters", "parametersJson", "confirmation", "cascade"]
                : action is "create" or "ensure" ? ["action", "providerId", "nodeId", "parameters", "parametersJson", "parentNode"]
                : ["action", "providerId", "nodeId", "parameters", "parametersJson"]
        );
        var parameters =
            ToolRegistry.ObjectArg(args, "parameters", "parametersJson") ?? new JsonObject();
        ExecutableNodeProvider.BoundedJson(parameters, 64 * 1024, 12, int.MaxValue, true);
        string? providerId = null;
        string? nodeId = null;
        JsonObject resultValue;
        if (action == "inspect" && args.ContainsKey("providerId"))
        {
            if (args.ContainsKey("nodeId") || parameters.Count != 0)
                throw new InvalidDataException("Provider inspection accepts providerId only.");
            providerId = RequiredNodeArgument(args, "providerId", 64).Trim();
            var description = await NodeProviders.InspectProviderAsync(providerId, token);
            resultValue = new JsonObject { ["provider"] = description };
            // Normalize the full result as on Main's service boundary.
            ExecutableNodeProvider.BoundedJson(resultValue, 128 * 1024, 12, int.MaxValue, true);
        }
        else
        {
            if (action is "create" or "ensure")
            {
                providerId = RequiredNodeArgument(args, "providerId", 64).Trim();
                if (args.ContainsKey("nodeId"))
                {
                    nodeId = RequiredNodeArgument(args, "nodeId", 193, exact: true);
                    NodeProviderRegistry.ValidateId(nodeId);
                    if (nodeId.Equals("master", StringComparison.OrdinalIgnoreCase))
                        throw new InvalidDataException("Requested Node cannot be reserved master.");
                }
            }
            else
            {
                nodeId = RequiredNodeArgument(args, "nodeId", 193).Trim();
                if (
                    action == "destroy"
                    && ToolRegistry.Text(args, "confirmation") != "destroy node " + nodeId
                )
                    throw new InvalidDataException(
                        "destroy requires exact confirmation `destroy node " + nodeId + "`."
                    );
            }
            if (action == "ensure" && nodeId is null && agents.CreatedBy(owner.Agent) is not null)
                throw new ToolAuthorizationDeniedException(
                    "Callers in a delegated Agent must supply ensure.nodeId before provider effects."
                );
            var parent = args.ContainsKey("parentNode") ? RequiredNodeArgument(args, "parentNode", 193, exact: true) : null;
            if (action == "create")
                RequireNodeCreationParent(owner, parent ?? NodeProviders.ProviderParent(providerId));
            resultValue = await NodeProviders.LifecycleAsync(
                action,
                providerId,
                nodeId,
                parameters,
                owner.Id,
                owner.Agent,
                token,
                async (target, existing) =>
                {
                    if (!existing)
                        RequireNodeCreationParent(owner, target);
                    var check = args;
                    if (action == "destroy" && target != nodeId)
                    {
                        check = args.DeepClone().AsObject();
                        check["nodeId"] = target;
                        check["confirmation"] = "destroy node " + target;
                    }
                    await AuthorizeToolAsync(
                        owner,
                        new("node", "builtin", "node", check),
                        null,
                        token,
                        nodeEffects: target is null ? [] : [target]
                    );
                },
                parent,
                args["cascade"]?.GetValue<bool>() == true
            );
            ExecutableNodeProvider.BoundedJson(resultValue, 128 * 1024, 12, int.MaxValue, true);
        }
        return resultValue;
    }

    private static string RequiredNodeArgument(
        JsonObject args,
        string key,
        int max,
        bool exact = false
    )
    {
        var text = ToolRegistry.Text(args, key);
        if (!exact)
            text = text?.Trim();
        if (string.IsNullOrWhiteSpace(text) || text.Length > max)
            throw new InvalidDataException(key + " must be a non-empty bounded string.");
        return text;
    }

    // Lists Nodes where the caller might do work (Node tools or file transfer), plus its current
    // Node. Selection and management are reported per listed Node but never admit one alone.
    private async Task<(JsonArray Nodes, HashSet<string> VisibleDestroy)> ToolNodeTopologyAsync(
        ToolVisibilityContext context,
        IReadOnlySet<string> destroyProviders,
        NodeListFilter filter,
        CancellationToken token
    )
    {
        var result = new JsonArray();
        var visibleDestroy = new HashSet<string>(StringComparer.Ordinal);
        var full = false;
        var totalBytes = Encoding.UTF8.GetByteCount("{\"nodes\":[]}");
        var current = context.CurrentNode;
        foreach (var summary in (await NodeSummariesAsync(token: token, session: context.Session, fresh: true)).OfType<JsonObject>())
        {
            var id = SessionWait.Text(summary["id"])!;
            var type = SessionWait.Text(summary["type"]);
            if (id.Length > 193 || type is not { Length: > 0 and <= 64 })
                continue;
            var slash = id.IndexOf('/');
            var providerDestroy = slash > 0 && destroyProviders.Contains(id[..slash]);
            if (full && (!providerDestroy || visibleDestroy.Contains(id[..slash])))
                continue;
            var tools =
                id == "master" ? this.tools.NodeDefinitions(id)
                : NodeProviders.IsWorkspace(id) ? this.tools.ProjectDefinitions()
                : NodeProviders.Definitions(id);
            var definitions = tools
                .OfType<JsonObject>()
                .Take(200)
                .Where(definition =>
                    SessionWait.Text(definition["name"]) is { Length: > 0 and <= 128 }
                )
                .ToArray();
            var facets = ProbeNode(
                context,
                id,
                definitions.Select(definition => SessionWait.Text(definition["name"])!),
                providerDestroy
            );
            if (!facets.Usable && id != current)
                continue;
            // Provider actions depend on visible Nodes, independently of the row filter and caps.
            if (facets.Destroy)
                visibleDestroy.Add(id[..slash]);
            if (full || !filter.Matches(summary))
                continue;
            // Names only: descriptions and schemas come from Node inspection or `ctl tool search`.
            var visible = new JsonArray();
            foreach (var definition in definitions)
            {
                var name = SessionWait.Text(definition["name"])!;
                if (facets.Tools.Contains(name))
                    visible.Add((JsonNode?)name);
            }
            var node = new JsonObject
            {
                ["id"] = id,
                ["kind"] = NodeListFilter.Kind(summary),
                ["provider"] = NodeListFilter.Provider(summary),
                ["type"] = summary["type"]!.DeepClone(),
                ["parentNode"] = summary["parentNode"]?.DeepClone(),
                ["availability"] = NodeListFilter.AvailabilityOf(summary),
                ["tools"] = visible,
                ["select"] = facets.Select,
                ["transfer"] = facets.Transfer,
                ["manage"] = new JsonArray(
                    new[] { facets.Inspect ? "inspect" : null, facets.Destroy ? "destroy" : null }
                        .OfType<string>()
                        .Select(action => (JsonNode?)JsonValue.Create(action))
                        .ToArray()
                ),
            };
            if (
                SessionWait.Number(summary["lastActivity"]) is double activity
                && double.IsFinite(activity)
                && activity >= 0
            )
                node["lastActivity"] = activity;
            if (
                summary["protocolCompatibility"] is JsonObject compatibility
                && SessionWait.Text(compatibility["status"]) != "compatible"
            )
            {
                try
                {
                    ExecutableNodeProvider.BoundedJson(compatibility, 4096, 12, int.MaxValue, true);
                    node["protocolCompatibility"] = compatibility.DeepClone();
                }
                catch (NodeProviderException) { }
            }
            if (NodeListFilter.Label(summary) is { } label)
                node["label"] = label;
            var size = Encoding.UTF8.GetByteCount(node.ToJsonText());
            if (totalBytes + size > 256 * 1024)
            {
                full = true;
                continue;
            }
            totalBytes += size;
            result.Add(node);
            full = result.Count == 100;
        }
        return (result, visibleDestroy);
    }
}
