using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Nodes;

// Match the same fields the Session's list presents, including defaults for native Nodes.
internal readonly record struct NodeListFilter(string? Query, string? Availability)
{
    internal bool Valid => Availability is null or "ready" or "offline" or "unavailable" or "error";

    internal static string Kind(JsonObject summary) =>
        SessionWait.Text(summary["kind"])
        ?? (SessionWait.Text(summary["id"]) == "master" ? "master" : "remote");

    internal static string Provider(JsonObject summary) =>
        SessionWait.Text(summary["provider"])
        ?? (SessionWait.Text(summary["id"]) == "master" ? "master" : "authenticated-remote");

    internal static string AvailabilityOf(JsonObject summary) =>
        SessionWait.Text(summary["availability"])
        ?? (SessionCatalog.Flag(summary["executable"]) ? "ready"
            : SessionCatalog.Flag(summary["connected"]) ? "error"
            : "offline");

    internal static string? Label(JsonObject summary) =>
        SessionWait.Text(summary["displayName"]) is { Length: > 0 and <= 256 } label ? label : null;

    internal bool Matches(JsonObject summary)
    {
        if (Availability is not null && Availability != AvailabilityOf(summary))
            return false;
        if (string.IsNullOrEmpty(Query))
            return true;
        return SessionWait.Text(summary["id"])?.Contains(Query, StringComparison.OrdinalIgnoreCase) == true
            || Label(summary)?.Contains(Query, StringComparison.OrdinalIgnoreCase) == true
            || SessionWait.Text(summary["type"])?.Contains(Query, StringComparison.OrdinalIgnoreCase) == true
            || Kind(summary).Contains(Query, StringComparison.OrdinalIgnoreCase)
            || Provider(summary).Contains(Query, StringComparison.OrdinalIgnoreCase);
    }
}
