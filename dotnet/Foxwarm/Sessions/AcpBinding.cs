using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

// One enrollment owns this Session, even after a token rotation or a Session rename.
// The random suffix doubles as the editor's opaque Session ID. It grants no access.
internal sealed record AcpBinding(string GrantId, string Cwd, string NodeId)
{
    internal const string Provider = "acp-workspace";
    internal const string Prefix = Provider + "/";
    internal string PublicId => NodeId[Prefix.Length..];

    internal static AcpBinding Create(string grant, string root) =>
        new(grant, root, Prefix + Guid.NewGuid().ToString("N"));

    internal static bool IsWorkspace(string? id) => id?.StartsWith(Prefix, StringComparison.Ordinal) == true;

    internal JsonObject ToJson() => new() { ["grantId"] = GrantId, ["cwd"] = Cwd, ["nodeId"] = NodeId };

    internal static AcpBinding? Read(JsonObject? row) =>
        row?["acpBinding"] is JsonObject binding
        && SessionCatalog.Text(binding["grantId"]) is { Length: > 0 and <= 128 } grant
        && SessionCatalog.Text(binding["cwd"]) is { Length: > 0 and <= 4096 } cwd
        && SessionCatalog.Text(binding["nodeId"]) is { } node && IsWorkspace(node)
        && Guid.TryParseExact(node.AsSpan(Prefix.Length), "N", out _)
            ? new(grant, cwd, node) : null;
}

internal sealed partial class SessionCatalog
{
    // Only file-backed installations expose this transport. Use the binding itself as the
    // continuation key so an editor never sees internal Session IDs, even inside a cursor.
    internal JsonObject[] AcpRows(string agent, string grant, string? cwd, string? exact, string? after)
    {
        lock (gate)
            return Rows(
                $"""
                SELECT {Columns} FROM session_catalog
                WHERE agent=$p0 AND json_extract(metadata_json,'$.acpBinding.grantId')=$p1
                  AND ($p2 IS NULL OR json_extract(metadata_json,'$.acpBinding.cwd')=$p2)
                  AND ($p3 IS NULL OR json_extract(metadata_json,'$.acpBinding.nodeId')=$p3)
                  AND json_extract(metadata_json,'$.acpBinding.nodeId')>$p4
                ORDER BY json_extract(metadata_json,'$.acpBinding.nodeId') LIMIT 51
                """,
                agent, grant, cwd, exact is null ? null : AcpBinding.Prefix + exact, AcpBinding.Prefix + after
            ).ToArray();
    }
}
