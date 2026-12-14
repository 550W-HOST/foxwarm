using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Overview;

/// <summary>
/// The installation shape System › Overview draws: inputs, Agents with Session counts, the
/// model catalog, rule layers, Nodes and MCP servers. Read from Main-owned catalogs and
/// configuration only; nothing here loads a Session, connects to a server or lists a Provider.
/// </summary>
internal static class OverviewTopology
{
    internal static async Task<JsonObject> BuildAsync(
        SessionManager manager,
        CancellationToken token
    )
    {
        var summary = manager.Catalog.Summary();
        var topology = new JsonObject
        {
            ["sessions"] = new JsonObject { ["total"] = summary["total"]?.DeepClone() },
            ["agents"] = new JsonArray(
                manager
                    .Catalog.AgentCounts()
                    .OfType<JsonObject>()
                    .Select(row =>
                        (JsonNode?)
                            new JsonObject
                            {
                                ["agent"] = row["agent"]?.DeepClone(),
                                ["sessions"] = row["count"]?.DeepClone(),
                            }
                    )
                    .ToArray()
            ),
            ["models"] = Models(manager),
            ["rules"] = await RulesAsync(manager, token).ConfigureAwait(false),
            ["nodes"] = Nodes(manager),
            ["mcp"] = Mcp(manager),
            ["inputs"] = Inputs(manager),
        };
        return topology;
    }

    private static JsonObject Models(SessionManager manager)
    {
        var catalog = manager.Models.Capture();
        var routes = new JsonArray();
        var providers = new SortedDictionary<string, string>(StringComparer.Ordinal);
        foreach (var model in catalog.Options)
        {
            var route = new JsonObject
            {
                ["key"] = model.Key,
                ["provider"] = model.ProviderKey,
                ["type"] = model.ProviderType,
            };
            if (model.IsVirtual || model.ProviderType == "alias")
                route["targets"] = new JsonArray(
                    model.Targets.Select(target => (JsonNode?)JsonValue.Create(target)).ToArray()
                );
            else
                providers.TryAdd(model.ProviderKey, model.ProviderType);
            routes.Add(route);
        }
        // Leaves reached only through a virtual route still belong to a provider.
        foreach (var leaf in catalog.All)
            if (!leaf.IsVirtual)
                providers.TryAdd(leaf.ProviderKey, leaf.ProviderType);
        return new JsonObject
        {
            ["default"] = catalog.DefaultKey,
            ["routes"] = routes,
            ["providers"] = new JsonArray(
                providers
                    .Select(pair =>
                        (JsonNode?)new JsonObject { ["key"] = pair.Key, ["type"] = pair.Value }
                    )
                    .ToArray()
            ),
        };
    }

    private static async Task<JsonObject> RulesAsync(
        SessionManager manager,
        CancellationToken token
    )
    {
        var rules = new JsonObject { ["agentLayers"] = manager.AgentStore.RuleAgentCount() };
        try
        {
            var policy = await manager.Authorization.LoadAsync(token).ConfigureAwait(false);
            rules["available"] = true;
            rules["defaultAction"] = SessionWait.Text(policy.Value["defaultAction"]) ?? "allow";
            rules["rules"] = (policy.Value["rules"] as JsonArray)?.Count ?? 0;
        }
        catch (ToolAuthorizationUnavailableException)
        {
            rules["available"] = false;
        }
        return rules;
    }

    private static JsonArray Nodes(SessionManager manager)
    {
        var sessions = manager
            .Catalog.NodeCounts()
            .OfType<JsonObject>()
            .ToDictionary(
                row => SessionWait.Text(row["node"]) ?? "",
                row => SessionWait.Number(row["count"]) ?? 0,
                StringComparer.Ordinal
            );
        var nodes = new JsonArray();
        foreach (var node in manager.NodeSummaries().OfType<JsonObject>())
        {
            if (SessionWait.Text(node["id"]) is not { } id)
                continue;
            nodes.Add(
                new JsonObject
                {
                    ["id"] = id,
                    ["name"] = SessionWait.Text(node["displayName"]) ?? id,
                    ["kind"] = NodeKind(id, node),
                    ["online"] =
                        SessionCatalog.Flag(node["online"])
                        || SessionWait.Text(node["availability"]) == "ready",
                    ["sessions"] = sessions.GetValueOrDefault(id),
                }
            );
        }
        return nodes;
    }

    // What kind of Node this is, as Overview labels it; null when the type says nothing useful.
    private static string? NodeKind(string id, JsonObject node)
    {
        if (id == "master")
            return "main";
        if (node["provider"] is not null)
            return "provider";
        if (SessionWait.Text(node["launch"]?["method"]) == "app")
            return "app";
        return SessionWait.Text(node["type"]) switch
        {
            "cli-node" or "cli" => "cli",
            "shell-node" => "shell",
            "browser-node" => "browser",
            "android-node" => "android",
            _ => null,
        };
    }

    private static JsonArray Mcp(SessionManager manager)
    {
        var servers = new JsonArray();
        foreach (var server in manager.OutboundMcp.Summaries().OfType<JsonObject>())
        {
            var name = SessionWait.Text(server["name"])!;
            var value = new JsonObject
            {
                ["name"] = name,
                ["enabled"] = server["enabled"]?.DeepClone(),
                ["transport"] = server["transport"]?.DeepClone(),
            };
            if (manager.OutboundMcp.Observed(name) is { } observed)
            {
                value["status"] = SessionCatalog.Flag(observed["ok"]) ? "ok" : "error";
                if (observed["toolCount"] is { } count)
                    value["toolCount"] = count.DeepClone();
            }
            servers.Add(value);
        }
        return servers;
    }

    private static JsonObject Inputs(SessionManager manager)
    {
        var channels = new JsonArray();
        foreach (var channel in (manager.ManagedChannels?.Statuses() ?? []).OfType<JsonObject>())
        {
            var id = SessionWait.Text(channel["channelId"]);
            if (id is null or "webui" or "tui")
                continue;
            channels.Add(
                new JsonObject
                {
                    ["id"] = id,
                    ["type"] = channel["type"]?.DeepClone(),
                    ["running"] = channel["running"]?.DeepClone(),
                    ["enabled"] = channel["enabled"]?.DeepClone(),
                    ["error"] = SessionWait.Text(channel["lastError"]) is not null,
                }
            );
        }
        var webhooks = new JsonArray();
        var clients = 0;
        if (manager.Models.ConfigurationOwner?.Access is { } access)
            foreach (
                var (id, identity) in access.Snapshot.OrderBy(
                    pair => pair.Key,
                    StringComparer.Ordinal
                )
            )
            {
                if (identity.Webhook is { } hook)
                    webhooks.Add(new JsonObject { ["id"] = id, ["session"] = hook.Session });
                if (identity.Mcp)
                    clients++;
            }
        return new JsonObject
        {
            ["channels"] = channels,
            ["webhooks"] = webhooks,
            ["mcpClients"] = clients,
            ["timers"] = manager.Timers.ScheduledCount(),
        };
    }
}
