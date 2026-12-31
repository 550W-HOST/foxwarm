using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

internal static class SessionRuntimeState
{
    // Only the bounded declaration/status, never deferred message contents, belongs in presentation metadata.
    internal static JsonObject? WaitProjection(JsonObject meta)
    {
        var wait = SessionWait.Current(meta);
        if (
            wait is null
            || SessionWait.Strings(wait["waitAll"]?["sessions"]).Length == 0
                && SessionWait.Strings(wait["waitAnySessions"]).Length == 0
                && SessionWait.Strings(wait["waitExecIds"]).Length == 0
                && SessionWait.Strings(wait["waitQuestionIds"]).Length == 0
                && wait["waitForInput"]?.GetValue<bool>() != true
                && !(SessionWait.Number(wait["timeoutSeconds"]) > 0)
        )
            return null;
        var view = new JsonObject();
        foreach (
            var key in new[]
            {
                "id",
                "startedAt",
                "reason",
                "timeoutSeconds",
                "waitAnySessions",
                "waitExecIds",
                "waitQuestionIds",
                "waitForInput",
                "declarationVersion",
            }
        )
            if (wait.TryGetPropertyValue(key, out var value))
                view[key] = value?.DeepClone();
        if (wait["waitAll"] is JsonObject all)
            view["waitAll"] = new JsonObject
            {
                ["sessions"] = all["sessions"]?.DeepClone(),
                ["satisfiedSessions"] = all["satisfiedSessions"]?.DeepClone(),
            };
        return view;
    }

    internal static JsonObject Build(
        SessionMetadata meta,
        bool toolActive,
        bool compacting,
        JsonObject? foreground = null,
        JsonObject? compaction = null
    )
    {
        if (ExternalRuntimeState.IsExternalKind(meta.Runtime) && meta.Busy && foreground is null)
            foreground = new JsonObject
            {
                ["state"] = "requesting-model",
                ["note"] = ExternalName(meta) + " is running on master.",
                ["active"] = new JsonObject
                {
                    ["phase"] = "external-runtime",
                    ["runtime"] = meta.Runtime,
                    ["modelKey"] = meta.Model,
                },
            };
        var result = Build(
            meta.Busy,
            meta.Stopping,
            meta.BusyStartedAt,
            meta.QueueLength,
            meta.Wait,
            toolActive,
            compacting,
            foreground,
            compaction,
            meta.LlmFailed,
            (SessionCatalog.Number(meta.Questions?["approvals"]) ?? 0) > 0
        );
        if (
            ExternalRuntimeState.IsExternalKind(meta.Runtime)
            && !meta.Busy
            && SessionWait.Text(meta.ExternalRuntime?["status"]) == "interrupted"
        )
            result["note"] =
                ExternalName(meta) + " was interrupted. Continue or send a new message.";
        return result;
    }

    /// <summary>
    /// Whether the turn's foreground tool work is held for an approval decision. The running call
    /// names its pending approval. While a batch settles its approvals the state names no call once
    /// the last asking one was decided, and the Session's pending approvals are the batch's
    /// remaining ones. A background script's approval never holds a named running call.
    /// </summary>
    private static bool HeldForApproval(JsonObject state, bool pendingApprovals) =>
        SessionWait.Text(state["state"]) == "running-tool"
        && (
            state["tool"] is JsonObject tool
                ? SessionWait.Text(tool["approval"]?["status"]) == "pending"
                : pendingApprovals
        );

    /// <summary>
    /// Whether a list row (a Main-local overlay or a presented Session) counts as running: busy,
    /// and not held for an approval, which counts as waiting everywhere.
    /// </summary>
    internal static bool Running(JsonObject row) =>
        SessionCatalog.Flag(row["busy"])
        && !SessionCatalog.Flag((row["_runtimeState"] ?? row["runtimeState"])?["awaitingApproval"]);

