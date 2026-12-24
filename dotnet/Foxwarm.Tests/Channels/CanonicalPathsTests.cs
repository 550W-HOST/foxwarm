using System.Diagnostics;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

internal static class CanonicalSourceFixture
{
    internal static async Task<JsonObject> RunAsync(JsonObject input)
    {
        var repository =
            Environment.GetEnvironmentVariable("FOXWARM_REPO_ROOT")
            ?? throw new InvalidOperationException(
                "FOXWARM_REPO_ROOT is required for frozen Source fixtures."
            );
        using var process = Process.Start(
            new ProcessStartInfo("node")
            {
                WorkingDirectory = repository,
                ArgumentList =
                {
                    Path.Combine(
                        repository,
                        "dotnet",
                        "Foxwarm.Tests",
                        "Fixtures",
                        "canonical-entry-fixture-ts.mjs"
                    ),
                },
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            }
        )!;
        await process.StandardInput.WriteAsync(input.ToJsonString());
        process.StandardInput.Close();
        var output = process.StandardOutput.ReadToEndAsync();
        var error = process.StandardError.ReadToEndAsync();
        await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(20));
        Assert.True(process.ExitCode == 0, await error);
        return JsonNode.Parse(await output)!.AsObject();
    }
}

public sealed class CanonicalPathsTests
{
    [Theory]
    [InlineData(null)]
    [InlineData("directory")]
    [InlineData("file")]
    public void Global_skills_follow_the_running_release_or_the_source_checkout(string? gitMarker)
    {
        using var temp = new TempDirectory();
        var app = temp.Path;
        var resources = Path.Combine(app, "runtime", "version");
        Directory.CreateDirectory(Path.Combine(resources, "skills"));
        Directory.CreateDirectory(Path.Combine(app, "skills"));
        var git = Path.Combine(app, ".git");
        if (gitMarker == "directory")
            Directory.CreateDirectory(git);
        else if (gitMarker == "file")
            File.WriteAllText(git, "gitdir: ../worktrees/source");

        var paths = HostPaths.Capture(app, resources, _ => null);
        Assert.Equal(Path.Combine(gitMarker is null ? resources : app, "skills"), paths.SkillsRoot);
        var configured = paths.WithConfiguration(
            new JsonObject { ["paths"] = new JsonObject { ["skillsDir"] = "custom" } },
            _ => null
        );
        Assert.Equal(Path.Combine(app, "custom"), configured.SkillsRoot);
    }

    [Theory]
    [InlineData(1)]
    [InlineData(2)]
    public async Task Identified_Csharp_layout_reopens_without_relocation_policy_rebase_or_second_main_tree(
        int version
    )
    {
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        var workspace = Path.Combine(temp.Path, "original workspace");
        Directory.CreateDirectory(Path.Combine(data, "state"));
        Directory.CreateDirectory(Path.Combine(workspace, "agents", "alpha", "memory"));
        Directory.CreateDirectory(Path.Combine(workspace, "memory"));
        await File.WriteAllTextAsync(
            Path.Combine(workspace, "memory", "MEMORY.md"),
            "original main knowledge"
        );
        await File.WriteAllTextAsync(
            Path.Combine(workspace, "keep.txt"),
            "arbitrary original main file"
        );
        var index = new JsonObject { ["version"] = version, ["agents"] = new JsonArray("alpha") };
        if (version == 2)
            index["metadata"] = new JsonObject
            {
                ["alpha"] = new JsonObject { ["inherit"] = "main", ["unknown"] = 42 },
            };
        var file = Path.Combine(data, "state", "agents.json");
        await File.WriteAllTextAsync(file, index.ToJsonString());
        Assert.Throws<InvalidDataException>(() =>
            new AgentCatalog(data, Path.Combine(data, "agents"), canonicalLayout: true)
        );
        Assert.False(Directory.Exists(Path.Combine(data, "agents")));
        var options = new ResponsesClientOptions(
            new Uri("http://127.0.0.1:1"),
            "wire",
            "local",
            "",
            "",
            713
        );
        await using (
            var manager = new SessionManager(data, workspace, options, HostModels.ForTest(options))
        )
        {
            await manager.LoadMainHostAsync();
            Assert.Equal(workspace, manager.ToolWorkspace);
            Assert.Equal(workspace, manager.AgentDirectory("main"));
            Assert.Equal(
                Path.Combine(workspace, "agents", "alpha"),
                manager.AgentDirectory("alpha")
            );
            var owner = await manager.CreateNamedAsync("main", "retained", null, null);
            await owner.UpdateCwdAsync(workspace);
        }
        var catalog = new AgentCatalog(data, workspace);
        await catalog.SetInheritAsync("alpha", "main");
        var stored = JsonNode.Parse(await File.ReadAllTextAsync(file))!;
        Assert.Equal(2, stored["version"]!.GetValue<int>());
        if (version == 2)
            Assert.Equal(42, stored["metadata"]!["alpha"]!["unknown"]!.GetValue<int>());
        await using (
            var reopened = new SessionManager(data, workspace, options, HostModels.ForTest(options))
        )
        {
            await reopened.LoadMainHostAsync();
            var owner = await reopened.RequiredAsync("retained");
            Assert.Equal(
                workspace,
                owner.Entry.Snapshot().AuthorityEnvelope["cwd"]!.GetValue<string>()
            );
            Assert.Contains(
                "original main knowledge",
                owner.Entry.Snapshot().AuthorityEnvelope[
                    "persistentMemorySnapshot"
                ]!.GetValue<string>()
            );
        }
        Assert.Equal(
            "arbitrary original main file",
            await File.ReadAllTextAsync(Path.Combine(workspace, "keep.txt"))
        );
        Assert.False(Directory.Exists(Path.Combine(data, "agents", "main")));
        Assert.False(Directory.Exists(Path.Combine(workspace, "agents", "main")));
    }

