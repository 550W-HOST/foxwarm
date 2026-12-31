using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Proposals;

// The file a memory or skill proposal names, resolved inside its Agent's directories.
internal sealed record ResolvedProposalFile(
    string Path,
    bool Exists,
    IAgentStore? Store = null,
    string? Agent = null
)
{
    internal async Task<(string Text, long Generation)> ReadAsync(CancellationToken token)
    {
        if (Store is null)
            return (await MemoryTools.ReadText(Path, token), 0);
        var content = await Store.ReadAsync(Agent, Path, token);
        return (MemoryTools.DecodeText(content.Bytes), content.Generation);
    }

    internal Task WriteAsync(string text, long generation, CancellationToken token)
    {
        if (Store is not null)
            return Store.WriteAsync(
                Agent,
                Path,
                System.Text.Encoding.UTF8.GetBytes(text),
                generation,
                token
            );
        if (!Exists)
            Directory.CreateDirectory(System.IO.Path.GetDirectoryName(Path)!);
        return MemoryTools.WriteAtomic(Path, text, token);
    }
}

// Resolves proposal targets with the memory tools' and skills' containment rules. Only an
// Agent's memory files, the installation's framework addition, and local or shared skill files
// are editable targets; everything else is a note.
internal sealed class ProposalTargets(SessionManager manager)
{
    internal const string Framework = "framework";
    private const int ListedMemoryFiles = 100;
    private const int MemoryDepth = 4;

    // The files that these Agents keep in subdirectories of their memory, for a producer's
    // instruction, or empty when none does. No Session loads them, so its prompt doesn't show
    // them. The list is bounded; it says how many files it leaves out.
    internal string NestedMemoryFiles(IReadOnlyCollection<string> agents)
    {
        var lines = new List<string>();
        var left = ListedMemoryFiles;
        foreach (var agent in agents)
        {
            var files = new List<string>();
            var folders = new Queue<string>(["memory"]);
            var visited = 0;
            while (folders.Count > 0 && visited++ < ListedMemoryFiles)
            {
                var folder = folders.Dequeue();
                foreach (var entry in manager.FolderFiles.List(agent, folder))
                {
                    if (entry.IsLink || entry.Name.StartsWith('.'))
                        continue;
                    var path = folder + "/" + entry.Name;
                    if (!entry.IsDirectory)
                    {
                        if (
                            folder != "memory"
                            && entry.Name.EndsWith(".md", StringComparison.Ordinal)
                        )
                            files.Add(path["memory/".Length..]);
                    }
                    else if (path.Count(c => c == '/') < MemoryDepth)
                        folders.Enqueue(path);
                }
            }
            if (files.Count == 0)
                continue;
            var shown = files.Take(left).ToArray();
            left -= shown.Length;
            lines.Add(
                $"- {agent}: "
                    + string.Join(", ", shown)
                    + (files.Count > shown.Length ? $" (+{files.Count - shown.Length} more)" : "")
            );
        }
        return string.Join('\n', lines);
    }

    internal bool AgentExists(string agent) =>
        agent == Framework || (IsAgentName(agent) && manager.AgentMetadata.Exists(agent));

    private static bool IsAgentName(string agent)
    {
        try
        {
            AgentCatalog.ValidateName(agent);
            return true;
        }
        catch (InvalidDataException)
        {
            return false;
        }
    }

