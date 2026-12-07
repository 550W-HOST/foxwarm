using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using ModelContextProtocol.Protocol;

namespace Foxwarm.Tests;

public sealed class InboundMcpTests
{
    private static string Text(JsonObject value) =>
        value["content"]![0]!["text"]!.GetValue<string>();

    private static JsonObject Value(JsonObject value) => value["structuredContent"]!.AsObject();

    [Fact]
    public async Task Official_Csharp_client_uses_five_wrappers_real_external_owners_and_raw_outbound_results()
    {
        await using var f = await InboundMcpFixture.CreateAsync();
        await using var peer = await OutboundSdkPeer.StartAsync(Path.Combine(f.Temp.Path, "peer"));
        await f.Manager.OutboundMcp.ConfigureAsync(
            new JsonObject
            {
                ["name"] = "peer",
                ["url"] = peer.Url + "/mcp",
                ["transport"] = "streamable-http",
            },
            default
        );
        await using var alpha = await f.ClientAsync();
        await using var beta = await f.ClientAsync(InboundMcpFixture.Beta);
        var tools = await alpha.ListToolsAsync(new ListToolsRequestParams());
        Assert.Equal(InboundMcpFixture.ToolNames, InboundMcpFixture.Names(tools));
        Assert.Equal(
            "2025-11-25",
            alpha.ServerInfo is not null ? alpha.NegotiatedProtocolVersion : null
        );
        var discovery = Value(
            await InboundMcpFixture.CallAsync(
                alpha,
                "foxwarm_discover",
                new JsonObject { ["sources"] = new JsonArray("mcp"), ["limit"] = 20 }
            )
        );
        Assert.Contains(
            discovery["tools"]!.AsArray(),
            item => item!["toolId"]!.GetValue<string>() == "mcp:peer/probe"
        );
        var first = JsonNode.Parse(
            Text(await InboundMcpFixture.ConcreteAsync(alpha, "mcp:peer/probe"))
        )!["id"]!.GetValue<string>();
        var again = JsonNode.Parse(
            Text(await InboundMcpFixture.ConcreteAsync(alpha, "mcp:peer/probe"))
        )!["id"]!.GetValue<string>();
        var second = JsonNode.Parse(
            Text(await InboundMcpFixture.ConcreteAsync(beta, "mcp:peer/probe"))
        )!["id"]!.GetValue<string>();
        Assert.Equal(first, again);
        Assert.NotEqual(first, second);
        Assert.Equal(
            2,
            (await peer.EventsAsync()).Count(row => row["kind"]!.GetValue<string>() == "initialize")
        );
        foreach (
            var kind in new[]
            {
                "duplicate",
                "image",
                "meta",
                "error",
                "audio",
                "resource",
                "opaque",
            }
        )
        {
            var result = await InboundMcpFixture.ConcreteAsync(
                alpha,
                "mcp:peer/result",
                new JsonObject { ["kind"] = kind }
            );
            Assert.NotNull(result["content"]);
            if (kind == "duplicate")
            {
                Assert.NotNull(result["structuredContent"]);
                Assert.Single(result["content"]!.AsArray());
            }
            if (kind == "image")
            {
                Assert.Equal("image", result["content"]![1]!["type"]!.GetValue<string>());
                Assert.NotNull(result["content"]![1]!["annotations"]);
            }
            if (kind == "error")
                Assert.True(result["isError"]!.GetValue<bool>());
            if (kind == "meta")
                Assert.True(result["_meta"]!["retained"]!.GetValue<bool>());
            if (kind == "opaque")
                Assert.True(result["customTag"]!["retained"]!.GetValue<bool>());
        }
        var denied = await InboundMcpFixture.ConcreteAsync(
            alpha,
            "builtin:exec",
            new JsonObject { ["command"] = "no" }
        );
        Assert.True(denied["isError"]!.GetValue<bool>());
        using (var deletion = f.Request("DELETE", alpha.SessionId))
            Assert.Equal(HttpStatusCode.OK, (await f.Http.SendAsync(deletion)).StatusCode);
        Assert.Single(await peer.EventsAsync(), row => row["kind"]!.GetValue<string>() == "delete");
        Assert.Contains("id", Text(await InboundMcpFixture.ConcreteAsync(beta, "mcp:peer/probe")));
    }

