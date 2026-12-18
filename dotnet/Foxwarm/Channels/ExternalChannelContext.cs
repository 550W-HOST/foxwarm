using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Channels;

internal sealed record ExternalChannelContext(
    string Instance,
    string Type,
    string Conversation,
    string? Sender,
    string? Username,
    Func<string, Task> Reply,
    string? SelfName = null,
    Action<string>? BeforeQueueAdmission = null,
    Action<string>? EndSessionPresentation = null
)
{
    // Push transports keep their ordinary queue contract. A poller acknowledges its cursor
    // after strict admission, with platform IDs deduplicated in the same authority commit.
    internal bool Polled { get; init; }
    internal string? Receipt { get; init; }
    internal string Target => Instance + ":" + Conversation;
}

internal sealed record ExternalChannelMessage(
    IReadOnlyList<JsonObject> Parts,
    IReadOnlyList<JsonObject>? IngressMetadataParts = null,
    Func<SessionOwner, Task<IReadOnlyList<JsonObject>>>? MaterializeParts = null,
    // Already received bounded files: the routing instance determines the receiving owner,
    // including a newly provisioned guest. This callback does not fetch remote media.
    Func<SessionOwner, Task<IReadOnlyList<JsonObject>>>? BindReceivedFiles = null,
    // Runtime-only Session MCP mount from a trusted in-process channel. It replaces the
    // Session's mount when this input is canonically appended and is never persisted.
    Foxwarm.SessionMcpMount? SessionMcp = null
)
{
    // Only the adapter builds markup. Keep the sender's caption separate for command
    // detection and framing; neither this field nor a trust flag enters the queue.
    internal static JsonObject Markup(string markup, string caption = "") =>
        new() { ["channelMarkup"] = markup, ["text"] = caption };

    internal string Text =>
        string.Join(
            "\n",
            Parts.Select(part => Foxwarm.Sessions.SessionWait.Text(part["text"]) ?? "")
        );
}
