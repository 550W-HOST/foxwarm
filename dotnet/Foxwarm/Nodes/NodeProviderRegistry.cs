using System.Collections.Concurrent;
using System.Collections.Immutable;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Nodes;

/// <summary>Main-owned generic capability boundary. Native credentials/services stay in the resident hub.</summary>
internal sealed partial class NodeProviderRegistry
{
    private readonly NodeConnectionHub native;
    private readonly Dictionary<string, ExecutableNodeProvider> providers = new(
        StringComparer.Ordinal
    );
    // Readers always see one complete projection: writers build the next one and swap it in.
    private volatile ImmutableDictionary<string, JsonObject> discovered =
        ImmutableDictionary.Create<string, JsonObject>(StringComparer.Ordinal);
    private readonly Lock publishing = new();
    private readonly Dictionary<string, long> published = new(StringComparer.Ordinal);
    private readonly PendingWriteRefs pending;
    private readonly bool grantFiltered;
    private readonly ICommandConnections? connections;
    private readonly RuntimeTimeZone? clock;

    internal NodeProviderRegistry(
        NodeConnectionHub native,
        JsonObject? configuration = null,
        PendingWriteRefs? pending = null,
        TenantProviders? tenant = null,
        RuntimeTimeZone? clock = null,
        ICommandConnections? connections = null
    )
    {
        this.native = native;
        this.clock = clock;
        grantFiltered = tenant is not null;
        this.connections = connections;
        this.pending = pending ?? new();
        forwardEvent = value => ServiceReceived?.Invoke(value);
        forwardDisconnect = (generation, reason) =>
            ServicesDisconnected?.Invoke(generation, reason);
        ConnectServiceEvents();
        var app = new JsonObject();
        if (configuration is not null)
            app["nodeProviders"] = configuration.DeepClone();
        AppConfigurationRules.Validate(app);
        if (tenant is not null)
            configuration = new JsonObject(configuration?.Where(pair => tenant.Drivers.ContainsKey(pair.Key))
                .Select(pair => KeyValuePair.Create(pair.Key, pair.Value?.DeepClone())) ?? []);
        foreach (var (id, raw) in configuration ?? new JsonObject())
        {
            if (id is "master" or "authenticated-remote")
                throw new InvalidDataException("Node provider identity is reserved.");
            providers.Add(id, tenant?.Drivers[id] ?? new(id, (JsonObject)raw!.DeepClone()));
        }
        native.Registry.ConfigureProviders(configuration);
    }

    internal static void ValidateId(string id)
    {
        if (id == "master")
            return;
        if (
            !Regex.IsMatch(
                id,
                "^(?:[A-Za-z0-9._:-]{1,128}|[A-Za-z0-9][A-Za-z0-9._:-]{0,63}/[A-Za-z0-9][A-Za-z0-9._:-]{0,127})$",
                RegexOptions.CultureInvariant
            )
        )
            throw new InvalidDataException("Invalid Node identity.");
    }

    internal bool IsWorkspace(string id) => AcpBinding.IsWorkspace(id) && !HasProvider(AcpBinding.Provider);

    internal bool IsProviderNode(string id) => id.Contains('/') && !IsWorkspace(id);

    internal bool HasProvider(string providerId) => providers.ContainsKey(providerId);

    internal bool MasterNode => native.MasterNode;

    internal bool Online(string id) =>
        IsProviderNode(id)
            ? discovered.TryGetValue(id, out var descriptor)
                && SessionWait.Text(descriptor["availability"]) == "ready"
            : native.Online(id);

    internal bool Connected(string id) => IsProviderNode(id) ? Online(id) : native.Connected(id);

    internal string? DefaultCwd(string id) =>
        IsProviderNode(id)
            ? discovered.TryGetValue(id, out var descriptor)
                ? SessionWait.Text(descriptor["defaultCwd"])
                : null
            : native.ShellDefaultCwd(id);

