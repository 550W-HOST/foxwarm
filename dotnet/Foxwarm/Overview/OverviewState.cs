using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Overview;

/// <summary>
/// The feed's view, owned by its pump: active Session rows, work in flight since the feed
/// started watching, recent finished flows, topology and counters, plus the delta accumulated
/// since the last flush.
/// </summary>
internal sealed class OverviewState
{
    internal const int MaxInFlight = 500;

    private readonly Dictionary<string, JsonObject> rows = new(StringComparer.Ordinal);

    // When waiting and failed rows leave the attention window; rows without a limit have no entry.
    private readonly Dictionary<string, double> leaves = new(StringComparer.Ordinal);
    private readonly HashSet<string> dirty = new(StringComparer.Ordinal);
    private readonly Dictionary<long, JsonObject> attempts = [];
    private readonly Dictionary<long, JsonObject> tools = [];
    private readonly Dictionary<string, JsonObject> asks = new(StringComparer.Ordinal);
    private readonly LinkedList<JsonObject> recent = new();
    private readonly List<JsonObject> events = [];
    private readonly List<JsonObject> changedRows = [];
    private JsonObject? topologyChange;
    private JsonArray cooldowns = [];
    private bool cooldownsChanged;
    private JsonObject counters = new();
    private bool countersChanged;

    internal bool Initialized { get; private set; }

    // A flight was dropped at the in-flight cap. Clients still hold it, and its end would be
    // dropped as unknown, so everyone resynchronizes from a snapshot (see TakeEvicted).
    private bool evicted;

    // More events than one delta forwards: subscribers take a snapshot instead.
    internal bool Overfull => events.Count > OverviewFeed.MaxEventsPerDelta;
    internal JsonObject? Topology { get; private set; }
    internal bool CooldownsDirty { get; private set; }

    internal bool Pending =>
        events.Count > 0
        || dirty.Count > 0
        || changedRows.Count > 0
        || topologyChange is not null
        || cooldownsChanged
        || countersChanged;

    internal void Reset()
    {
        rows.Clear();
        leaves.Clear();
        dirty.Clear();
        attempts.Clear();
        tools.Clear();
        asks.Clear();
        recent.Clear();
        events.Clear();
        changedRows.Clear();
        topologyChange = null;
        Topology = null;
        cooldowns = [];
        cooldownsChanged = false;
        CooldownsDirty = false;
        counters = new JsonObject();
        countersChanged = false;
        evicted = false;
        Initialized = false;
    }

    /// <summary>Whether a flight was evicted since the last call.</summary>
    internal bool TakeEvicted()
    {
        var value = evicted;
        evicted = false;
        return value;
    }

    /// <summary>
    /// Starts (or restarts after a gap) from the visible overlay. Work that began before this
    /// point is known only from those rows; flights are tracked from here on.
    /// </summary>
    internal void Initialize(IReadOnlyList<JsonObject> overlay)
    {
        var topology = Topology;
        var counted = counters;
        var cooling = cooldowns;
        Reset();
        Topology = topology;
        counters = counted;
        cooldowns = cooling;
        foreach (var row in overlay)
            if (Project(row) is { } projected && projected["active"]?.GetValue<bool>() == true)
            {
                if (rows.Count >= OverviewFeed.MaxRows)
                    break;
                Keep(SessionWait.Text(projected["id"])!, projected, row);
            }
        Initialized = true;
    }

