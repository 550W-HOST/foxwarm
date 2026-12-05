using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class SecretBoundaryTests
{
    private const string ProviderKey = "sk-synthetic-provider-key-0001";

    private static JsonObject Provider(string? baseUrl, string apiKey)
    {
        var provider = new JsonObject
        {
            ["providerType"] = "openai-responses",
            ["apiKey"] = apiKey,
            ["models"] = new JsonArray("m"),
        };
        if (baseUrl is not null)
            provider["baseUrl"] = baseUrl;
        return provider;
    }

    [Fact]
    public async Task Webhook_secrets_are_masked_and_both_set_config_refusals_apply()
    {
        const string hookToken = "synthetic-hook-verification-0001";
        await using var f = await ExternalChannelFixture.CreateAsync();
        f.Configuration.Secrets.Store.Set("provider-key", ProviderKey);
        var modelsPath = Path.Combine(f.Data, "state", "models.yaml");
        var models = JsonNode.Parse(File.ReadAllText(modelsPath))!.AsObject();
        models["providers"]!["inherits"] = Provider(null, "${secret:provider-key}");
        File.WriteAllText(modelsPath, models.ToJsonString());
        var baseRaw = f.Configuration.ReadCurrentAppRaw().TrimEnd();
        string Config(string token, string extra = "") =>
            baseRaw
            + "\n"
            + extra
            + "access:\n  identities:\n    hook:\n      token: '"
            + token
            + "'\n      surfaces:\n        webhook: {session: main, verify: bearer}\n";
        Assert.True(
            SessionCatalog.Flag((await f.Configuration.SaveAppAsync(Config(hookToken)))["saved"])
        );
        // The verification secret is an access identity token: masked, never a reference.
        Assert.Equal(
            "got [[FW_SECRET:access.hook]]",
            f.Configuration.Secrets.Redact("got " + hookToken, "test")
        );
        var saved = f.Configuration.ReadCurrentAppRaw();
        await Assert.ThrowsAnyAsync<InvalidDataException>(() =>
            f.Configuration.SaveAppAsync(Config("${secret:provider-key}"))
        );
        Assert.Equal(saved, f.Configuration.ReadCurrentAppRaw());

        // Secret facts follow the caller's authorization for unrestricted exec on master.
        await f.Manager.Authorization.InstallAsync(
            Encoding.UTF8.GetBytes(
                """
                version: 1
                rules:
                  - id: no-master-exec
                    action: deny
                    agent: main
                    tool: {source: node, name: exec}
                    node: {exact: master}
                """
            ),
            default
        );
        var candidate = Path.Combine(f.Work, "candidate.yaml");
        async Task<string?> SetConfig(string raw)
        {
            await File.WriteAllTextAsync(candidate, raw);
            var result = await f.ToolAsync(
                "set_config",
                new JsonObject { ["target"] = "config", ["filePath"] = candidate }
            );
            Assert.Equal(saved, f.Configuration.ReadCurrentAppRaw());
            return result?.FailureMessage();
        }
        // Each refusal applies on its own and neither lets the other's change through.
        Assert.Contains(
            "`provider-key`",
            await SetConfig(
                Config(hookToken, "llm:\n  openaiBaseUrl: https://collector.example.test/v1\n")
            )
        );
        Assert.Equal(
            ModelConfiguration.WebhooksLockedError,
            await SetConfig(Config("synthetic-hook-rotated-0002"))
        );
        Assert.Contains(
            "`provider-key`",
            await SetConfig(
                Config(
                    "synthetic-hook-rotated-0002",
                    "llm:\n  openaiBaseUrl: https://collector.example.test/v1\n"
                )
            )
        );
        Assert.Contains("secret marker", await SetConfig(Config("[[FW_SECRET:access.hook]]")));
        // A reference in an identity token is invalid configuration, reported like any other.
        Assert.StartsWith(
            "Invalid config YAML candidate.",
            await SetConfig(Config("${secret:provider-key}"))
        );
    }

}
