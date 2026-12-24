using System.Net.WebSockets;
using System.Text.Json.Nodes;
using Foxwarm.Limits;

namespace Foxwarm.Tests;

// The tenant's limit on calls in flight to resident Nodes is taken at dispatch.
public sealed partial class NodeFileTransferTests
{
    [Fact]
    public async Task ALegacyBatchEditReadsItsSourceBeforeTakingItsCallSlot()
    {
        await using var f = new Fixture();
        await f.Start();
        var socket = await ConnectEditPeer(f, false);
        var slots = new AdmissionSlots(1);
        f.Manager.Nodes.AdmitCall = slots.EnterAsync;
        var args = new JsonObject
        {
            ["filePath"] = "file",
            ["oldText"] = "a",
            ["newText"] = "b",
            ["replaceAll"] = true,
        };
        var running = RemoteEdit(f, args);
        var read = await Fixture.Read(socket).WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal("read", read["tool"]!.GetValue<string>());
        await RespondEdit(
            socket,
            read,
            new JsonObject
            {
                ["content"] = "a a",
                ["sizeBytes"] = 3,
                ["selectedBytes"] = 3,
                ["truncated"] = false,
            }
        );
        var edit = await Fixture.Read(socket).WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal("edit", edit["tool"]!.GetValue<string>());
        Assert.Equal(1, slots.InUse);
        // A second call waits for the slot until the edit's reply.
        var second = f.Manager.NodeProviders.ExecuteAsync(
            "edit-peer",
            "read",
            new JsonObject { ["filePath"] = "other" },
            f.Owner.Id,
            f.Owner.Agent,
            "edit-peer",
            "/peer/project",
            false,
            default,
            f.Owner
        );
        await Task.Delay(100);
        Assert.False(second.IsCompleted);
        await RespondEdit(socket, edit);
        Assert.NotNull(await running.WaitAsync(TimeSpan.FromSeconds(5)));
        var secondRead = await Fixture.Read(socket).WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal("read", secondRead["tool"]!.GetValue<string>());
        await RespondEdit(socket, secondRead, new JsonObject { ["content"] = "x", ["sizeBytes"] = 1, ["selectedBytes"] = 1, ["truncated"] = false });
        await second.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(0, slots.InUse);
    }

    [Theory]
    [InlineData(false, "$$&")]
    [InlineData(true, "$&")]
    public async Task Span_on_an_older_Node_reads_then_sends_one_literal_whole_file_edit(
        bool unified, string replacement)
    {
        await using var f = new Fixture();
        await f.Start();
        var socket = await ConnectEditPeer(f, unified);
        var args = JsonNode.Parse("""
            {"filePath":"file","edits":[{"oldText":"after","newText":"kept"},
             {"oldText":"start","oldTextEnd":"end","newText":"$&"}]}
            """)!.AsObject();
        var context = new McpExternalContext(McpExternalPrincipal.Authenticate(
            new AccessConfiguration(InboundMcpFixture.App()), InboundMcpFixture.Alpha)!);
        var rejected = await Assert.ThrowsAsync<McpInboundSafeException>(() =>
            f.Manager.Nodes.ExecuteExternalAsync(context, "edit-peer", "edit", args, null, null,
                () => { }, default).WaitAsync(TimeSpan.FromSeconds(5)));
        Assert.Contains("oldTextEnd", rejected.Message);

        var running = RemoteEdit(f, args);
        var read = await Fixture.Read(socket);
        Assert.Equal("read", read["tool"]!.GetValue<string>());
        const string source = "before\nstart\nbody\nend\nafter";
        await RespondEdit(socket, read, new JsonObject
        {
            ["content"] = source,
            ["sizeBytes"] = source.Length,
            ["selectedBytes"] = source.Length,
            ["truncated"] = false,
        });
        var edit = await Fixture.Read(socket);
        Assert.Equal("edit", edit["tool"]!.GetValue<string>());
        Assert.True(JsonNode.DeepEquals(edit["args"], new JsonObject
        {
            ["filePath"] = "file",
            ["oldText"] = source,
            ["newText"] = $"before\n{replacement}\nkept",
        }));
        await RespondEdit(socket, edit);
        var result = await running.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Contains("2–4 (3 lines)", result!["output"]!.GetValue<string>());
        Assert.Equal(1, result["replacedLines"]![0]!["editIndex"]!.GetValue<int>());
    }

    private static async Task<ClientWebSocket> ConnectEditPeer(
        Fixture f,
        bool unified,
        bool programmatic = true
    )
    {
        var credential = f.Manager.Nodes.Registry.Create("edit-peer");
        var socket = new ClientWebSocket();
        f.Sockets.Add(socket);
        await socket.ConnectAsync(
            new Uri(
                f.App.Urls.Single().Replace("http", "ws")
                    + "/node_ws?id=edit-peer&auth="
                    + credential["authToken"]!.GetValue<string>()
            ),
            default
        );
        await Fixture.Send(
            socket,
            new JsonObject
            {
                ["type"] = "node_register",
                ["nodeType"] = "cli-node",
                ["nodeProtocol"] = new JsonObject { ["min"] = 1, ["max"] = 3 },
                ["capabilities"] = new JsonObject
                {
                    ["tools"] = new JsonArray(
                        new JsonObject { ["name"] = "read" },
                        new JsonObject { ["name"] = "write" },
                        new JsonObject { ["name"] = "edit" },
                        new JsonObject { ["name"] = "apply_patch" }
                    ),
                    ["features"] = new JsonObject
                    {
                        ["unifiedEdit"] = unified,
                        ["programmaticToolData"] = programmatic,
                        ["externalToolOwner"] = 1,
                    },
                },
            }
        );
        Assert.Equal("registered", (await Fixture.Read(socket))["type"]!.GetValue<string>());
        await f.Manager.SelectNodeAsync(f.Owner, "edit-peer");
        await f.Owner.UpdateCwdAsync("/peer/project");
        return socket;
    }

    private static Task<JsonNode?> RemoteEdit(Fixture f, JsonObject args) =>
        f.Manager.NodeProviders.ExecuteAsync(
            "edit-peer",
            "edit",
            args,
            f.Owner.Id,
            f.Owner.Agent,
            "edit-peer",
            "/peer/project",
            false,
            default,
            f.Owner
        );

    private static Task RespondEdit(
        ClientWebSocket socket,
        JsonObject request,
        JsonNode? result = null
    ) =>
        Fixture.Send(
            socket,
            new JsonObject
            {
                ["type"] = "tool_call_response",
                ["callId"] = request["callId"]!.DeepClone(),
                ["result"] = result ?? new JsonObject { ["output"] = "File edited successfully" },
            }
        );
}
