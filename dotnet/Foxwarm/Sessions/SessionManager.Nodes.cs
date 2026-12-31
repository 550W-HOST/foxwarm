using System.Text.Json.Nodes;
using Foxwarm.Tools;
using Foxwarm.DesktopControl;
using Foxwarm.Code;

namespace Foxwarm.Sessions;

internal sealed partial class SessionManager
{
    internal (string Node, string? Cwd) ExecutionPlacement(SessionOwner owner) =>
        ParallelScriptPlacement.For(owner)?.Current ?? owner.Entry.WithState(state =>
            (
                ResolveExecutionNode(state.AuthorityEnvelope),
                SessionWait.Text(state.AuthorityEnvelope["cwd"])
            )
        );

    internal static string ResolveExecutionNode(JsonObject authority)
    {
        var node = SessionGoal.Trim(SessionWait.Text(authority["currentNode"]) ?? "");
        return node.Length > 0 ? node : "master";
    }

    // How a resolved execution Node is presented. Without a master Node, master (the unset
    // default) is no Node and is reported as null; file mode reports it unchanged.
    internal static string? PresentedNode(string resolved, bool masterNode) =>
        resolved == "master" && !masterNode ? null : resolved;

    internal Task<JsonObject> UpdateProviderExecCwdAsync(
        SessionOwner owner,
        string node,
        string cwd,
        bool own
    ) =>
        owner.UpdateCwdAsync(
            cwd,
            preserveWhitespace: true,
            condition: () => IsCurrentOwner(owner) && CurrentNode(owner) == node,
            own: own
        );

    internal string CurrentNode(SessionOwner owner) => ExecutionPlacement(owner).Node;

    // The Node a new Session starts on. Without a master Node, master means none, and a default
    // (the Agent's or the installation's) applies only when it names a Node this runtime knows
    // or a Node ID of a configured Provider; otherwise the Session starts without a Node. An
    // explicit or inherited placement is kept as given. Null leaves currentNode unset.
    internal string? StartingNode(string placed, bool explicitPlacement)
    {
        // The Agent folder endpoint is a file endpoint, never a Session's Node.
        if (placed.Trim() == AgentStorePaths.Endpoint)
            throw new InvalidDataException("`@agent` names this Agent's folder, not a Node, so a Session can't be placed there.");
        if (Capabilities.MasterNode)
            return placed;
        if (placed == "master")
            return null;
        if (explicitPlacement || Nodes.Registry.Forest().Contains(placed))
            return placed;
        var slash = placed.IndexOf('/');
        return slash > 0 && NodeProviders.HasProvider(placed[..slash]) ? placed : null;
    }

    private DesktopTools? desktopTools;

    internal Task<JsonObject> DesktopSharingAsync(string node, string operation, JsonObject args, CancellationToken token)
    {
        if (node != "master")
            return Nodes.RequestServiceAsync(node, DesktopTools.SharingService, operation, args, token);
        if (!Capabilities.MasterNode || desktopTools is null)
            throw new CodeServiceException("UnsupportedService", "Desktop sharing is not supported on this Node.", 501);
        return desktopTools.SharingServiceRequest(operation, args, token);
    }

    internal JsonArray NodeSummaries(bool hasPty = false)
    {
        var nodes = Nodes.List();
        foreach (var value in nodes.OfType<JsonObject>())
            value["online"] = value["connected"]!.DeepClone();
        if (Capabilities.MasterNode)
        {
            var master = Foxwarm.Nodes.NodeProviderRegistry.MasterSummary(hasPty);
            if (desktopTools is not null)
                master["services"]![DesktopTools.SharingService] = 1;
            nodes.Insert(0, master);
        }
        foreach (var node in NodeProviders.Snapshot())
            nodes.Add(node?.DeepClone());
        return nodes;
    }

    internal async Task<JsonArray> NodeSummariesAsync(
        bool hasPty = false,
        CancellationToken token = default,
        string? session = null,
        bool fresh = false
    )
    {
        await NodeProviders.ListAsync(token, fresh);
        var nodes = NodeSummaries(hasPty);
        if (session is not null)
            foreach (var project in AcpProjects.Values)
                if (project.Includes(session))
                    nodes.Add(new JsonObject
                    {
                        ["id"] = project.Binding.NodeId, ["type"] = AcpBinding.Provider,
                        ["additionalDirectories"] = project.Directories.DeepClone(),
                        ["provider"] = AcpBinding.Provider, ["online"] = true, ["executable"] = true,
                    });
        return nodes;
    }

