using System.Globalization;
using System.Text.Json.Nodes;
using Foxwarm.Persistence;
using Foxwarm.Tools;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Sessions;

/// <summary>
/// One indexed tool effect: a direct call (<c>Sub = 0</c>) or a ToolScript subcall of a Session
/// tool row, or a direct record of an effect that never reaches a Session Archive.
/// </summary>
internal sealed record ToolEffectRow(
    string? SessionId,
    long Seq,
    int Part,
    int Sub,
    string? Agent,
    long StartedAt,
    double? DurationMs,
    string Origin,
    string Tool,
    string? Source,
    string? Server,
    string? Node,
    string? Action,
    string Outcome,
    string? ErrorType,
    string? Approval,
    string? Approver,
    string? Rules,
    string? Summary,
    long? InputSeq,
    string? InitiatorKind,
    string? InitiatorId,
    string? InitiatorFrom,
    string? RunId,
    string? Refs
);

/// <summary>
/// Derived index of tool effects recorded in Session Archive rows. The Archive row is the
/// authority: index rows are written with it under their own savepoint from that row alone,
/// removed with an uncommitted row, and rebuilt by the activity backfill when missing. Nothing
/// here may fail or delay an Archive write or open beyond its own small statements.
/// </summary>
internal static class ArchiveToolEffects
{
    internal const string Table = "archive_tool_effects";
    internal const string DirectTable = "archive_direct_effects";
    internal const string MetadataTable = "archive_effects_metadata";
    internal const string LowKey = "low";
    internal const string HighKey = "high";
    internal const string VersionKey = "version";
    internal const string DirectVersionKey = "direct_version";

    // A shape or derivation change bumps this; the index is then dropped and rebuilt.
    // 3: refs keep up to 50 paths of a call (ToolScript subcalls too), the memory files a
    // memory tool changed and the file send_file delivered.
    internal const long Version = 3;

    // Direct records are not derivable. A shape change bumps this and migrates them; a table of
    // an unknown shape or version is set aside, never dropped.
    internal const long DirectVersion = 1;

    private const int MaxSummary = 200;
    private const int MaxAction = 40;
    private const int MaxRules = 1000;
    private const int MaxRefs = 16000;
    private const int MaxPaths = 50;
    private const int MaxPath = 1024;
    private const int MaxPathChars = 8000;
    private const int MaxText = 200;

    internal const string Columns =
        "agent,started_at,duration_ms,origin,tool,source,server,node,action,outcome,error_type,approval,approver,rules,summary,input_seq,initiator_kind,initiator_id,initiator_from,run_id,refs";

    private const string ColumnTypes = """
        agent TEXT,started_at INTEGER NOT NULL,duration_ms REAL,origin TEXT NOT NULL,tool TEXT NOT NULL,
        source TEXT,server TEXT,node TEXT,action TEXT,outcome TEXT NOT NULL,error_type TEXT,
        approval TEXT,approver TEXT,rules TEXT,summary TEXT,input_seq INTEGER,
        initiator_kind TEXT,initiator_id TEXT,initiator_from TEXT,run_id TEXT,refs TEXT
        """;

    private const string IndexSql = $"""
        CREATE TABLE {Table}(
          session_id TEXT NOT NULL,seq INTEGER NOT NULL,part INTEGER NOT NULL,sub INTEGER NOT NULL,
          {ColumnTypes},
          PRIMARY KEY(session_id,seq,part,sub));
        CREATE INDEX idx_{Table}_time ON {Table}(started_at);
        CREATE INDEX idx_{Table}_node ON {Table}(node,started_at);
        CREATE INDEX idx_{Table}_tool ON {Table}(tool,started_at);
        """;

    /// <summary>
    /// The Session panel's file groups. Each has a partial index over its own tools' successful
    /// rows, so a newest-first read of one Session skips everything else.
    /// </summary>
    internal sealed record FileGroup(string Name, string[] Tools)
    {
        internal string Index => $"idx_{Table}_files_{Name}";
        internal string Predicate => FilePredicate(Tools);
        internal string IndexSql =>
            $"CREATE INDEX IF NOT EXISTS {Index} ON {Table}(session_id,started_at,seq,part,sub) WHERE {Predicate}";
    }