    [Fact]
    public async Task Malformed_known_protocol_fields_return_valid_uncertain_errors_after_one_effect_without_retiring_context()
    {
        await using var f = await InboundMcpFixture.CreateAsync();
        await using var peer = await OutboundSdkPeer.StartAsync(Path.Combine(f.Temp.Path, "peer"));
        await f.Manager.OutboundMcp.ConfigureAsync(
            new JsonObject
            {
                ["name"] = "peer",
                ["url"] = peer.Url + "/mcp",
                ["transport"] = "streamable-http",
            },
            default
        );
        await using var client = await f.ClientAsync();
        string[] invalid =
        [
            "{\"content\":\"invalid-content\",\"isError\":\"not-a-boolean\"}",
            "{\"content\":[] ,\"isError\":\"not-a-boolean\"}",
            "{\"content\":null}",
            "{\"content\":[null]}",
            "{\"isError\":null}",
            "{\"structuredContent\":42}",
            "{\"structuredContent\":null}",
            "{\"_meta\":null}",
            "{\"_meta\":{\"progressToken\":1.5}}",
            "{\"content\":[{\"type\":\"text\"}]}",
            "{\"content\":[{\"type\":\"text\",\"text\":null}]}",
            "{\"content\":[{\"type\":\"image\",\"data\":\"AA==\"}]}",
            "{\"content\":[{\"type\":\"audio\",\"data\":42,\"mimeType\":\"audio/wav\"}]}",
            "{\"content\":[{\"type\":\"image\",\"data\":\"AA=\",\"mimeType\":\"image/png\"}]}",
            "{\"content\":[{\"type\":\"text\",\"text\":\"ok\",\"annotations\":{\"priority\":2}}]}",
            "{\"content\":[{\"type\":\"text\",\"text\":\"ok\",\"annotations\":{\"audience\":[1]}}]}",
            "{\"content\":[{\"type\":\"text\",\"text\":\"ok\",\"annotations\":{\"lastModified\":\"2026-02-29T12:00Z\"}}]}",
            "{\"content\":[{\"type\":\"resource\",\"resource\":{\"text\":\"missing uri\"}}]}",
            "{\"content\":[{\"type\":\"resource_link\",\"uri\":\"x\",\"name\":\"x\",\"icons\":[null]}]}",
            "{\"content\":[{\"type\":\"resource_link\",\"uri\":\"x\",\"name\":\"x\",\"icons\":[{\"src\":\"x\",\"theme\":\"other\"}]}]}",
            "{\"content\":[{\"type\":\"tool_use\",\"id\":\"x\",\"name\":\"x\",\"input\":{}}]}",
        ];
        for (var i = 0; i < invalid.Length; i++)
        {
            var tag = "invalid-" + i;
            // Fail this regression before the downstream production call budget elapses.
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            var result = await client.CallToolAsync(
                new CallToolRequestParams
                {
                    Name = "foxwarm_call",
                    Arguments = new Dictionary<string, JsonElement>
                    {
                        ["toolId"] = JsonSerializer.SerializeToElement("mcp:peer/result"),
                        ["args"] = JsonSerializer.SerializeToElement(
                            new JsonObject
                            {
                                ["rawResult"] = JsonNode.Parse(invalid[i]),
                                ["tag"] = tag,
                            }
                        ),
                    },
                },
                cancellationToken: deadline.Token
            );
            Assert.False(deadline.IsCancellationRequested, invalid[i]);
            Assert.True(result.IsError, invalid[i]);
            var text = Assert.IsType<TextContentBlock>(Assert.Single(result.Content)).Text;
            Assert.Contains("outcome may be unknown", text);
            Assert.Contains("do not retry automatically", text);
            Assert.Single(
                await peer.EventsAsync(),
                row =>
                    row["kind"]!.GetValue<string>() == "effect"
                    && row["tag"]?.GetValue<string>() == tag
            );
        }
        using var healthyDeadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        Assert.Equal(
            6,
            (await client.ListToolsAsync(new ListToolsRequestParams(), healthyDeadline.Token))
                .Tools
                .Count
        );
        Assert.Contains(
            "id",
            Text(
                await InboundMcpFixture
                    .ConcreteAsync(client, "mcp:peer/probe")
                    .WaitAsync(healthyDeadline.Token)
            )
        );
        var events = await peer.EventsAsync();
        Assert.Single(events, row => row["kind"]!.GetValue<string>() == "initialize");
        Assert.DoesNotContain(
            events,
            row => row["kind"]!.GetValue<string>() is "cancelled" or "delete" or "closed"
        );
    }

