using System.Text;
using System.Text.Json.Nodes;

namespace Foxwarm.Tools;

internal sealed record TextEdit(
    string OldText,
    string NewText,
    bool ReplaceAll,
    string? OldTextEnd
);

internal sealed record UnifiedEdit(string? FilePath, string? Patch, TextEdit[] Edits)
{
    internal bool HasSpan => Edits.Any(edit => edit.OldTextEnd is not null);

    internal static UnifiedEdit Parse(JsonObject? args)
    {
        if (args is null)
            throw new InvalidDataException("edit requires arguments.");
        if (args.ContainsKey("apply_patch"))
        {
            if (args.Count != 1 || Text(args["apply_patch"]) is not { Length: > 0 } patch)
                throw new InvalidDataException(
                    "edit apply_patch requires nonempty patch text and cannot be combined with replacement arguments."
                );
            return new(null, patch, []);
        }
        if (Text(args["filePath"]) is not string path || string.IsNullOrWhiteSpace(path))
            throw new InvalidDataException("edit requires filePath.");
        if (args.ContainsKey("edits"))
        {
            if (
                args.Any(pair => pair.Key is not ("filePath" or "edits"))
                || args["edits"] is not JsonArray { Count: > 0 } edits
            )
                throw new InvalidDataException(
                    "edit requires a nonempty edits array without single-replacement arguments."
                );
            return new(path, null, edits.Select(item => ParseItem(item)).ToArray());
        }
        return new(path, null, [ParseItem(args, single: true)]);
    }

    private static string? Text(JsonNode? value) =>
        value is JsonValue scalar && scalar.TryGetValue<string>(out var text) ? text : null;

    private static TextEdit ParseItem(JsonNode? raw, bool single = false)
    {
        if (
            raw is not JsonObject item
            || item.Any(pair =>
                pair.Key is not ("oldText" or "oldTextEnd" or "newText" or "replaceAll")
                && !(single && pair.Key == "filePath")
            )
            || Text(item["oldText"]) is not { Length: > 0 } oldText
            || Text(item["newText"]) is not string newText
        )
            throw new InvalidDataException(
                "Each edit requires nonempty oldText, string newText and optional boolean replaceAll."
            );
        if (item.ContainsKey("oldTextEnd"))
        {
            if (Text(item["oldTextEnd"]) is not { Length: > 0 } end)
                throw new InvalidDataException("oldTextEnd must be a nonempty string.");
            if (item.ContainsKey("replaceAll"))
                throw new InvalidDataException("Omit replaceAll when using oldTextEnd.");
            return new(oldText, newText, false, end);
        }
        var all = false;
        if (
            item.ContainsKey("replaceAll")
            && (item["replaceAll"] is not JsonValue flag || !flag.TryGetValue<bool>(out all))
        )
            throw new InvalidDataException("replaceAll must be a boolean.");
        return new(oldText, newText, all, null);
    }

    internal (string Content, JsonObject Result) Apply(string content)
    {
        var ranges = new List<(int Start, int End, int EditIndex)>();
        for (var index = 0; index < Edits.Length; index++)
        {
            var edit = Edits[index];
            var count = 0;
            for (
                var start = 0;
                (start = content.IndexOf(edit.OldText, start, StringComparison.Ordinal)) >= 0;
                start += edit.OldText.Length
            )
            {
                if (count == 0 || edit.ReplaceAll)
                    ranges.Add((start, start + edit.OldText.Length, index));
                count++;
            }
            if (count == 0)
                throw new InvalidDataException(
                    (Edits.Length > 1 ? $"Edit {index + 1}: " : "")
                        + EditNotFound.Message(content, edit.OldText)
                );
            if (!edit.ReplaceAll && count != 1)
                throw new InvalidDataException(
                    edit.OldTextEnd is null
                        ? $"Found {count} occurrences of oldText in file. Make oldText more specific or use replaceAll."
                        : $"Found {count} occurrences of oldText in file. Make oldText more specific."
                );
            if (edit.OldTextEnd is { } endText)
            {
                var range = ranges[^1];
                var end = content.IndexOf(endText, range.End, StringComparison.Ordinal);
                if (end < 0)
                    throw new InvalidDataException("oldTextEnd wasn't found after oldText.");
                ranges[^1] = (range.Start, end + endText.Length, index);
            }
        }
        ranges.Sort((a, b) => a.Start.CompareTo(b.Start));
        var result = new StringBuilder();
        var cursor = 0;
        var position = 0;
        var line = 1;
        // Visit offsets in order. Both characters of CRLF belong to the line they terminate.
        int LineAt(int offset)
        {
            while (position < offset)
            {
                var ch = content[position++];
                if (ch == '\n' || (ch == '\r' && content[position] != '\n'))
                    line++;
            }
            return line;
        }

        var replacedLines = new JsonArray();
        var reports = new List<string>();
        foreach (var range in ranges)
        {
            if (range.Start < cursor)
                throw new InvalidDataException("Edit entries overlap in the original file.");
            result.Append(content.AsSpan(cursor, range.Start - cursor));
            var edit = Edits[range.EditIndex];
            result.Append(edit.NewText);
            if (edit.OldTextEnd is not null)
            {
                var first = LineAt(range.Start);
                var last = LineAt(range.End - 1);
                replacedLines.Add(
                    (JsonNode)
                        new JsonObject
                        {
                            ["editIndex"] = range.EditIndex,
                            ["startLine"] = first,
                            ["endLine"] = last,
                        }
                );
                var prefix = Edits.Length > 1 ? $"Edit {range.EditIndex + 1}: " : "";
                reports.Add(
                    prefix
                        + (
                            first == last
                                ? $"Replaced line {first} (1 line)."
                                : $"Replaced lines {first}–{last} ({last - first + 1} lines)."
                        )
                );
            }
            cursor = range.End;
        }
        result.Append(content.AsSpan(cursor));
        var response = new JsonObject { ["output"] = "File edited successfully" };
        if (replacedLines.Count > 0)
        {
            response["output"] = string.Join('\n', reports);
            response["replacedLines"] = replacedLines;
        }
        return (result.ToString(), response);
    }