    /// <summary>
    /// Where a Session without a cwd of its own works on a Node, or null when the Node doesn't say.
    /// A Node's own answer is a tool call: the model's needs <paramref name="authorize"/>, an
    /// administrator reading it in the WebUI doesn't.
    /// </summary>
    internal async Task<string?> DefaultCwdAsync(SessionOwner owner, string id, bool authorize, CancellationToken token)
    {
        if (id == "master")
            return agents.AgentDirectory(owner.Agent);
        var project = AcpProjects.GetValueOrDefault(id);
        var known = project?.Binding.Cwd ?? NodeProviders.DefaultCwd(id);
        if (
            project is not null
            || NodeProviders.IsProviderNode(id)
            || !Nodes.Definitions(id).Any(value => SessionWait.Text(value?["name"]) == "get_default_cwd")
        )
            return known;
        try
        {
            var args = new JsonObject();
            if (authorize)
                await AuthorizeToolAsync(
                    owner,
                    new("node", "node", "get_default_cwd", args, ExecutionNode: id),
                    null,
                    token
                );
            var value = await Nodes.ExecuteAsync(
                id,
                "get_default_cwd",
                args,
                owner.Id,
                owner.Agent,
                CurrentNode(owner),
                null,
                false,
                token
            );
            var cwd = SessionWait.Text(value) ?? SessionWait.Text((value as JsonObject)?["output"]);
            return string.IsNullOrWhiteSpace(cwd) ? null : cwd.Trim();
        }
        catch (Exception error)
            when (error
                    is IOException
                        or InvalidOperationException
                        or NotSupportedException
                        or ToolAuthorizationDeniedException
                || error is OperationCanceledException && !token.IsCancellationRequested
            )
        {
            return known;
        }
    }

    internal async Task<JsonObject> SelectNodeAsync(
        SessionOwner owner,
        string id,
        CancellationToken token = default,
        bool clearCwd = true,
        bool own = false,
        // The user's `/node` command and the Chat Node picker: selecting the current Node again
        // leaves the cwd alone; a real change clears it, as the model's selection does.
        bool keepCwdWhenUnchanged = false
    )
    {
        await WaitForIdentityMutationAsync(owner.Id, token);
        owner.Entry.RequireIdentityAuthority();
        if (!IsCurrentOwner(owner))
            throw new InvalidOperationException("Session owner changed before Node selection.");
        id = id.Trim();
        if (id == "master")
            RequireMasterNode();
        else
            Foxwarm.Nodes.NodeProviderRegistry.ValidateId(id);
        var project = AcpProjects.GetValueOrDefault(id);
        bool Online() => project?.Includes(owner) ?? NodeProviders.Online(id);
        if (project is null)
            await NodeProviders.RefreshAsync(id, token, fresh: true);
        if (!Online())
            throw new InvalidOperationException("Node is offline or incompatible: " + id);
        token.ThrowIfCancellationRequested();
        var defaultCwd = await DefaultCwdAsync(owner, id, authorize: true, token) ?? "unknown";
        if (!Online())
            throw new InvalidOperationException("Node disconnected before selection: " + id);
        token.ThrowIfCancellationRequested();
        if (!IsCurrentOwner(owner))
            throw new InvalidOperationException("Session owner changed before Node selection.");
        if (keepCwdWhenUnchanged && CurrentNode(owner) == id)
            clearCwd = false;
        if (ParallelScriptPlacement.For(owner) is not { } script || !await script.SelectAsync(id))
        {
            var committed = await owner.Entry.SaveLane.CommitNodeAsync(id, clearCwd, own,
                condition: project is null ? null : Online);
            if (committed.Current != id)
                throw new InvalidOperationException("Node disconnected before selection: " + id);
        }
        return new JsonObject
        {
            ["nodeId"] = id,
            ["defaultCwd"] = defaultCwd,
            ["cwdCleared"] = clearCwd,
        };
    }

    // `node select --none`: the Session's Node becomes unset, which is master where there is
    // one and no Node otherwise.
    internal async Task<JsonObject> ClearNodeSelectionAsync(SessionOwner owner, CancellationToken token = default)
    {
        await WaitForIdentityMutationAsync(owner.Id, token);
        owner.Entry.RequireIdentityAuthority();
        if (!IsCurrentOwner(owner))
            throw new InvalidOperationException("Session owner changed before Node selection.");
        token.ThrowIfCancellationRequested();
        if (ParallelScriptPlacement.For(owner) is not { } script || !await script.SelectAsync(null))
            await owner.Entry.SaveLane.CommitNodeAsync(null, clearCwd: true);
        var result = new JsonObject
        {
            ["nodeId"] = Capabilities.MasterNode ? "master" : null,
            ["cwdCleared"] = true,
        };
        if (Capabilities.MasterNode)
            result["defaultCwd"] = agents.AgentDirectory(owner.Agent);
        return result;
    }

    private void RequireNodeCreationParent(SessionOwner caller, string? parent)
    {
        caller.Entry.RequireIdentityAuthority();
        if (!IsCurrentOwner(caller))
            throw new InvalidOperationException(
                "Node admission requires the current Session owner."
            );
        if (parent is null && agents.CreatedBy(caller.Agent) is not null)
            throw new ToolAuthorizationDeniedException(
                "Callers in a delegated Agent must create Nodes with an authorization parent."
            );
    }

