using System.Collections;
using System.Text.RegularExpressions;
using Foxwarm.Sessions;

namespace Foxwarm;

internal sealed record SkillInfo(
    string Name,
    string? Description,
    string Directory,
    string MetadataPath,
    string SourceType,
    string? SourceAgent,
    string[] Resources,
    bool ResourcesTruncated,
    // The validated `run` block of a runnable skill; RunError says why a present block is not.
    SkillRun? Run = null,
    string? RunError = null,
    // Where Directory's files are read: the file system, or an Agent store.
    ISkillFiles? Files = null
)
{
    internal ISkillFiles Source => Files ?? PhysicalSkillFiles.Instance;

    // Resources this runtime doesn't offer (Skills.MasterNodeResources): not listed, read,
    // copied or run.
    internal IReadOnlySet<string> Withheld { get; init; } = new HashSet<string>(StringComparer.Ordinal);

    internal string SourceLabel =>
        SourceType is "global" or "shared" ? SourceType
        : SourceType == "agent-local" ? $"agent:{SourceAgent}"
        : $"inherited:{SourceAgent}";
}

// What a skill listing shows of one skill: nothing, the skill, or the skill with its run entry.
// A projection of the caller's rules; load and run are still authorized at dispatch.
internal enum SkillAccess
{
    Hidden,
    Load,
    Run,
}

// One New agent template as its files, by name.
internal sealed record AgentTemplateSource(string Id, bool Shared, IReadOnlyDictionary<string, string> Files);

// Knowledge discovery only: entry documents are loaded on demand, never executable tool registration.
internal sealed partial class Skills(AgentCatalog agents, string globalRoot, bool masterNode = true, bool githubConnections = false)
{
    // Beside the Agent folders, in the installation namespace. '@' cannot occur in an Agent name.
    internal const string SharedDirectory = "@skills";

    // Global skills that require access to the Main server's machine. Without a master Node
    // they are absent from discovery and resolution; Agent skills may still use these names.
    private static readonly IReadOnlySet<string> MasterNodeSkills = new HashSet<string>(
        StringComparer.Ordinal
    )
    {
        "foxwarm-maintenance",
        // Runs a speech service beside the Main server and sets the deployment's `asrService`.
        "asr-service",
    };

    /// <summary>
    /// The text of a skill document as this runtime reads it. Bundled (global) Markdown documents
    /// may hold <c>master-node</c> wrappers (<see cref="ConditionalMemory"/>), filtered for
    /// whether this runtime has a master Node; with one, the result is the document without its
    /// wrappers and hosted blocks, the same bytes the document had before it was conditioned.
    /// Agent and shared skills are installation-owned text and are never filtered.
    /// </summary>
    internal string Text(SkillInfo info, string path, string text) =>
        Conditioned(info, path) ? ConditionalMemory.FilterMasterNodeSource(text, masterNode) : text;

    /// <summary>The bytes of a skill file as this runtime reads it (<see cref="Text"/>).</summary>
    internal byte[] Bytes(SkillInfo info, string path, byte[] bytes)
    {
        if (!Conditioned(info, path))
            return bytes;
        var text = System.Text.Encoding.UTF8.GetString(bytes);
        var filtered = ConditionalMemory.FilterMasterNodeSource(text, masterNode);
        return ReferenceEquals(filtered, text) ? bytes : System.Text.Encoding.UTF8.GetBytes(filtered);
    }

    internal static bool Conditioned(SkillInfo info, string path) =>
        info.SourceType == "global" && path.EndsWith(".md", StringComparison.OrdinalIgnoreCase);

    // Resources of global skills that describe work only a master Node can do: without one they
    // are withheld from the skill's listing, reads, copies and script runs.
    private static readonly IReadOnlyDictionary<string, IReadOnlySet<string>> MasterNodeResources =
        new Dictionary<string, IReadOnlySet<string>>(StringComparer.Ordinal)
        {
            ["node-setup"] = new HashSet<string>(StringComparer.Ordinal)
            {
                "references/development-workflow.md",
                "examples/development_workflow.py",
            },
        };

    private IReadOnlySet<string>? WithheldResources(string name, string rootType) =>
        !masterNode && rootType == "global" ? MasterNodeResources.GetValueOrDefault(name) : null;

    private bool Unavailable(string name, string rootType) =>
        rootType == "global" && (!masterNode && MasterNodeSkills.Contains(name)
            || !githubConnections && name == "github-repository");

