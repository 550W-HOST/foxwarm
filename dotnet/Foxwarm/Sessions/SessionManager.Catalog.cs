using System.Collections.Concurrent;
using System.Runtime.ExceptionServices;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Storage;

namespace Foxwarm.Sessions;

internal sealed record SessionListSnapshot(
    SessionCatalog Catalog, JsonObject[] Local, string Revision, HostModels Models
) : IDisposable
{
    public void Dispose() => Catalog.Dispose();
}

internal sealed partial class SessionManager
{
    internal async Task<SessionListSnapshot?> OpenListSnapshotAsync()
    {
        if (Catalog is not SessionCatalog file) return null;
        // Resolve the document before pinning a WAL snapshot. The bounded file queries
        // then run synchronously and release the reader before writing the HTTP body.
        HostModels configuration;
        using (HttpRequestTrace.Measure("models"))
            configuration = await models.CaptureAsync().ConfigureAwait(false);
        var reader = file.OpenListSnapshot();
        try
        {
            lock (presentationGate)
                return new(reader, LocalProjections(), reader.Revision + ":" + volatileSequence, configuration);
        }
        catch
        {
            reader.Dispose();
            throw;
        }
    }

    private readonly object presentationGate = new();
    private readonly Dictionary<string, JsonObject> localVisible = new(StringComparer.Ordinal);
    private long volatileSequence;
    internal string PresentationRevision
    {
        get
        {
            var persisted = Catalog is SessionCatalog file ? file.PublishedRevision : Catalog.Revision;
            lock (presentationGate)
                return persisted + ":" + volatileSequence;
        }
    }

    internal JsonObject[] LocalProjections()
    {
        lock (presentationGate)
            return localVisible.Values.Select(row => (JsonObject)row.DeepClone()).ToArray();
    }

    /// <summary>One Session's visible overlay row, or null when it has none. Never loads an owner.</summary>
    internal JsonObject? LocalProjection(string id)
    {
        lock (presentationGate)
            return localVisible.TryGetValue(id, out var row) ? (JsonObject)row.DeepClone() : null;
    }

    private static JsonObject SnapshotProjection(SessionSnapshot snapshot)
    {
        var raw = new JsonObject { ["id"] = snapshot.Id };
        foreach (
            var key in new[]
            {
                "agent",
                "aliases",
                "parentSessionId",
                "displayName",
                "archived",
                "pinned",
                "currentNode",
                "acpBinding",
                "cwd",
                "runtime",
                "externalRuntime",
                "model",
                "effort",
                "childModelDefault",
                "childEffortDefault",
                "vectorIndexPosition",
                "stats",
                "verbose",
                "briefPath",
                "compactThresholdTokens",
                "compactPrewarm",
            }
        )
            SessionCatalog.Copy(snapshot.AuthorityEnvelope, raw, key);
        var meta = new JsonObject
        {
            ["lastMessageTime"] = snapshot.Meta["lastMessageTime"]?.DeepClone(),
            ["messageCount"] = snapshot.History.Count,
        };
        SessionCatalog.Copy(snapshot.Meta, meta, "lastChannel");
        SessionCatalog.Copy(snapshot.Meta, meta, "llmFailed");
        SessionCatalog.Copy(snapshot.Meta, meta, SessionTurnResult.Field);
        if (SessionCatalog.WaitProjection(snapshot.Meta["wait"]) is { } wait)
            meta["wait"] = wait;
        if (SessionQuestions.Projection(snapshot.Meta) is { } questions)
            meta["questions"] = questions;
        raw["meta"] = meta;
        raw["busy"] = snapshot.Busy;
        raw["stopping"] = snapshot.Stopping;
        if (snapshot.BusyStartedAt is { } started)
            raw["busyStartedAt"] = started;
        raw["queueLength"] = snapshot.Queue.Count(SessionCompactor.Ordinary);
        var excerpt = SessionReplyExcerpt.FromHistory(snapshot.History);
        if (excerpt is not null)
            raw["lastReplyExcerpt"] = excerpt;
        else if (!SessionReplyExcerpt.HasContextBlock(snapshot.History))
            raw["lastReplyExcerpt"] = null;
        return raw;
    }

