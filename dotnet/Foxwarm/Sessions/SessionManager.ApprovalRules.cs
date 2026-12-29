using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.Sessions;

internal sealed partial class SessionManager
{
    private Task RemoveSessionApprovalRulesAsync(string id) =>
        authorization.ApprovalRules.UpdateAsync(null,
            rule => (string?)rule["scope"] == "session" && (string?)rule["session"] == id);

    // A rule only exempts the ask it was approved for. Reuse the same identity and
    // authorization-version checks for the list and the decision-time recheck.
    private bool ApprovalRuleCurrent(JsonObject rule, ToolAuthorizationPolicy global)
    {
        var agent = (string)rule["agent"]!;
        var anchor = rule["anchor"]!.AsObject();
        var layer = (string)anchor["layer"]!;
        if (layer == ApprovalRuleOffer.ConnectionLayer)
        {
            if (Capabilities.Connections is not { } connections) return false;
            var expected = rule["match"]!["connection"]!;
            try
            {
                var current = connections.Approval(Guid.Parse((string)expected["id"]!), agent, expected.AsObject());
                return JsonNode.DeepEquals(current["version"], expected["version"]);
            }
            catch (ConnectionTools.ConnectionError) { return false; }
        }
        var name = layer == "global" ? null : layer["agent:".Length..];
        var policy = name is null ? global : agents.NamedRuleLayers(agent).FirstOrDefault(item => item.Agent == name).Policy;
        if (policy is null) return false;
        if ((string?)anchor["revision"] == "ask") return (string?)policy.Value["defaultAction"] == "ask";
        return policy.Value["rules"]!.AsArray().OfType<JsonObject>().Any(candidate =>
            (anchor["id"] is null || (string?)candidate["id"] == (string?)anchor["id"])
            && JsonNode.DeepEquals(anchor, ApprovalRuleOffer.Trigger(name, policy, candidate)));
    }

    internal async Task<JsonObject> ApprovalRuleListAsync(CancellationToken token)
    {
        var rules = await authorization.ApprovalRules.ReadAsync(token, forManagement: true);
        var global = await authorization.LoadAsync(token);
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var rows = new JsonArray();
        foreach (var rule in rules)
        {
            var row = rule.DeepClone().AsObject();
            var scope = (string)rule["scope"]!;
            var session = (string)rule["session"]!;
            var target = await Catalog.QueryAsync(() => FindCanonical(session)?.Metadata() ?? CatalogMetadata(session));
            row["sessionExists"] = target is not null;
            if (SessionWait.Text(target?.Display["displayName"]) is { Length: > 0 } name)
                row["sessionName"] = name;
            var reason = (long?)rule["expiresAt"] <= now ? "expired"
                : scope != "all" && !agents.Exists((string)rule["agent"]!) ? "agentMissing"
                : scope == "session" && target is null ? "sessionMissing"
                : ApprovalRuleCurrent(rule, global) ? null
                : (string?)rule["anchor"]!["layer"] == ApprovalRuleOffer.ConnectionLayer ? "connectionChanged" : "triggerChanged";
            row["inactiveReason"] = reason;
            row["status"] = reason is null ? "active" : reason == "expired" ? "expired" : "inactive";
            rows.Add(row);
        }
        return new() { ["rules"] = rows };
    }
}
