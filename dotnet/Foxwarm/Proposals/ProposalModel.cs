using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Proposals;

// One exact replacement, with the `edit` tool's semantics: oldText occurs exactly once in the
// file the proposal was validated against.
internal sealed record ProposalEdit(string OldText, string NewText)
{
    internal JsonObject ToJson() => new() { ["oldText"] = OldText, ["newText"] = NewText };
}

// What a proposal changes. memory: Agent and a file in its memory directory. skill: Agent,
// Agent-local skill and a file inside it (SKILL.md by default). note: the Agent whose Sessions
// should judge it, and either a project file or the Foxwarm tool, command or bundled skill with
// a defect. Root and Node say where a relative project file was seen. Older notes have only
// About, free text.
internal sealed record ProposalTarget(
    string Agent,
    string? File = null,
    string? Skill = null,
    string? Path = null,
    string? About = null,
    string? Component = null,
    string? Root = null,
    string? Node = null
)
{
    internal JsonObject ToJson()
    {
        var result = new JsonObject { ["agent"] = Agent };
        if (File is not null)
            result["file"] = File;
        if (Skill is not null)
            result["skill"] = Skill;
        if (Path is not null)
            result["path"] = Path;
        if (About is not null)
            result["about"] = About;
        if (Component is not null)
            result["component"] = Component;
        if (Root is not null)
            result["root"] = Root;
        if (Node is not null)
            result["node"] = Node;
        return result;
    }

    internal static ProposalTarget FromJson(JsonObject value) =>
        new(
            SessionWait.Text(value["agent"]) ?? "",
            SessionWait.Text(value["file"]),
            SessionWait.Text(value["skill"]),
            SessionWait.Text(value["path"]),
            SessionWait.Text(value["about"]),
            SessionWait.Text(value["component"]),
            SessionWait.Text(value["root"]),
            SessionWait.Text(value["node"])
        );
}

// A proposal as a producer returns it, after host validation.
internal sealed record ProposalDraft(
    string Kind,
    ProposalTarget Target,
    string Rule,
    string Reason,
    IReadOnlyList<ProposalEdit> Edits,
    string? Content,
    string? Confidence,
    IReadOnlyList<string> Evidence,
    string? BaseSha256 = null,
    string? Details = null,
    // ProposalBasis, and the user's words or the wrong sentence it rests on.
    string? Basis = null,
    string? Quote = null
)
{
    internal bool Creates => Content is not null;

    // Same kind and target file (or the same note owner): the scope in which two proposals can
    // be duplicates.
    internal string TargetKey =>
        Kind switch
        {
            "memory" => $"memory:{Target.Agent}:{Target.File}",
            "skill" => $"skill:{Target.Agent}:{Target.Skill}:{Target.Path ?? "SKILL.md"}",
            _ => $"note:{Target.Agent}",
        };

    internal string RuleKey => ProposalText.Normalize(Rule);
}

// A stored proposal.
internal sealed record Proposal(
    string Id,
    string Status,
    string Source,
    string SourceAgent,
    string? SourceSessionId,
    string? RunId,
    ProposalDraft Draft,
    long CreatedAt,
    long UpdatedAt,
    long? DecidedAt = null,
    string? DecidedBy = null,
    string? DecisionNote = null,
    JsonObject? Handoff = null,
    IReadOnlyList<JsonObject>? Occurrences = null,
    // Set when the person deciding changed the proposal before accepting it: the replacements
    // (or, for a created file, the content) that were applied instead of the proposed ones.
    IReadOnlyList<ProposalEdit>? AppliedEdits = null,
    string? AppliedContent = null
)
{
    internal string TargetAgent => Draft.Target.Agent;

    internal bool Edited => AppliedEdits is not null || AppliedContent is not null;
}

internal static class ProposalStatuses
{
    internal const string Open = "open";
    internal const string Accepted = "accepted";
    internal const string Rejected = "rejected";
    internal const string Stale = "stale";

    internal static readonly string[] All = [Open, Accepted, Rejected, Stale];
}

internal static class ProposalText
{
    internal static string Sha256(string text) =>
        Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(text)));

    // Case, punctuation and whitespace don't make a different rule.
    internal static string Normalize(string text)
    {
        var builder = new StringBuilder(text.Length);
        var space = false;
        foreach (var rune in text.Trim().ToLowerInvariant().EnumerateRunes())
        {
            if (Rune.IsLetterOrDigit(rune))
            {
                if (space && builder.Length > 0)
                    builder.Append(' ');
                builder.Append(rune.ToString());
                space = false;
            }
            else
                space = true;
        }
        return builder.ToString();
    }

    // Applies exact replacements, each matched once against the original content; edits must
    // not overlap. Throws InvalidDataException naming the first edit that does not apply.
    internal static string Apply(string content, IReadOnlyList<ProposalEdit> edits)
    {
        var located = new List<(int Index, ProposalEdit Edit)>();
        for (var number = 0; number < edits.Count; number++)
        {
            var edit = edits[number];
            if (edit.OldText.Length == 0)
                throw new InvalidDataException($"Edit {number + 1}: oldText is empty.");
            var count = Count(content, edit.OldText);
            if (count != 1)
                throw new InvalidDataException(
                    count == 0
                        ? $"Edit {number + 1}: oldText does not occur in the current file."
                        : $"Edit {number + 1}: oldText occurs {count} times in the current file; it must occur once."
                );
            located.Add((content.IndexOf(edit.OldText, StringComparison.Ordinal), edit));
        }
        located.Sort((left, right) => left.Index.CompareTo(right.Index));
        var builder = new StringBuilder(content.Length);
        var cursor = 0;
        foreach (var (index, edit) in located)
        {
            if (index < cursor)
                throw new InvalidDataException("Edits overlap in the current file.");
            builder.Append(content, cursor, index - cursor);
            builder.Append(edit.NewText);
            cursor = index + edit.OldText.Length;
        }
        builder.Append(content, cursor, content.Length - cursor);
        return builder.ToString();
    }

    // Characters an edit set adds to a file, the measure of the memory addition cap.
    internal static int Added(IReadOnlyList<ProposalEdit> edits, string? content) =>
        content?.Length
        ?? Math.Max(0, edits.Sum(edit => edit.NewText.Length - edit.OldText.Length));

    internal static int Count(string text, string value)
    {
        var count = 0;
        for (
            var index = 0;
            (index = text.IndexOf(value, index, StringComparison.Ordinal)) >= 0;
            index += value.Length
        )
            count++;
        return count;
    }

    // A unified-style diff of a proposal's edits, for display. Context lines only around each
    // replacement; it is not meant to be fed to a patch tool.
    internal static string Diff(ProposalDraft draft)
    {
        if (draft.Content is not null)
            return string.Join(
                '\n',
                draft.Content.Replace("\r\n", "\n").Split('\n').Select(line => "+" + line)
            );
        var builder = new StringBuilder();
        foreach (var edit in draft.Edits)
        {
            builder.Append("@@\n");
            foreach (var line in edit.OldText.Replace("\r\n", "\n").Split('\n'))
                builder.Append('-').Append(line).Append('\n');
            foreach (var line in edit.NewText.Replace("\r\n", "\n").Split('\n'))
                builder.Append('+').Append(line).Append('\n');
        }
        return builder.ToString().TrimEnd('\n');
    }
}