    // Synchronous readers consume a projection only; subprocess discovery never runs under their locks.
    // Actual effects resolve the exact owner/capability asynchronously, once per tool call (see
    // ToolCallResolution), against an inventory at most a few seconds old.
    internal JsonArray Snapshot()
    {
        var values = discovered.ToDictionary(
            pair => pair.Key,
            pair => pair.Value,
            StringComparer.Ordinal
        );
        foreach (var record in native.Registry.ProviderRecords().OfType<JsonObject>())
        {
            if (grantFiltered && !providers.ContainsKey(SessionWait.Text(record["provider"])!)) continue;
            var id = SessionWait.Text(record["nodeId"])!;
            if (!values.ContainsKey(id) && record["descriptor"] is JsonObject descriptor)
            {
                var offline = (JsonObject)descriptor.DeepClone();
                offline["availability"] = "offline";
                values[id] = offline;
            }
        }
        return new(
            values
                .OrderBy(pair => pair.Key, StringComparer.Ordinal)
                .Select(pair => (JsonNode?)Summary(pair.Value))
                .ToArray()
        );
    }

    // `node select --none`: a select with none set and no Node named.
    internal static bool ClearsSelection(string source, string name, JsonObject args) =>
        source == "builtin"
        && name == "node"
        && SessionWait.Text(args["action"])?.Trim().ToLowerInvariant() == "select"
        && !args.ContainsKey("nodeId")
        && args["none"] is JsonValue none
        && none.TryGetValue<bool>(out var clear)
        && clear;

    internal IReadOnlyList<string>? AuthorizationTargets(JsonObject args)
    {
        var action = SessionWait.Text(args["action"])?.Trim().ToLowerInvariant();
        var id = SessionWait.Text(args["nodeId"])?.Trim();
        if (action is "create" or "ensure")
        {
            if (action == "ensure" && id is null)
                return null; // Retained top-level compatibility path has no pre-effect Node target.
            if (action == "ensure" && id is not null && native.Registry.Forest().Contains(id))
                return [id];
            var parent = ProviderParent(SessionWait.Text(args["providerId"])?.Trim());
            return parent is null ? null : [parent];
        }
        // Clearing the selection: master where there is one, which an unset Node means; no Node
        // otherwise.
        if (ClearsSelection("builtin", "node", args))
            return native.MasterNode ? ["master"] : [];
        return
            action is "select" or "inspect" or "destroy"
            && id is not null
            && !args.ContainsKey("providerId")
            ? [id]
            : null;
    }

    internal string? ProviderParent(string? providerId) =>
        providerId is not null && providers.TryGetValue(providerId, out var provider)
            ? provider.ParentNode
            : null;

    private async Task<Dictionary<string, (JsonArray Nodes, long Listing)>> DiscoverProvidersAsync(
        bool fresh,
        CancellationToken token
    )
    {
        var inventories = new Dictionary<string, (JsonArray, long)>(StringComparer.Ordinal);
        foreach (var provider in providers.Values)
        {
            var (nodes, _, listing) = await provider.InventoryAsync(_ => true, fresh, token);
            inventories.Add(provider.Id, (nodes, listing));
        }
        return inventories;
    }

    /// <summary>Drops every cached inventory, for a caller that knows the Providers changed.</summary>
    internal void ForgetInventories()
    {
        foreach (var provider in providers.Values)
            provider.InvalidateInventory();
    }

    /// <summary>Every Provider's Nodes; <paramref name="fresh"/> is the user's own request to look again.</summary>
    internal async Task<JsonArray> ListAsync(CancellationToken token, bool fresh = false)
    {
        var inventories = await DiscoverProvidersAsync(fresh, token);
        Observe(inventories);
        Publish(inventories.Select(pair => (pair.Key, pair.Value.Nodes, pair.Value.Listing)));
        ReconcileChannels();
        return Snapshot();
    }

    // A cached inventory answers only for an admitted Node it shows ready. Anything else, and
    // every lifecycle step, lists again.
    private void Observe(
        Dictionary<string, (JsonArray Nodes, long Listing)> inventories,
        ApprovedNodeRegistry.Mutation? mutation = null
    ) =>
        native.Registry.ObserveProviders(
            inventories.ToDictionary(
                pair => pair.Key,
                pair => pair.Value.Nodes,
                StringComparer.Ordinal
            ),
            mutation
        );

