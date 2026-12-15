using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Transfer;

namespace Foxwarm.Tests;

public sealed class StandaloneTransferTests
{
    internal static string Golden =>
        Path.Combine(AppContext.BaseDirectory, "Transfer", "Fixtures", "v1.fwagent");

    internal static async Task<MainHost> Boot(string root)
    {
        var configuration = new ModelConfiguration(
            HostPaths.ForDataRoot(root, environment: _ => null)
        );
        var settings = (await HttpServerSettings.CaptureAsync(configuration, root)) with
        {
            BindAddress = "127.0.0.1",
            Port = 0,
        };
        var host = await MainHost.CreateAsync([], configuration, settings);
        await host.StartAsync();
        return host;
    }

    [Fact]
    public async Task Converts_to_a_new_bootable_installation_with_a_mapped_alias_and_paused_timer()
    {
        using var temp = new TempDirectory();
        var root = Path.Combine(temp.Path, "destination");
        using var output = new StringWriter();
        using var error = new StringWriter();
        var args = new[]
        {
            "agent",
            "convert",
            "--input",
            Golden,
            "--out",
            root,
            "--import-as",
            "previous",
        };
        Assert.Equal(0, await StandaloneTransfer.RunAsync(args, output, error));
        Assert.Equal(1, await StandaloneTransfer.RunAsync(args, output, error));
        Assert.Equal(
            new byte[] { 0, 255, 13, 10 },
            File.ReadAllBytes(Path.Combine(root, "agents", "previous", "docs", "raw"))
        );
        Assert.True(
            (bool?)
                JsonNode.Parse(File.ReadAllText(Path.Combine(root, "state", "timers.json")))![
                    "timers"
                ]![0]!["paused"]
        );
        Assert.Contains("example", File.ReadAllText(root + ".report.json"));
        await using var target = await Boot(root);
        var owner = await target.Sessions.RequiredAsync("previous/work");
        Assert.Equal(
            "previous/work",
            (string?)target.Sessions.Catalog.Resolve("previous/old")["sessionId"]
        );
        Assert.Contains(
            "Saved.",
            owner.Entry.Snapshot().History.Materialize().Single().ToJsonString()
        );
        Assert.Equal("Work", (string?)target.Sessions.Catalog.Get("previous/work")!["displayName"]);
    }

    [Fact]
    public async Task Offline_report_includes_omitted_names_beyond_the_web_preview()
    {
        using var temp = new TempDirectory();
        var package = Path.Combine(temp.Path, "names.fwagent");
        var root = Path.Combine(temp.Path, "out");
        var notices = Enumerable
            .Range(0, 120)
            .Select(i => new PortableNotice("secret", "key-" + i));
        var bytes = await PortablePackageTests.Encode([PortablePackageTests.Agent, .. notices]);
        await File.WriteAllBytesAsync(package, bytes);
        var plan = await StandaloneTransfer.ConvertAsync(package, root, "previous");
        Assert.Equal(100, plan.Report.Preview.Count);
        var report = JsonNode.Parse(File.ReadAllText(root + ".report.json"))!;
        Assert.Equal(120, (int)report["detailCount"]!);
        Assert.Equal("key-119", (string?)report["details"]![119]!["name"]);
    }

    [Fact]
    public async Task A_late_verification_failure_publishes_neither_report_nor_installation()
    {
        using var temp = new TempDirectory();
        var package = Path.Combine(temp.Path, "corrupt.fwagent");
        var root = Path.Combine(temp.Path, "out");
        var bytes = File.ReadAllBytes(Golden);
        File.WriteAllBytes(package, bytes[..^1]);
        await Assert.ThrowsAsync<InvalidDataException>(() =>
            StandaloneTransfer.ConvertAsync(package, root, "previous")
        );
        Assert.Equal([package], Directory.GetFileSystemEntries(temp.Path));
    }
}
