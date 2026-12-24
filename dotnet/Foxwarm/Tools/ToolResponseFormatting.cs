using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Foxwarm.Tools;

// Model-facing text of tool results; the port of packages/shared/src/toolResponseFormatting.ts,
// which the WebUI uses for the same results. Both produce identical text
// (packages/shared/src/toolResponseFormatting.fixtures.json runs against both).
internal static class ToolResponseFormatting
{
    internal static string Format(JsonNode? value)
    {
        if (value is JsonObject { Count: 1 } single && single.ContainsKey("output"))
            value = single["output"];
        return FormatStructuredValue(value);
    }

    // Strings as they are; a mapping or sequence as YAML in the readable layout.
    internal static string FormatStructuredValue(JsonNode? value)
    {
        if (value is null)
            return "";
        if (value is JsonValue leaf)
            return leaf.GetValueKind() switch
            {
                JsonValueKind.String => leaf.GetValue<string>(),
                JsonValueKind.Number => ToolResponseYaml.JavaScriptNumber(
                    ToolResponseYaml.NumberValue(leaf)
                ),
                JsonValueKind.True => "true",
                JsonValueKind.False => "false",
                JsonValueKind.Null => "",
                _ => leaf.ToJsonText(),
            };
        return ToolResponseYaml.Dump(value, ToolResponseYaml.Readable);
    }

    // Display text of tool-call arguments: one `key: value` line per argument with values in YAML
    // flow style. A sole argument shows only its value; no arguments show nothing. singleLine is for
    // one-line surfaces: no line break comes from a value. Port of formatToolArguments.
    internal static string FormatArguments(JsonNode? args, bool singleLine)
    {
        if (args is not JsonObject obj)
            return FormatArgumentValue(args, singleLine);
        return obj.Count switch
        {
            0 => "",
            1 => FormatArgumentValue(obj.First().Value, singleLine),
            _ => ToolResponseYaml.Dump(
                obj,
                singleLine ? ToolResponseYaml.ArgumentsLine : ToolResponseYaml.Arguments
            ),
        };
    }

    // One argument value: a string as it is (escaped when one-line text has a line break),
    // anything else as YAML flow.
    internal static string FormatArgumentValue(JsonNode? value, bool singleLine)
    {
        if (
            value is JsonValue leaf
            && leaf.GetValueKind() == JsonValueKind.String
            && leaf.GetValue<string>() is var text
            && !(singleLine && text.AsSpan().IndexOfAny(LineBreaks) >= 0)
        )
            return text;
        return ToolResponseYaml.Dump(value, 0);
    }

    private static readonly System.Buffers.SearchValues<char> LineBreaks =
        System.Buffers.SearchValues.Create("\n\r\u0085\u2028\u2029");

    // A cleaned outer ToolScript execution result: print and return sections, then metadata.
    internal static string FormatToolScriptExecution(JsonNode? value)
    {
        if (
            value is not JsonObject response
            || Flag(response["truncated"])
            || Flag(response["outputTruncated"])
            || response.ContainsKey("output")
                && !response.ContainsKey("result")
                && !response.ContainsKey("stdout")
        )
            return Format(value);
        var metadata = new JsonObject();
        foreach (var (key, item) in response)
            if (key is not ("stdout" or "result" or "output"))
                metadata[key] = item?.DeepClone();
        var sections = new StringBuilder();
        void AppendSection(string label, string text)
        {
            sections.Append("--- ").Append(label).Append(" ---\n").Append(text);
            if (!text.EndsWith('\n'))
                sections.Append('\n');
        }
        if (
            response["stdout"] is JsonValue stdout
            && stdout.GetValueKind() == JsonValueKind.String
            && stdout.GetValue<string>() is { Length: > 0 } printed
        )
            AppendSection("print", printed);
        if (response.ContainsKey("result"))
            AppendSection(
                "return",
                response["result"] is JsonValue result
                && result.GetValueKind() == JsonValueKind.String
                    ? result.GetValue<string>()
                    : ToolResponseYaml.Dump(WithoutRepeatedContent(response["result"]), -1)
            );
        return sections.Append("---\n").Append(ToolResponseYaml.Dump(metadata, -1)).ToString();
    }

    // Returned tool results such as exec and read carry both a readable `output` and its untruncated
    // `content`; when `output` starts with the complete `content`, or shortens it around `[foxwarm: …]`
    // placeholders, the text shows only `output`.
    private static JsonNode? WithoutRepeatedContent(JsonNode? value)
    {
        if (!HasRepeatedContent(value))
            return value;
        var copy = value!.DeepClone();
        Omit(copy);
        return copy;

        static void Omit(JsonNode? node)
        {
            if (node is JsonArray array)
                foreach (var item in array)
                    Omit(item);
            else if (node is JsonObject obj)
            {
                if (RepeatsContent(obj))
                    obj.Remove("content");
                foreach (var (_, item) in obj)
                    Omit(item);
            }
        }
    }

    private static bool HasRepeatedContent(JsonNode? node) =>
        node switch
        {
            JsonArray array => array.Any(HasRepeatedContent),
            JsonObject obj => RepeatsContent(obj) || obj.Any(entry => HasRepeatedContent(entry.Value)),
            _ => false,
        };

    private static bool RepeatsContent(JsonObject obj) =>
        !Flag(obj["truncated"])
        && obj["output"] is JsonValue output
        && output.GetValueKind() == JsonValueKind.String
        && obj["content"] is JsonValue content
        && content.GetValueKind() == JsonValueKind.String
        && RepeatsContent(output.GetValue<string>(), content.GetValue<string>());

    private static bool RepeatsContent(string output, string content)
    {
        // ExecDisplay can rejoin lines with LF even when the entire log fits the excerpt.
        output = output.Replace("\r\n", "\n", StringComparison.Ordinal).Replace('\r', '\n');
        content = content.Replace("\r\n", "\n", StringComparison.Ordinal).Replace('\r', '\n');
        return output.StartsWith(content, StringComparison.Ordinal) || ShortensContent(output, content);
    }

    private const string Placeholder = "[foxwarm: ";

    // `output` shows a head and a tail of `content` around display placeholders: the text before the
    // first placeholder starts `content`, and the text after the last one, up to the footer, ends it.
    private static bool ShortensContent(string output, string content)
    {
        var first = output.IndexOf(Placeholder, StringComparison.Ordinal);
        if (first < 0)
            return false;
        var head = output[..first];
        if (head.EndsWith("...", StringComparison.Ordinal))
            head = head[..^3];
        else if (head.EndsWith("--- ", StringComparison.Ordinal))
            head = head[..^4];
        var last = output.LastIndexOf(Placeholder, StringComparison.Ordinal);
        var close = output.IndexOf(']', last);
        if (close < 0)
            return false;
        var footer = output.LastIndexOf("\n---\n", StringComparison.Ordinal);
        if (footer <= close)
            footer = output.Length;
        var tail = output[(close + 1)..footer];
        if (tail.StartsWith("...", StringComparison.Ordinal))
            tail = tail[3..];
        else if (tail.StartsWith(" ---", StringComparison.Ordinal))
            tail = tail[4..];
        tail = tail.TrimEnd('\r', '\n');
        return head.Length > 0
            && tail.Length > 0
            && head.Length + tail.Length < content.Length
            && content.StartsWith(head, StringComparison.Ordinal)
            && content.TrimEnd('\r', '\n').EndsWith(tail, StringComparison.Ordinal);
    }

    private static bool Flag(JsonNode? value) =>
        value is JsonValue flag && flag.GetValueKind() == JsonValueKind.True;
}
