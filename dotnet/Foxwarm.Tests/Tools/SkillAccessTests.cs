using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using ScriptFixture = Foxwarm.Tests.MainToolScriptTests.Fixture;

namespace Foxwarm.Tests;

// Skill access for restricted Agents: the catalog and `skill list` follow the `skill` and
// `run_skill` rules. Copy is checked as data, never as wording.
public sealed partial class SkillAccessTests
{
    private const string Runnable = "run:\n  entry: scripts/run.py\n  effect: Returns one.\n";

    private static JsonArray RestrictedWorkerRules() => TemplateRules("restricted-worker");

    private static JsonArray TemplateRules(string template) =>
        JsonNode
            .Parse(
                File.ReadAllText(
                    Path.Combine(
                        AppContext.BaseDirectory,
                        "skills",
                        "agent-management",
                        "references",
                        "memory-templates",
                        template + ".rules.json"
                    )
                )
            )!
            .AsArray();

    private sealed class Host : IAsyncDisposable
    {
        internal readonly TempDirectory Skills = new();
        internal ScriptFixture F = null!;

        internal static async Task<Host> Create()
        {
            var host = new Host();
            host.F = await ScriptFixture.Create(host.Skills.Path);
            return host;
        }

        internal string Write(string name, string frontmatter = Runnable, string? entry = "scripts/run.py") =>
            RunnableSkillTests.WriteSkill(Skills.Path, name, frontmatter, entry);

        internal string PolicyPath => Path.Combine(F.Data, "state", "tool-authorization.yaml");

