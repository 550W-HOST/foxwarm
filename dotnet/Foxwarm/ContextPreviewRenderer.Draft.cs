using System.Globalization;
using Foxwarm.Sessions;

namespace Foxwarm;

// The unfinished message at the end of the newest `session view` page. Its newest text is the
// useful part, so long content keeps its end, unlike the committed records before it.
internal sealed partial class ContextPreviewRenderer
{
    private const string DraftHeading = "[in progress, not yet saved to history] model:";
    private const int DraftReasoningLength = 400;
    private const int DraftSnippetLength = 240;

    /// <summary>
    /// The unfinished message in at most <paramref name="max"/> characters, or null when the
    /// selected parts have nothing or the content filters exclude it. The draft is already masked.
    /// </summary>
    internal string? Draft(SessionDraft draft, int max)
    {
        var text = parts.Contains("text");
        var reasoning = text ? SessionGoal.Trim(draft.Progress.Reasoning) : "";
        var prose = text ? SessionGoal.Trim(draft.Progress.Text) : "";
        var calls = parts.Contains("tools")
            ? draft.Progress.ToolCalls.Select((call, index) => (Name: call.Name ?? "tool", Args: call.Arguments ?? "", Written: draft.Written[index])).ToList()
            : [];
        if (reasoning.Length + prose.Length + calls.Count == 0)
            return null;
        if (Active && !Matches(string.Join('\n', calls.Select(call => call.Name + "\n" + call.Args).Prepend(prose).Prepend(reasoning))))
            return null;

        var omittedCalls = 0;
        while (calls.Count > 1 && calls.Sum(call => call.Name.Length + 60) > max / 2)
        {
            calls.RemoveAt(0);
            omittedCalls++;
        }
        var blocks = new List<(string Label, string Body, int Limit)>();
        if (reasoning.Length > 0)
            blocks.Add(("[reasoning] ", reasoning, DraftReasoningLength));
        if (prose.Length > 0)
            blocks.Add(("", prose, int.MaxValue));
        if (omittedCalls > 0)
            blocks.Add(($"[{omittedCalls} earlier tool calls not shown]", "", 0));
        foreach (var (name, args, written) in calls)
            blocks.Add(
                detail == "names"
                    ? ($"{name} — {Count(written)} characters of arguments so far", "", 0)
                    : ($"[call:{name}] ", args, detail == "snippets" ? DraftSnippetLength : int.MaxValue)
            );

        // Short blocks are complete; the long ones share what is left.
        var left = max - DraftHeading.Length - blocks.Sum(block => block.Label.Length + 1 + (block.Body.Length > 0 ? 48 : 0));
        var given = new int[blocks.Count];
        var remaining = blocks.Count;
        foreach (var index in Enumerable.Range(0, blocks.Count).OrderBy(index => Math.Min(blocks[index].Body.Length, blocks[index].Limit)))
        {
            given[index] = Math.Clamp(left / remaining--, 0, Math.Min(blocks[index].Body.Length, blocks[index].Limit));
            left -= given[index];
        }
        return Clip(
            DraftHeading + "\n" + string.Join('\n', blocks.Select((block, index) => block.Label + End(block.Body, given[index]))),
            max
        );
    }

    private static string Count(int value) => value.ToString("N0", CultureInfo.InvariantCulture);

    private static string End(string text, int length)
    {
        if (text.Length <= length)
            return text;
        var start = text.Length - length;
        if (start < text.Length && start > 0 && char.IsLowSurrogate(text[start]) && char.IsHighSurrogate(text[start - 1]))
            start++;
        return $"[{Count(start)} earlier characters omitted] …{text[start..]}";
    }
}
