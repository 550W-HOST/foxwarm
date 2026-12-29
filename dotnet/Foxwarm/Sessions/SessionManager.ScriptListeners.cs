using System.Text.Json.Nodes;
using Foxwarm.ToolScript;
using Foxwarm.Tools;

namespace Foxwarm.Sessions;

// This value can only be supplied by the scheduler, never in public tool arguments.
internal sealed record ScriptResume(JsonObject? Message);

internal sealed partial class SessionManager
{
    private static bool HasListeners(SessionOwner owner) =>
        owner.Entry.WithState(s => s.Meta[SessionSaveLane.Listeners] is JsonObject);

    private static ScriptCandidate ChildEvent(SessionOwner source, string type, string name,
        string text, JsonObject? task = null) => new(source.Id,
        source.Entry.WithState(s => SessionWait.Strings(s.AuthorityEnvelope["aliases"])),
        new JsonObject
        {
            ["id"] = Guid.NewGuid().ToString("N"),
            ["sourceSessionId"] = source.Id,
            ["type"] = type,
            ["event"] = name.Length == 0 ? type : name,
            ["taskId"] = task?["taskId"]?.DeepClone(),
            ["status"] = task?["status"]?.DeepClone(),
            ["text"] = text,
            ["time"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
        });

    private bool HasBackgroundWork(SessionOwner owner)
    {
        if (HasListeners(owner) || ToolScript.Holds(owner) || Nodes.HoldsSession(owner)
            || executor.OwnerIds.Contains(owner.Id) || Timers.HasScheduledWork(owner.Id))
            return true;
        lock (copyGate)
            return copies.Values.Any(transfer => ReferenceEquals(transfer.Owner, owner));
    }

    private async Task<bool> AwaitingWorkAsync(SessionOwner owner)
    {
        if (HasBackgroundWork(owner) || await Tasks.HasDelegatedWorkAsync(owner.Id))
            return true;
        foreach (var row in Catalog.IdentityChildren(owner.Id))
        {
            if (row["meta"] is JsonObject meta && (SessionWait.Current(meta) is not null || meta[SessionSaveLane.Listeners] is not null))
                return true;
            if (SessionWait.Text(row["id"]) is { } id && FindCanonical(id) is { } child
                && (child.Processing || child.Entry.HasProcessor || HasBackgroundWork(child)))
                return true;
        }
        // The completion may have been admitted while the registries were being checked.
        return owner.Entry.WithState(s => s.Busy || s.Stopping || SessionWait.Current(s.Meta) is not null
            || s.Queue.Any(SessionTurnRunner.Deliverable));
    }

    // The child may be the last outstanding work of a script-dispatched parent. Check
    // after releasing both processor registrations so siblings cannot mask one another.
    private async Task RecheckListeningParentAsync(SessionOwner child)
    {
        if (!Accepting)
            return;
        // A script can dispatch before it reaches its first receive and enters listeners.
        if (!ToolScript.HasActiveRuns)
            lock (listeners)
                if (listeners.Count == 0)
                    return;
        try
        {
            if (child.Entry.WithState(s => SessionWait.Text(s.AuthorityEnvelope["parentSessionId"])) is not { } parent
                || Catalog.Get(parent) is not { } row || SessionWait.Text(row["parentSessionId"]) is not { } root
                || Catalog.Get(root)?["meta"]?[SessionSaveLane.Listeners] is not JsonObject runs)
                return;
            var aliases = SessionWait.Strings(row["aliases"]);
            if (!runs.Any(pair => pair.Value is JsonObject children
                && (children.ContainsKey(parent) || aliases.Any(children.ContainsKey))))
                return;
            using var use = await UseExistingAsync(parent);
            // Use the same busy/queue/wait checks as a normal turn end. The parent's
            // processor may itself still be finalizing after it deferred the idle event.
            if (use is not null)
                await NotifyListenerStoppedAsync(use.Owner, "idle");
        }
        catch (Exception error)
        {
            MainLog.Diagnostic("Child idle recheck: " + MainLog.SafeFailure(error), failure: true);
        }
    }

    private async Task NotifyListenerStoppedAsync(SessionOwner owner, string reason, string? error = null)
    {
        if (!Accepting || owner.Entry.WithState(s => SessionWait.Text(s.AuthorityEnvelope["parentSessionId"])) is not { } parent
            || IsDeletionClaimed(parent) || Catalog.Get(parent)?["meta"]?[SessionSaveLane.Listeners] is null)
            return;
        try
        {
            using var use = await UseRequiredAsync(parent);
            if (reason == "idle" && await AwaitingWorkAsync(owner))
                return;
            var text = error ?? $"Child Session {owner.Id}: {reason}.";
            var candidate = ChildEvent(owner, "stopped", reason, text) with { ScriptOnly = true };
            var item = new QueueItem(QueueItemType.Background, [new JsonObject { ["system"] = text }])
                { Candidate = candidate };
            await use.Owner.Entry.SaveLane.AdmitAsync(item, SaveKind.Strict);
            if (candidate.ReservedFor is { } id)
                SignalListener(id);
        }
        catch (Exception failure)
        {
            MainLog.Diagnostic("Child stop notification: " + MainLog.SafeFailure(failure), failure: true);
        }
    }

    private sealed class Listener
    {
        internal readonly SemaphoreSlim Signal = new(0);
        internal Task Work = Task.CompletedTask;
        internal long? Due;
        internal bool Notify;
    }

    private readonly Dictionary<string, Listener> listeners = new(StringComparer.Ordinal);
    private readonly CancellationTokenSource listenerStop = new();

    internal DateTimeOffset? NextScriptDue()
    {
        lock (listeners)
            return listeners.Values.Min(x => x.Due) is long due
                ? DateTimeOffset.FromUnixTimeMilliseconds(due) : null;
    }

    internal void SignalListener(string id)
    {
        lock (listeners)
            if (listeners.TryGetValue(id, out var listener))
            {
                listener.Due = 0;
                listener.Signal.Release();
            }
    }

    // Register before inspecting the queue. A send that races the inspection either appears
    // there or leaves a signal. Signals are hints; the saved queue and run decide what to do.
    internal void ObserveListener(string owner, string id, bool notify)
    {
        lock (listeners)
        {
            if (listenerStop.IsCancellationRequested)
                return;
            if (listeners.TryGetValue(id, out var existing))
            {
                existing.Notify = notify;
                SignalListener(id);
                return;
            }
            var listener = new Listener { Notify = notify, Due = 0 };
            listeners.Add(id, listener);
            using (ExecutionContext.SuppressFlow())
                listener.Work = Task.Run(() => RunListenerAsync(owner, id, listener));
        }
    }

    private async Task RunListenerAsync(string ownerId, string id, Listener listener)
    {
        var token = listenerStop.Token;
        try
        {
            while (!token.IsCancellationRequested)
            {
                long? deadline;
                try
                {
                    using var admission = producers?.TryEnterProducer();
                    if (producers is not null && admission is null)
                    {
                        // The generation is handing back its due time. Leave the queue intact.
                        await Task.Delay(Timeout.Infinite, token);
                        return;
                    }
                    using var use = await UseRequiredAsync(ownerId, token);
                    deadline = await AdvanceListenerAsync(use.Owner, id, listener, token);
                    if (deadline == -1)
                        return;
                }
                catch (Exception error) when (!token.IsCancellationRequested)
                {
                    MainLog.Diagnostic("ToolScript receive: " + MainLog.SafeFailure(error), failure: true);
                    if (Catalog.Get(ownerId) is null)
                        return;
                    deadline = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 30000;
                }
                // No owner, worker, or process slot is retained while waiting.
                lock (listeners)
                    listener.Due = listener.Signal.CurrentCount > 0 ? 0 : deadline;
                var delay = deadline is long due
                    ? (int)Math.Clamp(due - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), 0, int.MaxValue)
                    : Timeout.Infinite;
                await listener.Signal.WaitAsync(delay, token);
            }
        }
        catch (Exception) when (token.IsCancellationRequested) { }
        finally
        {
            lock (listeners)
                listeners.Remove(id);
        }
    }

