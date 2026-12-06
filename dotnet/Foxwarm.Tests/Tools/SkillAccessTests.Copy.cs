using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Foxwarm.ToolScript;

namespace Foxwarm.Tests;

// `skill copy` writes skill files to a Node under that Node's write rules; `skill run --script`
// runs another ToolScript file of a skill like its entry.
public sealed partial class SkillAccessTests
{
    private static string Sha(string path) =>
        Convert.ToHexStringLower(SHA256.HashData(File.ReadAllBytes(path)));

    private static JsonObject[] Copied(JsonObject result)
    {
        Assert.True(result["files"] is JsonArray, result.ToJsonString());
        return result["files"]!.AsArray().Select(item => item!.AsObject()).ToArray();
    }

    [Fact]
    public async Task Copies_keep_the_layout_and_hashes_of_files_directories_and_whole_skills()
    {
        await using var host = await Host.Create();
        var demo = host.Write("demo");
        Put(demo, "references/a.md", "a\n");
        Put(demo, "references/sub/b.md", "b\n");
        Put(demo, ".git/config", "[remote]\n");
        Put(demo, "references/node_modules/x.js", "x\n");
        Directory.CreateDirectory(Path.Combine(demo, "empty"));
        var owner = await host.Agent("copier", null);
        var output = Path.Combine(host.F.Work, "out");

        var whole = await host.Ctl(owner, $"skill copy demo {output}/whole");
        Assert.Equal("demo", SessionWait.Text(whole["skill"]));
        Assert.Equal("master", SessionWait.Text(whole["node"]));
        var files = Copied(whole);
        Assert.Equal(
            ["SKILL.md", "references/a.md", "references/sub/b.md", "scripts/run.py"],
            files.Select(file => SessionWait.Text(file["path"])).Order(StringComparer.Ordinal)
        );
        foreach (var file in files)
        {
            var relative = SessionWait.Text(file["path"])!;
            Assert.Equal(Sha(Path.Combine(demo, relative)), SessionWait.Text(file["sha256"]));
            Assert.Equal(
                await File.ReadAllTextAsync(Path.Combine(demo, relative)),
                await File.ReadAllTextAsync(Path.Combine(output, "whole", relative))
            );
        }
        Assert.Equal(files.Sum(file => file["bytes"]!.GetValue<long>()), whole["totalBytes"]!.GetValue<long>());
        Assert.False(Directory.Exists(Path.Combine(output, "whole", ".git")));
        Assert.False(Directory.Exists(Path.Combine(output, "whole", "empty")));
        Assert.False(Directory.Exists(Path.Combine(output, "whole", "references", "node_modules")));

        // A file goes to targetPath itself; a directory keeps its layout below targetPath.
        Assert.Single(Copied(await host.Ctl(owner, $"skill copy demo {output}/one.md --path references/a.md")));
        Assert.Equal("a\n", await File.ReadAllTextAsync(Path.Combine(output, "one.md")));
        foreach (var path in new[] { "references", "references/" })
        {
            var tree = Path.Combine(output, "tree-" + path.Length);
            Assert.Equal(2, Copied(await host.Ctl(owner, $"skill copy demo {tree} --path {path}")).Length);
            Assert.Equal("b\n", await File.ReadAllTextAsync(Path.Combine(tree, "sub", "b.md")));
        }

        // An existing file fails that file unless overwrite is given.
        Put(demo, "references/a.md", "changed\n");
        var kept = Copied(await host.Ctl(owner, $"skill copy demo {output}/one.md --path references/a.md")).Single();
        Assert.NotNull(kept["error"]);
        Assert.Equal("a\n", await File.ReadAllTextAsync(Path.Combine(output, "one.md")));
        var replaced = Copied(
            await host.Ctl(owner, $"skill copy demo {output}/one.md --path references/a.md --overwrite")
        ).Single();
        Assert.Null(replaced["error"]);
        Assert.Equal("changed\n", await File.ReadAllTextAsync(Path.Combine(output, "one.md")));

        // Sources are contained as resources are.
        foreach (var path in new[] { "../demo/SKILL.md", ".git/config", "empty" })
        {
            Assert.Contains(
                "is not a resource of skill `demo`",
                Error(await host.Ctl(owner, $"skill copy demo {output}/bad --path {path}"))
            );
            Assert.False(File.Exists(Path.Combine(output, "bad")));
        }
    }

    [Fact]
    public async Task A_template_worker_copy_to_master_is_denied_before_any_file_is_written()
    {
        await using var host = await Host.Create();
        var demo = host.Write("demo");
        Put(demo, "references/a.md");
        var worker = await host.Agent("worker", RestrictedWorkerRules());
        var target = Path.Combine(host.F.Work, "worker-copy");
        // The template allows the copy itself but denies every write on master.
        var denied = await host.Ctl(worker, $"skill copy demo {target}");
        Assert.Equal("tool_authorization_denied", denied.FailureCode());
        Assert.Contains("no-master", denied.ToJsonString());
        Assert.False(Directory.Exists(target));
    }
}
