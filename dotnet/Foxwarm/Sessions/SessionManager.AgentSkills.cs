using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.Sessions;

internal sealed partial class SessionManager
{
    internal sealed record SkillSnapshot(SkillInfo Skill, IReadOnlyList<SkillCopyFile> Files);

    internal static ResolvedTool LoadForCopy(string name) => new("skill", "builtin", "skill",
        new JsonObject { ["action"] = "load", ["skillName"] = name });

    private static string[] SkillNames(JsonObject args) => args["copySkills"] is JsonArray names
        ? names.Select(node => SessionWait.Text(node) ?? throw new InvalidDataException("Expected a skill name.")).ToArray()
        : throw new InvalidDataException("copySkills must be an array of skill names.");

    internal async Task<SkillSnapshot[]> PlanSkillCopiesAsync(IEnumerable<(string Agent, string Name)> requested)
    {
        var result = new List<SkillSnapshot>();
        foreach (var (agent, name) in requested)
        {
            AgentCatalog.ValidateName(agent);
            if (!agents.Exists(agent))
                throw new InvalidDataException($"Skill source Agent '{agent}' does not exist.");
            if (result.Any(copy => copy.Skill.Name == name || copy.Skill.Name.StartsWith(name + "/", StringComparison.Ordinal)
                || name.StartsWith(copy.Skill.Name + "/", StringComparison.Ordinal)))
                throw new InvalidDataException($"Overlapping skill destination '{name}'.");
            var info = await skills.ResolveAsync(name, agent);
            if (info.SourceAgent is null)
                throw new InvalidDataException($"Only Agent-local or inherited skills can be copied: '{name}'.");
            var root = "skills/" + name;
            if (agents.Store is null)
                _ = PhysicalFolderFiles.ConfinedPath(info.SourceAgent, root + "/SKILL.md");
            result.Add(new(info, Skills.CopyPlan(info, null, root)));
        }
        return result.ToArray();
    }

    private async Task<SkillSnapshot[]> ModelSkillCopiesAsync(SessionOwner owner, JsonObject args) =>
        await PlanSkillCopiesAsync(SkillNames(args).Select(name => (owner.Agent, name)));

    private AuthorizationPath[] SkillCopyPaths(JsonObject args, SkillSnapshot[] copies)
    {
        var target = RequiredString(args, "agentName");
        AgentCatalog.ValidateName(target);
        var paths = new List<AuthorizationPath>();
        foreach (var copy in copies)
        {
            void Add(string arg, string agent)
            {
                var relative = "skills/" + copy.Skill.Name;
                var path = agents.Store is null
                    ? AuthorizationPaths.CanonicalPotential(Path.Combine(agents.SourceDirectory(agent), relative))
                    : agent + "/" + relative;
                paths.Add(new(arg, path, path, agents.MemoryCopyNode, Tree: true));
            }
            Add("skillSource", copy.Skill.SourceAgent!);
            Add("skillTarget", target);
        }
        return paths.ToArray();
    }

    private async Task CopyAgentSkillsAsync(string target, SkillSnapshot[]? copies)
    {
        foreach (var copy in copies ?? [])
        {
            if (agents.Store is { } store)
            {
                var root = "skills/" + copy.Skill.Name;
                await store.CopyTreeAsync(copy.Skill.SourceAgent!, root, target, root, CancellationToken.None,
                    copy.Files.Select(file => file.Path).ToHashSet(StringComparer.Ordinal));
                continue;
            }
            foreach (var file in copy.Files)
            {
                var source = PhysicalFolderFiles.ConfinedPath(copy.Skill.SourceAgent!, file.Target);
                var destination = PhysicalFolderFiles.ConfinedPath(target, file.Target);
                Directory.CreateDirectory(Path.GetDirectoryName(destination)!);
                File.Copy(source, destination);
            }
        }
    }
}
