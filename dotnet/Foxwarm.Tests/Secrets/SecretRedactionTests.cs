using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Secrets;

namespace Foxwarm.Tests;

public sealed class SecretRedactionTests
{
    private const string Value = "sk-synthetic/redact+value=0123";

    private static SecretRedactor Redactor(params (string Label, string Value)[] values) =>
        new(values.Select(item => new KnownSecret(item.Label, item.Value)));

    [Fact]
    public void Common_encodings_are_masked_with_the_secret_name()
    {
        var redactor = Redactor(("provider-key", Value));
        var bytes = Encoding.UTF8.GetBytes(Value);
        var forms = new[]
        {
            Value,
            Uri.EscapeDataString(Value),
            Uri.EscapeDataString(Value).ToLowerInvariant(),
            Convert.ToHexString(bytes),
            Convert.ToHexStringLower(bytes),
            Convert.ToBase64String(bytes),
            Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_'),
            Convert.ToBase64String(Encoding.UTF8.GetBytes("user:" + Value)),
            new JsonObject { ["v"] = Value }.ToJsonString(),
        };
        foreach (var form in forms)
        {
            var hits = new List<string>();
            var masked = redactor.Redact("before " + form + " after", hits);
            Assert.Contains("[[FW_SECRET:provider-key]]", masked);
            Assert.DoesNotContain(Value, masked);
            Assert.Equal(["provider-key"], hits.Distinct());
        }
        Assert.Equal("unrelated text", redactor.Redact("unrelated text"));
    }

    [Fact]
    public void Reasoning_parts_are_reported_and_left_byte_identical()
    {
        var redactor = Redactor(("provider-key", Value));
        var message = new JsonObject
        {
            ["role"] = "model",
            ["parts"] = new JsonArray(
                new JsonObject
                {
                    ["thinking"] = "I saw " + Value,
                    ["providerMeta"] = new JsonObject { ["signature"] = "sig" },
                },
                new JsonObject
                {
                    ["text"] = "summary",
                    ["providerMeta"] = new JsonObject
                    {
                        ["encryptedThinking"] = "opaque",
                        ["thinkingSummaries"] = new JsonArray(Value),
                    },
                },
                new JsonObject { ["text"] = "visible " + Value },
                new JsonObject
                {
                    ["functionCall"] = new JsonObject
                    {
                        ["name"] = "exec",
                        ["args"] = new JsonObject { ["command"] = "echo " + Value },
                    },
                }
            ),
        };
        var original = message.ToJsonString();
        var findings = new SecretMessageRedaction.Findings();
        var masked = SecretMessageRedaction.Message(redactor, message, findings);
        Assert.Equal(original, message.ToJsonString());
        var parts = masked["parts"]!.AsArray();
        Assert.Equal(message["parts"]![0]!.ToJsonString(), parts[0]!.ToJsonString());
        Assert.Equal(message["parts"]![1]!.ToJsonString(), parts[1]!.ToJsonString());
        Assert.Equal("visible [[FW_SECRET:provider-key]]", parts[2]!["text"]!.GetValue<string>());
        Assert.Equal(
            "echo [[FW_SECRET:provider-key]]",
            parts[3]!["functionCall"]!["args"]!["command"]!.GetValue<string>()
        );
        Assert.Contains("provider-key", findings.Masked);
        Assert.Equal(["provider-key"], findings.Reasoning);
    }
}
