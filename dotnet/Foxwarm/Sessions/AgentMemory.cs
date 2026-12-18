using System.Text.Json.Nodes;
using System.Collections;
using System.Text;
using System.Text.RegularExpressions;
using Foxwarm;
using Foxwarm.Models;

namespace Foxwarm.Sessions;

internal sealed partial class AgentMemory(
    AgentCatalog agents,
    Skills skills,
    string? frameworkTemplatePath = null,
    HostModels? models = null,
    Action<string>? warning = null,
    // What the catalog may show of each skill for (Agent, Session), evaluated once per build;
    // null, or a null result, lists every skill as it is.
    Func<string, string, Func<SkillInfo, SkillAccess>?>? skillAccess = null,
    IAgentFileStore? files = null,
    // RuntimeCapabilities.MasterNode. Without master, the prompt has no agent_folder line; memory
    // block paths stay model-relative.
    bool masterNode = true,
    // The hosted tenant profile the runtime builds prompts for, recorded beside each persisted
    // snapshot (persistentMemoryProfile); null in file mode, which records none.
    string? profile = null,
    Func<bool>? simpleMode = null,
    string? operatorPrompt = null
)
{
    internal const string ProfileKey = "persistentMemoryProfile";

    internal string? Profile => profile;

    // Whether the persisted snapshot was built under this runtime's profile. A hosted runtime
    // rebuilds one built under another profile (the tenant moved) or with none recorded, once;
    // file mode never compares.
    internal bool ProfileCurrent(JsonObject envelope) =>
        profile is null || SessionWait.Text(envelope[ProfileKey]) == profile;

    // Whether the persisted snapshot can be sent to `leaf` as it is: built for that concrete
    // model, under this profile, and for its web search. A change of either rebuilds it once
    // (D-request-prefix-stability).
    internal bool SnapshotCurrent(JsonObject envelope, ConcreteHostModel leaf) =>
        ConditionalMemory.ReadCurrentModelSnapshotId(
            SessionWait.Text(envelope["persistentMemorySnapshot"]) ?? ""
        ) == leaf.Key
        && ProfileCurrent(envelope)
        && WebSearchCurrent(envelope, WebSearch(leaf));

    // Whether the persisted snapshot was built for this web-search capability, recorded beside
    // it (WebSearchKey). A snapshot recorded without one was built before the capability was a
    // condition and stays until its next rebuild.
    internal static bool WebSearchCurrent(JsonObject envelope, bool webSearch) =>
        RecordedWebSearch(envelope) is not { } built || built == webSearch;

    internal static void RecordWebSearch(JsonObject envelope, bool? webSearch)
    {
        if (webSearch is { } value)
            envelope[WebSearchKey] = value;
        else
            envelope.Remove(WebSearchKey);
    }

    internal static bool? RecordedWebSearch(JsonObject envelope) =>
        envelope[WebSearchKey] is JsonValue recorded && recorded.TryGetValue<bool>(out var built)
            ? built
            : null;

    internal const string WebSearchKey = "persistentMemoryWebSearch";

    /// <summary>Whether a selected leaf searches the web, from its normalized configuration.</summary>
    internal static bool WebSearch(ConcreteHostModel leaf) =>
        leaf.Configuration["webSearch"]?["enabled"] is JsonValue enabled
        && enabled.TryGetValue<bool>(out var on)
        && on;

    private string FilterSource(string source, string modelId, string runtime, bool? webSearch = null) =>
        ConditionalMemory.FilterConditionalMemorySource(
            source, modelId, runtime, masterNode, nodePreviews: models?.ConfigurationOwner?.PreviewDomain is not null,
            webSearch: webSearch ?? WebSearchFor(modelId)
        );

    // Whether the current configuration gives this concrete model hosted web search, for builds
    // without a selected leaf. A model the configuration doesn't list counts as searching:
    // web-search="false" blocks claim only what the configuration says.
    internal bool WebSearchFor(string modelId)
    {
        try
        {
            if (models is null || !models.Contains(modelId))
                return true;
            return models.Resolve(modelId).Configuration["webSearch"]?["enabled"] is JsonValue enabled
                && enabled.TryGetValue<bool>(out var on)
                && on;
        }
        catch (InvalidDataException)
        {
            // An unreadable models configuration says nothing about this model.
            return true;
        }
    }

    private readonly IAgentFileStore files = files ?? new FileAgentFiles(agents);
    private (string? Agent, string Path)? FrameworkReplacement()
    {
        const string mainCopy = "memory/" + FrameworkPrompt.FileName;
        if (files.FileExists(null, FrameworkPrompt.FileName)) return (null, FrameworkPrompt.FileName);
        if (files.FileExists("main", mainCopy)) return ("main", mainCopy);
        return null;
    }

    internal JsonObject InstallationPromptSource() => new()
    {
        ["path"] = files.Locator(null, FrameworkPrompt.LocalFileName),
        ["exists"] = files.FileExists(null, FrameworkPrompt.LocalFileName),
    };

    internal const string SimpleModeFileName = "simple-mode.md";

    // The bundled simple-mode section beside the framework template.
    private string? SimpleModeSectionPath() =>
        frameworkTemplatePath is not null
        && Path.GetDirectoryName(frameworkTemplatePath) is { } directory
        && File.Exists(Path.Combine(directory, SimpleModeFileName))
            ? Path.Combine(directory, SimpleModeFileName)
            : null;

    /// <summary>
    /// Whether a Session's prompt carries the simple-mode section: a top-level Session of the
    /// default Agent while the installation is in simple mode. Children never do.
    /// </summary>
    internal bool SimpleModeApplies(string agentName, bool topLevel) =>
        topLevel && agentName == WebUiMode.DefaultAgent && simpleMode?.Invoke() == true;

    /// <summary>Whether a Session authority describes a top-level Session.</summary>
    internal static bool TopLevel(System.Text.Json.Nodes.JsonObject envelope) =>
        SessionWait.Text(envelope["parentSessionId"]) is null;


    /// <summary>
    /// The framework prompt text an Agent's Sessions receive for <paramref name="modelId"/>, as
    /// <see cref="BuildAsync"/> places it before the installation additions. Null when there is none.
    /// </summary>
    internal async Task<(string Text, bool ModelDependent)?> FrameworkPromptAsync(
        string modelId,
        CancellationToken cancellationToken = default
    )
    {
        var source = FrameworkReplacement() is { } replacement
            ? await files.ReadTextAsync(replacement.Agent, replacement.Path, cancellationToken)
            : File.Exists(frameworkTemplatePath) ? await File.ReadAllTextAsync(frameworkTemplatePath, cancellationToken) : null;
        return PreviewSource(source, modelId);
    }

    internal bool HasOperatorPrompt => operatorPrompt is not null;

    internal (string Text, bool ModelDependent)? OperatorPrompt(string modelId) =>
        PreviewSource(operatorPrompt, modelId);

    private (string Text, bool ModelDependent)? PreviewSource(string? source, string modelId)
    {
        if (source is null) return null;
        var text = FilterSource(source, modelId, ConditionalMemory.FoxwarmRuntime);
        // Model conditions are `<foxwarm-if model-id="...">` blocks; runtime-only blocks are not.
        return (
            text,
            Regex.IsMatch(source, "<foxwarm-if[^>]* (?:model-id|web-search)=\"", RegexOptions.CultureInvariant)
        );
    }

    public async Task<string> BuildAsync(
        string agentName,
        string sessionId,
        string concreteModelId,
        CancellationToken cancellationToken = default,
        IReadOnlyList<string>? selection = null,
        string? externalRuntime = null,
        bool topLevel = false,
        // Whether the concrete model searches the web, read once from the leaf a request
        // selected; otherwise from the current configuration.
        bool? webSearch = null
    )
    {
        var blocks = new StringBuilder();
        var runtime = externalRuntime ?? ConditionalMemory.FoxwarmRuntime;
        var searching = webSearch ?? WebSearchFor(concreteModelId);
        if (selection is not null)
            await AppendSelectedAsync(
                blocks,
                agentName,
                sessionId,
                concreteModelId,
                runtime,
                searching,
                selection,
                cancellationToken
            );
        else
        {
            // A legacy copy still present at startup was edited and keeps replacing the bundled base.
            if (FrameworkReplacement() is (var replacementAgent, var replacement))
                AppendBlock(
                    blocks,
                    replacementAgent ?? "framework",
                    replacementAgent is null || agentName != "main" ? "inherited" : "self",
                    FrameworkReplacementModelPath(replacementAgent, replacement),
                    FilterSource(
                        await files.ReadTextAsync(replacementAgent, replacement, cancellationToken),
                        concreteModelId,
                        runtime,
                        searching
                    )
                );
            else if (File.Exists(frameworkTemplatePath))
                // The bundled base is a program resource, not Agent state.
                AppendBlock(
                    blocks,
                    "framework",
                    "inherited",
                    null,
                    FilterSource(
                        await File.ReadAllTextAsync(frameworkTemplatePath, cancellationToken),
                        concreteModelId,
                        runtime,
                        searching
                    )
                );
            if (SimpleModeApplies(agentName, topLevel) && SimpleModeSectionPath() is { } simplePath)
                AppendBlock(blocks, "framework", "inherited", null,
                    FilterSource(await File.ReadAllTextAsync(simplePath, cancellationToken), concreteModelId, runtime, searching));
            if (operatorPrompt is not null)
                AppendBlock(blocks, "framework", "inherited", null,
                    FilterSource(operatorPrompt, concreteModelId, runtime, searching));
            if (files.FileExists(null, FrameworkPrompt.LocalFileName))
                AppendBlock(
                    blocks,
                    "framework",
                    "inherited",
                    EditableFileModelPath(
                        null,
                        FrameworkPrompt.LocalFileName,
                        InstallationPromptPath
                    ),
                    FilterSource(
                        await files.ReadTextAsync(
                            null,
                            FrameworkPrompt.LocalFileName,
                            cancellationToken
                        ),
                        concreteModelId,
                        runtime,
                        searching
                    )
                );

            foreach (var sourceAgent in agents.InheritanceChain(agentName))
            {
                foreach (
                    var entry in files
                        .List(sourceAgent, "memory", "*.md")
                        .OrderBy(item => item.Name, StringComparer.Ordinal)
                )
                {
                    var fileName = entry.Name;
                    var path = MemoryPromptPath(fileName);
                    if (
                        fileName == FrameworkPrompt.FileName
                        || fileName.Equals("ONBOOT.md", StringComparison.OrdinalIgnoreCase)
                    )
                        continue;
                    if (entry.IsLink)
                        throw new InvalidDataException(
                            "Agent memory file cannot be a symbolic link."
                        );
                    var (visible, body) = FilterFrontMatter(
                        await files.ReadTextAsync(
                            sourceAgent,
                            "memory/" + fileName,
                            cancellationToken
                        ),
                        sessionId
                    );
                    if (visible)
                        AppendBlock(
                            blocks,
                            sourceAgent,
                            sourceAgent == agentName ? "self" : "inherited",
                            path,
                            FilterSource(body, concreteModelId, runtime, searching)
                        );
                }
            }
        }
        var listed = await skills.ListAsync(agentName);
        cancellationToken.ThrowIfCancellationRequested();
        var access = listed.Count > 0 ? skillAccess?.Invoke(agentName, sessionId) : null;
        var catalog = listed
            .Select(skill => (Skill: skill, Access: access?.Invoke(skill) ?? SkillAccess.Run))
            .Where(entry => entry.Access != SkillAccess.Hidden)
            .Select(entry =>
                entry.Access == SkillAccess.Run || entry.Skill.Run is null
                    ? entry.Skill
                    : entry.Skill with { Run = null }
            )
            .ToArray();
        if (catalog.Length > 0)
        {
            blocks.Append(
                "\n\nThe following skills provide specialized instructions for specific tasks.\nWhen a task matches a skill's description, run `ctl skill load <name>`\nto load its full instructions and resource list.\n"
            );
            // Only a catalog that lists a runnable skill gains the sentence and <run>/<args> elements;
            // any other catalog keeps its bytes (D-request-prefix-stability).
            if (catalog.Any(skill => skill.Run is not null))
                blocks.Append(RunnableSkillsSentence).Append('\n');
            blocks.Append(
                "Read listed resources only when the loaded skill or current task needs them:\n<available_skills>\n"
            );
            foreach (var skill in catalog)
            {
                blocks
                    .Append("  <skill><name>")
                    .Append(Xml(skill.Name))
                    .Append("</name><description>")
                    .Append(Xml(skill.Description ?? ""))
                    .Append("</description><source>")
                    .Append(skill.SourceType)
                    .Append("</source>");
                if (skill.Run is { } run)
                {
                    blocks.Append("<run>").Append(Xml(run.Effect)).Append("</run>");
                    if (run.ArgsText is { } args)
                        blocks.Append("<args>").Append(Xml(args)).Append("</args>");
                }
                blocks.Append("</skill>\n");
            }
            blocks.Append("</available_skills>\n");
        }
        var directory = masterNode
            ? $"--- DIRECTORIES ---\n- agent_folder: {agents.AgentDirectory(agentName)}"
            : "";
        var bodyText = blocks.ToString().Trim();
        var composed =
            directory.Length == 0 ? bodyText
            : bodyText.Length == 0 ? directory
            : bodyText + "\n\n" + directory;
        if (externalRuntime is not null)
            return composed;
        var snapshot = ConditionalMemory.BuildCurrentModelSnapshot(concreteModelId, composed);
        var size = MemorySize.Measure(snapshot, models?.Capture());
        if (!size.OverThreshold)
            return snapshot;
        (warning ?? Console.Error.WriteLine)(
            $"Memory warning: Agent={agentName} Session={sessionId} bytes={size.Bytes} estimatedTokens={size.EstimatedTokens} contextPercent={MemorySize.Percent(size.ContextFraction!.Value)} thresholdPercent={MemorySize.Percent(size.ThresholdFraction)}"
        );
        return snapshot + "\n\n" + size.Notice();
    }

    internal const string RunnableSkillsSentence =
        "A skill with a `<run>` element can also be run directly, without loading it, with `ctl skill run <name> --args @args` and the arguments object in `values.args`. `<run>` says what running it does; `<args>` is the JSON Schema of its arguments, and a skill without `<args>` takes none.";

    private static string Xml(string value) =>
        value
            .Replace("&", "&amp;", StringComparison.Ordinal)
            .Replace("<", "&lt;", StringComparison.Ordinal)
            .Replace(">", "&gt;", StringComparison.Ordinal);

    // Relative to the installation root, matching the framework prompt's own spelling.
    internal const string InstallationPromptPath = "agents/" + FrameworkPrompt.LocalFileName;

    // The installation addition's or retained framework copy's path when it is a regular
    // editable file; a link or other special file gets none.
    private string? EditableFileModelPath(string? agent, string path, string modelPath)
    {
        try
        {
            return files.Kind(agent, path) is { Kind: "file" } ? modelPath : null;
        }
        catch (IOException)
        {
            return null;
        }
    }

    private string? FrameworkReplacementModelPath(string? replacementAgent, string path) =>
        replacementAgent is null
            ? EditableFileModelPath(null, path, "agents/" + FrameworkPrompt.FileName)
            : EditableFileModelPath(
                replacementAgent,
                path,
                MemoryPromptPath(FrameworkPrompt.FileName)
            );

    // Relative to the Agent's memory directory (the form `ctl memory` takes). A name that still
    // looks like its optional `memory/` prefix is shown with `./` so ctl memory reads the same file.
    private static string MemoryPromptPath(string memoryRelative)
    {
        var path = memoryRelative.Replace(Path.DirectorySeparatorChar, '/');
        return path == "memory" || path.StartsWith("memory/", StringComparison.Ordinal)
            ? "./" + path
            : path;
    }

    // Whether `full` is inside `root`, and its relative path when it is.
    internal static bool Inside(string root, string full, out string relative)
    {
        relative = Path.GetRelativePath(root, full);
        return relative != "."
            && relative != ".."
            && !relative.StartsWith(".." + Path.DirectorySeparatorChar, StringComparison.Ordinal)
            && !Path.IsPathRooted(relative);
    }

    private void AppendBlock(
        StringBuilder output,
        string agent,
        string ownership,
        string? path,
        string body
    )
    {
        output.Append("\n<memory_file agent=").Append(agent).Append("; ownership=").Append(ownership);
        if (path is not null)
            output.Append("; path=").Append(path);
        output.Append(">\n").Append(body).Append("\n</memory_file>");
    }

    private static (bool Visible, string Body) FilterFrontMatter(string content, string sessionId)
    {
        var match = FrontMatter().Match(content);
        if (!match.Success)
            return (true, content);
        var body = content[match.Length..];
        object? parsed;
        try
        {
            parsed = FrontMatterYaml.Parse(match.Groups[1].Value);
        }
        catch (YamlDotNet.Core.YamlException)
        {
            return (true, body);
        }
        if (parsed is not IDictionary metadata)
            return (true, body);
        var include = Patterns(metadata["include-session"]);
        var exclude = Patterns(metadata["exclude-session"]);
        if (exclude is not null && exclude.Any(pattern => Matches(pattern, sessionId)))
            return (false, body);
        if (include is not null && !include.Any(pattern => Matches(pattern, sessionId)))
            return (false, body);
        return (true, body);
    }

    private static string[]? Patterns(object? raw)
    {
        if (raw is null)
            return null;
        if (raw is string one)
            return one.Trim().Length == 0 ? [] : [one.Trim()];
        if (raw is not IList list)
            return null;
        var patterns = new List<string>();
        foreach (var entry in list)
        {
            if (entry is not string text)
                return null;
            if (text.Trim().Length > 0)
                patterns.Add(text.Trim());
        }
        return [.. patterns];
    }

    private static bool Matches(string pattern, string sessionId)
    {
        var expression = new StringBuilder("^");
        for (var index = 0; index < pattern.Length; index++)
        {
            var current = pattern[index];
            if (current == '*')
            {
                if (index + 1 < pattern.Length && pattern[index + 1] == '*')
                {
                    while (index + 1 < pattern.Length && pattern[index + 1] == '*')
                        index++;
                    expression.Append(".*");
                }
                else
                    expression.Append("[^/]*");
            }
            else if (current == '?')
                expression.Append("[^/]");
            else
                expression.Append(Regex.Escape(current.ToString()));
        }
        return Regex.IsMatch(
            sessionId,
            expression.Append('$').ToString(),
            RegexOptions.CultureInvariant
        );
    }

    [GeneratedRegex(
        "^---[ \\t]*(?:\\r?\\n)([\\s\\S]*?)(?:\\r?\\n)---[ \\t]*(?:\\r?\\n|$)",
        RegexOptions.CultureInvariant
    )]
    private static partial Regex FrontMatter();
}
