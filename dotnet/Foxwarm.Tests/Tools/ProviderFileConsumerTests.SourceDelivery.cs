using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using SkiaSharp;

namespace Foxwarm.Tests;

public sealed partial class ProviderFileConsumerTests
{
    [Fact]
    public async Task Copy_reports_a_provider_conflict_without_writing()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await Fixture.Create();
        await f.Seed("target", [1]);
        await File.WriteAllTextAsync(Path.Combine(f.Work, "source"), "new");
        var result = await f.Call("ctl", new() { ["command"] = $"node copy master source {f.Node} target" });
        Assert.Contains("--overwrite", result.FailureMessage());
        Assert.DoesNotContain(await f.Requests(), call => SessionWait.Text(call["request"]?["operation"]) == "write");
    }

    [Fact]
    public async Task Complete_source_reads_use_captured_target_cwd_not_display_previews_or_Main_path_joining()
    {
        if (!OperatingSystem.IsLinux())
            return; // Independent executable qualification is Linux-only.
        await using var f = await Fixture.Create();
        await f.Manager.SelectNodeAsync(f.Owner, f.Node);
        await f.Owner.UpdateCwdAsync("opaque://root/scripts");
        var source =
            string.Concat(Enumerable.Repeat("# source padding αβγ\n", 60000)) + "return 713\n";
        await f.Seed("scripts/source.py", Encoding.UTF8.GetBytes(source));
        var result = await f.Call("run_script", new JsonObject { ["filePath"] = "source.py" });
        Success(result);
        Assert.Equal("completed", SessionWait.Text(result["status"]));
        Assert.Equal(713, result["result"]!.GetValue<int>());
        var reads = (await f.Requests())
            .Where(call => call["request"]?["operation"]?.GetValue<string>() == "read")
            .ToArray();
        Assert.True(reads.Length > 16);
        Assert.All(
            reads,
            call =>
            {
                Assert.Equal("source.py", call["request"]!["path"]!.GetValue<string>());
                Assert.Equal(
                    "opaque://root/scripts",
                    call["request"]!["context"]!["cwd"]!.GetValue<string>()
                );
                Assert.InRange(call["request"]!["count"]!.GetValue<int>(), 1, 65536);
            }
        );
        Assert.Equal(f.Node, f.Manager.CurrentNode(f.Owner));
        Assert.False(File.Exists(Path.Combine(f.Work, "source.py")));
        var sourceRead = await Assert.ThrowsAsync<Foxwarm.ToolScript.ToolScriptDataLimitException>(
            () =>
                f.Manager.NodeProviders.ReadSourceAsync(
                    f.Node,
                    "source.py",
                    "opaque://root/scripts",
                    default,
                    size => new Foxwarm.ToolScript.ToolScriptDataBudget(1).Charge(size)
                )
        );
        Assert.NotNull(sourceRead);
    }
}
