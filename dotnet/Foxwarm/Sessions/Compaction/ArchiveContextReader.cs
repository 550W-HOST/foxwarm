using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

// Pure source lookup shared by model recall and the existing WebUI block expansion.
internal sealed class ArchiveContextReader(IArchiveSession archive, TimeZoneInfo? zone = null)
{
    internal static ArchiveBlockRecord HydrateBlock(
        IArchiveSession archive,
        ArchiveBlockRecord block
    )
    {
        if (block.RawStartTimestamp is not null && block.RawEndTimestamp is not null)
            return block;
        var first = archive
            .ReadEffectiveMessagesPage(block.RawStartSeq, block.RawStartSeq, 1)
            .FirstOrDefault()
            ?.Timestamp;
        var last =
            block.RawStartSeq == block.RawEndSeq
                ? first
                : archive
                    .ReadEffectiveMessagesPage(block.RawEndSeq, block.RawEndSeq, 1)
                    .FirstOrDefault()
                    ?.Timestamp;
        return block with
        {
            RawStartTimestamp = block.RawStartTimestamp ?? first,
            RawEndTimestamp = block.RawEndTimestamp ?? last,
        };
    }

    internal ArchiveStats Stats() => archive.EffectiveMessageStats();

    internal IReadOnlyList<ArchiveBlockTopology> Topology() => archive.EffectiveBlockTopology();

    internal ArchiveBlockRecord? Block(long id) =>
        archive.ReadEffectiveBlocksRange(id, id).FirstOrDefault();

    /// <summary>The blocks with these IDs, in the given order. Many IDs are read with one
    /// range query instead of one query each.</summary>
    internal IReadOnlyList<ArchiveBlockRecord> Blocks(IReadOnlyList<long> ids)
    {
        if (ids.Count <= 32)
            return ids.Select(Block).OfType<ArchiveBlockRecord>().ToArray();
        var rows = archive
            .ReadEffectiveBlocksRange(ids.Min(), ids.Max())
            .GroupBy(row => row.Id)
            .ToDictionary(group => group.Key, group => group.First());
        return ids.Select(id => rows.GetValueOrDefault(id)).OfType<ArchiveBlockRecord>().ToArray();
    }

    internal IReadOnlyList<ArchiveMessageRecord> Messages(long first, long last) =>
        archive.ReadEffectiveMessagesRange(first, last);

    internal IReadOnlyList<ArchiveBlockRecord> Children(ArchiveBlockRecord block)
    {
        if (block.SourceKind != "block")
            return [];
        if (block.SourceBlockIds is { Count: > 0 })
            return block
                .SourceBlockIds.Select(value => Block(value!.GetValue<long>()))
                .OfType<ArchiveBlockRecord>()
                .ToArray();
        return archive.ReadEffectiveBlocksRange(
            Math.Min(block.SourceStart, block.SourceEnd),
            Math.Max(block.SourceStart, block.SourceEnd)
        );
    }

    internal IReadOnlyList<ArchiveBlockTopology> Frontier(
        IReadOnlyList<ArchiveBlockTopology> topology
    )
    {
        var parents = ArchiveCoverage.Parents(topology);
        return topology.Where(row => !parents.ContainsKey(row.Id)).ToArray();
    }

    internal static PreviewItem BlockItem(ArchiveBlockRecord block, string? ownerId = null, TimeZoneInfo? zone = null)
    {
        var text = SessionWait.Text(block.ToMessage(zone)["parts"]?[0]?["text"]) ?? block.Summary;
        return new(
            $"[CTX B#{block.Id}{ContextPreviewRenderer.Time(block.CreatedAt)}] "
                + (
                    ownerId is not null && ownerId != block.SessionId
                        ? "[inherited: " + block.SessionId + "]"
                        : "[local]"
                ),
            text,
            text,
            null,
            DrillDown: ContextPreviewRenderer.ArchiveDrill(
                ownerId ?? block.SessionId,
                $"B#{block.Id}"
            )
        );
    }

    /// <param name="deleted">Messages deleted from the conversation, which the Chat leaves out of a block's span.</param>
    internal JsonObject? Expand(string sessionId, long blockId, int previewLength, DeletedHistory? deleted = null)
    {
        var target = Block(blockId);
        if (target is null)
            return null;
        var items = new JsonArray();
        if (target.SourceKind == "block")
            foreach (var child in Children(target))
            {
                var message = child.ToMessage(zone);
                ((JsonObject)message["__meta"]!)["contextArchiveItem"] = new JsonObject
                {
                    ["kind"] = "block",
                    ["id"] = child.Id,
                };
                items.Add(
                    new JsonObject
                    {
                        ["kind"] = "block",
                        ["message"] = message,
                        ["block"] = child.ToContextMeta(),
                        ["timestamp"] = child.CreatedAt,
                        ["sourceSessionId"] = child.SessionId,
                        ["inherited"] = child.SessionId != sessionId,
                    }
                );
            }
        else
            foreach (var record in Messages(target.SourceStart, target.SourceEnd))
            {
                if (deleted?.Contains(record.Seq) == true)
                    continue;
                var message = (JsonObject)record.Message.DeepClone();
                var meta = message["__meta"] as JsonObject ?? new JsonObject();
                message["__meta"] = meta;
                meta["contextArchiveItem"] = new JsonObject
                {
                    ["kind"] = "message",
                    ["seq"] = record.Seq,
                };
                items.Add(
                    new JsonObject
                    {
                        ["kind"] = "message",
                        ["message"] = message,
                        ["seq"] = record.Seq,
                        ["timestamp"] = record.Timestamp,
                        ["sourceSessionId"] = record.SessionId,
                        ["inherited"] = record.SessionId != sessionId,
                    }
                );
            }
        var renderer = new ContextPreviewRenderer(
            new JsonObject { ["previewLength"] = previewLength },
            1000
        );
        return new JsonObject
        {
            ["sessionId"] = sessionId,
            ["blockId"] = blockId,
            ["expansionKind"] = target.SourceKind == "block" ? "child-blocks" : "messages",
            ["target"] = $"B#{blockId}",
            ["previewLength"] = previewLength,
            ["text"] = renderer.RenderItems(
                [BlockItem(target, sessionId, zone)],
                $"CTX-BLOCK B#{blockId} for session `{sessionId}`.",
                _ => "Block summary:",
                "No summary."
            ),
            ["items"] = items,
            ["messages"] = new JsonArray(
                items.OfType<JsonObject>().Select(item => item["message"]?.DeepClone()).ToArray()
            ),
            ["totalItems"] = items.Count,
            ["block"] = target.ToContextMeta(),
        };
    }
}
