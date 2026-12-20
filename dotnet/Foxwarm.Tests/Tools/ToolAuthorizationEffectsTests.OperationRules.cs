using System.Text.Json.Nodes;
using Foxwarm.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

// Operation rules through real dispatch (operation authorization phase 3): self exemption and
// its structural failures, the ToolScript model-request gate, approval staging, explanation,
// denial attribution, command help and the reader marker.
public sealed partial class ToolAuthorizationEffectsTests
{
    private static void RegisterNode(
        SessionManager manager,
        (SessionToolExecutor Tools, WorkspaceTools Files, Foxwarm.McpClient Mcp, ToolRegistry Registry) execution
    )
    {
        var node = NodeToolDefinitions
            .All()
            .OfType<JsonObject>()
            .Single(item => item["name"]!.GetValue<string>() == "node");
        execution.Registry.Register(
            node,
            "builtin",
            false,
            (owner, args, token) => manager.ExecuteNodeToolAsync(owner.Hosted, args, token)
        );
    }

    private static string ScriptError(JsonObject response) =>
        response["error"] switch
        {
            JsonObject error => SessionWait.Text(error["message"]) ?? "",
            JsonNode other => other.ToString(),
            null => "",
        };

    [Fact]
    public async Task Self_calls_pass_valid_deny_layers_and_structural_failures_still_reject()
    {
        using var temp = new TempDirectory();
        await Seed(
            temp.Path,
            new JsonObject { ["rules"] = JsonNode.Parse("""[{"id":"rest","action":"deny"}]""") }
        );
        await using var manager = Manager(temp.Path);
        await manager.LoadAsync();
        var owner = await manager.RequiredAsync("opaque");
        var execution = TimerExecutor(manager, owner, temp.Path);
        await using var mcp = execution.Mcp;
        await Policy(manager, "version: 1\ndefaultAction: deny\nrules: []\n");
        // A fail-closed style layer and a deny default both pass self-scoped calls...
        Assert.Null(Error(await Call(execution.Tools, "list_toolscript_runs", Obj("{}"))));
        Assert.Null(Error(await Call(execution.Tools, "run_script", Obj("""{"code":"return 1"}"""))));
        // ...but not their obligations or nested calls.
        Assert.Equal(
            "tool_authorization_denied",
            Error(await Call(execution.Tools, "run_script", Obj("""{"filePath":"job.py"}""")))
        );
        Assert.Contains(
            "denied",
            ScriptError(
                await Call(
                    execution.Tools,
                    "run_script",
                    Obj("""{"code":"return call_tool('read', {'filePath': 'x'})"}""")
                )
            )
        );
        // An unavailable policy rejects them.
        var policyPath = manager.Authorization.PolicyPath;
        Assert.NotNull(policyPath);
        await File.WriteAllTextAsync(policyPath, "version: 1\nrules: [{op: no.such, action: deny}]\n");
        manager.Authorization.Invalidate();
        Assert.Equal(
            ToolAuthorizationUnavailableException.Code,
            Error(await Call(execution.Tools, "list_toolscript_runs", Obj("{}")))
        );
    }

    [Theory]
    [InlineData("request_model_without_context('hi', model)")]
    [InlineData("request_model([{'role': 'user', 'parts': [{'text': 'hi'}]}], model=model)")]
    public async Task A_version1_ask_on_a_script_asks_once_per_slice_and_a_request_deny_still_applies(
        string request
    )
    {
        using var temp = new TempDirectory();
        await Seed(temp.Path);
        await using var manager = Manager(temp.Path);
        await manager.LoadAsync();
        var owner = await manager.RequiredAsync("opaque");
        var execution = TimerExecutor(manager, owner, temp.Path);
        await using var mcp = execution.Mcp;
        var twice = """{"code":"out = []\nfor model in ['missing', 'missing', 'other']:\n    try:\n        REQUEST\n    except RuntimeError as e:\n        out.append(str(e))\nreturn out"}""".Replace("REQUEST", request);

        await Policy(
            manager,
            "version: 1\nrules:\n- {id: no-other, op: model.request, model: other, action: deny}\n- {id: confirm, tool: {source: builtin, name: run_script}, action: ask}\n"
        );
        var call = Call(execution.Tools, "run_script", Obj(twice));
        var pending = await PendingApprovalAsync(owner);
        await Approve(manager, owner, SessionWait.Text(pending["id"])!);
        var result = await call.WaitAsync(TimeSpan.FromSeconds(30));
        var text = result.ToJsonString();
        Assert.Equal(1, ApprovalCount(owner));
        Assert.Equal(2, System.Text.RegularExpressions.Regex.Matches(text, "Unknown model: missing").Count);
        Assert.Contains(
            "Model request \\u0060other\\u0060 was not sent. Rule \\u0060no-other\\u0060 (#1) in the global policy denied the operation \\u0060model.request\\u0060 (model \\u0060other\\u0060) of \\u0060builtin:run_script\\u0060, called as \\u0060run_script\\u0060.",
            text
        );

        // An operation ask on model.request asks for each request; an outer approval never
        // covers it.
        await Policy(
            manager,
            "version: 1\nrules:\n- {id: confirm-model, op: model.request, action: ask}\n"
        );
        call = Call(execution.Tools, "run_script", Obj("""{"code":"out = []\nfor model in ['missing', 'missing']:\n    try:\n        REQUEST\n    except RuntimeError as e:\n        out.append(str(e))\nreturn out"}""".Replace("REQUEST", request)));
        for (var index = 0; index < 2; index++)
        {
            pending = await PendingApprovalAsync(owner);
            await Approve(manager, owner, SessionWait.Text(pending["id"])!);
        }
        await call.WaitAsync(TimeSpan.FromSeconds(30));
        Assert.Equal(3, ApprovalCount(owner));
    }