    internal const string Description =
        "Edit files using exact text replacements or a patch. For one replacement, supply filePath, oldText and newText. For multiple replacements in one file, supply filePath and edits; all entries match the original content and must not overlap. To replace or delete a long block without copying it, give its first lines as oldText and its last lines as oldTextEnd. Alternatively, supply apply_patch to add, modify or delete files using patch text. Use only one form per call.";

    internal static JsonObject Parameters(string pathDescription)
    {
        static JsonObject Field(string type, string description) =>
            new() { ["type"] = type, ["description"] = description };
        var item = new JsonObject
        {
            ["oldText"] = Field(
                "string",
                "Exact text to replace. Must be nonempty and match once unless replaceAll is true."
            ),
            ["oldTextEnd"] = Field(
                "string",
                "End of the text to replace. With it, oldText marks the start, and the replacement covers everything from the start of oldText through the end of the first match of oldTextEnd after it. The result reports the replaced lines. Not with replaceAll."
            ),
            ["newText"] = Field(
                "string",
                "Replacement text. Use an empty string to delete the matched text."
            ),
            ["replaceAll"] = Field(
                "boolean",
                "Replace every non-overlapping occurrence of oldText. Defaults to false."
            ),
        };
        item["oldText"]!["minLength"] = 1;
        item["oldTextEnd"]!["minLength"] = 1;
        return new JsonObject
        {
            ["type"] = "object",
            ["additionalProperties"] = false,
            ["properties"] = new JsonObject
            {
                ["filePath"] = Field("string", pathDescription),
                ["oldText"] = item["oldText"]!.DeepClone(),
                ["oldTextEnd"] = item["oldTextEnd"]!.DeepClone(),
                ["newText"] = item["newText"]!.DeepClone(),
                ["replaceAll"] = item["replaceAll"]!.DeepClone(),
                ["edits"] = new JsonObject
                {
                    ["type"] = "array",
                    ["minItems"] = 1,
                    ["description"] =
                        "Replacements in one file, all matched against its original content. Entries must not overlap.",
                    ["items"] = new JsonObject
                    {
                        ["type"] = "object",
                        ["additionalProperties"] = false,
                        ["properties"] = item,
                        ["required"] = new JsonArray("oldText", "newText"),
                    },
                },
                ["apply_patch"] = Field(
                    "string",
                    "Patch text enclosed in *** Begin Patch and *** End Patch. Use *** Update File:, *** Add File: or *** Delete File: headers. Update sections use space-prefixed context, - deletions, + additions and @@ anchors. Paths follow the same rule as filePath. Do not combine with filePath or replacement arguments."
                ),
            },
        };
    }

    internal static void Define(JsonObject tool)
    {
        tool["description"] = Description;
        tool["parameters"] = Parameters(
            Text(tool["parameters"]?["properties"]?["filePath"]?["description"]) ?? ""
        );
    }

    internal static JsonArray ProjectTools(JsonArray tools) =>
        new(
            tools
                .OfType<JsonObject>()
                .Where(tool => Text(tool["name"]) != "apply_patch")
                .Select(tool =>
                {
                    var projected = (JsonObject)tool.DeepClone();
                    if (Text(tool["name"]) == "edit")
                        Define(projected);
                    return (JsonNode?)projected;
                })
                .ToArray()
        );
}
