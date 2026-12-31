using System.Runtime.CompilerServices;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Sessions;
using static Foxwarm.Sessions.SessionWait;

namespace Foxwarm.Channels.WebUi;

// The same canonical spelling as conversationQuery in preparedChatHistory. No
// cursors, source ranges or authority hints are accepted from a subscription.
internal sealed partial record ConversationWatch(string Id, string Query, bool Expanded)
{
    [GeneratedRegex(@"\Acommentary=[01]&communications=(?:none|all|parent)&usage=[01](?:&plain=1)?\z")]
    private static partial Regex Projection();

    internal static ConversationWatch[] Read(JsonNode? node, int limit)
    {
        if (node is null) return [];
        if (node is not JsonArray items || items.Count > limit) throw Invalid();
        return items.Select(item =>
        {
            if (item is not JsonObject obj || Text(obj["sessionId"]) is not { Length: > 0 and <= 512 } id
                || Text(obj["projection"]) is not { Length: <= 100 } query || !Projection().IsMatch(query)
                || obj["expanded"] is not JsonValue flag || !flag.TryGetValue<bool>(out var expanded)) throw Invalid();
            return new ConversationWatch(id, query, expanded);
        }).ToArray();

        static SessionListQueryException Invalid() => new("CONVERSATIONS_INVALID", "Invalid Conversation subscription.");
    }

    internal ConversationOptions Options(SessionOwner owner) => new(Query.StartsWith("commentary=1", StringComparison.Ordinal),
        Query.Contains("communications=all", StringComparison.Ordinal), Query.Contains("usage=1", StringComparison.Ordinal),
        Peer: Query.Contains("communications=parent", StringComparison.Ordinal) ? owner.Metadata().ParentSessionId : null);
}

// One per canonical Session, projection and socket revision. Only the output pump
// advances the baseline. Stream deltas and temporary commands never read history.
internal sealed class ConversationFeed(ConversationWatch watch)
{
    // Retained projections inherit only the state that crossed the socket write
    // barrier. A queued or superseded projection may already be further ahead.
    private sealed record Baseline(JsonObject? Rows, JsonObject State, JsonArray Queue,
        ConditionalWeakTable<SessionOwner, SessionSnapshot>? Opening, long Latest, long Version);
    private sealed class Delivery { internal Baseline? Sent; }
    private Delivery delivery = new();
    internal void ContinueFrom(ConversationFeed previous) => delivery = previous.delivery;
    internal void Written() => delivery.Sent = new(lastRows, lastState!, queue, opening, latest, version);

    internal readonly ConversationStream Stream = new();
    internal string Query => watch.Query;
    internal bool Expanded => watch.Expanded;
    private JsonObject? lastRows;
    private JsonObject? lastState;
    private JsonArray queue = [];
    // Never keep a resident owner or its active context alive for an idle tab.
    // A cold replacement has no opening snapshot: its first page stands alone.
    private ConditionalWeakTable<SessionOwner, SessionSnapshot>? opening;
    private long latest;
    private long version;

    internal JsonObject Frame(JsonObject data)
    {
        data["projection"] = Query;
        return data;
    }

    internal async Task<JsonObject> Start(SessionManager sessions, SessionOwner owner, WebUiRequest? viewer, CancellationToken token)
    {
        if (delivery.Sent is { } previous)
        {
            (lastRows, lastState, queue, opening, latest, version) = previous;
            // Registration carries a complete state, including for a second pane
            // joining the same projection, plus any rows missed by the old pane.
            return (await Update(sessions, owner, viewer, false, token, registering: true))!;
        }
        var snapshot = owner.Entry.Snapshot();
        opening = new() { { owner, snapshot } };
        queue = WebUiContract.QueuedPreview(snapshot);
        latest = snapshot.NextMessageSeq - 1;
        version = snapshot.HistoryVersion;
        var session = owner.BuildDto();
        lastState = viewer?.Session(session) ?? session;
        // Queue edits do not advance the history sequence. A new revision can
        // supersede an older buffered edit, so the barrier includes this preview.
        var start = Frame(new JsonObject
        {
            ["type"] = "conversation-start", ["sessionId"] = owner.Id, ["state"] = lastState.DeepClone(),
            ["latestSeq"] = latest, ["historyVersion"] = version, ["queuedMessages"] = queue.DeepClone(),
        });
        if (viewer is not null) WebUiSessionImages.Project(start, owner.Id, archive: false);
        return start;
    }