    internal static string FilePredicate(string[] tools) =>
        $"outcome='ok' AND refs IS NOT NULL AND tool IN ({string.Join(',', tools.Select(tool => "'" + tool + "'"))})";

    internal static readonly FileGroup[] FileGroups =
    [
        new("changed", ["write", "edit", "image_write_to_file", "copy_between_nodes"]),
        new("memory", ["write_memory", "edit_memory", "delete_memory", "apply_patch_memory"]),
        new("sent", ["send_file"]),
    ];

    private const string DirectSql = $"""
        CREATE TABLE {DirectTable}(
          id INTEGER PRIMARY KEY AUTOINCREMENT,session_id TEXT,
          {ColumnTypes});
        CREATE INDEX idx_{DirectTable}_time ON {DirectTable}(started_at);
        """;

    private static readonly string[] IndexShape =
    [
        "session_id",
        "seq",
        "part",
        "sub",
        .. Columns.Split(','),
    ];

    private static readonly string[] DirectShape = ["id", "session_id", .. Columns.Split(',')];

    private static readonly string[] MetadataShape = ["key", "value"];

    /// <summary>
    /// Brings the derived tables to this build's shape without ever failing the caller. Shapes
    /// and versions are checked before any index statement runs: an unknown or older index is
    /// dropped (the backfill rebuilds it), an unknown direct-record table is renamed aside and
    /// reported, and unreadable checkpoints start over. Any other failure leaves the Archive
    /// usable without activity; live indexing then fails softly and the backfill retries.
    /// </summary>
    internal static void InitializeSchema(
        SqliteConnection connection,
        SqliteTransaction? transaction
    )
    {
        void Execute(string sql)
        {
            using var command = connection.CreateCommand();
            command.Transaction = transaction;
            command.CommandText = sql;
            command.ExecuteNonQuery();
        }
        Execute("SAVEPOINT archive_effects_schema");
        try
        {
            EnsureSchema(connection, transaction, Execute);
            Execute("RELEASE archive_effects_schema");
        }
        catch (Exception error)
        {
            try
            {
                Execute("ROLLBACK TO archive_effects_schema");
                Execute("RELEASE archive_effects_schema");
            }
            catch (Exception)
            {
                // The connection's own transaction handling reports anything lasting.
            }
            Console.Error.WriteLine(
                "Activity index tables are unavailable; the Archive opens without them: "
                    + MainLog.SafeFailure(error)
            );
        }
    }

    private static void EnsureSchema(
        SqliteConnection connection,
        SqliteTransaction? transaction,
        Action<string> execute
    )
    {
        var metadata = Shape(connection, transaction, MetadataTable);
        if (metadata is not null && !metadata.SequenceEqual(MetadataShape))
        {
            execute($"DROP TABLE {MetadataTable}");
            metadata = null;
        }
        if (metadata is null)
            execute($"CREATE TABLE {MetadataTable}(key TEXT PRIMARY KEY,value INTEGER NOT NULL)");
        void ResetCheckpoints() =>
            execute(
                $"DELETE FROM {MetadataTable} WHERE key IN ('{LowKey}','{HighKey}','{VersionKey}')"
            );
        var index = Shape(connection, transaction, Table);
        if (
            index is not null
            && (
                !index.SequenceEqual(IndexShape)
                || ReadMetadata(connection, transaction, VersionKey) != Version
            )
        )
        {
            execute($"DROP TABLE {Table}");
            index = null;
        }
        if (index is null)
        {
            ResetCheckpoints();
            execute(IndexSql);
            // An empty table takes its file indexes at once; an existing one gets them after
            // start (ActivityIndex), not inside the Archive's opening.
            foreach (var group in FileGroups)
                execute(group.IndexSql);
            WriteMetadata(connection, transaction, VersionKey, Version);
        }
        var direct = Shape(connection, transaction, DirectTable);
        var directVersion = ReadMetadata(connection, transaction, DirectVersionKey);
        if (
            direct is not null
            && (
                !direct.SequenceEqual(DirectShape)
                || directVersion is not null && directVersion != DirectVersion
            )
        )
        {
            var aside =
                DirectTable
                + "_unknown_"
                + DateTimeOffset
                    .UtcNow.ToUnixTimeMilliseconds()
                    .ToString(CultureInfo.InvariantCulture);
            execute($"DROP INDEX IF EXISTS idx_{DirectTable}_time");
            execute($"ALTER TABLE {DirectTable} RENAME TO {aside}");
            Console.Error.WriteLine(
                $"Activity records of an unknown format were kept as table {aside}; new records start in {DirectTable}."
            );
            direct = null;
        }
        if (direct is null)
            execute(DirectSql);
        if (direct is null || directVersion is null)
            WriteMetadata(connection, transaction, DirectVersionKey, DirectVersion);
    }