    private async Task<(JsonArray Nodes, long Listing)> DiscoverProviderAsync(
        ExecutableNodeProvider provider,
        CancellationToken token,
        ApprovedNodeRegistry.Mutation? mutation,
        string? wanted = null
    )
    {
        var parent = provider.ParentNode;
        Dictionary<string, (JsonArray Nodes, long Listing)> inventories;
        if (parent is not null && parent.Contains('/') && !native.Registry.Forest().Contains(parent))
            inventories = await DiscoverProvidersAsync(true, token);
        else
        {
            var (nodes, cached, listing) = await provider.InventoryAsync(
                known =>
                    known
                        .OfType<JsonObject>()
                        .Any(value =>
                            SessionWait.Text(value["id"]) == wanted
                            && SessionWait.Text(value["availability"]) == "ready"
                        )
                    && native.Registry.Forest().Contains(wanted!),
                fresh: wanted is null || mutation is not null,
                token
            );
            // The request that listed a cached inventory already observed it.
            if (cached)
                return (nodes, listing);
            inventories = new(StringComparer.Ordinal) { [provider.Id] = (nodes, listing) };
        }
        Observe(inventories, mutation);
        return inventories[provider.Id];
    }

    internal static JsonObject MasterSummary(bool hasPty = false) =>
        new()
        {
            ["id"] = "master",
            ["nodeId"] = "master",
            ["type"] = "master",
            ["displayName"] = "master",
            ["online"] = true,
            ["connected"] = true,
            ["executable"] = true,
            ["services"] = hasPty
                ? new JsonObject
                {
                    ["vscode-fs"] = 1,
                    ["vscode-git"] = 2,
                    ["vscode-pty"] = 1,
                }
                : new JsonObject { ["vscode-fs"] = 1, ["vscode-git"] = 2 },
        };

    internal async Task<JsonObject?> ResolveAsync(
        string id,
        CancellationToken token,
        ApprovedNodeRegistry.Mutation? mutation = null,
        bool fresh = false
    )
    {
        ValidateId(id);
        // Fixed native owners never consult optional executable discovery.
        if (id == "master")
        {
            if (!native.MasterNode)
                return null;
            var summary = MasterSummary();
            summary["availability"] = "ready";
            return summary;
        }
        if (!IsProviderNode(id))
            return native
                .List()
                .OfType<JsonObject>()
                .FirstOrDefault(value => SessionWait.Text(value["id"]) == id);
        var slash = id.IndexOf('/');
        if (!providers.TryGetValue(id[..slash], out var provider))
            return null;
        JsonArray nodes;
        long listing;
        try
        {
            (nodes, listing) = await DiscoverProviderAsync(
                provider,
                token,
                mutation,
                fresh ? null : id
            );
        }
        catch
        {
            Unpublish(id);
            ForgetToolCall(id);
            throw;
        }
        var descriptor = nodes
            .OfType<JsonObject>()
            .FirstOrDefault(value => SessionWait.Text(value["id"]) == id);
        Publish([(provider.Id, nodes, listing)], only: id);
        ReconcileChannels(id);
        RecordToolCall(id, descriptor);
        return descriptor;
    }

    // Discovery/inspection may finish while a lifecycle receipt still owns admission.
    // Only identities with trusted ancestry become executable capability projections.
    private bool HasAuthorizationAncestry(string id)
    {
        var forest = native.Registry.Forest();
        if (!forest.Contains(id))
            return false;
        _ = forest.Chain(id);
        return true;
    }

