using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Nodes;

internal sealed partial class NodeProviderRegistry
{
    internal async Task<JsonObject> InspectProviderAsync(string providerId, CancellationToken token)
    {
        JsonObject description = providerId switch
        {
            "master" when native.MasterNode => new()
            {
                ["label"] = "master",
                ["description"] = "The Main server's own execution environment.",
                ["lifecycle"] = new JsonArray("inspect"),
            },
            "authenticated-remote" => new()
            {
                ["label"] = "Authenticated Nodes",
                ["description"] =
                    "Resident Nodes connected through authenticated CLI, HTTP or WebSocket transports. Pairing and revocation are managed separately.",
                ["lifecycle"] = new JsonArray("inspect"),
            },
            _ => await RequiredProvider(providerId).DescribeAsync(token),
        };
        if (grantFiltered)
            description.Remove("dynamicParent");
        description["id"] = providerId;
        return description;
    }

    internal async Task<JsonArray> ListProvidersAsync(CancellationToken token)
    {
        var result = new JsonArray();
        var fixedProviders = native.MasterNode
            ? new[] { "master", "authenticated-remote" }
            : ["authenticated-remote"];
        foreach (var id in fixedProviders.Concat(providers.Keys))
        {
            var description = await InspectProviderAsync(id, token);
            if (result.Count == 100)
                continue;
            var summary = new JsonObject
            {
                ["id"] = id,
                ["label"] = description["label"]!.DeepClone(),
                ["lifecycle"] = description["lifecycle"]!.DeepClone(),
            };
            if (description["dynamicParent"]?.GetValue<bool>() == true)
                summary["dynamicParent"] = true;
            ExecutableNodeProvider.BoundedJson(summary, 64 * 1024, 12, int.MaxValue, true);
            result.Add(summary);
        }
        return result;
    }

    private ExecutableNodeProvider RequiredProvider(string id) =>
        providers.TryGetValue(id, out var provider)
            ? provider
            : throw new NodeProviderException(
                "NODE_LIFECYCLE_PROVIDER_NOT_FOUND",
                "Node provider is not configured: " + id
            );

    internal async Task<IReadOnlyList<string>> EnsureAuthorizationTargetsAsync(
        string providerId,
        string nodeId,
        CancellationToken token,
        string? requestedParent = null
    )
    {
        var provider = CreationProvider("ensure", providerId, nodeId);
        if (!native.Registry.Forest().Contains(nodeId))
        {
            // Effectful ensure already participates in this mutation lane. Resolve its actual
            // identity before the outer policy can misclassify a first inventory as fresh.
            using var mutation = await native.Registry.BeginMutationAsync(token);
            _ = await ResolveAsync(nodeId, token, mutation);
        }
        return native.Registry.Forest().Contains(nodeId) ? [nodeId]
            : (requestedParent ?? provider.ParentNode) is string parent ? [parent]
            : [];
    }

    private ExecutableNodeProvider CreationProvider(
        string action,
        string providerId,
        string? nodeId
    )
    {
        if (providerId is "master" or "authenticated-remote")
            throw Unsupported(providerId, action);
        var provider = RequiredProvider(providerId);
        if (nodeId is not null)
        {
            ValidateId(nodeId);
            if (!nodeId.StartsWith(provider.Id + "/", StringComparison.Ordinal))
                throw new NodeProviderException(
                    "NODE_LIFECYCLE_INVALID_NODE_ID",
                    "Requested Node must belong to the selected provider namespace."
                );
        }
        return provider;
    }

