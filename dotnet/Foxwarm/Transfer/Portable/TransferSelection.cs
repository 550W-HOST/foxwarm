using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Timers;
using Foxwarm.Tools;

namespace Foxwarm.Transfer;

internal static class TransferSelection
{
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

    // Reopen the staged authority under the same byte and token limits as its projection.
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
                throw new InvalidDataException("Source Session authority is too large.");
            data.Write(buffer, 0, read);
        }
        var bytes = data.GetBuffer().AsMemory(0, (int)data.Length);
        PortableBounds.CheckJson(bytes.Span, PortableBounds.AuthorityTokens);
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
            (int?)raw["sessionStateVersion"] != 1
            || raw["externalRuntime"] is not null
            || (string?)raw["runtime"] is not (null or "foxwarm")
        )
            throw new InvalidDataException($"Unsupported Session authority for {id}.");
        if (
            raw["history"] is not JsonArray
            || raw["queue"] is not JsonArray { Count: 0 }
            || (bool?)raw["busy"] != false
            || (bool?)raw["stopping"] == true
        )
            throw new InvalidDataException($"Converted Session is not idle: {id}.");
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
        identity.ModelFallback(row.Model);
        if (row.Effort is not null && row.Model is null)
            raw["effort"] = row.Effort;
        identity.ModelFallback(row.ChildModelDefault);
        if (row.ChildEffortDefault is not null && row.ChildModelDefault is null)
            raw["childEffortDefault"] = row.ChildEffortDefault;
        var root = SessionAuthorityReader.Normalize(raw, id, identity.Destination);
        PortableBounds.CheckProjectedAuthority(root);
        _ = SessionCatalog.Project(root);
        return root;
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
            identity.ModelFallback(timer.Model);
            if (timer.Effort is not null && timer.Model is null)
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
