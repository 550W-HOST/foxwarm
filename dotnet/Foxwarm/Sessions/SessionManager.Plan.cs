using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

/// <summary>A plan read that has no answer: <see cref="Code"/> selects the HTTP status.</summary>
internal sealed class SessionPlanException(string code, string message) : Exception(message)
{
    public string Code { get; } = code;
}

internal sealed partial class SessionManager
{
    /// <summary>The schema a Session plan document declares (D-session-plan-document).</summary>
    internal const string PlanSchema = "foxwarm.plan/1";

    /// <summary>The largest plan document the read accepts.</summary>
    internal const int PlanMaxBytes = 1 << 20;

    /// <summary>The newest Tasks a node view lists.</summary>
    private const int PlanTaskLimit = 20;

    /// <summary>The longest Task result a node view shows.</summary>
    private const int PlanTaskResultLimit = 2000;

    /// <summary>
    /// Where a Session's plan lives: <c>plans/&lt;Session ID&gt;.json</c> in its Agent's files,
    /// a '/' in the ID kept as a directory.
    /// </summary>
    internal static string PlanPath(string sessionId) => "plans/" + sessionId + ".json";

    /// <summary>
    /// The plan of one Session, read from its Agent's files (the Agent folder in file mode, the
    /// Agent store when hosted), projected to the agreed fields. Without <paramref name="node"/>,
    /// the plan summary with each node's Task counts; with it, that node and the newest Tasks
    /// the Session created for it. Writers are the Session's own tools; this read never changes
    /// the document.
    /// </summary>
    internal async Task<JsonObject> PlanViewAsync(string requested, string? node, CancellationToken token = default)
    {
        var resolution = await Catalog.QueryAsync(() => Catalog.Resolve(requested));
        var kind = SessionCatalog.Text(resolution["kind"]);
        if (kind == "missing")
            throw new SessionListQueryException("SESSION_NOT_FOUND", "Session not found.");
        if (kind == "ambiguous")
            throw new SessionListQueryException("SESSION_ALIAS_AMBIGUOUS", "Session alias is ambiguous.");
        var id = SessionCatalog.Text(resolution["sessionId"])!;
        var agent = SessionCatalog.Text((await Catalog.QueryAsync(() => Catalog.Get(id)))?["agent"]) ?? "main";
        var document = await ReadPlanAsync(agent, id, token)
            ?? throw new SessionPlanException("PLAN_NOT_FOUND", "This Session has no plan.");
        var nodes = ProjectPlanNodes(document);
        var byId = new Dictionary<string, JsonObject>(StringComparer.Ordinal);
        foreach (var item in nodes)
            byId[SessionCatalog.Text(item["id"])!] = item;
        var byStep = new Dictionary<string, List<JsonObject>>(StringComparer.Ordinal);
        foreach (var task in await Tasks.PlanStepTasksAsync(id))
        {
            var step = SessionCatalog.Text(task["planStep"]);
            if (step is null || !byId.ContainsKey(step))
                continue;
            if (!byStep.TryGetValue(step, out var items))
                byStep[step] = items = [];
            items.Add(task);
        }
        foreach (var (step, items) in byStep)
        {
            var nodeView = byId[step];
            var active = items.Where(task => SessionCatalog.Text(task["status"]) != "cancelled").ToArray();
            nodeView["taskCount"] = active.Length;
            nodeView["activeTaskCount"] = active.Count(task =>
                SessionCatalog.Text(task["status"]) is "open" or "active"
            );
        }
        if (node is not null)
        {
            if (!byId.TryGetValue(node, out var found))
                throw new SessionPlanException("PLAN_NODE_NOT_FOUND", "The plan has no such node.");
            var tasks = (byStep.GetValueOrDefault(node) ?? [])
                .TakeLast(PlanTaskLimit)
                .Select(ProjectPlanTask)
                .ToArray();
            return new JsonObject
            {
                ["version"] = 2,
                ["sessionId"] = id,
                ["rev"] = document["rev"]?.DeepClone(),
                ["updatedAt"] = document["updatedAt"]?.DeepClone(),
                ["node"] = found.DeepClone(),
                ["tasks"] = new JsonArray(tasks),
            };
        }
        var plan = new JsonObject
        {
            ["rev"] = document["rev"]?.DeepClone(),
            ["updatedAt"] = document["updatedAt"]?.DeepClone(),
            ["title"] = SessionCatalog.Text(document["title"]) ?? "",
            ["status"] = NormalizePlanStatus(SessionCatalog.Text(document["status"])),
        };
        if (SessionCatalog.Text(document["summary"]) is { } summary)
            plan["summary"] = summary;
        plan["groups"] = ProjectPlanGroups(document["groups"]);
        plan["nodes"] = new JsonArray(nodes.Select(item => (JsonNode)item.DeepClone()).ToArray());
        return new JsonObject { ["version"] = 2, ["sessionId"] = id, ["plan"] = plan };
    }

