using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Foxwarm.ToolScript;
using ScriptFixture = Foxwarm.Tests.MainToolScriptTests.Fixture;

namespace Foxwarm.Tests;

public sealed class ToolScriptHostTests
{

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
        var row = Directory
            .GetFiles(Path.Combine(f.Data, "state", "toolscript-runs"))
            .Select(path => JsonNode.Parse(File.ReadAllText(path))!)
            .Single(record =>
                record["error"]
                    ?.ToString()
                    .Contains("authorization", StringComparison.OrdinalIgnoreCase) == true
            );
        Assert.Equal("failed", row["status"]!.GetValue<string>());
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
            (_, _, _, _) => throw new InvalidOperationException(),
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
