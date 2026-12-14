using System.Diagnostics;
using System.Text.Json.Nodes;
using Foxwarm.Overview;

namespace Foxwarm.Tests;

// One Overview subscriber as a client sees it: every frame with its arrival time, a switch for
// a full outbound backlog, and a replayed model of the work in flight.
internal sealed class OverviewSink
{
    private readonly object gate = new();
    private readonly List<(JsonObject Frame, TimeSpan At)> frames = [];
    private readonly Stopwatch clock = Stopwatch.StartNew();
    private TaskCompletionSource changed = New();

    internal volatile bool Room = true;
    internal readonly HashSet<long> Models = [];
    internal readonly HashSet<long> Tools = [];
    internal readonly HashSet<string> Asks = new(StringComparer.Ordinal);

    private static TaskCompletionSource New() =>
        new(TaskCreationOptions.RunContinuationsAsynchronously);

    internal IDisposable Subscribe(OverviewFeed feed, string id = "ov-test") =>
        feed.Subscribe(id, Receive, () => Room);

    internal void Receive(JsonObject frame)
    {
        // The feed hands over frames that the socket serializes later; round-trip like it.
        var copy = JsonNode.Parse(frame.ToJsonString())!.AsObject();
        TaskCompletionSource signal;
        lock (gate)
        {
            frames.Add((copy, clock.Elapsed));
            Replay(copy);
            signal = changed;
            changed = New();
        }
        signal.TrySetResult();
    }

    // A client resets flights from a snapshot and follows them through delta events.
    private void Replay(JsonObject frame)
    {
        switch (frame["type"]?.GetValue<string>())
        {
            case "overview-snapshot":
                Models.Clear();
                Tools.Clear();
                Asks.Clear();
                foreach (var flight in frame["inFlight"]!["models"]!.AsArray())
                    Models.Add(flight!["id"]!.GetValue<long>());
                foreach (var flight in frame["inFlight"]!["tools"]!.AsArray())
                    Tools.Add(flight!["id"]!.GetValue<long>());
                foreach (var ask in frame["inFlight"]!["asks"]!.AsArray())
                    Asks.Add(ask!["approvalId"]!.GetValue<string>());
                return;
            case "overview-delta":
                foreach (var value in (frame["events"] as JsonArray ?? []).OfType<JsonObject>())
                {
                    var kind = value["kind"]!.GetValue<string>();
                    var phase = value["phase"]?.GetValue<string>();
                    if (kind == "model" && phase == "start")
                        Models.Add(value["id"]!.GetValue<long>());
                    else if (kind == "model" && phase == "end")
                        Models.Remove(value["id"]!.GetValue<long>());
                    else if (kind == "tool" && phase == "start")
                        Tools.Add(value["id"]!.GetValue<long>());
                    else if (kind == "tool" && phase == "end")
                        Tools.Remove(value["id"]!.GetValue<long>());
                    else if (kind == "ask" && phase == "start")
                        Asks.Add(value["approvalId"]!.GetValue<string>());
                    else if (kind == "ask" && phase == "end")
                        Asks.Remove(value["approvalId"]!.GetValue<string>());
                }
                return;
        }
    }

    internal (JsonObject Frame, TimeSpan At)[] Frames
    {
        get
        {
            lock (gate)
                return frames.ToArray();
        }
    }

    internal JsonObject[] Of(string type) =>
        Frames
            .Select(entry => entry.Frame)
            .Where(frame => frame["type"]?.GetValue<string>() == type)
            .ToArray();

    internal JsonObject[] Events() =>
        Of("overview-delta")
            .SelectMany(frame => (frame["events"] as JsonArray ?? []).OfType<JsonObject>())
            .ToArray();

    internal async Task<JsonObject> WaitAsync(
        Func<JsonObject, bool> match,
        int after = 0,
        double seconds = 20
    )
    {
        var deadline = DateTime.UtcNow.AddSeconds(seconds);
        while (true)
        {
            Task next;
            lock (gate)
            {
                foreach (var (frame, _) in frames.Skip(after))
                    if (match(frame))
                        return frame;
                next = changed.Task;
            }
            var left = deadline - DateTime.UtcNow;
            if (left <= TimeSpan.Zero)
                throw new TimeoutException(
                    "No matching Overview frame. Received: "
                        + string.Join(", ", Frames.Select(entry => entry.Frame["type"]))
                );
            await Task.WhenAny(next, Task.Delay(left));
        }
    }

    internal Task<JsonObject> TypeAsync(string type, int after = 0) =>
        WaitAsync(frame => frame["type"]?.GetValue<string>() == type, after);

    // Waits until the delta events received so far satisfy the condition.
    internal async Task<JsonObject[]> EventsAsync(
        Func<JsonObject[], bool> done,
        double seconds = 20
    )
    {
        var deadline = DateTime.UtcNow.AddSeconds(seconds);
        while (true)
        {
            Task next;
            lock (gate)
                next = changed.Task;
            var events = Events();
            if (done(events))
                return events;
            var left = deadline - DateTime.UtcNow;
            if (left <= TimeSpan.Zero)
                throw new TimeoutException(
                    "Overview events incomplete: "
                        + string.Join(
                            ", ",
                            events.Select(value => value["kind"] + "/" + value["phase"])
                        )
                );
            await Task.WhenAny(next, Task.Delay(left));
        }
    }
}