    // Column names in order, or null when the table does not exist.
    private static string[]? Shape(
        SqliteConnection connection,
        SqliteTransaction? transaction,
        string table
    )
    {
        using var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = "SELECT name FROM pragma_table_info($table) ORDER BY cid";
        command.Parameters.AddWithValue("$table", table);
        using var reader = command.ExecuteReader();
        var names = new List<string>();
        while (reader.Read())
            names.Add(reader.GetString(0));
        return names.Count == 0 ? null : names.ToArray();
    }

    internal static bool TableExists(
        SqliteConnection connection,
        SqliteTransaction? transaction,
        string table
    )
    {
        using var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = "SELECT 1 FROM sqlite_master WHERE type='table' AND name=$name";
        command.Parameters.AddWithValue("$name", table);
        return command.ExecuteScalar() is not null;
    }

    private static string? Text(JsonNode? value) => SessionWait.Text(value);

    private static string? Bounded(string? value, int length) =>
        value is null ? null
        : value.Length > length ? value[..(length - 1)] + "…"
        : value;

    private static string? Compact(JsonNode? value, int length)
    {
        if (value is null)
            return null;
        var text = EcmaJson.Stringify(value);
        return text.Length > length ? null : text;
    }

    private static long Milliseconds(JsonNode? value, long fallback) =>
        SessionWait.Number(value) is double number && double.IsFinite(number) && number > 0
            ? (long)number
            : fallback;

    private static string? Approver(JsonNode? decidedBy) =>
        decidedBy is not JsonObject value ? null
        : Text(value["kind"]) is "identity" ? "identity:" + Text(value["id"])
        : Text(value["kind"]);

    private static string Outcome(JsonNode? response, string? approval)
    {
        if (response is JsonObject value)
        {
            if (
                value["canceled"] is JsonValue canceled
                && canceled.TryGetValue<bool>(out var flag)
                && flag
            )
                return "cancelled";
            if (value["error"] is not null)
                return ToolFailure.Code(value) switch
                {
                    "tool_authorization_denied" or "tool_authorization_unresolved" => "denied",
                    "tool_approval_rejected" => "approval-rejected",
                    "tool_approval_expired" or "tool_approval_unavailable" => "approval-expired",
                    "tool_call_skipped" => "skipped",
                    _ => "error",
                };
        }
        return approval is "rejected" ? "approval-rejected" : "ok";
    }

    // Old rows without a recorded target still name the wrapped tool of call_tool or ctl.
    private static (string Name, string? Source, string? Server) Wrapped(
        string name,
        JsonObject? args
    )
    {
        if (name == "ctl" && args is not null)
            return Foxwarm.Tools.CtlParser.Describe(args) is { } described
                ? (described.Name, described.Source, described.Server)
                : (name, null, null);
        if (name != "call_tool" || args is null)
            return (name, null, null);
        if (Text(args["toolId"]) is { } id)
        {
            var colon = id.IndexOf(':');
            if (colon > 0)
            {
                var rest = id[(colon + 1)..];
                var slash = rest.LastIndexOf('/');
                return (
                    slash >= 0 ? rest[(slash + 1)..] : rest,
                    id[..colon],
                    slash > 0 && id[..colon] == "mcp" ? rest[..slash] : null
                );
            }
        }
        return Text(args["name"]) is { } wrapped
            ? (wrapped, Text(args["source"]), Text(args["server"]))
            : (name, null, null);
    }

