using System.Text.Json.Nodes;
using Foxwarm.Storage;

namespace Foxwarm.Sessions;

/// <summary>
/// The latest result each WebUI viewer has seen of each Session, so a result seen on one device
/// is no longer new on another. A viewer is an account, a named access identity or everyone who
/// signs in with the instance token. Results from before a viewer's first visit are never new.
/// </summary>
internal sealed class SessionSeen(IStateDocument document)
{
    private sealed record Viewer(long Since, Dictionary<string, long> Seen);

    private readonly object gate = new();
    private Dictionary<string, Viewer>? viewers;

    /// <summary>A viewer saw a Session's result: viewer, Session ID, result time.</summary>
    internal event Action<string, string, long>? Changed;

    /// <summary>What the viewer has seen: <c>since</c> and the result time by Session ID.</summary>
    internal JsonObject Read(string viewer)
    {
        lock (gate)
        {
            if (!Load().TryGetValue(viewer, out var value))
            {
                value = viewers![viewer] = new(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), new(StringComparer.Ordinal));
                Save();
            }
            return ToJson(value);
        }
    }

    /// <summary>Moves the viewer's mark forward to a result; an older or known one changes nothing.</summary>
    internal void Mark(string viewer, string sessionId, long result)
    {
        lock (gate)
        {
            if (!Load().TryGetValue(viewer, out var value) || result <= value.Since || result <= value.Seen.GetValueOrDefault(sessionId))
                return;
            value.Seen[sessionId] = result;
            Save();
        }
        Changed?.Invoke(viewer, sessionId, result);
    }

    internal void Rename(string previous, string id) => Update(seen =>
    {
        if (!seen.Remove(previous, out var result))
            return false;
        seen[id] = result;
        return true;
    });

    internal void Forget(string id) => Update(seen => seen.Remove(id));

    private void Update(Func<Dictionary<string, long>, bool> change)
    {
        lock (gate)
            if (Load().Values.Count(viewer => change(viewer.Seen)) > 0)
                Save();
    }

    private Dictionary<string, Viewer> Load()
    {
        if (viewers is not null)
            return viewers;
        var result = new Dictionary<string, Viewer>(StringComparer.Ordinal);
        if (document.ReadText() is { } text && JsonNode.Parse(text)?["viewers"] is JsonObject stored)
            foreach (var (id, value) in stored)
                result[id] = new(
                    (long)(SessionWait.Number(value?["since"]) ?? 0),
                    (value?["seen"] as JsonObject ?? []).ToDictionary(
                        pair => pair.Key,
                        pair => (long)(SessionWait.Number(pair.Value) ?? 0),
                        StringComparer.Ordinal
                    )
                );
        return viewers = result;
    }

    private void Save() =>
        document.ReplaceText(
            new JsonObject
            {
                ["version"] = 1,
                ["viewers"] = new JsonObject(viewers!.Select(pair => KeyValuePair.Create(pair.Key, (JsonNode?)ToJson(pair.Value)))),
            }.ToJsonString()
        );

    private static JsonObject ToJson(Viewer value) =>
        new()
        {
            ["since"] = value.Since,
            ["seen"] = new JsonObject(value.Seen.Select(pair => KeyValuePair.Create(pair.Key, (JsonNode?)JsonValue.Create(pair.Value)))),
        };
}
