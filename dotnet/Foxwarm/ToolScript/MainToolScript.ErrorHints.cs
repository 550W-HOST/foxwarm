using System.Text.RegularExpressions;
using Monty.V1;

namespace Foxwarm.ToolScript;

// What a failed run adds to an error whose text doesn't show the cause.
internal sealed partial class MainToolScript
{
    private const string JavaScriptHint =
        "This looks like JavaScript. run_script takes Python: result = call_tool(\"exec\", {\"command\": \"...\"}), then return result.";
    private const string ListIterationHint =
        "In ToolScript a generator expression is a list. Use next(iter([...]), default).";

    private static string ErrorText(RaisedException error, string? hint) =>
        error.ExcType + ": " + (hint is null ? error.Message : error.Message.TrimEnd('.') + ". " + hint);

    // Monty evaluates a generator expression to a list, so next() refuses it.
    private static bool IsListIteration(RaisedException error) =>
        error.ExcType == "TypeError" && error.Message == "'list' object is not an iterator";

    /// <summary>
    /// Whether code that Python refused has a JavaScript declaration or awaited tool call at the
    /// start of a line. Python strings and comments don't count: scripts often write such files.
    /// </summary>
    internal static bool LooksLikeJavaScript(string code) =>
        JavaScriptStatement().IsMatch(PythonStringOrComment().Replace(code, "''"));

    // An unclosed triple quote runs to the end.
    [GeneratedRegex(
        """
        \"{3}(?:\\.|[^\\])*?(?:\"{3}|\z)|'{3}(?:\\.|[^\\])*?(?:'{3}|\z)|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\#[^\n]*
        """,
        RegexOptions.Singleline | RegexOptions.IgnorePatternWhitespace
    )]
    private static partial Regex PythonStringOrComment();

    [GeneratedRegex(
        @"^[ \t]*(?:const|let|var)[ \t]+[\w$\[{]|\bawait[ \t]+(?:call_tool\b|tools\.)",
        RegexOptions.Multiline
    )]
    private static partial Regex JavaScriptStatement();
}