    /// <summary>
    /// The bounded facts a file tool's result states about its effect, one rule for direct
    /// calls and ToolScript subcalls: the file an image export or a finished copy wrote (with
    /// the copy's target Node) and the file `send_file` delivered on master or in an Agent store.
    /// </summary>
    internal static JsonObject? ResultEffect(string? tool, JsonNode? response)
    {
        if (response is not JsonObject result)
            return null;
        if (
            tool is "image_write_to_file" or "copy_between_nodes"
            && Text(result["fullPath"]) is { Length: > 0 and <= MaxPath } written
        )
        {
            var effect = new JsonObject { ["written"] = written };
            if (
                tool == "copy_between_nodes"
                && Text(result["targetNode"]) is { Length: <= MaxText } copyNode
            )
                effect["node"] = copyNode;
            return effect;
        }
        if (
            tool == "send_file"
            && result["fileDelivery"] is JsonObject delivery
            && Text(delivery["fileName"]) is { Length: <= MaxText } sentName
        )
        {
            var sentPath = Text(delivery["downloadPath"]);
            var node = Text(delivery["downloadNodeId"]) ?? "master";
            if (delivery["location"] is JsonObject location && Text(location["kind"]) == "agent"
                && Text(location["agent"]) is { } agent && AgentCatalog.IsValidName(agent)
                && Text(location["path"]) is { } path && AgentFilePaths.Problem(path) is null)
            {
                sentPath = $"/{agent}/{path}";
                node = AgentStorePaths.Endpoint;
            }
            if (sentPath is { Length: <= MaxPath })
                return new JsonObject
                {
                    ["sent"] = new JsonObject { ["name"] = sentName, ["path"] = sentPath, ["node"] = node },
                };
        }
        return null;
    }

    private static JsonObject? GrantAttribution(JsonObject? target) =>
        target?["__meta"]?["skillRunGrant"] as JsonObject;

    private static string? Refs(
        JsonObject? meta,
        JsonObject? subcall,
        JsonObject? callTarget = null,
        string? tool = null,
        JsonNode? response = null
    )
    {
        var refs = new JsonObject();
        // Archive calls carry private attribution on the audited target. Direct records
        // from the runner and inbound MCP already have an administrator-only target.
        var nestedTarget = subcall?["target"] as JsonObject;
        var targetInfo = GrantAttribution(callTarget ?? nestedTarget) ?? nestedTarget;
        if (targetInfo is not null && Text(targetInfo["grantId"]) is { } grantId)
            refs["skillRunGrant"] = new JsonObject
            {
                ["grantId"] = Bounded(grantId, MaxText),
                ["runAs"] = Bounded(Text(targetInfo["runAs"]), MaxText),
                ["requester"] = targetInfo["requester"]?.DeepClone(),
            };
        // Whole paths only: a shortened path names another file. Paths beyond the limits are
        // left out rather than cut.
        if ((subcall ?? meta)?["resolvedPaths"] is JsonArray paths)
        {
            var resolved = new JsonArray();
            var chars = 0;
            foreach (
                var path in paths
                    .Select(path => Text(path?["resolved"]) ?? Text(path?["raw"]))
                    .OfType<string>()
                    .Where(path => path.Length <= MaxPath)
                    .Distinct(StringComparer.Ordinal)
            )
            {
                if (resolved.Count == MaxPaths || chars + path.Length > MaxPathChars)
                    break;
                chars += path.Length;
                resolved.Add((JsonNode?)path);
            }
            if (resolved.Count > 0)
                refs["paths"] = resolved;
        }
        // Rows written before this was recorded have no such field; the index isn't rebuilt for it.
        if (SessionCatalog.Flag(meta?["created"]))
            refs["created"] = true;
        if (
            callTarget?["memory"] is JsonObject memory
            && Text(memory["agent"]) is { Length: <= MaxText } memoryAgent
            && memory["paths"] is JsonArray memoryPaths
        )
        {
            string[] Names(JsonArray? names) =>
                (names ?? [])
                    .Select(path => Text(path))
                    .OfType<string>()
                    .Where(path => path.Length <= MaxText)
                    .Take(20)
                    .ToArray();
            var files = Names(memoryPaths);
            if (files.Length > 0)
            {
                var value = new JsonObject
                {
                    ["agent"] = memoryAgent,
                    ["paths"] = new JsonArray(files.Select(path => (JsonNode?)path).ToArray()),
                };
                var deleted = Names(memory["deletedPaths"] as JsonArray)
                    .Where(files.Contains)
                    .ToArray();
                if (deleted.Length > 0)
                    value["deletedPaths"] = new JsonArray(
                        deleted.Select(path => (JsonNode?)path).ToArray()
                    );
                refs["memory"] = value;
            }
        }
        // What the call's result says it wrote or delivered: recorded on a ToolScript subcall
        // when it ran, read from the response of a direct call.
        var effect = subcall is not null
            ? subcall["effect"] as JsonObject
            : ResultEffect(tool, response);
        if (
            !refs.ContainsKey("paths")
            && Text(effect?["written"]) is { Length: > 0 and <= MaxPath } written
        )
        {
            // A path the execution could not make absolute is kept apart: it names no file
            // anyone can open.
            var destination = Text(effect?["node"]);
            // Copying to @agent returns a physical path on master, or a folder locator in the store.
            if (destination == AgentStorePaths.Endpoint && NodePathText.IsAbsolute(written))
                destination = "master";
            if (
                NodePathText.IsAbsolute(written)
                || destination == AgentStorePaths.Endpoint
                    && written.StartsWith(AgentFolderPaths.Variable + "/", StringComparison.Ordinal)
            )
                refs["paths"] = new JsonArray((JsonNode?)written);
            else
                refs["relativePath"] = written;
            if (destination is { Length: <= MaxText })
                refs["node"] = destination;
        }
        if (effect?["sent"] is JsonObject sent)
            refs["sent"] = sent.DeepClone();
        var exec = (subcall ?? meta)?["exec"] as JsonObject;
        if (Text(exec?["execId"]) is { } execId)
            refs["execId"] = execId;
        if (Text(exec?["cwd"]) is { } cwd)
            refs["cwd"] = Bounded(cwd, MaxText);
        var deliveries = new List<JsonObject>();
        // A subcall keeps every delivery in sessionMessages; older rows kept one sessionMessage.
        if (subcall?["sessionMessages"] is JsonArray list)
            deliveries.AddRange(list.OfType<JsonObject>().Take(5));
        else if (subcall?["sessionMessage"] is JsonObject delivery)
            deliveries.Add(delivery);
        else if (subcall is null && meta?["sessionMessages"] is JsonArray messages)
            deliveries.AddRange(messages.OfType<JsonObject>().Take(5));
        var targets = new JsonArray();
        foreach (var item in deliveries)
            if (Text(item["targetSessionId"]) is { } target)
            {
                var value = new JsonObject { ["sessionId"] = target };
                if (SessionWait.Number(item["deliverySeq"]) is not null)
                    value["deliverySeq"] = item["deliverySeq"]!.DeepClone();
                targets.Add(value);
            }
        if (targets.Count > 0)
            refs["deliveries"] = targets;
        return refs.Count == 0 ? null : Compact(refs, MaxRefs);
    }