    internal async Task<JsonObject> LifecycleAsync(
        string action,
        string? providerId,
        string? nodeId,
        JsonObject parameters,
        string sessionId,
        string agent,
        CancellationToken token,
        Func<string?, bool, Task>? authorize = null,
        string? requestedParent = null,
        bool cascade = false
    )
    {
        ApprovedNodeRegistry.Mutation? mutation = null;
        if (action == "inspect")
            return await InvokeLifecycleAsync(nodeId);
        using var scope = await native.Registry.BeginMutationAsync(token);
        mutation = scope;
        token.ThrowIfCancellationRequested();
        if (!cascade || action != "destroy")
            return await InvokeLifecycleAsync(nodeId);

        ArgumentNullException.ThrowIfNull(nodeId);
        ValidateId(nodeId);
        if (!nodeId.Contains('/') || grantFiltered)
            throw new InvalidDataException("Cascade requires a local executable Provider.");
        _ = RequiredProvider(nodeId[..nodeId.IndexOf('/')]);
        _ = await ResolveAsync(nodeId, token, mutation, fresh: true);
        var members = native.Registry.Forest().Subtree(nodeId).Reverse().ToArray();
        var prefix = nodeId[..(nodeId.IndexOf('/') + 1)];
        if (members.Any(id => !id.StartsWith(prefix, StringComparison.Ordinal)))
            throw new InvalidDataException("Cascade requires one executable Provider for the entire subtree.");
        foreach (var member in members)
            if (authorize is not null)
                await authorize(member, true);
        var destroyed = new JsonArray();
        foreach (var member in members)
        {
            try
            {
                await InvokeLifecycleAsync(member, preauthorized: true);
                destroyed.Add((JsonNode?)member);
            }
            catch (Exception error)
            {
                throw new IOException($"Cascade stopped at {member} (effect unconfirmed). Confirmed destroyed: {destroyed.ToJsonText()}. {error.Message}", error);
            }
        }
        return new JsonObject { ["nodeId"] = nodeId, ["destroyed"] = destroyed };

        async Task<JsonObject> InvokeLifecycleAsync(string? nodeId, bool preauthorized = false)
        {
            var creating = action is "create" or "ensure";
            ExecutableNodeProvider provider;
            if (creating)
            {
                // Fixed providers expose inspection only; provisioning stays with their existing owners.
                provider = CreationProvider(action, providerId!, nodeId);
            }
            else
            {
                ValidateId(nodeId!);
                // Resolve the exact namespace owner without requiring readiness.
                var existing = await ResolveAsync(nodeId!, token, mutation, fresh: true);
                // The inventory can retain a missing parent until its last child is removed.
                // A successful fresh list confirms absence; failed discovery still throws.
                if (existing is null && preauthorized)
                    return new JsonObject { ["nodeId"] = nodeId };
                if (existing is null)
                    throw new NodeProviderException(
                        "NODE_EXECUTION_NODE_UNAVAILABLE",
                        "Node is not available: " + nodeId,
                        true
                    );
                var id =
                    nodeId!.Contains('/') ? nodeId[..nodeId.IndexOf('/')]
                    : nodeId == "master" ? "master"
                    : "authenticated-remote";
                if (id is "master" or "authenticated-remote")
                {
                    if (action == "inspect")
                        return new JsonObject { ["node"] = existing.DeepClone() };
                    throw Unsupported(id, action);
                }
                provider = RequiredProvider(id);
            }
            var description = await provider.DescribeAsync(token);
            if (!description["lifecycle"]!.AsArray().Any(item => SessionWait.Text(item) == action))
                throw Unsupported(provider.Id, action);
            if (requestedParent is not null && (grantFiltered || !creating || nodeId is null
                || description["dynamicParent"]?.GetValue<bool>() != true
                || !requestedParent.StartsWith(provider.Id + "/", StringComparison.Ordinal)))
                throw new InvalidDataException("Dynamic parenting requires explicit IDs and a supporting Provider owning both Nodes.");
            JsonArray? inventory = null;
            if (creating && (nodeId is null || provider.Quotas is not null))
                inventory = (await DiscoverProviderAsync(provider, token, mutation)).Nodes;
            if (creating && nodeId is not null)
            {
                var existing = inventory is null ? await ResolveAsync(nodeId, token, mutation)
                    : inventory.OfType<JsonObject>().FirstOrDefault(item => SessionWait.Text(item["id"]) == nodeId);
                if (
                    action == "create"
                    && (existing is not null || native.Registry.Forest().Contains(nodeId))
                )
                    throw new NodeProviderException(
                        "NODE_LIFECYCLE_NODE_EXISTS",
                        "Node already exists; create was not invoked."
                    );
                // The namespace preflight makes foreign-provider ensure ownership impossible.
            }
            if (creating)
            {
                var existingIdentity =
                    action == "ensure"
                    && nodeId is not null
                    && native.Registry.Forest().Contains(nodeId);
                var target =
                    action == "ensure" && nodeId is null ? null
                    : existingIdentity ? nodeId
                    : requestedParent ?? provider.ParentNode;
                if (existingIdentity && requestedParent is not null && native.Registry.Forest().Parent(nodeId!) != requestedParent)
                    throw new InvalidDataException("Ensure cannot change a Node's parent.");
                if (authorize is not null)
                    await authorize(target, existingIdentity);
                if (!existingIdentity && (action != "ensure" || nodeId is not null))
                    native.Registry.RequireNewNode(nodeId, target, mutation!);
            }
            else if (action == "destroy")
            {
                if (!preauthorized && authorize is not null)
                    await authorize(nodeId, true);
                if (native.Registry.Forest().Subtree(nodeId!).Count != 1)
                    throw new InvalidDataException("Node has descendants.");
            }
            var request = new JsonObject
            {
                ["sourceSessionId"] = sessionId,
                ["parameters"] = parameters.DeepClone(),
                ["context"] = new JsonObject { ["agent"] = agent },
            };
            if (nodeId is not null)
                request["nodeId"] = nodeId[(provider.Id.Length + 1)..];
            var before = native.Registry.Forest();
            if (creating && provider.Quotas is { } quotas && inventory!.Count >= quotas.Nodes)
            {
                var ensuresExisting = action == "ensure" && nodeId is not null
                    && inventory.OfType<JsonObject>().Any(node => SessionWait.Text(node["id"]) == nodeId);
                if (!ensuresExisting)
                    throw new NodeProviderException(
                        "NODE_PROVIDER_NODE_LIMIT",
                        $"This tenant has reached its limit of {quotas.Nodes} Nodes on Provider '{provider.Id}'. Remove a Node to create another."
                    );
            }
            using var changing = action == "inspect" ? null : provider.ChangingNodes();
            if (provider.ChargeLifecycle is { } charge)
                await charge(token).ConfigureAwait(false);
            if (creating && provider.TenantId.HasValue && description["createTimeZone"]?.GetValue<bool>() == true
                && clock?.TenantZone is { } zone)
                request["context"]!["timeZone"] = zone.Id;
            if (creating && nodeId is not null)
            {
                var parent = requestedParent ?? native.Registry.DynamicParent(nodeId);
                if (parent is not null)
                {
                    if (grantFiltered || description["dynamicParent"]?.GetValue<bool>() != true)
                        throw new InvalidDataException("Provider no longer supports this Node's dynamic parent.");
                    request["context"]!["parentNode"] = parent;
                    // Persist the edge before dispatch. If the effect outlives its receipt, a
                    // subsequent authoritative list fills in the descriptor or drops the reservation.
                    if (!before.Contains(nodeId))
                        native.Registry.RecordProviderNode(provider.Id, nodeId, null, mutation!, parent);
                }
            }
            var result = await provider.LifecycleAsync(action, request, token);
            var returned =
                action == "destroy"
                    ? SessionWait.Text(result["nodeId"])
                    : SessionWait.Text(result["node"]?["id"]);
            if (nodeId is not null && returned != nodeId)
                throw new NodeProviderException(
                    "NODE_LIFECYCLE_NODE_MISMATCH",
                    "Provider returned the wrong Node identity."
                );
            if (result["node"] is JsonObject descriptor)
            {
                if (action == "create" && before.Contains(returned!))
                    throw new NodeProviderException(
                        "NODE_LIFECYCLE_NODE_EXISTS",
                        "Provider create returned an existing identity after its effect; inspect before retrying."
                    );
                if (action != "inspect")
                    native.Registry.RecordProviderNode(provider.Id, returned!, descriptor, mutation!, requestedParent);
                PublishDescriptor(descriptor);
                result["node"] = LifecycleDescriptor(descriptor);
            }
            if (action == "destroy")
            {
                native.Registry.RemoveProviderNode(nodeId!, mutation!);
                Unpublish(nodeId!);
            }
            return result;
        }
    }