    /// <summary>
    /// How a catalog row's work stands: failed, waiting for the user, going on (it runs, waits for
    /// a command, another Session or a wake, or has something queued), or finished. A wait that
    /// <paramref name="window"/> no longer shows is as good as none. The WebUI's
    /// <c>progressState</c> is the same rule, and <c>ISessionCatalogStore</c>'s
    /// <c>DescendantActivity</c> and <c>ActiveDescendants</c> apply it to persisted rows.
    /// </summary>
    internal static SessionProgress Progress(JsonObject row, AttentionWindow window)
    {
        var meta = row["meta"];
        var runtime = row["_runtimeState"];
        var busy = SessionCatalog.Flag(row["busy"]);
        var wait = busy ? null : SessionCatalog.WaitProjection(meta?["wait"]);
        if (
            SessionCatalog.Flag(runtime?["retry"]?["final"])
            || !busy && wait is null && SessionCatalog.Flag(meta?["llmFailed"])
        )
            return SessionProgress.Failed;
        if (wait is not null && !window.ShowsWait(wait, SessionCatalog.Number(meta?["lastMessageTime"]) ?? 0))
            wait = null;
        if (
            SessionCatalog.Number(meta?["questions"]?["open"]) > 0
            || SessionCatalog.Flag(runtime?["awaitingApproval"])
            || SessionWait.Strings(wait?["waitQuestionIds"]).Length > 0
        )
            return SessionProgress.Waiting;
        return busy
            || wait is not null
            || SessionCatalog.Number(row["queueLength"]) > 0
            || SessionCatalog.Flag(runtime?["processing"])
            || runtime?["compaction"] is not null
            ? SessionProgress.Running
            : SessionProgress.Finished;
    }

    internal static bool InProgress(JsonObject row, AttentionWindow window) =>
        Progress(row, window) == SessionProgress.Running;

    private static string ExternalName(SessionMetadata meta) =>
        ExternalRuntimeState.SelectionDisplayName(
            SessionWait.Text(meta.ExternalRuntime?["runtimeName"]) ?? meta.Runtime
        );

    internal static JsonObject Build(
        bool busy,
        bool stopping,
        long? busyStartedAt,
        int queueLength,
        JsonObject? wait,
        bool toolActive,
        bool compacting,
        JsonObject? foreground = null,
        JsonObject? compaction = null,
        bool llmFailed = false,
        bool pendingApprovals = false
    )
    {
        var state = new JsonObject
        {
            ["state"] = busy
                ? toolActive
                    ? "running-tool"
                    : "requesting-model"
                : wait is not null
                    ? "waiting"
                    : llmFailed
                        ? "llm-failed"
                        : "idle",
            ["busy"] = busy,
            ["queueLength"] = queueLength,
        };
        if (compaction is not null)
            state["compaction"] = compaction.DeepClone();
        if (busy)
        {
            if (stopping)
                state["stopping"] = true;
            if (foreground is not null)
                foreach (var (key, value) in foreground)
                    state[key] = value?.DeepClone();
            if (HeldForApproval(state, pendingApprovals))
                state["awaitingApproval"] = true;
            if (!state.ContainsKey("since") && busyStartedAt is long since)
                state["since"] = since;
            if (foreground is null)
            {
                state["active"] = new JsonObject
                {
                    ["phase"] = compacting ? "compaction" : "unknown",
                };
                if (!compacting)
                    state["note"] = "Session is busy, but exact runtime phase is not available.";
            }
            return state;
        }
        if (wait is null)
            return state;
        var all = SessionWait.Strings(wait["waitAll"]?["sessions"]);
        var any = SessionWait.Strings(wait["waitAnySessions"]);
        var exec = SessionWait.Strings(wait["waitExecIds"]);
        var questions = SessionWait.Strings(wait["waitQuestionIds"]);
        var satisfied = SessionWait.Strings(wait["waitAll"]?["satisfiedSessions"]);
        var input = wait["waitForInput"]?.GetValue<bool>() == true;
        var details = new JsonObject
        {
            ["waitId"] = wait["id"]?.DeepClone(),
            ["waitingFor"] =
                questions.Length > 0 ? "question"
                : all.Length > 0 ? "all-sessions"
                : any.Length > 0 ? "any-session"
                : exec.Length > 0 ? "exec"
                : input ? "input"
                : "fallback",
        };
        if (all.Length > 0)
        {
            details["waitAllSessions"] = wait["waitAll"]!["sessions"]?.DeepClone();
            details["satisfiedSessions"] = wait["waitAll"]!["satisfiedSessions"]?.DeepClone();
            details["pendingSessions"] = new JsonArray(
                all.Except(satisfied, StringComparer.Ordinal)
                    .Select(id => (JsonNode?)JsonValue.Create(id))
                    .ToArray()
            );
        }
        // The reason is model text shown as the Session's status: one line, bounded like the
        // live activity. The persisted wait keeps it as written.
        if (SessionWait.Text(wait["reason"]) is { } reason && !string.IsNullOrWhiteSpace(reason))
            details["reason"] = Foxwarm.Tools.ToolActivity.SingleLine(reason);
        foreach (
            var key in new[]
            {
                "waitAnySessions",
                "waitExecIds",
                "waitQuestionIds",
                "waitForInput",
                "timeoutSeconds",
            }
        )
            if (wait.TryGetPropertyValue(key, out var value))
                details[key] = value?.DeepClone();
        if (SessionWait.Number(wait["startedAt"]) is double started)
        {
            state["since"] = started;
            if (SessionWait.Number(wait["timeoutSeconds"]) is double seconds)
                details["timeoutAt"] = started + seconds * 1000;
        }
        state["waiting"] = details;
        return state;
    }
}

