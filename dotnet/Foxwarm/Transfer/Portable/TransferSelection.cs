using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Timers;
using Foxwarm.Tools;

namespace Foxwarm.Transfer;

// Only these fixed reasons and a catalog Session ID can leave the reader in a job error.
internal sealed class SessionRefusal : Exception
{
    internal string Id { get; }
    internal bool Busy { get; }

    private SessionRefusal(string id, string reason, bool busy)
        : base(reason)
    {
        Id = id;
        Busy = busy;
    }

    private static InvalidDataException Reject(string id, string reason, bool busy = false) =>
        new(reason, new SessionRefusal(id, reason, busy));

    internal static InvalidDataException Unsettled(string id) =>
        Reject(id, "The Session has unfinished work or pending input.", busy: true);

    internal static InvalidDataException ExternalRuntime(string id) =>
        Reject(id, "Sessions using an external runtime cannot be exported, even when archived.");

    internal static InvalidDataException StateLimit(string id) =>
        Reject(
            id,
            "The Session state exceeds the transfer limit of 16 MiB or 250,000 JSON tokens."
        );

    internal static InvalidDataException RecordLimit(string id) =>
        Reject(id, "A Session record exceeds the export limit of 2 MiB or 100,000 JSON tokens.");

    internal static InvalidDataException InlineMedia(string id) =>
        Reject(id, "Session history contains inline media, which cannot be exported.");

    internal static InvalidDataException UnfinishedCall(string id) =>
        Reject(id, "Settle incomplete tool calls before transfer.");
}

// Source adapters supply the selected catalog rows, committed ledger and a settled read
// of each store. These projections also define which fields can become destination state.
internal static class TransferSelection
{
    internal static PortableAgent Agent(
        string name,
        JsonObject row,
        IEnumerable<JsonObject> ancestors,
        bool pendingMove,
        TransferReport report
    )
    {
        if (pendingMove)
            throw new InvalidDataException(
                "Finish the pending Session identity move before export."
            );
        if (ancestors.Any(parent => AgentRulePolicy.HasLocalLayer(parent["rules"])))
            throw new InvalidDataException("A creator ancestor restricts this Agent.");
        if (
            row["rules"] is not (null or JsonArray)
            || row.ContainsKey("legacyIsolation")
            || row.ContainsKey("isolated")
            || row.ContainsKey("isolatedNode")
            || row.ContainsKey("toolRules")
        )
            throw new InvalidDataException("Unsupported Agent isolation or policy layer.");
        foreach (var key in new[] { "createdBy", "inherit", "defaultNode" })
            if (row[key] is { } value)
                report.Add(key, (string)value!);
        var agent = new PortableAgent(
            name,
            (string?)row["displayName"],
            (string?)row["description"],
            (bool?)row["inheritable"] ?? true,
            (JsonArray?)row["rules"]
        );
        _ = Metadata(agent, name);
        return agent;
    }

    internal static JsonObject Metadata(PortableAgent agent, string destination)
    {
        var metadata = new JsonObject();
        if (AgentCatalog.NormalizeDisplayName(agent.DisplayName) is { } display)
            metadata["displayName"] = display;
        if (AgentCatalog.NormalizeDescription(agent.Description) is { } description)
            metadata["description"] = description;
        if (!agent.Inheritable)
            metadata["inheritable"] = false;
        if (agent.Rules is { Count: > 0 } rules)
        {
            if (agent.Name != destination)
                throw new InvalidDataException("An Agent with local rules must keep its name.");
            ValidateRuleRoots(AgentRulePolicy.Parse(rules));
            metadata["rules"] = rules.DeepClone();
        }
        return metadata;
    }