        internal async Task Policy(string yaml)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(PolicyPath)!);
            await File.WriteAllTextAsync(PolicyPath, yaml);
            F.Manager.Authorization.Invalidate();
        }

        // A Session of a new Agent with these local rules, created after they are set.
        internal async Task<SessionOwner> Agent(string name, JsonArray? rules, string session = "s")
        {
            await F.Manager.CreateAgentAsync(name, createMainSession: false);
            if (rules is not null)
                await F.Manager.SetAgentRulesAsync(name, rules);
            return await F.Manager.CreateNamedAsync(name, session, null, null);
        }

        internal SessionToolExecutor Tools(SessionOwner owner)
        {
            var tools = new SessionToolExecutor(new WorkspaceTools(F.Work), owner, F.Manager, F.Registry);
            tools.BeginTurn();
            return tools;
        }

        internal async Task<JsonObject> Ctl(SessionOwner owner, string command, JsonObject? values = null)
        {
            var args = new JsonObject { ["command"] = command };
            if (values is not null)
                args["values"] = values;
            return (
                await Tools(owner)
                    .ExecuteAsync(
                        new JsonObject
                        {
                            ["id"] = "skill-access",
                            ["name"] = "ctl",
                            ["args"] = args,
                        },
                        default
                    )
            )!.AsObject();
        }

        internal async Task<string[]> Listed(SessionOwner owner, string command = "skill list")
        {
            var result = await Ctl(owner, command);
            Assert.True(result["skills"] is JsonArray, result.ToJsonString());
            return result["skills"]!.AsArray().Select(skill => SessionWait.Text(skill!["name"])!).ToArray();
        }

        public async ValueTask DisposeAsync()
        {
            await F.DisposeAsync();
            Skills.Dispose();
        }
    }

    private static string Snapshot(SessionOwner owner) =>
        SessionWait.Text(owner.Entry.Snapshot().AuthorityEnvelope["persistentMemorySnapshot"]) ?? "";

    [Fact]
    public async Task Shared_skills_are_fallbacks_for_unrelated_Agents_and_shadow_global_resources()
    {
        await using var host = await Host.Create();
        var manager = host.F.Manager;
        var worker = await host.Agent("worker", RestrictedWorkerRules());
        var before = Snapshot(worker);
        Put(host.Write("search"), "only-global.md");
        var shared = Path.Combine(manager.AgentMetadata.AgentRoot, "@skills");
        var directory = RunnableSkillTests.WriteSkill(shared, "search", "", entry: null);
        Put(directory, "guide.md", "shared guide");
        await manager.CreateAgentAsync("skills", createMainSession: false);
        await manager.CreateAgentAsync("child", createMainSession: false, inherit: "skills");
        Assert.DoesNotContain("@skills", manager.Agents());
        Assert.Contains("search", await host.Listed(worker));
        Assert.Contains("shared guide", Output(await host.Ctl(worker, "skill load search guide.md")));
        Assert.Contains("not a resource", Error(await host.Ctl(worker, "skill load search only-global.md")));
        Assert.Contains("no runnable entry", Error(await host.Ctl(worker, "skill run search")));
        Assert.Equal(before, Snapshot(worker));
        await manager.RefreshSnapshotAsync(worker);
        Assert.Contains("<source>shared</source>", Snapshot(worker));
        var target = Path.Combine(host.F.Work, "copy-guide");
        Assert.Equal("tool_authorization_denied", (await host.Ctl(worker, $"skill copy search {target}")).FailureCode());
        Assert.False(Directory.Exists(target));
        var copy = await host.Ctl(host.F.Owner, $"skill copy search {target}");
        Assert.Equal("shared", (string?)copy["sourceType"]);
        Assert.Null(copy["agent"]);
        Assert.Equal("shared guide", await File.ReadAllTextAsync(Path.Combine(target, "guide.md")));

        async Task<string> Source() => (await manager.SkillCatalog.ResolveAsync("search", "child")).SourceLabel;
        Assert.Equal("shared", await Source());
        Put(manager.AgentDirectory("skills"), "skills/search/SKILL.md", "inherited");
        Assert.Equal("inherited:skills", await Source());
        Put(manager.AgentDirectory("child"), "skills/search/SKILL.md", "local");
        Assert.Equal("agent:child", await Source());
        Directory.Delete(directory, recursive: true);
        Assert.Equal("global", (await manager.SkillCatalog.ResolveAsync("search", "worker")).SourceLabel);
    }

    [Fact]
    public async Task The_inspector_projects_access_and_all_definitions_without_creating_a_Session()
    {
        await using var host = await Host.Create();
        var manager = host.F.Manager;
        await manager.CreateAgentAsync("parent", createMainSession: false);
        await manager.CreateAgentAsync("child", createMainSession: false, inherit: "parent");
        var global = host.Write("search");
        host.Write("run-me");
        var shared = Path.Combine(manager.AgentMetadata.AgentRoot, "@skills");
        var parent = Path.Combine(manager.AgentDirectory("parent"), "skills");
        var local = Path.Combine(manager.AgentDirectory("child"), "skills");
        foreach (var folder in new[] { local, parent, shared })
            RunnableSkillTests.WriteSkill(folder, "search", "", entry: null);
        Put(shared, "search/nested/SKILL.md", "inside");
        host.Write("hidden");
        await manager.SetAgentRulesAsync("child", JsonNode.Parse("""
            [
              {"id":"hide", "action":"deny", "tool":{"source":"builtin","name":"skill"}, "args":{"skillName":"hidden"}},
              {"id":"list", "action":"allow", "tool":{"source":"builtin","name":["skill","run_skill"]}}
            ]
            """)!.AsArray());
        var catalog = await manager.AgentSkillsAsync("child");
        var entries = catalog["skills"]!.AsArray();
        var search = entries.Where(entry => (string?)entry!["name"] == "search").ToArray();
        Assert.Equal(["agent-local", "agent-inherited", "shared", "global"],
            search.Select(entry => (string?)entry!["sourceType"]));
        Assert.Null(search[0]!["overriddenBy"]);
        Assert.Equal("load", (string?)search[0]!["access"]);
        Assert.All(search.Skip(1), item => Assert.Equal("child", (string?)item!["overriddenBy"]!["sourceAgent"]));
        Assert.Null(search[^1]!["target"]);
        Assert.Equal("master", (string?)search[1]!["target"]!["workspace"]!["nodeId"]);
        Assert.Equal(Foxwarm.Code.CodeNativePaths.Transport(parent), (string?)search[1]!["target"]!["workspace"]!["path"]);
        Assert.DoesNotContain(entries, row => (string?)row!["name"] == "search/nested");
        Assert.Equal("hidden", (string?)entries.Single(row => (string?)row!["name"] == "hidden")!["access"]);
        Assert.Equal("run", (string?)entries.Single(row => (string?)row!["name"] == "run-me")!["access"]);
        Assert.Equal(await File.ReadAllTextAsync(Path.Combine(global, "SKILL.md")),
            await manager.SkillCatalog.GlobalManifestAsync("search"));
        Assert.Null(await manager.GetExistingAsync("child/main"));
    }

    [Fact]
    public async Task Direct_load_and_discovery_skip_links_in_shared_manifest_paths()
    {
        await using var host = await Host.Create();
        var manager = host.F.Manager;
        var outside = Path.Combine(host.F.Work, "outside");
        var file = Put(outside, "alias/SKILL.md", "outside");
        var shared = Path.Combine(manager.AgentMetadata.AgentRoot, "@skills");
        Directory.CreateDirectory(manager.AgentMetadata.AgentRoot);
        async Task Missing()
        {
            Assert.DoesNotContain("alias", await host.Listed(host.F.Owner));
            await Assert.ThrowsAsync<InvalidDataException>(() => manager.SkillCatalog.LoadAsync("alias", "main"));
        }
        Directory.CreateSymbolicLink(shared, outside);
        await Missing();
        Directory.Delete(shared);
        Directory.CreateDirectory(shared);
        var alias = Path.Combine(shared, "alias");
        Directory.CreateSymbolicLink(alias, Path.GetDirectoryName(file)!);
        await Missing();
        Directory.Delete(alias);
        Directory.CreateDirectory(alias);
        File.CreateSymbolicLink(Path.Combine(alias, "SKILL.md"), file);
        await Missing();
    }
}
