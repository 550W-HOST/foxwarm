using System.Net.Sockets;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.CliNode;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.Logging;

namespace Foxwarm.Tests;

// The repair file of a rejected compact plan lives on the Session's Node.
public sealed partial class RequestPrefixTests
{
    private const string DirectFields = "Submit corrected direct plan fields with submit_compact_plan.";

    private sealed class NodeSession : IAsyncDisposable
    {
        internal readonly TempDirectory Temp = new();
        internal SessionManager Manager = null!;
        internal SessionOwner Owner = null!;
        private WebApplication? app;
        private NodeCoreClient? client;

        internal string Files => Path.Combine(Temp.Path, "node");

        internal static async Task<NodeSession> CreateAsync(Uri provider, bool connected)
        {
            var f = new NodeSession();
            f.Manager = await CreateManager(f.Temp.Path, provider, providerNode: !connected);
            f.Owner = await f.Manager.CreateNamedAsync("main", "repair", null, null);
            f.Owner.Registry.TriggerOverride = _ => Task.CompletedTask;
            await AddExchange(f.Owner, "previous", 2);
            await AddExchange(f.Owner, "recent", 1);
            if (connected)
                await f.ConnectAsync();
            else
            {
                await f.Provider("create");
                await f.Manager.SelectNodeAsync(f.Owner, "fixture/box");
            }
            return f;
        }

        // A real CLI Node client.
        private async Task ConnectAsync()
        {
            var credential = Manager.Nodes.Registry.Create("remote");
            Directory.CreateDirectory(Files);
            var builder = WebApplication.CreateBuilder();
            builder.Logging.ClearProviders();
            builder.WebHost.UseUrls("http://127.0.0.1:0");
            app = builder.Build();
            app.UseWebSockets();
            app.Map("/node_ws", Manager.Nodes.HandleAsync);
            Manager.Nodes.RegisterFileStreamRoutes(app);
            await app.StartAsync();
            client = new NodeCoreClient(
                app.Urls.Single(), Files, nodeId: "remote", authToken: credential["authToken"]!.GetValue<string>()
            ).Start();
            await client.State(NodeConnectionState.Registered);
            await Manager.SelectNodeAsync(Owner, "remote");
        }

        internal Task Provider(string action) =>
            Manager.NodeProviders.LifecycleAsync(action, "fixture", "fixture/box", new(), Owner.Id, Owner.Agent, default);

        internal async Task LoseNodeAsync()
        {
            if (client is null)
            {
                await Provider("destroy");
                return;
            }
            await client.DisposeAsync();
            client = null;
            for (var wait = 0; wait < 200 && Manager.Nodes.Connected("remote"); wait++)
                await Task.Delay(25);
            Assert.False(Manager.Nodes.Connected("remote"));
        }

        internal async Task CompactAsync()
        {
            Assert.True((await Owner.Compactor.StartManualAsync(keepPercent: .2)).Started);
            await Owner.Compactor.DrainAsync().WaitAsync(TimeSpan.FromSeconds(30));
        }

        internal void AssertCompacted() =>
            Assert.True(Owner.History().Any(row => row["__meta"]?["contextBlock"] is not null), Owner.History().Last().ToJsonString());

        public async ValueTask DisposeAsync()
        {
            if (client is not null)
                await client.DisposeAsync();
            if (app is not null)
            {
                await app.StopAsync();
                await app.DisposeAsync();
            }
            await Manager.DisposeAsync();
            Temp.Dispose();
        }
    }

    private static Task Call(NetworkStream stream, string name, JsonObject args)
    {
        var response = ResponseBody(args);
        response["output"]![0]!["name"] = name;
        return Send(stream, Event(response));
    }

    // A plan the validator refuses, and the edit that corrects its saved arguments.
    private static JsonObject WrongLevel(string body)
    {
        var plan = SummarizeCandidates(body);
        plan["replaceAsBlocks"]![0]!["level"] = 7;
        return plan;
    }

    private static string RepairPath(string body) => Regex.Matches(body, @"\.temp/compact-plan-[0-9a-f]{32}\.json")[^1].Value;

    private static JsonObject Correct(string body, string oldText = "\"level\":7") =>
        new() { ["filePath"] = RepairPath(body), ["oldText"] = oldText, ["newText"] = "\"level\":1" };

    // What the last request says after the model's last call.
    private static string LastInput(CapturedHttpRequest request) =>
        string.Concat(JsonNode.Parse(request.Body)!["input"]!.AsArray().TakeLast(2).Select(row => row!.ToString()));

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task A_missed_edit_of_the_repair_file_on_a_Node_is_told_to_the_model(bool connected)
    {
        await using var peer = new ScriptedResponsesSequenceServer(4, (i, stream, request) => i switch
        {
            0 => Call(stream, "submit_compact_plan", WrongLevel(request.Body)),
            1 => Call(stream, "edit", Correct(request.Body, "\"level\": 7")),
            2 => Call(stream, "edit", Correct(request.Body)),
            _ => Call(stream, "submit_compact_plan", new() { ["argsFilePath"] = RepairPath(request.Body) }),
        });
        await using var f = await NodeSession.CreateAsync(peer.BaseUri, connected);
        await f.CompactAsync();
        f.AssertCompacted();
        Assert.Equal(4, peer.RequestCount);
        var missed = LastInput(await peer.RequestAt(2));
        Assert.Contains("Compact repair failed: ", missed);
        Assert.Contains("Could not find oldText in file", missed);
        Assert.Contains("compact-plan-", missed);
        Assert.Contains("Compact arguments file updated.", LastInput(await peer.RequestAt(3)));
    }

    // The Node disconnects, or its environment is destroyed, before the file is saved, edited or read.
    [Theory]
    [InlineData(true, "save")]
    [InlineData(true, "edit")]
    [InlineData(true, "submit")]
    [InlineData(false, "save")]
    [InlineData(false, "edit")]
    [InlineData(false, "submit")]
    public async Task Compaction_goes_on_with_direct_fields_when_the_Node_is_gone(bool connected, string at)
    {
        NodeSession? f = null;
        var last = at == "save" ? 1 : 2;
        await using var peer = new ScriptedResponsesSequenceServer(last + 1, async (i, stream, request) =>
        {
            if (i == last - 1)
                await f!.LoseNodeAsync();
            if (i == last)
                await Call(stream, "submit_compact_plan", SummarizeCandidates(request.Body));
            else if (i == 0)
                await Call(stream, "submit_compact_plan", WrongLevel(request.Body));
            else if (at == "edit")
                await Call(stream, "edit", Correct(request.Body));
            else
                await Call(stream, "submit_compact_plan", new() { ["argsFilePath"] = RepairPath(request.Body) });
        });
        await using var session = f = await NodeSession.CreateAsync(peer.BaseUri, connected);
        await f.CompactAsync();
        f.AssertCompacted();
        Assert.Equal(last + 1, peer.RequestCount);
        var told = LastInput(await peer.RequestAt(last));
        Assert.Contains(connected ? "Node is offline: remote" : "Node authorization metadata is not admitted: fixture/box", told);
        Assert.Contains(at == "save" ? "submit corrected direct plan fields" : DirectFields, told);
        Assert.DoesNotContain("Repair the JSON arguments in", told);
    }
}
