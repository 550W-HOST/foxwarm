using System.Text.Json.Nodes;

namespace Foxwarm.Tools;

// Master probes its local bundle. Provider Nodes use the same headless profile even when
// this Main server has no Node.js runtime.
internal static class MainBrowserDefinitions
{
    internal static readonly JsonArray ProviderTools = LoadProviderTools();

    private static JsonArray LoadProviderTools()
    {
        using var stream = typeof(MainBrowserDefinitions).Assembly.GetManifestResourceStream(
            "Foxwarm.Tools.browser-tools.json"
        )!;
        return JsonNode.Parse(stream)!.AsArray();
    }

    internal static JsonArray All(BrowserHost? host = null) =>
        new(
            (host ?? new BrowserHost(BrowserHost.DefaultBundlePath()))
                .Describe()
                .Tools.OfType<JsonObject>()
                .Select(tool =>
                    (JsonNode)
                        new JsonObject
                        {
                            ["type"] = "function",
                            ["strict"] = false,
                            ["name"] = tool["name"]!.DeepClone(),
                            ["description"] = tool["description"]!.DeepClone(),
                            ["parameters"] = tool["parameters"]!.DeepClone(),
                        }
                )
                .ToArray()
        );
}