    private static List<JsonObject> ProjectPlanNodes(JsonObject document)
    {
        var nodes = new List<JsonObject>();
        if (document["nodes"] is not JsonArray source)
            return nodes;
        foreach (var item in source)
        {
            if (item is not JsonObject raw)
                continue;
            var id = SessionCatalog.Text(raw["id"]);
            if (string.IsNullOrEmpty(id))
                continue;
            var node = new JsonObject
            {
                ["id"] = id,
                ["label"] = SessionCatalog.Text(raw["label"]) ?? id,
                ["status"] = NormalizePlanNodeStatus(SessionCatalog.Text(raw["status"])),
            };
            foreach (var key in new[] { "parent", "note", "questionId" })
                if (SessionCatalog.Text(raw[key]) is { } value)
                    node[key] = value;
            node["taskCount"] = 0;
            node["activeTaskCount"] = 0;
            nodes.Add(node);
        }
        return nodes;
    }

    private static JsonArray ProjectPlanGroups(JsonNode? source)
    {
        var groups = new JsonArray();
        if (source is not JsonArray list)
            return groups;
        foreach (var item in list)
        {
            if (item is not JsonObject raw)
                continue;
            var id = SessionCatalog.Text(raw["id"]);
            if (string.IsNullOrEmpty(id))
                continue;
            var nodeIds = new JsonArray();
            if (raw["nodes"] is JsonArray nodes)
                foreach (var entry in nodes)
                    if (SessionCatalog.Text(entry) is { } nodeId)
                        nodeIds.Add((JsonNode)nodeId);
            // JsonNode overloads only: the generic Add<T> needs reflection, which the published build disables.
            groups.Add(
                (JsonNode)new JsonObject
                {
                    ["id"] = id,
                    ["label"] = SessionCatalog.Text(raw["label"]) ?? "",
                    ["nodes"] = nodeIds,
                }
            );
        }
        return groups;
    }

    private static JsonObject ProjectPlanTask(JsonObject row) =>
        new()
        {
            ["id"] = SessionCatalog.Text(row["id"]),
            ["title"] = SessionCatalog.Text(row["title"]),
            ["status"] = SessionCatalog.Text(row["status"]),
            ["ownerSessionId"] = SessionCatalog.Text(row["ownerSessionId"]),
            ["result"] = TruncatePlanResult(SessionCatalog.Text(row["result"])),
            ["createdAt"] = row["createdAt"]?.DeepClone(),
            ["updatedAt"] = row["updatedAt"]?.DeepClone(),
            ["completedAt"] = row["completedAt"]?.DeepClone(),
            ["cancelledAt"] = row["cancelledAt"]?.DeepClone(),
        };

    private static string? TruncatePlanResult(string? result) =>
        result is { Length: > PlanTaskResultLimit }
            ? result[..(PlanTaskResultLimit - 1)] + "…"
            : result;

    private static string NormalizePlanStatus(string? status) =>
        status is "running" or "waiting" or "done" or "cancelled" or "failed" ? status : "running";

    private static string NormalizePlanNodeStatus(string? status) =>
        status is "pending" or "running" or "waiting" or "done" or "skipped" or "failed"
            ? status
            : "pending";

    // The parsed document, or null when the Session has none.
    private async Task<JsonObject?> ReadPlanAsync(string agent, string sessionId, CancellationToken token)
    {
        var path = PlanPath(sessionId);
        if (AgentFilePaths.Problem(path) is not null)
            return null;
        AgentFileContent? content;
        try
        {
            // Metadata only: a file-mode Stat reads the whole file for its generation.
            var kind = FolderFiles.Kind(agent, path);
            if (kind is null)
                return null;
            if (kind.Kind != "file")
                throw new SessionPlanException("PLAN_INVALID", "The plan is not a regular file.");
            if (kind.Length > PlanMaxBytes)
                throw new SessionPlanException("PLAN_INVALID", "The plan is larger than 1 MiB.");
            content = await FolderFiles.ReadBoundedAsync(agent, path, PlanMaxBytes, token);
        }
        catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException)
        {
            return null;
        }
        catch (IOException)
        {
            // Replaced by a directory or a special file between the check and the read.
            throw new SessionPlanException("PLAN_INVALID", "The plan is not a regular file.");
        }
        if (content is null)
            throw new SessionPlanException("PLAN_INVALID", "The plan is larger than 1 MiB.");
        JsonNode? parsed;
        try
        {
            var bytes = content.Bytes.AsSpan();
            if (bytes.StartsWith(Encoding.UTF8.Preamble))
                bytes = bytes[Encoding.UTF8.Preamble.Length..];
            parsed = JsonNode.Parse(bytes);
        }
        catch (JsonException)
        {
            throw new SessionPlanException("PLAN_INVALID", "The plan is not valid JSON.");
        }
        if (parsed is not JsonObject plan || SessionCatalog.Text(plan["schema"]) != PlanSchema)
            throw new SessionPlanException("PLAN_INVALID", $"The plan does not declare schema {PlanSchema}.");
        if (plan["nodes"] is not JsonArray)
            throw new SessionPlanException("PLAN_INVALID", "The plan has no nodes array.");
        return plan;
    }
}