/// <summary>How a Session's work stands (<see cref="SessionRuntimeState.Progress"/>).</summary>
internal enum SessionProgress { Finished, Running, Waiting, Failed }

internal sealed partial class SessionOwner
{
    private readonly object runtimeGate = new();
    private JsonObject? foregroundRuntime;
    private JsonObject? preparingRequest;
    private JsonObject? compactRuntime;

    // The turn's running calls in start order, and the call the status named last.
    private readonly List<(JsonObject Projection, bool Summarized)> runningTools = [];
    private string? shownToolCall;

    internal JsonObject RuntimeSnapshot(SessionMetadata? meta = null)
    {
        meta ??= Metadata();
        JsonObject runtime;
        int running;
        lock (runtimeGate)
        {
            runtime = SessionRuntimeState.Build(
                meta,
                ToolActive,
                Compacting,
                foregroundRuntime,
                compactRuntime
            );
            if (meta.Busy && ApprovalWaits(meta.BusyStartedAt) is { Count: > 0 } waits)
                runtime["approvalWaits"] = waits;
            running = RunningToolCountLocked();
            runtime["perCallToolActivity"] = true;
            if (Processing)
                runtime["processing"] = true;
        }
        var shown = RunningCallId(runtime);
        var activity = LiveActivity(meta.Busy, shown);
        if (activity is not null)
            runtime["activity"] = activity.ToJson();
        // The other running calls of a parallel batch. Text kept from an earlier item names none
        // of them, so then every running call counts.
        if (shown is not null && running > 1)
            runtime["moreRunning"] = activity is null || activity.CallId == shown ? running - 1 : running;
        return runtime;
    }

    // Under runtimeGate. A ToolScript's last call can hold a lease under the script's own call ID.
    private int RunningToolCountLocked() =>
        runningTools.Select(tool => SessionWait.Text(tool.Projection["tool"]?["id"])).Distinct().Count();

