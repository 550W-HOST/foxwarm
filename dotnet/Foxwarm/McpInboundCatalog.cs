using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm;

internal sealed partial class McpInboundCatalog
{
    private readonly McpClient mcp;
    internal Foxwarm.Channels.ChannelRegistry ChannelRegistry { get; }
    private readonly NodeConnectionHub nodes;
    private readonly McpExternalAuthorization authorization;
    private readonly McpInboundSessions sessions;
    private readonly McpInboundNodes externalNodes;
    private readonly SessionManager manager;
    private static readonly JsonArray wrappers = LoadWrappers();

    internal McpInboundCatalog(SessionManager manager)
    {
        this.manager = manager;
        mcp = manager.OutboundMcp;
        ChannelRegistry = manager.ChannelRegistry;
        nodes = manager.Nodes;
        authorization = new(manager.Authorization, manager.ToolWorkspace, manager.StateDirectory, nodes.Registry);
        sessions = new(new SessionRuntime(manager), authorization);
        externalNodes = new(nodes, authorization);
    }

    private static JsonArray LoadWrappers()
    {
        using var stream = typeof(McpInboundCatalog).Assembly.GetManifestResourceStream(
            "Foxwarm.McpInboundTools.json"
        )!;
        using var reader = new StreamReader(stream);
        return JsonNode.Parse(reader.ReadToEnd())!.AsArray();
    }

    internal JsonArray Tools(McpExternalContext context)
    {
        context.Require();
        return (JsonArray)wrappers.DeepClone();
    }

    internal async Task ReleaseAsync(McpExternalContext context, string[] usedNodes)
    {
        await Task.WhenAll(
            nodes.ReleaseExternalAsync(context, usedNodes),
            mcp.ReleaseExternalAsync(context)
        );
    }

    internal static JsonObject Error(string text) =>
        new()
        {
            ["isError"] = true,
            ["content"] = new JsonArray(new JsonObject { ["type"] = "text", ["text"] = text }),
        };

    internal static JsonObject Result(JsonNode? value)
    {
        if (value is JsonObject obj && obj["content"] is JsonArray)
            return obj;
        var result = new JsonObject
        {
            ["content"] = new JsonArray(
                new JsonObject
                {
                    ["type"] = "text",
                    ["text"] = value is null
                        ? "null"
                        : SessionWait.Text(value) ?? value.ToJsonText(),
                }
            ),
        };
        if (value is JsonObject structured)
            result["structuredContent"] = structured.DeepClone();
        return result;
    }

    private static void Keys(JsonObject args, params string[] keys)
    {
        if (args.Any(pair => !keys.Contains(pair.Key, StringComparer.Ordinal)))
            throw new McpInboundSafeException("Invalid tool arguments.");
    }

    private static string? Text(JsonObject args, string key, bool required = false)
    {
        if (!args.ContainsKey(key) && !required)
            return null;
        return SessionWait.Text(args[key])
            ?? throw new McpInboundSafeException("Invalid tool arguments.");
    }

    private static int? Integer(JsonObject args, string key, int minimum, int maximum)
    {
        if (!args.ContainsKey(key))
            return null;
        var number = SessionWait.Number(args[key]);
        if (
            number is null
            || !double.IsFinite(number.Value)
            || number != Math.Truncate(number.Value)
            || number < minimum
            || number > maximum
        )
            throw new McpInboundSafeException("Invalid tool arguments.");
        return (int)number.Value;
    }

    private static long? Offset(JsonObject args, bool nonnegative)
    {
        if (!args.ContainsKey("start"))
            return null;
        var number = SessionWait.Number(args["start"]);
        if (
            number is null
            || !double.IsFinite(number.Value)
            || number != Math.Truncate(number.Value)
            || Math.Abs(number.Value) > 9007199254740991
            || nonnegative && number < 0
        )
            throw new McpInboundSafeException("Invalid Session action arguments.");
        return (long)number.Value;
    }

    private static bool? Boolean(JsonObject args, string key)
    {
        if (!args.ContainsKey(key))
            return null;
        return args[key] is JsonValue scalar && scalar.TryGetValue<bool>(out var flag)
            ? flag
            : throw new McpInboundSafeException("Invalid tool arguments.");
    }