    internal void Apply(OverviewFeed.Signal signal)
    {
        switch (signal)
        {
            case OverviewFeed.Dirty value:
                dirty.Add(value.SessionId);
                return;
            case OverviewFeed.AttemptStart value:
            {
                var flight = new JsonObject
                {
                    ["id"] = value.Id,
                    ["sessionId"] = value.SessionId,
                    ["purpose"] = value.Purpose,
                    ["route"] = value.RouteKey,
                    ["model"] = value.Model,
                    ["provider"] = value.Provider,
                    ["attempt"] = value.Attempt,
                    ["startedAt"] = value.At,
                };
                if (value.VirtualKey is not null)
                    flight["virtual"] = value.VirtualKey;
                Track(attempts, value.Id, flight);
                Event("model", "start", value.At, flight);
                Touch(value.SessionId);
                return;
            }
            // A first output or end whose start this view never saw (it started before anyone
            // watched, or before a reset) is dropped: clients only see flights they can draw.
            case OverviewFeed.FirstToken value:
                if (!attempts.TryGetValue(value.Id, out var streaming))
                    return;
                streaming["firstAt"] = value.At;
                events.Add(
                    new JsonObject
                    {
                        ["kind"] = "model",
                        ["phase"] = "first",
                        ["id"] = value.Id,
                        ["at"] = value.At,
                    }
                );
                return;
            case OverviewFeed.AttemptEnd value:
            {
                var end = new JsonObject
                {
                    ["kind"] = "model",
                    ["phase"] = "end",
                    ["id"] = value.Id,
                    ["outcome"] = value.Outcome,
                    ["at"] = value.At,
                };
                if (value.Status is not null)
                    end["status"] = value.Status;
                if (value.ErrorKind is not null)
                    end["errorKind"] = value.ErrorKind;
                if (value.Retry)
                    end["retry"] = true;
                if (value.Cooldown)
                {
                    end["cooldown"] = true;
                    CooldownsDirty = true;
                }
                if (!attempts.Remove(value.Id, out var started))
                    return;
                Remember(Finished(started, end));
                events.Add(end);
                return;
            }
            case OverviewFeed.ToolStart value:
            {
                var flight = new JsonObject
                {
                    ["id"] = value.Id,
                    ["sessionId"] = value.SessionId,
                    ["tool"] = value.Tool.ToJson(),
                    ["startedAt"] = value.At,
                };
                if (value.Approved)
                    flight["approved"] = true;
                if (value.Script)
                    flight["script"] = true;
                Track(tools, value.Id, flight);
                Event("tool", "start", value.At, flight);
                Touch(value.SessionId);
                return;
            }
            case OverviewFeed.ToolEnd value:
            {
                var end = new JsonObject
                {
                    ["kind"] = "tool",
                    ["phase"] = "end",
                    ["id"] = value.Id,
                    ["ok"] = value.Ok,
                    ["at"] = value.At,
                };
                if (!tools.Remove(value.Id, out var started))
                    return;
                Remember(Finished(started, end));
                events.Add(end);
                return;
            }
            case OverviewFeed.Denied value:
            {
                var denied = new JsonObject
                {
                    ["kind"] = "deny",
                    ["sessionId"] = value.SessionId,
                    ["tool"] = value.Tool.ToJson(),
                    ["at"] = value.At,
                };
                if (value.Rule is not null)
                    denied["rule"] = value.Rule.ToJson();
                events.Add(denied);
                Remember((JsonObject)denied.DeepClone());
                Touch(value.SessionId);
                return;
            }
            case OverviewFeed.Asked value:
            {
                var ask = new JsonObject
                {
                    ["approvalId"] = value.ApprovalId,
                    ["sessionId"] = value.SessionId,
                    ["tool"] = value.Tool.ToJson(),
                    ["startedAt"] = value.At,
                };
                if (value.Rule is not null)
                    ask["rule"] = value.Rule.ToJson();
                if (asks.Count >= MaxInFlight && !asks.ContainsKey(value.ApprovalId))
                {
                    asks.Remove(asks.First().Key);
                    evicted = true;
                }
                asks[value.ApprovalId] = ask;
                Event("ask", "start", value.At, ask);
                Touch(value.SessionId);
                return;
            }
            case OverviewFeed.AskEnded value:
            {
                var end = new JsonObject
                {
                    ["kind"] = "ask",
                    ["phase"] = "end",
                    ["approvalId"] = value.ApprovalId,
                    ["sessionId"] = value.SessionId,
                    ["status"] = value.Status,
                    ["at"] = value.At,
                };
                Touch(value.SessionId);
                if (!asks.Remove(value.ApprovalId, out var started))
                    return;
                Remember(Finished(started, end));
                events.Add(end);
                return;
            }
            case OverviewFeed.Input value:
            {
                var input = new JsonObject
                {
                    ["kind"] = "input",
                    ["sessionId"] = value.SessionId,
                    ["source"] = value.Source.Source,
                    ["at"] = value.At,
                };
                if (value.Source.Ref is not null)
                    input["ref"] = value.Source.Ref;
                events.Add(input);
                Touch(value.SessionId);
                return;
            }
            case OverviewFeed.Message value:
            {
                var message = new JsonObject
                {
                    ["kind"] = "message",
                    ["sessionId"] = value.SessionId,
                    ["from"] = value.From,
                    ["at"] = value.At,
                };
                if (value.TaskId is not null)
                    message["taskId"] = value.TaskId;
                if (value.TaskEvent is not null)
                    message["taskEvent"] = value.TaskEvent;
                events.Add(message);
                Touch(value.SessionId);
                Touch(value.From);
                return;
            }
        }
    }

