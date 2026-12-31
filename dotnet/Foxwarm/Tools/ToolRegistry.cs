using System.Text.Json.Nodes;
using Foxwarm.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tools;

internal sealed record ResolvedTool(
    string InvocationName,
    string Source,
    string Name,
    JsonObject Args,
    string? Server = null,
    string ExecutionNode = "master"
)
{
    // The ctl command path (`node select`, `tool call`) when the call came through ctl. Display
    // and denial attribution only; it is never an authorization fact.
    internal string? Command { get; init; }
    internal AcpAttachment? Project { get; init; }

    // A Node file tool confined to the caller's own Agent folder (`node:@agent/<tool>`, or a
    // `$fw_agentdir` path without a current Node or master). Its ExecutionNode is master over
    // Agent folders and `@agent` over an Agent store.
    internal bool AgentFolder { get; init; }
}

internal sealed record RegisteredTool(
    JsonObject Definition,
    string Source,
    bool DefaultInject,
    Func<SessionToolExecutor, JsonObject, CancellationToken, Task<JsonNode?>> Execute,
    Func<bool>? Available = null
);

internal sealed class ToolRegistry(
    Foxwarm.McpClient mcp,
    Func<SessionOwner, string> workspace,
    Foxwarm.Nodes.NodeConnectionHub? nodes = null,
    Foxwarm.Nodes.NodeProviderRegistry? providers = null
)
{
    private readonly Dictionary<string, RegisteredTool> entries = new(StringComparer.Ordinal);
    internal Foxwarm.McpClient Mcp => mcp;
    internal System.Collections.Concurrent.ConcurrentDictionary<string, AcpAttachment>? AcpProjects { get; set; }

    internal IEnumerable<AcpAttachment> EditorProjects(SessionOwner? owner) =>
        owner is null || AcpProjects is null || AcpProjects.IsEmpty
            ? [] : AcpProjects.Values.Where(project => project.Includes(owner));

    private AcpAttachment? EditorServer(string server, SessionOwner? owner) =>
        server.StartsWith("editor-", StringComparison.Ordinal)
            ? EditorProjects(owner).SingleOrDefault(project => project.Claims(server)) : null;

    internal Task<IReadOnlyList<JsonObject>> SessionMcpToolsAsync(string server, SessionOwner? owner, CancellationToken token) =>
        EditorServer(server, owner)?.Tools(server) is { } tools ? Task.FromResult(tools)
            : mcp.ListToolsAsync(server, token, owner, owner?.McpGeneration);
    internal Foxwarm.Nodes.NodeConnectionHub? Nodes => nodes;
    internal Foxwarm.Nodes.NodeProviderRegistry? Providers => providers;
    internal IEnumerable<RegisteredTool> Entries => entries.Values;
    internal bool HasBuiltin(string name) => entries.TryGetValue(name, out var entry) && entry.Source == "builtin";

    // RuntimeCapabilities.MasterNode: without it, a call whose effect would land on master is
    // refused at resolution, before authorization or any effect.
    internal bool MasterNode { get; init; } = true;
    internal ConnectionServices Services { get; init; }

    // Central known-secret masking for every dispatched result (builtin, MCP, Node,
    // Provider and ToolScript-nested), before the output guard saves or returns it.
    internal Func<JsonNode?, string, JsonNode?>? Redaction { get; set; }

    // True for a marker label of a currently masked value; writers reject such markers.
    internal Func<string, bool>? KnownSecretLabel { get; set; }

    // The unknown-tool error. The 0.9.5 front ends, still present in older Session histories and
    // persisted scripts, name their ctl replacement (user decision 2026-11-16); they are not
    // aliases and run nothing.
    internal static string UnknownTool(string name) =>
        name switch
        {
            "search_tools" => "Unknown tool: search_tools. Use `ctl tool search <words>`.",
            "call_tool" => "Unknown tool: call_tool. Use `ctl tool call <tool-id>` or the tool's `ctl` command.",
            _ => "Unknown tool: " + name,
        };

    internal void Register(
        JsonObject definition,
        string source,
        bool inject,
        Func<SessionToolExecutor, JsonObject, CancellationToken, Task<JsonObject>> handler
    )
    {
        var name =
            SessionWait.Text(definition["name"])
            ?? throw new InvalidDataException("Tool definition requires a name.");
        entries.Add(
            name,
            new(
                (JsonObject)definition.DeepClone(),
                source,
                inject,
                async (owner, args, token) => await handler(owner, args, token)
            )
        );
    }

    // Browser tools stay out of discovery while the machine cannot run them. A direct call still
    // reaches the host, which reports the precise reason.
    internal void RegisterBrowser(JsonObject definition, Func<bool> available)
    {
        var name = SessionWait.Text(definition["name"])!;
        entries.Add(
            name,
            new(
                (JsonObject)definition.DeepClone(),
                "node",
                false,
                (owner, args, token) => owner.Browser.Execute(name, args, token),
                available
            )
        );
    }

    // Known to ctl and the operation catalog, but never advertised on master. The
    // target's Provider registry owns both discovery and dispatch on supported Nodes.
    internal void RegisterPublishedPorts()
    {
        foreach (var definition in PublishedPortTools.Definitions())
            entries.Add(definition["name"]!.GetValue<string>(), new(
                definition, "node", false,
                (_, _, _) => throw new InvalidDataException(PublishedPortTools.Unsupported),
                () => false
            ));
    }

    // Tools the host embedding this Main adds to master: the Desktop app's desktop_* tools
    // (D-desktop-local-desktop-tools). Like browser tools they are discoverable, default-hidden
    // master Node capabilities. A failure arrives as `code: message`, as from a remote Node.
    internal void RegisterHostTools(INodeHostTools host)
    {
        foreach (var definition in host.Definitions().OfType<JsonObject>())
        {
            var name =
                SessionWait.Text(definition["name"])
                ?? throw new InvalidDataException("Tool definition requires a name.");
            entries.Add(
                name,
                new(
                    new JsonObject
                    {
                        ["type"] = "function",
                        ["strict"] = false,
                        ["name"] = name,
                        ["description"] = definition["description"]?.DeepClone(),
                        ["parameters"] = definition["parameters"]?.DeepClone(),
                    },
                    "node",
                    false,
                    async (_, args, token) =>
                    {
                        try
                        {
                            return await host.Execute(name, args, token);
                        }
                        catch (HostToolException error)
                        {
                            throw new InvalidOperationException(HostToolException.Text(error.Code, error.Message));
                        }
                    }
                )
            );
        }
    }

    internal JsonArray ModelDefinitions(bool confirm = false) =>
        new(
            entries
                .Values.Where(entry => entry.DefaultInject)
                .Select(entry => (JsonNode?)ToolCallControls.ForModel(entry.Definition, confirm))
                .ToArray()
        );

    // ctl is a front end: a command resolves to the canonical capability it names, with the
    // invocation recorded as ctl. Help, discovery and malformed commands stay with ctl itself.
    // ToolScript's call_tool("ctl", ...) host call is unwrapped the same way.
    internal static (string Invocation, JsonObject Args, bool Ctl) Unwrap(
        string invocation,
        JsonObject args
    )
    {
        var (target, targetArgs, ctl, _) = UnwrapCommand(invocation, args);
        return (target, targetArgs, ctl);
    }

    private static (string Invocation, JsonObject Args, bool Ctl, string? Command) UnwrapCommand(
        string invocation,
        JsonObject args
    )
    {
        if (invocation == "call_tool" && NamesCtl(args))
        {
            invocation = "ctl";
            args = ObjectArg(args, "args", "argsJson") ?? new JsonObject();
        }
        if (invocation != "ctl")
            return (invocation, args, false, null);
        return CtlParser.Parse(args) switch
        {
            // A Node tool's command runs it on the Node its `nodeId` names (default: current).
            CtlTarget { Source: "node" } target => ("call_tool", CtlParser.NodeToolCall(target), true, target.Command.Path),
            CtlTarget target => (target.Name, target.Args, true, target.Command.Path),
            CtlCall call => ("call_tool", call.Descriptor, true, call.Command.Path),
            _ => ("ctl", args, true, null),
        };
    }

    private static bool NamesCtl(JsonObject descriptor) =>
        SessionWait.Text(descriptor["toolId"]) is { Length: > 0 } id
            ? id.Trim() == "builtin:ctl"
            : SessionWait.Text(descriptor["source"])?.Trim() == "builtin"
                && SessionWait.Text(descriptor["name"]) == "ctl";

    internal ResolvedTool Resolve(string invocation, JsonObject args, string currentNode = "master")
    {
        var (target, targetArgs, ctl, command) = UnwrapCommand(invocation, args);
        if (!ctl)
            return ResolveConcrete(invocation, args, currentNode);
        if (target == "ctl")
            return new("ctl", "builtin", "ctl", (JsonObject)targetArgs.DeepClone());
        return ResolveConcrete(target, targetArgs, currentNode) with
        {
            InvocationName = "ctl",
            Command = command,
        };
    }

    private ResolvedTool ResolveConcrete(string invocation, JsonObject args, string currentNode)
    {
        if (invocation != "call_tool")
        {
            if (!entries.TryGetValue(invocation, out var direct))
            {
                if (
                    currentNode != "master"
                    && nodes is not null
                    && Definitions(currentNode)
                        .Any(value => SessionWait.Text(value?["name"]) == invocation)
                )
                    return new(
                        invocation,
                        "node",
                        invocation,
                        (JsonObject)args.DeepClone(),
                        ExecutionNode: currentNode
                    );
                throw new InvalidDataException(UnknownTool(invocation));
            }
            return new(
                invocation,
                direct.Source,
                invocation,
                (JsonObject)args.DeepClone(),
                ExecutionNode: direct.Source == "node" ? currentNode
                    : invocation is "run_script" or "start_toolscript_run"
                        ? ToolScriptSourceNode(args, currentNode) ?? "master"
                    : invocation == "artifact" && ArtifactFileSource(args)
                        ? ArtifactSourceNode(args, currentNode)
                    : invocation is "send_file" or "image_write_to_file"
                        ? TargetNode(Text(args, "node"), currentNode)
                    : "master"
            );
        }
        Keys(args, ["toolId", "source", "name", "server", "nodeId", "args", "argsJson"]);
        var source = Text(args, "source")?.Trim();
        var name = Text(args, "name");
        var server = Text(args, "server");
        var node = Text(args, "nodeId");
        if (Text(args, "toolId") is string id && id.Length > 0)
        {
            if (id.StartsWith("builtin:", StringComparison.Ordinal))
            {
                source = "builtin";
                name = id[8..].Trim();
            }
            else if (
                id.StartsWith("node:", StringComparison.Ordinal)
                || id.StartsWith("mcp:", StringComparison.Ordinal)
            )
            {
                source = id[..id.IndexOf(':')];
                var rest = id[(source.Length + 1)..];
                var slash = source == "node" ? rest.LastIndexOf('/') : rest.IndexOf('/');
                if (slash <= 0 || slash == rest.Length - 1)
                    throw new InvalidDataException("Invalid toolId: " + id);
                name = rest[(slash + 1)..];
                if (source == "mcp")
                    server = rest[..slash];
                else
                    node = rest[..slash];
            }
            else
                throw new InvalidDataException("Unsupported toolId source: " + id);
        }
        if (source is not ("builtin" or "node" or "mcp") || string.IsNullOrEmpty(name))
            throw new InvalidDataException(
                "A tool call requires either toolId or a valid source and tool name."
            );
        var targetArgs = ObjectArg(args, "args", "argsJson", required: true)!;
        if (source == "mcp")
        {
            if (string.IsNullOrEmpty(server))
                throw new InvalidDataException("MCP calls require an explicit server.");
            return new(invocation, source, name, targetArgs, server);
        }
        if (name == "ctl" && source == "builtin")
            throw new InvalidDataException(
                "`ctl` is a command front end, not a concrete tool; run the command directly."
            );
        if (source == "node" && node?.Trim() == AgentStorePaths.Endpoint)
            return AgentFolderTool(invocation, name, targetArgs);
        var targetNode = TargetNode(node, currentNode);
        if (source == "node" && targetNode != "master")
        {
            if (PublishedPortTools.Owns(name) && providers?.SupportsPortPublishing(targetNode) != true)
                throw new InvalidDataException(PublishedPortTools.Unsupported);
            if (
                nodes is null
                || !Definitions(targetNode).Any(value => SessionWait.Text(value?["name"]) == name)
            )
                throw new InvalidDataException("Tool is not advertised by Node: " + name);
            return new(invocation, source, name, targetArgs, ExecutionNode: targetNode);
        }
        if (!entries.TryGetValue(name, out var registration))
            throw new InvalidDataException(UnknownTool(name));
        if (registration.Source != source)
            throw new InvalidDataException(
                $"Tool `{name}` is a {registration.Source} capability, not {source}."
            );
        if (source == "node")
            LocalNode(node);
        else if (node is not null)
            throw new InvalidDataException("Builtin tools do not support Node selection.");
        return new(
            invocation,
            source,
            name,
            targetArgs,
            ExecutionNode: source == "node" ? targetNode
                : name is "run_script" or "start_toolscript_run"
                    ? ToolScriptSourceNode(targetArgs, currentNode) ?? "master"
                : name == "artifact" && ArtifactFileSource(targetArgs)
                    ? ArtifactSourceNode(targetArgs, currentNode)
                : name is "send_file" or "image_write_to_file"
                    ? TargetNode(Text(targetArgs, "node"), currentNode)
                : "master"
        );
    }

    internal async Task<JsonNode?> ExecuteAsync(
        ResolvedTool resolved,
        SessionToolExecutor owner,
        CancellationToken cancellationToken,
        System.Diagnostics.Activity? span = null
    )
    {
        cancellationToken.ThrowIfCancellationRequested();
        var generation = owner.Hosted.McpGeneration;
        await owner.AuthorizeAsync(resolved, cancellationToken);
        cancellationToken.ThrowIfCancellationRequested();
        if (
            KnownSecretLabel is { } known
            && resolved
                is { Source: "node", Name: "write" or "edit" or "apply_patch" }
                    or {
                        Source: "builtin",
                        Name: "mcp_config"
                            or "write_memory"
                            or "edit_memory"
                            or "apply_patch_memory"
                    }
        )
            Foxwarm.Secrets.SecretMarkerGuard.Require(resolved.Args, known);
        owner.RecordAuthorizedArguments(span, resolved);
        var result =
            resolved.Project is { } project
                ? await project.ExecuteAsync(resolved, owner, cancellationToken)
            : resolved.Source == "mcp"
                ? await mcp.CallAsync(
                    resolved.Server!,
                    resolved.Name,
                    resolved.Args,
                    cancellationToken,
                    owner.Hosted,
                    generation
                )
            // Main runs the port tools for their target Node, over its tunnel service.
            : resolved is { Source: "node", AgentFolder: false } && Foxwarm.Previews.PreviewTools.Owns(resolved.Name)
                ? await Foxwarm.Previews.PreviewTools.ExecuteAsync(owner.Manager, resolved.Name, resolved.ExecutionNode, resolved.Args, cancellationToken)
            : resolved is { Source: "node", Name: "exec" }
            && providers?.IsProviderNode(resolved.ExecutionNode) == true
                ? await owner.ExecuteProviderExecAsync(resolved, cancellationToken)
            : resolved is { Source: "node", AgentFolder: true }
                ? await owner.ExecuteAgentFolderAsync(resolved.Name, resolved.Args, cancellationToken)
            : resolved.Source == "node" && resolved.ExecutionNode != "master"
                ? await WithAgentFolderHintAsync(
                    resolved,
                    owner.ExecutionNode,
                    ExecuteNodeAsync(
                        resolved.ExecutionNode,
                        resolved.Name,
                        resolved.Args,
                        owner.Hosted.Id,
                        owner.Hosted.Agent,
                        owner.ExecutionNode,
                        owner.ExecutionCwd,
                        owner.Programmatic,
                        cancellationToken,
                        owner.Hosted,
                        owner.RemoteResultMetadata(resolved),
                        owner.ScriptBudget
                    )
                )
            : await entries[resolved.Name].Execute(owner, resolved.Args, cancellationToken);
        if (resolved.Source == "mcp")
            Foxwarm.Telemetry.FoxwarmTraces.ObserveMcpResult(span, result);
        if (
            resolved is { Source: "node", Name: "exec" }
            && resolved.ExecutionNode != "master"
            && providers?.IsProviderNode(resolved.ExecutionNode) != true
        )
            owner.SettleRemoteExec(resolved);
        if (Redaction is { } redact)
            result = redact(result, owner.Hosted.Id);
        if (owner.Programmatic)
        {
            owner.ScriptBudget!.JsonValue(result);
            // Local files, and the Agent folder's, publish structured data; only directory
            // listings have a sole output field.
            if (
                resolved is { Source: "node", Name: "read" }
                && (resolved.ExecutionNode == "master" || resolved.AgentFolder)
                && result is JsonObject { Count: 1 } localRead
                && localRead["output"] is JsonValue output
                && output.TryGetValue<string>(out var listing)
            )
                return JsonValue.Create(listing);
            return result;
        }
        return await ToolOutputGuard.GuardAsync(
            result,
            text =>
                owner.SaveToolOutputAsync(
                    text,
                    // Project workers do not provide the permanent Node file-transfer service.
                    resolved.Project is null ? resolved.ExecutionNode : "master",
                    workspace(owner.Hosted),
                    cancellationToken
                ),
            owner.ToolScriptExecution
        );
    }

    internal static bool ArtifactFileSource(JsonObject args) =>
        SessionWait.Text(args["action"]) is "prepare" or "publish";

    internal static string ArtifactSourceNode(JsonObject args, string currentNode)
    {
        var node = Text(args, "node") ?? currentNode;
        if (
            !System.Text.RegularExpressions.Regex.IsMatch(
                node,
                @"^(?:[A-Za-z0-9._:-]{1,128}|[A-Za-z0-9][A-Za-z0-9._:-]{0,63}/[A-Za-z0-9][A-Za-z0-9._:-]{0,127})$"
            )
        )
            throw new InvalidDataException("Invalid source Node");
        return node;
    }

    internal static string? ToolScriptSourceNode(JsonObject args, string currentNode)
    {
        if (!string.IsNullOrWhiteSpace(Text(args, "code")))
        {
            if (args.ContainsKey("node"))
                throw new InvalidDataException("node applies only to filePath, not inline code.");
            return null;
        }
        return TargetNode(Text(args, "node"), currentNode);
    }

    internal static string TargetNode(string? node, string currentNode) =>
        string.IsNullOrWhiteSpace(node)
        || node.Trim().Equals("current", StringComparison.OrdinalIgnoreCase)
            ? SessionGoal.Trim(currentNode)
            : node.Trim();

    // The Agent folder's tools: the standard read, write and edit, whose filePath is a path of
    // the folder. The same in every profile.
    internal static JsonArray AgentFolderDefinitions()
    {
        var definitions = new JsonArray();
        foreach (var definition in WorkspaceTools.Definitions().OfType<JsonObject>())
        {
            if (SessionWait.Text(definition["name"]) is not ("read" or "write" or "edit"))
                continue;
            var copy = (JsonObject)definition.DeepClone();
            if (copy["parameters"]?["properties"]?["filePath"] is JsonObject filePath)
                filePath["description"] = "Path inside this Agent's folder: relative to it, or starting with `$fw_agentdir/`.";
            definitions.Add(copy);
        }
        return definitions;
    }

    internal JsonArray NodeDefinitions(string id, SessionOwner? owner = null) =>
        providers?.IsWorkspace(id) == true && (owner is null || AcpProjects?.GetValueOrDefault(id)?.Includes(owner) != true)
            ? throw new InvalidDataException("Editor workspace unavailable.")
        : id == AgentStorePaths.Endpoint ? AgentFolderDefinitions()
        : id == "master" && !MasterNode ? throw RuntimeCapabilities.MasterUnavailable()
        : id == "master"
            ? new JsonArray(
                entries
                    .Values.Where(entry => entry.Source == "node" && (entry.Available?.Invoke() ?? true))
                    .Select(entry => (JsonNode?)entry.Definition.DeepClone())
                    .ToArray()
            )
            : Definitions(id);

    internal JsonArray ProjectDefinitions()
    {
        var tools = new JsonArray(entries.Values.Where(entry => entry.Source == "node"
            && AcpAttachment.Supports(SessionWait.Text(entry.Definition["name"])!))
            .Select(entry => entry.Definition.DeepClone()).ToArray());
        tools.Add((JsonNode)new JsonObject
        {
            ["name"] = "get_default_cwd",
            ["description"] = "Get this Node's process working directory, used by exec when neither a command nor the session specifies one.",
            ["parameters"] = new JsonObject { ["type"] = "object", ["properties"] = new JsonObject(), ["required"] = new JsonArray() },
        });
        return tools;
    }

    private JsonArray Definitions(string id)
    {
        if (providers?.IsWorkspace(id) == true)
            return ProjectDefinitions();
        var definitions =
            providers?.Definitions(id)
            ?? (nodes ?? throw new InvalidDataException("Remote Nodes are unavailable.")).Definitions(id);
        // A Node offering the tunnel service has the port tools, which Main runs for it.
        if (
            providers?.Advertises(id, Foxwarm.Nodes.PortTunnelProtocol.Service, Foxwarm.Nodes.PortTunnelProtocol.Version)
            ?? nodes?.Services(Foxwarm.Nodes.PortTunnelProtocol.Service).Any(target => target.NodeId == id) == true
        )
        {
            // Main's own implementation replaces any same-named tool the Node declares.
            foreach (var declared in definitions.Where(value => Foxwarm.Previews.PreviewTools.Owns(SessionWait.Text(value?["name"]) ?? "")).ToArray())
                definitions.Remove(declared);
            foreach (var definition in Foxwarm.Previews.PreviewTools.Definitions())
                definitions.Add(definition?.DeepClone());
        }
        return definitions;
    }

    // Inside a tool call this is the call's one discovery of a Provider Node; its file or exec
    // target reuses that descriptor.
    internal Task RefreshNodeAsync(string id, CancellationToken token) =>
        providers?.RefreshForToolCallAsync(id, token) ?? Task.CompletedTask;

    internal async Task<ResolvedTool> ResolveAsync(
        string invocation,
        JsonObject args,
        string currentNode,
        CancellationToken token,
        SessionOwner? owner = null
    )
    {
        var (expanded, expandedArgs, _) = Unwrap(invocation, args);
        var resolvedArgs = args;
        args = expandedArgs;
        var resolvedInvocation = invocation;
        invocation = expanded;
        var target = currentNode;
        var toolId = Text(args, "toolId");
        var nodeCapability =
            invocation == "call_tool"
                ? toolId is { Length: > 0 }
                    ? toolId.StartsWith("node:", StringComparison.Ordinal)
                    : Text(args, "source")?.Trim() == "node"
                : !entries.TryGetValue(invocation, out var direct) || direct.Source == "node";
        if (invocation == "call_tool")
        {
            target = TargetNode(Text(args, "nodeId"), currentNode);
            if (
                Text(args, "toolId") is string id
                && id.StartsWith("node:", StringComparison.Ordinal)
                && id.LastIndexOf('/') > 5
            )
                target = id[5..id.LastIndexOf('/')];
        }
        if (nodeCapability && target is not ("master" or AgentStorePaths.Endpoint) && invocation != "ctl")
            await RefreshNodeAsync(target, token);
        var resolved = Route(Resolve(resolvedInvocation, resolvedArgs, currentNode), currentNode, resolvedInvocation, resolvedArgs);
        if (resolved is { Source: "builtin", Name: "copy_between_nodes" }
            && (providers?.IsWorkspace(Text(resolved.Args, "sourceNode")?.Trim() ?? "") == true
                || providers?.IsWorkspace(Text(resolved.Args, "targetNode")?.Trim() ?? "") == true))
            throw new InvalidDataException("Editor workspaces do not support Node transfers.");
        if (providers?.IsWorkspace(resolved.ExecutionNode) == true)
        {
            var project = AcpProjects?.GetValueOrDefault(resolved.ExecutionNode);
            if (owner is null || project is null)
                throw new InvalidDataException("Editor workspace offline. The operation was not started.");
            project.Require(owner, resolved);
            resolved = resolved with { Project = project };
        }
        else if (resolved.Source == "mcp" && EditorServer(resolved.Server!, owner) is { } editor)
        {
            editor.Require(owner!, resolved);
            resolved = resolved with { Project = editor, ExecutionNode = editor.Binding.NodeId };
        }
        RequireAvailable(resolved, currentNode, resolvedInvocation, resolvedArgs);
        return resolved;
    }

    /// <summary>
    /// Refuses a routed call this runtime can't run, before policy: a master target without
    /// master, and a configuration move without its documents. Pure, so an explanation reports
    /// the refusal dispatch would give.
    /// </summary>
    internal void RequireAvailable(ResolvedTool resolved, string currentNode, string invocation, JsonObject args)
    {
        // Check only the declared shape. Looking up a Session or invoking a handler
        // here would cross the policy boundary. Optional targets keep their defaults.
        if (resolved.Source == "builtin"
            && ToolAuthorizationPolicy.TargetResolvers.TryGetValue(resolved.Name, out var target)
            && entries[resolved.Name].Definition["parameters"]?["required"] is JsonArray required
            && required.Any(key => SessionWait.Text(key) == target.Argument)
            && string.IsNullOrWhiteSpace(SessionWait.Text(resolved.Args[target.Argument])))
            throw new InvalidDataException($"{target.Argument} must be a non-empty string.");
        if (MasterNode)
            return;
        var (expanded, expandedArgs, _) = Unwrap(invocation, args);
        if (TargetsMaster(resolved))
            throw currentNode == "master" && !NamesMaster(invocation, args, expanded, expandedArgs, resolved)
                ? RuntimeCapabilities.NoCurrentNode()
                : resolved is { Source: "builtin", Name: "node_bootstrap_info" or "node_create_auth_token" }
                    ? RuntimeCapabilities.NodeTokenFileUnavailable()
                : RuntimeCapabilities.MasterUnavailable(agentFolder: TargetsMasterNode(resolved));
        // A move from configuration needs what reading the value directly would: a master read
        // of the file holding it. Without master no tool reads the tenant documents.
        if (resolved is { Source: "builtin", Name: "add_secret" } && resolved.Args.ContainsKey("fromConfig"))
            throw new InvalidDataException(
                "fromConfig is not available on this server: no tool reads its configuration documents. Give the value with value or filePath."
            );
    }

    /// <summary>
    /// Where a resolved call goes without master: pure, so an explanation routes a probe as
    /// dispatch does. A Session without a Node reaches its Agent folder through
    /// <c>$fw_agentdir</c>, as on master; a configuration candidate is a file of the folder.
    /// </summary>
    internal ResolvedTool Route(ResolvedTool resolved, string currentNode, string invocation, JsonObject args)
    {
        var (expanded, expandedArgs, _) = Unwrap(invocation, args);
        if (
            !MasterNode
            && currentNode == "master"
            && resolved is { Source: "node", ExecutionNode: "master", AgentFolder: false, Name: "read" or "write" or "edit" }
            && !NamesMaster(invocation, args, expanded, expandedArgs, resolved)
            && FolderPaths(resolved) is { Count: > 0 } paths
            && paths.All(AgentFolderPaths.NamesFolder)
        )
            resolved = resolved with { ExecutionNode = AgentStorePaths.Endpoint, AgentFolder = true };
        // Without master, a configuration candidate is a file of the Agent's folder.
        if (
            !MasterNode
            && resolved is { Source: "builtin", Name: "set_config" or "explain_tool_authorization" }
            && resolved.Args.ContainsKey(resolved.Name == "set_config" ? "filePath" : "policyFilePath")
        )
            resolved = resolved with { AgentFolder = true };
        return resolved;
    }

    // Whether a call that targets master names it, rather than reaching it through the Session's
    // current Node. A Node tool names it only as a call_tool target; for a builtin, the call is
    // resolved again with another current Node, which is pure for builtins, and still targets
    // master only when an argument names it.
    private bool NamesMaster(
        string resolvedInvocation,
        JsonObject resolvedArgs,
        string invocation,
        JsonObject args,
        ResolvedTool resolved
    )
    {
        if (resolved.Source == "node")
            return invocation == "call_tool"
                && (
                    Text(args, "toolId") is { } id && id.StartsWith("node:master/", StringComparison.Ordinal)
                    || TargetNode(Text(args, "nodeId"), "") == "master"
                );
        if (resolved.Source != "builtin")
            return true;
        try
        {
            return TargetsMaster(Resolve(resolvedInvocation, resolvedArgs, "\u0000current"));
        }
        catch (InvalidDataException)
        {
            return true;
        }
    }

    // Whether a resolved call reads, writes or runs anything on master: its Node is master, or it
    // is a builtin that reads or writes a Main-local file it is given.
    internal static bool TargetsMaster(ResolvedTool resolved)
    {
        if (TargetsMasterNode(resolved))
            return true;
        if (resolved.Source != "builtin")
            return false;
        var args = resolved.Args;
        return resolved.Name switch
        {
            // Main-local files: the candidate of set_config and explain, and the new owner-only
            // token files of node_bootstrap_info and, without another Node to write to,
            // node_create_auth_token.
            "set_config" => !resolved.AgentFolder && args.ContainsKey("filePath"),
            "node_bootstrap_info" => args.ContainsKey("filePath"),
            "node_create_auth_token" => args.ContainsKey("filePath")
                && (!args.ContainsKey("destinationNode") || Text(args, "destinationNode") == "master"),
            "explain_tool_authorization" => !resolved.AgentFolder && args.ContainsKey("policyFilePath"),
            _ => false,
        };
    }

    // Whether a resolved call's Node is master: a Node tool there, a builtin whose Node endpoints
    // include it, or a ToolScript file there.
    private static bool TargetsMasterNode(ResolvedTool resolved)
    {
        if (resolved.Source == "node")
            return resolved.ExecutionNode == "master";
        if (resolved.Source != "builtin")
            return false;
        return ToolAuthorizationNodeEffects.Resolve("builtin", resolved.Name, resolved.ExecutionNode, resolved.Args)
                is { } endpoints
            && endpoints.Contains("master")
            || resolved.Name is "run_script" or "start_toolscript_run"
                && ToolScriptSourceNode(resolved.Args, resolved.ExecutionNode) == "master";
    }

    // Without master, `$fw_agentdir` in a read on the current Node is that Node's directory, not
    // the Agent's folder; a missing file there says where the folder is. A Provider Node has no such
    // directory and refuses the variable, which a direct read reports only as an invalid path.
    private async Task<JsonNode?> WithAgentFolderHintAsync(ResolvedTool resolved, string currentNode, Task<JsonNode?> call)
    {
        if (
            MasterNode
            || resolved.Name != "read"
            || resolved.ExecutionNode != currentNode
            || !AgentFolderPaths.NamesFolder(Text(resolved.Args, "filePath"))
        )
            return await call;
        var hint = RuntimeCapabilities.AgentFolderReadHint(resolved.ExecutionNode);
        var refused = TargetFileContent.FolderVariablesUnavailable + " " + hint;
        var provider = providers?.IsProviderNode(resolved.ExecutionNode) == true;
        try
        {
            var result = await call;
            return provider && SessionWait.Text((result as JsonObject)?["error"]) == "Invalid path."
                ? ToolFailure.Result(refused)
                : result;
        }
        catch (ArgumentException) when (provider)
        {
            throw new ArgumentException(refused);
        }
        catch (Exception error) when (NodeConnectionHub.MissingFileWithHint(error, hint) is { } hinted)
        {
            throw hinted;
        }
    }

    private Task<JsonNode?> ExecuteNodeAsync(
        string node,
        string name,
        JsonObject args,
        string sessionId,
        string agent,
        string currentNode,
        string? cwd,
        bool programmatic,
        CancellationToken token,
        SessionOwner owner,
        Action<JsonNode?>? metadata,
        Foxwarm.ToolScript.ToolScriptDataBudget? budget
    ) =>
        providers is not null
            ? providers.ExecuteAsync(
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
                metadata,
                budget
            )
            : (
                nodes ?? throw new InvalidOperationException("Remote Nodes are unavailable.")
            ).ExecuteAsync(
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
                metadata
            );

    // The Agent-folder file tools: read, write and edit, on master's file tools over Agent
    // folders and on the Agent store without master.
    private ResolvedTool AgentFolderTool(string invocation, string name, JsonObject args)
    {
        if (name is not ("read" or "write" or "edit"))
            throw new InvalidDataException("Tool is not advertised by Node: " + name);
        return new(
            invocation,
            "node",
            name,
            args,
            ExecutionNode: MasterNode ? "master" : AgentStorePaths.Endpoint
        )
        {
            AgentFolder = true,
        };
    }

    // The paths a Node file call names: its filePath, or the files of its patch.
    private static IReadOnlyList<string?> FolderPaths(ResolvedTool resolved)
    {
        if (resolved.Name == "edit" && resolved.Args.ContainsKey("apply_patch"))
            try
            {
                return WorkspacePatch
                    .Parse(Text(resolved.Args, "apply_patch") ?? "")
                    .Select(operation => (string?)operation.Path)
                    .ToArray();
            }
            catch (InvalidDataException)
            {
                return [];
            }
        return [Text(resolved.Args, "filePath")];
    }

    internal static void LocalNode(string? node)
    {
        if (
            node is null
            || string.IsNullOrWhiteSpace(node)
            || node.Trim().Equals("current", StringComparison.OrdinalIgnoreCase)
            || node.Trim() == "master"
        )
            return;
        throw new InvalidDataException("Node is not available: " + node);
    }

    internal static void Keys(JsonObject args, IEnumerable<string> allowed)
    {
        if (args.Any(pair => !allowed.Contains(pair.Key, StringComparer.Ordinal)))
            throw new InvalidDataException("Unsupported tool argument.");
    }

    internal static string? Text(JsonObject args, string key) =>
        args[key] is null
            ? null
            : SessionWait.Text(args[key])
                ?? throw new InvalidDataException(key + " must be a string.");

    internal static JsonObject? ObjectArg(
        JsonObject args,
        string key,
        string fallback,
        bool required = false
    )
    {
        if (args[key] is JsonObject primary)
            return (JsonObject)primary.DeepClone();
        if (args.ContainsKey(fallback))
        {
            var value = JsonNode.Parse(
                Text(args, fallback)
                    ?? throw new InvalidDataException(fallback + " must be a JSON object string.")
            );
            return value is JsonObject obj
                ? obj
                : throw new InvalidDataException(fallback + " must parse as a JSON object.");
        }
        if (args.ContainsKey(key) || required)
            throw new InvalidDataException(
                key + " must be a JSON object, or provide " + fallback + "."
            );
        return null;
    }
}
