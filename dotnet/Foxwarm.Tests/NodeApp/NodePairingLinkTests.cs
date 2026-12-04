using System.Buffers.Text;
using System.Text;
using Foxwarm.NodeApp;

namespace Foxwarm.Tests;

// The pairing link of design 1.3: exact parsing, Main's address rule, no echo of input.
public sealed class NodePairingLinkTests
{
    private const string Token = "pairing-test-value-xxxxxxxx";

    private static string Link(string json, bool pad = false)
    {
        var encoded = Base64Url.EncodeToString(Encoding.UTF8.GetBytes(json));
        if (pad)
            encoded += new string('=', (4 - encoded.Length % 4) % 4);
        return "foxwarm-node://pair?p=" + encoded;
    }

    private static string Payload(
        string type = "\"foxwarm-node\"",
        string version = "1",
        string baseUrl = "\"https://tenant.example.net\"",
        string nodeId = "\"my-laptop\"",
        string token = "\"" + Token + "\"",
        string extra = ""
    ) =>
        "{\"type\":" + type + ",\"version\":" + version + ",\"baseUrl\":" + baseUrl + ",\"nodeId\":" + nodeId
        + ",\"authToken\":" + token + extra + "}";

    private static NodePairing Valid(string text)
    {
        var result = NodePairingLink.Parse(text);
        Assert.Null(result.Error);
        return result.Pairing!;
    }

    private static void Invalid(string? text, NodePairingError error = NodePairingError.Invalid)
    {
        var result = NodePairingLink.Parse(text);
        Assert.Null(result.Pairing);
        Assert.Equal(error, result.Error);
    }

    [Fact]
    public void Composed_link_round_trips_exactly()
    {
        var pairing = new NodePairing("https://tenant.example.net", "my-laptop", Token);
        var link = NodePairingLink.Compose(pairing);
        Assert.StartsWith("foxwarm-node://pair?p=", link);
        Assert.DoesNotContain("=", link["foxwarm-node://pair?p=".Length..]);
        Assert.Equal(pairing, Valid(link));
    }

    // As packages/webui/src/nodeAppPairing.ts composes it: unpadded base64url of
    // JSON.stringify(androidPairing).
    [Fact]
    public void Accepts_a_WebUI_composed_link()
    {
        const string link = "foxwarm-node://pair?p=eyJ0eXBlIjoiZm94d2FybS1ub2RlIiwidmVyc2lvbiI6MSwiYmFzZVVybCI6Imh0dHBzOi8vdGVuYW50LmV4YW1wbGUubmV0Iiwibm9kZUlkIjoid2luZG93cy1wYyIsImF1dGhUb2tlbiI6IndlYnVpLWxpbmstdGVzdC10b2tlbiJ9";
        Assert.Equal(new NodePairing("https://tenant.example.net", "windows-pc", "webui-link-test-token"), Valid(link));
        Assert.Equal(link, NodePairingLink.Compose(Valid(link)));
    }

    [Fact]
    public void Accepts_the_WebUI_and_launcher_forms()
    {
        Assert.Equal("my-laptop", Valid(Link(Payload())).NodeId);
        // Whitespace from a paste, padding, encoded padding, a separator before the query,
        // upper-case scheme and unknown payload properties.
        Assert.Equal(Token, Valid("  \r\n" + Link(Payload()) + "\n\t").AuthToken);
        Assert.Equal(Token, Valid(Link(Payload(), pad: true)).AuthToken);
        var padded = Link(Payload(), pad: true);
        if (padded.EndsWith('='))
            Assert.Equal(Token, Valid(padded.TrimEnd('=') + "%3D").AuthToken);
        Assert.Equal(Token, Valid(Link(Payload()).Replace("pair?p=", "pair/?p=")).AuthToken);
        Assert.Equal(Token, Valid(Link(Payload()).Replace("foxwarm-node://", "FOXWARM-NODE://")).AuthToken);
        Assert.Equal(Token, Valid(Link(Payload(extra: ",\"name\":\"future\""))).AuthToken);
    }

    [Fact]
    public void Base_url_is_normalized_like_Main()
    {
        Assert.Equal("https://tenant.example.net", Valid(Link(Payload(baseUrl: "\"https://Tenant.Example.NET/\""))).BaseUrl);
        Assert.Equal("http://127.0.0.1:3000/foxwarm", Valid(Link(Payload(baseUrl: "\"http://127.0.0.1:3000/foxwarm/\""))).BaseUrl);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("   ")]
    [InlineData("https://tenant.example.net")]
    [InlineData("foxwarm-node://pair")]
    [InlineData("foxwarm-node://pair?p=")]
    [InlineData("foxwarm-node://pair?q=abc")]
    [InlineData("foxwarm-node://other?p=e30")]
    [InlineData("foxwarm-node://pair?p=not*base64")]
    [InlineData("foxwarm-node://pair?p=e30&x=1")]
    public void Rejects_malformed_links(string? text) => Invalid(text);