    [Fact]
    public async Task External_default_deny_is_concrete_and_durable_User_ingress_has_no_internal_source_or_reply()
    {
        await using var f = await InboundMcpFixture.CreateAsync(allow: false);
        await using var client = await f.ClientAsync();
        var denied = await InboundMcpFixture.CallAsync(
            client,
            "foxwarm_session",
            new JsonObject { ["action"] = "list" }
        );
        Assert.True(denied["isError"]!.GetValue<bool>());
        await f.PolicyAsync(
            "version: 1\nrules:\n  - id: session\n    action: allow\n    match:\n      externalId: alpha\n      tool: {source: builtin, name: [session, view_session, send_to_session]}\n"
        );
        var listed = Value(
            await InboundMcpFixture.CallAsync(
                client,
                "foxwarm_session",
                new JsonObject { ["action"] = "list", ["count"] = 1 }
            )
        );
        Assert.Equal(1, listed["count"]!.GetValue<int>());
        var sent = await InboundMcpFixture.CallAsync(
            client,
            "foxwarm_session",
            new JsonObject
            {
                ["action"] = "send",
                ["sessionId"] = f.Target.Id,
                ["message"] = "untouched <xml> \"text\"",
                ["allowReply"] = false,
            }
        );
        Assert.True(Value(sent)["accepted"]!.GetValue<bool>());
        var item = Assert.Single(f.Target.Entry.Snapshot().Queue);
        Assert.Equal(QueueItemType.User, item.Type);
        Assert.Null(item.Source);
        Assert.Null(item.SourceSessionId);
        Assert.Equal("untouched <xml> \"text\"", item.Parts![1]["text"]!.GetValue<string>());
        Assert.Contains("external-input", item.Parts[0]["system"]!.GetValue<string>());
        Assert.DoesNotContain("channelTargetId", item.Parts[0]["system"]!.GetValue<string>());
        var persisted = File.ReadAllText(
            Path.Combine(f.Data, "state", "sessions", f.Target.Id + ".json")
        );
        Assert.Contains("untouched", persisted);
        foreach (
            var args in new[]
            {
                new JsonObject
                {
                    ["action"] = "send",
                    ["sessionId"] = f.Target.Id,
                    ["message"] = "reply",
                    ["allowReply"] = true,
                },
                new JsonObject
                {
                    ["action"] = "send",
                    ["sessionId"] = f.Target.Id,
                    ["message"] = "conflict",
                    ["allowReply"] = false,
                    ["reply"] = true,
                },
                new JsonObject
                {
                    ["action"] = "send",
                    ["sessionId"] = "<main>",
                    ["message"] = "alias",
                },
            }
        )
            Assert.True(
                (await InboundMcpFixture.CallAsync(client, "foxwarm_session", args))[
                    "isError"
                ]!.GetValue<bool>()
            );
        Assert.Single(f.Target.Entry.Snapshot().Queue);
        var read = Value(
            await InboundMcpFixture.CallAsync(
                client,
                "foxwarm_session",
                new JsonObject { ["action"] = "read", ["sessionId"] = f.Target.Id }
            )
        );
        Assert.Equal(0, read["count"]!.GetValue<int>());
        Assert.NotNull(read["preview"]);
        Assert.Null(read["messages"]);
        Assert.Null(read["queue"]);
        Assert.Null(read["persistentMemorySnapshot"]);
    }

    [Fact]
    public async Task Every_HTTP_method_reauthenticates_origin_and_owner_and_selective_rotation_keeps_sibling_context()
    {
        await using var f = await InboundMcpFixture.CreateAsync();
        await using var alpha = await f.ClientAsync();
        await using var beta = await f.ClientAsync(InboundMcpFixture.Beta);
        foreach (var method in new[] { "POST", "GET", "DELETE" })
        {
            using var invalid = f.Request(
                method,
                alpha.SessionId,
                InboundMcpFixture.Admin,
                method == "POST" ? "{}" : null
            );
            Assert.Equal(HttpStatusCode.Unauthorized, (await f.Http.SendAsync(invalid)).StatusCode);
            using var crossed = f.Request(
                method,
                alpha.SessionId,
                InboundMcpFixture.Beta,
                method == "POST" ? "{}" : null
            );
            Assert.Equal(HttpStatusCode.NotFound, (await f.Http.SendAsync(crossed)).StatusCode);
            using var foreign = f.Request(
                method,
                alpha.SessionId,
                body: method == "POST" ? "{}" : null
            );
            foreign.Headers.Add("Origin", "https://foreign.invalid");
            Assert.Equal(HttpStatusCode.Forbidden, (await f.Http.SendAsync(foreign)).StatusCode);
        }
        using (var replay = f.Request("GET", alpha.SessionId))
        {
            replay.Headers.Add("Last-Event-ID", "unsupported-replay");
            Assert.Equal(HttpStatusCode.BadRequest, (await f.Http.SendAsync(replay)).StatusCode);
        }
        await f.Configuration.Access.ApplyAsync(
            AccessConfiguration.Normalize(InboundMcpFixture.App(webui: true)["access"])
        );
        Assert.False(
            (
                await InboundMcpFixture.CallAsync(
                    alpha,
                    "foxwarm_session",
                    new JsonObject { ["action"] = "list" }
                )
            )["isError"]
                ?.GetValue<bool>()
                ?? false
        );
        await f.Configuration.Access.ApplyAsync(
            AccessConfiguration.Normalize(
                InboundMcpFixture.App("synthetic-rotated-alpha")["access"]
            )
        );
        using var stale = f.Request("DELETE", alpha.SessionId);
        Assert.Equal(HttpStatusCode.Unauthorized, (await f.Http.SendAsync(stale)).StatusCode);
        Assert.NotNull(await beta.ListToolsAsync(new ListToolsRequestParams()));
    }
}
