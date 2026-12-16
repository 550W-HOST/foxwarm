using System.Text.Json.Nodes;
using Foxwarm.Channels;
using Foxwarm.Models;

namespace Foxwarm.Tests;

public sealed class ChannelConfigurationTests
{
    [Fact]
    public async Task Visual_save_edits_one_instance_and_refuses_a_stale_form()
    {
        using var temp = new TempDirectory();
        var config = new ModelConfiguration(temp.Path);
        const string before = "# 📡 连接\r\nchannels:\r\n  one: { type: telegram, botToken: '${secret:shared}' } # other\r\n";
        const string after = "    custom: 'unchanged'\r\n# tail\r\nother: {enabled: true}\r\n";
        var raw = before + "  two:\r\n    type: telegram\r\n    enabled: false # toggle\r\n    botToken: '${secret:shared}'\r\n" + after;
        await config.SaveAppAsync(raw);
        var (installed, _) = await config.SaveChannelAsync(raw, "two", new JsonObject { ["enabled"] = true });
        Assert.Equal(raw.Replace("false # toggle", "true # toggle"), installed);
        await Assert.ThrowsAsync<InvalidDataException>(() => config.SaveChannelAsync(
            raw, "one", new JsonObject { ["enabled"] = false }
        ));
        Assert.Equal(installed, config.ReadCurrentAppRaw());
        var (edited, _) = await config.SaveChannelAsync(installed, "two", new JsonObject
        {
            ["allowedUsers"] = new JsonArray("001", "true"),
            ["botToken"] = "${secret:private}",
        });
        Assert.StartsWith(before, edited);
        Assert.EndsWith(after, edited);
        Assert.Contains("enabled: true # toggle", edited);
        Assert.DoesNotContain("\n", edited.Replace("\r\n", ""));
        Assert.Equal("001", (string?)config.CurrentChannels()["two"]!["allowedUsers"]![0]);
        Assert.Equal("${secret:private}", (string?)config.CurrentChannels()["two"]!["botToken"]);
    }

    [Theory]
    [InlineData("")]
    [InlineData("# reserved for settings\n")]
    [InlineData("{ \"other\": 1 }")]
    [InlineData("{\"channels\":{\"webui\":{}}}")]
    [InlineData("channels: {}\n")]
    [InlineData("other: keep\nchannels:\n  webui: {}\n...")]
    public void Adds_and_edits_nested_settings_without_changing_document_format(string raw)
    {
        var added = new ChannelDocument(raw).Update("west.office", JsonNode.Parse("""
            {"type":"wework","aibot":{"websocket":{"enabled":true,"botId":"001","secret":"${secret:initial}","custom":1}}}
            """)!.AsObject());
        var edited = new ChannelDocument(added).Update("west.office", JsonNode.Parse("""
            {"aibot":{"websocket":{"secret":"${secret:new}"}}}
            """)!.AsObject());
        if (raw.StartsWith('{'))
            Assert.NotNull(JsonNode.Parse(edited));
        Assert.Equal(added.Replace("secret:initial", "secret:new"), edited);
        Assert.Equal("001", (string?)new ChannelDocument(edited).Channel("west.office")!["aibot"]!["websocket"]!["botId"]);
    }

    [Theory]
    [InlineData("channels:\n  original:\n    type: weixin # first\n# tail\nother: {}\n")]
    [InlineData("{\"channels\":{\"original\":{\"type\":\"weixin\"}}}")]
    [InlineData("channels: {original: {type: weixin},}\n")]
    public async Task Adding_an_instance_keeps_the_implicit_login_target(string raw)
    {
        using var temp = new TempDirectory();
        var config = new ModelConfiguration(temp.Path);
        await config.SaveAppAsync(raw);
        await config.SaveChannelAsync(raw, "second", new JsonObject { ["type"] = "weixin" });
        Assert.Equal("original", config.WeixinSettings(new JsonObject()).ChannelId);
        Assert.Equal("original", config.WeixinSettings().ChannelId);
    }

    [Theory]
    [InlineData("channels: {one: &shared {type: telegram}, two: *shared}")]
    [InlineData("base: &base {enabled: false}\nchannels: {two: {<<: *base}}")]
    [InlineData("channels:\n  two: {enabled: &shared false}\nother: *shared")]
    public void Shared_yaml_requires_the_file_editor(string raw) =>
        Assert.Throws<InvalidDataException>(() => new ChannelDocument(raw).Update("two", new JsonObject { ["enabled"] = true }));

    [Theory]
    [InlineData("    - 'first' # one\n    - second # two\n")]
    [InlineData("      - 'first' # one\n      - second # two\n")]
    public void Appending_a_user_preserves_annotated_lists(string list)
    {
        var original = "channels:\n  weixin:\n    allowedUsers:\n" + list + "    custom: keep\n";
        var edited = new ChannelDocument(original).Update("weixin", new JsonObject
        {
            ["allowedUsers"] = new JsonArray("first", "second", "confirmed"),
            ["enabled"] = true,
        });
        Assert.Contains(list, edited);
        Assert.EndsWith("    custom: keep\n", edited);
        Assert.Equal("confirmed", (string?)new ChannelDocument(edited).Channel("weixin")!["allowedUsers"]![2]);
    }

    [Fact]
    public async Task Confirmation_rechecks_the_selected_weixin_instance_and_preserves_shared_credentials()
    {
        using var temp = new TempDirectory();
        var config = new ModelConfiguration(temp.Path);
        const string raw = "channels:\n  wx:\n    type: weixin\n    token: '${secret:shared}' # keep comment\n    allowedUsers: [first]\n";
        config.Secrets.Store.Create("shared", "original-value", null, null);
        await config.SaveAppAsync(raw);
        var settings = config.WeixinSettings(new JsonObject { ["channelId"] = "wx" });
        var login = new WeixinLoginResult(true, "ok", "new-login-token", "second");
        await config.SaveAppAsync("channels: {wx: {type: telegram}}");
        Assert.Throws<InvalidDataException>(() => config.WeixinSettings(new JsonObject { ["channelId"] = "wx" }));
        await Assert.ThrowsAsync<InvalidDataException>(() => config.SaveWeixinLoginAsync(settings, login, true, true));
        Assert.Equal("telegram", (string?)config.CurrentChannels()["wx"]!["type"]);
        await config.SaveAppAsync(raw);
        var result = await config.SaveWeixinLoginAsync(settings, login, true, true);
        var installed = config.ReadCurrentAppRaw();
        Assert.Contains("# keep comment", installed);
        Assert.DoesNotContain("new-login-token", result.ToJsonString() + installed);
        Assert.Equal("original-value", config.Secrets.Store.Resolve("shared"));
        var wx = config.CurrentChannels()["wx"]!;
        Assert.Equal("second", (string?)wx["allowedUsers"]![1]);
        var reference = (string)wx["token"]!;
        Assert.StartsWith("${secret:", reference);
        Assert.Equal("new-login-token", config.Secrets.Store.Resolve(reference[9..^1]));
    }
}
