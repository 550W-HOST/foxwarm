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
        var before = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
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
        Assert.InRange(
            (long)report["convertedAt"]!,
            before,
            DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
        );
        Assert.False(report.AsObject().ContainsKey("exportedAt"));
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
    public async Task Direct_start_uses_Main_defaults_then_first_models_save_seeds_the_template()
    {
        using var temp = new TempDirectory();
        var root = Path.Combine(temp.Path, "data");
        await StandaloneTransfer.ConvertAsync(Golden, root, null);
        var config = new ModelConfiguration(HostPaths.ForDataRoot(root, environment: _ => null));
        Assert.False(File.Exists(config.AppPath));
        Assert.False(File.Exists(Path.Combine(root, "state", "token")));
        var settings = await HttpServerSettings.CaptureAsync(config, root);
        Assert.Equal("0.0.0.0", settings.BindAddress);
        Assert.True(File.Exists(Path.Combine(root, "state", "token")));
        Assert.False(File.Exists(config.AppPath));
        await config.SaveAsync(
            new JsonObject
            {
                ["yaml"] = """
                default: local/wire
                providers:
                  local: {providerType: openai-responses, baseUrl: 'http://localhost', models: [wire]}
                """,
            }
        );
        Assert.Equal(File.ReadAllText(config.AppTemplatePath), File.ReadAllText(config.AppPath));
        Assert.True(config.SessionAutoTitleEnabled);
    }

    private static async Task<string> Refusal(string input, string root)
    {
        using var error = new StringWriter();
        var result = await StandaloneTransfer.RunAsync(
            ["agent", "convert", "--input", input, "--out", root],
            TextWriter.Null,
            error
        );
        Assert.Equal(1, result);
        return error.ToString();
    }

    [Fact]
    public async Task Conversion_resolves_linked_parents_but_rejects_a_link_or_device_as_input()
    {
        if (OperatingSystem.IsWindows())
            return;
        using var temp = new TempDirectory();
        var real = Directory.CreateDirectory(Path.Combine(temp.Path, "real", "nested"));
        var link = Path.Combine(temp.Path, "link");
        Directory.CreateSymbolicLink(link, "real");
        File.Copy(Golden, Path.Combine(real.FullName, "input"));
        var source = Path.Combine(link, "nested", "input");
        var root = Path.Combine(link, "nested", "out");
        File.CreateSymbolicLink(source + ".link", "input");
        Assert.Contains("regular file", await Refusal(source + ".link", root));
        Assert.Contains("regular file", await Refusal("/dev/null", root));
        await StandaloneTransfer.ConvertAsync(source, root, null);
        Assert.True(File.Exists(Path.Combine(real.FullName, "out.report.json")));
    }

    [Fact]
    public async Task CLI_distinguishes_input_errors_from_output_collisions_and_missing_parents()
    {
        using var temp = new TempDirectory();
        var input = Path.Combine(temp.Path, "input");
        var root = Path.Combine(temp.Path, "out");
        Assert.Contains("not found", await Refusal(input, root));
        Assert.Contains("regular file", await Refusal(temp.Path, root));
        File.WriteAllText(input, "other format");
        using (File.Open(input, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
            Assert.Contains("Cannot read", await Refusal(input, root));
        Assert.Contains(".fwagent", await Refusal(input, root));
        Assert.Contains("parent", await Refusal(Golden, Path.Combine(root, "child")));
        File.WriteAllText(root + ".report.json", "existing");
        Assert.Contains("report already exists", await Refusal(Golden, root));
        File.Delete(root + ".report.json");
        Directory.CreateDirectory(root);
        Assert.Contains("already exists", await Refusal(Golden, root));
        Assert.Empty(Directory.GetFileSystemEntries(root));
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
