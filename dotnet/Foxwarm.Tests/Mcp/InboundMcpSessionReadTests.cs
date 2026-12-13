using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using SdkClient = ModelContextProtocol.Client.McpClient;

namespace Foxwarm.Tests;

public sealed class InboundMcpSessionReadTests
{
    private static JsonObject Value(JsonObject result)
    {
        Assert.False(result["isError"]?.GetValue<bool>() ?? false, result.ToJsonString());
        var value = result["structuredContent"]!.AsObject();
        Assert.Equal(value.ToJsonText(), result["content"]![0]!["text"]!.GetValue<string>());
        return value;
    }

    private static string Preview(JsonObject page) => page["preview"]!.GetValue<string>();

    private static JsonObject Navigation(JsonObject page, string direction)
    {
        var prefix = direction + ": foxwarm_session(";
        var line = Preview(page).Split('\n').Single(line => line.StartsWith(prefix));
        var args = JsonNode.Parse(line[prefix.Length..^1])!.AsObject();
        Assert.Equal("read", args["action"]!.GetValue<string>());
        return args;
    }

    private static Task<JsonObject> Call(SdkClient client, JsonObject args) =>
        InboundMcpFixture.CallAsync(client, "foxwarm_session", args);

    private static Task<JsonObject> Read(
        SdkClient client,
        SessionOwner owner,
        JsonObject? options = null
    )
    {
        var args = options is null ? new JsonObject() : (JsonObject)options.DeepClone();
        args["action"] = "read";
        args["sessionId"] = owner.Id;
        return Call(client, args);
    }

    [Fact]
    public async Task Exact_external_read_pages_use_live_boundaries_versions_and_scoped_authority_over_HTTP()
    {
        await using var f = await InboundMcpFixture.CreateAsync(allow: false);
        var other = await f.Manager.CreateNamedAsync("main", "other", null, null);
        await f.PolicyAsync(
            "version: 1\nrules:\n  - id: selected-read\n    action: allow\n    match:\n      externalId: alpha\n      tool: {source: builtin, name: view_session}\n      args: {sessionId: "
                + f.Target.Id
                + "}\n"
        );
        await ForkClearLifecycleTests.AppendAsync(
            f.Target,
            Enumerable
                .Range(1, 14)
                .Select(n => VectorFixture.Message("line-" + n, "user"))
                .ToArray()
        );
        await using var client = await f.ClientAsync();
        var page = Value(await Read(client, f.Target));
        Assert.Equal(f.Target.Id, page["sessionId"]!.GetValue<string>());
        Assert.Equal(4, page["start"]!.GetValue<int>());
        Assert.Equal(14, page["end"]!.GetValue<int>());
        Assert.Equal(10, page["count"]!.GetValue<int>());
        Assert.Equal(14, page["total"]!.GetValue<int>());
        Assert.Equal("idle", page["executionState"]!["state"]!.GetValue<string>());
        Assert.False(page["executionState"]!["busy"]!.GetValue<bool>());
        Assert.Equal(0, page["executionState"]!["queueLength"]!.GetValue<int>());
        Assert.Null(page["messages"]);
        Assert.Null(page["queue"]);
        Assert.Null(page["persistentMemorySnapshot"]);
        Assert.True(
            Preview(page).IndexOf("line-5", StringComparison.Ordinal)
                < Preview(page).IndexOf("line-14", StringComparison.Ordinal)
        );
        Assert.DoesNotContain("ctl session view", Preview(page));
        var older = Navigation(page, "Older");
        Assert.Equal(4, older["before"]!.GetValue<int>());
        Assert.Null(older["start"]);
        Assert.Equal(
            page["historyVersion"]!.GetValue<long>(),
            older["historyVersion"]!.GetValue<long>()
        );
        await ForkClearLifecycleTests.AppendAsync(
            f.Target,
            VectorFixture.Message("later append", "user")
        );
        var previous = Value(await Call(client, older));
        Assert.Equal(0, previous["start"]!.GetValue<int>());
        Assert.Equal(4, previous["count"]!.GetValue<int>());
        var newer = Navigation(previous, "Newer");
        Assert.Equal(4, newer["start"]!.GetValue<int>());
        Assert.Null(newer["before"]);
        var forward = Value(await Call(client, newer));
        Assert.Equal(4, forward["start"]!.GetValue<int>());
        Assert.Equal(14, forward["end"]!.GetValue<int>());
        var negative = Value(await Read(client, f.Target, new() { ["start"] = -1 }));
        Assert.Equal(14, negative["start"]!.GetValue<int>());
        Assert.Contains("later append", Preview(negative));
        var status = Value(await Read(client, f.Target, new() { ["count"] = 0 }));
        Assert.Equal(0, status["count"]!.GetValue<int>());
        Assert.Equal(15, status["start"]!.GetValue<int>());
        Assert.Equal(15, status["end"]!.GetValue<int>());
        Assert.DoesNotContain("later append", Preview(status));
        await f.Target.Entry.SaveLane.DeleteMessagesAsync(1);
        var staleResult = await Call(client, older);
        Assert.True(staleResult["isError"]!.GetValue<bool>());
        var stale = staleResult["structuredContent"]!.AsObject();
        Assert.Equal(stale.ToJsonText(), staleResult["content"]![0]!["text"]!.GetValue<string>());
        Assert.Equal("stale_history_boundary", stale["error"]!.GetValue<string>());
        Assert.NotEqual(
            page["historyVersion"]!.GetValue<long>(),
            stale["historyVersion"]!.GetValue<long>()
        );
        Assert.Equal(0, stale["count"]!.GetValue<int>());
        Assert.Contains("foxwarm_session(", Preview(stale));
        Assert.DoesNotContain("ctl session view", Preview(stale));
        var refresh = Preview(stale).Split("foxwarm_session(", 2)[1];
        var refreshed = Value(await Call(client, JsonNode.Parse(refresh[..^1])!.AsObject()));
        Assert.Equal(14, refreshed["total"]!.GetValue<int>());
        foreach (
            var denied in new[]
            {
                new JsonObject { ["action"] = "list" },
                new JsonObject { ["action"] = "read", ["sessionId"] = other.Id },
                new JsonObject { ["action"] = "read", ["sessionId"] = "<main>" },
                new JsonObject
                {
                    ["action"] = "send",
                    ["sessionId"] = f.Target.Id,
                    ["message"] = "denied",
                },
            }
        )
            Assert.True((await Call(client, denied))["isError"]!.GetValue<bool>());
        await f.PolicyAsync("version: 1\nrules: []\n");
        Assert.True((await Read(client, f.Target))["isError"]!.GetValue<bool>());
    }
}