    [Fact]
    public async Task Source_authority_without_metadata_bootstraps_an_explicit_new_Agents_root_without_relocating_files()
    {
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        var originalMemory = Path.Combine(data, "agents", "main", "memory", "MEMORY.md");
        Directory.CreateDirectory(Path.GetDirectoryName(originalMemory)!);
        await File.WriteAllTextAsync(originalMemory, "existing Source knowledge");
        var nextAgents = Path.Combine(data, "next-agents");
        var paths = HostPaths.ForDataRoot(data);
        Directory.CreateDirectory(Path.GetDirectoryName(paths.ConfigPath)!);
        await File.WriteAllTextAsync(
            paths.ConfigPath,
            "paths: {agentsDir: '" + nextAgents + "'}\n"
        );
        var expected = await CanonicalSourceFixture.RunAsync(
            new JsonObject
            {
                ["applicationRoot"] = data,
                ["operation"] = "authority",
                ["session"] = new JsonObject
                {
                    ["agent"] = "main",
                    ["history"] = new JsonArray(),
                    ["persistentMemorySnapshot"] = "existing Source snapshot",
                    ["queue"] = new JsonArray(),
                    ["busy"] = false,
                    ["currentNode"] = "master",
                    ["lastAppliedMailboxId"] = 0,
                },
            }
        );
        // Catalog membership has its own established owner; authority JSON is not discovery evidence.
        using (var catalog = new SessionCatalog(data))
        {
            catalog.Initialize();
            catalog.Upsert([SessionCatalogTests.Row("existing", 0)]);
        }
        var authorityFile = Path.Combine(data, "state", "sessions", "existing.json");
        Directory.CreateDirectory(Path.GetDirectoryName(authorityFile)!);
        var authority = expected["authority"]!.ToJsonString();
        await File.WriteAllTextAsync(authorityFile, authority);
        Assert.False(File.Exists(Path.Combine(data, "state", "agents.json")));
        Assert.False(Directory.Exists(Path.Combine(nextAgents, "main")));
        var config = new ModelConfiguration(paths);
        Assert.Equal(expected["agents"]!.GetValue<string>(), config.Paths.AgentsRoot);
        var options = new ResponsesClientOptions(
            new Uri("http://127.0.0.1:1"),
            "wire",
            "local",
            "",
            "",
            713
        );
        await using var manager = new SessionManager(
            data,
            config.Paths.AgentsRoot,
            options,
            HostModels.ForTest(options),
            hostPaths: config.Paths
        );
        await manager.LoadMainHostAsync();
        Assert.Equal(Path.Combine(nextAgents, "main"), manager.AgentDirectory("main"));
        Assert.True(File.Exists(Path.Combine(nextAgents, "main", "memory", "MEMORY.md")));
        Assert.Equal("existing Source knowledge", await File.ReadAllTextAsync(originalMemory));
        Assert.Equal(authority, await File.ReadAllTextAsync(authorityFile));
        Assert.False(File.Exists(Path.Combine(data, "state", "agents.json")));
    }
}