    // A Session named by an event is read again at the flush, so the client has its row.
    private void Touch(string? sessionId)
    {
        if (sessionId is not null && !rows.ContainsKey(sessionId))
            dirty.Add(sessionId);
    }

    private void Event(string kind, string phase, long at, JsonObject flight)
    {
        var value = (JsonObject)flight.DeepClone();
        value["kind"] = kind;
        value["phase"] = phase;
        value["at"] = at;
        events.Add(value);
    }

    private void Track(Dictionary<long, JsonObject> flights, long id, JsonObject flight)
    {
        // An end that was never reported (a host fault) must not grow the view without bound.
        if (flights.Count >= MaxInFlight)
        {
            flights.Remove(flights.Keys.Min());
            evicted = true;
        }
        flights[id] = flight;
    }

    private static JsonObject Finished(JsonObject started, JsonObject end)
    {
        var value = (JsonObject)started.DeepClone();
        foreach (var (key, field) in end)
            if (key is not ("phase" or "at"))
                value[key] = field?.DeepClone();
        value["endedAt"] = end["at"]?.DeepClone();
        return value;
    }

    private void Remember(JsonObject value)
    {
        recent.AddFirst(value);
        while (recent.Count > OverviewFeed.RecentLimit)
            recent.RemoveLast();
    }

    internal void SetTopology(JsonObject topology)
    {
        if (Topology is not null && JsonNode.DeepEquals(Topology, topology))
            return;
        Topology = topology;
        topologyChange = topology;
    }

    internal void SetCooldowns(JsonArray value)
    {
        CooldownsDirty = false;
        if (JsonNode.DeepEquals(cooldowns, value))
            return;
        cooldowns = value;
        cooldownsChanged = true;
    }

    internal void SetCounters(JsonObject value)
    {
        if (JsonNode.DeepEquals(counters, value))
            return;
        counters = value;
        countersChanged = true;
    }

    private void Keep(string id, JsonObject projected, JsonObject source)
    {
        rows[id] = projected;
        if (LeavesAt(projected, source) is double at)
            leaves[id] = at;
        else
            leaves.Remove(id);
    }

    private static double? LeavesAt(JsonObject projected, JsonObject source)
    {
        var state = SessionWait.Text(projected["state"]);
        var window = AttentionWindow.Current;
        var lastMessage = LastMessageTime(source);
        if (state == "llm-failed")
            return lastMessage + (window.Now - window.Since);
        return state == "waiting" && !HasOpenRequest(source) && source["meta"]?["wait"] is JsonObject wait
            ? window.WaitLeavesAt(wait, lastMessage)
            : null;
    }

    /// <summary>Marks the waiting and failed rows whose time is over; the next flush reads them again.</summary>
    internal void ExpireAttention()
    {
        var now = AttentionWindow.Current.Now;
        foreach (var (id, at) in leaves)
            if (at < now)
                dirty.Add(id);
    }

