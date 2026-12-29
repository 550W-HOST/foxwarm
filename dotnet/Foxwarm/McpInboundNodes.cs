using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm;

internal sealed class McpInboundNodes(
    NodeConnectionHub nodes,
    McpExternalAuthorization authorization
)
{
    private const string ExternalPathDescription =
        "Path on this Node. Relative paths use this external connection's working directory when this Node is selected, otherwise the Node process working directory. Absolute and ~/ paths are accepted. Agent directories and $fw_agentdir/$fw_tmp path variables are unavailable.";

    private static readonly string[] supported = ["read", "write", "edit", "exec"];

    private static IReadOnlyList<AuthorizationPath> Paths(string node, string name, JsonObject args)
    {
        var records = new List<AuthorizationPath>();
        void Add(string key, string? value)
        {
            if (!string.IsNullOrEmpty(value))
                records.Add(new(key, value, null, node));
        }
        if (name is "read" or "write" or "edit")
            Add("filePath", SessionWait.Text(args["filePath"]));
        if (name == "exec")
            Add("cwd", SessionWait.Text(args["cwd"]));
        if (name == "edit" && args.ContainsKey("apply_patch"))
        {
            if (SessionWait.Text(args["apply_patch"]) is not string input)
                throw new McpInboundSafeException(
                    "apply_patch requires an input string. No call was sent."
                );
            try
            {
                foreach (var operation in WorkspacePatch.Parse(input))
                    Add("apply_patch", operation.Path);
            }
            catch (Exception error) when (error is InvalidDataException)
            {
                throw new McpInboundSafeException(
                    "Invalid apply_patch input. Check the patch envelope and file sections. No call was sent."
                );
            }
        }
        return records;
    }

    private ToolAuthorizationRequest Permission(
        McpExternalContext context,
        string node,
        string name,
        JsonObject args
    ) =>
        authorization.Request(
            context,
            "node",
            name,
            args,
            node: node,
            paths: Paths(node, name, args)
        );

    // The exec a record stands for: its paths as they were authorized, against today's directories.
    private Task<ToolAuthorizationRequest> ResultPermissionAsync(
        McpExternalContext context,
        ExternalExecOwnership.Record record,
        CancellationToken token
    )
    {
        var permission = Permission(context, record.Node, "exec", record.Args);
        if (record.Authorized is { } authorized)
            permission = permission with { Paths = authorized.Paths, NodePaths = authorized.NodePaths };
        return authorization.ResolvePathsAsync(nodes, permission, null, token);
    }

    internal IReadOnlyList<JsonObject> Tools(McpExternalContext context, NodeListFilter filter = default)
    {
        context.Require();
        var result = new List<JsonObject>();
        foreach (var row in nodes.List().OfType<JsonObject>().Take(100))
        {
            var node = SessionWait.Text(row["id"])!;
            if (!nodes.SupportsExternal(node))
                continue;
            foreach (var tool in nodes.DiscoveredDefinitions(node).OfType<JsonObject>().Take(200))
            {
                var name = SessionWait.Text(tool["name"])!;
                if (
                    !supported.Contains(name)
                    || !authorization.Visible(context, Permission(context, node, name, new()))
                )
                    continue;
                if (!filter.Matches(row))
                    break;
                var description = SessionWait.Text(tool["description"]) ?? "";
                var descriptor = new JsonObject
                {
                    ["nodeId"] = node,
                    ["name"] = name,
                    ["description"] = description[..Math.Min(description.Length, 2000)],
                };
                if (
                    tool["parameters"] is JsonObject schema
                    && Encoding.UTF8.GetByteCount(schema.ToJsonText()) <= 16 * 1024
                )
                {
                    var copy = (JsonObject)schema.DeepClone();
                    copy["additionalProperties"] = false;
                    var pathKey = name == "exec" ? "cwd" : "filePath";
                    if (copy["properties"]?[pathKey] is JsonObject path)
                        path["description"] = ExternalPathDescription;
                    descriptor["inputSchema"] = copy;
                }
                if (name == "exec")
                    descriptor["description"] =
                        "Run a shell command on this Node using its process environment, not a login shell or an Agent environment. No Agent directory variables are injected. Output is saved to a command log and returned as a bounded preview. A command exceeding timeout continues in the background with an execId; timeout does not kill it. Use foxwarm_exec_result to retrieve results within this same MCP context. Selecting this Node preserves its connection-local working directory between calls; pass cwd to override it.";
                else if (name == "read")
                    descriptor["description"] =
                        descriptor["description"]!.GetValue<string>()
                        + " For full file bytes, GET <deployment-base>/api/vscode-web/fs/read-file?nodeId=<nodeId>&path=<absolute-path> with the same MCP Bearer token. This independent download rechecks read authorization without an MCP context; compatible remote CLI Nodes only, up to 50 MiB.";
                result.Add(descriptor);
            }
        }
        return result;
    }

    internal async Task<JsonNode?> CallAsync(
        McpExternalContext context,
        string node,
        string name,
        JsonObject args,
        CancellationToken token
    )
    {
        if (!supported.Contains(name))
            throw new McpInboundSafeException(
                "This Node capability is not available to external callers."
            );
        string[] fields = name switch
        {
            "read" => ["filePath", "startLine", "endLine"],
            "write" => ["filePath", "content", "overwrite", "createDirs"],
            "edit" => ["filePath", "oldText", "oldTextEnd", "newText", "replaceAll", "edits", "apply_patch"],
            "exec" => ["command", "cwd", "timeout"],
            _ => [],
        };
        if (args.Any(pair => !fields.Contains(pair.Key, StringComparer.Ordinal)))
            throw new McpInboundSafeException(
                $"Unsupported {name} arguments. Accepted fields: {string.Join(", ", fields)}.{(name == "exec" ? " timeout is measured in seconds." : "")} No call was sent."
            );
        if (name == "edit")
        {
            try
            {
                _ = UnifiedEdit.Parse(args);
            }
            catch (InvalidDataException error)
            {
                throw new McpInboundSafeException(error.Message);
            }
        }
        context.Require();
        var selection = context.Selection;
        var cwd = selection.Node == node ? selection.Cwd : null;
        var permission = await authorization.ResolvePathsAsync(
            nodes,
            Permission(context, node, name, args),
            cwd,
            token
        );
        await authorization.RequireAsync(context, permission, token);
        if (
            !nodes.SupportsExternal(node)
            || !nodes
                .DiscoveredDefinitions(node)
                .OfType<JsonObject>()
                .Any(tool => SessionWait.Text(tool["name"]) == name)
        )
            throw new McpInboundSafeException(
                "Node or Node capability is not available to external callers."
            );
        ExternalExecOwnership.Record? record = null;
        if (name == "exec")
            record = nodes.ExternalExec.Reserve(
                context,
                node,
                args,
                selection.Node == node ? selection.Generation : -1
            );
        if (record is not null)
            record.Authorized = permission;
        try
        {
            var value = await nodes.ExecuteExternalAsync(
                context,
                node,
                name,
                args,
                cwd,
                record,
                () => authorization.Require(context, permission),
                token,
                permission.Paths
            );
            if (record is null)
                return value;
            if (
                value is not JsonObject response
                || SessionWait.Text(response["execId"]) != record.Id
                || response["background"] is not JsonValue backgroundValue
                || !backgroundValue.TryGetValue<bool>(out var background)
                || SessionWait.Text(response["output"]) is not string output
            )
                throw new McpInboundSafeException(
                    "External Node exec outcome is unknown; do not retry automatically."
                );
            if (
                !background
                && !nodes.ExternalExec.Complete(
                    node,
                    context.WireOwner(),
                    record.Id,
                    record.Capability,
                    output,
                    SessionWait.Text(response["cwd"])
                )
            )
                throw new McpInboundSafeException(
                    "External Node exec output could not be retained; do not retry automatically."
                );
            return value;
        }
        catch
        {
            if (record is not null)
                nodes.ExternalExec.Failed(record, false);
            throw;
        }
    }

    internal async Task<JsonObject> ResultAsync(
        McpExternalContext context,
        string? execId,
        int limit,
        CancellationToken token
    )
    {
        context.Require();
        var records =
            execId is null ? nodes.ExternalExec.List(context, limit)
            : nodes.ExternalExec.Get(context, execId) is { } found ? [found]
            : Array.Empty<ExternalExecOwnership.Record>();
        if (execId is not null && records.Length != 1)
            throw new McpInboundSafeException("Execution ID is unavailable in this context.");
        var allowed = new List<ExternalExecOwnership.Record>();
        foreach (var record in records)
        {
            try
            {
                await authorization.RequireAsync(
                    context,
                    await ResultPermissionAsync(context, record, token),
                    token
                );
                allowed.Add(record);
            }
            catch (McpInboundSafeException)
            {
                context.Require();
            }
        }
        if (execId is null)
            return new JsonObject
            {
                ["executions"] = new JsonArray(
                    allowed
                        .Select(record =>
                            (JsonNode?)
                                new JsonObject
                                {
                                    ["execId"] = record.Id,
                                    ["nodeId"] = record.Node,
                                    ["state"] = record.State,
                                }
                        )
                        .ToArray()
                ),
            };
        if (allowed.Count != 1)
            throw new McpInboundSafeException("Execution result is not permitted.");
        var selected = allowed[0];
        JsonObject? Completed()
        {
            if (
                selected.State != "completed"
                || !ReferenceEquals(nodes.ExternalExec.Get(context, selected.Id), selected)
            )
                return null;
            var result = new JsonObject
            {
                ["execId"] = selected.Id,
                ["nodeId"] = selected.Node,
                ["state"] = "completed",
                ["output"] = selected.Output,
            };
            if (selected.Cwd is not null)
                result["cwd"] = selected.Cwd;
            return result;
        }
        if (Completed() is { } completed)
            return completed;
        var permission = await ResultPermissionAsync(context, selected, token);
        try
        {
            var answer = await nodes.QueryExternalAsync(
                context,
                selected.Node,
                selected.Id,
                () => authorization.Require(context, permission),
                token
            );
            authorization.Require(context, permission);
            if (!ReferenceEquals(nodes.ExternalExec.Get(context, selected.Id), selected))
                throw new IOException("Execution unavailable.");
            if (
                SessionWait.Text(answer["state"]) is not ("running" or "completed")
                || SessionWait.Text(answer["output"]) is not string output
                || Encoding.UTF8.GetByteCount(output) > 256 * 1024
            )
                throw new IOException("Invalid execution result.");
            var cwd = SessionWait.Text(answer["cwd"]);
            if (SessionWait.Text(answer["state"]) == "completed")
                nodes.ExternalExec.Complete(
                    selected.Node,
                    context.WireOwner(),
                    selected.Id,
                    selected.Capability,
                    output,
                    cwd
                );
            var result = new JsonObject
            {
                ["execId"] = execId,
                ["nodeId"] = selected.Node,
                ["state"] = answer["state"]!.DeepClone(),
                ["output"] = output,
            };
            if (cwd is { Length: <= 4096 })
                result["cwd"] = cwd;
            return result;
        }
        catch
        {
            context.Require();
            authorization.Require(context, permission);
            return Completed()
                ?? new JsonObject
                {
                    ["execId"] = execId,
                    ["nodeId"] = selected.Node,
                    ["state"] = "unavailable",
                    ["output"] = null,
                };
        }
    }

    internal async Task<JsonObject> ActionAsync(
        McpExternalContext context,
        string action,
        string? node,
        NodeListFilter filter,
        CancellationToken token
    )
    {
        if (action != "select" && node is not null)
            throw new McpInboundSafeException("Node list/status does not accept nodeId.");
        node = node?.Trim();
        if (
            action == "select"
            && (node is null || !Regex.IsMatch(node, "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$"))
        )
            throw new McpInboundSafeException("Select requires an exact valid nodeId.");
        var args = new JsonObject { ["action"] = action };
        if (node is not null)
            args["nodeId"] = node;
        if (filter.Query is not null)
            args["query"] = filter.Query;
        if (filter.Availability is not null)
            args["availability"] = filter.Availability;
        var selection = context.Selection;
        var permission = authorization.Request(
            context,
            "builtin",
            "node",
            args,
            node: action == "select" ? node
                : action == "status" ? selection.Node
                : null
        );
        await authorization.RequireAsync(context, permission, token);
        if (action == "status")
        {
            var status = new JsonObject
            {
                ["currentNode"] = selection.Node,
                ["available"] = nodes.SupportsExternal(selection.Node),
            };
            if (selection.Cwd is not null)
                status["cwd"] = selection.Cwd;
            return status;
        }
        if (action == "list")
        {
            var permittedIds = Tools(context, filter)
                .Select(tool => SessionWait.Text(tool["nodeId"])!)
                .Distinct(StringComparer.Ordinal)
                .Take(100)
                .Select(id => (JsonNode?)JsonValue.Create(id))
                .ToArray();
            context.Require();
            return new JsonObject
            {
                ["currentNode"] = selection.Node,
                ["nodes"] = new JsonArray(permittedIds),
            };
        }
        if (
            !nodes.SupportsExternal(node!)
            || !Tools(context).Any(tool => SessionWait.Text(tool["nodeId"]) == node)
        )
            throw new McpInboundSafeException("Node is not available to this external identity.");
        var result = await nodes.ExecuteExternalAsync(
            context,
            node!,
            "get_default_cwd",
            new(),
            null,
            null,
            () => authorization.Require(context, permission),
            token
        );
        var cwd = SessionWait.Text(result is JsonObject obj ? obj["output"] : result);
        if (cwd is not { Length: > 0 and <= 4096 })
            throw new McpInboundSafeException(
                "Node did not return a valid default working directory."
            );
        authorization.Require(context, permission);
        if (context.Selection.Node != node)
            context.Select(node!, cwd);
        return new JsonObject
        {
            ["currentNode"] = node,
            ["cwd"] = context.Selection.Cwd,
            ["defaultCwd"] = cwd,
        };
    }
}