    internal async Task<JsonObject> CallAsync(
        McpExternalContext context,
        string name,
        JsonObject args,
        CancellationToken token
    )
    {
        try
        {
            context.Require();
            JsonNode? result;
            switch (name)
            {
                case "ctl":
                    return await CtlAsync(context, args, token);
                case "foxwarm_discover":
                    return await DiscoverAsync(context, args, token);
                case "foxwarm_call":
                {
                    var started = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                    JsonObject? called = null;
                    (string Id, string RunAs)? grant = null;
                    try
                    {
                        Keys(args, "toolId", "args");
                        var toolId = Text(args, "toolId", true)!;
                        var callArgs = !args.ContainsKey("args")
                            ? new JsonObject()
                            : args["args"] as JsonObject
                                ?? throw new McpInboundSafeException("Invalid tool call arguments.");
                        var (source, scope, tool, valid) = ToolIdParts(toolId);
                        if (!valid)
                            throw new McpInboundSafeException("Invalid tool ID.");
                        return called = await CallConcreteAsync(
                            context,
                            source!,
                            scope,
                            tool,
                            callArgs,
                            token,
                            (id, runAs) => grant = (id, runAs)
                        );
                    }
                    finally
                    {
                        if (args["toolId"] is JsonValue value && value.TryGetValue<string>(out var recorded))
                        {
                            var (source, scope, tool, _) = ToolIdParts(recorded);
                            RecordExternal(
                                context,
                                source,
                                scope,
                                tool,
                                args["args"] as JsonObject ?? new JsonObject(),
                                started,
                                called,
                                grant
                            );
                        }
                    }
                }
                case "foxwarm_node":
                    var action = Text(args, "action", true)!;
                    if (action == "list")
                        Keys(args, "action", "query", "availability");
                    else
                        Keys(args, "action", "nodeId");
                    var filter = new NodeListFilter(Text(args, "query"), Text(args, "availability"));
                    if (action is not ("list" or "status" or "select") || !filter.Valid)
                        throw new McpInboundSafeException("Invalid Node action arguments.");
                    result = await externalNodes.ActionAsync(
                        context,
                        action,
                        Text(args, "nodeId"),
                        filter,
                        token
                    );
                    break;
                case "foxwarm_exec_result":
                    Keys(args, "execId", "limit");
                    var id = Text(args, "execId");
                    if (id == "")
                        throw new McpInboundSafeException("Invalid execution result arguments.");
                    result = await externalNodes.ResultAsync(
                        context,
                        id,
                        Integer(args, "limit", 1, 20) ?? 5,
                        token
                    );
                    break;
                case "foxwarm_session":
                    result = await SessionAsync(context, args, token);
                    break;
                default:
                    return Error("Tool is not available.");
            }
            context.Require();
            return Result(result);
        }
        catch (McpInboundSafeException error)
        {
            return Error(error.Message);
        }
        catch (ToolAuthorizationUnavailableException)
        {
            return Error("Tool policy is unavailable; operation failed closed.");
        }
        catch (OperationCanceledException)
        {
            return Error(
                "Tool call was cancelled; its outcome may be unknown. Do not retry automatically."
            );
        }
        catch
        {
            return Error(
                "Tool operation failed; its outcome may be unknown. Do not retry automatically."
            );
        }
    }

    private async Task<JsonObject> SessionAsync(
        McpExternalContext context,
        JsonObject args,
        CancellationToken token
    )
    {
        var action = Text(args, "action", true);
        if (action == "list")
        {
            Keys(args, "action", "start", "count");
            return await sessions.ListAsync(
                context,
                Offset(args, true) ?? 0,
                Integer(args, "count", 1, 50) ?? 20,
                token
            );
        }
        if (action == "read")
        {
            Keys(
                args,
                "action",
                "sessionId",
                "start",
                "before",
                "count",
                "historyVersion",
                "parts",
                "previewLength",
                "contentFilter",
                "includeRegex",
                "excludeRegex",
                "toolDetail"
            );
            return await sessions.ReadAsync(context, Text(args, "sessionId", true)!, args, token);
        }
        if (action != "send")
            throw new McpInboundSafeException("Invalid Session action arguments.");
        Keys(args, "action", "sessionId", "message", "allowReply", "reply");
        var allowReply = Boolean(args, "allowReply");
        var legacy = Boolean(args, "reply");
        if (allowReply is not null && legacy is not null && allowReply != legacy)
            throw new McpInboundSafeException(
                "allowReply and legacy reply must agree when both are provided."
            );
        return await sessions.SendAsync(
            context,
            Text(args, "sessionId", true)!,
            Text(args, "message", true)!,
            allowReply ?? legacy ?? false,
            token
        );
    }

