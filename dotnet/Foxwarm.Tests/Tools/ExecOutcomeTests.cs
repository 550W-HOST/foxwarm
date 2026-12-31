using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

// The display facts of an exec beside its text: state, exit code and what only the log holds.
public sealed class ExecOutcomeTests
{
    private static JsonObject Placement(JsonObject outcome) =>
        // Through the peer parser, as a remote Node's report arrives.
        ExecPlacement.Parse(ExecPlacement.Create("/work", "session", "exec", "/logs/exec.log", outcome: outcome))!;

    [Fact]
    public async Task Shortened_output_counts_the_lines_left_in_the_log()
    {
        using var temp = new TempDirectory();
        var path = Path.Combine(temp.Path, "command.log");
        await File.WriteAllLinesAsync(path, Enumerable.Range(1, 4001).Select(row => $"row={row} synthetic output"));
        var entry = new JsonObject { ["id"] = "exec", ["logPath"] = path };
        var outcome = new JsonObject();
        var text = await ExecOutput.Foreground(entry, new JsonObject { ["exitCode"] = 3 }, null, outcome: outcome);
        var placement = Placement(outcome);
        Assert.Equal("completed", (string?)placement["state"]);
        Assert.Equal(3, (long)placement["exitCode"]!);
        Assert.True((bool)placement["outputTruncated"]!);
        Assert.Contains($"[foxwarm: {(long)placement["omittedLines"]!} lines", text);
    }

    [Fact]
    public async Task Stopped_and_background_commands_report_their_own_state()
    {
        using var temp = new TempDirectory();
        var path = Path.Combine(temp.Path, "command.log");
        await File.WriteAllTextAsync(path, "short\n");
        var entry = new JsonObject { ["id"] = "exec", ["logPath"] = path, ["startedAt"] = 1 };
        var background = new JsonObject();
        await ExecOutput.BackgroundOutput(entry, 5, null, false, 5001, outcome: background);
        var running = Placement(background);
        Assert.Equal("background", (string?)running["state"]);
        Assert.False(running.ContainsKey("exitCode"));
        Assert.False(running.ContainsKey("outputTruncated"));

        entry["stopRequestedAt"] = 2;
        var stopped = new JsonObject();
        await ExecOutput.Foreground(entry, new JsonObject { ["exitCode"] = 143 }, null, outcome: stopped);
        Assert.Equal("stopped", (string?)Placement(stopped)["state"]);
    }

    [Fact]
    public void A_node_without_these_facts_reports_none()
    {
        var placement = Placement(new JsonObject { ["exitCode"] = 3 });
        Assert.False(placement.ContainsKey("state"));
        Assert.False(placement.ContainsKey("exitCode"));
    }
}
