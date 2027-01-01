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

    // Windows paths, which start with a drive, ignore case.
    private static bool Covers(string changed, string path) =>
        path.StartsWith(
            changed,
            path.Length > 1 && path[1] == ':'
                ? StringComparison.OrdinalIgnoreCase
                : StringComparison.Ordinal
        ) && (path.Length == changed.Length || path[changed.Length] is '/' or '\\');

    // The tool a call ran and its Node, if known. `node:<node>/exec` names both itself.
    private static (string? Name, string? Node) Tool(JsonObject? target, string? name) =>
        SessionWait.Text(target?["name"]) is { } resolved
            ? (resolved, SessionWait.Text(target?["node"]))
        : name is not null
        && name.StartsWith("node:", StringComparison.Ordinal)
        && name.LastIndexOf('/') is > 5 and var slash
            ? (name[(slash + 1)..], name[5..slash])
        : (name, null);

    private void Settle(Placed placed, JsonObject? meta, JsonNode? response)
    {
        var name = SessionWait.Text(placed.Call["name"]);
        var args = placed.Call["args"] as JsonObject ?? [];
        if (name == "call_tool")
        {
            name = SessionWait.Text(args["name"]) ?? SessionWait.Text(args["toolId"]);
            args = args["args"] as JsonObject ?? [];
        }
        var target = meta?["target"] as JsonObject;
        if (SessionWait.Text(target?["source"]) == "mcp")
            return;
        (name, var node) = Tool(target, name);
        // The Session's directory is one of its own Node.
        placed = new(
            placed.Call,
            node ?? placed.Node,
            node is null || node == placed.Node ? placed.Cwd : null
        );
        var calls = meta?["toolScriptSubCalls"] as JsonArray;
        // A script's commands are among its string literals and its arguments.
        var texts = calls is not null || name == "run_script" ? Texts(args) : [];
        foreach (var call in (calls ?? []).OfType<JsonObject>())
            Recorded(call, placed, texts);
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
                // Without a record, and while it still runs, its calls are only in its text.
                if (
                    calls is null
                    || SessionWait.Text((response as JsonObject)?["status"]) == "running"
                )
                    Script(
                        texts,
                        files: texts.Any(text => text is "edit" or "write"),
                        placed.Node,
                        placed.Cwd
                    );
                break;
        }
    }

    // One call of a script, as the script's result records it.
    private void Recorded(JsonObject call, Placed placed, IReadOnlyList<string> texts)
    {
        var (name, named) = Tool(call["target"] as JsonObject, SessionWait.Text(call["name"]));
        var summary = SessionWait.Text(call["argsSummary"]) ?? "";
        var node = SessionWait.Text(call["exec"]?["nodeId"]) ?? named ?? placed.Node;
        var cwd =
            SessionWait.Text(call["exec"]?["cwd"]) ?? (node == placed.Node ? placed.Cwd : null);
        switch (name)
        {
            case "edit" or "write" when SessionWait.Text(call["status"]) is not ("failed" or "error"):
                // A patch has no filePath, so without resolved paths its summary names no file.
                if (!Resolved(call) && summary.Length > 0 && !summary.EndsWith('…'))
                    Add(summary, node, cwd);
                break;
            case "exec" when !summary.EndsWith('…'):
                Shell(summary, node, cwd);
                break;
            case "exec":
                // Only the start of a long command is recorded; the script has the rest.
                var start = summary[..^1];
                var commands = texts
                    .Where(text => text.StartsWith(start, StringComparison.Ordinal))
                    .ToArray();
                foreach (var command in commands)
                    Shell(command, node, cwd);
                if (commands.Length > 0)
                    break;
                // Put together while the script ran, or the script is in a file: anything it
                // could have named counts, and without its text everything where it ran.
                var end = Shell(start, node, cwd);
                if (texts.Count > 0)
                    Script(texts, files: true, node, cwd);
                else
                    foreach (var directory in new[] { cwd, end })
                        if (directory is not null && NodePathText.Absolute(directory, null) is { } all)
                            changes.Add(new(node, all, all));
                break;
        }
    }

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

    // The texts a script could pass to its calls.
    private static IReadOnlyList<string> Texts(JsonObject args)
    {
        var texts = Literal()
            .Matches(SessionWait.Text(args["code"]) ?? "")
            .Select(match =>
                Escape()
                    .Replace(
                        match.Groups["text"].Value,
                        escape => escape.Value == "\\n" ? "\n" : escape.Value[1..]
                    )
            )
            .ToList();
        var given = args["args"];
        try
        {
            given ??= JsonNode.Parse(SessionWait.Text(args["argsJson"]) ?? "null");
        }
        catch (System.Text.Json.JsonException) { }
        Collect(given);
        return texts;

        void Collect(JsonNode? value)
        {
            if (SessionWait.Text(value) is { } text)
                texts.Add(text);
            foreach (
                var item in value switch
                {
                    JsonObject fields => fields.Select(field => field.Value),
                    JsonArray items => items,
                    _ => [],
                }
            )
                Collect(item);
        }
    }

    private void Script(IReadOnlyList<string> texts, bool files, string? node, string? cwd)
    {
        foreach (var text in texts)
        {
            Shell(text, node, cwd);
            if (files && !text.Contains('\n') && (text.Contains('/') || text.Contains('.')))
                Add(text, node, cwd);
        }
    }

    // Returns the directory the text ends in.
    private string? Shell(string text, string? node, string? cwd)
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
            var move = false;
            // PowerShell ignores case; other shells have no such commands in capitals.
            switch (words[0].ToLowerInvariant())
            {
                case "(":
                    outer.Push(cwd);
                    continue;
                case ")":
                    if (outer.TryPop(out var before))
                        cwd = before;
                    continue;
                case "cd" or "pushd" or "set-location":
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
                    move = rest[0] == "mv";
                    rest = rest[1..];
                    break;
                case "sed":
                    if (!rest.Any(word => word.StartsWith("-i") || word.StartsWith("--in-place")))
                        continue;
                    break;
                case "mv" or "move-item":
                    move = true;
                    break;
                case "rm" or "rmdir" or "unlink" or "tee" or "remove-item":
                    break;
                default:
                    continue;
            }
            var into = move ? Array.FindIndex(rest, word => word is "-t" or "--target-directory") : -1;
            var target = into >= 0 && into + 1 < rest.Length ? rest[into + 1] : null;
            var paths = rest.Where((word, index) =>
                    !word.StartsWith('-') && (target is null || index != into + 1)
                )
                .ToArray();
            if (move && target is null && paths.Length > 1)
            {
                target = paths[^1];
                paths = paths[..^1];
            }
            // Everything in a directory is as good as the directory.
            foreach (var path in paths)
                Add(path.EndsWith("/*", StringComparison.Ordinal) ? path[..^2] : path, node, basis);
            if (target is null)
                continue;
            // A move into a directory changes only what arrives there. Whether a plain name is
            // one is unknown; then all of it counts.
            if (into < 0 && paths.Length == 1 && !IsDirectory(target, basis))
                Add(target, node, basis);
            else
                foreach (var path in paths)
                    Add(
                        path.Contains('*') || path.Contains('?')
                            ? target
                            : target.TrimEnd('/', '\\') + "/" + Clean(path).Split('/')[^1],
                        node,
                        basis
                    );
        }
        return cwd;
    }

    private static bool IsDirectory(string path, string? cwd) =>
        path is "." or ".."
        || path.EndsWith('/')
        || path.EndsWith('\\')
        || path.EndsWith("/..", StringComparison.Ordinal)
        || cwd is not null
            && NodePathText.Absolute(path, cwd) is { } absolute
            && NodePathText.Absolute(cwd, null) is { } directory
            && Covers(absolute.TrimEnd('/', '\\'), directory);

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
