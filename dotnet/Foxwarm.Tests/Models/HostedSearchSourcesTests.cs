using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;

namespace Foxwarm.Tests;

public sealed class HostedSearchSourcesTests
{
    internal static JsonObject Search(
        string id = "search",
        string url = "https://example.com/source"
    ) =>
        new()
        {
            ["type"] = "web_search_call",
            ["id"] = id,
            ["status"] = "completed",
            ["action"] = new JsonObject
            {
                ["type"] = "search",
                ["query"] = "synthetic query",
                ["sources"] = new JsonArray(new JsonObject { ["type"] = "url", ["url"] = url }),
            },
        };

    private static JsonObject Message(JsonObject item, string? request = "request")
    {
        var message = ResponsesCanonicalConverter.ConvertAssistant(
            new JsonObject { ["output"] = new JsonArray(item.DeepClone()) },
            "a/m",
            1000,
            1
        )!;
        if (request is not null)
            message["__meta"]!["llmRequestId"] = request;
        return message;
    }

    internal static string[] Evidence(IReadOnlyList<JsonObject> messages) =>
        messages
            .SelectMany(message => message["parts"]!.AsArray())
            .Select(part => part?["text"]?.GetValue<string>())
            .Where(text =>
                text?.StartsWith(
                    "Historical hosted web-search source data",
                    StringComparison.Ordinal
                ) == true
            )
            .Cast<string>()
            .ToArray();

    internal static JsonObject Payload(string evidence) =>
        JsonNode.Parse(evidence[(evidence.IndexOf('\n') + 1)..])!.AsObject();

    [Theory]
    [InlineData("https://user:password@example.com/")]
    [InlineData("javascript:alert(1)")]
    [InlineData("https://example.com/ space")]
    [InlineData("https://example.com/\u007f")]
    [InlineData("https://example.com/\\path")]
    [InlineData("/relative")]
    public void Unsafe_source_urls_are_not_projected(string url)
    {
        Assert.Empty(Evidence(HostedSearchSources.Project([Message(Search(url: url))])));
    }
}