    // Shows each Provider's listing unless a later one is already shown, all in one swap. An
    // unchanged result swaps nothing. `only` limits the change to one Node.
    private void Publish(
        IEnumerable<(string Provider, JsonArray Nodes, long Listing)> inventories,
        string? only = null
    )
    {
        lock (publishing)
        {
            var next = discovered.ToBuilder();
            foreach (var (provider, nodes, listing) in inventories)
            {
                if (listing < published.GetValueOrDefault(provider))
                    continue;
                published[provider] = listing;
                var listed = nodes
                    .OfType<JsonObject>()
                    .ToDictionary(value => SessionWait.Text(value["id"])!, StringComparer.Ordinal);
                foreach (var id in discovered.Keys)
                    if (
                        id.StartsWith(provider + "/", StringComparison.Ordinal)
                        && (only is null || id == only)
                        && !listed.ContainsKey(id)
                    )
                        next.Remove(id);
                foreach (var (id, descriptor) in listed)
                    if (only is null || id == only)
                        Show(next, id, descriptor);
            }
            discovered = next.ToImmutable();
        }
    }

    private void Show(
        ImmutableDictionary<string, JsonObject>.Builder next,
        string id,
        JsonObject descriptor
    )
    {
        if (!HasAuthorizationAncestry(id))
            next.Remove(id);
        else if (!next.TryGetValue(id, out var shown) || !JsonNode.DeepEquals(shown, descriptor))
            next[id] = (JsonObject)descriptor.DeepClone();
    }

    private void PublishDescriptor(JsonObject descriptor)
    {
        lock (publishing)
        {
            var next = discovered.ToBuilder();
            Show(next, SessionWait.Text(descriptor["id"])!, descriptor);
            discovered = next.ToImmutable();
        }
    }

    private void Unpublish(string id)
    {
        lock (publishing)
            discovered = discovered.Remove(id);
    }

    /// <summary>The current discovery projection; the same object until something changes.</summary>
    internal object Projection => discovered;

    private void RequireAuthorizationAncestry(string id)
    {
        if (!HasAuthorizationAncestry(id))
            throw new InvalidOperationException(
                "Node authorization metadata is not admitted: " + id
            );
    }

    internal async Task<NodeAuthorizationForest> PrepareAuthorizationForestAsync(
        IReadOnlyList<string> endpoints,
        CancellationToken token
    )
    {
        var providerEndpoints = endpoints
            .Where(IsProviderNode)
            .Distinct(StringComparer.Ordinal)
            .ToArray();
        foreach (var id in providerEndpoints)
            if (!native.Registry.Forest().Contains(id))
                _ = await ResolveForToolCallAsync(id, token);
        var forest = native.Registry.Forest();
        foreach (var id in providerEndpoints)
        {
            if (!forest.Contains(id))
                throw new InvalidOperationException(
                    "Node authorization metadata is not admitted: " + id
                );
            _ = forest.Chain(id);
        }
        return forest;
    }

    internal async Task RefreshAsync(string id, CancellationToken token, bool fresh = false)
    {
        if (IsProviderNode(id))
            _ = await ResolveAsync(id, token, fresh: fresh);
    }

    internal JsonArray Definitions(string id)
    {
        if (!IsProviderNode(id))
            return native.DiscoveredDefinitions(id);
        if (!discovered.TryGetValue(id, out var descriptor))
            return [];
        return DefinitionsFor(descriptor);
    }

    private static JsonArray ProviderDefinitions()
    {
        var definitions = WorkspaceTools.Definitions();
        foreach (var definition in definitions.OfType<JsonObject>())
        {
            var name = SessionWait.Text(definition["name"]);
            if (name is "read" or "write" or "edit")
                definition["parameters"]!["properties"]!["filePath"]!["description"] =
                    (
                        name == "read" ? "File or directory path"
                        : name == "write" ? "Destination path"
                        : "File to edit"
                    )
                    + " on this Node. Relative paths use the Session's working directory, or the Node's default directory when unset. Path syntax and home-directory handling are defined by the Node. $fw_agentdir and $fw_tmp are not supported.";
        }
        return definitions;
    }