    // The Agent whose skills the skill tool reads: agentName, trimmed, else the caller's. The
    // handler and the operation plan (`skill-agent`) both use it.
    internal static string RequestedAgent(string? agentName, string callerAgent) =>
        string.IsNullOrWhiteSpace(agentName) ? callerAgent : agentName.Trim();

    private static readonly IReadOnlySet<string> Skip = new HashSet<string>(StringComparer.Ordinal)
    {
        ".git",
        "build",
        "dist",
        "memory",
        "node_modules",
        "__pycache__",
    };

    internal static void ValidateName(string name)
    {
        if (
            string.IsNullOrEmpty(name)
            || name.Split('/').Any(segment => !Segment().IsMatch(segment))
        )
            throw new InvalidDataException(
                "Invalid skill name. Use only alphanumeric characters, hyphens, underscores, and forward slashes for nested skills."
            );
    }

    // An Agent's skills are in its folder, or in the Agent store under the locators of its
    // files; global skills are always on the file system.
    private IEnumerable<(string Directory, string Type, string? Agent, ISkillFiles Files)> Roots(string agent)
    {
        foreach (var name in agents.InheritanceChain(agent).Reverse())
            yield return agents.Store is { } store
                ? (
                    store.Locator(name, "skills"),
                    name == agent ? "agent-local" : "agent-inherited",
                    name,
                    new StoreSkillFiles(store, name)
                )
                : (
                    Path.Combine(agents.SourceDirectory(name), "skills"),
                    name == agent ? "agent-local" : "agent-inherited",
                    name,
                    PhysicalSkillFiles.Instance
                );
        if (SharedRoot() is { } shared)
            yield return (shared.Directory, "shared", null, shared.Files);
        yield return (globalRoot, "global", null, PhysicalSkillFiles.Instance);
    }

    private (string Directory, ISkillFiles Files)? SharedRoot()
    {
        if (agents.Store is { } store)
            return (store.Locator(null, SharedDirectory), new StoreSkillFiles(store, null));
        var root = Path.Combine(agents.AgentRoot, SharedDirectory);
        return Directory.Exists(root) && !PhysicalSkillFiles.Instance.IsLink(root)
            ? (root, PhysicalSkillFiles.Instance)
            : null;
    }

    private const string AgentTemplates = "agent-templates";
    private static readonly string[] AgentTemplateFiles = ["template.json", "en.md", "zh-CN.md"];

    // New agent's templates: the built-in ones, files of the bundled agent-management skill, and
    // the installation's own in @skills/agent-templates/<id>/. The WebUI reads both alike and
    // says what is wrong with one it can't use.
    internal async Task<IReadOnlyList<AgentTemplateSource>> AgentTemplatesAsync()
    {
        var result = await ReadAgentTemplatesAsync(PhysicalSkillFiles.Instance,
            Path.Combine(globalRoot, "agent-management", "references", AgentTemplates), shared: false);
        if (SharedRoot() is { } root)
            result.AddRange(await ReadAgentTemplatesAsync(root.Files, Path.Combine(root.Directory, AgentTemplates), shared: true));
        return result;
    }

    private static async Task<List<AgentTemplateSource>> ReadAgentTemplatesAsync(ISkillFiles source, string directory, bool shared)
    {
        var result = new List<AgentTemplateSource>();
        if (!source.DirectoryExists(directory) || source.IsLink(directory))
            return result;
        foreach (var entry in source.Entries(directory).Where(entry => entry is { IsDirectory: true, IsLink: false }).OrderBy(entry => entry.Name, StringComparer.Ordinal))
        {
            var files = new Dictionary<string, string>();
            foreach (var name in AgentTemplateFiles)
                if (Path.Combine(entry.FullPath, name) is var path && source.FileExists(path) && !source.IsLink(path))
                    files[name] = await source.ReadAllTextAsync(path);
            result.Add(new(entry.Name, shared, files));
        }
        return result;
    }

    // Locate the load to authorize before inspecting a proposed new file. Discovery stops
    // at the first manifest, even if the caller split the name and path differently.
    internal string? SharedSkillContaining(string skill, string path)
    {
        if (SharedRoot() is not { } root)
            return null;
        var (directory, files) = root;
        var parts = (skill + "/" + path).Split('/');
        for (var i = 0; i < parts.Length - 1; i++)
        {
            if (!Segment().IsMatch(parts[i]))
                break;
            directory = Path.Combine(directory, parts[i]);
            if (!files.DirectoryExists(directory) || files.IsLink(directory))
                break;
            if (files.FileExists(Path.Combine(directory, "SKILL.md")))
                return string.Join('/', parts, 0, i + 1);
        }
        return null;
    }

