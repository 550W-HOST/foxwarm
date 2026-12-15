using System.Data.Common;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Secrets;
using Foxwarm.Sessions;
using Foxwarm.Storage;

namespace Foxwarm.Transfer;

// Each pass selects the same logical transcript. The first closes each database page
// before writing a part; the second can run in one database snapshot without blob I/O.
internal abstract partial class TransferSource(string agent, CancellationToken token) : IDisposable
{
    protected readonly string Agent = agent;
    protected readonly CancellationToken Token = token;
    private readonly IncrementalHash transcript = IncrementalHash.CreateHash(
        HashAlgorithmName.SHA256
    );
    private readonly List<PortableNotice> notices = [];
    private TransferReport report = null!;
    private int rows;
    internal int Records => rows;
    internal bool Writing { get; private set; }
    protected abstract bool PendingMove { get; }
    protected abstract JsonObject Document(StateDocumentName name);
    protected abstract bool AgentExists(string name);
    protected abstract Task<JsonObject> AuthorityAsync(string id, TransferReport report);
    protected abstract IEnumerable<SelectedFile> Files();
    protected abstract Stream OpenImage(string key);
    protected abstract string ReservationTable { get; }

    protected enum Store
    {
        Catalog,
        Archive,
        Tasks,
    }

    protected abstract List<T> Query<T>(
        Store store,
        string sql,
        Func<DbDataReader, T> read,
        params object[] parameters
    );

    protected sealed record SelectedFile(
        string Path,
        bool Directory,
        long Length,
        byte[]? Digest,
        long Generation,
        Func<Stream>? Open,
        bool Excluded = false
    );

    protected List<T> Page<T>(DbCommand command, Func<DbDataReader, T> read)
    {
        Token.ThrowIfCancellationRequested();
        using var reader = command.ExecuteReader();
        var page = new List<T>();
        var size = 0L;
        while (reader.Read())
        {
            Token.ThrowIfCancellationRequested();
            page.Add(read(reader));
            for (var field = 0; field < reader.FieldCount; ++field)
                if (reader.GetFieldType(field) == typeof(string) && !reader.IsDBNull(field))
                    size += reader.GetString(field).Length;
            if (size >= PortableBounds.MiB)
                break;
        }
        return page;
    }

    private void Track(IPortableRecord record)
    {
        Token.ThrowIfCancellationRequested();
        if (++rows > PortableBounds.Records)
            throw new InvalidDataException("Too many transfer records.");
        var tag = PortableJson.Tag(record);
        var json = JsonSerializer.SerializeToUtf8Bytes(record, PortableJson.TypeFor(tag));
        transcript.AppendData([(byte)tag]);
        transcript.AppendData(json);
    }

    private PortableAgent Metadata(TransferReport details)
    {
        var all = Document(StateDocumentName.Agents);
        if (all["agents"] is JsonArray && all["metadata"] is JsonObject legacy)
            all = legacy;
        if (!AgentExists(Agent))
            throw new InvalidDataException("Agent not found.");
        var entry = all[Agent]?.AsObject() ?? new();
        var ancestors = new List<JsonObject>();
        var seen = new HashSet<string>(StringComparer.Ordinal) { Agent };
        var row = entry;
        while (row["createdBy"] is { } key)
        {
            var parent = (string)key!;
            AgentCatalog.ValidateName(parent);
            if (!seen.Add(parent) || !AgentExists(parent))
                throw new InvalidDataException("Invalid Agent creator ancestry.");
            row = all[parent]?.AsObject() ?? new();
            ancestors.Add(row);
        }
        return TransferSelection.Agent(Agent, entry, ancestors, PendingMove, details);
    }

    internal PortableAgent Preflight()
    {
        var selected = Metadata(new());
        _ = TransferSelection.Metadata(selected, Agent);
        if (
            Query(
                    Store.Catalog,
                    "SELECT count(*) FROM session_catalog WHERE agent=$1",
                    r => r.GetInt64(0),
                    Agent
                )
                .Single() > PortableBounds.Members
        )
            throw new TransferError(413, "too_large", "This Agent exceeds the Session limit.");
        return selected;
    }

    internal string[] Unsettled() =>
        Query(
                Store.Catalog,
                "SELECT session_id FROM session_catalog WHERE agent=$1 AND (busy<>0 OR queue_length>0 OR managed_pending_count>0) ORDER BY session_id LIMIT 100",
                row => row.GetString(0),
                Agent
            )
            .ToArray();