    // Inbound MCP calls never reach a Session Archive, so their activity is recorded directly.
    // A call that ended in an exception is recorded as an error with no further detail.
    private void RecordExternal(
        McpExternalContext context,
        string? source,
        string? scope,
        string tool,
        JsonObject callArgs,
        long started,
        JsonObject? result,
        (string Id, string RunAs)? grant
    )
    {
        try
        {
            var failed = result is null || result["isError"]?.GetValue<bool>() == true;
            var target = new JsonObject { ["name"] = tool };
            var runId = SessionWait.Text(result?["structuredContent"]?["runId"]);
            if (source == "builtin" && ExternalSkillRun(tool))
            {
                target["grantId"] = grant?.Id ?? SessionWait.Text(callArgs["grant"]);
                target["runAs"] = grant?.RunAs;
                target["requester"] = SkillRunRequester.For(context).ToJson();
            }
            if (source is not null)
                target["source"] = source;
            if (source == "mcp" && scope is not null)
                target["server"] = scope;
            if (source == "node" && scope is not null)
                target["node"] = scope;
            if (
                callArgs["action"] is JsonValue actionValue
                && actionValue.TryGetValue<string>(out var action)
                && action is { Length: > 0 and <= 40 }
            )
                target["action"] = action;
            manager.Activity.RecordDirect(() =>
                ArchiveToolEffects.FromDirectCall(
                    null,
                    null,
                    "external-mcp",
                    started,
                    target,
                    tool,
                    null,
                    failed
                        ? ToolFailure.Result("The external call failed.", "external_call_failed")
                        : new JsonObject(),
                    SessionToolExecutor.ActivitySummary(manager, tool, callArgs, null),
                    new(
                        0,
                        "mcp-client",
                        context.ExternalId,
                        source == "builtin" && ExternalSkillRun(tool) ? context.Id : null
                    ),
                    runId
                )
            );
        }
        catch (Exception)
        {
            // Activity is presentation; it never changes the call's result.
        }
    }

    // A tool ID as foxwarm_call reads it: pairing and granted skill builtins, or source:scope/name split
    // at the first slash. An invalid ID is still split as far as it goes, for its activity record.
    private static (string? Source, string? Scope, string Name, bool Valid) ToolIdParts(string id)
    {
        var colon = id.IndexOf(':');
        var slash = id.IndexOf('/', colon + 1);
        var source = colon > 0 ? id[..colon] : null;
        var scope = colon > 0 && slash > colon ? id[(colon + 1)..slash] : null;
        var name =
            slash > 0 ? id[(slash + 1)..]
            : colon > 0 ? id[(colon + 1)..]
            : id;
        var valid =
            id is "builtin:node_pair_list" or "builtin:node_pair_approve"
            || source == "builtin" && scope is null && ExternalSkillRun(name)
            || colon > 0 && slash > colon + 1 && slash < id.Length - 1;
        return (source, scope, name, valid);
    }

    // One concrete tool call by `ctl` and its activity record, as for foxwarm_call.
    private async Task<JsonObject> CallRecordedAsync(
        McpExternalContext context,
        string source,
        string? scope,
        string name,
        JsonObject callArgs,
        CancellationToken token
    )
    {
        var started = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        JsonObject? called = null;
        (string Id, string RunAs)? grant = null;
        try
        {
            return called = await CallConcreteAsync(
                context,
                source,
                scope,
                name,
                callArgs,
                token,
                (id, runAs) => grant = (id, runAs)
            );
        }
        finally
        {
            RecordExternal(context, source, scope, name, callArgs, started, called, grant);
        }
    }

