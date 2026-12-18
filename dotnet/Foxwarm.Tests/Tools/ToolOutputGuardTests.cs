using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed class ToolOutputGuardTests
{
    private static Task<JsonNode?> Guard(JsonNode? response, string workspace) =>
        ToolOutputGuard.GuardAsync(
            response,
            text => ToolOutputGuard.SaveLocalAsync(text, workspace)
        );

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Whole_response_stage_saves_original_envelope_with_or_without_an_output_stage(
        bool largeOutput
    )
    {
        using var temp = new TempDirectory();
        var response = new JsonObject
        {
            ["output"] = largeOutput ? new string('x', 50_000) : "small output",
            ["data"] = new JsonArray(new JsonObject { ["value"] = new string('y', 50_000) }),
            ["runId"] = "retained-run",
            ["resultId"] = "not-in-summary",
            ["error"] = null,
        };
        var original = ToolResponseFormatting.Format(response);
        var guarded = (await Guard(response, temp.Path))!.AsObject();
        Assert.Null(guarded["error"]);
        Assert.True(guarded.ContainsKey("error"));
        Assert.Null(guarded["data"]);
        Assert.Null(guarded["resultId"]);
        Assert.Equal("retained-run", guarded["runId"]!.GetValue<string>());
        Assert.True(ToolResponseFormatting.Format(guarded).Length <= 40_000);
        Assert.Equal(
            original,
            await File.ReadAllTextAsync(guarded["outputFullPath"]!.GetValue<string>())
        );
        var files = Directory.GetFiles(Path.Combine(temp.Path, ".temp", "tool-output"));
        Assert.Equal(largeOutput ? 2 : 1, files.Length);
        if (largeOutput)
            Assert.Contains(
                files,
                file => File.ReadAllText(file) == response["output"]!.GetValue<string>()
            );
    }

    [Theory]
    [InlineData(100, 240, true)]
    [InlineData(10, 1700, false)]
    public async Task LF_exec_display_keeps_the_native_CRLF_log_without_spilling_a_duplicate(
        int width,
        int lines,
        bool shortened
    )
    {
        using var temp = new TempDirectory();
        var path = Path.Combine(temp.Path, "command.log");
        var content = string.Concat(Enumerable.Repeat(new string('a', width) + "\r\n", lines));
        await File.WriteAllTextAsync(path, content);
        var entry = new JsonObject { ["id"] = "exec", ["logPath"] = path };
        var status = new JsonObject { ["exitCode"] = 0, ["durationMs"] = 1 };
        var output = await ExecOutput.Foreground(entry, status, null);
        Assert.Equal(shortened, output.Contains("[foxwarm: ", StringComparison.Ordinal));
        Assert.DoesNotContain('\r', output);
        var response = new JsonObject
        {
            ["status"] = "completed",
            ["result"] = await ExecOutput.Result(entry, status, output, programmatic: true),
        };

        var guarded = await ToolOutputGuard.GuardAsync(
            response,
            _ => throw new Xunit.Sdk.XunitException("The displayed excerpt fits the output guard."),
            toolScriptExecution: true
        );
        Assert.Equal(content, guarded!["result"]!["content"]!.GetValue<string>());
        Assert.Equal(output, guarded["result"]!["output"]!.GetValue<string>());
    }

    [Fact]
    public async Task Failed_second_save_does_not_advertise_first_stage_file_as_the_complete_response()
    {
        using var temp = new TempDirectory();
        var response = new JsonObject
        {
            ["output"] = new string('x', 50_000),
            ["data"] = new string('y', 50_000),
        };
        var saves = 0;
        var guarded = (
            await ToolOutputGuard.GuardAsync(
                response,
                text =>
                    ++saves == 1
                        ? ToolOutputGuard.SaveLocalAsync(text, temp.Path)
                        : Task.FromException<ToolOutputGuard.SavedOutput>(
                            new IOException("second save failed")
                        )
            )
        )!;
        Assert.Equal(2, saves);
        Assert.Null(guarded["error"]);
        Assert.Null(guarded["outputFullPath"]);
        Assert.NotNull(guarded["toolOutputGuardError"]);
        Assert.Contains("second save failed", guarded["output"]!.GetValue<string>());
    }
}