    /// <summary>Reads the rows of changed Sessions. A Session that is no longer active leaves.</summary>
    internal void RefreshRows(Func<string, JsonObject?> read)
    {
        foreach (var id in dirty)
        {
            var row = read(id);
            var projected = row is null ? null : Project(row);
            projected ??= new JsonObject
            {
                ["id"] = id,
                ["agent"] = AgentOf(id),
                ["active"] = false,
            };
            var active = projected["active"]?.GetValue<bool>() == true;
            if (rows.TryGetValue(id, out var prior) && JsonNode.DeepEquals(prior, projected))
            {
                // A new message can move the row's end without changing what it shows.
                Keep(id, projected, row!);
                continue;
            }
            if (active)
            {
                if (!rows.ContainsKey(id) && rows.Count >= OverviewFeed.MaxRows)
                    continue;
                Keep(id, projected, row!);
            }
            else
            {
                leaves.Remove(id);
                if (!rows.Remove(id) && !Referenced(id))
                    continue;
            }
            changedRows.Add(projected);
        }
        dirty.Clear();
    }

    // An inactive Session still gets one row when this delta's events name it.
    private bool Referenced(string id) =>
        events.Any(value =>
            SessionWait.Text(value["sessionId"]) == id || SessionWait.Text(value["from"]) == id
        );

    internal JsonObject TakeDelta(long at)
    {
        var delta = new JsonObject { ["type"] = "overview-delta", ["at"] = at };
        if (events.Count > 0)
            delta["events"] = new JsonArray(events.Select(value => (JsonNode?)value).ToArray());
        if (changedRows.Count > 0)
            delta["sessions"] = new JsonArray(
                changedRows.Select(value => (JsonNode?)value.DeepClone()).ToArray()
            );
        if (topologyChange is not null)
            delta["topology"] = topologyChange.DeepClone();
        if (cooldownsChanged)
            delta["cooldowns"] = cooldowns.DeepClone();
        if (countersChanged)
            delta["counters"] = counters.DeepClone();
        events.Clear();
        changedRows.Clear();
        topologyChange = null;
        cooldownsChanged = false;
        countersChanged = false;
        return delta;
    }

    internal JsonObject Snapshot(long at) =>
        new()
        {
            ["type"] = "overview-snapshot",
            ["at"] = at,
            ["topology"] = Topology?.DeepClone() ?? new JsonObject(),
            ["sessions"] = new JsonArray(
                rows.Values.Select(value => (JsonNode?)value.DeepClone()).ToArray()
            ),
            ["inFlight"] = new JsonObject
            {
                ["models"] = Array(attempts.Values),
                ["tools"] = Array(tools.Values),
                ["asks"] = Array(asks.Values),
            },
            ["recent"] = Array(recent),
            ["cooldowns"] = cooldowns.DeepClone(),
            ["counters"] = counters.DeepClone(),
        };

    private static JsonArray Array(IEnumerable<JsonObject> values) =>
        new(values.Select(value => (JsonNode?)value.DeepClone()).ToArray());

    private static string AgentOf(string id)
    {
        var slash = id.IndexOf('/');
        return slash > 0 ? id[..slash] : "main";
    }

    private static double LastMessageTime(JsonObject row) =>
        SessionCatalog.Number(row["meta"]?["lastMessageTime"]) ?? 0;

    private static bool HasOpenRequest(JsonObject row) =>
        SessionCatalog.Number(row["meta"]?["questions"]?["open"]) > 0;

