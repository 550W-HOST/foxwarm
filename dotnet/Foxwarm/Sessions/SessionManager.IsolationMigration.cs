using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.Sessions;

// Legacy isolation migration: a read-only inventory and an explicit per-Agent apply (R1).
// Since R2 the same migration also runs automatically at startup (IsolationStartup); the
// legacy fields remain only as the downgrade fence.
internal sealed partial class SessionManager
{
    private static readonly string[] TimerReportFields =
    [
        "id",
        "sessionId",
        "mode",
        "newSession",
        "agentName",
        "sessionPrefix",
        "cron",
        "at",
        "paused",
    ];

    // An Agent store has the canonical layout only, so its main never shares the workspace.
    private bool RetainedMainLayout(string agent) =>
        agent == "main"
        && agents.PhysicalFolders
        && Path.GetFullPath(agents.AgentDirectory(agent)) == Path.GetFullPath(toolWorkspace);

    /// <summary>
    /// Generated plan plus one note per creator descendant: local layers apply down the
    /// creator chain, so the layer restricts those Agents' Sessions too.
    /// </summary>
    internal IsolationMigrationPlan IsolationMigrationPlanFor(
        string agent,
        AgentIsolation isolation
    )
    {
        var plan = IsolationMigrationRules.Generate(agent, isolation, RetainedMainLayout(agent));
        var descendants = CreatorDescendants(agent, agents.MetadataSnapshot());
        if (descendants.Length == 0)
            return plan;
        return plan with
        {
            Notes =
            [
                .. plan.Notes,
                .. descendants.Select(descendant => new IsolationMigrationNote(
                    "narrowed",
                    "agent:" + descendant,
                    $"Created by {agent}, so the generated layer also restricts its Sessions."
                )),
            ],
        };
    }

    private string[] CreatorDescendants(string agent, JsonObject snapshot) =>
        Agents()
            .Where(other => other != agent && CreatorChainContains(snapshot, other, agent))
            .Order(StringComparer.Ordinal)
            .ToArray();

    /// <summary>
    /// Read-only report of every isolated or migrated Agent (or one named Agent): its legacy
    /// state, dependants, Session placement, timers, global rules naming it and the
    /// candidate local layer. It never hydrates Sessions or changes state.
    /// </summary>
    internal JsonObject IsolationMigrationInventory(string? agent = null)
    {
        var snapshot = agents.MetadataSnapshot();
        string[] names;
        if (agent is not null)
        {
            if (!agents.Exists(agent))
                throw new InvalidDataException("Agent not found.");
            names = [agent];
        }
        else
            names = Agents()
                .Where(name =>
                    snapshot[name] is JsonObject row
                    && (SessionCatalog.Flag(row["isolated"]) || row.ContainsKey("legacyIsolation"))
                )
                .Order(StringComparer.Ordinal)
                .ToArray();
        ToolAuthorizationPolicy? global = null;
        string? policyError = null;
        try
        {
            global = authorization.Load();
        }
        catch (Exception error)
            when (error is InvalidDataException or IOException or ToolAuthorizationUnavailableException)
        {
            policyError = error.Message;
        }
        int? minimum = null;
        try
        {
            minimum = agents.MinimumReaderVersion();
        }
        catch (Exception error) when (error is InvalidDataException or IOException) { }
        var result = new JsonObject
        {
            ["readerVersion"] = AgentCatalog.ReaderVersion,
            ["minimumReaderVersion"] = minimum,
            ["agents"] = new JsonArray(
                names
                    .Select(name => (JsonNode?)AgentMigrationReport(name, snapshot, global))
                    .ToArray()
            ),
            ["channelGuests"] = ChannelGuestReport(),
            ["startup"] = StartupIsolationMigration?.DeepClone(),
        };
        if (policyError is not null)
            result["policyError"] = policyError;
        return result;
    }

