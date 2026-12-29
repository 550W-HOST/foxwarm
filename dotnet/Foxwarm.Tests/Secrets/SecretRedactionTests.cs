using System.Security.Cryptography;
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
    public void A_private_key_is_masked_whole_in_part_and_with_other_line_breaks()
    {
        using var key = RSA.Create(2048);
        var pem = key.ExportPkcs8PrivateKeyPem();
        var lines = pem.Split('\n');
        var body = lines[1..^1];
        var redactor = Redactor(("deploy-key", pem));
        const string marker = "[[FW_SECRET:deploy-key]]";

        Assert.Equal(marker, redactor.Redact(pem));
        Assert.Equal(marker + "\n", redactor.Redact(pem + "\n"));
        Assert.Equal(marker, redactor.Redact(pem.Replace("\n", "\r\n")));
        Assert.Equal(marker, redactor.Redact(pem.Replace("\n", "")));
        Assert.Equal(marker, redactor.Redact(pem.Replace("\n", " ")));
        // The body alone, including its short last line.
        foreach (var separator in new[] { "\n", "\r\n", "\\n", "\\r\\n", " ", "" })
            Assert.Equal(
                "<" + marker + ">",
                redactor.Redact("<" + string.Join(separator, body) + ">")
            );
        Assert.DoesNotContain(
            body[0],
            redactor.Redact(new JsonObject { ["key"] = pem + "\n" }.ToJsonString())
        );
        // Some lines, as printed by head, grep or cat -n, and quoted in a JSON log line.
        Assert.Equal(
            "-----BEGIN PRIVATE KEY-----\n" + marker + "\n" + marker,
            redactor.Redact(string.Join('\n', lines[..3]))
        );
        Assert.Equal(
            "     5\t" + marker + "\n     6\t" + marker,
            redactor.Redact("     5\t" + body[4] + "\n     6\t" + body[5])
        );
        Assert.Equal(
            "\"" + marker + "\\n" + marker + "\"",
            redactor.Redact("\"" + body[7] + "\\n" + body[8] + "\"")
        );

        // Another key and the marker lines alone are not this secret.
        using var other = RSA.Create(2048);
        var unrelated = other.ExportPkcs8PrivateKeyPem();
        Assert.Equal(unrelated, redactor.Redact(unrelated));
        Assert.False(redactor.Contains(lines[0] + "\n" + lines[^1]));
    }

    [Fact]
    public void A_key_inside_a_JSON_secret_is_masked_after_it_is_extracted()
    {
        using var key = RSA.Create(2048);
        var pem = key.ExportPkcs8PrivateKeyPem();
        var file =
            "{\n  \"type\": \"service_account\",\n  \"private_key\": \""
            + pem.Replace("\n", "\\n")
            + "\\n\",\n  \"auth_uri\": \"https://accounts.example.com/o/oauth2/auth\"\n}";
        var redactor = Redactor(("account", file));
        var body = pem.Split('\n')[1..^1];
        Assert.Equal(
            "-----BEGIN PRIVATE KEY-----\n[[FW_SECRET:account]]\n-----END PRIVATE KEY-----",
            redactor.Redact(pem)
        );
        Assert.Equal("[[FW_SECRET:account]]", redactor.Redact(body[3]));
        Assert.False(redactor.Contains("\"auth_uri\": \"https://accounts.example.com/o/oauth2/auth\""));
        Assert.False(redactor.Contains("\"type\": \"service_account\","));
    }

    [Fact]
    public void Ordinary_lines_of_a_multiline_secret_stay_readable()
    {
        var redactor = Redactor(
            (
                "settings",
                "NODE_ENV=production\nLOG_DIR=/usr/local/lib/python3/site-packages\n"
                    + "SERVICE_NAME=billing-worker-production-2\nAPI_KEY=sk-Synthetic0Value1Abc2Def3\n"
                    + "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW"
            )
        );
        foreach (
            var line in new[]
            {
                "NODE_ENV=production",
                "LOG_DIR=/usr/local/lib/python3/site-packages",
                "SERVICE_NAME=billing-worker-production-2",
                // The first line of every unencrypted Ed25519 key in OpenSSH format.
                "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
            }
        )
            Assert.Equal(line, redactor.Redact(line));
        Assert.Equal(
            "API_KEY=[[FW_SECRET:settings]]",
            redactor.Redact("API_KEY=sk-Synthetic0Value1Abc2Def3")
        );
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