    internal void BeginModelAttempt(bool preparing = false)
    {
        lock (runtimeGate)
        {
            // ChatCoreAsync can inherit preparation from a continuing batch. Physical
            // attempts always refresh the clock and clear any retry details.
            if (preparing && preparingRequest is not null && ReferenceEquals(foregroundRuntime, preparingRequest))
                return;
            foregroundRuntime = new JsonObject
            {
                ["state"] = "requesting-model",
                ["since"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                ["active"] = new JsonObject { ["phase"] = "normal-turn" },
            };
            preparingRequest = preparing ? foregroundRuntime : null;
        }
        PublishStateChanged();
    }

    private Action CaptureForegroundRelease()
    {
        // Busy release retires only this foreground projection, never independent compaction or a successor.
        JsonObject? released;
        lock (runtimeGate)
            released = foregroundRuntime;
        return () =>
        {
            lock (runtimeGate)
                if (ReferenceEquals(foregroundRuntime, released))
                {
                    foregroundRuntime = null;
                    preparingRequest = null;
                }
        };
    }

    internal static JsonObject RetryProjection(Foxwarm.Models.ModelRetryEvent value)
    {
        var retry = new JsonObject
        {
            ["attempt"] = Math.Max(1, value.Attempt),
            ["maxAttempts"] = Math.Max(1, value.MaxRetries),
            ["final"] = value.Final ? true : null,
            ["nextAttempt"] = value.Final ? null : value.Attempt + 1,
            ["retryAt"] = value.DelayMs is { } delay
                ? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + Math.Max(0, delay)
                : null,
            ["waitId"] = value.Final ? null : value.WaitId,
            ["reason"] = Bound(
                System.Text.RegularExpressions.Regex.Replace(value.Reason, @"\s+", " ").Trim(),
                1024
            ),
            // The kind of failure in fixed words, for statuses that don't show `reason`.
            ["fault"] = value.Fault,
        };
        if (value.Cause == "connection-failed")
        {
            retry["cause"] = value.Cause;
            retry["host"] = value.Host;
        }
        value.Platform?.WriteTo(retry);
        return retry;
    }

    internal static string Bound(string value, int max) =>
        value.Length > max ? value[..max] : value;

    /// <summary>The backoff waits of this Session's turn and compaction planner requests.</summary>
    internal Foxwarm.Models.RetryBackoffWake RetryWake { get; } = new();

    /// <summary>
    /// Retry now: ends the backoff the projection named <paramref name="waitId"/>, so its request
    /// starts the next attempt at once. False, changing nothing, when that wait isn't pending.
    /// </summary>
    internal bool RetryNow(string waitId)
    {
        if (!RetryWake.Wake(waitId))
            return false;
        lock (runtimeGate)
            if (
                foregroundRuntime?["retry"] is JsonObject retry
                && SessionWait.Text(retry["waitId"]) == waitId
            )
                retry["retryAt"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        PublishStateChanged();
        return true;
    }

    // A call nested in a foreground ToolScript waits for an approval: the script's own running
    // call names the pending approval, also while the status names another call of a parallel
    // batch, so the turn reads as waiting on a decision rather than running. Nothing is marked
    // once the script has left the foreground (detached) or while another approval already marks
    // it. Returns the marker to clear.
    //
    // The time the script was held stays on its call (`heldMs`), as its record will leave it out.
    internal JsonObject? MarkScriptApproval(string scriptCallId, string approvalId)
    {
        JsonObject? marker = null;
        lock (runtimeGate)
        {
            if (
                runningTools.Find(item => SessionWait.Text(item.Projection["tool"]?["id"]) == scriptCallId)
                    .Projection?["tool"] is JsonObject tool
                && tool["approval"] is null
            )
            {
                tool["approval"] = marker = new JsonObject
                {
                    ["id"] = approvalId,
                    ["status"] = "pending",
                    ["since"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                };
                TrackHeldLocked();
                ShowRunningToolLocked();
            }
        }
        if (marker is not null)
            PublishStateChanged();
        return marker;
    }

    internal void ClearScriptApproval(JsonObject marker)
    {
        var cleared = false;
        lock (runtimeGate)
        {
            foreach (var (projection, _) in runningTools)
                if (projection["tool"] is JsonObject tool && ReferenceEquals(tool["approval"], marker))
                {
                    cleared = tool.Remove("approval");
                    var since = SessionWait.Number(marker["since"])!.Value;
                    tool["heldMs"] = (SessionWait.Number(tool["heldMs"]) ?? 0)
                        + DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - since;
                }
            if (cleared)
            {
                TrackHeldLocked();
                ShowRunningToolLocked();
            }
        }
        if (cleared)
            PublishStateChanged();
    }

    private sealed class ApprovalWait(long start)
    {
        internal long Start { get; } = start;
        internal long? End { get; set; }
    }

    // When the current turn was held, under runtimeGate: every foreground call that ran waited for
    // an approval. While one of them still works the turn works, as its recorded calls will say.
    private readonly List<ApprovalWait> approvalWaits = [];

    private void TrackHeldLocked()
    {
        var held = runningTools.Count > 0
            && runningTools.TrueForAll(tool => tool.Projection["tool"]?["approval"] is not null);
        var open = approvalWaits.Count > 0 && approvalWaits[^1].End is null ? approvalWaits[^1] : null;
        if (held == open is not null)
            return;
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        if (open is not null)
            open.End = now;
        else
            approvalWaits.Add(new(now));
    }

    // Waits of this busy period; those of earlier turns are dropped. A pending one has no end.
    private JsonArray ApprovalWaits(long? busyStartedAt)
    {
        approvalWaits.RemoveAll(wait => wait.End is { } end && end <= busyStartedAt);
        return new(
            approvalWaits
                .Select(wait =>
                {
                    var value = new JsonObject { ["start"] = wait.Start };
                    if (wait.End is { } end)
                        value["end"] = end;
                    return (JsonNode?)value;
                })
                .ToArray()
        );
    }

    internal void SetModelRetry(Foxwarm.Models.ModelRetryEvent value)
    {
        lock (runtimeGate)
            if (foregroundRuntime is not null)
                foregroundRuntime["retry"] = RetryProjection(value);
        PublishStateChanged();
    }

    internal void SetCompactRuntime(
        string operationId,
        string phase,
        bool background,
        JsonObject? retry,
        string trigger,
        int? round,
        string step
    )
    {
        lock (runtimeGate)
        {
            var next = new JsonObject
            {
                ["operationId"] = operationId,
                ["phase"] = phase,
                ["background"] = background,
                ["retry"] = retry?.DeepClone(),
                ["trigger"] = trigger,
                ["step"] = step,
            };
            if (round.HasValue)
                next["round"] = round.Value;
            if (JsonNode.DeepEquals(compactRuntime, next))
                return;
            compactRuntime = next;
        }
        PublishStateChanged();
    }

    internal void ClearCompactRuntime(string operationId)
    {
        lock (runtimeGate)
        {
            if (SessionWait.Text(compactRuntime?["operationId"]) != operationId)
                return;
            compactRuntime = null;
        }
        PublishStateChanged();
    }

    internal JsonObject? WaitSnapshot() =>
        Entry.WithState(state => SessionRuntimeState.WaitProjection(state.Meta));
}