    private JsonObject AgentMigrationReport(
        string name,
        JsonObject snapshot,
        ToolAuthorizationPolicy? global
    )
    {
        var row = snapshot[name] as JsonObject ?? new JsonObject();
        var report = new JsonObject { ["agent"] = name };
        AgentIsolation isolation;
        try
        {
            isolation = IsolatedToolCompatibility.Metadata(row);
        }
        catch (InvalidDataException error)
        {
            report["error"] = error.Message;
            report["applicable"] = false;
            return report;
        }
        var node = isolation.RecordedNode;
        var expectedNode = node ?? "master";
        report["isolated"] = isolation.Isolated;
        report["node"] = node;
        report["toolRuleCount"] = isolation.Rules.Count;
        report["localRuleCount"] = agents.ExpandedRuleCount(name);
        report["createdBy"] = row["createdBy"]?.DeepClone();
        report["defaultNode"] = row["defaultNode"]?.DeepClone();
        report["inheritable"] = AgentCatalog.Inheritable(row);
        report["inheritors"] = Strings(agents.Inheritors(name));
        var descendants = CreatorDescendants(name, snapshot);
        report["creatorDescendants"] = Strings(descendants);
        report["acknowledgeDescendantsRequired"] = descendants.Length > 0;
        report["retainedMainLayout"] = RetainedMainLayout(name);
        if (row["legacyIsolation"] is JsonObject marker)
            report["migrated"] = marker.DeepClone();

        var sessions = Catalog.OffsetPage(int.MaxValue, 0, agent: name);
        var sessionIds = sessions
            .Select(session => SessionCatalog.Text(session["id"]))
            .OfType<string>()
            .ToHashSet(StringComparer.Ordinal);
        report["sessionCount"] = sessionIds.Count;
        // The catalog shows an unset currentNode as master; apply checks the authority.
        report["placementReview"] = new JsonArray(
            sessions
                .Where(session =>
                    (SessionCatalog.Text(session["currentNode"]) ?? "master") != expectedNode
                )
                .Select(session =>
                    (JsonNode?)
                        new JsonObject
                        {
                            ["sessionId"] = session["id"]?.DeepClone(),
                            ["currentNode"] = session["currentNode"]?.DeepClone(),
                        }
                )
                .ToArray()
        );
        try
        {
            report["timers"] = new JsonArray(
                timers
                    .ListAll(sessionIds.Contains)
                    .OfType<JsonObject>()
                    .Select(timer =>
                    {
                        var view = new JsonObject();
                        foreach (var field in TimerReportFields)
                            if (timer.ContainsKey(field))
                                view[field] = timer[field]?.DeepClone();
                        return (JsonNode?)view;
                    })
                    .ToArray()
            );
        }
        catch (Exception error) when (error is InvalidDataException or InvalidOperationException)
        {
            report["timersError"] = error.Message;
        }
        if (global is not null)
            report["globalRules"] = Strings(GlobalRulesNaming(global, name));

        var blockers = new List<string>();
        if (row.ContainsKey("legacyIsolation"))
            blockers.Add("Agent isolation is already migrated.");
        if (AgentRulePolicy.HasLocalLayer(row["rules"]))
            blockers.Add("Agent already has local rules; merge the generated layer manually.");
        if (agents.Inheritors(name) is { Length: > 0 } inheritors)
            blockers.Add(
                $"Agent '{name}' is inherited by {string.Join(", ", inheritors)}; change their inheritance first."
            );
        if (!row.ContainsKey("legacyIsolation"))
        {
            try
            {
                var plan = IsolationMigrationPlanFor(name, isolation);
                blockers.AddRange(plan.Blockers);
                report["candidate"] = new JsonObject
                {
                    ["rules"] = plan.Rules.DeepClone(),
                    ["rulesDigest"] = plan.Digest,
                    ["notes"] = new JsonArray(
                        plan.Notes.Select(note => (JsonNode?)note.ToJson()).ToArray()
                    ),
                };
            }
            catch (InvalidDataException error)
            {
                blockers.Add(error.Message);
            }
        }
        if (
            node is not null
            && SessionWait.Text(row["defaultNode"]) is { } existing
            && existing != node
        )
            report["defaultNodeConflict"] = existing;
        // Applying again to a migrated Agent reruns only the Session placement backfill. The
        // catalog shows an unset Node as master, so this may include Sessions placed elsewhere.
        if (row.ContainsKey("legacyIsolation"))
            report["needsBackfill"] =
                node is not null && report["placementReview"]!.AsArray().Count > 0;
        report["blockers"] = Strings(blockers);
        report["applicable"] = blockers.Count == 0;
        return report;
    }

