using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

// The read-only preset on master: what its sentences in New agent promise, through direct calls,
// ctl forms and the calls of a skill script.
public sealed partial class SkillAccessTests
{
    [Fact]
    public async Task The_read_only_template_reads_on_master_and_refuses_everything_that_changes_something()
    {
        await using var host = await Host.Create();
        var f = host.F;
        host.Write("probe");
        await File.WriteAllTextAsync(Path.Combine(f.Work, "notes.txt"), "readable");
        // The installation's state directory lies beside the Agents directory.
        var state = Path.Combine(Path.GetDirectoryName(f.Work)!, "state");
        Directory.CreateDirectory(state);
        await File.WriteAllTextAsync(Path.Combine(state, "models.yaml"), "synthetic");
        File.CreateSymbolicLink(
            Path.Combine(f.Work, "linked.yaml"),
            Path.Combine(state, "models.yaml")
        );

        await f.Manager.CreateAgentAsync("reader", createMainSession: false);
        await f.Manager.SetAgentRulesAsync("reader", TemplateRules("read-only"));
        var reader = await f.Manager.CreateNamedAsync(
            "reader",
            "s",
            null,
            null,
            parentSessionId: f.Owner.Id
        );

        var probes = new (string Tool, JsonObject Args, string Decision)[]
        {
            (
                "node:master/read",
                new() { ["filePath"] = Path.Combine(f.Work, "notes.txt") },
                "allow"
            ),
            (
                "node:master/read",
                new() { ["filePath"] = Path.Combine(state, "models.yaml") },
                "deny"
            ),
            (
                "node:master/read",
                new() { ["filePath"] = Path.Combine(f.Work, "linked.yaml") },
                "deny"
            ),
            ("node:master/read", new() { ["filePath"] = state }, "deny"),
            ("node:master/exec", new() { ["command"] = "pwd" }, "deny"),
            ("node:master/write", new() { ["filePath"] = "x", ["content"] = "x" }, "deny"),
            (
                "node:master/edit",
                new()
                {
                    ["filePath"] = "x",
                    ["oldText"] = "a",
                    ["newText"] = "b",
                },
                "deny"
            ),
            // A script itself changes nothing; each call it makes is checked, below.
            ("builtin:run_script", new() { ["code"] = "return 1" }, "allow"),
            (
                "builtin:write_memory",
                new() { ["filePath"] = "MEMORY.md", ["content"] = "x" },
                "deny"
            ),
            ("builtin:recall", new() { ["sessionId"] = reader.Id, ["text_query"] = "x" }, "allow"),
            ("builtin:recall", new() { ["sessionId"] = f.Owner.Id, ["text_query"] = "x" }, "deny"),
            ("builtin:skill", new() { ["action"] = "load", ["skillName"] = "probe" }, "allow"),
            (
                "builtin:skill",
                new()
                {
                    ["action"] = "copy",
                    ["skillName"] = "probe",
                    ["targetPath"] = "x",
                },
                "deny"
            ),
            ("builtin:run_skill", new() { ["skillName"] = "probe" }, "allow"),
            ("builtin:run_skill", new() { ["skillName"] = "advisor" }, "deny"),
            (
                "builtin:send_to_session",
                new() { ["sessionId"] = f.Owner.Id, ["message"] = "done" },
                "allow"
            ),
            (
                "builtin:send_to_session",
                new() { ["sessionId"] = "main", ["message"] = "hi" },
                "deny"
            ),
            ("builtin:task", new() { ["action"] = "list", ["scope"] = "owned" }, "allow"),
            ("builtin:task", new() { ["action"] = "list", ["scope"] = "all" }, "deny"),
            ("builtin:set_config", new() { ["target"] = "tool-rules", ["filePath"] = "x" }, "deny"),
            (
                "builtin:set_agent_rules",
                new() { ["agentName"] = "reader", ["rules"] = new JsonArray() },
                "deny"
            ),
            ("builtin:create_child_session", new() { ["suffix"] = "x" }, "deny"),
        };
        var explained = await f.Manager.ExplainToolAuthorizationAsync(
            f.Owner,
            new WorkspaceTools(f.Work),
            new()
            {
                ["compact"] = true,
                ["probes"] = new JsonArray(
                    probes
                        .Select(probe =>
                            (JsonNode)
                                new JsonObject
                                {
                                    ["sessionId"] = reader.Id,
                                    ["toolId"] = probe.Tool,
                                    ["args"] = probe.Args.DeepClone(),
                                }
                        )
                        .ToArray()
                ),
            },
            default
        );
        Assert.True(explained["probes"] is JsonArray, explained.ToJsonString());
        Assert.Equal(
            probes.Select(probe => $"{probe.Tool} {probe.Args.ToJsonString()} {probe.Decision}"),
            probes.Zip(
                explained["probes"]!.AsArray(),
                (probe, row) =>
                    $"{probe.Tool} {probe.Args.ToJsonString()} {(string?)row!["decision"] ?? row.ToJsonString()}"
            )
        );

        // ctl resolves to the same tools.
        Assert.Null(
            (
                await host.Ctl(reader, $"history recall --text-query x --session-id {reader.Id}")
            ).FailureCode()
        );
        Assert.Contains("# probe", Output(await host.Ctl(reader, "skill load probe")));
        Assert.Equal(
            "tool_authorization_denied",
            (await host.Ctl(reader, "skill copy probe out")).FailureCode()
        );

        // A script's own calls pass the same rules.
        host.Write("nested");
        var code = $$"""
            out = [call_tool("read", {"filePath": "{{Path.Combine(f.Work, "notes.txt")}}"})]
            for name, args in [("read", {"filePath": "{{Path.Combine(
                state,
                "models.yaml"
            )}}"}), ("exec", {"command": "touch escaped"}), ("write", {"filePath": "escaped", "content": "x"})]:
                try:
                    call_tool(name, args)
                    out.append("allowed " + name)
                except Exception as error:
                    out.append("denied" if "no-foxwarm-state" in str(error) or "deny-everything-else" in str(error) else "allowed " + str(error))
            return out
            """;
        Put(Path.Combine(host.Skills.Path, "nested"), "scripts/run.py", code);
        var script = await host.Tools(reader)
            .ExecuteAsync(
                new JsonObject
                {
                    ["id"] = "nested",
                    ["name"] = "run_script",
                    ["args"] = new JsonObject { ["code"] = code, ["summary"] = "nested" },
                },
                default
            );
        foreach (
            var nested in new[]
            {
                script!.ToJsonString(),
                (await host.Ctl(reader, "skill run nested")).ToJsonString(),
            }
        )
        {
            Assert.Contains("readable", nested);
            Assert.DoesNotContain("allowed ", nested);
            Assert.DoesNotContain("synthetic", nested);
        }
        Assert.False(File.Exists(Path.Combine(f.Work, "escaped")));
    }
}