    // An Agent-relative rule must stay in its own namespace after conversion. Check the
    // parsed form, including rules expanded by the ordinary authorization parser.
    private static void ValidateRuleRoots(ToolAuthorizationPolicy policy)
    {
        foreach (var rule in policy.Value["rules"]!.AsArray().OfType<JsonObject>())
        {
            var roots = new[]
            {
                rule["match"]?["path"]?["allWithin"],
                rule["match"]?["path"]?["anyNotWithin"],
                rule["resources"]?["path"]?["within"],
                rule["resources"]?["path"]?["notWithin"],
            };
            foreach (var root in roots.Select(SessionWait.Text).OfType<string>())
                if (!PortableRuleRoot(root))
                    throw new InvalidDataException("Invalid Agent-relative rule path.");
        }
    }

    private static bool PortableRuleRoot(string text)
    {
        const string Directory = "${agent.dir}";
        const string Memory = "${agent.memoryDir}";
        var token =
            text.StartsWith(Memory, StringComparison.Ordinal) ? Memory
            : text.StartsWith(Directory, StringComparison.Ordinal) ? Directory
            : null;
        if (token is null)
            return !text.Contains(Directory, StringComparison.Ordinal)
                && !text.Contains(Memory, StringComparison.Ordinal);
        var rest = text[token.Length..];
        if (rest.Length > 0 && rest[0] != '/' || rest.Contains("${", StringComparison.Ordinal))
            return false;
        var segments = new List<string>();
        if (token == Memory)
            segments.Add("memory");
        foreach (var segment in rest.Split('/'))
        {
            if (segment is "" or ".")
                continue;
            if (segment == "..")
            {
                if (segments.Count == 0)
                    return false;
                segments.RemoveAt(segments.Count - 1);
                continue;
            }
            segments.Add(segment);
        }
        return AgentFilePaths.Problem(string.Join('/', segments), allowRoot: true) is null;
    }

    internal static string[] LocalAliases(
        string agent,
        string id,
        IEnumerable<string> aliases,
        TransferReport report
    )
    {
        var local = new List<string>();
        foreach (var alias in aliases)
        {
            if (SessionIdentity.Agent(alias) != agent)
                report.DropIdentity(alias, id);
            else if (!report.DroppedIdentities.ContainsKey(alias))
                local.Add(alias);
        }
        return local.ToArray();
    }

    internal static PortableMember? Member(string agent, JsonObject row, TransferReport report)
    {
        if ((string?)row["agent"] != agent)
            return null;
        var member = SessionCatalog.Project(row);
        var id = (string)member["id"]!;
        return new(
            id,
            agent,
            LocalAliases(
                agent,
                id,
                member["aliases"]!.AsArray().Select(node => (string)node!),
                report
            ),
            (string?)member["parentSessionId"],
            (string?)member["displayName"],
            (bool?)member["archived"] ?? false,
            (bool?)member["pinned"] ?? false,
            (string?)member["lastReplyExcerpt"]
        );
    }

    internal static IReadOnlyList<PortableReservation> Reservations(
        string agent,
        IEnumerable<KeyValuePair<string, string>> ledger,
        TransferReport report
    )
    {
        var selected = new TransferReservations(agent, report);
        foreach (var (id, successor) in ledger)
            if (id != successor)
                selected.Add(id, successor);
        var rows = new List<PortableReservation>();
        selected.Select((id, successor) => rows.Add(new(id, successor)));
        return rows;
    }

    internal static bool IncludeFile(
        string agent,
        string path,
        bool regularOrDirectory,
        bool executableOrLink,
        long length,
        TransferReport report
    )
    {
        if (
            regularOrDirectory
            && !executableOrLink
            && length is >= 0 and <= PortableBounds.FileBytes
        )
        {
            try
            {
                PortableBounds.FilePath(agent, path);
                return true;
            }
            catch (InvalidDataException) { }
        }
        report.Add("excludedFile", path);
        return false;
    }

    // Both Archive stores move the physical Session key while retaining the historical
    // agent column. Bind portable ownership to that key; leave message provenance alone.
    internal static PortableMessage Message(ArchiveMessageRecord row, TransferHistory history) =>
        new(
            row.SessionId,
            SessionIdentity.Agent(row.SessionId),
            row.Seq,
            row.Timestamp,
            row.Role,
            history.Project(row.Message, row.SessionId)
        );

