using System.Text.Json.Nodes;
using Foxwarm.Code;
using Foxwarm.Tools;

namespace Foxwarm.Sessions;

// Skill listings are a presentation projection of the `skill` and `run_skill` rules: a skill is
// listed when loading it might be allowed and shows its run entry when running it might be.
// Load and run are still authorized at dispatch.
internal sealed partial class SessionManager
{
    // The administrator sees all definitions. Project permissions using the Agent's default
    // Session identity, even if that Session has never been created.
    internal async Task<JsonObject> AgentSkillsAsync(string agent)
    {
        var access = CatalogSkillAccess(agent, SessionIdentity.Build(agent, "main"));
        var entries = new JsonArray();
        var winners = new Dictionary<string, SkillInfo>(StringComparer.Ordinal);
        static JsonObject Source(SkillInfo info) => new()
        {
            ["sourceType"] = info.SourceType,
            ["sourceAgent"] = info.SourceAgent,
        };
        foreach (var info in await SkillCatalog.ListAsync(agent, includeShadowed: true))
        {
            var row = Source(info);
            row["name"] = info.Name;
            row["description"] = info.Description;
            row["runnable"] = info.Run is not null;
            row["access"] = access?.Invoke(info) switch
            {
                SkillAccess.Hidden => "hidden",
                SkillAccess.Load => "load",
                _ => info.Run is null ? "load" : "run",
            };
            row["overriddenBy"] = winners.TryAdd(info.Name, info) ? null : Source(winners[info.Name]);
            row["target"] = info.SourceType == "global" ? null : SkillCodeTarget(info.SourceAgent, info.Name);
            entries.Add(row);
        }
        return new()
        {
            ["skills"] = entries,
            ["local"] = SkillCodeTarget(agent, null),
            ["shared"] = SkillCodeTarget(null, null),
        };
    }

    private JsonObject SkillCodeTarget(string? agent, string? skill)
    {
        var directory = agent is null ? Skills.SharedDirectory : "skills";
        var physical = AgentStore is null;
        var root = physical
            ? CodeNativePaths.Transport(FolderFiles.Locator(agent, directory))
            : agent is null ? "/" + directory : $"/{agent}/{directory}";
        var result = new JsonObject
        {
            ["workspace"] = physical
                ? new JsonObject { ["nodeId"] = "master", ["path"] = root }
                : new JsonObject { ["agentFiles"] = true, ["path"] = agent is null ? root : "/" + agent },
            ["path"] = skill is null ? root : $"{root}/{skill}/SKILL.md",
        };
        if (skill is null)
            result["exists"] = physical
                ? Directory.Exists(FolderFiles.Locator(agent, directory))
                : AgentStore!.Kind(agent, directory)?.Kind == "directory";
        return result;
    }

    // The `skill load` call the catalog tells the model to make; agentName and path are absent.
    private static readonly IReadOnlySet<string> SkillLoadKnown = new HashSet<string>(
        StringComparer.Ordinal
    )
    {
        "action",
        "skillName",
        "agentName",
        "path",
    };

    // `skill run <name>`: mode, timeoutSecs and args stay unknown.
    private static readonly IReadOnlySet<string> SkillRunKnown = new HashSet<string>(
        StringComparer.Ordinal
    )
    {
        "skillName",
        "agentName",
        "script",
    };

    // The catalog filter of one snapshot build, from one visibility context. Null lists every
    // skill unchanged: the global policy is unavailable (user decision 2026-11-25, U6), and
    // every tool call fails closed until it is readable again.
    private Func<SkillInfo, SkillAccess>? CatalogSkillAccess(string agent, string session)
    {
        // `skill` and `run_skill` have no Node facts, so the current Node only fills the context;
        // a Session still being created is not hosted yet.
        var current = sessions.TryGetValue(session, out var owner) ? CurrentNode(owner) : "master";
        var context = new ToolVisibilityContext(this, agent, session, current, externalRuntime: false);
        if (context.Layers is not null)
            try
            {
                _ = context.Policies;
            }
            catch (ToolAuthorizationUnavailableException error)
            {
                Console.Error.WriteLine(
                    $"Skill catalog for Session '{session}' is not filtered by tool rules: {error.Message}"
                );
                return null;
            }
        return SkillAccessFor(context, agentName: null);
    }

    // agentName is the raw argument of the listing call, so each probe is the call the caller
    // would make for that skill.
    internal Func<SkillInfo, SkillAccess> SkillAccessFor(
        ToolVisibilityContext context,
        string? agentName
    ) =>
        skill =>
        {
            var load = new JsonObject { ["action"] = "load", ["skillName"] = skill.Name };
            if (agentName is not null)
                load["agentName"] = agentName;
            if (!SkillToolVisible(context, "skill", load, SkillLoadKnown))
                return SkillAccess.Hidden;
            if (skill.Run is null)
                return SkillAccess.Load;
            var run = new JsonObject { ["skillName"] = skill.Name };
            if (agentName is not null)
                run["agentName"] = agentName;
            return SkillToolVisible(context, "run_skill", run, SkillRunKnown)
                ? SkillAccess.Run
                : SkillAccess.Load;
        };

    private bool SkillToolVisible(
        ToolVisibilityContext context,
        string name,
        JsonObject args,
        IReadOnlySet<string> known
    ) =>
        VisibleRequest(
            context,
            "builtin",
            name,
            null,
            args,
            "master",
            ToolAuthorizationNodeEffects.Resolve("builtin", name, "master", args),
            unknownNode: false,
            unknownNodeTargets: false,
            known
        );
}
