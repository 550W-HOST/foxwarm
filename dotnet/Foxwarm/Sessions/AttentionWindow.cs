using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

/// <summary>
/// How long a Session that only waits, or whose last turn failed, stays in the Overview and in the
/// waiting counts: until its last message is older than <see cref="Length"/>. A wait that will
/// resume by itself stays longer. Open questions and approvals have no limit; callers check those
/// first. The catalog queries and the WebUI's <c>countsAsWaiting</c> apply the same rule.
/// </summary>
internal readonly record struct AttentionWindow(long Since, long Now)
{
    internal static readonly TimeSpan Length = TimeSpan.FromDays(3);

    internal static AttentionWindow Current
    {
        get
        {
            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            return new(now - (long)Length.TotalMilliseconds, now);
        }
    }

    /// <summary>
    /// When a wait leaves: at the end of the window or at its wake time, whichever is later. Null
    /// while it waits for a background command or script; that ID leaves the wait when it ends.
    /// </summary>
    internal double? WaitLeavesAt(JsonObject wait, double lastMessageTime)
    {
        if (SessionWait.Strings(wait["waitExecIds"]).Length > 0)
            return null;
        var leaves = lastMessageTime + (Now - Since);
        return SessionWait.Number(wait["timeoutSeconds"]) is > 0 and var seconds
            && SessionWait.Number(wait["startedAt"]) is double started
            ? Math.Max(leaves, started + seconds * 1000)
            : leaves;
    }

    internal bool ShowsWait(JsonObject wait, double lastMessageTime) =>
        WaitLeavesAt(wait, lastMessageTime) is not double leaves || leaves >= Now;

    /// <summary>Whether an idle Session counts as waiting.</summary>
    internal bool CountsAsWaiting(SessionMetadata session) =>
        !session.Busy
        && (
            SessionCatalog.Number(session.Questions?["open"]) > 0
            || session.Wait is { } wait && ShowsWait(wait, session.LastMessageTime)
        );
}