    private async Task PublishCatalogSnapshotAsync(SessionSnapshot snapshot, IdentitySlot slot)
    {
        lock (lifecycle)
            if (
                !identities.TryGetValue(snapshot.Id, out var current)
                || current != slot
                || slot.Retired
            )
                throw new InvalidOperationException(
                    "Session authority lifetime is no longer current."
                );
        var projection = SnapshotProjection(snapshot);
        if (finalCatalogRows is { } batch)
        {
            batch.Enqueue(projection);
            return;
        }
        await Catalog
            .PublishAuthorityAsync(projection, slot.Creating && !slot.CatalogCreated)
            .ConfigureAwait(false);
        slot.CatalogCreated = true;
    }

    // Only final strict saves publish here: admission, owner mutations, accepted turns,
    // timers and ToolScript have drained. Collect bounded projections, never histories.
    private volatile ConcurrentQueue<JsonObject>? finalCatalogRows;

    private async Task SaveFinalOwnersAsync(SessionOwner[] owners)
    {
        foreach (var group in owners.Chunk(64))
        {
            var rows = new ConcurrentQueue<JsonObject>();
            finalCatalogRows = rows;
            Exception? saveError = null;
            try
            {
                await Parallel.ForEachAsync(
                    group,
                    new ParallelOptions { MaxDegreeOfParallelism = 4 },
                    async (owner, _) =>
                    {
                        if (owner.Entry.Retired)
                            return;
                        try
                        {
                            await owner.Entry.SaveLane.SaveStrictAsync();
                        }
                        catch (StorageFencedException)
                        {
                            // This owner must keep its last durable checkpoint. Handle the refusal
                            // per lane so a concurrent, unrelated save failure still fails shutdown.
                            Console.Error.WriteLine(
                                $"Warning: the storage fence refused the final save for Session '{owner.Id}'. Only its last saved state is available."
                            );
                        }
                    }
                );
            }
            catch (Exception error)
            {
                saveError = error;
            }
            finally
            {
                finalCatalogRows = null;
            }
            // The store also submits a projection on a known post-rename durability error.
            // Publish every submitted row, including when another file failed before rename.
            try
            {
                await Catalog.PublishFinalAuthoritiesAsync(rows.ToArray());
            }
            catch (StorageFencedException)
            {
                // Ownership can also end between the authority commits and this transaction.
                // Continue teardown unless a save above failed for another reason.
                foreach (var row in rows)
                    Console.Error.WriteLine(
                        $"Warning: the storage fence refused the final catalog update for Session '{row["id"]}'. Its snapshot was saved."
                    );
            }
            catch (Exception error)
            {
                throw new AuthorityCommittedException(
                    "Session authority committed, but final catalog publication failed.",
                    saveError is null ? error : new AggregateException(saveError, error)
                );
            }
            if (saveError is not null)
                ExceptionDispatchInfo.Throw(saveError);
        }
    }

    private static SessionMetadata Metadata(JsonObject row)
    {
        row = ExternalRuntimeState.Current(row);
        static long N(JsonNode? node) => (long)(SessionCatalog.Number(node) ?? 0);
        static string? T(JsonNode? node) => SessionCatalog.Text(node);
        return new(
            T(row["id"])!,
            T(row["agent"]) ?? "main",
            T(row["parentSessionId"]),
            T(row["displayName"]),
            SessionCatalog.Flag(row["busy"]),
            SessionCatalog.Flag(row["stopping"]),
            SessionCatalog.Number(row["busyStartedAt"]) is { } start ? (long)start : null,
            (int)N(row["queueLength"]),
            (int)N(row["meta"]?["messageCount"]),
            0,
            0,
            SessionCatalog.Number(row["meta"]?["lastMessageTime"]) ?? 0,
            SessionCatalog.Flag(row["archived"]),
            SessionCatalog.Flag(row["pinned"]),
            ExternalRuntimeState.IsExternalKind(T(row["runtime"]))
                ? T(row["externalRuntime"]?["model"])
                : T(row["model"]),
            T(row["effort"]),
            SessionCatalog.Number(row["stats"]?["totalCachedTokens"]) ?? 0,
            SessionCatalog.Number(row["stats"]?["totalInputTokens"]) ?? 0,
            SessionCatalog.Number(row["stats"]?["totalOutputTokens"]) ?? 0,
            SessionCatalog.WaitProjection(row["meta"]?["wait"]),
            T(row["childModelDefault"]),
            T(row["childEffortDefault"]),
            SessionCatalog.Number(row["compactThresholdTokens"]),
            T(row["compactPrewarm"]),
            Cost: SessionCatalog.Number(row["stats"]?["totalCost"]),
            LlmFailed: SessionCatalog.Flag(row["meta"]?["llmFailed"]),
            Runtime: T(row["runtime"]) ?? "foxwarm",
            ExternalRuntime: row["externalRuntime"]?.DeepClone() as JsonObject,
            Questions: SessionCatalog.QuestionProjection(row["meta"]?["questions"]),
            Brief: row["brief"] as JsonObject,
            LastReplyExcerpt: T(row["lastReplyExcerpt"]),
            LastResultAt: SessionCatalog.Number(row["meta"]?[SessionTurnResult.Field])
        );
    }