    internal static PortableBlock Block(ArchiveBlockRecord row) =>
        new(
            row.SessionId,
            SessionIdentity.Agent(row.SessionId),
            row.Id,
            row.Level,
            row.SourceKind,
            row.SourceStart,
            row.SourceEnd,
            row.SourceBlockIds,
            row.RawStartSeq,
            row.RawEndSeq,
            row.RawStartTimestamp,
            row.RawEndTimestamp,
            row.Summary,
            row.MemoryFacts,
            row.CreatedAt,
            row.FrictionScore
        );

    // A raw streaming source is required even for preflight. Avoid the installation reader's
    // unbounded read and DOM expansion before checking the per-Session byte and token limits.
    internal static async Task<JsonObject> ReadAuthorityAsync(
        Stream input,
        string id,
        string agent,
        TransferReport report,
        CancellationToken token = default
    )
    {
        using var data = new MemoryStream();
        var buffer = new byte[64 * 1024];
        int read;
        while ((read = await input.ReadAsync(buffer, token)) != 0)
        {
            if (data.Length + read > PortableBounds.Authority)
                throw SessionRefusal.StateLimit(id);
            data.Write(buffer, 0, read);
        }
        var bytes = data.GetBuffer().AsMemory(0, (int)data.Length);
        PortableBounds.CheckJson(bytes.Span, PortableBounds.AuthorityTokens, id);
        var raw =
            JsonNode.Parse(bytes.Span) as JsonObject
            ?? throw new InvalidDataException("Invalid source Session authority.");
        if (
            raw.ContainsKey("id") && (string?)raw["id"] != id
            || (raw.ContainsKey("agent") ? (string?)raw["agent"] : "main") != agent
            || SessionIdentity.Agent(id) != agent
        )
            throw new InvalidDataException("Source authority and catalog identity disagree.");
        if (
            raw["externalRuntime"] is not null
            || (string?)raw["runtime"] is not (null or "foxwarm")
        )
            throw SessionRefusal.ExternalRuntime(id);
        if (
            (int?)raw["sessionStateVersion"] != 1
            || raw["history"] is not JsonArray
            || raw["queue"] is not JsonArray queue
            || raw["busy"] is null
        )
            throw new InvalidDataException($"Unsupported Session authority for {id}.");
        if (
            queue.Count > 0
            || (bool)raw["busy"]!
            || (bool?)raw["stopping"] == true
            || raw["meta"] is JsonObject meta
                && SessionWait.Current(meta)?["waitAll"] is JsonObject all
                && all["deferredQueue"] is JsonArray { Count: > 0 }
        )
            throw SessionRefusal.Unsettled(id);
        var normalized = SessionAuthorityReader.Normalize(raw, id, agent);
        if (normalized["aliases"] is JsonArray aliases)
        {
            var local = LocalAliases(agent, id, aliases.Select(node => (string)node!), report);
            normalized["aliases"] = new JsonArray(
                local.Select(alias => (JsonNode?)alias).ToArray()
            );
        }
        return normalized;
    }

    internal static IEnumerable<IPortableRecord> Authority(
        string id,
        JsonObject source,
        TransferHistory history,
        TransferReport report
    )
    {
        var messages = source["history"]!.AsArray();
        var meta = source["meta"]!.AsObject();
        if (meta["wait"] is not null)
            report.Add("closedWait", id);
        if (meta["questions"] is not null)
            report.Add("closedQuestions", id);
        if (source["currentNode"] is { } node)
            report.Add("node", (string)node!);
        yield return new PortableAuthority(
            id,
            (string)source["agent"]!,
            1,
            messages.Count,
            SessionAuthorityDocument.ReadFiniteNumber(meta["lastMessageTime"]!, "lastMessageTime"),
            (long)
                SessionAuthorityDocument.ReadFiniteNumber(
                    source["nextMessageSeq"]!,
                    "nextMessageSeq"
                ),
            (long?)source["nextBlockId"] ?? 1,
            (string?)source["model"],
            (string?)source["effort"],
            (string?)source["childModelDefault"],
            (string?)source["childEffortDefault"]
        );
        for (var i = 0; i < messages.Count; ++i)
            yield return new PortableHistory(id, i, history.Project(messages[i]!.AsObject(), id));
    }

