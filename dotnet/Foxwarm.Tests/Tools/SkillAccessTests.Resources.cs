using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Foxwarm.ToolScript;

namespace Foxwarm.Tests;

// `skill load <name> <path>`: resources are read through the skill subsystem, contained like the
// run entry, formatted like `read`, and authorized by the `skill` rule alone.
public sealed partial class SkillAccessTests
{

    private static string Put(string directory, string relative, string content = "body\n")
    {
        var path = Path.Combine(directory, relative);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, content);
        return path;
    }

    private static string Output(JsonObject result) =>
        SessionWait.Text(result["output"]) ?? throw new Xunit.Sdk.XunitException(result.ToJsonString());

    private static string Error(JsonObject result) =>
        SessionWait.Text(result["error"]) ?? throw new Xunit.Sdk.XunitException(result.ToJsonString());

    [Theory]
    [InlineData("skill load demo")]
    [InlineData("skill load demo references/guide.md")]
    [InlineData("skill copy demo copied")]
    [InlineData("skill run demo")]
    public async Task Invalid_frontmatter_is_a_tool_error_naming_the_file_and_line(string command)
    {
        await using var host = await Host.Create();
        var demo = host.Write("demo");
        Put(demo, "references/guide.md", "guide\n");
        Put(demo, "SKILL.md", "---\nname: demo\ndescription: Devices (`mcp:phone`): control\n---\nbody\n");
        var owner = await host.Agent("reader", null);

        Assert.StartsWith(
            "Invalid YAML frontmatter in SKILL.md of skill 'demo', line 3:",
            Error(await host.Ctl(owner, command))
        );
    }

    [Fact]
    public async Task Resource_paths_are_contained_and_every_refusal_reads_the_same()
    {
        await using var host = await Host.Create();
        var demo = host.Write("demo");
        Put(demo, "references/guide.md", "guide\n");
        Put(demo, ".git/config", "[remote] url = https://token@example.invalid/x\n");
        Put(demo, "node_modules/pkg/index.js");
        Put(demo, "build/out.txt");
        Put(demo, "nested/SKILL.md", "---\ndescription: nested\n---\n");
        Put(demo, "nested/notes.md", "nested notes\n");
        var outside = Put(host.F.Work, "outside.txt", "outside\n");
        File.CreateSymbolicLink(Path.Combine(demo, "linked.txt"), outside);
        Directory.CreateDirectory(Path.Combine(host.F.Work, "outside-dir"));
        Put(host.F.Work, "outside-dir/x.md");
        Directory.CreateDirectory(Path.Combine(demo, "empty"));
        Directory.CreateSymbolicLink(Path.Combine(demo, "linked-dir"), Path.Combine(host.F.Work, "outside-dir"));
        for (var index = 0; index < 205; index++)
            Put(demo, $"many/{index:000}.txt", $"file {index}\n");
        var owner = await host.Agent("reader", null);
        foreach (
            var path in new[]
            {
                "../demo/SKILL.md",
                "references/../references/guide.md",
                "./references/guide.md",
                outside,
                "references\\guide.md",
                "c:references/guide.md",
                "references//guide.md",
                "linked.txt",
                "linked-dir/x.md",
                "linked-dir/",
                ".git/config",
                "node_modules/pkg/index.js",
                "build/out.txt",
                "missing.md",
                "references/guide.md/",
                "empty",
                "",
            }
        )
        {
            var result = await host.Ctl(
                owner,
                "skill load demo @path",
                new JsonObject { ["path"] = path }
            );
            Assert.Equal($"`{path}` is not a resource of skill `demo`.", Error(result));
        }
        // A nested skill's files are resources of the parent, and the listing cap limits only the listing.
        Assert.Contains("nested notes", Output(await host.Ctl(owner, "skill load demo nested/notes.md")));
        Assert.Contains("file 204", Output(await host.Ctl(owner, "skill load demo many/204.txt")));
        var guide = Output(await host.Ctl(owner, "skill load demo references/guide.md"));
        Assert.StartsWith("FILE: demo/references/guide.md\nguide\n", guide);
        Assert.DoesNotContain(demo, guide);
    }

    [Fact]
    public async Task A_template_restricted_worker_reads_global_resources_without_a_master_read()
    {
        await using var host = await Host.Create();
        var demo = host.Write("demo");
        Put(demo, "references/guide.md", "guide body\n");
        var worker = await host.Agent("worker", RestrictedWorkerRules());
        Assert.Contains(
            "guide body",
            Output(await host.Ctl(worker, "skill load demo references/guide.md"))
        );
        Assert.Contains("- references/guide.md", Output(await host.Ctl(worker, "skill load demo references")));
        // The same file is out of reach of `read` on master.
        Assert.Equal("master", host.F.Manager.CurrentNode(worker));
        var read = (
            await host.Tools(worker)
                .ExecuteAsync(
                    new JsonObject
                    {
                        ["id"] = "read",
                        ["name"] = "read",
                        ["args"] = new JsonObject { ["filePath"] = Path.Combine(demo, "references", "guide.md") },
                    },
                    default
                )
        )!.AsObject();
        Assert.Equal("tool_authorization_denied", read.FailureCode());
        Assert.Contains("no-master", read.ToJsonString());
        // A path rule on the skill tool can withhold resources while keeping SKILL.md.
        var textOnly = RestrictedWorkerRules();
        textOnly.Insert(
            0,
            JsonNode.Parse(
                """{"id":"text-only","tool":{"source":"builtin","name":"skill"},"args":{"path":{"exists":true}},"action":"deny"}"""
            )
        );
        await host.F.Manager.SetAgentRulesAsync("worker", textOnly);
        Assert.Equal("tool_authorization_denied", (await host.Ctl(worker, "skill load demo references/guide.md")).FailureCode());
        Assert.Contains("Skill: demo", Output(await host.Ctl(worker, "skill load demo")));
    }
}
