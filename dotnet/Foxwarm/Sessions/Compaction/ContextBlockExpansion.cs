using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

internal static class ContextBlockExpansion
{
    public static JsonObject? Render(
        IArchiveSession archive,
        string id,
        long blockId,
        int previewLength,
        TimeZoneInfo? zone = null,
        DeletedHistory? deleted = null
    ) => new ArchiveContextReader(archive, zone).Expand(id, blockId, previewLength, deleted);
}