    private async Task<JsonObject> CallConcreteAsync(
        McpExternalContext context,
        string source,
        string? scope,
        string name,
        JsonObject callArgs,
        CancellationToken token,
        Action<string, string> recordGrant
    )
    {
        if (source == "builtin" && scope is null && ExternalSkillRun(name))
        {
            var granted = await CallExternalSkillRunAsync(
                context,
                name,
                callArgs,
                token,
                recordGrant
            );
            context.Require();
            var reply = Result(granted);
            if (granted.ContainsKey("error"))
                reply["isError"] = true;
            return reply;
        }
        if (source == "builtin" && scope is null && name is "node_pair_list" or "node_pair_approve")
            return Result(await PairAsync(context, name, callArgs, token));
        if (scope is null)
            throw new McpInboundSafeException("Invalid tool ID.");
        if (source == "mcp")
            return await mcp.CallExternalAsync(
                context,
                authorization,
                scope,
                name,
                callArgs,
                token
            );
        if (source == "node")
            return Result(await externalNodes.CallAsync(context, scope, name, callArgs, token));
        throw new McpInboundSafeException("Tool source is not available on this inbound endpoint.");
    }

    private async Task<JsonNode?> PairAsync(
        McpExternalContext context,
        string name,
        JsonObject args,
        CancellationToken token
    )
    {
        Keys(args, name == "node_pair_list" ? [] : ["pendingId", "nodeId"]);
        if (name == "node_pair_approve")
        {
            if (
                Text(args, "pendingId", true) is not { Length: > 0 } pending
                || string.IsNullOrWhiteSpace(pending)
                || Encoding.UTF8.GetByteCount(pending) > 256
                || args.ContainsKey("nodeId")
                    && (
                        Text(args, "nodeId") is not { Length: > 0 } node
                        || string.IsNullOrWhiteSpace(node)
                        || Encoding.UTF8.GetByteCount(node) > 128
                    )
            )
                throw new McpInboundSafeException("Invalid pairing arguments.");
        }
        var permission = authorization.Request(context, "builtin", name, args);
        await authorization.RequireAsync(context, permission, token);
        if (name == "node_pair_list")
            return new JsonObject { ["requests"] = nodes.ListPending() };
        var result = await nodes.ApproveAsync(
            Text(args, "pendingId", true)!,
            Text(args, "nodeId"),
            () =>
            {
                token.ThrowIfCancellationRequested();
                authorization.Require(context, permission);
            }
        );
        result.Remove("authToken");
        return result;
    }

    // The tools this connection may discover: pairing and granted skill builtins its policy may allow,
    // tools of its outbound MCP servers and of its Nodes. TotalKnown is false when an MCP
    // server could not be listed.
    private async Task<(
        List<(string Source, string Scope, JsonObject Tool)> Tools,
        bool TotalKnown
    )> CollectAsync(
        McpExternalContext context,
        string[] sources,
        string? serverFilter,
        string? nodeFilter,
        CancellationToken token
    )
    {
        var tools = new List<(string Source, string Scope, JsonObject Tool)>();
        var totalKnown = true;
        if (sources.Contains("builtin"))
            foreach (
                var definition in NodeToolDefinitions
                    .All()
                    .OfType<JsonObject>()
                    .Where(tool =>
                        SessionWait.Text(tool["name"]) is "node_pair_list" or "node_pair_approve"
                    )
            )
            {
                var name = SessionWait.Text(definition["name"])!;
                if (
                    authorization.Visible(
                        context,
                        authorization.Request(context, "builtin", name, new())
                    )
                )
                    tools.Add(("builtin", "", definition));
            }
        if (
            sources.Contains("builtin")
            && ExternalSkillRunVisible(context, await manager.Authorization.LoadAsync(token))
        )
            foreach (var definition in ToolScriptToolDefinitions.Definitions().OfType<JsonObject>())
                if (
                    SessionWait.Text(definition["name"]) is { } capability
                    && ExternalSkillRun(capability)
                )
                    tools.Add(("builtin", "", ExternalSkillDefinition(capability, definition)));
        if (sources.Contains("mcp"))
            foreach (
                var server in mcp.ExternalServers()
                    .Where(server => string.IsNullOrEmpty(serverFilter) || server == serverFilter)
            )
            {
                token.ThrowIfCancellationRequested();
                try
                {
                    foreach (
                        var tool in await mcp.ListExternalToolsAsync(
                            context,
                            authorization,
                            server,
                            token
                        )
                    )
                        tools.Add(("mcp", server, tool));
                }
                catch (ToolAuthorizationUnavailableException)
                {
                    throw;
                }
                catch
                {
                    context.Require();
                    totalKnown = false;
                }
            }
        if (sources.Contains("node"))
            foreach (
                var tool in externalNodes
                    .Tools(context)
                    .Where(tool =>
                        string.IsNullOrEmpty(nodeFilter)
                        || SessionWait.Text(tool["nodeId"]) == nodeFilter
                    )
            )
                tools.Add(("node", SessionWait.Text(tool["nodeId"])!, tool));
        return (tools, totalKnown);
    }