    internal ResolvedProposalFile Resolve(string kind, ProposalTarget target)
    {
        var shared = kind == "skill" && target.Agent == Skills.SharedDirectory;
        if (!shared && !AgentExists(target.Agent))
            throw new InvalidDataException($"Agent `{target.Agent}` does not exist.");
        ResolvedProposalFile Stored(IAgentStore store, string? agent, string path)
        {
            if (AgentFilePaths.Problem(path) is { } problem)
                throw new InvalidDataException(problem);
            var kind = store.Kind(agent, path);
            if (kind?.Kind == "directory")
                throw new InvalidDataException("The target names a directory.");
            return new(path, kind != null, store, agent);
        }
        string full;
        if (kind == "memory")
        {
            var file = target.File ?? throw new InvalidDataException("target.file is required.");
            if (target.Agent == Framework)
            {
                if (file != FrameworkPrompt.LocalFileName)
                    throw new InvalidDataException(
                        $"The only editable framework file is `{FrameworkPrompt.LocalFileName}`; propose other framework changes as a note."
                    );
                if (manager.AgentStore is { } store)
                    return Stored(store, null, file);
                full = manager.AgentMetadata.FrameworkLocalPath;
            }
            else
            {
                if (
                    !file.EndsWith(".md", StringComparison.Ordinal)
                    || MemoryTools.RelativeName(file) != file
                )
                    throw new InvalidDataException(
                        "target.file must be a .md file, relative to the Agent's memory directory, such as MEMORY.md."
                    );
                if (manager.AgentStore is { } store)
                    return Stored(store, target.Agent, MemoryTools.ResolveStorePath(file));
                full = MemoryTools.ResolvePath(manager, target.Agent, file);
            }
        }
        else if (kind == "skill")
        {
            if (target.Agent == Framework)
                throw new InvalidDataException(
                    "Global and bundled skills cannot be edited; propose the change as a note."
                );
            var skill = target.Skill ?? throw new InvalidDataException("target.skill is required.");
            Skills.ValidateName(skill);
            var relative = target.Path ?? "SKILL.md";
            if (
                relative.Contains('\\')
                || relative.Contains(':')
                || Path.IsPathRooted(relative)
                || relative.Split('/').Any(segment => segment.Length == 0 || segment is "." or "..")
            )
                throw new InvalidDataException(
                    "target.path must be a relative path inside the skill directory."
                );
            if (manager.AgentStore is { } store)
                return shared
                    ? Stored(store, null, $"{Skills.SharedDirectory}/{skill}/{relative}")
                    : Stored(store, target.Agent, $"skills/{skill}/{relative}");
            var root = shared
                ? Path.Combine(manager.AgentMetadata.AgentRoot, Skills.SharedDirectory)
                : Path.Combine(manager.AgentMetadata.SourceDirectory(target.Agent), "skills");
            if (shared && new DirectoryInfo(root).LinkTarget is not null)
                throw new InvalidDataException(
                    "The shared skills folder cannot be a symbolic link."
                );
            full = Path.GetFullPath(Path.Combine(root, skill, relative));
            if (
                !full.StartsWith(
                    Path.GetFullPath(root) + Path.DirectorySeparatorChar,
                    StringComparison.Ordinal
                )
            )
                throw new InvalidDataException("target.path leaves the skill directory.");
            // No existing component may be a link.
            var current = Path.GetFullPath(root);
            foreach (
                var segment in Path.GetRelativePath(current, full)
                    .Split(Path.DirectorySeparatorChar)
            )
            {
                current = Path.Combine(current, segment);
                if (
                    (File.Exists(current) || Directory.Exists(current))
                    && (File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0
                )
                    throw new InvalidDataException("Skill paths cannot be symbolic links.");
            }
            if (Directory.Exists(full))
                throw new InvalidDataException("target.path names a directory.");
        }
        else
            throw new InvalidDataException($"A {kind} proposal has no file target.");
        return new ResolvedProposalFile(full, File.Exists(full));
    }
}

// What a producer answered, after host validation.
internal sealed record ProposalAnswer(
    IReadOnlyList<ProposalDraft> Proposals,
    IReadOnlyList<string> Errors,
    string? None,
    JsonArray Covered,
    JsonArray Dropped
)
{
    internal bool Valid => Errors.Count == 0;
    internal bool FormatError { get; init; }
    internal bool MissingDecisions { get; init; }
}

// Host-side checks for a producer's final answer: one fenced json block with `proposals` and
// `none` (and, for fact promotion, `covered` and `dropped`). Each problem is reported with the
// proposal's number so one repair message can name them all.
internal sealed class ProposalValidator
{
    // Characters a memory proposal may add to a file (design: about a few lines).
    internal const int MemoryAdditionLimit = 800;
    private const int RuleLimit = 1200;
    internal const int ReasonLimit = 400;
    private const int DetailsLimit = 4000;
    private const int QuoteLimit = 400;
    internal const int ContentLimit = 20000;