    private static string? Node(JsonObject? target, JsonObject? exec, JsonObject? meta) =>
        Text(target?["node"])
        ?? Text(exec?["nodeId"])
        ?? Text((meta?["resolvedPaths"] as JsonArray)?.FirstOrDefault()?["nodeId"]);

    /// <summary>
    /// Whether every call of a tool row records what the index needs (its target with summary
    /// and its initiator), so the row can be indexed on its own.
    /// </summary>
    internal static (bool Target, bool Initiator) SelfContained(JsonObject tool)
    {
        var target = true;
        var initiator = true;
        foreach (var part in (tool["parts"] as JsonArray ?? []).OfType<JsonObject>())
            if (part["functionResponse"] is JsonObject response)
            {
                var meta = response["__meta"] as JsonObject;
                target &= meta?["target"]?["summary"] is not null;
                initiator &= meta?[TurnInitiator.Field] is JsonObject;
            }
        return (target, initiator);
    }

    /// <summary>
    /// Index rows of one Archive tool message. Live writes pass the row alone: each call's
    /// target and initiator are recorded on it. The backfill passes the model row whose calls
    /// it answers and an inferred initiator for rows written before those records existed.
    /// </summary>
    internal static IReadOnlyList<ToolEffectRow> FromToolMessage(
        string sessionId,
        string agent,
        long seq,
        double timestamp,
        JsonObject tool,
        JsonObject? anchor = null,
        ToolEffectInitiator? inferred = null,
        string origin = "model"
    )
    {
        var rows = new List<ToolEffectRow>();
        if (tool["parts"] is not JsonArray parts)
            return rows;
        var calls = new Dictionary<string, JsonObject>(StringComparer.Ordinal);
        foreach (var part in (anchor?["parts"] as JsonArray ?? []).OfType<JsonObject>())
            if (part["functionCall"] is JsonObject call && Text(call["id"]) is { } id)
                calls.TryAdd(id, call);
        var fallback = (long)timestamp;
        for (var index = 0; index < parts.Count; index++)
        {
            if (parts[index]?["functionResponse"] is not JsonObject response)
                continue;
            var name = Text(response["name"]) ?? "unknown";
            var callArgs =
                Text(response["tool_use_id"]) is { } callId
                && calls.TryGetValue(callId, out var call)
                    ? call["args"] as JsonObject
                    : null;
            var meta = response["__meta"] as JsonObject;
            var target = meta?["target"] as JsonObject;
            var exec = meta?["exec"] as JsonObject;
            var approval = meta?["approval"] as JsonObject;
            var timing = response["executionTiming"] as JsonObject;
            var initiator = ToolEffectInitiator.FromJson(meta?[TurnInitiator.Field]) ?? inferred;
            var wrapped = Wrapped(name, callArgs);
            var toolName = Text(target?["name"]) ?? wrapped.Name;
            var innerArgs =
                name == "call_tool" ? callArgs?["args"] as JsonObject ?? callArgs
                : name == "ctl" && callArgs is not null
                    ? Foxwarm.Tools.CtlParser.Describe(callArgs)?.Args ?? callArgs
                : callArgs;
            var startedAt = Milliseconds(timing?["startedAt"], fallback);
            var approvalStatus = Text(approval?["status"]);
            rows.Add(
                new(
                    sessionId,
                    seq,
                    index,
                    0,
                    agent,
                    startedAt,
                    SessionWait.Number(timing?["durationMs"]),
                    origin,
                    toolName,
                    Text(target?["source"]) ?? wrapped.Source,
                    Text(target?["server"]) ?? wrapped.Server,
                    Node(target, exec, meta),
                    Bounded(Text(target?["action"]) ?? Text(innerArgs?["action"]), MaxAction),
                    Outcome(response["response"], approvalStatus),
                    Bounded(ToolFailure.Code(response["response"]), MaxText),
                    approvalStatus,
                    Approver(approval?["decidedBy"]),
                    Compact(target?["rules"], MaxRules),
                    Bounded(
                        Text(target?["summary"])
                            ?? (
                                innerArgs is null
                                    ? null
                                    : SessionToolExecutor.ToolArgsPreview(toolName, innerArgs)
                            ),
                        MaxSummary
                    ),
                    initiator?.Seq,
                    initiator?.Kind,
                    Bounded(initiator?.Id, MaxText),
                    Bounded(initiator?.From, MaxText),
                    Text(GrantAttribution(target)?["runId"]),
                    Refs(meta, null, target, toolName, response["response"])
                )
            );
            var sub = 0;
            foreach (
                var subcall in (meta?["toolScriptSubCalls"] as JsonArray ?? []).OfType<JsonObject>()
            )
                rows.Add(
                    FromSubCall(
                        subcall,
                        ++sub,
                        sessionId,
                        seq,
                        index,
                        agent,
                        startedAt,
                        origin,
                        initiator,
                        null
                    )
                );
        }
        return rows;
    }

