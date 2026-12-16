using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Transfer;
using static Foxwarm.Tests.PortablePackageTests;

namespace Foxwarm.Tests;

public sealed class StandaloneTransferTests
{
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
            "restored",
        };
        Assert.Equal(0, await StandaloneTransfer.RunAsync(args, output, error));
        Assert.Equal(1, await StandaloneTransfer.RunAsync(args, output, error));
        Assert.Equal(
            new byte[] { 0, 255, 13, 10 },
            File.ReadAllBytes(Path.Combine(root, "agents", "restored", "docs", "raw"))
        );
        Assert.True(
            (bool?)
                JsonNode.Parse(File.ReadAllText(Path.Combine(root, "state", "timers.json")))![
                    "timers"
                ]![0]!["paused"]
        );
        var report = JsonNode.Parse(File.ReadAllText(root + ".report.json"))!;
        Assert.Equal("previous", (string?)report["sourceAgent"]);
        Assert.Equal("restored", (string?)report["importAs"]);
        Assert.Equal(3, (int)report["totals"]!["remap"]!);
        await using var target = await Boot(root);
        var owner = await target.Sessions.RequiredAsync("restored/work");
        Assert.Equal(
            "restored/work",
            (string?)target.Sessions.Catalog.Resolve("restored/old")["sessionId"]
        );
        Assert.Contains(
            "Saved.",
            owner.Entry.Snapshot().History.Materialize().Single().ToJsonString()
        );
        var additional = await target.Sessions.RequiredAsync("restored/additional");
        Assert.Empty(additional.Entry.Snapshot().History.Materialize());
        Assert.Equal("Work", (string?)target.Sessions.Catalog.Get("restored/work")!["displayName"]);
    }

    [Fact]
    public async Task Offline_report_includes_every_omitted_name()
    {
        using var temp = new TempDirectory();
        var package = Path.Combine(temp.Path, "names.fwagent");
        var root = Path.Combine(temp.Path, "out");
        var notices = Enumerable
            .Range(0, 120)
            .Select(i => new PortableNotice("secret", "key-" + i));
        var bytes = Encode([Agent, .. notices]);
        await File.WriteAllBytesAsync(package, bytes);
        await StandaloneTransfer.ConvertAsync(package, root, "restored");
        var report = JsonNode.Parse(File.ReadAllText(root + ".report.json"))!;
        Assert.Equal(120, (int)report["detailCount"]!);
        Assert.Equal("key-119", (string?)report["details"]![119]!["name"]);
    }

    [Fact]
    public async Task Conversion_refuses_an_unnamed_main_and_an_existing_report()
    {
        using var temp = new TempDirectory();
        var package = Path.Combine(temp.Path, "main.fwagent");
        var root = Path.Combine(temp.Path, "new");
        File.WriteAllBytes(package, Encode([Agent]));
        await Assert.ThrowsAsync<InvalidDataException>(() =>
            StandaloneTransfer.ConvertAsync(package, root, null)
        );
        Assert.Equal([package], Directory.GetFileSystemEntries(temp.Path));
        File.WriteAllText(root + ".report.json", "existing");
        await Assert.ThrowsAsync<IOException>(() =>
            StandaloneTransfer.ConvertAsync(package, root, "restored")
        );
        Assert.False(Directory.Exists(root));
        Assert.Equal("existing", File.ReadAllText(root + ".report.json"));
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
