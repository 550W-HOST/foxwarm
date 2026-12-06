using System.Net;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class McpOAuthTests
{
    private const string PublicBase = "https://localhost/preview";

    private static JsonObject Mode(string? id = null, string? secret = null) =>
        new()
        {
            ["authentication"] = "oauth",
            ["scope"] = "read",
            ["clientId"] = id,
            ["clientSecret"] = secret,
        };

    private static JsonObject Args(string value) => new() { ["value"] = value };

    private static int Count(JsonObject state, string key) => state[key]!.GetValue<int>();

    private static async Task ConfigureAsync(
        OutboundMcpFixture f,
        McpOAuthPeer peer,
        string transport = "streamable-http"
    )
    {
        await f.ConfigureAsync(
            transport == "streamable-http" ? peer.Resource : peer.Url + "/sse",
            transport,
            new JsonObject { ["headers"] = new JsonObject { ["X-API-Key"] = "resource-only-key" } }
        );
        await f.Mcp.SetAuthorizationAsync("peer", Mode());
    }

    [Theory]
    [InlineData("none")]
    [InlineData("cimd")]
    [InlineData("dcr")]
    public async Task Browser_PKCE_registration_paths_persist_private_Source_records_and_survive_fresh_client(
        string registration
    )
    {
        await using var peer = await McpOAuthPeer.StartAsync();
        await peer.SetAsync(new() { ["registration"] = registration });
        await using var f = await OutboundMcpFixture.CreateAsync(PublicBase);
        await ConfigureAsync(f, peer);
        if (registration == "none")
            await f.Mcp.SetAuthorizationAsync(
                "peer",
                Mode("pre-registered", "pre-registered-secret")
            );
        if (registration == "cimd")
            await peer.MetadataAsync(f.Mcp.OAuth.ClientMetadata());
        var begin = await f.Mcp.OAuth.BeginAsync(
            "peer",
            f.Mcp.AuthorizationServer("peer"),
            default
        );
        var callback = await peer.CallbackAsync(begin);
        await f.Mcp.OAuth.FinishAsync(callback, default);
        Assert.Contains("/preview/api/mcp/oauth/callback", Uri.UnescapeDataString(begin));
        Assert.Contains("code_challenge_method=S256", begin);
        var state = await peer.StateAsync();
        Assert.Equal(1, Count(state, "exchanges"));
        Assert.Equal(registration == "dcr" ? 1 : 0, Count(state, "registrations"));
        Assert.All(
            state["asHeaders"]!.AsArray(),
            headers =>
            {
                Assert.Null(headers!["x-api-key"]);
                var authorization = headers["authorization"]?.GetValue<string>();
                Assert.False(authorization?.StartsWith("Bearer ") == true);
            }
        );
        var file = Path.Combine(f.Data, "state", "mcp-oauth.json");
        var saved = JsonNode.Parse(await File.ReadAllTextAsync(file))!.AsObject();
        Assert.Equal(1, saved["version"]!.GetValue<int>());
        Assert.Equal(peer.Resource, saved["servers"]!["peer"]!["serverUrl"]!.GetValue<string>());
        Assert.Equal(PublicBase, saved["servers"]!["peer"]!["publicBaseUrl"]!.GetValue<string>());
        if (!OperatingSystem.IsWindows())
        {
            Assert.Equal(
                UnixFileMode.UserRead | UnixFileMode.UserWrite,
                File.GetUnixFileMode(file)
            );
            Assert.Equal(
                UnixFileMode.UserRead | UnixFileMode.UserWrite,
                File.GetUnixFileMode(Path.Combine(f.Data, "state", "mcp.json"))
            );
        }
        Assert.DoesNotContain("pre-registered-secret", f.Mcp.Authorizations().ToJsonString());
        Assert.DoesNotContain(
            "fixture-client-secret",
            (await f.Mcp.ListServersAsync(default)).ToJsonString()
        );
        await using var fresh = new McpClient(Foxwarm.Net.EgressPolicy.Unguarded, f.Data, PublicBase);
        Assert.Single(await fresh.ListToolsAsync("peer", default, f.First, f.First.McpGeneration));
        Assert.Equal(
            "persisted",
            McpOAuthPeer.Value(
                await fresh.CallAsync(
                    "peer",
                    "state",
                    Args("persisted"),
                    default,
                    f.First,
                    f.First.McpGeneration
                )
            )["value"]!.GetValue<string>()
        );
        await Assert.ThrowsAsync<McpOAuthException>(() =>
            fresh.OAuth.FinishAsync(callback, default)
        );
    }

    [Fact]
    public async Task Callback_state_issuer_config_generation_and_single_use_reject_without_unwanted_exchange()
    {
        await using var peer = await McpOAuthPeer.StartAsync();
        await using var f = await OutboundMcpFixture.CreateAsync(PublicBase);
        await ConfigureAsync(f, peer);
        var url = await f.Mcp.OAuth.BeginAsync("peer", f.Mcp.AuthorizationServer("peer"), default);
        var callback = await peer.CallbackAsync(url);
        var wrongState = (JsonObject)callback.DeepClone();
        wrongState["state"] = "not-pending";
        await Assert.ThrowsAsync<McpOAuthException>(() =>
            f.Mcp.OAuth.FinishAsync(wrongState, default)
        );
        var wrongIssuer = (JsonObject)callback.DeepClone();
        wrongIssuer["iss"] = peer.Url + "/evil";
        Assert.Equal(
            "issuer",
            (
                await Assert.ThrowsAsync<McpOAuthException>(() =>
                    f.Mcp.OAuth.FinishAsync(wrongIssuer, default)
                )
            ).Code
        );
        var missingIssuer = (JsonObject)callback.DeepClone();
        missingIssuer.Remove("iss");
        await Assert.ThrowsAsync<McpOAuthException>(() =>
            f.Mcp.OAuth.FinishAsync(missingIssuer, default)
        );
        Assert.Equal(0, Count(await peer.StateAsync(), "exchanges"));
        await f.Mcp.OAuth.FinishAsync(callback, default);
        await Assert.ThrowsAsync<McpOAuthException>(() =>
            f.Mcp.OAuth.FinishAsync(callback, default)
        );
        var replaced = await peer.CallbackAsync(
            await f.Mcp.OAuth.BeginAsync("peer", f.Mcp.AuthorizationServer("peer"), default)
        );
        var changed = Mode();
        changed["scope"] = "write";
        await f.Mcp.SetAuthorizationAsync("peer", changed);
        await Assert.ThrowsAsync<McpOAuthException>(() =>
            f.Mcp.OAuth.FinishAsync(replaced, default)
        );
        Assert.Equal(1, Count(await peer.StateAsync(), "exchanges"));
    }
}
