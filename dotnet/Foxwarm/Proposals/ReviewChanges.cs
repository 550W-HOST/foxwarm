using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Proposals;

// The files that a run of messages edited, moved or deleted, each with its Node. What the tools
// recorded comes first: resolved paths, where a command ran, the calls a script made. Shell
// commands and scripts without a record are read for the paths they name.
internal sealed partial class ReviewChanges
{
    private readonly record struct Change(string? Node, string? Absolute, string Raw);

    private readonly record struct Placed(JsonObject Call, string? Node, string? Cwd);

    private readonly HashSet<Change> changes = [];

    // `node` and `cwd` place calls that have no record of their own.
    internal ReviewChanges(IEnumerable<JsonObject> messages, string? node, string? cwd)
    {
        var open = new Dictionary<string, Placed>(StringComparer.Ordinal);
        foreach (var message in messages)
        foreach (var part in (message["parts"] as JsonArray ?? []).OfType<JsonObject>())
        {
            if (part["functionCall"] is JsonObject call)
                open[SessionWait.Text(call["id"]) ?? "#" + open.Count] = new(call, node, cwd);
            if (part["functionResponse"] is not JsonObject response)
                continue;
            var meta = response["__meta"] as JsonObject;
            if (
                SessionWait.Text(response["tool_use_id"]) is { } id
                && open.Remove(id, out var placed)
            )
                Settle(placed, meta, response["response"]);
            if (meta?["placementAfter"] is JsonObject after)
            {
                node = SessionWait.Text(after["node"]);
                cwd = SessionWait.Text(after["cwd"]);
            }
        }
        foreach (var placed in open.Values)
            Settle(placed, null, null);
    }

    // Whether the file, or a directory above it, was changed. Paths on another Node don't count.
    internal bool Contains(string file, string? node, string? cwd)
    {
        var absolute = NodePathText.Absolute(file, cwd);
        var raw = Clean(file);
        return changes.Any(change =>
            (change.Node is null || node is null || change.Node == node)
            && (
                absolute is null
                    ? Covers(change.Raw, raw)
                    : change.Absolute is not null && Covers(change.Absolute, absolute)
            )
        );
    }

    private static bool Covers(string changed, string path) =>
        path.StartsWith(changed, StringComparison.Ordinal)
        && (path.Length == changed.Length || path[changed.Length] is '/' or '\\');

    private void Settle(Placed placed, JsonObject? meta, JsonNode? response)
    {
        var name = SessionWait.Text(placed.Call["name"]);
        var args = placed.Call["args"] as JsonObject ?? [];
        if (name == "call_tool")
        {
            name = SessionWait.Text(args["name"]);
            args = args["args"] as JsonObject ?? [];
        }
        var target = meta?["target"] as JsonObject;
        if (SessionWait.Text(target?["source"]) == "mcp")
            return;
        name = SessionWait.Text(target?["name"]) ?? name;
        var calls = meta?["toolScriptSubCalls"] as JsonArray;
        foreach (var call in (calls ?? []).OfType<JsonObject>())
            Recorded(call, placed);
        switch (name)
        {
            case "edit" or "write" when ToolFailure.Message(response) is null:
                if (Resolved(meta))
                    break;
                if (SessionWait.Text(args["filePath"]) is { } path)
                    Add(path, placed.Node, placed.Cwd);
                foreach (
                    Match header in PatchHeader()
                        .Matches(SessionWait.Text(args["apply_patch"]) ?? "")
                )
                    Add(header.Groups[1].Value.Trim(), placed.Node, placed.Cwd);
                break;
            case "exec":
                Shell(
                    SessionWait.Text(args["command"]) ?? "",
                    SessionWait.Text(meta?["exec"]?["nodeId"]) ?? placed.Node,
                    SessionWait.Text(meta?["exec"]?["cwd"])
                        ?? NodePathText.Absolute(SessionWait.Text(args["cwd"]) ?? ".", placed.Cwd)
                );
                break;
            case "run_script":
                // A script that still runs has more calls than its record, and a long command is
                // recorded shortened.
                var unfinished = SessionWait.Text((response as JsonObject)?["status"]) == "running";
                if (calls is null || unfinished || calls.Any(Shortened))
                    Script(
                        SessionWait.Text(args["code"]) ?? "",
                        files: calls is null || unfinished,
                        placed
                    );
                break;
        }
    }

