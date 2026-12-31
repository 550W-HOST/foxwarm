using System.Text;
using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

internal sealed partial class SessionManager
{
    private static readonly string[] RuntimeFields =
    [
        "runtime", "externalRuntime", "acpSelection", "acpControls", AcpHistory.Key,
        "savedFoxwarmSelection", "model", "effort", "persistentMemorySnapshot",
        AgentMemory.ProfileKey, AgentMemory.WebSearchKey, "pruningEstimate", "indexingState",
        "vectorIndexPosition", "nextBlockId",
    ];

    private static readonly string[] RuntimeBaselines =
        // The next native attempt still compares against its last adopted placement.
        ["lastRuntimeNode", "lastRuntimeCwd", "llmFailed"];

    internal async Task<JsonObject> SwitchRuntimeAsync(SessionOwner owner, string? runtime, bool preview,
        string? from = null, long? historyVersion = null, long? nextMessageSeq = null)
    {
        if (!Accepting)
            throw new HostShuttingDownException();
        using var mutation = BeginOwnerMutation(owner);
        var entry = owner.Entry;
        var snapshot = entry.Snapshot();
        var current = ExternalRuntimeState.RuntimeName(snapshot.AuthorityEnvelope) ?? ExternalRuntimeState.Foxwarm;
        var catalog = models.Capture();
        if (runtime is null)
        {
            var choices = new JsonArray();
            if (catalog.All.Count > 0)
                choices.Add(JsonValue.Create(ExternalRuntimeState.Foxwarm));
            if (Capabilities.ClaudeRuntime)
                foreach (var option in AcpRuntimes.Values)
                    if (option.UnavailableReason(this) is null)
                        choices.Add(JsonValue.Create(option.Name));
            return new JsonObject { ["runtime"] = current, ["choices"] = choices };
        }
        var target = ExternalRuntimeState.ValidateSelection(runtime);
        if (target == current)
            throw new InvalidDataException("This Session already uses the selected runtime.");
        if (snapshot.AuthorityEnvelope.ContainsKey("acpBinding"))
            throw new InvalidOperationException("Editor-bound Sessions cannot switch runtimes.");
        RequireRuntimeAvailable(target);
        var external = ExternalRuntimeState.IsExternalSelection(target);
        if (external)
        {
            if (!AcpRuntimes.TryGetValue(target, out var config))
                throw new InvalidDataException(AcpRuntimeConfiguration.UnknownSelection(AcpRuntimes));
            if (config.UnavailableReason(this) is { } reason)
                throw new InvalidOperationException(reason);
        }
        else if (catalog.All.Count == 0)
            throw new InvalidOperationException("Configure a Foxwarm model before switching.");
        if ((from is not null && from != current)
            || (historyVersion is not null && historyVersion != snapshot.HistoryVersion)
            || (nextMessageSeq is not null && nextMessageSeq != snapshot.NextMessageSeq))
            throw new InvalidOperationException("Session changed. Preview the switch again.");

        var busy = false;
        if (!preview && !entry.TryBeginHistoryMutation(out busy, out _))
            throw new InvalidOperationException("Session history change is already in progress.");
        try
        {
            if (owner.Compactor.Active)
                throw new InvalidOperationException("Wait for compaction to finish before switching runtimes.");
            if (!preview && (busy || snapshot.Busy || snapshot.Stopping || owner.LiveCall is not null
                || entry.FastThread?.Running == true))
                throw new InvalidOperationException("Wait for the Session to be idle before switching runtimes.");
            if (SessionRuntimeState.WaitProjection(snapshot.Meta) is not null)
                throw new InvalidOperationException("End the Session's wait before switching runtimes.");
            var source = snapshot.AuthorityEnvelope;
            var envelope = (JsonObject)source.DeepClone();
            var interrupted = ExternalRuntimeState.Interrupted(source);
            var boundary = RuntimeTransfer.Boundary(snapshot);
            var info = new JsonObject
            {
                ["from"] = current,
                ["to"] = target,
                ["historyVersion"] = snapshot.HistoryVersion,
                ["nextMessageSeq"] = snapshot.NextMessageSeq,
                ["interrupted"] = interrupted,
            };
            envelope.Remove("acpControls");
            envelope.Remove("acpSelection");
            envelope.Remove("pruningEstimate");
            envelope.Remove("indexingState");
            envelope.Remove("vectorIndexPosition");
            var history = snapshot.History;
            List<ArchiveBlockRecord> blocks = [];
            if (external)
            {
                var transfer = RuntimeTransfer.ForExternal(snapshot, owner.Archive, catalog, boundary,
                    RuntimeTransfer.PromptBytes, Capabilities.MasterNode);
                info["messages"] = transfer.Messages;
                info["summaries"] = transfer.Summaries;
                info["images"] = transfer.Images.Length;
                info["textBytes"] = Encoding.UTF8.GetByteCount(transfer.Text);
                info["omitted"] = transfer.Omitted;
                info["pruned"] = transfer.Pruned;
                if (preview)
                    return info;
                var checkpoint = ExternalRuntimeState.NewCheckpoint(target);
                checkpoint[RuntimeTransfer.Pending] = boundary;
                if (interrupted || SessionCatalog.Flag(source["externalRuntime"]?[RuntimeTransfer.Continue])
                    || !ExternalRuntimeState.IsExternal(source) && SessionContinuation.IsIncomplete(history))
                    checkpoint[RuntimeTransfer.Continue] = true;
                if (source["externalRuntime"]?["lastUserSeq"] is { } user && SessionWait.Number(user) > boundary)
                    checkpoint["lastUserSeq"] = user.DeepClone();
                if (!ExternalRuntimeState.IsExternal(source))
                    envelope["savedFoxwarmSelection"] = new JsonObject
                    {
                        ["model"] = source["model"]?.DeepClone(),
                        ["effort"] = source["effort"]?.DeepClone(),
                    };
                envelope.Remove("model");
                envelope.Remove("effort");
                envelope["runtime"] = ExternalRuntimeState.Acp;
                envelope["externalRuntime"] = checkpoint;
            }
            else
            {
                envelope.Remove("runtime");
                envelope.Remove("externalRuntime");
                envelope.Remove(AcpHistory.Key);
                foreach (var key in new[] { "model", "effort" })
                    if (source["savedFoxwarmSelection"]?[key] is { } value)
                        envelope[key] = value.DeepClone();
                envelope.Remove("savedFoxwarmSelection");
            }
            var model = external ? null : catalog.Resolve(SessionWait.Text(envelope["model"]));
            var identity = external ? "" : model!.IsVirtual ? null : model.Key;
            bool? search = string.IsNullOrEmpty(identity) ? null : memory.WebSearchFor(identity);
            envelope["persistentMemorySnapshot"] = identity is null ? "" : await memory.BuildAsync(
                owner.Agent, owner.Id, identity, selection: AgentMemory.Selection(envelope),
                externalRuntime: external ? target : null, topLevel: AgentMemory.TopLevel(envelope), webSearch: search);
            if (memory.Profile is { } profile)
                envelope[AgentMemory.ProfileKey] = profile;
            AgentMemory.RecordWebSearch(envelope, search);
            if (!external)
            {
                var native = RuntimeTransfer.ForNative(snapshot, owner.Archive, catalog, envelope,
                    owner.Agent, Clock.TenantZone, ModelDefinitions(CaptureModelTools(owner, returningToNative: true), model!));
                history = new HistoryMembership(owner.Archive).ReleasePreserved(native.History);
                blocks = native.Blocks;
                if (blocks.Count > 0)
                    envelope["nextBlockId"] = blocks[^1].Id + 1;
                info["summaries"] = history.Count(row => row.Sequence is null) - blocks.Count;
                info["messages"] = history.Count(row => row.Sequence is not null && row.IsModelVisible);
                info["images"] = history.Sum(row => row.ToJson()["parts"]!.AsArray().OfType<JsonObject>()
                    .Count(part => part["inlineDataRef"] is not null || part["inlineData"] is not null));
                info["textBytes"] = history.Sum(row => (long)Encoding.UTF8.GetByteCount(row.ToJsonString()));
                info["omitted"] = native.Omitted;
                info["pruned"] = native.Pruned;
                if (preview)
                    return info;
            }
            owner.Compactor.CancelPrewarm();
            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            string Label(string name) => name == ExternalRuntimeState.Foxwarm ? "Foxwarm"
                : AcpRuntimes.TryGetValue(name, out var configured) ? configured.Label : name;
            var notice = new JsonObject
            {
                ["role"] = "model",
                ["modelVisible"] = false,
                ["parts"] = new JsonArray(new JsonObject { ["text"] = $"Runtime: {Label(current)} → {Label(target)}" }),
                ["__meta"] = new JsonObject
                {
                    ["runtimeSwitch"] = new JsonObject
                    {
                        ["from"] = current,
                        ["to"] = target,
                        ["fromLabel"] = Label(current),
                        ["toLabel"] = Label(target),
                    },
                    ["seq"] = snapshot.NextMessageSeq,
                    ["timestamp"] = now,
                },
            };
            history = history.AppendJson([notice]);
            // Reuse the Archive-first rewrite lane. Apply just the fields this operation owns,
            // preserving input admitted while the memory snapshot and transfer were prepared.
            void Apply(JsonObject destination, JsonObject meta)
            {
                foreach (var key in RuntimeFields)
                    if (envelope[key] is { } value)
                        destination[key] = value.DeepClone();
                    else
                        destination.Remove(key);
                foreach (var key in RuntimeBaselines)
                    meta.Remove(key);
                meta["messageCount"] = history.Count;
                meta["lastMessageTime"] = now;
            }
            await entry.SaveLane.CommitCompactionAsync(state =>
            {
                var latest = state.Snapshot();
                if (latest.HistoryVersion != snapshot.HistoryVersion || latest.NextMessageSeq != snapshot.NextMessageSeq
                    || latest.Busy || latest.Stopping || SessionRuntimeState.WaitProjection(latest.Meta) is not null
                    || RuntimeFields.Any(key => !JsonNode.DeepEquals(source[key], latest.AuthorityEnvelope[key]))
                    || !JsonNode.DeepEquals(source["systemPromptFiles"], latest.AuthorityEnvelope["systemPromptFiles"])
                    || !JsonNode.DeepEquals(source["compactThresholdTokens"], latest.AuthorityEnvelope["compactThresholdTokens"]))
                    throw new InvalidOperationException("Session changed. Preview the switch again.");
                Apply(latest.AuthorityEnvelope, latest.Meta);
                var staged = latest with
                {
                    History = history,
                    HistoryVersion = latest.HistoryVersion + 1,
                    NextMessageSeq = latest.NextMessageSeq + 1,
                };
                return new CompactionPreparation(staged, blocks, [notice], live =>
                {
                    live.PublishCommittedHistoryRewrite(history, latest.HistoryVersion, latest.NextMessageSeq, staged.NextMessageSeq);
                    Apply(live.AuthorityEnvelope, live.Meta);
                    live.ConversationVersion++;
                });
            });
            return info;
        }
        finally
        {
            if (!preview)
            {
                entry.EndHistoryMutation(!busy);
                if (!busy && Accepting && owner.Registry.HasRunnableWork(entry))
                    _ = owner.StartProcessing();
            }
        }
    }
}