    internal SessionMetadata? CatalogMetadata(string requested)
    {
        var resolution = Catalog.Resolve(requested);
        return SessionCatalog.Text(resolution["sessionId"]) is { } id && Catalog.Get(id) is { } row
            ? Metadata(row)
            : null;
    }

    private SessionMetadata OverlayMainMetadata(SessionMetadata value) => OverlayMainMetadata(value, Catalog.Get(value.Id));

    private static SessionMetadata OverlayMainMetadata(SessionMetadata value, JsonObject? main)
    {
        if (main is null)
            return value;
        return value with
        {
            Agent = SessionCatalog.Text(main["agent"])!,
            ParentSessionId = SessionCatalog.Text(main["parentSessionId"]),
            DisplayName = SessionCatalog.Text(main["displayName"]),
            Archived = SessionCatalog.Flag(main["archived"]),
            Pinned = SessionCatalog.Flag(main["pinned"]),
            Brief = main["brief"] as JsonObject,
            LastReplyExcerpt =
                value.LastReplyExcerpt
                ?? (
                    value.PreserveCatalogReplyExcerpt
                        ? SessionCatalog.Text(main["lastReplyExcerpt"])
                        : null
                ),
        };
    }

    private void CaptureLocalProjection(SessionOwner owner, SessionMetadata meta, JsonObject? persisted)
    {
        if (!IsCurrentOwner(owner))
            return;
        var context = ExecutionPlacement(owner);
        var runtime = owner.RuntimeSnapshot(meta);
        var execs = RunningExecs(owner);
        var runningExecs = execs.Length;
        var active =
            runningExecs > 0
            || runtime["processing"]?.GetValue<bool>() == true
            || meta.Busy
            || meta.Stopping
            || meta.QueueLength > 0
            || meta.Wait is not null
            || owner.ToolActive
            || owner.Compacting
            || runtime["compaction"] is not null;
        var projected = new JsonObject
        {
            ["id"] = meta.Id,
            ["agent"] = meta.Agent,
            ["parentSessionId"] = meta.ParentSessionId,
            ["busy"] = meta.Busy,
            ["stopping"] = meta.Stopping,
            ["busyStartedAt"] = meta.BusyStartedAt,
            ["queueLength"] = meta.QueueLength,
            ["runtime"] = meta.Runtime,
            ["externalRuntime"] = meta.ExternalRuntime?.DeepClone(),
            ["model"] = meta.Model,
            ["effort"] = meta.Effort,
            ["childModelDefault"] = meta.ChildModel,
            ["childEffortDefault"] = meta.ChildEffort,
            ["compactThresholdTokens"] = meta.CompactThreshold,
            ["compactPrewarm"] = meta.CompactPrewarm,
            ["meta"] = new JsonObject
            {
                ["lastMessageTime"] = meta.LastMessageTime,
                ["messageCount"] = meta.MessageCount,
                ["wait"] = meta.Wait?.DeepClone(),
                ["questions"] = meta.Questions?.DeepClone(),
                ["llmFailed"] = meta.LlmFailed,
                [SessionTurnResult.Field] = meta.LastResultAt,
            },
            ["stats"] = new JsonObject
            {
                ["totalCachedTokens"] = meta.CachedTokens,
                ["totalInputTokens"] = meta.InputTokens,
                ["totalOutputTokens"] = meta.OutputTokens,
            },
            ["currentNode"] = context.Node,
            ["cwd"] = context.Cwd,
            ["_toolActive"] = owner.ToolActive,
            ["_compacting"] = owner.Compacting,
        };
        if (meta.Cost is double cost)
            projected["stats"]!["totalCost"] = cost;
        // Signature contains only list-visible bounded data, never messages or queue bodies.
        if (meta.Effort is null)
            projected.Remove("effort");
        if (meta.ChildEffort is null)
            projected.Remove("childEffortDefault");
        if (meta.CompactPrewarm is null)
            projected.Remove("compactPrewarm");
        projected = SessionCatalog
            .Project(projected)
            .AlsoRuntimeFlags(owner.ToolActive, owner.Compacting);
        if (active)
            projected["_runtimeState"] = runtime;
        // Volatile only: a Session keeps its local projection while background commands run.
        if (runningExecs > 0)
        {
            projected["_runningExecs"] = runningExecs;
            // Where they run, which need not be the Session's current Node.
            var nodes = new JsonObject();
            foreach (var group in execs.GroupBy(exec => exec.NodeId, StringComparer.Ordinal))
                nodes[group.Key] = group.Count();
            projected["_runningExecNodes"] = nodes;
        }
        if (persisted is not null)
        {
            SessionCatalog.Copy(persisted, projected, "briefPath");
            SessionCatalog.OverlayMain(projected, persisted);
        }
        if (meta.LastReplyExcerpt is { Length: > 0 } lastReplyExcerpt)
            projected["lastReplyExcerpt"] = lastReplyExcerpt;
        else
            projected.Remove("lastReplyExcerpt");
        var differs =
            persisted is null
            || !JsonNode.DeepEquals(VisibleSignature(projected), VisibleSignature(persisted));
        lock (presentationGate)
        {
            if (!active && !differs)
            {
                if (localVisible.Remove(owner.Id))
                    volatileSequence++;
                return;
            }
            if (
                !localVisible.TryGetValue(owner.Id, out var prior)
                || !JsonNode.DeepEquals(prior, projected)
            )
            {
                localVisible[owner.Id] = projected;
                volatileSequence++;
            }
        }
    }

