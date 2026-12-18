using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Storage;

namespace Foxwarm;

/// <summary>One runtime's civil time. Capture Zone once when rendering a group of timestamps.</summary>
internal sealed class RuntimeTimeZone(TimeZoneInfo? tenantZone = null)
{
    private volatile TimeZoneInfo? current = tenantZone;
    internal TimeZoneInfo Zone => current ?? TimeZoneInfo.Local;
    internal TimeZoneInfo? TenantZone => current;
    internal bool Hosted => current is not null;

    internal void Publish(TimeZoneInfo zone) => current = zone;

    internal static TimeZoneInfo? Resolve(string? id)
    {
        if (id == "UTC")
            return TimeZoneInfo.Utc;
        if (
            id is not { Length: > 0 and <= 128 }
            || !Regex.IsMatch(id, @"\A(?!posix/|right/)[A-Za-z0-9_+-]+(?:/[A-Za-z0-9_+-]+)+\z")
            || !TimeZoneInfo.TryFindSystemTimeZoneById(id, out var zone)
            || !zone.HasIanaId
            || zone.Id != id
        )
            return null;
        return zone;
    }

    internal static TimeZoneInfo Read(byte[]? bytes)
    {
        if (bytes is null)
            return TimeZoneInfo.Utc;
        try
        {
            if (JsonNode.Parse(ConfigDocumentText.Decode(bytes)) is not JsonObject settings
                || !settings.ContainsKey("timeZone"))
                return TimeZoneInfo.Utc;
            if (settings["timeZone"] is JsonValue value && value.TryGetValue<string>(out var id)
                && Resolve(id) is { } zone)
                return zone;
        }
        catch (JsonException) { }
        MainLog.Diagnostic("The stored WebUI time zone is invalid; using UTC.", failure: true);
        return TimeZoneInfo.Utc;
    }

    internal static DateTimeOffset Local(DateTimeOffset instant, TimeZoneInfo? zone) =>
        TimeZoneInfo.ConvertTime(instant, zone ?? TimeZoneInfo.Local);

    internal static string Timestamp(TimeZoneInfo? zone, DateTimeOffset? instant = null)
    {
        var time = Local(instant ?? DateTimeOffset.UtcNow, zone);
        return time.ToString("yyyy-MM-dd HH:mm:ss ", CultureInfo.InvariantCulture)
            + time.ToString("zzz", CultureInfo.InvariantCulture).Replace(":", "", StringComparison.Ordinal);
    }
}