    private JsonObject Read(SessionManager sessions, SessionOwner owner, SessionSnapshot snapshot, JsonObject? state, bool files, CancellationToken token)
    {
        var history = new ConversationHistory(owner.Archive, snapshot, files ? sessions.Activity.TurnFiles(owner.Id) : null);
        var page = history.Page(new(Plain: Query.EndsWith("&plain=1", StringComparison.Ordinal)), watch.Options(owner), token, new ConversationTimingContext
        {
            RuntimeState = state?["runtimeState"] as JsonObject, BusyStartedAt = snapshot.BusyStartedAt,
            TurnStart = owner.Entry.TurnStart, Now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
        })!;
        return page;
    }

    internal async Task<JsonObject?> Update(SessionManager sessions, SessionOwner owner, WebUiRequest? viewer, bool replace, CancellationToken token, bool registering = false)
    {
        var snapshot = owner.Entry.Snapshot();
        var dto = owner.BuildDto();
        var state = viewer?.Session(dto) ?? dto;
        var next = snapshot.NextMessageSeq - 1;
        var rewrite = snapshot.HistoryVersion != version;
        var changed = replace || rewrite || latest != next;
        var preview = WebUiContract.QueuedPreview(snapshot);
        var queueChanged = !JsonNode.DeepEquals(queue, preview) || !JsonNode.DeepEquals(state["queueLength"], lastState?["queueLength"]);
        if (!registering && !changed && !queueChanged && JsonNode.DeepEquals(state, lastState)) return null;
        queue = preview;
        var patch = Frame(new JsonObject
        {
            ["type"] = "conversation-patch", ["sessionId"] = owner.Id, ["state"] = state.DeepClone(),
            ["baseSeq"] = latest, ["latestSeq"] = next, ["historyVersion"] = snapshot.HistoryVersion,
        });
        // A status transition frequently keeps exactly the same visible summary.
        // Carry it only across adjacent frames of this viewer's own projection.
        if (registering)
        {
            patch["type"] = "conversation-start";
            patch["queuedMessages"] = queue.DeepClone();
            if (viewer is not null) WebUiSessionImages.Project(patch, owner.Id, archive: false);
        }
        else if (patch["state"]?["runtimeState"] is JsonObject runtime && lastState?["runtimeState"] is JsonObject previous)
        {
            if (runtime["activity"] is JsonObject activity && previous["activity"] is JsonObject prior)
            {
                foreach (var field in new[] { "reasoning", "tool" })
                {
                    if (activity[field] is null || !JsonNode.DeepEquals(prior[field], activity[field])) continue;
                    activity.Remove(field);
                    patch[field == "tool" ? "keepTool" : "keepReasoning"] = true;
                }
            }
            if (runtime["tool"] is JsonObject tool && tool["argsPreview"] is not null
                && JsonNode.DeepEquals(tool["argsPreview"], previous["tool"]?["argsPreview"]))
            {
                tool.Remove("argsPreview");
                patch["keepPreview"] = true;
            }
        }
        // Identity, settings and topology usually do not change during a turn.
        // Keep runtime state as one observation, and patch the other top-level
        // fields against the same socket revision's registration snapshot.
        if (!registering && lastState is not null)
        {
            var fields = patch["state"]!.AsObject();
            foreach (var (key, old) in lastState)
            {
                if (!fields.TryGetPropertyValue(key, out var value))
                {
                    (patch["removed"] ??= new JsonArray()).AsArray().Add(JsonValue.Create(key));
                    continue;
                }
                if (key is not ("runtimeState" or "busy") && JsonNode.DeepEquals(old, value)) fields.Remove(key);
            }
        }
        // Rewrites invalidate the reader's cursors. The client reopens around its
        // own reading edge, which may be a long way from the tail.
        if (rewrite)
        {
            opening = new() { { owner, snapshot } };
            lastRows = null;
        }
        else if (changed || queueChanged)
        {
            var tail = WebUIChannel.ConversationTail(sessions, snapshot, dto, viewer, null, token);
            tail.Remove("session");
            patch["tail"] = tail;
        }
        if (!rewrite && (changed || TimingChanged(lastState, state)
            || registering && !JsonNode.DeepEquals(lastState?["runtimeState"]?["retry"], state["runtimeState"]?["retry"])))
        {
            // No second read at subscription time: most panes never change. A first
            // update reconstructs its baseline from the immutable opening snapshot.
            if (opening is not null && opening.TryGetValue(owner, out var baseline))
                lastRows = Read(sessions, owner, baseline, lastState, viewer is null, token);
            opening = null;
            var page = Read(sessions, owner, snapshot, state, viewer is null, token);
            Suffix(patch, lastRows, page);
            lastRows = page;
            if (next > latest)
            {
                var turns = new JsonArray();
                for (var i = snapshot.History.Count - 1; i >= 0; i--)
                {
                    var message = snapshot.History[i];
                    if (message.Sequence is not long seq) continue;
                    if (seq <= latest) break;
                    if (message.Role == "user" && WebUiTurnIndex.Turn(seq, 0, message.ToJson()) is { } turn) turns.Insert(0, turn);
                }
                if (turns.Count > 0) patch["turns"] = turns;
            }
        }
        if (patch["rows"] is not null || patch["tail"] is not null)
        {
            await sessions.Images.ExternalizeTreeAsync(patch, strict: false, token);
            if (viewer is not null)
            {
                new ConversationHistory(owner.Archive, snapshot).ProjectImages(patch, owner.Id);
                if (patch["tail"] is JsonObject metadata) WebUiSessionImages.Project(metadata, owner.Id, archive: false);
            }
        }
        lastState = state;
        latest = next;
        version = snapshot.HistoryVersion;
        return patch;
    }