    private static JsonObject VisibleSignature(JsonObject row)
    {
        var signature = new JsonObject();
        foreach (
            var field in new[]
            {
                "runtime",
                "externalRuntime",
                "model",
                "effort",
                "childModelDefault",
                "childEffortDefault",
                "compactPrewarm",
                "currentNode",
                "cwd",
                "lastReplyExcerpt",
            }
        )
            signature[field] = SessionCatalog.Text(row[field]);
        foreach (var field in new[] { "busy", "stopping", "_toolActive", "_compacting" })
            signature[field] = SessionCatalog.Flag(row[field]);
        signature["compactThresholdTokens"] = SessionCatalog.Number(row["compactThresholdTokens"]);
        signature["busyStartedAt"] = SessionCatalog.Number(row["busyStartedAt"]);
        signature["queueLength"] = SessionCatalog.Number(row["queueLength"]) ?? 0;
        foreach (var field in new[] { "messageCount", "lastMessageTime" })
            signature[field] = SessionCatalog.Number(row["meta"]?[field]) ?? 0;
        foreach (
            var field in new[] { "totalCachedTokens", "totalInputTokens", "totalOutputTokens" }
        )
            signature[field] = SessionCatalog.Number(row["stats"]?[field]) ?? 0;
        signature["totalCost"] = SessionCatalog.Number(row["stats"]?["totalCost"]);
        signature["runtimeState"] = row["_runtimeState"]?.DeepClone();
        signature["llmFailed"] = SessionCatalog.Flag(row["meta"]?["llmFailed"]);
        signature[SessionTurnResult.Field] = SessionCatalog.Number(row["meta"]?[SessionTurnResult.Field]);
        signature["wait"] = SessionCatalog.WaitProjection(row["meta"]?["wait"]);
        signature["questions"] = SessionCatalog.QuestionProjection(row["meta"]?["questions"]);
        return signature;
    }

    private JsonObject[] MetadataRows()
    {
        var rows = Catalog
            .List()
            .ToDictionary(row => SessionCatalog.Text(row["id"])!, StringComparer.Ordinal);
        foreach (var local in LocalProjections())
            rows[SessionCatalog.Text(local["id"])!] = local;
        return rows.Values.ToArray();
    }

    internal JsonObject[] CatalogPresentations(string[] ids, bool includeLocal)
    {
        var render = PreparePresentations(ids, includeLocal);
        return render is null ? [] : render(models.Capture());
    }

