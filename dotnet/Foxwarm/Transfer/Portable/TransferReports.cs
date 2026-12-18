using System.Text.Json;
using System.Text.Json.Nodes;

namespace Foxwarm.Transfer;

internal static class TransferReports
{
    // Retain the administrator's follow-up even when unrelated omissions filled the
    // preview. Large detail lists and the review of imported content expire with staging.
    internal static JsonObject Receipt(JsonObject preview, string[] omittedSecrets)
    {
        var receipt = new JsonObject();
        foreach (
            var field in new[]
            {
                "inventory",
                "totals",
                "sourceAgent",
                "importAs",
                "renamed",
                "requiresName",
                "conflictCount",
                "conflicts",
                "excludedStores",
            }
        )
            receipt[field] = preview[field]?.DeepClone();
        receipt["details"] = new JsonArray(
            omittedSecrets.Select(name => (JsonNode?)Detail(new("secret", name))).ToArray()
        );
        receipt["detailCount"] = omittedSecrets.Length;
        return receipt;
    }

    internal static JsonObject Detail(PortableNotice row)
    {
        var detail = new JsonObject { ["kind"] = row.Kind, ["name"] = row.Name };
        if (row.TargetSessionId != null)
            detail["targetSessionId"] = row.TargetSessionId;
        return detail;
    }

    internal static JsonObject Preview(TransferPlan plan, bool exporting = false)
    {
        var summary = Summary(plan);
        var details = new JsonArray(plan.Report.Preview.Select(Detail).ToArray());
        if (plan.Identity.Renamed)
            foreach (var (name, target) in plan.Identity.Map.Take(100 - details.Count))
                details.Add(Detail(new("remap", name, target)));
        summary["details"] = details;
        if (exporting)
        {
            summary["importAs"] = null;
            summary["requiresName"] = plan.Identity.Source == "main";
        }
        return summary;
    }

    internal static JsonObject Summary(TransferPlan plan)
    {
        var inventory = new JsonArray();
        foreach (var item in plan.Inventory.Counts)
            inventory.Add(
                new JsonObject
                {
                    ["kind"] = JsonNamingPolicy.CamelCase.ConvertName(item.Tag.ToString()),
                    ["count"] = item.Count,
                    ["jsonBytes"] = item.JsonBytes,
                    ["payloadBytes"] = item.PayloadBytes,
                }
            );
        var totals = new JsonObject();
        foreach (var (key, count) in plan.Report.Totals)
            totals[key] = count;
        if (plan.Identity.Renamed)
            totals["remap"] = plan.Identity.Map.Count;
        return new JsonObject
        {
            ["inventory"] = inventory,
            ["excludedStores"] = new JsonArray(
                TransferReport.ExcludedStores.Select(name => (JsonNode?)name).ToArray()
            ),
            ["totals"] = totals,
            ["detailCount"] =
                plan.Report.Totals.Values.Sum()
                + (plan.Identity.Renamed ? plan.Identity.Map.Count : 0),
            ["conflicts"] = new JsonArray(),
            ["conflictCount"] = 0,
            ["sourceAgent"] = plan.Identity.Source,
            ["importAs"] = plan.Identity.Destination,
            ["requiresName"] = false,
            ["renamed"] = plan.Identity.Renamed,
        };
    }
}
