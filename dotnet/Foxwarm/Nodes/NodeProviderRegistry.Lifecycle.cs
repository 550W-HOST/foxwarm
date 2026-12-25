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
        CancellationToken token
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
            : provider.ParentNode is string parent ? [parent]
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
        Func<string?, bool, Task>? authorize = null
    )
    {
        ApprovedNodeRegistry.Mutation? mutation = null;
        if (action == "inspect")
            return await InvokeLifecycleAsync();
        using var scope = await native.Registry.BeginMutationAsync(token);
        mutation = scope;
        token.ThrowIfCancellationRequested();
        return await InvokeLifecycleAsync();

        async Task<JsonObject> InvokeLifecycleAsync()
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
                var existing =
                    await ResolveAsync(nodeId!, token, mutation, fresh: true)
                    ?? throw new NodeProviderException(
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
            JsonArray? inventory = null;
            if (creating && (nodeId is null || provider.Quotas is not null))
                inventory = await DiscoverProviderAsync(provider, token, mutation);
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
                    : provider.ParentNode;
                if (authorize is not null)
                    await authorize(target, existingIdentity);
                if (!existingIdentity && (action != "ensure" || nodeId is not null))
                    native.Registry.RequireNewNode(nodeId, provider.ParentNode, mutation!);
            }
            else if (action == "destroy")
            {
                if (authorize is not null)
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
                    native.Registry.RecordProviderNode(provider.Id, descriptor, mutation!);
                PublishDescriptor(descriptor);
                result["node"] = LifecycleDescriptor(descriptor);
            }
            if (action == "destroy")
            {
                native.Registry.RemoveProviderNode(nodeId!, mutation!);
                discovered.TryRemove(nodeId!, out _);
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