    internal async Task<JsonObject> RemoveNodeAsync(
        SessionOwner owner,
        JsonObject args,
        CancellationToken token
    )
    {
        ToolRegistry.Keys(args, ["nodeId", "cascade"]);
        var id = ToolRegistry.Text(args, "nodeId")?.Trim();
        if (string.IsNullOrEmpty(id))
            throw new InvalidDataException("nodeId is required.");
        if (
            args.ContainsKey("cascade")
            && (args["cascade"] is not JsonValue flag || !flag.TryGetValue<bool>(out _))
        )
            throw new InvalidDataException("cascade must be a boolean.");
        var cascade = args["cascade"]?.GetValue<bool>() ?? false;
        using var mutation = await Nodes.Registry.BeginMutationAsync(token);
        var subtree = Nodes.Registry.NativeRemovalNodes(id, cascade, mutation);
        foreach (var member in subtree)
        {
            var removal = (JsonObject)args.DeepClone();
            removal["nodeId"] = member;
            await AuthorizeToolAsync(
                owner,
                new("node_remove", "builtin", "node_remove", removal),
                null,
                token
            );
        }
        token.ThrowIfCancellationRequested();
        var disconnected = Nodes.RemoveNodes(subtree, mutation);
        var result = new JsonObject
        {
            ["nodeId"] = id,
            ["disconnected"] = disconnected.Contains(id, StringComparer.Ordinal),
        };
        if (cascade)
        {
            result["removedNodes"] = new JsonArray(
                subtree.Select(node => (JsonNode?)JsonValue.Create(node)).ToArray()
            );
            result["disconnectedNodes"] = new JsonArray(
                disconnected.Select(node => (JsonNode?)JsonValue.Create(node)).ToArray()
            );
        }
        return result;
    }

    // The pairing token is written to a new owner-only file on master; the model sees
    // the instructions with PAIRING_TOKEN in its place.
    internal async Task<JsonObject> NodeBootstrapInfoAsync(JsonObject args, CancellationToken token)
    {
        ToolRegistry.Keys(args, ["filePath"]);
        var bootstrap =
            Bootstrap
            ?? throw new InvalidOperationException("Node bootstrap is unavailable on this host.");
        var path = WorkspaceTools.PrivateNodeTokenPath(
            ToolRegistry.Text(args, "filePath") ?? "",
            "node_bootstrap_info"
        );
        var info = bootstrap.Info();
        var pairing = SessionWait.Text(info["pairingToken"]) ?? "";
        info.Remove("pairingToken");
        var options = new FileStreamOptions
        {
            Mode = FileMode.CreateNew,
            Access = FileAccess.Write,
            Share = FileShare.None,
            Options = FileOptions.Asynchronous,
        };
        if (!OperatingSystem.IsWindows())
            options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        await using (var file = new FileStream(path, options))
        {
            await file.WriteAsync(System.Text.Encoding.UTF8.GetBytes(pairing + "\n"), token);
            await file.FlushAsync(token);
        }
        var text = info.ToJsonText();
        if (pairing.Length > 0)
            text = text.Replace(pairing, "PAIRING_TOKEN", StringComparison.Ordinal);
        var result = JsonNode.Parse(text)!.AsObject();
        result["pairingTokenFile"] = path;
        return result;
    }

    internal JsonObject NodePairList(JsonObject args)
    {
        ToolRegistry.Keys(args, []);
        return new()
        {
            ["requests"] = new JsonArray(
                Nodes
                    .ListPending()
                    .Where(value => value?["approvedNodeId"] is null)
                    .Select(value => value?.DeepClone())
                    .ToArray()
            ),
        };
    }

    internal async Task<JsonObject> NodePairApproveAsync(
        JsonObject args,
        SessionOwner? caller = null
    )
    {
        ToolRegistry.Keys(args, ["pendingId", "nodeId"]);
        void RequireCaller()
        {
            if (caller is null)
                return;
            caller.Entry.RequireIdentityAuthority();
            if (!IsCurrentOwner(caller))
                throw new InvalidOperationException(
                    "Pairing approval requires the current Session owner."
                );
            if (agents.CreatedBy(caller.Agent) is not null)
                throw new ToolAuthorizationDeniedException(
                    "Callers in a delegated Agent must use node_create_auth_token with parentNode instead of root pairing approval."
                );
        }
        RequireCaller();
        var result = await Nodes.ApproveAsync(
            ToolRegistry.Text(args, "pendingId")
                ?? throw new InvalidDataException("pendingId is required."),
            ToolRegistry.Text(args, "nodeId"),
            RequireCaller
        );
        return result;
    }
}