    internal async Task<JsonObject[]> CatalogPresentationsAsync(
        string[]? ids, bool includeLocal, SessionListSnapshot? view = null
    )
    {
        Func<HostModels, JsonObject[]>? render;
        using (HttpRequestTrace.Measure("prepare"))
            render = await (view?.Catalog ?? Catalog).QueryAsync(() => PreparePresentations(ids, includeLocal, view)).ConfigureAwait(false);
        if (render is null) return [];
        HostModels snapshot;
        using (HttpRequestTrace.Measure("models"))
            snapshot = view?.Models ?? await models.CaptureAsync().ConfigureAwait(false);
        using (HttpRequestTrace.Measure("build"))
            return render(snapshot);
    }

    // Collect catalog and archive data first. Rendering uses the model configuration, which
    // can read its own tenant documents; it must run outside the catalog transaction and gate.
    private Func<HostModels, JsonObject[]>? PreparePresentations(
        string[]? ids, bool includeLocal, SessionListSnapshot? view = null
    )
    {
        var catalog = view?.Catalog ?? Catalog;
        var all = new Dictionary<string, JsonObject>(StringComparer.Ordinal);
        var rows = ids is null ? catalog.List() : ids.Distinct(StringComparer.Ordinal).Chunk(200).SelectMany(catalog.GetMany);
        foreach (var row in rows)
            all[SessionCatalog.Text(row["id"])!] = row;
        var current = view?.Local ?? LocalProjections();
        var currentMain = new Dictionary<string, JsonObject>(all, StringComparer.Ordinal);
        if (includeLocal)
            foreach (
                var chunk in current
                    .Select(row => SessionCatalog.Text(row["id"])!)
                    .Where(id => !currentMain.ContainsKey(id))
                    .Chunk(200)
            )
            foreach (var row in catalog.GetMany(chunk))
                currentMain[SessionCatalog.Text(row["id"])!] = row;
        foreach (var local in current)
        {
            var id = SessionCatalog.Text(local["id"])!;
            if (!includeLocal && !all.ContainsKey(id))
                continue;
            var copy = (JsonObject)local.DeepClone();
            if (currentMain.GetValueOrDefault(id) is { } main)
                SessionCatalog.OverlayMain(copy, main);
            all[id] = copy;
        }
        if (all.Count == 0)
            return null;
        var scopes = new Dictionary<string, JsonObject>(StringComparer.Ordinal);
        var childCounts = new Dictionary<string, long>(StringComparer.Ordinal);
        var subtreeTimes = new Dictionary<string, double>(StringComparer.Ordinal);
        foreach (var chunk in all.Keys.Chunk(200))
        {
            foreach (var pair in catalog.SubtreeTimes(chunk))
                subtreeTimes[pair.Key] = pair.Value;
            foreach (var pair in catalog.Scopes(chunk))
                scopes[pair.Key] = pair.Value;
            foreach (var pair in catalog.ChildCounts(chunk))
                childCounts[pair.Key] = pair.Value;
        }
        var archive = HttpRequestTrace.Measure("archive");
        var sequences = Storage.Archive.SequenceCounts(all.Keys.ToArray());
        archive.Dispose();
        var ancestry = PresentationAncestry(all, current, catalog);
        return snapshot => all
            .Values.Select(row =>
            {
                var id = SessionCatalog.Text(row["id"])!;
                var dto = SessionPresentation.Build(
                    Metadata(row),
                    snapshot,
                    id => ancestry.GetValueOrDefault(id),
                    SessionCatalog.Flag(row["_toolActive"]),
                    SessionCatalog.Flag(row["_compacting"])
                );
                if (row["_runtimeState"] is JsonObject runtime)
                    dto["runtimeState"] = runtime.DeepClone();
                if (row["_runningExecs"] is JsonNode runningExecs)
                    dto["runningExecs"] = runningExecs.DeepClone();
                dto["aliases"] = row["aliases"]?.DeepClone() ?? new JsonArray();
                dto["currentNode"] = Capabilities.MasterNode
                    ? row["currentNode"]?.DeepClone()
                    : PresentedNode(SessionCatalog.Text(row["currentNode"]) ?? "master", false);
                dto["cwd"] = row["cwd"]?.DeepClone();
                if (scopes.TryGetValue(id, out var scope))
                {
                    dto["parentSessionId"] = scope["parentSessionId"]?.DeepClone();
                    dto["pinned"] = scope["pinned"]?.DeepClone();
                    dto["agent"] = scope["agent"]?.DeepClone();
                }
                dto["childTotal"] = childCounts.GetValueOrDefault(id);
                // Newest message among the row and its real descendants; Sidebar tree ordering
                // only. A running local row can be newer than its persisted catalog value.
                dto["subtreeActivityTime"] = Math.Max(
                    subtreeTimes.GetValueOrDefault(id),
                    SessionCatalog.Number(row["meta"]?["lastMessageTime"]) ?? 0
                );
                var sequence = sequences.GetValueOrDefault(id);
                dto["sequenceMessageCount"] = sequence.Count;
                dto["latestMessageSeq"] = sequence.Latest;
                return dto;
            })
            .ToArray();
    }