    private static NodeProviderException Unsupported(string id, string action) =>
        new(
            "NODE_LIFECYCLE_OPERATION_UNSUPPORTED",
            $"Node provider `{id}` does not support `{action}`."
        );

    private JsonObject LifecycleDescriptor(JsonObject descriptor)
    {
        var value = (JsonObject)descriptor.DeepClone();
        value["parentNode"] = native.Registry.Forest().Parent(SessionWait.Text(value["id"])!);
        value["primitiveBackends"] = new JsonObject
        {
            ["filesystem"] = value["filesystem"]?.DeepClone(),
        };
        if (value["exec"] is not null)
            value["primitiveBackends"]!["exec"] = value["exec"]!.DeepClone();
        if (value["execEnv"] is not null)
            value["primitiveBackends"]!["execEnv"] = value["execEnv"]!.DeepClone();
        if (value["execStop"] is not null)
            value["primitiveBackends"]!["execStop"] = value["execStop"]!.DeepClone();
        value.Remove("filesystem");
        value.Remove("exec");
        value.Remove("execEnv");
        value.Remove("execStop");
        value["tools"] = HasAuthorizationAncestry(SessionWait.Text(value["id"])!)
            ? DefinitionsFor(descriptor)
            : new JsonArray();
        return value;
    }
}
