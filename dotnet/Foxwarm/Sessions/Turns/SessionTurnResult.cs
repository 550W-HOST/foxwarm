using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

internal sealed record SessionAlert(string Kind, string Id, string[]? Viewers = null, bool MoreWork = false);

/// <summary>
/// Whether a finished turn left the user a new result: it wrote a reply, and the reply is for
/// someone who reads it in the WebUI. The list's New result mark compares the time kept in
/// <c>meta.lastResultAt</c> with what each viewer has seen.
/// </summary>
internal static class SessionTurnResult
{
    internal const string Field = "lastResultAt";
    // Private Session metadata, never projected to a prompt, wait declaration or list row.
    // False: awaiting the first reply. True: already notified, awaiting only completion.
    internal const string Recipients = "completionViewers";
    // Message metadata: the turn ended normally here, without a reply and with nobody waiting
    // for one. SessionContinuation reads it, so such a turn is not taken for an interrupted one.
    internal const string QuietEnd = "quietEnd";

    /// <summary>The record of a quiet end whose response had no content to append.</summary>
    internal static JsonObject QuietEndRow() => new()
    {
        ["role"] = "model",
        ["modelVisible"] = false,
        ["parts"] = new JsonArray(),
        ["__meta"] = new JsonObject { [QuietEnd] = true },
    };

    internal static bool SaysNothing(JsonObject? assistant) =>
        (assistant?["parts"] as JsonArray ?? []).OfType<JsonObject>().All(part =>
            part["functionCall"] is null && string.IsNullOrWhiteSpace(SessionWait.Text(part["text"])));

    /// <summary>
    /// Whether no person's message is still without a reply in text as a turn ends, including one
    /// an earlier turn left: only background notices, timers, other Sessions or external events
    /// have asked for this turn.
    /// </summary>
    /// <param name="inputs">Committed input rows of the turn.</param>
    /// <param name="from">The turn's first input, or null when a continued turn doesn't know it.</param>
    internal static bool IsUnattended(SessionState state, IReadOnlyList<JsonObject> inputs, long? from)
    {
        for (var index = state.History.Count - 1; index >= 0; index--)
        {
            var message = state.History[index];
            var row = message.ToJson();
            // Compaction replaced what came before, perhaps this turn's own input. A summary answers nobody.
            if (row["__meta"]?["contextBlock"] is not null || row["__meta"]?["preservedFromBlockId"] is not null)
                return !inputs.Any(FromPerson);
            if (message.Role == "user")
            {
                if (FromPerson(row))
                    return false;
                if (SettlesEarlierInput(row))
                    return true;
            }
            else if (SessionContinuation.EndedQuietly(message)
                || SessionContinuation.Answers(message, earlierTurn: message.Sequence < from))
                return true;
        }
        return true;
    }

    private static bool FromPerson(JsonObject row) => Source(row) is TurnSource.User or TurnSource.Channel;

    // A wait the Session set for itself ran out, or the rows before belong to the Session this one
    // was created from.
    private static bool SettlesEarlierInput(JsonObject row) =>
        (row["parts"] as JsonArray ?? []).OfType<JsonObject>()
            .Select(part => SessionWait.Text(part["system"]) ?? SessionWait.Text(part["text"]))
            .Select(text => text is null ? null : SessionSequenceProjection.ParseWrapper(text))
            .Any(wrapper => wrapper is { Tag: "foxwarm-system" }
                && (wrapper.Attributes.GetValueOrDefault("type") == "wait-timeout"
                    || wrapper.Attributes.GetValueOrDefault("kind") == "session-boundary"
                        && wrapper.Attributes.GetValueOrDefault("event") is "new-child" or "history-inherited" or "user-child-created"));

    internal static void Remember(JsonObject meta, string[] viewers)
    {
        if (viewers.Length == 0) return;
        var recipients = (meta[Recipients] ??= new JsonObject()).AsObject();
        foreach (var viewer in viewers) recipients[viewer] = false;
    }

