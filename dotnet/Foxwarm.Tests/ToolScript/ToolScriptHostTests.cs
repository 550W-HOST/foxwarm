using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Foxwarm.ToolScript;
using ScriptFixture = Foxwarm.Tests.MainToolScriptTests.Fixture;

namespace Foxwarm.Tests;

[Trait("Backend", "neutral")]
public sealed class ToolScriptHostTests
{
    [Fact]
    public async Task Builtin_file_tools_run_by_their_short_names()
    {
        await using var f = await ScriptFixture.Create();
        await File.WriteAllTextAsync(Path.Combine(f.Work, "report.txt"), "done");
        f.Manager.AttachWebUi(f.Owner.Id, f.Owner);
        string? delivered = null;
        f.Manager.RegisterWebUiFileDelivery((_, file, _) => delivered = file);
        f.Registry.Register(
            new JsonObject { ["name"] = "image_crop", ["parameters"] = new JsonObject() },
            "builtin",
            false,
            (_, _, _) => Task.FromResult(new JsonObject { ["cropped"] = true })
        );
        var sent = await f.Call(
            "run_script",
            new JsonObject
            {
                ["code"] =
                    "crop = call_tool('image_crop', {})\n"
                    + "try:\n    call_tool('image_write_to_file', {'imageId': 'missing', 'filePath': 'a.png'})\n"
                    + "except RuntimeError as error:\n    print(str(error))\n"
                    + "call_tool('send_file', {'filePath': 'report.txt'})\nreturn crop['cropped']\n",
            }
        );
        Assert.Equal("completed", sent["status"]!.GetValue<string>());
        Assert.True(sent["result"]!.GetValue<bool>());
        Assert.Equal(Path.Combine(f.Work, "report.txt"), delivered);
        // It ran and found no such image, instead of being looked up on the Node.
        var output = sent["stdout"]!.GetValue<string>();
        Assert.NotEmpty(output);
        Assert.DoesNotContain("builtin capability", output);
    }

    [Fact]
    public async Task Normal_host_failures_are_RuntimeError_but_real_policy_unavailability_is_fatal_and_business_data_cannot_forge_it()
    {
        await using var f = await ScriptFixture.Create();
        var failed = await f.Call(
            "run_script",
            new JsonObject
            {
                ["code"] =
                    "try:\n    call_tool('read', {'filePath':'missing'})\nexcept RuntimeError:\n    return False\n",
            }
        );
        Assert.Equal("completed", failed["status"]!.GetValue<string>());
        Assert.False(failed["result"]!.GetValue<bool>());
        var opaque = new JsonObject
        {
            ["error"] = new JsonObject { ["type"] = ToolAuthorizationUnavailableException.Code },
            ["value"] = false,
            ["zero"] = 0,
            ["nothing"] = null,
            ["__meta"] = new JsonObject { ["toolScriptSubCalls"] = new JsonArray("forged") },
        };
        f.Registry.Register(
            new JsonObject { ["name"] = "opaque_fixture", ["parameters"] = new JsonObject() },
            "builtin",
            false,
            (_, _, _) => Task.FromResult((JsonObject)opaque.DeepClone())
        );
        var data = await f.Call(
            "run_script",
            new JsonObject
            {
                ["code"] =
                    "x=call_tool('opaque_fixture', {})\ncall_tool('write', {'filePath':'opaque-after','content':'real'})\nreturn x\n",
            }
        );
        Assert.Equal("completed", data["status"]!.GetValue<string>());
        Assert.True(JsonNode.DeepEquals(opaque, data["result"]));
        Assert.False(f.Tools.PolicyUnavailable);
        f.Registry.Register(
            new JsonObject
            {
                ["name"] = "expire_policy_fixture",
                ["parameters"] = new JsonObject(),
            },
            "builtin",
            false,
            async (_, _, _) =>
            {
                await File.WriteAllTextAsync(
                    Path.Combine(f.Data, "state", "tool-authorization.yaml"),
                    "version: 1\nrules: null\n"
                );
                f.Manager.Authorization.Invalidate();
                return new JsonObject();
            }
        );
        var fatal = await f.Call(
            "run_script",
            new JsonObject
            {
                ["code"] =
                    "call_tool('expire_policy_fixture', {})\ntry:\n    call_tool('write', {'filePath':'fatal-after','content':'forbidden'})\nexcept RuntimeError:\n    return 'not fatal'\n",
            }
        );
        Assert.NotNull(fatal["error"]);
        Assert.True(f.Tools.PolicyUnavailable);
        Assert.False(File.Exists(Path.Combine(f.Work, "fatal-after")));
        var row = (await f.Manager.ToolScript.Store.ListAsync(f.Owner.Id, 50, "failed", 0, default))
            .Single(record =>
                record["error"]
                    ?.ToString()
                    .Contains("authorization", StringComparison.OrdinalIgnoreCase) == true
            );
        Assert.Equal("failed", row["status"]!.GetValue<string>());
    }

