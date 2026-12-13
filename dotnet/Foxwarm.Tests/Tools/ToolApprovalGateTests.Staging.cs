using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using ScriptFixture = Foxwarm.Tests.MainToolScriptTests.Fixture;

namespace Foxwarm.Tests;

// Staged approvals (phase 2): one approval covers the call and its other asking requests, with
// the shortest deadline and the approvers every asking rule admits.
public sealed partial class ToolApprovalGateTests
{
    private const string AskScriptSource = """
        version: 1
        rules:
          - id: confirm-script
            action: ask
            tool: {source: builtin, name: run_script}
            approval: {timeoutSeconds: 600, approvers: [ops, dev]}
          - id: confirm-read
            action: ask
            reason: Reads need a decision.
            tool: {source: node, name: read}
            approval: {timeoutSeconds: 300, approvers: [ops, reader]}
        """;

    private static async Task<JsonObject> ScriptFile(ScriptFixture f)
    {
        await File.WriteAllTextAsync(Path.Combine(f.Work, "job.py"), "return 'ran'");
        return new JsonObject { ["filePath"] = "job.py" };
    }

    private static string[] CheckIds(JsonObject record) =>
        (record["checks"] as JsonArray ?? []).Select(item => item!["id"]!.GetValue<string>()).ToArray();

    [Fact]
    public async Task Script_and_its_source_read_are_approved_together_with_combined_options()
    {
        await using var f = await ScriptFixture.Create();
        await Policy(f.Manager, AskScriptSource);
        var call = Start(f, "call-script", "run_script", await ScriptFile(f));
        var pending = Assert.Single(await PendingAsync(f.Owner));
        Assert.Equal("run_script", pending["tool"]!["name"]!.GetValue<string>());
        Assert.Equal(["source-read"], CheckIds(pending));
        var check = pending["checks"]![0]!;
        Assert.Equal("read", check["tool"]!["name"]!.GetValue<string>());
        Assert.Null(check["tool"]!["invocationName"]);
        Assert.EndsWith("job.py", check["facts"]!["paths"]![0]!["resolved"]!.GetValue<string>());
        // Both rules, once each; the shortest deadline; the approvers both admit.
        Assert.Equal(
            ["confirm-script", "confirm-read"],
            pending["rules"]!.AsArray().Select(rule => rule!["id"]!.GetValue<string>())
        );
        Assert.Equal(300, pending["timeoutSeconds"]!.GetValue<long>());
        Assert.Equal(["ops"], pending["approvers"]!.AsArray().Select(item => item!.GetValue<string>()));
        await f.Manager.DecideToolApprovalAsync(f.Owner, pending["id"]!.GetValue<string>(), true, null, Administrator);
        var response = (await call.WaitAsync(TimeSpan.FromSeconds(30))).Response!.AsObject();
        Assert.Null(response["error"]);
        Assert.Contains("ran", response.ToJsonText());
        Assert.Single(Approvals(f.Owner));
    }

    [Fact]
    public async Task Nested_calls_of_an_approved_script_ask_in_their_own_invocation()
    {
        await using var f = await ScriptFixture.Create();
        await Policy(
            f.Manager,
            AskScriptSource.Replace("name: read}", "name: write}", StringComparison.Ordinal)
        );
        // A file-sourced script: an inline one is self-scoped and never asks.
        await File.WriteAllTextAsync(
            Path.Combine(f.Work, "nested.py"),
            "call_tool('write', {'filePath': 'nested.txt', 'content': 'x'})\nreturn 'done'"
        );
        var call = Start(f, "call-nested", "run_script", new JsonObject { ["filePath"] = "nested.py" });
        var outer = Assert.Single(await PendingAsync(f.Owner));
        Assert.Equal("run_script", outer["tool"]!["name"]!.GetValue<string>());
        // The script's own write is not part of its plan; the outer approval does not list it.
        Assert.Null(outer["checks"]);
        await f.Manager.DecideToolApprovalAsync(f.Owner, outer["id"]!.GetValue<string>(), true, null, Administrator);
        var nested = (await PendingAsync(f.Owner)).Single(record =>
            record["id"]!.GetValue<string>() != outer["id"]!.GetValue<string>()
        );
        Assert.Equal("write", nested["tool"]!["name"]!.GetValue<string>());
        await f.Manager.DecideToolApprovalAsync(f.Owner, nested["id"]!.GetValue<string>(), true, null, Administrator);
        var response = (await call.WaitAsync(TimeSpan.FromSeconds(30))).Response!.AsObject();
        Assert.Null(response["error"]);
        Assert.True(File.Exists(Path.Combine(f.Work, "nested.txt")));
        Assert.Equal(2, Approvals(f.Owner).Length);
    }
}