    internal required ProposalTargets Targets { get; init; }
    internal required int MaxProposals { get; init; }

    // The producer's Agent and installation targets.
    internal required IReadOnlySet<string> TargetAgents { get; init; }

    // The Agent a note without a valid owner falls back to.
    internal required string DefaultAgent { get; init; }

    // Null when a locator resolves, otherwise why not.
    internal required Func<string, string?> CheckEvidence { get; init; }

    // Fact promotion: the facts of the input by hash, and whether the recurrence rule applies.
    internal IReadOnlyDictionary<string, IReadOnlyList<FactOccurrence>>? Facts { get; init; }

    // Manual review: what its Session's messages show, and where its relative paths start.
    internal ReviewEvidence? Session { get; init; }

    // Reads as the reviewing Session, while its job runs.
    internal ReviewRead? Read { get; set; }

    internal static readonly Regex Fence = new(
        "```json[ \\t]*\\r?\\n(?<body>[\\s\\S]*?)\\r?\\n```",
        RegexOptions.Compiled
    );

    internal static JsonObject? ExtractJson(string text, out string? error)
    {
        error = null;
        var matches = Fence.Matches(text);
        var body = matches.Count > 0 ? matches[^1].Groups["body"].Value : text.Trim();
        if (matches.Count == 0 && !body.StartsWith('{'))
        {
            error = "The answer has no fenced json block.";
            return null;
        }
        try
        {
            if (JsonNode.Parse(body) is JsonObject value)
                return value;
            error = "The json block must contain one object.";
        }
        catch (JsonException parse)
        {
            error = "The json block is not valid JSON: " + parse.Message;
        }
        return null;
    }

    internal async Task<ProposalAnswer> ValidateAsync(string text, CancellationToken token)
    {
        var errors = new List<string>();
        var drafts = new List<ProposalDraft>();
        var value = ExtractJson(text, out var parseError);
        if (value is null)
            return new([], [parseError!], null, [], []) { FormatError = true };
        var none = SessionWait.Text(value["none"]);
        var items = value["proposals"] as JsonArray ?? [];
        if (value["proposals"] is not null and not JsonArray)
            errors.Add("`proposals` must be an array.");
        if (items.Count > MaxProposals)
            errors.Add($"At most {MaxProposals} proposals; keep the most valuable ones.");
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var shownFiles = new HashSet<string>(StringComparer.Ordinal);
        for (var index = 0; index < items.Count; index++)
        {
            var prefix = $"Proposal {index + 1}: ";
            if (items[index] is not JsonObject item)
            {
                errors.Add(prefix + "must be an object.");
                continue;
            }
            var problems = new List<string>();
            var draft = await DraftAsync(item, problems, shownFiles, token);
            if (problems.Count > 0)
            {
                errors.AddRange(problems.Select(problem => prefix + problem));
                continue;
            }
            if (drafts.Count < MaxProposals && seen.Add(draft!.TargetKey + "\0" + draft.RuleKey))
                drafts.Add(draft);
        }
        if (errors.Count == 0 && drafts.Count == 0 && string.IsNullOrWhiteSpace(none))
            errors.Add("When `proposals` is empty, say why in `none`.");
        if (Facts is null)
            return new(drafts, errors, none, [], []);

        var remaining = Facts
            .Where(p => p.Value.Any(f => f.State == FactStates.Pending))
            .Select(p => p.Key)
            .ToHashSet(StringComparer.Ordinal);
        foreach (var draft in drafts)
        foreach (var locator in draft.Evidence)
            remaining.Remove(locator[5..]);
        JsonArray Decisions(string name, string key)
        {
            var valid = new JsonArray();
            var invalidIds = new HashSet<string>(StringComparer.Ordinal);
            var malformed = false;
            if (value[name] is not null and not JsonArray)
                errors.Add($"`{name}` must be an array.");
            foreach (var node in value[name] as JsonArray ?? [])
            {
                if (
                    node is not JsonObject entry
                    || entry["facts"] is not JsonArray { Count: > 0 } ids
                    || string.IsNullOrWhiteSpace(SessionWait.Text(entry[key]))
                )
                {
                    malformed = true;
                    continue;
                }
                var hashes = new HashSet<string>(StringComparer.Ordinal);
                var invalid = false;
                foreach (var hash in FactPromotion.Hashes(entry))
                {
                    if (!hashes.Add(hash) || !remaining.Contains(hash))
                    {
                        invalidIds.Add(hash);
                        invalid = true;
                    }
                }
                if (invalid)
                    continue;
                if (hashes.Count != ids.Count)
                {
                    malformed = true;
                    continue;
                }
                remaining.ExceptWith(hashes);
                valid.Add(entry.DeepClone());
            }
            if (malformed)
                errors.Add($"Each {name} entry needs facts and {key}.");
            if (invalidIds.Count > 0)
            {
                const int limit = 8;
                var examples = invalidIds
                    .Take(limit)
                    .Select(hash => "fact:" + hash[..Math.Min(64, hash.Length)]);
                var suffix = invalidIds.Count > limit ? $" (+{invalidIds.Count - limit} more)" : "";
                errors.Add(
                    $"{name} must reference only undecided [pending] facts in this batch, once each. Invalid IDs: {string.Join(", ", examples)}{suffix}"
                );
            }
            return valid;
        }
        var covered = Decisions("covered", "where");
        var dropped = Decisions("dropped", "reason");
        var missing = remaining.Count > 0 && drafts.Count < MaxProposals;
        if (missing)
            errors.Add(
                "Missing decisions for: "
                    + string.Join(", ", remaining.Select(hash => "fact:" + hash))
            );
        return new(drafts, errors, none, covered, dropped) { MissingDecisions = missing };
    }