    /// <summary>One ToolScript subcall record as an effect row.</summary>
    internal static ToolEffectRow FromSubCall(
        JsonObject subcall,
        int sub,
        string? sessionId,
        long seq,
        int part,
        string? agent,
        long fallback,
        string origin,
        ToolEffectInitiator? initiator,
        string? runId
    )
    {
        var target = subcall["target"] as JsonObject;
        var exec = subcall["exec"] as JsonObject;
        var rules = target?["rules"] as JsonArray;
        var denied = rules?.Any(rule => Text(rule?["effect"]) == "deny") == true;
        var status = Text(subcall["status"]);
        return new(
            sessionId,
            seq,
            part,
            sub,
            agent,
            Milliseconds(subcall["startedAt"], fallback),
            SessionWait.Number(subcall["durationMs"]),
            origin,
            Text(target?["name"]) ?? Text(subcall["name"]) ?? "unknown",
            Text(target?["source"]),
            Text(target?["server"]),
            Node(target, exec, null),
            Bounded(Text(target?["action"]), MaxAction),
            denied ? "denied"
                : status is "failed" ? "error"
                : status is "running" ? "cancelled"
                : "ok",
            null,
            null,
            null,
            Compact(rules, MaxRules),
            Bounded(Text(target?["summary"]) ?? Text(subcall["argsSummary"]), MaxSummary),
            initiator?.Seq,
            initiator?.Kind,
            Bounded(initiator?.Id, MaxText),
            Bounded(initiator?.From, MaxText),
            Text(GrantAttribution(target)?["runId"]) ?? runId,
            Refs(null, subcall, target)
        );
    }

