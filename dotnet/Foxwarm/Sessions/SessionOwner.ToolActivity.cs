using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

internal sealed partial class SessionOwner
{
    private readonly object toolActivityGate = new();
    private readonly string toolActivityId = Guid.NewGuid().ToString("N");
    private readonly HashSet<string> runningToolCalls = new(StringComparer.Ordinal);

    // Calls of the current batch that returned; their results commit with the whole batch.
    private readonly HashSet<string> finishedToolCalls = new(StringComparer.Ordinal);
    private long toolActivitySequence;

    internal JsonObject ToolCallActivitySnapshot()
    {
        lock (toolActivityGate)
            return ToolCallActivityState();
    }

    private JsonObject ToolCallActivityState()
    {
        static JsonArray Ids(HashSet<string> ids) =>
            new(ids.Select(id => (JsonNode?)JsonValue.Create(id)).ToArray());
        return new JsonObject
        {
            ["type"] = "tool-call-snapshot",
            ["activityId"] = toolActivityId,
            ["sequence"] = toolActivitySequence,
            ["runningCallIds"] = Ids(runningToolCalls),
            ["finishedCallIds"] = Ids(finishedToolCalls),
        };
    }

    // A new batch may reuse an earlier batch's call IDs.
    internal void ResetFinishedToolCalls()
    {
        lock (toolActivityGate)
        {
            if (finishedToolCalls.Count == 0)
                return;
            finishedToolCalls.Clear();
            toolActivitySequence++;
            Emit(SessionEventKind.ModelStream, ToolCallActivityState());
        }
    }

    private void SetToolCallActivity(JsonObject projection, bool running)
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
                finishedToolCalls.Add(id);
            // Keep concurrent completion publication ordered with the reconnect watermark.
            Emit(
                SessionEventKind.ModelStream,
                new JsonObject
                {
                    ["type"] = "tool-call-state",
                    ["activityId"] = toolActivityId,
                    ["sequence"] = ++toolActivitySequence,
                    ["callId"] = id,
                    ["status"] = running ? "running" : "finished",
                }
            );
        }
    }
}
