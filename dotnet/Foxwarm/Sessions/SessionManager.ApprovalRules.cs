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
                var current = connections.Approval(Guid.Parse((string)expected["id"]!), agent, (string?)expected["project"] ?? "");
                return JsonNode.DeepEquals(current["version"], expected["version"]);
            }
            catch (ConnectionTools.ConnectionError) { return false; }
        }
        var name = layer == "global" ? null : layer["agent:".Length..];
        var policy = name is null ? global : agents.NamedRuleLayers(agent).FirstOrDefault(item => item.Agent == name).Policy;
        if (policy is null) return false;
        var index = (int)anchor["index"]!;
        if (index < 0) return (string?)policy.Value["defaultAction"] == "ask";
        var rules = policy.Value["rules"]!.AsArray();
        return index < rules.Count && JsonNode.DeepEquals(anchor,
            ApprovalRuleOffer.Trigger(name, policy, rules[index]!.AsObject()));
    }

    internal async Task<JsonObject> ApprovalRuleListAsync(CancellationToken token)
    {
        var rules = await authorization.ApprovalRules.ReadAsync(token);
        var global = await authorization.LoadAsync(token);
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var rows = new JsonArray();
        foreach (var rule in rules)
        {
            var row = rule.DeepClone().AsObject();
            row["status"] = (long?)rule["expiresAt"] <= now ? "expired"
                : ApprovalRuleCurrent(rule, global) ? "active" : "inactive";
            rows.Add(row);
        }
        return new() { ["rules"] = rows };
    }
}