    /// <summary>
    /// A call without a Session tool row: an unattended ToolScript call or an inbound MCP call.
    /// The summary must already be masked by the caller.
    /// </summary>
    internal static ToolEffectRow FromDirectCall(
        string? sessionId,
        string? agent,
        string origin,
        long startedAt,
        JsonObject? target,
        string tool,
        JsonObject? exec,
        JsonNode? response,
        string? summary,
        ToolEffectInitiator? initiator,
        string? runId,
        JsonArray? deliveries = null,
        string? fallbackNode = null
    )
    {
        var subcall = new JsonObject { ["target"] = target?.DeepClone() };
        if (exec is not null)
            subcall["exec"] = exec.DeepClone();
        if (deliveries is { Count: > 0 })
            subcall["sessionMessages"] = deliveries.DeepClone();
        return new(
            sessionId,
            0,
            0,
            0,
            agent,
            startedAt,
            Math.Max(0, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - startedAt),
            origin,
            Text(target?["name"]) ?? tool,
            Text(target?["source"]),
            Text(target?["server"]),
            Node(target, exec, null) ?? fallbackNode,
            Bounded(Text(target?["action"]), MaxAction),
            Outcome(response, null),
            Bounded(ToolFailure.Code(response), MaxText),
            null,
            null,
            Compact(target?["rules"], MaxRules),
            Bounded(summary, MaxSummary),
            null,
            initiator?.Kind,
            Bounded(initiator?.Id, MaxText),
            Bounded(initiator?.From, MaxText),
            Text(GrantAttribution(target)?["runId"]) ?? runId,
            Refs(null, subcall)
        );
    }

    private const string InsertColumns = "session_id,seq,part,sub," + Columns;

    private static void Bind(SqliteCommand command, ToolEffectRow row, bool keyed)
    {
        command.Parameters.Clear();
        void Add(string name, object? value) =>
            command.Parameters.AddWithValue(name, value ?? DBNull.Value);
        Add("$session", row.SessionId);
        if (keyed)
        {
            Add("$seq", row.Seq);
            Add("$part", row.Part);
            Add("$sub", row.Sub);
        }
        Add("$agent", row.Agent);
        Add("$started", row.StartedAt);
        Add("$duration", row.DurationMs);
        Add("$origin", row.Origin);
        Add("$tool", row.Tool);
        Add("$source", row.Source);
        Add("$server", row.Server);
        Add("$node", row.Node);
        Add("$action", row.Action);
        Add("$outcome", row.Outcome);
        Add("$error", row.ErrorType);
        Add("$approval", row.Approval);
        Add("$approver", row.Approver);
        Add("$rules", row.Rules);
        Add("$summary", row.Summary);
        Add("$input", row.InputSeq);
        Add("$initiatorKind", row.InitiatorKind);
        Add("$initiatorId", row.InitiatorId);
        Add("$initiatorFrom", row.InitiatorFrom);
        Add("$run", row.RunId);
        Add("$refs", row.Refs);
    }

    private const string Values =
        "$agent,$started,$duration,$origin,$tool,$source,$server,$node,$action,$outcome,$error,$approval,$approver,$rules,$summary,$input,$initiatorKind,$initiatorId,$initiatorFrom,$run,$refs";

    internal static void Insert(
        SqliteConnection connection,
        SqliteTransaction transaction,
        IEnumerable<ToolEffectRow> rows
    )
    {
        using var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText =
            $"INSERT OR IGNORE INTO {Table}({InsertColumns}) VALUES($session,$seq,$part,$sub,{Values})";
        foreach (var row in rows)
        {
            Bind(command, row, keyed: true);
            command.ExecuteNonQuery();
        }
    }

