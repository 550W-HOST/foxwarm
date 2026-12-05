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
}
