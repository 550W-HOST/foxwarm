using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed partial class ProviderFileConsumerTests
{
    private const double SlowRequestSeconds = 0.15;
    private const long SlowRequestMs = 150;

    private static long Duration(JsonObject? timing)
    {
        Assert.NotNull(timing);
        var started = timing!["startedAt"]!.GetValue<long>();
        var completed = timing["completedAt"]!.GetValue<long>();
        var duration = timing["durationMs"]!.GetValue<long>();
        Assert.Equal(completed - started, duration);
        return duration;
    }

    [Fact]
    public async Task Provider_call_duration_covers_its_Node_discovery_and_preparation()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await Fixture.Create();
        Success(await f.Manager.SelectNodeAsync(f.Owner, f.Node));
        await f.Seed("notes.txt", "one\ntwo\n"u8.ToArray());
        await File.WriteAllTextAsync(
            Path.Combine(f.Target, "request-delay"),
            SlowRequestSeconds.ToString(System.Globalization.CultureInfo.InvariantCulture)
        );

        // list, stat and read: the discovery is part of the call.
        f.Manager.NodeProviders.ForgetInventories();
        var read = await f.Tools.ExecuteAttributedAsync(
            new JsonObject
            {
                ["id"] = "timed-read",
                ["name"] = "read",
                ["args"] = new JsonObject { ["filePath"] = "notes.txt" },
            },
            default
        );
        Success(read.Response!.AsObject());
        Assert.True(Duration(read.Timing) >= 3 * SlowRequestMs);

        // A prepared exec counts its preparation's discovery too.
        var call = new JsonObject
        {
            ["id"] = "timed-exec",
            ["name"] = "exec",
            ["args"] = new JsonObject { ["command"] = "true" },
        };
        TurnToolExecution exec;
        f.Manager.NodeProviders.ForgetInventories();
        using (f.Tools.UseBatchPlacement(f.Tools.CapturePlacement()))
        {
            var prepared = await f.Tools.PrepareBatchCallAsync(call, default);
            Assert.True(prepared!.PreparationTime >= TimeSpan.FromMilliseconds(SlowRequestMs));
            exec = await f.Tools.ExecuteAttributedAsync(call, default, 0, 1, approved: prepared);
        }
        Success(exec.Response!.AsObject());
        Assert.True(Duration(exec.Timing) >= 4 * SlowRequestMs);

        // A ToolScript subcall's record covers its resolution as well.
        f.Manager.NodeProviders.ForgetInventories();
        var script = await f.Tools.ExecuteAttributedAsync(
            new JsonObject
            {
                ["id"] = "timed-script",
                ["name"] = "run_script",
                ["args"] = new JsonObject
                {
                    ["code"] = "return call_tool('read', {'filePath': 'notes.txt'})",
                },
            },
            default
        );
        Success(script.Response!.AsObject());
        var subcall = Assert.Single(script.ToolScriptSubCalls!.OfType<JsonObject>());
        Assert.True(subcall["durationMs"]!.GetValue<long>() >= 3 * SlowRequestMs);
        Assert.True(Duration(script.Timing) >= subcall["durationMs"]!.GetValue<long>());
    }

    [Fact]
    public async Task Provider_exec_result_states_its_log_size_once()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await Fixture.Create();
        Success(await f.Manager.SelectNodeAsync(f.Owner, f.Node));
        foreach (var (command, expected) in new[] { ("printf hello", "hello"), ("true", "") })
        {
            var (script, requests) = await Counted(
                f,
                () =>
                    f.Call(
                        "run_script",
                        new()
                        {
                            ["code"] = "return call_tool('exec', {'command': '" + command + "'})",
                        }
                    )
            );
            Success(script);
            Assert.Equal(expected, script["result"]!["content"]!.GetValue<string>());
            Assert.False(script["result"]!["truncated"]!.GetValue<bool>());
            var log = requests
                .SkipWhile(value => value != "exec-start")
                .Skip(1)
                .Where(value => value.StartsWith("fs:", StringComparison.Ordinal))
                .ToArray();
            // The display capture and the programmatic content share one stat and one read.
            Assert.Equal(["fs:stat", "fs:read"], log);
        }
    }
}
