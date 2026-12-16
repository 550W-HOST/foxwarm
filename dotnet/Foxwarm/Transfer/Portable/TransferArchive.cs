using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Transfer;

// Retain graph keys and high-water marks, never Archive message bodies or block summaries.
internal sealed class TransferArchive(TransferIdentity identity)
{
    private sealed class Owner
    {
        internal ArchiveBranch? Branch;
        internal long MessageHigh,
            BlockHigh,
            NextMessage,
            NextBlock;
        internal readonly Dictionary<long, Block> Blocks = [];
    }

    private readonly record struct Block(
        int Level,
        long Start,
        long End,
        long RawStart,
        long RawEnd
    );

    private readonly record struct Edge(string Owner, long Source, int Level);

    private readonly List<Edge> edges = [];
    private readonly Dictionary<string, Owner> owners = identity.Members.ToDictionary(
        identity.MemberId,
        _ => new Owner(),
        StringComparer.Ordinal
    );

    internal ArchiveBranch Branch(PortableBranch row)
    {
        var id = identity.MemberId(row.SessionId);
        var parent = row.ParentSessionId is null ? null : identity.Local(row.ParentSessionId);
        var owner = owners[id];
        if (
            owner.Branch is not null
            || row.MessageCap < 0
            || row.BlockCap < 0
            || parent is null && (row.MessageCap != 0 || row.BlockCap != 0)
        )
            throw new InvalidDataException("Invalid or duplicate Archive branch.");
        owner.MessageHigh = row.MessageCap;
        owner.BlockHigh = row.BlockCap;
        return owner.Branch = new(
            id,
            parent,
            row.MessageCap,
            row.BlockCap,
            row.CreatedAt,
            row.UpdatedAt
        );
    }

    internal void CheckBranches() =>
        TransferIdentity.ValidateParents(owners.Keys, id => owners[id].Branch?.ParentSessionId);

    internal ArchiveMessageRecord Message(PortableMessage row, TransferHistory history)
    {
        var id = identity.MemberId(row.SessionId);
        var owner = owners[id];
        if (row.Agent != identity.Source || row.Seq <= owner.MessageHigh)
            throw new InvalidDataException("Duplicate or out-of-order Archive message.");
        owner.MessageHigh = row.Seq;
        var message = history.Project(row.Message);
        if (message["__meta"]?["contextBlock"] is not null)
            throw new InvalidDataException("A context block cannot be a raw Archive message.");
        return ArchiveMessageRecord.FromStored(
            id,
            identity.Destination,
            row.Seq,
            row.Timestamp,
            row.Role,
            EcmaJson.Stringify(message)
        );
    }

    internal ArchiveBlockRecord AddBlock(PortableBlock row)
    {
        var id = identity.MemberId(row.SessionId);
        var owner = owners[id];
        if (row.Agent != identity.Source || row.Id <= owner.BlockHigh)
            throw new InvalidDataException("Duplicate or out-of-order Archive block.");
        var block = new ArchiveBlockRecord(
            id,
            identity.Destination,
            row.Id,
            row.Level,
            row.SourceKind,
            row.SourceStart,
            row.SourceEnd,
            row.SourceBlockIds,
            row.RawStartSeq,
            row.RawEndSeq,
            row.RawStartTimestamp,
            row.RawEndTimestamp,
            row.Summary,
            row.MemoryFacts,
            row.CreatedAt,
            row.FrictionScore
        );
        SqliteArchiveMessageStore.ValidateBlock(block, id);
        _ = block.ToMessage(); // Includes the same timestamp conversion as recall.
        owner.BlockHigh = row.Id;
        owner.MessageHigh = Math.Max(owner.MessageHigh, row.RawEndSeq);
        owner.Blocks.Add(
            row.Id,
            new(row.Level, row.SourceStart, row.SourceEnd, row.RawStartSeq, row.RawEndSeq)
        );
        if (row.SourceKind == "block")
            Sources(id, row.Id, row.Level, row.SourceStart, row.SourceEnd, row.SourceBlockIds);
        else if (row.SourceBlockIds is not null)
            throw new InvalidDataException("Unexpected child blocks on a message-backed block.");
        return block;
    }