    private JsonObject Summary(JsonObject descriptor)
    {
        var id = descriptor["id"]!.GetValue<string>();
        var ready = SessionWait.Text(descriptor["availability"]) == "ready";
        var summary = new JsonObject
        {
            ["id"] = id,
            ["nodeId"] = id,
            ["provider"] = descriptor["provider"]!.DeepClone(),
            ["parentNode"] = native.Registry.Forest().Parent(id),
            ["type"] = descriptor["type"]!.DeepClone(),
            ["kind"] = descriptor["kind"]!.DeepClone(),
            ["displayName"] = descriptor["label"]?.DeepClone() ?? JsonValue.Create(id),
            ["availability"] = descriptor["availability"]!.DeepClone(),
            ["online"] = ready,
            ["connected"] = ready,
            ["executable"] = ready,
            ["services"] = ready
                ? descriptor["services"]?.DeepClone() ?? new JsonObject()
                : new JsonObject(),
            ["tools"] = DefinitionsFor(descriptor),
        };
        if (SupportsPortPublishing(id))
            summary["portPublishing"] = true;
        return summary;
    }

    private JsonArray DefinitionsFor(JsonObject descriptor)
    {
        var definitions = PrimitiveDefinitions(descriptor);
        if (SupportsPortPublishing(descriptor["id"]!.GetValue<string>()))
            foreach (var definition in PublishedPortTools.Definitions())
                definitions.Add(definition);
        return definitions;
    }

    internal bool ConnectionTarget(string node) => grantFiltered && connections?.TenantId is int tenantId
        && IsProviderNode(node) && providers.TryGetValue(node.Split('/')[0], out var driver)
        && driver.TenantId == tenantId && driver.ResourceNamespace is not null;

    private JsonArray PrimitiveDefinitions(JsonObject descriptor)
    {
        if (SessionWait.Text(descriptor["availability"]) != "ready")
            return [];
        var definitions = ProviderDefinitions();
        if (SessionWait.Text(descriptor["filesystem"]) == "read")
            definitions = new JsonArray(
                definitions
                    .Where(value => SessionWait.Text(value?["name"]) == "read")
                    .Select(value => value!.DeepClone())
                    .ToArray()
            );
        if (DeclaredVersion(descriptor, BrowserHost.Service) >= 1)
            foreach (var tool in MainBrowserDefinitions.ProviderTools)
                definitions.Add(tool!.DeepClone());
        if (descriptor["exec"]?.GetValue<bool>() == true)
        {
            var exec = LocalExecManager.Definitions(descriptor["execEnv"]?.GetValue<bool>() == true
                && ConnectionTarget(descriptor["id"]!.GetValue<string>()) ? connections!.Services : ConnectionServices.None)[0]!.DeepClone();
            if (descriptor["execEnv"]?.GetValue<bool>() != true)
                exec["parameters"]!["properties"]!.AsObject().Remove("secretEnv");
            definitions.Add(exec);
        }
        return definitions;
    }

    internal async Task<ProviderExecBackend> AdmitExecAsync(
        string node,
        CancellationToken token,
        bool environment = false
    )
    {
        // Secrets leave Main only for a declaration listed for this request.
        var descriptor = environment
            ? await ResolveAsync(node, token, fresh: true)
            : await ResolveForToolCallAsync(node, token);
        RequireAuthorizationAncestry(node);
        if (
            descriptor is null
            || SessionWait.Text(descriptor["availability"]) != "ready"
            || descriptor["exec"]?.GetValue<bool>() != true
        )
            throw new InvalidOperationException("Node exec capability is unavailable: " + node);
        if (environment && descriptor["execEnv"]?.GetValue<bool>() != true)
            throw new InvalidOperationException(ExecSecretEnvironment.Unsupported(node));
        return new(RequiredProvider(node[..node.IndexOf('/')]), node, grantFiltered);
    }

    // Stopping a tracked command needs the Node's current declaration of exec-stop; a Node that
    // does not declare it, or cannot be discovered now, cannot stop commands.
    internal async Task<ProviderExecBackend?> ExecStopBackendAsync(
        string providerId,
        string node,
        ProviderExecDestination? destination,
        CancellationToken token
    )
    {
        ProviderExecBackend backend;
        JsonObject? descriptor;
        try
        {
            backend = ResolveExecBackend(providerId, node, destination);
            descriptor = await ResolveAsync(node, token, fresh: true);
        }
        catch (Exception error) when (error is InvalidOperationException or IOException)
        {
            return null;
        }
        return descriptor?["execStop"]?.GetValue<bool>() == true ? backend : null;
    }

