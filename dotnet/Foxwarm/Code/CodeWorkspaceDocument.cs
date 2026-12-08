using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Storage;

namespace Foxwarm.Code;

/// <summary>
/// The per-Node Code workspaces of a runtime without a master Node: one state document
/// (<see cref="StateDocumentName.CodeWorkspaces"/>) holding each Node's workspace text verbatim,
/// as Code wrote it, with the times Code's file service compares. Code reaches an entry as
/// <c>foxwarm://workspace/node-&lt;escaped id&gt;.code-workspace</c>; the entry name is the file
/// name file mode uses under <c>state/vscode-web/</c>, which is also how export writes it.
/// Every change of an entry is one read-modify-replace of the document under this object's
/// lock, so concurrent writes of different Nodes keep each other's entries; only the tenant's
/// lease owner writes, and its replacements are fenced.
/// </summary>
internal sealed class CodeWorkspaceDocument(IStateDocument document)
{
    internal const string Authority = "workspace";

    /// <summary>A workspace entry's text limit: workspaces are small settings documents.</summary>
    internal const int MaxEntryBytes = 1024 * 1024;

    internal const string AgentFilesKey = "@agent";
    internal const string AgentFilesName = "agent-files.code-workspace";

    private const string Prefix = "node-";
    private const string Suffix = ".code-workspace";
    private readonly object gate = new();

    internal sealed record Entry(string Text, long CTime, long MTime);

    internal static string Name(string nodeId) =>
        nodeId == AgentFilesKey ? AgentFilesName : Prefix + Uri.EscapeDataString(nodeId) + Suffix;

    /// <summary>
    /// The entry's URI. Its path segment is the escaped name, which the Foxwarm URI readers
    /// decode once, as they do for the file name of a master workspace file.
    /// </summary>
    internal static string WorkspaceUri(string nodeId) =>
        "foxwarm://" + Authority + "/" + Uri.EscapeDataString(Name(nodeId));

    /// <summary>The document key for an exact workspace filename, or null for an unknown name.</summary>
    internal static string? KeyOf(string? name)
    {
        if (name == AgentFilesName) return AgentFilesKey;
        if (
            name is null
            || !name.StartsWith(Prefix, StringComparison.Ordinal)
            || !name.EndsWith(Suffix, StringComparison.Ordinal)
            || name.Length <= Prefix.Length + Suffix.Length
        )
            return null;
        string nodeId;
        try
        {
            nodeId = Uri.UnescapeDataString(name[Prefix.Length..^Suffix.Length]);
            Foxwarm.Nodes.NodeProviderRegistry.ValidateId(nodeId);
        }
        catch (Exception error) when (error is InvalidDataException or ArgumentException or UriFormatException)
        {
            return null;
        }
        return Name(nodeId) == name ? nodeId : null;
    }

    internal static Dictionary<string, Entry> Parse(string? text)
    {
        var entries = new Dictionary<string, Entry>(StringComparer.Ordinal);
        if (text is null)
            return entries;
        if (
            JsonNode.Parse(text) is not JsonObject root
            || root["version"]?.GetValue<int>() != 1
            || root["workspaces"] is not JsonObject workspaces
        )
            throw new InvalidDataException("The Code workspace document is invalid.");
        foreach (var (nodeId, value) in workspaces)
        {
            if (
                value is not JsonObject entry
                || entry["text"] is not JsonValue entryText
                || !entryText.TryGetValue<string>(out var workspace)
            )
                throw new InvalidDataException("The Code workspace document is invalid.");
            entries[nodeId] = new(
                workspace,
                entry["ctime"]?.GetValue<long>() ?? 0,
                entry["mtime"]?.GetValue<long>() ?? 0
            );
        }
        return entries;
    }

    internal static string Serialize(IEnumerable<KeyValuePair<string, Entry>> entries)
    {
        var workspaces = new JsonObject();
        foreach (var (nodeId, entry) in entries.OrderBy(item => item.Key, StringComparer.Ordinal))
            workspaces[nodeId] = new JsonObject
            {
                ["text"] = entry.Text,
                ["ctime"] = entry.CTime,
                ["mtime"] = entry.MTime,
            };
        return new JsonObject { ["version"] = 1, ["workspaces"] = workspaces }.ToJsonString();
    }

    internal Dictionary<string, Entry> All() => Parse(document.ReadText());

    internal Entry? Read(string nodeId) => All().GetValueOrDefault(nodeId);

    /// <summary>
    /// Replaces one entry from its current value (null when absent). A null result leaves the
    /// document unchanged. Returns the entry as it is afterwards.
    /// </summary>
    internal Entry? Update(string nodeId, Func<Entry?, string?> change)
    {
        lock (gate)
        {
            var entries = All();
            var current = entries.GetValueOrDefault(nodeId);
            if (change(current) is not { } text)
                return current;
            if (Encoding.UTF8.GetByteCount(text) > MaxEntryBytes)
                throw new CodeServiceException(
                    "PayloadTooLarge",
                    "The Code workspace exceeds its size limit."
                );
            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            // Code detects a change by its time: a write in the same millisecond still moves it.
            var next = new Entry(
                text,
                current?.CTime ?? now,
                current is null ? now : Math.Max(now, current.MTime + 1)
            );
            entries[nodeId] = next;
            document.ReplaceText(Serialize(entries));
            return next;
        }
    }

    /// <summary>The Code file-service stat of an entry.</summary>
    internal static JsonObject Stat(Entry entry) =>
        new()
        {
            ["type"] = 1,
            ["ctime"] = entry.CTime,
            ["mtime"] = entry.MTime,
            ["size"] = (ulong)Encoding.UTF8.GetByteCount(entry.Text),
        };
}
