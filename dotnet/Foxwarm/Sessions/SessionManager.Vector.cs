using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using Foxwarm.Vector;

namespace Foxwarm.Sessions;

internal sealed partial class SessionManager
{
    private readonly ConcurrentDictionary<long, Task> vectorHooks = new();
    private long vectorHookId;

    private static void VectorDiagnostic(string code, string id)
    {
        try
        {
            Console.Error.WriteLine("Vector " + code + " session=" + VectorText.SafeClip(id, 160));
        }
        catch { }
    }

    private void OnArchiveCommitted(
        SessionSnapshot snapshot,
        IReadOnlyList<ArchiveMessageRecord> messages,
        IReadOnlyList<ArchiveBlockRecord> blocks
    )
    {
        if (!Vector.Configuration.Enabled)
            return;
        var id = snapshot.Id;
        var seq = snapshot.NextMessageSeq - 1;
        var block = Math.Max(
            0,
            (long)(SessionWait.Number(snapshot.AuthorityEnvelope["nextBlockId"]) ?? 1) - 1
        );
        var tokens = messages.LastOrDefault() is { } last
            ? VectorText.Tokens(VectorText.Message(last.Message))
            : 0;
        TrackVectorHook(
            async () =>
            {
                await Vector.ScheduleAsync(id, seq, tokens, block);
            },
            id
        );
        foreach (var record in blocks.Where(record => record.MemoryFacts is { Count: > 0 }))
            TrackVectorHook(() => Vector.FactsAsync(record), id);
    }

    private void TrackVectorHook(Func<Task> run, string session)
    {
        var id = Interlocked.Increment(ref vectorHookId);
        // Run outside the authority/save publication stack. Derivative failures never change commit success.
        var task = Task.Run(async () =>
        {
            try
            {
                await run();
            }
            catch
            {
                VectorDiagnostic("VECTOR_COMMITTED_HOOK_FAILED", session);
            }
        });
        vectorHooks[id] = task;
        _ = ForgetVectorHookAsync(id, task);
    }

    private async Task ForgetVectorHookAsync(long id, Task task)
    {
        await task;
        vectorHooks.TryRemove(id, out _);
    }

    private async Task DrainVectorHooksAsync()
    {
        while (!vectorHooks.IsEmpty)
            await Task.WhenAll(vectorHooks.Values);
    }

    internal async Task<long> ForceVectorIndexAsync(SessionOwner owner)
    {
        owner.Entry.RequireIdentityAuthority();
        var snapshot = owner.Entry.Snapshot();
        var indexed = await Vector.ForceAsync(
            owner.Id,
            snapshot.NextMessageSeq - 1,
            Math.Max(
                0,
                (long)(SessionWait.Number(snapshot.AuthorityEnvelope["nextBlockId"]) ?? 1) - 1
            )
        );
        await owner.Entry.SaveLane.CommitVectorCompatibilityAsync();
        return indexed;
    }

    internal bool VectorCanonicalSourceAllowed(string sourceId, VectorSearchOptions scope)
    {
        var canonical = ArchiveReader(sourceId).CanonicalSessionId;
        if (scope.LineageSessions is { Count: > 0 } lineage)
            return lineage.Any(entry =>
                ArchiveReader(entry.SessionId).CanonicalSessionId == canonical
            );
        if (scope.SessionIds is { Length: > 0 } ids)
            return ids.Any(id => ArchiveReader(id).CanonicalSessionId == canonical);
        // Agent-scoped model recall must satisfy the same canonical target contract as explicit recall.
        // Canonical identity survives catalog deletion; historical Archive/dense Agent metadata does not grant authority.
        // Every-Agent recall (no Agent, no Session) admits any canonical source.
        return scope.Agent is null || SessionIdentity.Agent(canonical) == scope.Agent;
    }

    // The every-Agent value of recall's agentName.
    internal const string AllAgents = "*";

    // Argument combinations of semantic recall, checked by the handler before it searches.
    // Policy compares the raw agentName, so it is used exactly as written: surrounding
    // whitespace is refused rather than trimmed into a different Agent.
    internal static void ValidateVectorScopeArguments(JsonObject args)
    {
        if (!args.ContainsKey("agentName"))
            return;
        if (
            SessionWait.Text(args["agentName"]) is not string agent
            || agent != AllAgents && !SessionIdentity.IsValidAgent(agent)
        )
            throw new InvalidDataException(
                "agentName must be an Agent name, or * for every Agent."
            );
        if (
            SessionWait.Text(args["vector_query"]) is not string query
            || SessionGoal.Trim(query).Length == 0
        )
            throw new InvalidDataException("agentName requires vector_query.");
        if (SessionGoal.Trim(SessionWait.Text(args["sessionId"]) ?? "").Length > 0)
            throw new InvalidDataException("agentName cannot be combined with sessionId.");
        if (SessionWait.Text(args["scope"]) == "current-session")
            throw new InvalidDataException(
                "agentName cannot be combined with scope current-session."
            );
    }

    internal (VectorSearchOptions Options, string Scope, string? SessionId) ResolveVectorScope(
        SessionOwner source,
        JsonObject args
    )
    {
        ValidateVectorScopeArguments(args);
        var targetId = SessionGoal.Trim(SessionWait.Text(args["sessionId"]) ?? "");
        var scope = SessionWait.Text(args["scope"]) ?? "current-agent";
        if (scope is not ("current-session" or "current-agent"))
            throw new InvalidDataException("scope must be current-session or current-agent.");
        if (SessionWait.Text(args["agentName"]) is { } agent && agent != source.Agent)
        {
            if (agent == AllAgents)
                return (new(), "all-agents", null);
            if (!agents.Exists(agent))
                throw new InvalidDataException($"Agent `{agent}` not found.");
            return (new(Agent: agent), "agent:" + agent, null);
        }
        string? canonical = null;
        if (targetId.Length > 0)
        {
            // Like exact recall, a Session of another Agent is governed by tool authorization.
            canonical = SessionCatalog.Text(Catalog.Resolve(targetId)["sessionId"]);
            if (canonical is null)
                throw new InvalidDataException($"Session `{targetId}` not found.");
        }
        if (canonical is not null || scope == "current-session")
        {
            canonical ??= source.Id;
            var lineage = ArchiveReader(canonical).VectorLineage();
            return (
                lineage.Count > 0 ? new(LineageSessions: lineage) : new(SessionIds: [canonical]),
                "current-session",
                canonical
            );
        }
        return (new(Agent: source.Agent), "current-agent", null);
    }
}