    // An admitted persistent reference belongs to the exact configured backend, not live discovery.
    internal ProviderExecBackend ResolveExecBackend(string providerId, string node, ProviderExecDestination? destination)
    {
        ValidateId(node);
        if (
            !node.StartsWith(providerId + "/", StringComparison.Ordinal)
            || !providers.TryGetValue(providerId, out var provider)
        )
            throw new InvalidOperationException(
                "Execution provider is not configured: " + providerId
            );
        if ((grantFiltered && destination is null) || destination?.ResourceNamespace != provider.ResourceNamespace)
            throw new InvalidOperationException("The execution's Provider destination is unavailable.");
        return new(provider, node, grantFiltered);
    }

    internal async Task<ProviderFileOperations> FileOperationsAsync(
        string node,
        bool write,
        string? cwd,
        CancellationToken token
    )
    {
        var descriptor =
            await ResolveForToolCallAsync(node, token)
            ?? throw new InvalidOperationException("Node is unavailable: " + node);
        RequireAuthorizationAncestry(node);
        if (
            SessionWait.Text(descriptor["availability"]) != "ready"
            || write && SessionWait.Text(descriptor["filesystem"]) != "read-write"
        )
            throw new InvalidOperationException("Node file capability is unavailable: " + node);
        var slash = node.IndexOf('/');
        var defaultCwd = SessionWait.Text(descriptor["defaultCwd"]);
        return new ProviderFileOperations(providers[node[..slash]], node[(slash + 1)..], cwd)
        {
            RecordingBasis =
                cwd
                ?? (defaultCwd is not null && NodePathText.IsAbsolute(defaultCwd) ? defaultCwd : null),
        };
    }

    internal async Task<JsonNode?> ExecuteAsync(
        string node,
        string name,
        JsonObject args,
        string sessionId,
        string agent,
        string currentNode,
        string? cwd,
        bool programmatic,
        CancellationToken token,
        SessionOwner? owner = null,
        Action<JsonNode?>? pathMetadata = null,
        Foxwarm.ToolScript.ToolScriptDataBudget? budget = null
    )
    {
        if (!IsProviderNode(node))
            return await native.ExecuteAsync(
                node,
                name,
                args,
                sessionId,
                agent,
                currentNode,
                cwd,
                programmatic,
                token,
                owner,
                pathMetadata
            );
        if (owner is null)
            throw new InvalidOperationException("Primitive file tools require a Session owner.");
        if (PublishedPortTools.Owns(name))
            return await PublishedPortTools.ExecuteAsync(this, node, name, args, token);
        if (name.StartsWith("browser_", StringComparison.Ordinal))
        {
            var descriptor = await ResolveForToolCallAsync(node, token);
            RequireAuthorizationAncestry(node);
            if (descriptor is null || SessionWait.Text(descriptor["availability"]) != "ready"
                || DeclaredVersion(descriptor, BrowserHost.Service) < 1
                || !MainBrowserDefinitions.ProviderTools.Any(tool => SessionWait.Text(tool?["name"]) == name))
                throw new InvalidOperationException("Tool is unavailable on this Node: " + name);
            try
            {
                var target = await ConnectServiceAsync(node, Channel(node), BrowserHost.Service, 1, token);
                return await RequestServiceAsync(target, name, args, token);
            }
            catch (Code.CodeServiceException error)
            {
                token.ThrowIfCancellationRequested();
                throw new InvalidOperationException(error.Message, error);
            }
        }
        if (name is not ("read" or "write" or "edit"))
            throw new InvalidOperationException("Tool is unavailable on this Node: " + name);
        var operations = await FileOperationsAsync(
            node,
            name != "read",
            currentNode == node ? cwd : null,
            token
        );
        var basis = operations.RecordingBasis;
        var workspace = new WorkspaceTools(operations, pending, sessionId, agent, owner)
        {
            Programmatic = programmatic,
            ScriptBudget = budget,
        };
        // The target paths reach the caller the way a remote Node's result reports them: absolute
        // against the directory the Provider resolved them in, and left out when that is unknown.
        if (pathMetadata is not null)
            workspace.ResolvedPaths = paths =>
            {
                var resolved = new JsonArray();
                foreach (var path in paths.OfType<JsonObject>())
                    if (
                        SessionWait.Text(path["resolved"]) is { } target
                        && NodePathText.Absolute(target, basis) is { } absolute
                    )
                        resolved.Add(
                            new JsonObject
                            {
                                ["raw"] = path["raw"]?.DeepClone(),
                                ["resolved"] = absolute,
                            }
                        );
                if (resolved.Count > 0)
                    pathMetadata(new JsonObject { ["__foxwarmResolvedToolPaths"] = resolved });
            };
        return await workspace.ExecuteAsync(
            new JsonObject { ["name"] = name, ["args"] = args.DeepClone() },
            token
        );
    }

