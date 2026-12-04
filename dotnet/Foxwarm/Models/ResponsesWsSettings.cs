using System.Text.Json.Nodes;

namespace Foxwarm.Models;

internal sealed record ResponsesWsSettings(
    int KeepAliveMs,
    int IdleTimeoutMs,
    int MaxAgeMs,
    int MaxIdleConnections,
    bool Steering = false
)
{
    internal static readonly ResponsesWsSettings Default = new(30_000, 600_000, 3_600_000, 5);
    internal static readonly string[] Fields =
    [
        "wsSteering",
        "wsKeepAliveMs",
        "wsIdleTimeoutMs",
        "wsMaxAgeMs",
        "wsMaxIdleConnections",
    ];

    internal ResponsesWsSettings Overlay(JsonObject? scope, string providerType)
    {
        if (scope is null || !Fields.Any(scope.ContainsKey))
            return this;
        if (providerType != "openai-ws")
            throw new InvalidDataException(
                Fields.First(scope.ContainsKey) + " is only supported on openai-ws."
            );

        int Read(string field, int inherited, int minimum) =>
            scope.TryGetPropertyValue(field, out var value)
                ? HostModels.Integer(value, field, minimum)
                : inherited;

        return new(
            Read("wsKeepAliveMs", KeepAliveMs, 0),
            Read("wsIdleTimeoutMs", IdleTimeoutMs, 1),
            Read("wsMaxAgeMs", MaxAgeMs, 1),
            Read("wsMaxIdleConnections", MaxIdleConnections, 0),
            scope.TryGetPropertyValue("wsSteering", out var flag)
                ? flag is JsonValue value && value.TryGetValue<bool>(out var enabled)
                    ? enabled
                    : throw new InvalidDataException("wsSteering must be a boolean.")
                : Steering
        );
    }
}
