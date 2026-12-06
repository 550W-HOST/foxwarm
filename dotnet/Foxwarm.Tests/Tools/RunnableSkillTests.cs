using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

// Runnable skills: the `run` frontmatter block, entry containment, resolution, the catalog
// marking and the `skill run` command form. Copy is checked as data, never as wording.
public sealed class RunnableSkillTests
{

    internal static string WriteSkill(
        string root,
        string name,
        string frontmatter,
        string? entry = "scripts/run.py",
        string code = "return 1\n",
        string description = "A synthetic skill."
    )
    {
        var directory = Path.Combine(root, name);
        Directory.CreateDirectory(directory);
        File.WriteAllText(
            Path.Combine(directory, "SKILL.md"),
            $"---\nname: {name}\ndescription: {description}\n{frontmatter}---\n\n# {name}\n"
        );
        if (entry is not null)
        {
            var path = Path.Combine(directory, entry);
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            File.WriteAllText(path, code);
        }
        return directory;
    }

    private sealed class Catalog : IDisposable
    {
        internal readonly TempDirectory Temp = new();
        internal readonly AgentCatalog Agents;
        internal readonly Skills Skills;
        internal string Global => Path.Combine(Temp.Path, "skills");
        internal string Work => Path.Combine(Temp.Path, "work");

        internal Catalog()
        {
            Directory.CreateDirectory(Work);
            Directory.CreateDirectory(Global);
            Agents = new AgentCatalog(Path.Combine(Temp.Path, "data"), Work);
            Skills = new Skills(Agents, Global);
        }

        internal string Local(string agent) =>
            Path.Combine(Agents.SourceDirectory(agent), "skills");

        public void Dispose() => Temp.Dispose();
    }
}