    internal async Task<NodeConnectionHub.TransferFile> ReadFileAsync(
        string node,
        string path,
        SessionOwner owner,
        bool ingress,
        CancellationToken token,
        Action<long>? beforeMaterialize = null,
        string? sessionCwd = null
    )
    {
        if (!IsProviderNode(node))
            return await native.ReadFileAsync(
                node,
                path,
                owner,
                ingress,
                token,
                beforeMaterialize,
                sessionCwd
            );
        var operations = await FileOperationsAsync(node, false, sessionCwd, token);
        var bytes = await TargetFileContent.ReadAsync(
            operations,
            path,
            int.MaxValue,
            token,
            beforeMaterialize,
            requireRegular: true
        );
        var name = NodeConnectionHub.RemoteFileName(path);
        return new(bytes, path, name, TransferMime(name));
    }

    internal static string TransferMime(string name) =>
        Path.GetExtension(name).ToLowerInvariant() switch
        {
            ".png" => "image/png",
            ".jpg" or ".jpeg" => "image/jpeg",
            ".gif" => "image/gif",
            ".webp" => "image/webp",
            ".bmp" => "image/bmp",
            ".svg" => "image/svg+xml",
            ".json" => "application/json",
            ".txt" or ".ts" or ".js" or ".sh" => "text/plain",
            ".md" => "text/markdown",
            ".yaml" or ".yml" => "application/yaml",
            _ => "application/octet-stream",
        };

    internal async Task<byte[]> ReadSourceAsync(
        string node,
        string path,
        string? cwd,
        CancellationToken token,
        Action<long>? beforeMaterialize = null,
        int limit = int.MaxValue,
        bool boundRequests = false
    )
    {
        var operations = await FileOperationsAsync(node, false, cwd, token);
        return await TargetFileContent.ReadAsync(
            operations,
            path,
            limit,
            token,
            beforeMaterialize,
            chunkSize: 65536,
            boundRequests: boundRequests
        );
    }

    internal async Task<JsonObject> WriteFileAsync(
        string node,
        string path,
        byte[] bytes,
        bool overwrite,
        SessionOwner owner,
        bool ingress,
        CancellationToken token,
        string? sessionCwd = null
    )
    {
        if (!IsProviderNode(node))
            return await native.WriteFileAsync(
                node,
                path,
                bytes,
                overwrite,
                owner,
                ingress,
                token,
                sessionCwd
            );
        owner.Entry.RequireIdentityAuthority();
        var operations = await FileOperationsAsync(node, true, sessionCwd, token);
        await TargetFileContent.WriteAsync(operations, path, bytes, overwrite, token);
        var written = new JsonObject { ["filePath"] = path, ["sizeBytes"] = bytes.Length };
        if (NodePathText.Absolute(path, operations.RecordingBasis) is { } absolute)
            written["absolutePath"] = absolute;
        return written;
    }
}
