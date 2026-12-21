using System.Text.Json.Nodes;
using Foxwarm.Secrets;

namespace Foxwarm.Models;

internal sealed record LiveConnection(Uri BaseUrl, string ApiKey, string Model, JsonArray? IceServers);

internal sealed partial class HostModels
{
    // Keep unresolved references during destination analysis. Runtime captures have a lookup
    // and disable the feature if a referenced credential is unavailable.
    private static LiveConnection? ParseLive(JsonObject root, Func<string, string?>? lookup)
    {
        if (root["live"] is null)
            return null;
        if (root["live"] is not JsonObject live
            || live.Any(p => p.Key is not ("baseUrl" or "apiKey" or "model" or "iceServers")))
            throw new InvalidDataException("Expected live with baseUrl, apiKey, model and optional iceServers.");
        AppConfigurationRules.HttpUrl(live["baseUrl"], "live.baseUrl");
        var endpoint = new Uri(Text(live, "baseUrl")!.Trim());
        if (endpoint.Scheme == "http" && !endpoint.IsLoopback)
            throw new InvalidDataException("live.baseUrl must use HTTPS except on loopback.");
        if (endpoint.AbsolutePath.TrimEnd('/').EndsWith("/live/sessions", StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("Set live.baseUrl to the API root, without /live/sessions.");
        const string model = "gpt-live-1.2";
        if (live["model"] is not null && Text(live, "model") != model)
            throw new InvalidDataException($"live.model must be {model}.");

        var missing = new List<string>();
        string? Credential(JsonObject entry, string name)
        {
            if (entry[name] is null)
                return null;
            var text = Sessions.SessionWait.Text(entry[name]) ?? throw new InvalidDataException($"Live {name} must be a string.");
            return lookup is null ? text : SecretReferences.Resolve(text, lookup, missing);
        }
        var key = Credential(live, "apiKey");
        if (live["iceServers"] is not (null or JsonArray))
            throw new InvalidDataException("live.iceServers must be an array.");
        var servers = live["iceServers"]?.DeepClone().AsArray();
        foreach (var entry in servers ?? [])
        {
            if (entry is not JsonObject server
                || server.Any(p => p.Key is not ("urls" or "username" or "credential"))
                || server["username"] is not null && Text(server, "username") is null)
                throw new InvalidDataException("Live ICE servers accept urls, username and credential.");
            static bool IceUrl(JsonNode? url) => url is JsonValue value
                && value.TryGetValue<string>(out var text)
                && Uri.TryCreate(text, UriKind.Absolute, out var uri)
                && uri.Scheme is "stun" or "stuns" or "turn" or "turns";
            if (server["urls"] is JsonArray list ? list.Count == 0 || !list.All(IceUrl) : !IceUrl(server["urls"]))
                throw new InvalidDataException("Expected STUN or TURN urls in live.iceServers.");
            if (Credential(server, "credential") is { } credential)
                server["credential"] = credential;
        }
        return missing.Count > 0 || string.IsNullOrWhiteSpace(key)
            ? null : new LiveConnection(endpoint, key, model, servers);
    }
}