    internal static JsonObject Restore(
        PortableAuthority row,
        JsonArray history,
        TransferIdentity identity
    )
    {
        var id = identity.MemberId(row.Id);
        if (
            row.Agent != identity.Source
            || row.SessionStateVersion != 1
            || row.MessageCount != history.Count
        )
            throw new InvalidDataException(
                "Invalid Session authority membership, version or history count."
            );
        var raw = identity.Context(row.Id);
        raw["sessionStateVersion"] = 1;
        raw["history"] = history;
        raw["meta"] = new JsonObject
        {
            ["lastMessageTime"] = row.LastMessageTime,
            ["messageCount"] = history.Count,
        };
        raw["nextMessageSeq"] = row.NextMessageSeq;
        raw["nextBlockId"] = row.NextBlockId;
        if (identity.Model(row.Model) is { } model)
            raw["model"] = model;
        if (row.Effort is not null && (row.Model is null || raw.ContainsKey("model")))
            raw["effort"] = row.Effort;
        if (identity.Model(row.ChildModelDefault) is { } child)
            raw["childModelDefault"] = child;
        if (
            row.ChildEffortDefault is not null
            && (row.ChildModelDefault is null || raw.ContainsKey("childModelDefault"))
        )
            raw["childEffortDefault"] = row.ChildEffortDefault;
        var root = SessionAuthorityReader.Normalize(raw, id, identity.Destination);
        PortableBounds.CheckProjectedAuthority(root);
        _ = SessionCatalog.Project(root);
        return root;
    }

    // First pass: record only selected IDs. Second pass: detach excluded parents, then
    // emit their notes in source order. No Task descriptions or note bodies need caching.
    internal static bool IncludeTask(
        PortableTask row,
        IEnumerable<string?> noteAuthors,
        TransferIdentity identity,
        TransferReport report
    )
    {
        bool Local(string? id) => identity.Resolve(id) is not null;
        if (!Local(row.CreatedBySessionId) && !Local(row.OwnerSessionId))
            return false;
        bool External(string? id) => id is not null && !Local(id);
        if (
            External(row.CreatedBySessionId)
            || External(row.OwnerSessionId)
            || External(row.AttachedSessionId)
            || noteAuthors.Any(External)
        )
        {
            report.Add("mixedTask", row.Id);
            return false;
        }
        return true;
    }

    internal static PortableTask DetachParent(
        PortableTask row,
        IReadOnlySet<string> selected,
        TransferReport report
    )
    {
        if (row.ParentTaskId is null || selected.Contains(row.ParentTaskId))
            return row;
        report.Add("detachedTaskParent", row.Id);
        return row with { ParentTaskId = null };
    }

    private static string? Actor(string kind, string? id, TransferIdentity identity) =>
        (kind, id) switch
        {
            ("user", null) => null,
            ("session", not null) => identity.Local(id),
            _ => throw new InvalidDataException("Invalid Task actor."),
        };

