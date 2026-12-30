using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class ClaudeRuntimeTests
{
    private static async Task WithAdapterPathAsync(Func<Action, Task> run)
    {
        using var temp = new TempDirectory();
        var previous = Environment.GetEnvironmentVariable("PATH");
        var system = Path.Combine(temp.Path, "system");
        var installed = Path.Combine(temp.Path, "installed");
        Directory.CreateDirectory(system);
        Directory.CreateDirectory(installed);
        void Executable(string path)
        {
            File.WriteAllText(path, "#!/bin/sh\nexit 1\n");
            File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserExecute);
        }
        // The test machine may have the adapter installed, so PATH holds only owned files.
        Executable(Path.Combine(system, "setsid"));
        try
        {
            Environment.SetEnvironmentVariable("PATH", system + Path.PathSeparator + installed);
            await run(() => Executable(Path.Combine(installed, "claude-agent-acp")));
        }
        finally
        {
            Environment.SetEnvironmentVariable("PATH", previous);
        }
    }

    private static async Task<JsonObject> CapabilitiesAsync(InboundMcpFixture f)
    {
        using var http = new HttpClient();
        http.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue(
            "Bearer",
            InboundMcpFixture.Admin
        );
        var status = await http.GetFromJsonAsync<JsonObject>(
            new Uri(new Uri(f.Url), "/api/setup/status")
        );
        return status!["capabilities"]!.AsObject();
    }

    private static async Task<string[]> ChoicesAsync(InboundMcpFixture f, SessionOwner owner) =>
        (await f.Manager.SwitchRuntimeAsync(owner, null, false))["choices"]!
            .AsArray()
            .Select(choice => choice!.GetValue<string>())
            .ToArray();

    [Fact]
    public async Task Status_lists_unconfigured_claude_code_only_once_its_adapter_is_installed()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await WithAdapterPathAsync(async install =>
        {
            await using var f = await InboundMcpFixture.CreateAsync(webUiEnabled: true);
            var absent = await CapabilitiesAsync(f);
            Assert.True(absent.ContainsKey("claudeCode"));
            Assert.Null(absent["claudeCode"]);
            Assert.True(absent["localRuntimes"]!.GetValue<bool>());
            Assert.Equal(["foxwarm"], await ChoicesAsync(f, f.Target));

            // An existing Session keeps its name, its launch error and the way back.
            var owner = await f.Manager.CreateNamedAsync(
                "main",
                "claude",
                null,
                null,
                runtime: ExternalRuntimeState.ClaudeCode
            );
            Assert.Equal(
                "claude-code",
                ExternalRuntimeState.RuntimeName(owner.Entry.Snapshot().AuthorityEnvelope)
            );
            var listed = await f.Manager.SwitchRuntimeAsync(owner, null, false);
            Assert.Equal("claude-code", listed["runtime"]!.GetValue<string>());
            Assert.Equal(["foxwarm"], await ChoicesAsync(f, owner));
            await f.Manager.SwitchRuntimeAsync(owner, "foxwarm", false);
            var refused = await Assert.ThrowsAsync<InvalidOperationException>(() =>
                f.Manager.SwitchRuntimeAsync(owner, "claude-code", false)
            );
            Assert.Contains("Claude Code launcher was not found", refused.Message);

            // Installing the adapter is enough; nothing restarts.
            install();
            var present = await CapabilitiesAsync(f);
            Assert.True(present["claudeCode"]!["available"]!.GetValue<bool>());
            Assert.Null(present["claudeCode"]!["reason"]);
            Assert.Equal(["foxwarm", "claude-code"], await ChoicesAsync(f, owner));
            await f.Manager.SwitchRuntimeAsync(owner, "claude-code", false);
        });
    }

    [Theory]
    [InlineData("{}", "launcher was not found")]
    [InlineData("{\"adapter\":\"/nonexistent/claude-agent-acp\"}", "launcher was not found")]
    [InlineData("{\"executable\":\"/opt/claude-wrapper\"}", "set claudeCode.adapter")]
    public async Task Status_lists_configured_but_unavailable_claude_code_with_its_reason(
        string block,
        string reason
    )
    {
        if (!OperatingSystem.IsLinux())
            return;
        await WithAdapterPathAsync(async _ =>
        {
            var app = InboundMcpFixture.App();
            app["claudeCode"] = JsonNode.Parse(block);
            await using var f = await InboundMcpFixture.CreateAsync(
                appConfiguration: app,
                webUiEnabled: true
            );
            var claude = (await CapabilitiesAsync(f))["claudeCode"]!;
            Assert.False(claude["available"]!.GetValue<bool>());
            Assert.Contains(reason, claude["reason"]!.GetValue<string>());
            Assert.Equal(["foxwarm"], await ChoicesAsync(f, f.Target));
        });
    }
}