    private async Task<ProposalDraft?> DraftAsync(
        JsonObject item,
        List<string> problems,
        HashSet<string> shownFiles,
        CancellationToken token
    )
    {
        var kind = SessionWait.Text(item["kind"]);
        if (kind is not ("memory" or "skill" or "note"))
        {
            problems.Add("kind must be memory, skill or note.");
            return null;
        }
        var targetValue = item["target"] as JsonObject;
        if (targetValue is null)
        {
            problems.Add("target must be an object.");
            return null;
        }
        var target = ProposalTarget.FromJson(targetValue);
        var rule = SessionWait.Text(item["rule"])?.Trim() ?? "";
        var reason = SessionWait.Text(item["reason"])?.Trim() ?? "";
        if (rule.Length is 0 or > RuleLimit)
            problems.Add($"rule must be 1 to {RuleLimit} characters.");
        if (reason.Length is 0 or > ReasonLimit)
            problems.Add($"reason must be one line of at most {ReasonLimit} characters.");
        var confidence = SessionWait.Text(item["confidence"]) is "high" or "medium" or "low"
            ? SessionWait.Text(item["confidence"])
            : null;
        var evidence = (item["evidence"] as JsonArray ?? [])
            .Select(SessionWait.Text)
            .OfType<string>()
            .Select(locator => locator.Trim())
            .Where(locator => locator.Length > 0)
            .Distinct(StringComparer.Ordinal)
            .ToArray();
        if (evidence.Length == 0)
            problems.Add("evidence must list at least one locator.");
        foreach (var locator in evidence)
            if (CheckEvidence(locator) is { } invalid)
                problems.Add(invalid);
        var (basis, quote) =
            problems.Count > 0 ? (null, null)
            : Facts is not null ? (CheckRecurrence(evidence, problems), null)
            : CheckBasis(item, evidence, problems);
        var editsValue = item["edits"] as JsonArray;
        var edits = new List<ProposalEdit>();
        foreach (var edit in editsValue ?? [])
        {
            if (
                edit is not JsonObject pair
                || SessionWait.Text(pair["oldText"]) is not { } oldText
                || SessionWait.Text(pair["newText"]) is not { } newText
            )
            {
                problems.Add("each edit needs string oldText and newText.");
                return null;
            }
            edits.Add(new ProposalEdit(oldText, newText));
        }
        if (kind == "note")
        {
            if (edits.Count > 0)
                problems.Add("a note has no edits; put the proposed text in details.");
            if (basis == ProposalBasis.Wrong)
                problems.Add(
                    "basis wrong is for memory and skills. A note needs basis repeated or stated, or drop the proposal."
                );
            var path = target.File?.Trim();
            string? root = null;
            var component = target.Component?.Trim();
            if (string.IsNullOrEmpty(path) == string.IsNullOrEmpty(component))
                problems.Add(
                    "a note's target needs either file, the path of one project file, or component, the Foxwarm tool, command or bundled skill with the defect."
                );
            else if (!string.IsNullOrEmpty(path))
            {
                // Facts come from other Sessions, so there is no directory to find the file from.
                if (Facts is not null)
                    problems.Add(
                        "fact promotion can't check a project file, so it files no note about one. Name a Foxwarm component if that is the cause; otherwise drop the facts."
                    );
                else if (problems.Count == 0)
                    (path, root) = await CheckProjectFile(path, problems, token);
            }
            var details = SessionWait.Text(item["details"])?.Trim();
            if (details is { Length: > DetailsLimit })
                problems.Add($"details must be at most {DetailsLimit} characters.");
            var owner =
                Targets.AgentExists(target.Agent) && target.Agent != ProposalTargets.Framework
                    ? target.Agent
                    : DefaultAgent;
            return problems.Count > 0
                ? null
                : new ProposalDraft(
                    kind,
                    string.IsNullOrEmpty(path)
                        ? new ProposalTarget(owner, Component: component)
                        : new ProposalTarget(
                            owner,
                            File: path,
                            Root: root,
                            Node: Session?.Node
                        ),
                    rule,
                    reason,
                    [],
                    null,
                    confidence,
                    evidence,
                    Details: string.IsNullOrEmpty(details) ? null : details,
                    Basis: basis,
                    Quote: quote
                );
        }
        if (!TargetAgents.Contains(target.Agent))
        {
            problems.Add(
                $"target.agent `{target.Agent}` is not editable from here; use one of {string.Join(", ", TargetAgents.Order(StringComparer.Ordinal))}, or a note."
            );
            return null;
        }
        ResolvedProposalFile file;
        try
        {
            file = Targets.Resolve(kind, target);
        }
        catch (InvalidDataException error)
        {
            problems.Add(error.Message);
            return null;
        }
        var create =
            item["create"] is JsonValue flag && flag.TryGetValue<bool>(out var creates) && creates;
        var content = create ? SessionWait.Text(item["content"]) : null;
        target =
            kind == "memory"
                ? new ProposalTarget(target.Agent, File: target.File)
                : new ProposalTarget(
                    target.Agent,
                    Skill: target.Skill,
                    Path: target.Path ?? "SKILL.md"
                );
        if (create)
        {
            if (kind != "skill")
                problems.Add("only skill files can be created; edit an existing memory file.");
            else if (file.Exists)
                problems.Add("the file already exists; edit it instead of creating it.");
            else if (string.IsNullOrWhiteSpace(content) || content.Length > ContentLimit)
                problems.Add($"create needs content of at most {ContentLimit} characters.");
            if (edits.Count > 0)
                problems.Add("a created file has content, not edits.");
            if (basis == ProposalBasis.Wrong)
                problems.Add("a new file corrects no sentence; edit the file that is wrong.");
            return problems.Count > 0
                ? null
                : new ProposalDraft(
                    kind,
                    target,
                    rule,
                    reason,
                    [],
                    content,
                    confidence,
                    evidence,
                    Basis: basis,
                    Quote: quote
                );
        }
        if (edits.Count == 0)
        {
            problems.Add("edits must list at least one exact replacement.");
            return null;
        }
        if (!file.Exists)
        {
            problems.Add(
                kind == "skill"
                    ? "the skill file does not exist; load the skill, or create the file with create:true and content."
                    : "the memory file does not exist; use an existing one or drop the proposal."
            );
            return null;
        }
        var (current, _) = await file.ReadAsync(token);
        string updated;
        try
        {
            updated = ProposalText.Apply(current, edits);
        }
        catch (InvalidDataException error)
        {
            // Only text the Session has in its prompt, or one of its skills. Files in memory
            // subdirectories are read through memory read and its permission.
            var nested = kind == "memory" && target.File!.Contains('/');
            var shown =
                nested
                    ? $" Read {Describe(kind, target)} again with memory read and copy oldText from it."
                : target.Agent != Skills.SharedDirectory && shownFiles.Add(Describe(kind, target))
                    ? $" Current text of {Describe(kind, target)}:\n{Bounded(current)}"
                    : "";
            problems.Add(error.Message + shown);
            return null;
        }
        if (kind == "memory" && ProposalText.Added(edits, null) > MemoryAdditionLimit)
            problems.Add(
                $"a memory proposal adds at most {MemoryAdditionLimit} characters; shorten the rule."
            );
        if (basis == ProposalBasis.Wrong)
        {
            if (!Contains(current, quote!))
                problems.Add("quote must be the wrong sentence exactly as the target file has it.");
            else if (Contains(updated, quote!))
                problems.Add("the edits leave the quoted wrong sentence in place; replace it.");
        }
        return problems.Count > 0
            ? null
            : new ProposalDraft(
                kind,
                target,
                rule,
                reason,
                edits,
                null,
                confidence,
                evidence,
                ProposalText.Sha256(current),
                Basis: basis,
                Quote: quote
            );
    }

