using System.Net;
using System.Text.Json.Nodes;

namespace Foxwarm.Tests;

public sealed partial class McpOAuthTests
{

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task New_grant_or_disconnect_fences_inflight_refresh_publication_and_remote_binding(
        bool disconnect
    )
    {
        await using var peer = await McpOAuthPeer.StartAsync();
        await using var f = await OutboundMcpFixture.CreateAsync(PublicBase);
        await ConfigureAsync(f, peer);
        await peer.AuthorizeAsync(f.Mcp);
        var old = McpOAuthPeer.Value(await f.CallAsync(f.First, "state"));
        await peer.GateAsync("refresh");
        await peer.SetAsync(new() { ["force401"] = 1 });
        var renewing = f.CallAsync(f.First, "state");
        await peer.WaitAsync("refreshEntered");
        if (disconnect)
            f.Mcp.OAuth.Disconnect("peer");
        else
            await peer.AuthorizeAsync(f.Mcp);
        var after = JsonNode.Parse(
            await File.ReadAllTextAsync(Path.Combine(f.Data, "state", "mcp-oauth.json"))
        )!["servers"]!["peer"]!
            ["tokens"]
            ?.DeepClone();
        if (!disconnect)
        {
            await peer.SetAsync(new() { ["force401"] = 1 });
            var independent = await f.CallAsync(f.First, "state")
                .WaitAsync(TimeSpan.FromSeconds(5));
            Assert.NotEqual(
                old["context"]!.GetValue<int>(),
                McpOAuthPeer.Value(independent)["context"]!.GetValue<int>()
            );
            after = JsonNode.Parse(
                await File.ReadAllTextAsync(Path.Combine(f.Data, "state", "mcp-oauth.json"))
            )!["servers"]!["peer"]!
                ["tokens"]
                ?.DeepClone();
        }
        await peer.ReleaseAsync("refresh");
        Assert.NotNull((await renewing)!["error"]);
        await f.Mcp.OAuth.DrainAsync();
        var saved = JsonNode.Parse(
            await File.ReadAllTextAsync(Path.Combine(f.Data, "state", "mcp-oauth.json"))
        )!;
        Assert.True(JsonNode.DeepEquals(after, saved["servers"]!["peer"]!["tokens"]));
        if (disconnect)
        {
            Assert.Null(after);
            var state = await peer.StateAsync();
            Assert.NotNull((await f.CallAsync(f.First, "state"))!["error"]);
            Assert.Equal(Count(state, "effects"), Count(await peer.StateAsync(), "effects"));
            await peer.AuthorizeAsync(f.Mcp);
            Assert.Equal(1, Count(await peer.StateAsync(), "registrations"));
        }
        var fresh = McpOAuthPeer.Value(await f.CallAsync(f.First, "state"));
        Assert.NotEqual(old["context"]!.GetValue<int>(), fresh["context"]!.GetValue<int>());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Result_and_error_guards_withhold_actually_selected_intermediate_credentials_across_two_rotations(
        bool error
    )
    {
        await using var peer = await McpOAuthPeer.StartAsync();
        await using var f = await OutboundMcpFixture.CreateAsync(PublicBase);
        await ConfigureAsync(f, peer);
        await peer.AuthorizeAsync(f.Mcp);
        await f.CallAsync(f.First, "state");
        await f.CallAsync(f.Second, "state");
        await peer.SetAsync(new() { ["force401"] = 1 });
        await f.CallAsync(f.First, "state");
        var intermediate = (await peer.StateAsync())["accessTokens"]!
            .AsArray()
            .Last()!
            .GetValue<string>();
        await peer.SetAsync(new() { ["slowEcho"] = true, ["slowError"] = error });
        await peer.GateAsync("slow");
        var slow = f.CallAsync(f.First, "state", new() { ["label"] = "slow" });
        await peer.WaitAsync("slowEntered");
        for (var i = 0; i < 2; i++)
        {
            await peer.SetAsync(new() { ["force401"] = 1 });
            Assert.NotNull(McpOAuthPeer.Value(await f.CallAsync(f.Second, "state")));
        }
        await peer.ReleaseAsync("slow");
        var blocked = await slow;
        Assert.NotNull(blocked!["error"]);
        Assert.Contains("credential", blocked.FailureMessage()!);
        var state = await peer.StateAsync();
        Assert.Equal(6, Count(state, "effects"));
        foreach (
            var secret in state["accessTokens"]!.AsArray().Concat(state["refreshTokens"]!.AsArray())
        )
            Assert.DoesNotContain(secret!.GetValue<string>(), blocked.ToJsonString());
        // An operation context is cleared, not promoted into a global token history.
        var ordinary = await f.Mcp.OAuth.GuardAsync(
            f.Mcp.AuthorizationServer("peer"),
            () => Task.FromResult<JsonNode?>(JsonValue.Create(intermediate))
        );
        Assert.Equal(intermediate, ordinary!.GetValue<string>());
    }
}
