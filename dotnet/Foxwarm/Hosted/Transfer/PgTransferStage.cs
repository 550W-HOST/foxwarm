using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Sessions;
using Foxwarm.Transfer;

namespace Foxwarm.Hosted.Transfer;

internal sealed record StagedRow(string Kind, string Key, string Value)
{
    internal T Read<T>(PortableTag tag)
        where T : IPortableRecord =>
        (T)JsonSerializer.Deserialize(Value, PortableJson.TypeFor(tag))!;

    internal JsonObject Object() => JsonNode.Parse(Value)!.AsObject();

    internal void Append(IncrementalHash hash)
    {
        foreach (var text in new[] { Kind, Key, Value })
        {
            hash.AppendData(Encoding.UTF8.GetBytes(text));
            hash.AppendData([0]); // PostgreSQL text never contains a zero byte.
        }
    }
}

// Keep the verified transformation, not an untrusted input-shaped object to re-interpret
// after approval. The stream cursor is the sole source of the binary range locators.
internal sealed class PgTransferStage(TenantDb db, Guid job, Stream input, CancellationToken token)
    : ITransferStage,
        IDisposable
{
    private readonly List<StagedRow> pending = [];
    private readonly IncrementalHash hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
    private int pageBytes,
        batch;
    internal Guid JobId => job;
    internal int Rows { get; private set; }
    internal long Bytes { get; private set; }
    private long details;
    internal long ReservedBytes => Bytes + details;
    internal long FileBytes { get; private set; }
    internal int Largest { get; private set; }
    internal int FileCount { get; private set; }
    internal HashSet<string> EmptyDirectories { get; } = new(StringComparer.Ordinal);
    internal HashSet<string> Sessions { get; } = new(StringComparer.Ordinal);
    internal HashSet<string> Tasks { get; } = new(StringComparer.Ordinal);
    internal HashSet<string> Timers { get; } = new(StringComparer.Ordinal);
    internal List<(string Id, long Bytes)> Originals { get; } = [];

    public void Dispose() => hash.Dispose();

    public void Begin(string agent) { }

    private void Add(string kind, string key, string value)
    {
        token.ThrowIfCancellationRequested();
        var row = new StagedRow(kind, key, value);
        row.Append(hash);
        var size =
            Encoding.UTF8.GetByteCount(kind)
            + Encoding.UTF8.GetByteCount(key)
            + Encoding.UTF8.GetByteCount(value);
        Bytes += size;
        CheckReservation();
        pending.Add(row);
        pageBytes += size;
        if (pending.Count >= 256 || pageBytes >= 1 << 20)
            Flush();
    }

    internal void IncludeDetails(string page)
    {
        details += Encoding.UTF8.GetByteCount(page);
        CheckReservation();
    }

    private void CheckReservation()
    {
        if (ReservedBytes > PortableBounds.Structured)
            throw new TransferError(
                413,
                "too_large",
                "The validated records exceed the staging limit."
            );
    }

    private void Flush()
    {
        if (pending.Count == 0)
            return;
        db.Write(tx =>
            tx.Execute(
                """
                INSERT INTO agent_transfer_stage(job_id,ordinal,kind,identity_key,value,batch)
                SELECT $1,$2+n::integer,k,identity_key,v,$6 FROM unnest($3::text[],$4::text[],$5::text[])
                  WITH ORDINALITY AS r(k,identity_key,v,n)
                """,
                job,
                Rows,
                pending.Select(x => x.Kind).ToArray(),
                pending.Select(x => x.Key).ToArray(),
                pending.Select(x => x.Value).ToArray(),
                batch
            )
        );
        ++batch;
        Rows += pending.Count;
        pending.Clear();
        pageBytes = 0;
    }

    internal string Complete(TransferPlan plan)
    {
        Sessions.UnionWith(plan.Identity.Map.Values);
        Add("agent", plan.Identity.Destination, plan.Metadata.ToJsonText());
        foreach (var path in EmptyDirectories.Order(StringComparer.Ordinal))
            Add("folder", path, "{}");
        Flush();
        return Convert.ToHexStringLower(hash.GetHashAndReset());
    }

    private void Add(PortableTag tag, string key, IPortableRecord row) =>
        Add(tag.ToString(), key, JsonSerializer.Serialize(row, PortableJson.TypeFor(tag)));

    public void Presentation(string id, PortableMember row) =>
        Add(
            "presentation",
            id,
            new JsonObject
            {
                ["displayName"] = row.DisplayName,
                ["archived"] = row.Archived,
                ["pinned"] = row.Pinned,
                ["lastReplyExcerpt"] = row.LastReplyExcerpt,
            }.ToJsonText()
        );

    public void Reservation(string id, string target) => Add("reservation", id, target);

    public void Branch(ArchiveBranch row) =>
        Add(
            PortableTag.Branch,
            row.SessionId,
            new PortableBranch(
                row.SessionId,
                row.ParentSessionId,
                row.MessageCap,
                row.BlockCap,
                row.CreatedAt,
                row.UpdatedAt
            )
        );

    public void Message(ArchiveMessageRecord row) =>
        Add(
            PortableTag.Message,
            row.SessionId,
            new PortableMessage(
                row.SessionId,
                row.Agent,
                row.Seq,
                row.Timestamp,
                row.Role,
                row.Message
            )
        );

    public void Block(ArchiveBlockRecord row) =>
        Add(PortableTag.Block, row.SessionId, TransferSelection.Block(row));

    public void Session(JsonObject root) => Add("session", (string)root["id"]!, root.ToJsonText());

    public void Work(PortableTask row)
    {
        Tasks.Add(row.Id);
        Add(PortableTag.Task, row.Id, row);
    }

    public void Note(PortableNote row) => Add(PortableTag.Note, row.TaskId, row);

    public void Timer(JsonObject timer)
    {
        var id = (string)timer["id"]!;
        Timers.Add(id);
        Add("timer", id, timer.ToJsonText());
    }

    public void Folder(string path)
    {
        EmptyDirectories.Add(path);
        foreach (var parent in AgentFilePaths.Ancestors(path))
            EmptyDirectories.Remove(parent);
    }

    public Stream FileBody(string path)
    {
        var start = input.Position;
        foreach (var parent in AgentFilePaths.Ancestors(path))
            EmptyDirectories.Remove(parent);
        return new FileDigest(
            (length, digest) =>
            {
                FileCount++;
                FileBytes += length;
                Largest = Math.Max(Largest, length);
                Add("file", path, Locator(start, length, digest));
            }
        );
    }

    public void Original(string id, byte[] content)
    {
        Originals.Add((id, content.Length));
        Add("media", id, Locator(input.Position - content.Length, content.Length, id[..64]));
    }

    private static string Locator(long start, int length, string digest) =>
        new JsonObject
        {
            ["offset"] = start,
            ["length"] = length,
            ["sha256"] = digest,
        }.ToJsonText();

    private sealed class FileDigest(Action<int, string> finish) : Stream
    {
        private readonly IncrementalHash hash = IncrementalHash.CreateHash(
            HashAlgorithmName.SHA256
        );
        private int size;

        public override ValueTask WriteAsync(
            ReadOnlyMemory<byte> bytes,
            CancellationToken token = default
        )
        {
            hash.AppendData(bytes.Span);
            size += bytes.Length;
            return ValueTask.CompletedTask;
        }

        protected override void Dispose(bool disposing)
        {
            if (!disposing)
                return;
            using (hash)
                finish(size, Convert.ToHexStringLower(hash.GetHashAndReset()));
            base.Dispose(disposing);
        }

        public override bool CanRead => false;
        public override bool CanSeek => false;
        public override bool CanWrite => true;
        public override long Position
        {
            get => size;
            set => throw new NotSupportedException();
        }
        public override long Length => size;

        public override void Flush() { }

        public override void SetLength(long value) => throw new NotSupportedException();

        public override int Read(byte[] bytes, int offset, int count) =>
            throw new NotSupportedException();

        public override void Write(byte[] bytes, int offset, int count) =>
            throw new NotSupportedException();

        public override long Seek(long offset, SeekOrigin origin) =>
            throw new NotSupportedException();
    }
}