    internal static SessionAlert? Finish(JsonObject meta, long time, bool moreWork)
    {
        if (meta[Recipients] is not JsonObject recipients) return null;
        var viewers = recipients.Where(pair => !moreWork || !(bool)pair.Value!).Select(pair => pair.Key).ToArray();
        if (moreWork)
            foreach (var viewer in viewers) recipients[viewer] = true;
        else
            meta.Remove(Recipients);
        return viewers.Length > 0 ? new("result", time.ToString(), viewers, moreWork) : null;
    }

    // Only an authenticated WebUI input identifies a recipient. In particular, a normal
    // result in the list can also have been produced by a timer or another Session.
    internal static string[] Viewers(IReadOnlyList<JsonObject> inputs) => inputs
        // The answer to a copy goes to the Session it was written in, which has the alert.
        .Where(row => row["__meta"]?[NotifiedSessions.Source] is null)
        .Select(row => row["__meta"]?[InputSender.Field]).OfType<JsonObject>()
        .Select(sender => SessionWait.Text(sender["kind"]) switch
        {
            "administrator" when sender["accountId"] is null => "instance",
            "administrator" or "account" when SessionWait.Text(sender["accountId"]) is { } id => "account:" + id,
            "identity" when SessionWait.Text(sender["id"]) is { } id => "identity:" + id,
            _ => null,
        }).OfType<string>().Distinct(StringComparer.Ordinal).ToArray();

    /// <summary>
    /// A turn with input from a WebUI user always counts. Otherwise the reply goes elsewhere when
    /// the Session has a parent, which reads it, or when a channel started the turn. Turns
    /// started by a timer, a Task, another Session or an external event count.
    /// </summary>
    /// <param name="inputs">Committed input rows of the turn.</param>
    internal static bool IsNew(SessionState state, IReadOnlyList<JsonObject> inputs)
    {
        if (!Replied(state))
            return false;
        if (state.Meta[Recipients] is JsonObject { Count: > 0 }) return true;
        var sources = inputs.Select(Source).OfType<TurnSource>().ToArray();
        // Background notices start nothing: the turn goes on with the input they followed.
        if (sources.Length == 0 && Followed(state) is { } followed)
            sources = [followed];
        return sources.Contains(TurnSource.User)
            || SessionCatalog.Text(state.AuthorityEnvelope["parentSessionId"]) is null
                && !sources.Contains(TurnSource.Channel);
    }

    private enum TurnSource { User, Channel, Other }

    private static TurnSource? Source(JsonObject row) =>
        TurnInitiator.FromInput(0, row) is not { } initiator ? null
        : row["__meta"]?[NotifiedSessions.Source] is not null ? TurnSource.Other
        : row["__meta"]?[InputSender.Field] is JsonObject ? TurnSource.User
        : initiator.Kind switch
        {
            // Unwrapped input is typed by a user; a channel type names an unbound channel.
            "user" => initiator.Id is null or "webui" ? TurnSource.User : TurnSource.Channel,
            "channel" => TurnSource.Channel,
            _ => TurnSource.Other,
        };

    private static TurnSource? Followed(SessionState state)
    {
        for (var index = state.History.Count - 1; index >= 0; index--)
            if (state.History[index].Role == "user" && Source(state.History[index].ToJson()) is { } source)
                return source;
        return null;
    }

    // This turn's last model message has text: its final answer, or the words beside the call that
    // ended the turn.
    private static bool Replied(SessionState state)
    {
        for (var index = state.History.Count - 1; index >= 0; index--)
        {
            var message = state.History[index];
            if (message.Role == "tool")
                continue;
            return SessionReplyExcerpt.CommittedText(message) is { } text
                && !string.IsNullOrWhiteSpace(text)
                && SessionWait.Number(message.ToJson()["__meta"]?["timestamp"]) >= state.BusyStartedAt;
        }
        return false;
    }
}
