using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.Sessions;

// Ordering only. Never discover a Node, resolve a tool or touch the filesystem here:
// a preceding selection may still fail, or change the meaning of a relative path.
internal sealed record ToolBatchOrder(
    ToolBatchKind Kind,
    string? Series = null,
    string[]? Paths = null
)
{
    internal bool Moves => Kind is ToolBatchKind.Command or ToolBatchKind.Script;

    internal bool WaitsFor(ToolBatchOrder earlier, string? cwd)
    {
        if (Kind == ToolBatchKind.Barrier || earlier.Kind == ToolBatchKind.Barrier)
            return true;
        if (Series is not null && Series == earlier.Series)
            return true;
        if (Kind is ToolBatchKind.Write or ToolBatchKind.Read or ToolBatchKind.Message && earlier.Moves)
            return true;
        if (Kind == ToolBatchKind.Write && earlier.Paths is not null)
        {
            // Compare lexical paths, including patch headers and relative/absolute aliases.
            // With no known base, an absolute path might name any relative one.
            foreach (var a in Paths!)
            foreach (var b in earlier.Paths)
            {
                if (cwd is null && NodePathText.IsAbsolute(a) != NodePathText.IsAbsolute(b))
                    return true;
                string Key(string path) => NodePathText.Absolute(path.Replace('\\', '/'), cwd ?? "/") ?? path;
                if (string.Equals(Key(a), Key(b), StringComparison.OrdinalIgnoreCase))
                    return true;
            }
            return false;
        }
        return earlier.Kind == ToolBatchKind.Write;
    }

    internal static ToolBatchOrder Describe(JsonObject call)
    {
        var name = SessionWait.Text(call["name"]) ?? "";
        var args = call["args"] as JsonObject ?? new();
        var source = OperationDeclarations.Find("builtin", name) is null ? "node" : "builtin";
        if (name == "ctl")
        {
            if (CtlParser.SelectsNode(args))
                return new(ToolBatchKind.Barrier);
            if (CtlParser.Describe(args) is not { } target)
                return new(ToolBatchKind.Query); // help, discovery or syntax error
            if (target.Source == "mcp")
                return new(ToolBatchKind.Query, "mcp:" + target.Server);
            (source, name, args) = (target.Source, target.Name, target.Args);
        }
        if (source == "node")
        {
            if (name == "exec")
                return new(ToolBatchKind.Command);
            if (name is "read" or "write" or "edit")
            {
                if (name == "edit" && SessionWait.Text(args["apply_patch"]) is { } patch)
                {
                    try
                    {
                        return new(ToolBatchKind.Write, Paths: WorkspacePatch.Parse(patch).Select(op => op.Path).ToArray());
                    }
                    catch (InvalidDataException) { return new(ToolBatchKind.Barrier); }
                }
                if (SessionWait.Text(args["filePath"]) is { } path)
                    return new(name == "read" ? ToolBatchKind.Read : ToolBatchKind.Write, Paths: [path.Trim()]);
            }
            if (name.StartsWith("browser_", StringComparison.Ordinal))
                return new(ToolBatchKind.Query, "browser");
            if (name.StartsWith("desktop_", StringComparison.Ordinal))
                return new(ToolBatchKind.Query, "desktop");
        }
        else
        {
            if (name is "wait" or "ask_user" or "desktop_request_access" or "submit_compact_plan" or "fast_thread" or "set_config"
                || name == "node" && SessionWait.Text(args["action"])?.Trim().Equals("select", StringComparison.OrdinalIgnoreCase) == true)
                return new(ToolBatchKind.Barrier);
            if (name is "run_script" or "continue_script" or "start_toolscript_run" or "run_skill")
                return new(ToolBatchKind.Script);
            if (name == "create_child_session" && args.ContainsKey("newAgent"))
                return new(ToolBatchKind.Barrier); // creates and authorizes an Agent before the child
            if (name == "task" && !OperationDeclarations.NeedsConfirmation(name, args))
                return new(ToolBatchKind.Query);
            if (name is "send_to_session" or "task" or "create_child_session" or "create_session")
                return new(ToolBatchKind.Message, "session");
        }
        return new(OperationDeclarations.NeedsConfirmation(OperationDeclarations.Find(source, name), args)
            ? ToolBatchKind.Barrier : ToolBatchKind.Query);
    }
}

internal enum ToolBatchKind { Query, Command, Script, Read, Write, Message, Barrier }