    private static async Task<SessionOwner> CreateOperationCallerAsync(SessionManager manager)
    {
        await manager.LoadAsync();
        var owner = await manager.CreateNamedAsync("main", "opaque", null, null);
        await manager.CreateNamedAsync("main", "direct", null, null, parentSessionId: owner.Id);
        return owner;
    }

    [Fact]
    [Trait("Backend", "neutral")]
    public async Task Op_rule_for_another_agent_still_resolves_session_targets_for_the_caller()
    {
        using var temp = new TempDirectory();
        await using var manager = Manager(temp.Path);
        var owner = await CreateOperationCallerAsync(manager);
        // A global operation rule limited to another Agent's caller identity. The caller here
        // has no local rules and matches no rule, yet the operation plan's targetSession must be
        // established for the default to apply.
        await Policy(
            manager,
            "version: 1\nrules:\n- {id: beta-only, agent: beta, session: foreign, op: [session.send, session.view, history.read, session.control], action: allow}\n"
        );
        var calls = new (string Name, JsonObject Args)[]
        {
            ("send_to_session", Obj("""{"sessionId":"direct","message":"hi"}""")),
            ("view_session", Obj("""{"sessionId":"direct"}""")),
            ("recall", Obj("""{"sessionId":"direct","query":"hello"}""")),
            ("session", Obj("""{"action":"status","sessionId":"direct"}""")),
            ("get_archived_messages", Obj("""{"sessionId":"direct"}""")),
            ("stop_session", Obj("""{"sessionId":"direct"}""")),
        };
        foreach (var (name, args) in calls)
        {
            var assessment = await manager.AssessToolAsync(
                owner,
                new ResolvedTool(name, "builtin", name, args),
                null,
                CancellationToken.None
            );
            Assert.Null(assessment.Denied);
            Assert.Equal(ToolAuthorizationEffect.Allow, assessment.Effect);
            Assert.Equal("direct", assessment.Request.SessionTarget?.Id);
        }
    }

    [Fact]
    [Trait("Backend", "neutral")]
    public async Task Op_rule_deny_matching_the_caller_and_a_ghost_target_remain_effective()
    {
        using var temp = new TempDirectory();
        await using var manager = Manager(temp.Path);
        var owner = await CreateOperationCallerAsync(manager);
        await Policy(
            manager,
            "version: 1\nrules:\n- {id: deny-send, agent: main, session: opaque, op: session.send, targetSession: {id: direct}, action: deny}\n"
        );
        var denied = await manager.AssessToolAsync(
            owner,
            new ResolvedTool(
                "send_to_session",
                "builtin",
                "send_to_session",
                Obj("""{"sessionId":"direct","message":"hi"}""")
            ),
            null,
            CancellationToken.None
        );
        Assert.Equal(ToolAuthorizationEffect.Deny, denied.Effect);
        Assert.Null(denied.Denied!.Decision.Unresolved);
        Assert.Equal("deny-send", denied.Denied.Decision.Rule?["id"]?.GetValue<string>());

        await Policy(
            manager,
            "version: 1\nrules:\n- {id: beta-only, agent: beta, session: foreign, op: session.view, action: allow}\n"
        );
        var ghost = await manager.AssessToolAsync(
            owner,
            new ResolvedTool(
                "view_session",
                "builtin",
                "view_session",
                Obj("""{"sessionId":"ghost"}""")
            ),
            null,
            CancellationToken.None
        );
        Assert.Equal(ToolAuthorizationEffect.Deny, ghost.Effect);
        Assert.Null(ghost.Request.SessionTarget);
        Assert.NotNull(ghost.Denied!.Decision.Unresolved);
        // An unresolvable reference leaves the fact absent instead of throwing.
        var unresolvable = await manager.AssessToolAsync(
            owner,
            new ResolvedTool(
                "send_to_session",
                "builtin",
                "send_to_session",
                Obj("""{"sessionId":"<parent>","message":"hi"}""")
            ),
            null,
            CancellationToken.None
        );
        Assert.Equal(ToolAuthorizationEffect.Deny, unresolvable.Effect);
        Assert.NotNull(unresolvable.Denied!.Decision.Unresolved);
    }

