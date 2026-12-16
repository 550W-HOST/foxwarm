using System.Text.Json;
using System.Text.Json.Nodes;

namespace Foxwarm.Transfer;

internal static class TransferReports
{
    internal static JsonObject Detail(PortableNotice row)
    {
        var detail = new JsonObject { ["kind"] = row.Kind, ["name"] = row.Name };
        if (row.TargetSessionId != null)
            detail["targetSessionId"] = row.TargetSessionId;
        return detail;
    }

    internal static JsonObject Preview(TransferPlan plan)
    {
        var summary = Summary(plan);
        summary["details"] = new JsonArray(plan.Report.Preview.Select(Detail).ToArray());
        summary["importAs"] = null;
        summary["requiresName"] = plan.Identity.Source == "main";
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
