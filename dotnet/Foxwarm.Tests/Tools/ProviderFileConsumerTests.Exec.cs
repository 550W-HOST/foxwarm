using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed partial class ProviderFileConsumerTests
{
    private static JsonObject Exec(string command, double timeout = 15) =>
        new() { ["command"] = command, ["timeout"] = timeout };

    private static async Task Until(Func<Task<bool>> check, int milliseconds = 10000)
    {
        var clock = Stopwatch.StartNew();
        while (clock.ElapsedMilliseconds < milliseconds)
        {
            if (await check())
                return;
            await Task.Delay(25);
        }
        Assert.Fail("Owned fixture did not reach the expected state.");
    }

    private static JsonObject[] ExecRecords(string data) =>
        File.Exists(Path.Combine(data, "state", "running-exec.json"))
            ? (
                JsonNode.Parse(File.ReadAllText(Path.Combine(data, "state", "running-exec.json")))![
                    "execs"
                ] as JsonArray
                ?? []
            )
                .OfType<JsonObject>()
                .ToArray()
            : [];

    [Fact]
    public async Task Provider_exec_direct_unified_native_ToolScript_retains_raw_output_exact_cwd_and_real_status()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await Fixture.Create();
        Success(await f.Manager.SelectNodeAsync(f.Owner, f.Node));
        Directory.CreateDirectory(f.FilePath("next  "));
        var value = await f.Call("exec", Exec("printf '  \\n\\tend  '; cd 'next  '; exit 7"));
        Success(value);
        var output = value["output"]!.GetValue<string>();
        Assert.StartsWith("  \n\tend  \n---\nExit code: 7", output);
        Assert.Contains("had no trailing newline", output);
        Assert.DoesNotContain("Duration: unknown", output);
        Assert.Equal(
            "opaque://root/next  ",
            f.Owner.Entry.Snapshot().AuthorityEnvelope["cwd"]!.GetValue<string>()
        );
        Assert.DoesNotContain("/proc/", output);
        var firstOutputReads = (await f.Requests())
            .Where(value =>
                value["operation"]!.GetValue<string>() == "filesystem"
                && value["request"]!["path"]!
                    .GetValue<string>()
                    .StartsWith("opaque://logs/", StringComparison.Ordinal)
            )
            .ToArray();
        Assert.NotEmpty(firstOutputReads);
        Assert.All(firstOutputReads, value => Assert.Null(value["request"]!["context"]!["cwd"]));
        var raw = await f.Call(
            "run_script",
            new JsonObject
            {
                ["code"] =
                    "return call_tool('node:"
                    + f.Node
                    + "/exec', {'command': \"printf ' \\n\\t  '\"})",
            }
        );
        Success(raw);
        Assert.Equal(" \n\t  ", raw["result"]!["content"]!.GetValue<string>());
        Assert.False(raw["result"]!["truncated"]!.GetValue<bool>());
        var requests = (await f.Requests())
            .Where(value => value["operation"]!.GetValue<string>() == "exec-start")
            .ToArray();
        Assert.Equal(2, requests.Length);
        Assert.Equal("opaque://root/next  ", requests[1]["request"]!["cwd"]!.GetValue<string>());
        Assert.All(
            requests,
            request => Assert.Equal("target", request["request"]!["nodeId"]!.GetValue<string>())
        );
        Assert.All(
            requests,
            request =>
                Assert.DoesNotContain(
                    "agent",
                    request["request"]!.AsObject().Select(pair => pair.Key)
                )
        );
        Assert.Empty(ExecRecords(f.Data));
        Assert.False(Directory.Exists(Path.Combine(f.Data, "state", "exec")));
    }
}
