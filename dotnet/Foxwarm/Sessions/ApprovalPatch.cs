using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.Sessions;

/// <summary>
/// What a pending patch does to each file, for its approver: read by the parser that runs the
/// patch, so the list and the effect can't differ.
/// </summary>
internal static class ApprovalPatch
{
    /// <summary>
    /// <c>{files: [{action, path, added, removed, empty?}]}</c>, or <c>{error}</c> for a patch that
    /// can't be parsed and so changes nothing. Null when the call is no patch of Foxwarm's own file
    /// or memory tools.
    /// </summary>
    internal static JsonObject? Describe(string? source, string? name, JsonObject? args)
    {
        var key = (source, name) switch
        {
            ("node", "edit") => "apply_patch",
            ("node", "apply_patch") or ("builtin", "apply_patch_memory") => "input",
            _ => null,
        };
        if (key is null || SessionWait.Text(args?[key]) is not { } input)
            return null;
        try
        {
            var files = new JsonArray();
            foreach (var operation in WorkspacePatch.Parse(input))
            {
                var file = new JsonObject
                {
                    ["action"] = operation.Action,
                    ["path"] = operation.Path,
                    ["added"] = operation.Added,
                    ["removed"] = operation.Removed,
                };
                if (
                    operation.Action == "add"
                    && operation.Lines.Length <= 1
                    && operation.Lines.All(line => line.Length == 0)
                )
                    file["empty"] = true;
                files.Add((JsonNode?)file);
            }
            return new() { ["files"] = files };
        }
        catch (InvalidDataException error)
        {
            return new() { ["error"] = error.Message };
        }
    }
}