    // foxwarm_discover and, with commands, `ctl tool search`. The command form lists the
    // builtins as their external commands and shows schemas only when asked; the
    // wrapper keeps its tool IDs and default schemas.
    private async Task<JsonObject> DiscoverAsync(
        McpExternalContext context,
        JsonObject args,
        CancellationToken token,
        bool commands = false
    )
    {
        Keys(args, "query", "sources", "nodeId", "server", "limit", "includeSchema");
        var query = Text(args, "query") ?? "";
        var nodeFilter = Text(args, "nodeId");
        var serverFilter = Text(args, "server");
        var limit = Integer(args, "limit", 1, 50) ?? 5;
        var includeSchema = Boolean(args, "includeSchema") ?? !commands;
        var sources = new[] { "mcp", "node", "builtin" };
        if (args.ContainsKey("sources"))
        {
            if (
                args["sources"] is not JsonArray list
                || list.Any(value => SessionWait.Text(value) is not ("mcp" or "node" or "builtin"))
            )
                throw new McpInboundSafeException("Invalid discovery arguments.");
            sources = list.Select(value => SessionWait.Text(value)!).ToArray();
            if (sources.Distinct().Count() != sources.Length)
                throw new McpInboundSafeException("Invalid discovery arguments.");
        }
        var (found, totalKnown) = await CollectAsync(
            context,
            sources,
            serverFilter,
            nodeFilter,
            token
        );
        var collected = new List<(SearchTool Entry, JsonObject Tool)>();
        foreach (var (source, scope, tool) in found)
        {
            var name = SessionWait.Text(tool["name"])!;
            var description = SessionWait.Text(tool["description"]) ?? "";
            var schema = tool["inputSchema"] ?? tool["parameters"];
            if (commands && source == "builtin")
            {
                foreach (var (command, commandScore) in UnifiedTools.CommandMatches(query, name, Ingress))
                    collected.Add(
                        (
                            new(
                                source,
                                name,
                                description,
                                schema,
                                null,
                                false,
                                commandScore,
                                Kind: SearchKinds.Command,
                                Command: command
                            ),
                            tool
                        )
                    );
                continue;
            }
            var score = UnifiedTools.Score(
                query,
                [name],
                source == "builtin" ? [description] : [description, scope]
            );
            if (score >= 0)
                collected.Add(
                    (
                        new(
                            source,
                            name,
                            description,
                            schema,
                            source == "builtin" ? null : scope,
                            false,
                            score
                        ),
                        tool
                    )
                );
        }
        var order = UnifiedTools.Rank(collected.Select(item => item.Entry)).ToList();
        var sorted = collected
            .OrderBy(item => order.IndexOf(item.Entry))
            .Take(limit);
        var tools = new JsonArray();
        var entries = new List<SearchTool>();
        const int maxTextBytes = 16 * 1024;
        var size = 1024 + 2 * maxTextBytes;
        var schemaOmitted = false;
        foreach (var (entry, source) in sorted)
        {
            var tool = new JsonObject
            {
                ["toolId"] = entry.Source + ":" + (entry.Source == "builtin" ? "" : entry.Scope + "/") + entry.Name,
                ["source"] = entry.Source,
                ["name"] = entry.Name,
                ["description"] = entry.Description,
            };
            if (entry.Source != "builtin")
                tool[entry.Source == "node" ? "nodeId" : "server"] = entry.Scope;
            if (commands)
                UnifiedTools.Describe(tool, entry, Ingress);
            if (includeSchema)
            {
                tool["inputSchema"] = entry.Schema?.DeepClone();
                if (entry.Source == "mcp" && source["annotations"] is not null)
                    tool["annotations"] = source["annotations"]!.DeepClone();
            }
            var cost = Encoding.UTF8.GetByteCount(tool.ToJsonText());
            if (cost + size > 512 * 1024 && includeSchema)
            {
                tool.Remove("inputSchema");
                tool.Remove("annotations");
                tool["schemaOmitted"] = true;
                schemaOmitted = true;
                cost = Encoding.UTF8.GetByteCount(tool.ToJsonText());
            }
            if (cost + size > 512 * 1024)
                break;
            tools.Add(tool);
            entries.Add(entry);
            size += cost;
        }
        context.Require();
        var truncated = tools.Count < collected.Count;
        string text;
        if (commands)
        {
            var warnings = totalKnown
                ? new List<string>()
                : ["Some MCP servers could not be searched; results cover the reachable ones."];
            text = UnifiedTools.RenderExternal(entries, collected.Count, warnings, includeSchema);
        }
        else
        {
            var builder = new StringBuilder(
                $"Showing {tools.Count} of {collected.Count} matching available tools{(totalKnown ? "" : " from reachable servers")}{(truncated ? " (truncated)" : "")}."
            );
            var textBytes = Encoding.UTF8.GetByteCount(builder.ToString()) + 256;
            var textCount = 0;
            foreach (var tool in tools.OfType<JsonObject>())
            {
                var line = "\n- " + tool["toolId"]!.ToJsonText();
                var bytes = Encoding.UTF8.GetByteCount(line);
                if (textBytes + bytes > maxTextBytes)
                    break;
                builder.Append(line);
                textBytes += bytes;
                textCount++;
            }
            if (textCount < tools.Count)
                builder.Append("\nAdditional returned tool IDs are available in structuredContent.tools.");
            text = builder.ToString();
        }
        return new JsonObject
        {
            ["content"] = new JsonArray(
                new JsonObject { ["type"] = "text", ["text"] = text }
            ),
            ["structuredContent"] = new JsonObject
            {
                ["tools"] = tools,
                ["returned"] = tools.Count,
                ["total"] = collected.Count,
                ["totalKnown"] = totalKnown,
                ["truncated"] = truncated,
                ["schemaOmitted"] = schemaOmitted,
            },
        };
    }