    [Fact]
    public void Rejects_payloads_that_dont_validate()
    {
        Invalid(Link("[]"));
        Invalid(Link("not json"));
        Invalid("foxwarm-node://pair?p=" + Base64Url.EncodeToString([0xff, 0xfe, 0x7b, 0x7d]));
        Invalid(Link(Payload(type: "\"foxwarm-desktop\"")));
        Invalid(Link(Payload(type: "1")));
        Invalid(Link(Payload(version: "\"1\"")));
        Invalid(Link(Payload(version: "0")));
        Invalid(Link(Payload(version: "1.5")));
        Invalid(Link(Payload(baseUrl: "\"ftp://tenant.example.net\"")));
        Invalid(Link(Payload(baseUrl: "\"tenant.example.net\"")));
        Invalid(Link(Payload(baseUrl: "\"https://user:pass@tenant.example.net\"")));
        Invalid(Link(Payload(baseUrl: "\"https://tenant.example.net/#fragment\"")));
        Invalid(Link(Payload(baseUrl: "\"https://tenant.example.net/?query=1\"")));
        Invalid(Link(Payload(baseUrl: "\"https://tenant.example.net/a\\\\b\"")));
        Invalid(Link(Payload(baseUrl: "\"https://tenant.example.net/" + new string('a', 2048) + "\"")));
        Invalid(Link(Payload(baseUrl: "null")));
        Invalid(Link(Payload(nodeId: "\"my laptop\"")));
        Invalid(Link(Payload(nodeId: "\"\"")));
        Invalid(Link(Payload(nodeId: "\"Master\"")));
        Invalid(Link(Payload(nodeId: "\"节点\"")));
        Invalid(Link(Payload(token: "\"\"")));
        Invalid(Link(Payload(token: "\"with space\"")));
        Invalid(Link(Payload(token: "\"tab\\there\"")));
        Invalid(Link(Payload(token: "\"" + new string('a', 257) + "\"")));
        Invalid(Link(Payload(token: "\"non-ascii-é\"")));
        Invalid(Link(Payload(token: "42")));
        Invalid(Link(Payload(extra: ",\"nodeId\":\"other\"")));
        Invalid("foxwarm-node://pair?p=" + new string('A', NodePairingLink.MaxLinkLength));
        Assert.Equal("a", Valid(Link(Payload(token: "\"a\""))).AuthToken);
        Assert.Equal(256, Valid(Link(Payload(token: "\"" + new string('~', 256) + "\""))).AuthToken.Length);
    }

    [Fact]
    public void A_newer_payload_version_asks_for_an_update()
    {
        Invalid(Link(Payload(version: "2")), NodePairingError.UpdateRequired);
        Invalid(Link(Payload(version: "2", baseUrl: "{}", token: "null")), NodePairingError.UpdateRequired);
        // Only for a Foxwarm Node payload.
        Invalid(Link(Payload(type: "\"other\"", version: "2")));
    }

    [Fact]
    public void Display_host_is_ascii_with_a_non_default_port()
    {
        Assert.Equal("tenant.example.net", new NodePairing("https://tenant.example.net", "a", "t").DisplayHost);
        Assert.Equal("tenant.example.net:8443", new NodePairing("https://tenant.example.net:8443", "a", "t").DisplayHost);
        Assert.Equal("xn--bcher-kva.example", Valid(Link(Payload(baseUrl: "\"https://bücher.example\""))).DisplayHost);
        Assert.Equal("[::1]:3000", new NodePairing("http://[::1]:3000", "a", "t").DisplayHost);
    }

    [Fact]
    public void Plain_http_is_unencrypted_except_to_loopback()
    {
        Assert.True(new NodePairing("http://tenant.example.net", "a", "t").Unencrypted);
        Assert.True(new NodePairing("http://192.168.1.20:3000", "a", "t").Unencrypted);
        Assert.False(new NodePairing("https://tenant.example.net", "a", "t").Unencrypted);
        Assert.False(new NodePairing("http://localhost:3000", "a", "t").Unencrypted);
        Assert.False(new NodePairing("http://127.0.0.1:3000", "a", "t").Unencrypted);
        Assert.False(new NodePairing("http://[::1]:3000", "a", "t").Unencrypted);
    }

    [Fact]
    public void Same_node_compares_address_and_id_not_token()
    {
        var pairing = new NodePairing("https://tenant.example.net", "my-laptop", Token);
        Assert.True(pairing.SameNode("https://TENANT.example.net", "my-laptop"));
        Assert.False(pairing.SameNode("https://tenant.example.net", "other"));
        Assert.False(pairing.SameNode("https://other.example.net", "my-laptop"));
        Assert.False(pairing.SameNode("http://tenant.example.net", "my-laptop"));
        Assert.False(pairing.SameNode(null, "my-laptop"));
    }
}