    private async Task<long?> AdvanceListenerAsync(SessionOwner owner, string id, Listener listener, CancellationToken token)
    {
        var entry = owner.Entry;
        if (!entry.WithState(s => s.Meta[SessionSaveLane.Listeners]?[id] is not null))
            return -1;
        JsonObject? message = null;
        string continuation;
        using (await ToolScript.Store.AcquireAsync(id, token))
        {
            var record = await ToolScript.Store.ReadAsync(id, token);
            var original = SessionWait.Text(record?["ownerSessionId"]);
            var moved = original != owner.Id;
            if (record is null || record["skillRunGrant"] is not null || original is null
                || moved && !entry.WithState(s => SessionWait.Strings(s.AuthorityEnvelope["aliases"]).Contains(original)))
            {
                await entry.SaveLane.SettleScriptAsync(id, null, true);
                WakeNodeEventOwner(owner);
                return -1;
            }
            var status = SessionWait.Text(record["status"]);
            var waiting = record["waiting"];
            var reason = SessionWait.Text(waiting?["reason"]);
            var ack = (record["received"] as JsonArray)?.LastOrDefault()?["id"]?.GetValue<string>();
            if (moved && status is "running" or "waiting")
            {
                record["status"] = status = "failed";
                record["error"] = "The listening script stopped because its parent Session changed identity.";
                record["completedAt"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                record.Remove("waiting");
                record.Remove("snapshotBase64");
                waiting = null;
                listener.Notify = true;
                await ToolScript.Store.WriteAsync(record, token);
            }
            else if (status == "running" || status == "waiting" && !MainToolScript.Compatible(record))
            {
                record["status"] = status = "failed";
                record["error"] = waiting is null || MainToolScript.Compatible(record)
                    ? "The listening script was interrupted during execution."
                    : "The saved script runtime is incompatible. Start a new run.";
                record["completedAt"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                await ToolScript.Store.WriteAsync(record, token);
            }
            continuation = SessionWait.Text(waiting?["continuationId"]) ?? "final";
            if (status != "waiting" || reason == "agent")
            {
                if (listener.Notify)
                {
                    var notice = MainToolScript.ListenerOutcome(record);
                    var receipt = "toolscript-run:" + id + ":" + continuation;
                    await entry.SaveLane.CommitRemoteExecCompletionAsync(id, ToolScriptRunEvent(notice), receipt);
                    listener.Notify = false;
                }
                await entry.SaveLane.SettleScriptAsync(id, ack, status != "waiting");
                WakeNodeEventOwner(owner);
                return status == "waiting" ? null : -1;
            }
            await entry.SaveLane.SettleScriptAsync(id, ack, false);
            if (reason == "receive")
            {
                var due = (long)MainToolScript.Number(waiting?["deadline"], 0);
                message = entry.WithState(s => s.Queue.FirstOrDefault(item => item.ScriptRunId == id)?.ScriptEvent);
                if (message is null && DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() < due)
                    return due;
                if (MainToolScript.Number(message?["time"], 0) > due)
                    message = null;
            }
        }
        if (turnsPaused)
            return DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 1000;
        token.ThrowIfCancellationRequested();
        using var input = BeginTransferInput(owner);
        await AdmitOwnerScriptAsync(owner, false, "Listening script owner unavailable.", token);
        var dispatcher = OwnerScriptExecutor(owner, "script", id, resume: new(message));
        JsonNode? outcome;
        try
        {
            outcome = await dispatcher.ExecuteAsync(new JsonObject
            {
                ["name"] = "continue_script",
                ["args"] = new JsonObject { ["runId"] = id, ["continuationId"] = continuation, ["input"] = "" },
            }, token);
        }
        catch (Exception error) when (!token.IsCancellationRequested)
        {
            outcome = new JsonObject { ["error"] = error.Message };
        }
        if (outcome is JsonObject failure && failure["status"] is null)
        {
            using var lane = await ToolScript.Store.AcquireAsync(id, token);
            var record = await ToolScript.Store.ReadAsync(id, token);
            if (record is not null && SessionWait.Text(record["waiting"]?["continuationId"]) == continuation)
            {
                record["status"] = "failed";
                record["error"] = SessionWait.Text(failure["error"]) ?? "Automatic script continuation failed.";
                record["completedAt"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                await ToolScript.Store.WriteAsync(record, token);
            }
        }
        return 0;
    }

    private async Task DrainListenersAsync()
    {
        Task[] pending;
        lock (listeners)
            pending = listeners.Values.Select(x => x.Work).ToArray();
        await Task.WhenAll(pending);
    }
}