    // `tool call <tool-id> --help` for this connection: the description and arguments of a
    // tool it may discover, or the command that runs a builtin.
    private async Task<JsonObject> ToolHelpAsync(
        McpExternalContext context,
        CtlDescription target,
        CancellationToken token
    )
    {
        var (found, _) = await CollectAsync(
            context,
            [target.Source],
            target.Source == "mcp" ? target.Server : null,
            target.Source == "node" ? target.Node : null,
            token
        );
        var match = found.FirstOrDefault(item =>
            item.Source == target.Source
            && SessionWait.Text(item.Tool["name"]) == target.Name
            && (target.Source == "builtin" || item.Scope == (target.Source == "mcp" ? target.Server : target.Node))
        );
        context.Require();
        if (match.Tool is null)
            return Error("Unknown tool. Find tools with `tool search`.");
        if (match.Source == "builtin")
        {
            var lines = CtlRegistry
                .ForTarget("builtin", target.Name, Ingress)
                .Select(command => CtlHelp.Synopsis(command, compact: true, Ingress) + " — " + command.Summary)
                .ToArray();
            if (lines.Length > 0)
                return Result(
                    JsonValue.Create(
                        "Run it with "
                            + (lines.Length == 1 ? "this command" : "these commands")
                            + ":\n\n"
                            + string.Join('\n', lines)
                            + "\n\nAdd --help to a command for its arguments."
                    )
                );
        }
        var schema = match.Tool["inputSchema"] ?? match.Tool["parameters"];
        var tool = new JsonObject
        {
            ["toolId"] = match.Source + ":" + (match.Source == "builtin" ? "" : match.Scope + "/") + target.Name,
            ["source"] = match.Source,
            ["name"] = target.Name,
            ["description"] = SessionWait.Text(match.Tool["description"]) ?? "",
        };
        if (match.Source != "builtin")
            tool[match.Source == "node" ? "nodeId" : "server"] = match.Scope;
        if (schema is not null)
            tool["inputSchema"] = schema.DeepClone();
        return new JsonObject
        {
            ["content"] = new JsonArray(
                new JsonObject
                {
                    ["type"] = "text",
                    ["text"] = UnifiedTools.ToolHelp(
                        match.Source,
                        target.Name,
                        match.Source == "builtin" ? null : match.Scope,
                        SessionWait.Text(match.Tool["description"]) ?? "",
                        schema,
                        match.Tool["outputSchema"],
                        Ingress
                    ),
                }
            ),
            ["structuredContent"] = new JsonObject { ["tool"] = tool },
        };
    }
}