    private static bool Contains(string text, string value)
    {
        static string Fold(string text) =>
            string.Join(' ', text.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
        return Fold(text).Contains(Fold(value), StringComparison.Ordinal);
    }

    private static bool IsAbsolute(string path) =>
        path.StartsWith('/')
        || path.StartsWith('~')
        || path.StartsWith('\\')
        || path.Length > 2 && path[1] == ':';

    // Why a manual review's proposal is worth making, checked against its Session.
    private (string? Basis, string? Quote) CheckBasis(
        JsonObject item,
        string[] evidence,
        List<string> problems
    )
    {
        var basis = SessionWait.Text(item["basis"]);
        var quote = SessionWait.Text(item["quote"])?.Trim();
        if (string.IsNullOrEmpty(quote))
            quote = null;
        if (quote is { Length: > QuoteLimit })
            problems.Add($"quote must be at most {QuoteLimit} characters.");
        switch (basis)
        {
            case ProposalBasis.Repeated:
                if (Session is { } places && !places.SeparatePlaces(evidence))
                    problems.Add(
                        "basis repeated needs at least two separate places in evidence, one for each time it happened. If it happened once, drop the proposal."
                    );
                // The user's words are welcome here too, when they really are the user's.
                if (quote is not null && Session?.UserWrote(evidence, quote) == false)
                    quote = null;
                break;
            case ProposalBasis.Stated:
                if (quote is null)
                    problems.Add("basis stated needs the user's exact words in quote.");
                else if (Session?.UserWrote(evidence, quote) == false)
                    problems.Add(
                        "quote is not in a user message cited as evidence. Copy one unbroken passage of the user's message and cite that message; if the user didn't say it, drop the proposal."
                    );
                // Naming the words makes the model tell a standing rule from a firm instruction.
                else if (
                    ProposalText.Normalize(SessionWait.Text(item["lasting"]) ?? "")
                        is not { Length: > 0 } lasting
                    || !ProposalText.Normalize(quote).Contains(lasting, StringComparison.Ordinal)
                )
                    problems.Add(
                        "lasting must be the words in quote, copied without explanation, that say it holds beyond this work, such as \"from now on\". If there are none, drop the proposal."
                    );
                break;
            case ProposalBasis.Wrong:
                if (quote is null)
                    problems.Add("basis wrong needs the wrong sentence in quote.");
                break;
            default:
                problems.Add("basis must be repeated, stated or wrong.");
                break;
        }
        return (basis, quote);
    }

    // A note about a project file: the file still exists and this work isn't changing it.
    // Returns the path to file and, when it is relative, the directory it starts from.
    private async Task<(string Path, string? Root)> CheckProjectFile(
        string path,
        List<string> problems,
        CancellationToken token
    )
    {
        var root = IsAbsolute(path) ? null : Session?.Cwd;
        if (Session is null)
            return (path, root);
        var result = Read is null ? null : await Read(path, token);
        // A Session without a directory works in the file tools' default one, which only the
        // read itself tells.
        var found = SessionWait.Text(result?.ResolvedPaths?.FirstOrDefault()?["resolved"]);
        if (Session.Changed(path) || found is not null && Session.Changed(found))
        {
            problems.Add(
                $"{path} was edited, moved or deleted in the reviewed range; that work covers it. Drop the proposal."
            );
            return (path, root);
        }
        var read = result?.Response;
        // Anything but a clear "not found" (an offline Node, a refusal) says nothing about it.
        if (ToolFailure.Message(read) is { } failure)
        {
            if (MissingFile.IsMatch(failure))
                problems.Add(
                    $"{path} was not found from this Session's working directory. Give the path of a file that exists, or drop the proposal."
                );
        }
        else if (
            SessionWait
                .Text(read?["output"])
                ?.StartsWith("Directory listing for `", StringComparison.Ordinal) == true
        )
            problems.Add(
                $"{path} is a directory. Give the path of one file that exists, or drop the proposal."
            );
        if (root is not null || found is null || IsAbsolute(path))
            return (path, root);
        var name = "/" + path.Replace('\\', '/');
        return found.Replace('\\', '/').EndsWith(name, StringComparison.Ordinal)
            ? (path, found[..^name.Length])
            : (found, null);
    }

    private static readonly Regex MissingFile = new(
        @"\bfile\b.*\bnot found\b|\bENOENT\b",
        RegexOptions.IgnoreCase | RegexOptions.Compiled
    );

    // Fact promotion's recurrence rule: facts from at least two Sessions or two Agents, or one
    // standing preference or decision the user stated. At least one cited fact must still be
    // pending, so decided clusters don't come back on their own. Returns the basis it found.
    private string? CheckRecurrence(string[] evidence, List<string> problems)
    {
        var facts = evidence
            .Where(locator => locator.StartsWith("fact:", StringComparison.Ordinal))
            .SelectMany(locator => Facts!.TryGetValue(locator[5..], out var found) ? found : [])
            .ToArray();
        if (facts.Length == 0)
        {
            problems.Add("cite the facts it promotes as fact:<hash>.");
            return null;
        }
        if (facts.All(fact => fact.State != FactStates.Pending))
        {
            problems.Add("every cited fact was already decided; cite at least one new fact.");
            return null;
        }
        var sessions = facts.Select(fact => fact.SessionId).Distinct().Count();
        var agents = facts.Select(fact => fact.Agent).Distinct().Count();
        var standing = facts.Any(fact =>
            fact.Kind is "preference" or "decision" && fact.AttributedTo == "user"
        );
        if (sessions < 2 && agents < 2 && !standing)
            problems.Add(
                "its facts come from one Session; promote only lessons that recur in at least two Sessions, or a standing preference or decision the user stated."
            );
        return standing ? ProposalBasis.Stated : ProposalBasis.Repeated;
    }

    internal static string Describe(string kind, ProposalTarget target) =>
        kind switch
        {
            "memory" => $"{target.Agent}/memory/{target.File}",
            "skill" when target.Agent == Skills.SharedDirectory =>
                $"{Skills.SharedDirectory}/{target.Skill}/{target.Path ?? "SKILL.md"}",
            "skill" => $"{target.Agent} skill {target.Skill}/{target.Path ?? "SKILL.md"}",
            _ =>
                $"note for {target.Agent}: {target.File ?? (target.Component is { } component ? "Foxwarm " + component : target.About)}",
        };

    private static string Bounded(string text) =>
        text.Length <= 12000 ? text : text[..6000] + "\n[…]\n" + text[^6000..];
}