    // One call of a script, as the script's result records it.
    private void Recorded(JsonObject call, Placed placed)
    {
        var target = call["target"] as JsonObject;
        var summary = SessionWait.Text(call["argsSummary"]) ?? "";
        var node = SessionWait.Text(target?["node"]) ?? placed.Node;
        switch (SessionWait.Text(target?["name"]) ?? SessionWait.Text(call["name"]))
        {
            case "edit" or "write" when SessionWait.Text(call["status"]) is not ("failed" or "error"):
                // A patch has no filePath, so without resolved paths its summary names no file.
                if (!Resolved(call) && summary.Length > 0 && !summary.EndsWith('…'))
                    Add(summary, node, placed.Cwd);
                break;
            case "exec":
                Shell(
                    summary.TrimEnd('…'),
                    SessionWait.Text(call["exec"]?["nodeId"]) ?? node,
                    SessionWait.Text(call["exec"]?["cwd"]) ?? placed.Cwd
                );
                break;
        }
    }

    private static bool Shortened(JsonNode? call) =>
        SessionWait.Text(call?["name"]) == "exec"
        && SessionWait.Text(call?["argsSummary"])?.EndsWith('…') == true;

    private bool Resolved(JsonObject? record)
    {
        if (record?["resolvedPaths"] is not JsonArray { Count: > 0 } paths)
            return false;
        foreach (var path in paths)
            if (SessionWait.Text(path?["resolved"]) is { } resolved)
                changes.Add(
                    new(
                        SessionWait.Text(path?["nodeId"]),
                        NodePathText.Absolute(resolved, null),
                        Clean(SessionWait.Text(path?["raw"]) ?? resolved)
                    )
                );
        return true;
    }

    // A script's calls and their arguments are among its string literals.
    private void Script(string code, bool files, Placed placed)
    {
        var literals = Literal()
            .Matches(code)
            .Select(match =>
                Escape()
                    .Replace(
                        match.Groups["text"].Value,
                        escape => escape.Value == "\\n" ? "\n" : escape.Value[1..]
                    )
            )
            .ToArray();
        files = files && literals.Any(text => text is "edit" or "write");
        foreach (var text in literals)
        {
            Shell(text, placed.Node, placed.Cwd);
            if (files && !text.Contains('\n') && (text.Contains('/') || text.Contains('.')))
                Add(text, placed.Node, placed.Cwd);
        }
    }

    private void Shell(string text, string? node, string? cwd)
    {
        var outer = new Stack<string?>();
        foreach (var command in Commands(text))
        {
            foreach (var word in command)
                if (word.Output)
                    Add(word.Text, node, cwd);
            var words = command
                .Where(word => !word.Output)
                .Select(word => word.Text)
                .SkipWhile(word => Prefixes.Contains(word) || Assignment().IsMatch(word))
                .ToArray();
            if (words.Length == 0)
                continue;
            var rest = words[1..];
            var basis = cwd;
            switch (words[0])
            {
                case "(":
                    outer.Push(cwd);
                    continue;
                case ")":
                    if (outer.TryPop(out var before))
                        cwd = before;
                    continue;
                case "cd" or "pushd" or "Set-Location":
                    cwd = rest.FirstOrDefault(word => !word.StartsWith('-')) is { } directory
                        ? NodePathText.Absolute(directory, cwd)
                        : null;
                    continue;
                case "git":
                    while (rest is [['-', ..] option, ..])
                    {
                        if (option == "-C" && rest.Length > 1)
                            basis = NodePathText.Absolute(rest[1], basis);
                        rest = rest[(option is "-C" or "-c" && rest.Length > 1 ? 2 : 1)..];
                    }
                    if (rest is not ["rm" or "mv", ..])
                        continue;
                    rest = rest[1..];
                    break;
                case "sed":
                    if (!rest.Any(word => word.StartsWith("-i") || word.StartsWith("--in-place")))
                        continue;
                    break;
                case "rm"
                    or "mv"
                    or "rmdir"
                    or "unlink"
                    or "tee"
                    or "Remove-Item"
                    or "Move-Item":
                    break;
                default:
                    continue;
            }
            foreach (var word in rest)
                if (!word.StartsWith('-'))
                    // Everything in a directory is as good as the directory.
                    Add(word.EndsWith("/*", StringComparison.Ordinal) ? word[..^2] : word, node, basis);
        }
    }

    private void Add(string path, string? node, string? cwd)
    {
        var raw = Clean(path);
        var absolute = NodePathText.Absolute(path, cwd);
        // Moving a file to the working directory doesn't change everything in it.
        if (
            raw is "" or "." or ".."
            || absolute is not null
                && cwd is not null
                && NodePathText.Absolute(cwd, null) is { } directory
                && Covers(absolute.TrimEnd('/', '\\'), directory)
        )
            return;
        changes.Add(new(node, absolute, raw));
    }