    // A new summary alone must not reread history. Only compare the runtime
    // observations that ConversationTiming uses to extend the active interval.
    private static bool TimingChanged(JsonObject? before, JsonObject after)
    {
        if (!JsonNode.DeepEquals(before?["busyStartedAt"], after["busyStartedAt"])) return true;
        var old = before?["runtimeState"];
        var state = after["runtimeState"];
        return !JsonNode.DeepEquals(old?["busy"], state?["busy"])
            || !JsonNode.DeepEquals(old?["state"], state?["state"])
            || !JsonNode.DeepEquals(old?["since"], state?["since"])
            || !JsonNode.DeepEquals(old?["approvalWaits"], state?["approvalWaits"])
            || !JsonNode.DeepEquals(old?["tool"]?["id"], state?["tool"]?["id"]);
    }

    // A reply, a late receipt or the second segment can change an existing row.
    // Keep only the unchanged overlap and replace everything after its last key.
    internal static void Suffix(JsonObject patch, JsonObject? previous, JsonObject page)
    {
        var rows = page["rows"]!.AsArray();
        var skip = 0;
        if (previous?["rows"] is JsonArray old && rows.Count > 0)
        {
            var start = 0;
            while (start < old.Count && Text(old[start]?["key"]) != Text(rows[0]?["key"])) start++;
            while (skip < rows.Count && start + skip < old.Count && JsonNode.DeepEquals(rows[skip], old[start + skip])) skip++;
            if (skip > 0) patch["after"] = rows[skip - 1]!["key"]!.DeepClone();
        }
        patch["rows"] = new JsonArray(rows.Skip(skip).Select(row => row!.DeepClone()).ToArray());
        patch["hasEarlier"] = page["hasEarlier"]?.DeepClone();
    }
}