    [Fact]
    public async Task Op_rules_decide_real_calls_with_attribution_explain_and_staged_approval()
    {
        using var temp = new TempDirectory();
        await Seed(temp.Path);
        await using var manager = Manager(temp.Path);
        await manager.LoadAsync();
        var owner = await manager.RequiredAsync("opaque");
        var execution = TimerExecutor(manager, owner, temp.Path);
        await using var mcp = execution.Mcp;
        RegisterNode(manager, execution);
        var workspace = Path.Combine(temp.Path, "workspace", "agents", owner.Agent);
        await File.WriteAllTextAsync(Path.Combine(workspace, "job.py"), "return 'ran'");
        await Policy(
            manager,
            "version: 1\nrules:\n- {id: no-select, op: node.select, action: deny}\n- {id: confirm-reads, op: env.read, path: {within: \"${workspace}\"}, action: ask, approval: {timeoutSeconds: 300}}\n"
        );

        // A raw spelling no longer bypasses the deny; the denial names the operation.
        var direct = await Call(execution.Tools, "node", Obj("""{"action":" Select","nodeId":"master"}"""));
        Assert.Equal("tool_authorization_denied", Error(direct));
        Assert.EndsWith(
            "Rule `no-select` (#1) in the global policy denied the operation `node.select` (node `master`) of `builtin:node`, called as `node`.",
            Message(direct)
        );
        // Help narrows to the commands that might be allowed.
        var help = SessionWait.Text((await Call(execution.Tools, "ctl", Obj("""{"command":"node --help"}""")))["output"])!;
        Assert.DoesNotContain("node select", help);
        Assert.Contains("node list", help);
        Assert.True(manager.ToolVisible(owner, "builtin", "node"));
        // Command search lists the same commands as help.
        var search = SessionWait.Text(
            (await Call(execution.Tools, "ctl", Obj("""{"command":"tool search node --limit 50"}""")))["output"]
        )!;
        Assert.Contains("node list", search);
        Assert.DoesNotContain("node select", search);

        // The script file read asks once, at stage A, and the script runs after approval.
        var script = Call(execution.Tools, "run_script", Obj("""{"filePath":"job.py"}"""));
        var pending = await PendingApprovalAsync(owner);
        await Approve(manager, owner, SessionWait.Text(pending["id"])!);
        Assert.Null(Error(await script.WaitAsync(TimeSpan.FromSeconds(30))));
        Assert.Equal(1, ApprovalCount(owner));

        // Explain names op rules per operation and the version-1 winners as whole-call.
        await Policy(
            manager,
            "version: 1\nrules:\n- {id: v1-node, tool: {source: builtin, name: node}, action: allow}\n- {id: no-select, op: node.select, action: deny}\n"
        );
        var explained = (await Call(
                            execution.Tools,
                            "explain_tool_authorization",
                            Obj("""{"probes":[{"sessionId":"self","command":"node select master"}]}""")
                        ));
        var layer = explained["probes"]![0]!["active"]!["layers"]![0]!;
        var operation = layer["operations"]![0]!;
        Assert.Equal("node.select", operation["op"]!.GetValue<string>());
        Assert.Equal("whole-call", operation["rule"]!["ruleKind"]!.GetValue<string>());
        Assert.Equal("v1-node", operation["rule"]!["id"]!.GetValue<string>());
        Assert.Equal("no-select", operation["unreached"]![0]!["id"]!.GetValue<string>());
        Assert.Equal("operation", operation["unreached"]![0]!["ruleKind"]!.GetValue<string>());
    }
}
