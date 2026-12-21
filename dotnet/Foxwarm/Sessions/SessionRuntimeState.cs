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
            meta.LlmFailed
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
        bool llmFailed = false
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

internal sealed partial class SessionOwner
{
    private readonly object runtimeGate = new();
    private JsonObject? foregroundRuntime;
    private JsonObject? preparingRequest;
    private JsonObject? compactRuntime;

    internal JsonObject RuntimeSnapshot(SessionMetadata? meta = null)
    {
        meta ??= Metadata();
        JsonObject runtime;
        lock (runtimeGate)
        {
            runtime = SessionRuntimeState.Build(
                meta,
                ToolActive,
                Compacting,
                foregroundRuntime,
                compactRuntime
            );
            runtime["perCallToolActivity"] = true;
            if (Processing)
                runtime["processing"] = true;
        }
        if (LiveActivity(meta.Busy, RunningCallId(runtime)) is { } activity)
            runtime["activity"] = activity.ToJson();
        return runtime;
    }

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

    // A call nested in the foreground ToolScript waits for an approval: the script's own call,
    // still the turn's running tool, names the pending approval, so the turn reads as waiting on
    // a decision rather than running. Nothing is marked once the script has left the foreground
    // (detached) or while another approval already marks it. Returns the marker to clear.
    internal JsonObject? MarkScriptApproval(string scriptCallId, string approvalId)
    {
        JsonObject? marker = null;
        lock (runtimeGate)
            if (
                foregroundRuntime?["tool"] is JsonObject tool
                && SessionWait.Text(tool["id"]) == scriptCallId
                && tool["approval"] is null
            )
                tool["approval"] = marker = new JsonObject
                {
                    ["id"] = approvalId,
                    ["status"] = "pending",
                };
        if (marker is not null)
            PublishStateChanged();
        return marker;
    }

    internal void ClearScriptApproval(JsonObject marker)
    {
        var cleared = false;
        lock (runtimeGate)
            if (
                foregroundRuntime?["tool"] is JsonObject tool
                && ReferenceEquals(tool["approval"], marker)
            )
                cleared = tool.Remove("approval");
        if (cleared)
            PublishStateChanged();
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
