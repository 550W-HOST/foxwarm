using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Secrets;

namespace Foxwarm.Tests;

public sealed class LiveConfigurationTests
{
    private const string Yaml = """
        default: relay/wire
        providers:
          relay:
            baseUrl: https://relay.example/v1
            apiKey: chat-key
            models: [wire]
        live:
          baseUrl: https://live.example/v1
          apiKey: ${secret:live-key}
          iceServers:
            - urls: [stun:stun.example, turn:turn.example:3478]
              username: fox
              credential: ${secret:turn-password}
        """;

    [Fact]
    public async Task Configuration_preserves_references_and_never_borrows_chat_credentials()
    {
        using var temp = new TempDirectory();
        var config = new ModelConfiguration(HostPaths.ForDataRoot(temp.Path, environment: _ => null));
        await config.SaveAsync(new JsonObject { ["yaml"] = Yaml });
        config.Secrets.Store.Set("turn-password", "synthetic-password");
        Assert.Null(config.Capture().Live);
        config.Secrets.Store.Set("live-key", "synthetic-live-key");
        var live = Assert.IsType<LiveConnection>(config.Capture().Live);
        Assert.Equal("gpt-live-1.2", live.Model);
        Assert.Equal("synthetic-live-key", live.ApiKey);
        Assert.Equal("synthetic-password", (string?)live.IceServers![0]!["credential"]);
        Assert.DoesNotContain("synthetic-", config.PreviewEffective(Yaml).ToJsonString());
        Assert.Contains("live-key", config.SecretUsages(new JsonObject()).Keys);
        Assert.Equal(["live-key"], SecretConfigurationChanges.ForConfiguration(config, "models",
            Yaml.Replace("live.example", "other.example")));
        Assert.Equal(["turn-password"], SecretConfigurationChanges.ForConfiguration(config, "models",
            Yaml.Replace("turn.example", "other.example")));
        await config.SaveAsync(new JsonObject
        {
            ["providers"] = config.Diagnostics()["providers"]!.DeepClone(),
            ["defaultModel"] = "relay/wire",
        });
        var saved = await File.ReadAllTextAsync(config.ActivePath);
        Assert.DoesNotContain("synthetic-", saved);
        Assert.Contains("${secret:live-key}", saved);
        Assert.Contains("${secret:turn-password}", saved);
        config.Secrets.Store.Delete("live-key");
        Assert.Null(config.Capture().Live);
    }

    [Theory]
    [InlineData("https://live.example/v1", "http://live.example/v1")]
    [InlineData("https://live.example/v1", "${secret:live-host}")]
    [InlineData("turn:turn.example:3478", "https://relay.example")]
    [InlineData("username: fox", "username: ${secret:turn-user}")]
    [InlineData("username: fox", "extra: unknown")]
    public void Invalid_or_secret_bearing_destinations_are_rejected(string from, string to)
    {
        var root = ConfigurationYaml.Parse(Yaml.Replace(from, to), "models config");
        Assert.Throws<InvalidDataException>(() => HostModels.Parse(root, new JsonObject()));
    }
}