    private static string Clean(string path)
    {
        path = path.Trim().Replace('\\', '/').TrimEnd('/');
        while (path.StartsWith("./", StringComparison.Ordinal))
            path = path[2..];
        return path;
    }

    private static readonly HashSet<string> Prefixes =
    [
        "sudo",
        "env",
        "time",
        "if",
        "then",
        "else",
        "do",
        "!",
        "{",
    ];

    // The simple commands of a shell text in order, as words without their quotes. `Output` marks
    // the file a redirection writes; a parenthesis is a command of its own.
    private static List<List<(string Text, bool Output)>> Commands(string text)
    {
        var commands = new List<List<(string Text, bool Output)>>();
        var words = new List<(string Text, bool Output)>();
        var documents = new Queue<string>();
        StringBuilder? word = null;
        var next = '\0'; // What the coming word is: > output, < input, h heredoc delimiter.
        for (var i = 0; i < text.Length; i++)
        {
            var c = text[i];
            var following = i + 1 < text.Length ? text[i + 1] : '\0';
            switch (c)
            {
                case '\\' when following == '\n':
                    i++;
                    break;
                // Before a letter it separates Windows directories.
                case '\\' when following != '\0' && !char.IsLetterOrDigit(following):
                    (word ??= new()).Append(following);
                    i++;
                    break;
                case '\'' or '"':
                    word ??= new();
                    for (i++; i < text.Length && text[i] != c; i++)
                    {
                        if (
                            c == '"'
                            && text[i] == '\\'
                            && i + 1 < text.Length
                            && text[i + 1] is '"' or '\\' or '$' or '`'
                        )
                            i++;
                        word.Append(text[i]);
                    }
                    break;
                case '\n':
                    EndCommand();
                    while (documents.TryDequeue(out var delimiter))
                        while (i + 1 < text.Length)
                        {
                            var end = text.IndexOf('\n', i + 1);
                            var line = text[(i + 1)..(end < 0 ? text.Length : end)];
                            i = end < 0 ? text.Length : end;
                            if (line.Trim() == delimiter)
                                break;
                        }
                    break;
                case ' ' or '\t' or '\r':
                    EndWord();
                    break;
                case '&' when following == '>':
                    EndWord();
                    break;
                case ';' or '|' or '&':
                    EndCommand();
                    break;
                case '(' or ')':
                    EndCommand();
                    commands.Add([(c.ToString(), false)]);
                    break;
                case '#' when word is null:
                    while (i + 1 < text.Length && text[i + 1] != '\n')
                        i++;
                    break;
                case '>':
                    // 2>file: the number is no argument.
                    if (word is not null && word.ToString().All(char.IsAsciiDigit))
                        word = null;
                    EndWord();
                    if (following is '>' or '|')
                        i++;
                    if (following == '&')
                        for (i++; i + 1 < text.Length && (char.IsAsciiDigit(text[i + 1]) || text[i + 1] == '-'); )
                            i++;
                    else
                        next = '>';
                    break;
                case '<':
                    EndWord();
                    next = '<';
                    if (following == '<')
                    {
                        i++;
                        next = i + 1 < text.Length && text[i + 1] == '<' ? '<' : 'h';
                        if (i + 1 < text.Length && text[i + 1] is '<' or '-')
                            i++;
                    }
                    break;
                default:
                    (word ??= new()).Append(c);
                    break;
            }
        }
        EndCommand();
        return commands;

        void EndWord()
        {
            if (word is null)
                return;
            if (next == 'h')
                documents.Enqueue(word.ToString());
            else if (next != '<')
                words.Add((word.ToString(), next == '>'));
            word = null;
            next = '\0';
        }

        void EndCommand()
        {
            EndWord();
            next = '\0';
            if (words.Count == 0)
                return;
            commands.Add(words);
            words = [];
        }
    }

    [GeneratedRegex(@"^\*\*\* (?:Add|Update|Delete) File: (.+)$", RegexOptions.Multiline)]
    private static partial Regex PatchHeader();

    [GeneratedRegex(@"^[A-Za-z_]\w*=")]
    private static partial Regex Assignment();

    [GeneratedRegex(
        """"(?<quote>"""|'''|"|')(?<text>(?:\\.|(?!\k<quote>)[^\\])*)\k<quote>"""",
        RegexOptions.Singleline
    )]
    private static partial Regex Literal();

    [GeneratedRegex(@"\\[n\\""']")]
    private static partial Regex Escape();
}