    // The administrator's inspector includes shadowed definitions in search order. A model
    // gets just the winners, sorted by name, without opening shadowed definitions.
    internal async Task<IReadOnlyList<SkillInfo>> ListAsync(string agent, bool includeShadowed = false)
    {
        var result = new List<SkillInfo>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var root in Roots(agent))
        foreach (var name in Discover(root.Files, root.Directory).Order(StringComparer.Ordinal))
        {
            if ((!includeShadowed && seen.Contains(name)) || Unavailable(name, root.Type))
                continue;
            try
            {
                result.Add(await BuildAsync(name, root, false, WithheldResources(name, root.Type)));
                seen.Add(name);
            }
            catch (Exception error)
                when (error
                        is IOException
                            or UnauthorizedAccessException
                            or InvalidDataException
                            or YamlDotNet.Core.YamlException
                )
            {
                Console.Error.WriteLine(
                    $"Skipping invalid skill '{name}' from {root.Type}: {error.Message}"
                );
            }
        }
        return includeShadowed ? result : result.OrderBy(info => info.Name, StringComparer.CurrentCulture).ToArray();
    }

    // The inspector can open a shadowed global document. Restrict it to the same discovered
    // names as the catalog; the path is always that skill's manifest.
    internal async Task<string?> GlobalManifestAsync(string name)
    {
        var files = PhysicalSkillFiles.Instance;
        if (Unavailable(name, "global") || !Discover(files, globalRoot).Contains(name, StringComparer.Ordinal))
            return null;
        var info = await BuildAsync(name, (globalRoot, "global", null, files), false);
        return await ReadManifestAsync(info);
    }

    private async Task<string> ReadManifestAsync(SkillInfo info) =>
        Text(info, "SKILL.md", await info.Source.ReadAllTextAsync(info.MetadataPath));

    internal async Task<(SkillInfo Info, string Content)> LoadAsync(string name, string agent) =>
        await FindAsync(
            name,
            agent,
            true,
            async info => (info, await ReadManifestAsync(info))
        );

    // Resolution shared by load and run: Agent-local, inherited, shared, global; the first valid
    // match wins.
    private async Task<T> FindAsync<T>(
        string name,
        string agent,
        bool resources,
        Func<SkillInfo, Task<T>> read
    )
    {
        ValidateName(name);
        Exception? last = null;
        foreach (var root in Roots(agent))
        {
            if (
                !root.Files.DirectoryExists(Path.Combine(root.Directory, name))
                || Unavailable(name, root.Type)
            )
                continue;
            try
            {
                return await read(
                    await BuildAsync(name, root, resources, WithheldResources(name, root.Type))
                );
            }
            catch (Exception error)
                when (error
                        is IOException
                            or UnauthorizedAccessException
                            or InvalidDataException
                            or YamlDotNet.Core.YamlException
                )
            {
                last = error;
                Console.Error.WriteLine(
                    $"Skipping invalid skill '{name}' from {root.Type}: {error.Message}"
                );
            }
        }
        throw last
            ?? new InvalidDataException(
                $"Skill '{name}' not found. Searched agent-local, inherited, shared, and global skill directories for Agent '{agent}'."
            );
    }

    private static IEnumerable<string> Discover(ISkillFiles files, string root, string relative = "")
    {
        if (!files.DirectoryExists(root))
            yield break;
        foreach (var entry in files.Entries(root).Where(entry => entry.IsDirectory))
        {
            var dir = entry.FullPath;
            if (Skip.Contains(entry.Name) || entry.IsLink)
                continue;
            var name = relative.Length == 0 ? entry.Name : relative + "/" + entry.Name;
            if (files.FileExists(Path.Combine(dir, "SKILL.md")))
                yield return name;
            else
                foreach (var nested in Discover(files, dir, name))
                    yield return nested;
        }
    }

    private static async Task<SkillInfo> BuildAsync(
        string name,
        (string Directory, string Type, string? Agent, ISkillFiles Files) root,
        bool resources,
        IReadOnlySet<string>? withheld = null
    )
    {
        var files = root.Files;
        var segments = name.Split('/');
        // A direct lookup can bypass Discover's link checks. A shared manifest reaches every Agent.
        if (root.Type == "shared" && files is PhysicalSkillFiles)
        {
            var manifest = Contained(files, root.Directory, [.. segments, "SKILL.md"],
                directoryLast: false, skipNames: false);
            if (manifest is null || !Tools.WorkspaceTools.RegularFile(manifest))
                throw new InvalidDataException($"Shared skill '{name}' needs a regular, unlinked manifest.");
        }
        var parent = root.Directory;
        for (var index = 0; index + 1 < segments.Length; index++)
        {
            parent = Path.Combine(parent, segments[index]);
            if (files.FileExists(Path.Combine(parent, "SKILL.md")))
                throw new InvalidDataException(
                    $"Skill '{name}' is inside skill '{string.Join('/', segments.Take(index + 1))}' and is treated as a bundled resource, not an independently loadable skill. Load the parent skill first, then read the referenced resource if needed."
                );
        }
        var dir = Path.Combine(root.Directory, name);
        var entry = Path.Combine(dir, "SKILL.md");
        if (!files.FileExists(entry))
            throw new InvalidDataException($"Skill '{name}' not found. Expected: {entry}.");
        var content = await files.ReadAllTextAsync(entry);
        var description = Description(content);
        var (run, runError) = Run(content, dir, files);
        var (listed, truncated) = resources ? Resources(files, dir) : (Array.Empty<string>(), false);
        if (withheld is not null)
            listed = listed.Where(file => !withheld.Contains(file)).ToArray();
        return new SkillInfo(
            name,
            description,
            dir,
            entry,
            root.Type,
            root.Agent,
            listed,
            truncated,
            run,
            runError,
            files
        )
        {
            Withheld = withheld ?? new HashSet<string>(StringComparer.Ordinal),
        };
    }

    // The skill `name` resolves to, as load and run resolve it; the caller reads inside it.
    internal Task<SkillInfo> ResolveAsync(string name, string agent) =>
        FindAsync(name, agent, false, Task.FromResult);

    // Files under `start` (the skill directory or a directory inside it) as paths relative to
    // the skill directory: links and Skip directories are left out, and so is the root SKILL.md.
    // Stops after 200 files.
    internal static (string[] Files, bool Truncated) Resources(ISkillFiles source, string root, string? start = null)
    {
        var files = new List<string>();
        var truncated = false;
        void Walk(string current)
        {
            if (truncated)
                return;
            IReadOnlyList<SkillFileEntry> entries;
            try
            {
                entries = source.Entries(current);
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                Console.Error.WriteLine($"Failed to list skill resources: {error.Message}");
                return;
            }
            foreach (
                var item in entries
                    .OrderBy(info => info.IsDirectory ? 0 : 1)
                    .ThenBy(info => info.Name, StringComparer.CurrentCulture)
            )
            {
                if (item.IsLink)
                    continue;
                if (item.IsDirectory)
                {
                    if (!Skip.Contains(item.Name))
                        Walk(item.FullPath);
                    if (truncated)
                        return;
                }
                else
                {
                    var relative = Path.GetRelativePath(root, item.FullPath)
                        .Replace(Path.DirectorySeparatorChar, '/');
                    if (relative == "SKILL.md")
                        continue;
                    if (files.Count >= 200)
                    {
                        truncated = true;
                        return;
                    }
                    files.Add(relative);
                }
            }
        }
        Walk(start ?? root);
        return (files.ToArray(), truncated);
    }

    private static string? Description(string content)
    {
        var match = FrontMatter().Match(content);
        if (match.Success)
        {
            var data = FrontMatterYaml.Parse(match.Groups[1].Value);
            if (
                data is IDictionary map
                && map["description"] is string description
                && description.Length > 0
            )
                return description;
            content = content[match.Length..];
        }
        var paragraph = new List<string>();
        var fenced = false;
        foreach (var raw in content.Split('\n').Take(40))
        {
            var line = raw.Trim();
            if (line.StartsWith("```", StringComparison.Ordinal))
            {
                fenced = !fenced;
                if (paragraph.Count > 0)
                    break;
                continue;
            }
            if (fenced)
                continue;
            if (
                line.Length == 0
                || line.StartsWith('#')
                || line.StartsWith('>')
                || Regex.IsMatch(line, "^(?:[-*+]\\s|\\d+\\.\\s)")
            )
            {
                if (paragraph.Count > 0)
                    break;
                continue;
            }
            if (line.StartsWith("<!--", StringComparison.Ordinal))
                continue;
            paragraph.Add(line);
        }
        return paragraph.Count == 0 ? null : string.Join(' ', paragraph);
    }

    [GeneratedRegex("^[a-zA-Z0-9_-]+$", RegexOptions.CultureInvariant)]
    private static partial Regex Segment();

    [GeneratedRegex("^---\\s*\\n([\\s\\S]*?)\\n---\\s*(?:\\n|$)", RegexOptions.CultureInvariant)]
    private static partial Regex FrontMatter();
}
