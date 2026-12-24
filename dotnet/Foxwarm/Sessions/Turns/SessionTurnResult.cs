using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

/// <summary>
/// Whether a finished turn left the user a new result: it wrote a reply, and the reply is for
/// someone who reads it in the WebUI. The list's New result mark compares the time kept in
/// <c>meta.lastResultAt</c> with what each viewer has seen.
/// </summary>
internal static class SessionTurnResult
{
    internal const string Field = "lastResultAt";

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
