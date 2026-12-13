using System.Buffers.Text;
using System.Text;
using System.Text.Json;
using Foxwarm.NodeApp;

namespace Foxwarm.Tests;

public sealed class NodePairingLinkTests
{
    private const string Prefix = "foxwarm-node://pair?p=";

    private static string Encode(string json) => Prefix + Base64Url.EncodeToString(Encoding.UTF8.GetBytes(json));

    internal static string PairingLink(string baseUrl, string nodeId, string authToken) =>
        Encode(JsonSerializer.Serialize(new { type = "foxwarm-node", version = 1, baseUrl, nodeId, authToken }));

    [Fact]
    public void Accepts_unpadded_WebUI_payload_as_pasted()
    {
        const string webUiPayload = "eyJ0eXBlIjoiZm94d2FybS1ub2RlIiwidmVyc2lvbiI6MSwiYmFzZVVybCI6Imh0dHBzOi8vdGVuYW50LmV4YW1wbGUubmV0Iiwibm9kZUlkIjoid2luZG93cy1wYyIsImF1dGhUb2tlbiI6IndlYnVpLWxpbmstdGVzdC10b2tlbiJ9";
        var parsed = NodePairingLink.Parse("  " + Prefix + webUiPayload + "\n");
        Assert.Equal(new NodePairing("https://tenant.example.net", "windows-pc", "webui-link-test-token"), parsed.Pairing);
    }

    [Theory]
    [InlineData("https://user:pass@example.test", "one", "token")]
    [InlineData("https://example.test/?query=1", "one", "token")]
    [InlineData("https://example.test", "master", "token")]
    [InlineData("https://example.test", "one", "with space")]
    public void Refuses_unsafe_pairing_values(string url, string id, string token)
    {
        var parsed = NodePairingLink.Parse(PairingLink(url, id, token));
        Assert.Null(parsed.Pairing);
        Assert.Equal(NodePairingError.Invalid, parsed.Error);
    }

    [Fact]
    public void Checks_version_and_rejects_duplicate_properties()
    {
        Assert.Equal(NodePairingError.UpdateRequired, NodePairingLink.Parse(Encode(
            """{"type":"foxwarm-node","version":2}"""
        )).Error);
        Assert.Equal(NodePairingError.Invalid, NodePairingLink.Parse(Encode(
            """{"type":"foxwarm-node","version":1,"baseUrl":"https://example.test","nodeId":"one","authToken":"a","authToken":"b"}"""
        )).Error);
    }
}
