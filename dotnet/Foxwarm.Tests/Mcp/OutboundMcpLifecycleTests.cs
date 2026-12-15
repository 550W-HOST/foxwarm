using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed class OutboundMcpLifecycleTests
{
    private static JsonObject Args(string tag) => new() { ["tag"] = tag };

    private static string Id(JsonNode? value) => value!["id"]!.GetValue<string>();

    private static JsonObject Search() =>
        new() { ["sources"] = new JsonArray("mcp"), ["server"] = "peer" };

    [Fact]
    public async Task Session_discovery_and_Setup_probe_follow_the_peers_next_cursor()
    {
        using var temp = new TempDirectory();
        await using var peer = await OutboundSdkPeer.StartAsync(temp.Path);
        await using var f = await OutboundMcpFixture.CreateAsync();
        await f.ConfigureAsync(peer.Url + "/mcp?pagedList");

        var discovered = await f.Tools(f.First).ExecuteAsync(
            new JsonObject { ["name"] = "ctl", ["args"] = CtlTestArgs.Search(Search()) },
            default
        );
        var output = discovered!["output"]!.GetValue<string>();
        Assert.Contains("first_page", output);
        Assert.Contains("second_page", output);

        var probe = await f.Mcp.ProbeAsync("peer", default);
        Assert.True(probe["ok"]!.GetValue<bool>());
        Assert.Equal(2, probe["toolCount"]!.GetValue<int>());
    }

    [Fact]
    public async Task Protocol_pin_controls_the_HTTP_handshake_and_can_be_cleared_without_restart()
    {
        using var temp = new TempDirectory();
        await using var peer = await OutboundSdkPeer.StartAsync(temp.Path);
        await using var f = await OutboundMcpFixture.CreateAsync();
        await f.ConfigureAsync(peer.Url + "/mcp");
        var tools = f.Tools(f.First);
        Task<JsonNode?> Ctl(string command, JsonObject? values = null) =>
            tools.ExecuteAsync(
                new JsonObject
                {
                    ["name"] = "ctl",
                    ["args"] = new JsonObject { ["command"] = command, ["values"] = values },
                },
                default
            );

        const string version = "2025-11-25";
        await Ctl("mcp set peer --protocol-version " + version);
        await Ctl("mcp set peer --enable");
        var list = await Ctl("mcp list");
        Assert.Equal(version, list!["servers"]![0]!["protocolVersion"]!.GetValue<string>());
        var pinned = Id(await f.CallAsync(f.First, "probe"));
        var events = await peer.EventsAsync();
        Assert.DoesNotContain(events, row => row["method"]?.GetValue<string>() == "server/discover");
        var initialize = Assert.Single(events, row => row["kind"]!.GetValue<string>() == "initialize");
        Assert.Equal(version, initialize["protocol"]!.GetValue<string>());

        var rejected = await Ctl("mcp set peer --protocol-version 2099-01-01");
        Assert.Contains("protocolVersion", rejected!.FailureMessage());
        var stored = new McpConfiguration(f.Data).Get("peer");
        Assert.Equal(version, stored["protocolVersion"]!.GetValue<string>());
        Assert.Equal(pinned, Id(await f.CallAsync(f.First, "probe")));

        await Ctl("mcp set peer --protocol-version @pin", new() { ["pin"] = null });
        Assert.False(new McpConfiguration(f.Data).Get("peer").ContainsKey("protocolVersion"));
        Assert.NotEqual(pinned, Id(await f.CallAsync(f.First, "probe")));
        Assert.Contains(
            await peer.EventsAsync(),
            row => row["method"]?.GetValue<string>() == "server/discover"
        );
    }

    [Fact]
    public async Task Official_stdio_reuses_process_for_discovery_calls_native_Monty_and_credential_only_changes()
    {
        await using var f = await OutboundMcpFixture.CreateAsync();
        var root = Path.Combine(f.Temp.Path, "stdio");
        await f.Mcp.ConfigureAsync(
            new JsonObject
            {
                ["name"] = "peer",
                ["transport"] = "stdio",
                ["command"] = "node",
                ["args"] = new JsonArray(OutboundSdkPeer.Script, "stdio", root),
                ["stderr"] = "pipe",
            },
            default
        );
        var tools = f.Tools(f.First);
        var discovered = await tools.ExecuteAsync(
            new JsonObject { ["name"] = "ctl", ["args"] = CtlTestArgs.Search(Search()) },
            default
        );
        Assert.Contains("probe", discovered!["output"]!.GetValue<string>());
        Assert.Equal("stdio", Id(await f.CallAsync(f.First, "probe", Args("first"))));
        Assert.Equal("stdio", Id(await f.CallAsync(f.Second, "probe", Args("second"))));
        var script = await f.ScriptAsync("return call_tool('mcp:peer/probe', {'tag': 'native'})");
        Assert.Equal("completed", script!["status"]!.GetValue<string>());
        Assert.Equal("stdio", Id(script["result"]));
        await f.Mcp.ConfigureAsync(
            new JsonObject
            {
                ["name"] = "peer",
                ["token"] = Guid.NewGuid().ToString("N"),
                ["headers"] = new JsonObject { ["X-Qualification"] = Guid.NewGuid().ToString("N") },
                ["timeoutSeconds"] = 1,
            },
            default
        );
        using var cancel = new CancellationTokenSource();
        var stopped = f.CallAsync(f.First, "hold", Args("stopped"), cancel.Token);
        await WaitFileAsync(root, "effect", "stopped");
        cancel.Cancel();
        var response = await stopped.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal("tool_call_cancelled", response!.FailureCode());
        Assert.Equal("stdio", Id(await f.CallAsync(f.First, "probe", Args("after-stop"))));
        var timed = await f.CallAsync(f.First, "hold", Args("timeout"));
        Assert.Contains("timed out", timed!.FailureMessage()!);
        await WaitFileAsync(root, "cancelled", "timeout");
        Assert.Equal("stdio", Id(await f.CallAsync(f.First, "probe", Args("after-timeout"))));
        var events = await FileEventsAsync(root);
        Assert.Single(events, row => row["kind"]!.GetValue<string>() == "process");
        Assert.Single(
            events,
            row =>
                row["kind"]!.GetValue<string>() == "effect"
                && row["tag"]?.GetValue<string>() == "stopped"
        );
        Assert.Single(
            events,
            row =>
                row["kind"]!.GetValue<string>() == "effect"
                && row["tag"]?.GetValue<string>() == "timeout"
        );

        await f.Mcp.ConfigureAsync(
            new JsonObject { ["name"] = "peer", ["protocolVersion"] = "2025-11-25" },
            default
        );
        Assert.Equal("stdio", Id(await f.CallAsync(f.First, "probe")));
        var processes = (await FileEventsAsync(root)).Where(row => row["kind"]!.GetValue<string>() == "process");
        Assert.Equal(2, processes.Count());
    }

    [Fact]
    public async Task Stateful_HTTP_reuses_trusted_owner_across_discovery_calls_and_native_Monty_but_isolates_other_Sessions()
    {
        using var temp = new TempDirectory();
        await using var peer = await OutboundSdkPeer.StartAsync(temp.Path);
        await using var f = await OutboundMcpFixture.CreateAsync();
        await f.ConfigureAsync(peer.Url + "/mcp");
        var search = await f.Tools(f.First)
            .ExecuteAsync(
                new JsonObject { ["name"] = "ctl", ["args"] = CtlTestArgs.Search(Search()) },
                default
            );
        Assert.Contains("probe", search!["output"]!.GetValue<string>());
        var first = Id(await f.CallAsync(f.First, "probe", Args("first")));
        var again = Id(await f.CallAsync(f.First, "probe", Args("again")));
        var script = await f.ScriptAsync(
            "found = call_tool('ctl', {'command': 'tool search --source mcp --server peer'})\nreturn {'search': found, 'call': call_tool('mcp:peer/probe', {'tag': 'native'})}"
        );
        Assert.Equal("completed", script!["status"]!.GetValue<string>());
        Assert.Equal(first, Id(script["result"]!["call"]));
        Assert.Equal(first, again);
        var second = Id(await f.CallAsync(f.Second, "probe", Args("second")));
        Assert.NotEqual(first, second);
        var events = await peer.EventsAsync();
        Assert.Equal(2, events.Count(row => row["kind"]!.GetValue<string>() == "initialize"));
        Assert.All(
            events.Where(row => row["kind"]!.GetValue<string>() == "initialize"),
            row => Assert.StartsWith("2025-", row["protocol"]!.GetValue<string>())
        );
        Assert.Contains(events, row => row["method"]?.GetValue<string>() == "server/discover");
        Assert.All(
            events.Where(row => row["kind"]!.GetValue<string>() == "list"),
            row => Assert.Equal(first, row["id"]!.GetValue<string>())
        );
        var failed = await f.CallAsync(f.First, "fail", Args("non-replay"));
        Assert.NotNull(failed!["error"]);
        Assert.Single(
            (await peer.EventsAsync()),
            row =>
                row["kind"]!.GetValue<string>() == "effect"
                && row["tag"]?.GetValue<string>() == "non-replay"
        );
        Assert.Equal(first, Id(await f.CallAsync(f.First, "probe", Args("after-error"))));
        await f.DisposeAsync();
        var deleted = await peer.WaitAsync("delete", count: 2);
        Assert.Equal(2, deleted.Select(row => row["id"]!.GetValue<string>()).Distinct().Count());
        Assert.Equal(2, deleted.Length); // SDK OwnsSession, not an additional custom DELETE.
    }

    [Theory]
    [InlineData("sse", "/sse", 0)]
    [InlineData("auto", "/auto", 1)]
    public async Task Official_SSE_and_auto_initialization_cleanup_reuse_without_replaying_effects(
        string transport,
        string path,
        int failedProbes
    )
    {
        using var temp = new TempDirectory();
        await using var peer = await OutboundSdkPeer.StartAsync(temp.Path);
        await using var f = await OutboundMcpFixture.CreateAsync();
        await f.ConfigureAsync(peer.Url + path, transport);
        var first = Id(await f.CallAsync(f.First, "probe"));
        Assert.Equal(first, Id(await f.CallAsync(f.First, "probe")));
        Assert.NotNull((await f.CallAsync(f.First, "fail", Args("sse-effect")))!["error"]);
        var events = await peer.EventsAsync();
        Assert.Single(events, row => row["kind"]!.GetValue<string>() == "sse-open");
        Assert.Equal(
            failedProbes,
            events.Count(row => row["kind"]!.GetValue<string>() == "failed-http-probe")
        );
        Assert.Single(events, row => row["kind"]!.GetValue<string>() == "effect");
        await f.Mcp.ConfigureAsync(
            new JsonObject { ["name"] = "peer", ["enable"] = false },
            default
        );
        await peer.WaitAsync("closed");
        Assert.DoesNotContain(
            (await peer.EventsAsync()),
            row => row["kind"]!.GetValue<string>() == "delete"
        );
    }

    private static async Task<JsonObject[]> FileEventsAsync(string root) =>
        (await File.ReadAllLinesAsync(Path.Combine(root, "events.ndjson")))
            .Where(line => line.Length > 0)
            .Select(line => JsonNode.Parse(line)!.AsObject())
            .ToArray();

    private static async Task WaitFileAsync(string root, string kind, string tag)
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        while (
            !(await FileEventsAsync(root)).Any(row =>
                row["kind"]?.GetValue<string>() == kind && row["tag"]?.GetValue<string>() == tag
            )
        )
            await Task.Delay(20, deadline.Token);
    }
}