    internal async Task<byte[]> CaptureAsync(Stream? output, int globalRuleCount)
    {
        Writing = output != null;
        report = new(notice =>
        {
            if (notices.Count >= PortableBounds.Records)
                throw new InvalidDataException("Too many transfer notices.");
            notices.Add(notice);
        });
        var selected = Metadata(report);
        if (globalRuleCount > 0)
            report.Add(
                "globalRules",
                globalRuleCount.ToString(System.Globalization.CultureInfo.InvariantCulture)
            );
        var version = (int?)Document(StateDocumentName.Installation)["minimumReaderVersion"] ?? 1;
        var header = new PortableHeader(
            ProductVersion.Value,
            Agent,
            version,
            AgentCatalog.RequiredReaderLevel(
                new() { [Agent] = TransferSelection.Metadata(selected, Agent) }
            ),
            1,
            []
        );
        Track(header);
        if (output != null)
            await PortablePackage.WriteAsync(output, header, Entries(selected), Token);
        else
            await foreach (var _ in Entries(selected)) { }
        return transcript.GetHashAndReset();
    }

    private async IAsyncEnumerable<PortableEntry> Entries(PortableAgent selected)
    {
        await foreach (var entry in Select(selected))
        {
            Track(entry.Record);
            yield return entry;
        }
    }

    private async IAsyncEnumerable<PortableEntry> Select(PortableAgent selected)
    {
        yield return new(selected);
        var identity = new TransferIdentity(Agent, null, new());
        var reservations = TransferSelection.Reservations(Agent, Ledger(), report);
        foreach (var row in Members())
        {
            identity.Add(row);
            yield return new(row);
        }
        foreach (var row in reservations)
        {
            identity.Add(row);
            yield return new(row);
        }
        identity.Seal();
        var history = new TransferHistory(report);
        foreach (var row in Archive(identity, history))
            yield return new(row);
        foreach (var id in identity.Members)
        {
            Token.ThrowIfCancellationRequested();
            var authority = await AuthorityAsync(id, report);
            foreach (var record in TransferSelection.Authority(id, authority, history, report))
                yield return new(record);
        }
        foreach (var work in Tasks(identity))
            yield return new(work);
        var timers = Document(StateDocumentName.Timers)["timers"]?.AsArray() ?? [];
        foreach (
            var timer in timers
                .OfType<JsonObject>()
                .OrderBy(t => (string?)t["id"], StringComparer.Ordinal)
        )
            if (TransferSelection.Timer(timer, identity, report) is { } clock)
                yield return new(clock);
        var directories = new HashSet<string>(StringComparer.Ordinal);
        foreach (var file in Files())
        {
            Token.ThrowIfCancellationRequested();
            if (
                !TransferSelection.IncludeFile(
                    Agent,
                    file.Path,
                    !file.Excluded,
                    false,
                    file.Length,
                    report
                )
            )
                continue;
            foreach (var parent in AgentFilePaths.Ancestors(file.Path))
                if (directories.Add(parent))
                    yield return new(new PortableDirectory(parent));
            transcript.AppendData(BitConverter.GetBytes(file.Generation));
            if (file.Directory)
            {
                if (directories.Add(file.Path))
                    yield return new(new PortableDirectory(file.Path));
                continue;
            }
            transcript.AppendData(file.Digest!);
            using var payload = Writing ? file.Open!() : null;
            yield return new(
                new PortableFile(file.Path, checked((int)file.Length)),
                payload,
                file.Digest
            );
        }
        foreach (var original in history.Media.OrderBy(m => m.BlobId, StringComparer.Ordinal))
        {
            using var payload = Writing ? OpenImage(original.BlobId) : null;
            yield return new(original, payload);
        }
        if (Document(StateDocumentName.Secrets)["entries"] is JsonObject secrets)
            foreach (var (name, entry) in secrets.OrderBy(pair => pair.Key, StringComparer.Ordinal))
                if (entry is JsonObject value && SecretStore.OwnerOf(value) == Agent)
                    report.Add("secret", name);
        if (Document(StateDocumentName.Channels)["channels"] is JsonObject channels)
            foreach (
                var (key, binding) in channels.OrderBy(pair => pair.Key, StringComparer.Ordinal)
            )
                if (
                    identity.Resolve(
                        SessionWait.Text(binding is JsonObject b ? b["sessionId"] : binding)
                    ) != null
                )
                    report.Add("channel", key.Split(':')[0]);
        foreach (var notice in notices)
            yield return new(notice);
    }