    internal static PortableTask Restore(PortableTask row, TransferIdentity identity)
    {
        var restored = row with
        {
            CreatedBySessionId = Actor(row.CreatedByKind, row.CreatedBySessionId, identity),
            OwnerSessionId = row.OwnerSessionId is null ? null : identity.Local(row.OwnerSessionId),
            AttachedSessionId = row.AttachedSessionId is null
                ? null
                : identity.Local(row.AttachedSessionId),
        };
        if (restored.CreatedBySessionId is null && restored.OwnerSessionId is null)
            throw new InvalidDataException("Task has no selected creator or owner.");
        var args = new JsonObject
        {
            ["action"] = "create",
            ["title"] = row.Title,
            ["ownerSessionId"] = restored.OwnerSessionId,
        };
        if (row.Description is not null)
            args["description"] = row.Description;
        if (row.ParentTaskId is not null)
            args["parentTaskId"] = row.ParentTaskId;
        TaskStore.Validate(args, null);
        TaskStore.Validate(new() { ["action"] = "list", ["status"] = row.Status }, null);
        var completion = new JsonObject { ["action"] = "complete", ["taskId"] = row.Id };
        if (row.Result is not null)
            completion["result"] = row.Result;
        TaskStore.Validate(completion, null);
        return restored;
    }

    internal static PortableNote Restore(PortableNote row, TransferIdentity identity)
    {
        TaskStore.Validate(
            new()
            {
                ["action"] = "update",
                ["taskId"] = row.TaskId,
                ["note"] = row.Text,
            },
            null
        );
        return row with { SessionId = Actor(row.AuthorKind, row.SessionId, identity) };
    }

    internal static PortableTimer? Timer(
        JsonObject row,
        TransferIdentity identity,
        TransferReport report
    )
    {
        if (identity.Resolve((string?)row["sessionId"]) is not { } owner)
            return null;
        var id = (string)row["id"]!;
        var fresh = (bool?)row["newSession"] == true;
        var target = (string?)row["agentName"] ?? identity.Source;
        if (
            row.ContainsKey("waitTimeoutId")
            || row.ContainsKey("waitTimeoutSeconds")
            || row.ContainsKey("script")
            || (string?)row["action"] is not (null or "message")
            || fresh && target != identity.Source
        )
        {
            report.Add("excludedTimer", id);
            return null;
        }
        return new(
            id,
            owner,
            (string)row["message"]!,
            (long)row["createdAt"]!,
            (double?)row["at"],
            (string?)row["cron"],
            fresh,
            fresh ? target : null,
            fresh ? (string?)row["sessionPrefix"] : null,
            fresh ? (string?)row["model"] : null,
            fresh ? (string?)row["effort"] : null
        );
    }

    internal static JsonObject Restore(PortableTimer timer, TransferIdentity identity)
    {
        if (
            string.IsNullOrWhiteSpace(timer.Id)
            || (timer.At is null) == (timer.Cron is null)
            || (
                timer.NewSession
                    ? timer.AgentName != identity.Source
                    : timer.AgentName is not null
                        || timer.SessionPrefix is not null
                        || timer.Model is not null
                        || timer.Effort is not null
            )
        )
            throw new InvalidDataException("Invalid timer schedule or destination.");
        var row = new JsonObject
        {
            ["id"] = timer.Id,
            ["sessionId"] = identity.Local(timer.SessionId),
            ["createdAt"] = timer.CreatedAt,
            ["action"] = "message",
            ["message"] = TimerArguments.Message(timer.Message),
            ["paused"] = true,
            ["newSession"] = timer.NewSession,
        };
        if (timer.At is { } at)
            row["at"] = at;
        else
            row["cron"] = timer.Cron;
        if (timer.NewSession)
        {
            row["agentName"] = identity.Destination;
            row["sessionPrefix"] = TimerArguments.Prefix(timer.SessionPrefix);
            if (identity.Model(timer.Model) is { } model)
                row["model"] = model;
            if (timer.Effort is not null && (timer.Model is null || row.ContainsKey("model")))
            {
                _ = SessionCatalog.Project(
                    new() { ["id"] = identity.Local(timer.SessionId), ["effort"] = timer.Effort }
                );
                row["effort"] = timer.Effort;
            }
        }
        MainTimers.ValidatePausedMessage(row);
        return row;
    }
}