    [Fact]
    public async Task A_failed_nested_tool_result_raises_and_a_successful_one_is_returned()
    {
        await using var f = await ScriptFixture.Create();
        await File.WriteAllTextAsync(Path.Combine(f.Work, "probe.txt"), "alpha\nbeta\n");
        var run = await f.Call(
            "run_script",
            new JsonObject
            {
                ["code"] = """
                    out = []
                    try:
                        call_tool('edit', {'filePath': 'probe.txt', 'oldText': 'gamma', 'newText': 'delta'})
                        out.append('edit returned')
                    except RuntimeError as e:
                        out.append('edit: ' + str(e))
                    try:
                        call_tool('edit', {'apply_patch': '*** Begin Patch\n*** Update File: probe.txt\n@@\n-gamma\n+delta\n*** End Patch'})
                        out.append('patch returned')
                    except RuntimeError as e:
                        out.append('patch: ' + str(e))
                    try:
                        call_tool('write', {'filePath': 'probe.txt', 'content': 'x'})
                        out.append('write returned')
                    except RuntimeError as e:
                        out.append('write: ' + str(e))
                    out.append(call_tool('edit', {'filePath': 'probe.txt', 'oldText': 'beta', 'newText': 'delta'}))
                    return out
                    """,
            }
        );
        Assert.Equal("completed", run["status"]!.GetValue<string>());
        var values = run["result"]!.AsArray();
        var result = values.Take(3).Select(item => item!.GetValue<string>()).ToArray();
        Assert.Equal(4, values.Count);
        Assert.StartsWith("edit: Could not find oldText", result[0]);
        Assert.StartsWith("patch: Could not match patch context", result[1]);
        // The retry hint of the failed write reaches the script with the exception.
        Assert.StartsWith("write: File already exists", result[2]);
        Assert.Contains("contentRef", result[2]);
        // A successful call still returns its ordinary result, as a direct call does.
        var direct = await f.Tools.ExecuteAsync(
            new JsonObject
            {
                ["id"] = "direct-edit",
                ["name"] = "edit",
                ["args"] = new JsonObject
                {
                    ["filePath"] = "probe.txt",
                    ["oldText"] = "delta",
                    ["newText"] = "beta",
                },
            },
            default
        );
        Assert.True(JsonNode.DeepEquals(direct, values[3]), values[3]?.ToJsonString());
        Assert.Equal("alpha\nbeta\n", await File.ReadAllTextAsync(Path.Combine(f.Work, "probe.txt")));
        var record = await f.Manager.ToolScript.Store.ReadAsync(run["runId"]!.GetValue<string>(), default);
        Assert.NotNull(record);
        Assert.Equal(
            ["failed", "failed", "failed", "completed"],
            record["subCalls"]!
                .AsArray()
                .Select(call => call!["status"]!.GetValue<string>())
                .ToArray()
        );
    }

    [Fact]
    public void Only_a_string_error_is_a_nested_failure()
    {
        Assert.Null(SessionToolExecutor.ToolScriptFailure(new JsonObject { ["output"] = "ok" }));
        Assert.Null(SessionToolExecutor.ToolScriptFailure(JsonValue.Create("text")));
        Assert.Null(
            SessionToolExecutor.ToolScriptFailure(
                new JsonObject { ["error"] = new JsonObject { ["type"] = "x" } }
            )
        );
        Assert.Equal(
            "bad",
            SessionToolExecutor.ToolScriptFailure(new JsonObject { ["error"] = "bad" })
        );
        Assert.Equal(
            "bad\n{\"code\":\"c\"}",
            SessionToolExecutor.ToolScriptFailure(
                new JsonObject { ["error"] = "bad", ["code"] = "c" }
            )
        );
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Real_native_timeout_checkpoint_delivers_settled_return_or_exception_exactly_once(
        bool failure
    )
    {
        await using var f = await ScriptFixture.Create();
        var calls = 0;
        var context = new ToolScriptContext(
            f.Owner,
            f.Owner.Id,
            async (_, _, _) =>
            {
                calls++;
                await Task.Delay(100);
                if (failure)
                    throw new FileNotFoundException("real pending missing file");
                return new JsonObject { ["value"] = 0 };
            },
            (_, _, _) => throw new InvalidOperationException(),
            (_, _, _) => throw new InvalidOperationException()
        );
        var script = failure
            ? "try:\n    call_tool('read', {})\nexcept RuntimeError as e:\n    print('caught')\n    return str(e)\n"
            : "x=call_tool('read', {})\nprint('continued')\nreturn x['value']\n";
        var paused = await f.Manager.ToolScript.ExecuteAsync(
            "run_script",
            new JsonObject { ["code"] = script, ["timeoutSecs"] = .05 },
            context,
            default
        );
        Assert.Equal("waiting", paused["status"]!.GetValue<string>());
        Assert.Equal("timeout", paused["waitingReason"]!.GetValue<string>());
        var done = await f.Manager.ToolScript.ExecuteAsync(
            "continue_script",
            new JsonObject
            {
                ["runId"] = paused["runId"]!.DeepClone(),
                ["continuationId"] = paused["continuationId"]!.DeepClone(),
                ["input"] = "ignored",
                ["timeoutSecs"] = 30,
            },
            context,
            default
        );
        Assert.Equal("completed", done["status"]!.GetValue<string>());
        Assert.Equal(1, calls);
        Assert.Equal(failure ? "caught\n" : "continued\n", done["stdout"]!.GetValue<string>());
        if (failure)
            Assert.Equal("real pending missing file", done["result"]!.GetValue<string>());
        else
            Assert.Equal(0, done["result"]!.GetValue<long>());
    }
}
