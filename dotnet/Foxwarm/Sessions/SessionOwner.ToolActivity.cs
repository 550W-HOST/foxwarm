using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

internal sealed partial class SessionOwner
{
    private readonly object toolActivityGate = new();
    private readonly string toolActivityId = Guid.NewGuid().ToString("N");
    private readonly HashSet<string> runningToolCalls = new(StringComparer.Ordinal);

    // Calls of the current batch that returned, with how each ended; their results commit with
    // the whole batch.
    private readonly Dictionary<string, JsonObject> finishedToolCalls = new(StringComparer.Ordinal);
    private long toolActivitySequence;

    internal JsonObject ToolCallActivitySnapshot()
    {
        lock (toolActivityGate)
            return ToolCallActivityState();
    }

    private JsonObject ToolCallActivityState()
    {
        return new JsonObject
        {
            ["type"] = "tool-call-snapshot",
            ["activityId"] = toolActivityId,
            ["sequence"] = toolActivitySequence,
            ["runningCallIds"] = new JsonArray(
                runningToolCalls.Select(id => (JsonNode?)JsonValue.Create(id)).ToArray()
            ),
            ["finishedCalls"] = new JsonObject(
                finishedToolCalls.Select(call => KeyValuePair.Create(call.Key, (JsonNode?)call.Value.DeepClone()))
            ),
        };
    }

    // A new batch may reuse an earlier batch's call IDs.
    internal void ResetFinishedToolCalls()
    {
        lock (runtimeGate)
            shownToolCall = null;
        lock (toolActivityGate)
        {
            if (finishedToolCalls.Count == 0)
                return;
            finishedToolCalls.Clear();
            toolActivitySequence++;
            Emit(SessionEventKind.ModelStream, ToolCallActivityState());
        }
    }

    /// <summary>How a call ended, for display before its result commits: no output or arguments.</summary>
    internal static JsonObject ToolCallOutcome(bool failed, JsonObject? timing, JsonObject? exec)
    {
        var outcome = new JsonObject();
        if (failed)
            outcome["failed"] = true;
        if (timing is not null)
            outcome["executionTiming"] = timing.DeepClone();
        if (exec?["state"] is { } state)
        {
            var ended = new JsonObject { ["state"] = state.DeepClone() };
            if (exec["exitCode"] is { } exitCode)
                ended["exitCode"] = exitCode.DeepClone();
            outcome["exec"] = ended;
        }
        return outcome;
    }

    private void SetToolCallActivity(JsonObject projection, bool running, JsonObject? outcome = null)
    {
        if (SessionWait.Text(projection["tool"]?["id"]) is not { Length: > 0 } id)
            return;
        lock (toolActivityGate)
        {
            if (!(running ? runningToolCalls.Add(id) : runningToolCalls.Remove(id)))
                return;
            if (running)
                finishedToolCalls.Remove(id);
            else
                finishedToolCalls[id] = outcome ?? new JsonObject();
            // Keep concurrent completion publication ordered with the reconnect watermark.
            var state = new JsonObject
            {
                ["type"] = "tool-call-state",
                ["activityId"] = toolActivityId,
                ["sequence"] = ++toolActivitySequence,
                ["callId"] = id,
                ["status"] = running ? "running" : "finished",
            };
            if (!running)
                state["outcome"] = finishedToolCalls[id].DeepClone();
            Emit(SessionEventKind.ModelStream, state);
        }
    }
}