    /// <summary>
    /// The Overview row of one visible overlay row: identity, state, model, Node and the
    /// running tool's name and target. Never arguments, messages or queue contents.
    /// </summary>
    internal static JsonObject? Project(JsonObject row)
    {
        if (SessionWait.Text(row["id"]) is not { } id)
            return null;
        var runtime = row["_runtimeState"] as JsonObject;
        var questions = row["meta"]?["questions"];
        var catalogWait = row["meta"]?["wait"] as JsonObject;
        var lastMessage = LastMessageTime(row);
        var window = AttentionWindow.Current;
        var expired = catalogWait is not null && !HasOpenRequest(row) && !window.ShowsWait(catalogWait, lastMessage);
        var waiting = HasOpenRequest(row) || catalogWait is not null && !expired;
        // An old wait leaves the view, but not while the Session compacts or runs background commands.
        if (
            expired
            && SessionWait.Text(runtime?["state"]) == "waiting"
            && runtime!["compaction"] is null
            && !SessionCatalog.Flag(row["_compacting"])
            && !(SessionWait.Number(row["_runningExecs"]) > 0)
        )
            runtime = null;
        var failed = SessionCatalog.Flag(row["meta"]?["llmFailed"]);
        if ((runtime is null || SessionWait.Text(runtime["state"]) == "idle") && (waiting || failed))
            runtime = new JsonObject { ["state"] = waiting ? "waiting" : "llm-failed" };
        var failure = SessionWait.Text(runtime?["state"]) == "llm-failed";
        if (failure && (SessionCatalog.Flag(row["archived"]) || lastMessage < window.Since))
            return null;
        var projected = new JsonObject
        {
            ["id"] = id,
            ["agent"] = SessionWait.Text(row["agent"]) ?? AgentOf(id),
            ["active"] = runtime is not null,
        };
        void Copy(string from, string to)
        {
            if (SessionWait.Text(row[from]) is { } text)
                projected[to] = text;
        }
        Copy("displayName", "name");
        Copy("parentSessionId", "parent");
        Copy("model", "model");
        Copy("currentNode", "node");
        if (runtime is null)
            return projected;
        projected["state"] = SessionWait.Text(runtime["state"]) ?? "idle";
        if (SessionCatalog.Number(questions?["open"]) > (SessionCatalog.Number(questions?["approvals"]) ?? 0))
            projected["hasOpenQuestion"] = true;
        // The turn itself is held; a background script's approval holds nothing.
        if (
            SessionCatalog.Flag(runtime["awaitingApproval"])
            || waiting && SessionCatalog.Number(questions?["approvals"]) > 0 && !SessionCatalog.Flag(row["busy"])
        )
            projected["awaitingApproval"] = true;
        if (failure)
            projected["since"] = lastMessage;
        else if (SessionWait.Number(runtime["since"]) is double since)
            projected["since"] = since;
        if (SessionWait.Number(runtime["queueLength"]) is > 0 and var queued)
            projected["queue"] = queued;
        if (runtime["compaction"] is not null || SessionCatalog.Flag(row["_compacting"]))
            projected["compacting"] = true;
        if (SessionWait.Number(row["_runningExecs"]) is > 0 and var execs)
            projected["execs"] = execs;
        // Background commands by the Node they run on; the Session may have moved since.
        if (row["_runningExecNodes"] is JsonObject execNodes && execNodes.Count > 0)
            projected["execNodes"] = execNodes.DeepClone();
        if (runtime["tool"] is JsonObject tool && SessionWait.Text(tool["name"]) is { } name)
        {
            var value = new JsonObject
            {
                ["name"] = name,
                ["source"] = SessionWait.Text(tool["source"]),
                ["node"] = SessionWait.Text(tool["executionNode"]),
            };
            if (SessionWait.Text(tool["server"]) is { } server)
                value["server"] = server;
            if (SessionWait.Text(tool["approval"]?["status"]) is { } approval)
                value["approval"] = approval;
            projected["tool"] = value;
        }
        if (SessionWait.Text(runtime["active"]?["modelKey"]) is { } modelKey)
            projected["requestModel"] = modelKey;
        // An explicit wait's stated reason, already one bounded line. A wait on the user's answer
        // keeps its own label.
        if (
            (runtime["waiting"] ?? catalogWait) is JsonObject wait
            && SessionWait.Text(wait["waitingFor"]) != "question"
            && SessionWait.Text(wait["reason"]) is { } reason
        )
            projected["waitReason"] = reason;
        return projected;
    }
}
