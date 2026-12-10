using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed class LiteralRecallTests
{
    private static string Output(JsonObject result) => result["output"]!.GetValue<string>();

    private static JsonObject Args(string query, int limit = 5) =>
        new()
        {
            ["text_query"] = query,
            ["limit"] = limit,
            ["previewLength"] = 4000,
        };

    [Fact]
    public async Task Literal_mode_direct_unified_and_native_script_obey_current_legacy_policy_and_target_scope()
    {
        await using var f = await MainToolScriptTests.Fixture.Create();
        await ForkClearLifecycleTests.AppendAsync(
            f.Owner,
            VectorFixture.Message("script literal evidence")
        );
        // Literal search leaves out rows still in the caller's own active context.
        await RecallNavigationTests.ClearActiveAsync(f.Owner);
        var args = Args("literal");
        var direct = await f.Call("recall", args);
        var unified = await f.Call(
            "ctl",
            CtlTestArgs.Unified(
                new JsonObject { ["toolId"] = "builtin:recall", ["args"] = args.DeepClone() }
            )
        );
        Assert.Equal(Output(direct), Output(unified));
        var script = await f.Call(
            "run_script",
            new JsonObject
            {
                ["code"] =
                    "return call_tool('recall', {'text_query': 'literal', 'previewLength': 4000})",
            }
        );
        Assert.Equal(Output(direct), script["result"]!["output"]!.GetValue<string>());
        await f.Manager.Authorization.InstallAsync(
            Encoding.UTF8.GetBytes(
                """
                version: 1
                defaultAction: deny
                rules:
                - action: allow
                  tool: {source: builtin, name: run_script}
                - action: allow
                  tool: {source: builtin, name: recall}
                  args: {sessionId: {session: {self: true}}}
                """
            ),
            default
        );
        Assert.Contains("script literal evidence", Output(await f.Call("recall", args)));
        args["sessionId"] = "other/main";
        Assert.NotNull((await f.Call("recall", args))["error"]);
    }
}
