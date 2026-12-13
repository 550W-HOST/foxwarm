using System.Text.Json.Nodes;

namespace Foxwarm.Tests;

internal static class SessionCatalogTests
{
    internal static JsonObject Row(
        string id,
        int time,
        string? parent = null,
        string agent = "main",
        string[]? aliases = null
    )
    {
        var row = new JsonObject
        {
            ["id"] = id,
            ["agent"] = agent,
            ["aliases"] = new JsonArray(
                (aliases ?? []).Select(alias => (JsonNode?)JsonValue.Create(alias)).ToArray()
            ),
            ["busy"] = false,
            ["queueLength"] = 0,
            ["meta"] = new JsonObject { ["lastMessageTime"] = time, ["messageCount"] = 0 },
        };
        if (parent is not null)
            row["parentSessionId"] = parent;
        return row;
    }
}