    private void Sources(string id, long block, int level, long start, long end, JsonArray? ids)
    {
        void Edge(long source)
        {
            // New blocks can only refer backwards. Check the effective owner after all rows,
            // since an ancestor's physical block may occur later in the stream.
            if (source <= 0 || source >= block || edges.Count >= PortableBounds.Records)
                throw new InvalidDataException("Invalid or excessive Archive block dependencies.");
            edges.Add(new(id, source, level));
        }
        if (ids is null)
        {
            // Historical ascending range with no list: never expand a user-supplied interval.
            Edge(start);
            if (end != start)
                Edge(end);
            return;
        }
        if (ids.Count == 0 || (long?)ids[0] != start || (long?)ids[^1] != end)
            throw new InvalidDataException("Archive block source endpoints disagree.");
        var seen = new HashSet<long>();
        foreach (var item in ids)
        {
            if (item is null || !seen.Add((long)item))
                throw new InvalidDataException("Invalid or duplicate child block.");
            Edge((long)item);
        }
    }

    private Block Effective(string ownerId, long blockId)
    {
        var owner = owners[ownerId];
        while (owner.Branch is { ParentSessionId: { } parent } branch && blockId <= branch.BlockCap)
            owner = owners[parent];
        return owner.Blocks.TryGetValue(blockId, out var block)
            ? block
            : throw new InvalidDataException("Missing effective Archive block.");
    }

    internal void Authority(string id, JsonObject root)
    {
        var owner = owners[id];
        if (owner.NextMessage != 0)
            throw new InvalidDataException("Duplicate Session authority.");
        owner.NextMessage = (long)root["nextMessageSeq"]!;
        owner.NextBlock = (long)root["nextBlockId"]!;
        if (owner.NextMessage <= owner.MessageHigh || owner.NextBlock <= owner.BlockHigh)
            throw new InvalidDataException("Session high-water mark precedes its Archive.");
        var sequences = new HashSet<long>();
        foreach (var message in root["history"]!.AsArray())
        {
            var meta = message!["__meta"];
            if (
                meta?["seq"] is { } seq
                && ((long)seq >= owner.NextMessage || !sequences.Add((long)seq))
            )
                throw new InvalidDataException("Invalid or duplicate active message sequence.");
            if (meta?["contextBlock"] is not JsonObject context)
                continue;
            var blockId = (long)context["id"]!;
            var block = Effective(id, blockId);
            if (
                block
                != new Block(
                    (int)context["level"]!,
                    (long)context["sourceStart"]!,
                    (long)context["sourceEnd"]!,
                    (long)context["rawStartSeq"]!,
                    (long)context["rawEndSeq"]!
                )
            )
                throw new InvalidDataException("Active context block disagrees with its Archive.");
            if (block.Level > 1)
                Sources(
                    id,
                    blockId,
                    block.Level,
                    block.Start,
                    block.End,
                    context["sourceBlockIds"] as JsonArray
                );
        }
    }

    internal void Complete()
    {
        foreach (var owner in owners.Values)
        {
            if (owner.NextMessage == 0)
                throw new InvalidDataException("Catalog member lacks a Session authority.");
            if (
                owner.Branch is { ParentSessionId: { } parent } branch
                && (
                    branch.MessageCap >= owners[parent].NextMessage
                    || branch.BlockCap >= owners[parent].NextBlock
                )
            )
                throw new InvalidDataException(
                    "Archive fork exceeds the parent's high-water marks."
                );
        }
        foreach (var edge in edges)
            if (Effective(edge.Owner, edge.Source).Level >= edge.Level)
                throw new InvalidDataException("Invalid Archive block hierarchy.");
    }
}