    private IEnumerable<KeyValuePair<string, string>> Ledger()
    {
        var after = "";
        while (true)
        {
            var page = Query(
                Store.Archive,
                $"SELECT session_id,canonical_session_id FROM {ReservationTable} WHERE session_id>$1 ORDER BY session_id LIMIT 256",
                row => new KeyValuePair<string, string>(row.GetString(0), row.GetString(1)),
                after
            );
            if (page.Count == 0)
                yield break;
            foreach (var pair in page)
                yield return pair;
            after = page[^1].Key;
        }
    }

    private IEnumerable<PortableMember> Members()
    {
        var after = "";
        var count = 0;
        while (true)
        {
            var page = Query(
                Store.Catalog,
                "SELECT session_id,metadata_json,last_reply_excerpt FROM session_catalog WHERE agent=$1 AND session_id>$2 ORDER BY session_id LIMIT 64",
                r =>
                {
                    var row = JsonNode.Parse(r.GetString(1))!.AsObject();
                    if ((string?)row["id"] != r.GetString(0) || (string?)row["agent"] != Agent)
                        throw new InvalidDataException("Invalid catalog membership.");
                    if (!r.IsDBNull(2))
                        row["lastReplyExcerpt"] = r.GetString(2);
                    return TransferSelection.Member(Agent, row, report)!;
                },
                Agent,
                after
            );
            if (page.Count == 0)
                yield break;
            foreach (var member in page)
            {
                if (++count > PortableBounds.Members)
                    throw new InvalidDataException("Too many Agent Sessions.");
                yield return member;
            }
            after = page[^1].Id;
        }
    }

    private static string? Text(DbDataReader row, int field) =>
        row.IsDBNull(field) ? null : row.GetString(field);

    private static long? Time(DbDataReader row, int field) =>
        row.IsDBNull(field) ? null : row.GetInt64(field);

    private static JsonArray? ArrayField(DbDataReader row, int field) =>
        row.IsDBNull(field) ? null : JsonNode.Parse(row.GetString(field))!.AsArray();

    private IEnumerable<IPortableRecord> Archive(TransferIdentity identity, TransferHistory history)
    {
        foreach (var id in identity.Members)
        foreach (
            var row in Query(
                Store.Archive,
                "SELECT parent_session_id,fork_message_seq,fork_block_id,created_at,updated_at FROM archive_branches WHERE session_id=$1",
                r => new PortableBranch(
                    id,
                    Text(r, 0),
                    r.GetInt64(1),
                    r.GetInt64(2),
                    r.GetInt64(3),
                    r.GetInt64(4)
                ),
                id
            )
        )
            yield return row;
        foreach (var id in identity.Members)
        {
            long after = 0;
            while (true)
            {
                var page = Query(
                    Store.Archive,
                    "SELECT agent,seq,timestamp,role,message_json FROM archive_messages WHERE session_id=$1 AND seq>$2 ORDER BY seq LIMIT 256",
                    r =>
                        ArchiveMessageRecord.FromStored(
                            id,
                            r.GetString(0),
                            r.GetInt64(1),
                            r.GetDouble(2),
                            r.GetString(3),
                            r.GetString(4)
                        ),
                    id,
                    after
                );
                if (page.Count == 0)
                    break;
                foreach (var row in page)
                    yield return TransferSelection.Message(row, history);
                after = page[^1].Seq;
            }
        }
        foreach (var id in identity.Members)
        {
            long after = 0;
            while (true)
            {
                var page = Query(
                    Store.Archive,
                    "SELECT agent,id,level,source_kind,source_start,source_end,source_block_ids_json,raw_start_seq,raw_end_seq,raw_start_timestamp,raw_end_timestamp,summary,memory_facts_json,created_at,friction_score FROM archive_blocks WHERE session_id=$1 AND id>$2 ORDER BY id LIMIT 128",
                    r => new ArchiveBlockRecord(
                        id,
                        r.GetString(0),
                        r.GetInt64(1),
                        r.GetInt32(2),
                        r.GetString(3),
                        r.GetInt64(4),
                        r.GetInt64(5),
                        ArrayField(r, 6),
                        r.GetInt64(7),
                        r.GetInt64(8),
                        r.IsDBNull(9) ? null : r.GetDouble(9),
                        r.IsDBNull(10) ? null : r.GetDouble(10),
                        r.GetString(11),
                        ArrayField(r, 12),
                        r.GetInt64(13),
                        r.IsDBNull(14) ? null : r.GetInt32(14)
                    ),
                    id,
                    after
                );
                if (page.Count == 0)
                    break;
                foreach (var row in page)
                    yield return TransferSelection.Block(row);
                after = page[^1].Id;
            }
        }
    }

    public virtual void Dispose() => transcript.Dispose();
}