    internal static void InsertDirect(
        SqliteConnection connection,
        SqliteTransaction transaction,
        ToolEffectRow row
    )
    {
        using var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText =
            $"INSERT INTO {DirectTable}(session_id,{Columns}) VALUES($session,{Values})";
        Bind(command, row, keyed: false);
        command.ExecuteNonQuery();
    }

    /// <summary>
    /// Indexes the tool rows of one Archive write inside its transaction, isolated by a
    /// savepoint: an index failure (such as a removed table) rolls back only index rows and
    /// returns false, never failing the Archive rows. Each row is indexed from its own recorded
    /// target and initiator; nothing else is read. The covered range then advances over the
    /// written rows when everything before them is already covered.
    /// </summary>
    internal static bool TryRecordLive(
        SqliteConnection connection,
        SqliteTransaction transaction,
        IReadOnlyList<(ArchiveMessageRecord Record, long RowId)> inserted
    )
    {
        if (inserted.Count == 0)
            return true;
        void Execute(string sql)
        {
            using var command = connection.CreateCommand();
            command.Transaction = transaction;
            command.CommandText = sql;
            command.ExecuteNonQuery();
        }
        Execute("SAVEPOINT archive_tool_effects_live");
        try
        {
            Insert(
                connection,
                transaction,
                inserted
                    .Where(item => item.Record.Role == "tool")
                    .SelectMany(item =>
                        FromToolMessage(
                            item.Record.SessionId,
                            item.Record.Agent,
                            item.Record.Seq,
                            item.Record.Timestamp,
                            item.Record.Message
                        )
                    )
            );
            var first = inserted.Min(item => item.RowId);
            var last = inserted.Max(item => item.RowId);
            using (var advance = connection.CreateCommand())
            {
                advance.Transaction = transaction;
                advance.CommandText = $"""
                    UPDATE {MetadataTable} SET value=$last WHERE key='{HighKey}'
                      AND value>=(SELECT coalesce(max(rowid),0) FROM archive_messages WHERE rowid<$first)
                      AND value<$last
                    """;
                advance.Parameters.AddWithValue("$first", first);
                advance.Parameters.AddWithValue("$last", last);
                advance.ExecuteNonQuery();
            }
            Execute("RELEASE archive_tool_effects_live");
            return true;
        }
        catch (Exception)
        {
            Execute("ROLLBACK TO archive_tool_effects_live");
            Execute("RELEASE archive_tool_effects_live");
            return false;
        }
    }

    /// <summary>Removes index rows of Archive rows that are being rolled back.</summary>
    internal static void Remove(
        SqliteConnection connection,
        SqliteTransaction transaction,
        IEnumerable<ArchiveMessageRecord> records
    )
    {
        if (!TableExists(connection, transaction, Table))
            return;
        using var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = $"DELETE FROM {Table} WHERE session_id=$session AND seq=$seq";
        var session = command.Parameters.Add("$session", SqliteType.Text);
        var seq = command.Parameters.Add("$seq", SqliteType.Integer);
        foreach (var record in records.Where(record => record.Role == "tool"))
        {
            session.Value = record.SessionId;
            seq.Value = record.Seq;
            command.ExecuteNonQuery();
        }
    }

    internal static long? ReadMetadata(
        SqliteConnection connection,
        SqliteTransaction? transaction,
        string key
    )
    {
        using var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = $"SELECT value FROM {MetadataTable} WHERE key=$key";
        command.Parameters.AddWithValue("$key", key);
        var value = command.ExecuteScalar();
        return value is null or DBNull
            ? null
            : Convert.ToInt64(value, CultureInfo.InvariantCulture);
    }

    internal static void WriteMetadata(
        SqliteConnection connection,
        SqliteTransaction? transaction,
        string key,
        long value
    )
    {
        using var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText =
            $"INSERT INTO {MetadataTable}(key,value) VALUES($key,$value) ON CONFLICT(key) DO UPDATE SET value=excluded.value";
        command.Parameters.AddWithValue("$key", key);
        command.Parameters.AddWithValue("$value", value);
        command.ExecuteNonQuery();
    }
}
