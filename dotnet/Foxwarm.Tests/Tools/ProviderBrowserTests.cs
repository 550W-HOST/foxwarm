using System.Diagnostics;
using System.Text.Json.Nodes;
using Foxwarm.Nodes;
using Foxwarm.Tests.Hosted;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;

namespace Foxwarm.Tests;

public sealed class ProviderBrowserTests
{
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Provider_browser_is_discoverable_before_install_and_lives_with_the_channel(bool hosted)
    {
        if (!OperatingSystem.IsLinux() || BrowserHost.FindNode() is null)
            return;
        using var target = new TempDirectory();
        var config = ProviderServiceChannelTests.Configuration(target.Path,
            hosted ? "per-tenant+cli-stdio" : "cli-stdio", 10, Path.Combine(AppContext.BaseDirectory, "Foxwarm.CliNode"));
        var profile = RuntimeCapabilities.File;
        if (hosted)
        {
            var driver = new ExecutableNodeProvider("fixture", config) { TenantId = 42 };
            await driver.DescribeAsync(default);
            var providers = new TenantProviders();
            providers.Drivers.Add("fixture", driver);
            profile = RuntimeCapabilities.Hosted with { Providers = providers };
        }
        var chromium = HostedBrowserLauncher.Chromium;
        await File.WriteAllTextAsync(Path.Combine(target.Path, "browser"), chromium ?? "");
        await using var f = await HostedCapabilityProfileTests.Fixture.Create(profile,
            extraApp: new() { ["nodeProviders"] = new JsonObject { ["fixture"] = config } });
        const string node = "fixture/svc";
        async Task<JsonObject> Call(string name, JsonObject args, CancellationToken token = default) =>
            (await f.Tools.ExecuteAsync(new JsonObject
            {
                ["id"] = Guid.NewGuid().ToString("N"),
                ["name"] = "ctl",
                ["args"] = CtlTestArgs.Unified(new() { ["toolId"] = $"node:{node}/{name}", ["args"] = args }),
            }, token))!.AsObject();

        var search = await f.Call("ctl", CtlTestArgs.Search(new()
        {
            ["query"] = "browser_open", ["nodeId"] = node, ["sources"] = new JsonArray("node"),
        }));
        Assert.Contains("browser_open", (string?)search["output"]);
        Assert.Contains(node, (string?)search["output"]);
        Assert.DoesNotContain(f.Manager.ToolRegistry.ModelDefinitions(), d => d!["name"]!.ToString() == "browser_open");
        Assert.DoesNotContain(f.Manager.ToolRegistry.NodeDefinitions("fixture/plain"), d => d!["name"]!.ToString() == "browser_open");
        await f.Manager.SetAgentRulesAsync("main", JsonNode.Parse("""
            [{"action":"deny","tool":{"source":"node","name":"browser_tabs"},"node":"fixture/svc"}]
            """)!);
        Assert.NotNull((await Call("browser_tabs", new()))["error"]);
        Assert.DoesNotContain(File.ReadLines(Path.Combine(target.Path, "channel.jsonl")),
            line => JsonNode.Parse(line)!["connect"] is not null);
        await f.Manager.SetAgentRulesAsync("main", new JsonArray());
        var missing = await Call("browser_tabs", new());
        Assert.Equal("Install fixture Chromium", (string?)missing["error"]);
        if (chromium is null)
            return;

        // Install without replacing the CLI, the browser host, or its service connection.
        var launcher = Path.Combine(target.Path, "launcher");
        await File.WriteAllTextAsync(launcher, "#!/bin/sh\necho $$ > \"$0.pid\"\nexec \"$FIXTURE_CHROMIUM\" \"$@\"\n");
        File.SetUnixFileMode(launcher, UnixFileMode.UserRead | UnixFileMode.UserExecute);
        var held = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var aborted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var builder = WebApplication.CreateSlimBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        await using var site = builder.Build();
        site.MapGet("/", () => Results.Content(
            "<input id=entry><button onclick='document.title=entry.value'>Go</button>", "text/html"));
        site.MapGet("/stall", async (HttpContext context) =>
        {
            held.TrySetResult();
            using var observe = context.RequestAborted.Register(() => aborted.TrySetResult());
            await aborted.Task.WaitAsync(TimeSpan.FromSeconds(20));
        });
        await site.StartAsync();
        var url = site.Urls.Single();
        var opened = await Call("browser_open", new() { ["url"] = url + "/" });
        Assert.True(opened["tabId"] is not null, opened.ToJsonString());
        var tab = (int)opened["tabId"]!;
        using var browser = Process.GetProcessById(int.Parse(await File.ReadAllTextAsync(launcher + ".pid")));
        Assert.Null((await Call("browser_fill", new() { ["tabId"] = tab, ["selector"] = "#entry", ["text"] = "hello" }))["error"]);
        var clicked = await Call("browser_click", new() { ["tabId"] = tab, ["selector"] = "button" });
        Assert.Equal("hello", (string?)clicked["title"]);
        var shot = await Call("browser_screenshot", new() { ["tabId"] = tab });
        Assert.NotNull(shot["inlineData"]);

        // An incompressible full page would exceed the shared channel's frame limit.
        // The same tab must still answer a viewport capture afterwards.
        if (hosted)
        {
            var draw = await Call("browser_evaluate", new()
            {
                ["tabId"] = tab,
                ["code"] = """
                    (() => {
                      const canvas = document.body.appendChild(document.createElement('canvas'));
                      canvas.width = 1800; canvas.height = 12000;
                      const ctx = canvas.getContext('2d');
                      const row = ctx.createImageData(1800, 1);
                      for (let y = 0; y < canvas.height; y++) {
                        crypto.getRandomValues(row.data);
                        ctx.putImageData(row, 0, y);
                      }
                      return true;
                    })()
                    """,
            });
            Assert.Null(draw["error"]);
            var large = await Call("browser_screenshot", new() { ["tabId"] = tab, ["fullPage"] = true });
            Assert.Contains("32 MiB", (string?)large["error"]);
            Assert.NotNull((await Call("browser_screenshot", new() { ["tabId"] = tab }))["inlineData"]);
        }

        using var cancel = new CancellationTokenSource();
        var pending = Call("browser_open", new() { ["url"] = url + "/stall" }, cancel.Token);
        await held.Task.WaitAsync(TimeSpan.FromSeconds(10));
        cancel.Cancel();
        Assert.Equal("tool_call_cancelled", (string?)(await pending)["code"]);
        // The cancel must reach Chromium, not just abandon Main's wait.
        await aborted.Task.WaitAsync(TimeSpan.FromSeconds(10));
        var tabs = await Call("browser_tabs", new());
        Assert.Equal(tab, (int)Assert.Single(tabs["tabs"]!.AsArray())!["tabId"]!);
        Assert.False(tabs.ContainsKey("__foxwarmResolvedToolPaths"));
        Assert.False(tabs.ContainsKey("__foxwarmExecPlacement"));

        // Killing only the relay closes the CLI's input. The browser must follow it down.
        var relay = File.ReadLines(Path.Combine(target.Path, "channel.jsonl"))
            .Select(line => JsonNode.Parse(line)!).Single(row => row["connect"] is not null);
        using var process = Process.GetProcessById((int)relay["pid"]!);
        process.Kill();
        await browser.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(15));
        var replacement = await Call("browser_open", new() { ["url"] = url + "/" });
        Assert.NotEqual(tab, (int)replacement["tabId"]!);
        Assert.NotNull((await Call("browser_close", new() { ["tabId"] = tab }))["error"]);
        Assert.Equal((int)replacement["tabId"]!,
            (int)Assert.Single((await Call("browser_tabs", new()))["tabs"]!.AsArray())!["tabId"]!);
    }
}
