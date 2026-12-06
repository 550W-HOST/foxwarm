using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.Http;

namespace Foxwarm.Tests;

public sealed partial class TextRedactionTests
{
    internal static JsonObject Settings(Uri endpoint) =>
        new() { ["enabled"] = true, ["endpoint"] = endpoint.ToString() };

    // Fixed test keys; production keys are derived from the instance key file.
    internal static readonly byte[] Key = Enumerable.Range(1, 32).Select(i => (byte)i).ToArray();
    internal static readonly byte[] OtherKey = Enumerable
        .Range(101, 32)
        .Select(i => (byte)i)
        .ToArray();

    [Fact]
    public async Task Malformed_offsets_fail_closed_and_unknown_categories_are_redacted()
    {
        await using var detector = await TextDetectionPeer.StartAsync("😀");
        using var http = ProviderHttpRequest.CreateClient(Foxwarm.Net.EgressPolicy.Unguarded);
        var options = new TextRedactionOptions(detector.Endpoint, null, .5, 30000);
        detector.Transform = value =>
        {
            value["entities"]![0]!["start"] = 1;
            return value;
        };
        var failure = await Assert.ThrowsAsync<TextRedactionException>(() =>
            new TextRedactor(Key).Begin(http, options, default).RedactAsync("😀")
        );
        Assert.False(failure.Retryable);
        detector.Transform = value =>
        {
            value["entities"]![0]!["label"] = "future_category";
            return value;
        };
        var scope = new TextRedactor(Key).Begin(http, options, default);
        var result = await scope.RedactAsync("😀");
        Assert.DoesNotContain("😀", result);
        Assert.Equal("😀", scope.Restore(result));
    }

    internal static HostModels Catalog(Uri detector, Uri provider)
    {
        var root = new JsonObject
        {
            ["providers"] = new JsonObject
            {
                ["p"] = new JsonObject
                {
                    ["providerType"] = "openai-responses",
                    ["baseUrl"] = provider.ToString(),
                    ["textRedaction"] = Settings(detector),
                    ["models"] = new JsonArray("m", "other"),
                },
                ["route"] = new JsonObject
                {
                    ["providerType"] = "failover",
                    ["targets"] = new JsonArray("p/m", "p/other"),
                    ["failureThreshold"] = 1,
                },
            },
        };
        return HostModels.Parse(root, new());
    }
}