    private static bool CreatorChainContains(JsonObject snapshot, string agent, string ancestor)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var current = agent;
        while (
            snapshot[current] is JsonObject row
            && SessionWait.Text(row["createdBy"]) is { } creator
            && seen.Add(creator)
        )
        {
            if (creator == ancestor)
                return true;
            current = creator;
        }
        return false;
    }

    private static IEnumerable<string> GlobalRulesNaming(
        ToolAuthorizationPolicy policy,
        string agent
    )
    {
        foreach (var rule in policy.Value["rules"]!.AsArray().OfType<JsonObject>())
        {
            if (!rule["enabled"]!.GetValue<bool>() || rule["match"] is not JsonObject match)
                continue;
            if (match["agent"] is { } agents
                && !ToolAuthorizationEvaluation.Scalar(agents, AuthorizationFact.Of(agent)))
                continue;
            var named = ToolAuthorizationPolicy.MatcherNames(match["agent"]).Contains(agent);
            if (match["session"] is { } sessions)
                named = ToolAuthorizationPolicy.MatcherNames(sessions).Any(id =>
                    SessionIdentity.IsValid(id) && SessionIdentity.Agent(id) == agent
                    && ToolAuthorizationEvaluation.Scalar(sessions, AuthorizationFact.Of(id)));
            if (match["sessionPattern"] is { } patterns)
                named = ToolAuthorizationPolicy.MatcherNames(patterns).Any(pattern =>
                    pattern.StartsWith(agent + "/", StringComparison.Ordinal)
                    || agent == "main" && !pattern.Contains('/') && !pattern.Contains('*')
                    || !pattern.StartsWith('*') && ToolAuthorizationEvaluation.Pattern(
                        pattern, SessionIdentity.Build(agent, "main")));
            if (named)
                yield return SessionWait.Text(rule["id"]) ?? "";
        }
    }

    private JsonArray ChannelGuestReport()
    {
        var result = new JsonArray();
        JsonObject? channels;
        try
        {
            channels = models.ConfigurationOwner?.CurrentChannels();
        }
        catch (Exception error) when (error is InvalidDataException or IOException)
        {
            return result;
        }
        foreach (var (instance, value) in channels ?? new JsonObject())
            if (value?["guestAgent"] is JsonObject guest)
                result.Add(
                    new JsonObject
                    {
                        ["instance"] = instance,
                        ["agentId"] = guest["agentId"]?.DeepClone(),
                        ["mode"] = guest["mode"]?.DeepClone(),
                        ["isolated"] = guest["isolated"]?.GetValue<bool>() != false,
                        ["template"] = guest["template"]?.DeepClone(),
                        ["node"] = guest["node"]?.DeepClone(),
                    }
                );
        return result;
    }

    private static JsonArray Strings(IEnumerable<string> values) =>
        new(values.Select(value => (JsonNode?)JsonValue.Create(value)).ToArray());

    /// <summary>
    /// Applies the generated migration to one isolated Agent, then records the bound Node
    /// as the current Node of its Sessions that have none. Legacy fields stay as the fence.
    /// For an already migrated Agent only the idempotent backfill runs again, so an
    /// interrupted or partly failed apply can be resumed. Creator descendants are restricted
    /// by the layer too, so they must be acknowledged.
    /// </summary>
    internal async Task<JsonObject> ApplyIsolationMigrationAsync(
        string agent,
        bool acknowledgeDescendants = false,
        CancellationToken token = default
    )
    {
        if (!agents.Exists(agent))
            throw new InvalidDataException("Agent not found.");
        var migrated =
            agents.MetadataSnapshot()[agent] is JsonObject agentRow
            && agentRow.ContainsKey("legacyIsolation");
        IsolationMigrationPlan? applied = null;
        string? conflict = null;
        if (!migrated)
            conflict = await agents.ApplyIsolationMigrationAsync(
                agent,
                isolation =>
                {
                    var plan = IsolationMigrationPlanFor(agent, isolation);
                    var descendants = CreatorDescendants(agent, agents.MetadataSnapshot());
                    if (descendants.Length > 0 && !acknowledgeDescendants)
                        throw new InvalidDataException(
                            $"The generated layer also restricts the Agents created by '{agent}' ({string.Join(", ", descendants)}). Pass acknowledgeDescendants to apply it."
                        );
                    return applied = plan;
                },
                DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
            );
        var node = Isolation(agent).RecordedNode;
        var placement =
            node is null
                ? new JsonObject
                {
                    ["materializedSessions"] = new JsonArray(),
                    ["placementReview"] = new JsonArray(),
                    ["failedSessions"] = new JsonArray(),
                }
                : await MaterializeAgentPlacementAsync(agent, node, token);
        var result = new JsonObject
        {
            ["agent"] = agent,
            ["applied"] = applied is not null,
            ["materializedSessions"] = placement["materializedSessions"]!.DeepClone(),
            ["placementReview"] = placement["placementReview"]!.DeepClone(),
            ["failedSessions"] = placement["failedSessions"]!.DeepClone(),
        };
        if (applied is not null)
        {
            result["ruleCount"] = applied.Rules.Count;
            result["rulesDigest"] = applied.Digest;
            result["notes"] = new JsonArray(
                applied.Notes.Select(note => (JsonNode?)note.ToJson()).ToArray()
            );
        }
        if (conflict is not null)
            result["defaultNodeConflict"] = conflict;
        return result;
    }

    // Returns the Session's existing currentNode, or null after recording `node` for a
    // Session that had none (it already executed there through the binding fallback).
    private async Task<string?> MaterializeCurrentNodeAsync(
        SessionOwner owner,
        string node,
        CancellationToken token
    )
    {
        await WaitForIdentityMutationAsync(owner.Id, token);
        owner.Entry.RequireIdentityAuthority();
        if (!IsCurrentOwner(owner))
            throw new InvalidOperationException("Session owner changed during migration.");
        var current = owner.Entry.WithState(state =>
            SessionWait.Text(state.AuthorityEnvelope["currentNode"])
        );
        if (!string.IsNullOrWhiteSpace(current))
            return current;
        await owner.Entry.SaveLane.CommitNodeAsync(node, clearCwd: false);
        return null;
    }
}