    private Dictionary<string, SessionMetadata> PresentationAncestry(
        Dictionary<string, JsonObject> supplied,
        JsonObject[] current,
        ISessionCatalogStore catalog
    )
    {
        var records = new Dictionary<string, JsonObject>(supplied, StringComparer.Ordinal);
        var local = current.ToDictionary(
            row => SessionCatalog.Text(row["id"])!,
            StringComparer.Ordinal
        );
        var result = records.ToDictionary(
            pair => pair.Key,
            pair => Metadata(pair.Value),
            StringComparer.Ordinal
        );
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var pending = records
            .Values.Select(row => SessionCatalog.Text(row["parentSessionId"]))
            .OfType<string>()
            .Distinct(StringComparer.Ordinal)
            .ToArray();
        while (pending.Length > 0)
        {
            var next = new List<string>();
            foreach (var chunk in pending.Where(seen.Add).Chunk(200))
            {
                var resolved = catalog.ResolveMany(chunk);
                var ids = resolved
                    .Values.Select(row => SessionCatalog.Text(row["sessionId"]))
                    .OfType<string>()
                    .Distinct(StringComparer.Ordinal)
                    .ToArray();
                foreach (var row in catalog.GetMany(ids))
                {
                    var id = SessionCatalog.Text(row["id"])!;
                    if (local.TryGetValue(id, out var hot))
                    {
                        var copy = (JsonObject)hot.DeepClone();
                        SessionCatalog.OverlayMain(copy, row);
                        records[id] = copy;
                    }
                    else
                        records[id] = row;
                }
                foreach (var request in chunk)
                {
                    if (
                        SessionCatalog.Text(resolved[request]["sessionId"]) is not { } id
                        || !records.TryGetValue(id, out var row)
                    )
                        continue;
                    result[request] = Metadata(row);
                    if (SessionCatalog.Text(row["parentSessionId"]) is { } parent)
                        next.Add(parent);
                }
            }
            pending = next.Distinct(StringComparer.Ordinal).ToArray();
        }
        return result;
    }

    /// <summary>
    /// Every cataloged Session's search fields (<see cref="SessionSearchRow"/>), with a resident
    /// owner's live values, from one catalog read and no projection. The model keys follow the
    /// presentation: the effective model key (the default when none is set) and the child default.
    /// </summary>
    internal async Task<SessionSearchRow[]> SearchRowsAsync(SessionListSnapshot? view = null)
    {
        var local = (view?.Local ?? LocalProjections())
            .ToDictionary(row => SessionCatalog.Text(row["id"])!, StringComparer.Ordinal);
        var store = view?.Catalog ?? Catalog;
        var rows = await store.QueryAsync(() => store.List()).ConfigureAwait(false);
        var catalog = view?.Models ?? await models.CaptureAsync().ConfigureAwait(false);
        var agentNames = new Dictionary<string, string?>(StringComparer.Ordinal);
        string? AgentName(string agent) =>
            agentNames.TryGetValue(agent, out var name) ? name : agentNames[agent] = agents.DisplayName(agent);
        return rows
            .Select(main =>
            {
                var row = main;
                if (local.TryGetValue(SessionCatalog.Text(main["id"])!, out var hot))
                {
                    row = view is null ? hot : (JsonObject)hot.DeepClone();
                    SessionCatalog.OverlayMain(row, main);
                }
                var meta = Metadata(row);
                var external = ExternalRuntimeState.IsExternalKind(meta.Runtime);
                var agent = SessionCatalog.Text(main["agent"]) ?? meta.Agent;
                return new SessionSearchRow(
                    meta.Id,
                    meta.DisplayName,
                    agent,
                    (row["aliases"] as JsonArray ?? [])
                        .Select(SessionCatalog.Text)
                        .OfType<string>()
                        .ToArray(),
                    SessionCatalog.Text(row["currentNode"]) is { } node ? PresentedNode(node, Capabilities.MasterNode) : null,
                    SessionCatalog.Text(row["cwd"]),
                    external ? meta.Model
                        : meta.Model is not null && catalog.Contains(meta.Model)
                            ? catalog.Canonical(meta.Model)
                        : catalog.DefaultKey,
                    external ? null : catalog.Canonical(meta.ChildModel),
                    meta.ParentSessionId,
                    meta.Archived,
                    meta.LastMessageTime,
                    AgentName(agent), meta.Pinned, SessionRuntimeState.Running(row), meta.QueueLength > 0,
                    (SessionCatalog.Number(meta.Questions?["open"]) ?? 0) > 0, meta.MessageCount == 0
                );
            })
            .ToArray();
    }

    internal JsonObject[] ListPresentations()
    {
        // Explicit legacy external API: unbounded output, unlike normal bounded navigation.
        var ids = Catalog.List().Select(row => SessionCatalog.Text(row["id"])!).ToArray();
        return CatalogPresentations(ids, true);
    }

    internal async Task<PresentationChange> ChangePresentationAsync(
        Func<ISessionCatalogStore, Task<PresentationChange>> action
    )
    {
        var change = await action(Catalog).ConfigureAwait(false);
        try
        {
            var changed = new List<(SessionOwner Owner, JsonObject Row)>();
            foreach (var id in change.ChangedIds)
                if (FindCanonical(id) is { } owner)
                {
                    var row = await SyncHotParentAsync(owner).ConfigureAwait(false);
                    if (row is not null)
                        changed.Add((owner, row));
                }
            foreach (var (owner, row) in changed)
                if (IsCurrentOwner(owner))
                    owner.PublishStateChanged(row);
        }
        catch (Exception error)
        {
            throw new PresentationCommittedException(change, error);
        }
        return change;
    }

    private async Task<JsonObject?> SyncHotParentAsync(SessionOwner owner)
    {
        while (true)
        {
            var (revision, row) = await Catalog.QueryAsync(() =>
                (Catalog.Revision, Catalog.Get(owner.Id))
            ).ConfigureAwait(false);
            var parent = SessionCatalog.Text(row?["parentSessionId"]);
            owner.Entry.WithState(state =>
            {
                if (parent is null)
                    state.AuthorityEnvelope.Remove("parentSessionId");
                else
                    state.AuthorityEnvelope["parentSessionId"] = parent;
            });
            if (revision == Catalog.Revision)
                return row;
        }
    }

    internal void ReplyToCommand(string id, string text)
    {
        var data = new JsonObject
        {
            ["role"] = "assistant",
            ["parts"] = new JsonArray(new JsonObject { ["text"] = text }),
            ["__meta"] = new JsonObject
            {
                ["timestamp"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                ["channelUserId"] = id,
                ["username"] = "webui",
                ["platform"] = "webui",
                ["temporary"] = true,
                ["isCommandResponse"] = true,
            },
        };
        using var use = Find(id) is { } owner ? TryUseOwner(owner) : null;
        if (use is not null)
            use.Owner.Emit(SessionEventKind.CommandReply, data);
        else
            Changed?.Invoke(new(id, SessionEventKind.CommandReply, data));
    }

    // An explicit rename by the user or an Agent. A name it sets is never replaced by an
    // automatic title, even one equal to the welcome topic's prepared name; clearing it leaves
    // the Session to be titled by its first message, if that is still to come.
    internal Task RenameAsync(string id, string? name)
    {
        Catalog.Rename(id, name);
        var owner = Find(id);
        if (owner is not null)
            owner.AutoTitle.UserNamed = name is not null;
        owner?.PublishStateChanged();
        return Task.CompletedTask;
    }

    internal bool RenameIfUnnamed(string id, string name, string? provisional = null)
    {
        if (!Catalog.RenameIfUnnamed(id, name, provisional))
            return false;
        Find(id)?.PublishStateChanged();
        return true;
    }
}

internal static class CatalogRuntimeFlags
{
    internal static JsonObject AlsoRuntimeFlags(this JsonObject row, bool tool, bool compacting)
    {
        row["_toolActive"] = tool;
        row["_compacting"] = compacting;
        return row;
    }
}
