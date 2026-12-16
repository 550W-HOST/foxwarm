using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Secrets;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Transfer;

internal static class StandaloneTransfer
{
    internal static async Task<int> RunAsync(string[] args, TextWriter output, TextWriter error)
    {
        if (
            args
            is not ["agent", "convert", "--input", _, "--out", _]
                and not ["agent", "convert", "--input", _, "--out", _, "--import-as", _]
        )
        {
            await error.WriteLineAsync(
                "Usage: foxwarm agent convert --input FILE.fwagent --out NEW_DIRECTORY [--import-as NAME]"
            );
            return 2;
        }
        try
        {
            var plan = await ConvertAsync(args[3], args[5], args.Length == 8 ? args[7] : null);
            await output.WriteLineAsync(
                $"Converted Agent {plan.Identity.Destination}. Sessions: {plan.Identity.Members.Count()}. Review the sibling report, memory, skills and rules before starting it."
            );
            return 0;
        }
        catch (Exception failure)
        {
            await error.WriteLineAsync(
                failure is InvalidDataException or IOException or UnauthorizedAccessException
                    ? failure.Message
                    : "Cannot convert the Agent package."
            );
            return 1;
        }
    }

    private static FileStream OpenPackage(string input)
    {
        // Resolve directory links (including /tmp on macOS), never the final component.
        var path = Path.GetFullPath(input);
        if (Path.GetDirectoryName(path) is { } parent)
            path = Path.Combine(
                AuthorizationPaths.CanonicalPotential(parent),
                Path.GetFileName(path)
            );
        try
        {
            return AgentExportFiles.OpenRegular(path);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            var message =
                !Path.Exists(path) ? "Input package not found. Check the --input path."
                : !WorkspaceTools.RegularFile(path) || new FileInfo(path).LinkTarget is not null
                    ? "Input must be a regular file. Select the package itself, not a link or device."
                : "Cannot read the input package. Check its permissions or whether it is locked.";
            throw new IOException(message, error);
        }
    }

    internal static void PrivateDirectory(string path)
    {
        if (OperatingSystem.IsWindows())
            AgentExportFiles.CreatePrivateWindowsDirectory(path);
        else
            Directory.CreateDirectory(
                path,
                UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute
            );
    }

    internal static async Task<TransferPlan> ConvertAsync(
        string input,
        string output,
        string? importAs,
        CancellationToken token = default
    )
    {
        using var source = OpenPackage(input);
        // File attributes alone cannot identify every Unix device.
        var file = OpenFileMetadata.Read(source.SafeFileHandle, "Input must be a regular file.");
        if (file.Size < PortablePackage.MagicLength)
            throw new InvalidDataException("Expected a .fwagent package.");
        var destination = AgentExportFiles.Destination(
            Path.GetFullPath(output),
            source.Name,
            source.Name
        );
        var stage = Path.Combine(
            Path.GetDirectoryName(destination)!,
            ".agent-export-" + Guid.NewGuid().ToString("N")
        );
        var report = destination + ".report.json";
        var published = false;
        PrivateDirectory(stage);
        try
        {
            Directory.CreateDirectory(Path.Combine(stage, "state"));
            // Initialize empty native stores with exactly the ordinary file-mode migrations.
            using (var journal = new LlmRequestJournalStore(stage))
                await SqliteOnlyArchivesMigration.RunAsync(stage, journal);
            using (var tasks = new TaskStore(stage, id => id, _ => []))
                tasks.ReadStoredDescription("");
            using var catalog = new SessionCatalog(stage);
            catalog.Initialize();
            TransferPlan plan;
            var options = new FileStreamOptions
            {
                Mode = FileMode.CreateNew,
                Access = FileAccess.Write,
            };
            if (!OperatingSystem.IsWindows())
                options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
            using (var reportFile = new FileStream(Path.Combine(stage, ".report"), options))
            using (var json = new Utf8JsonWriter(reportFile))
            using (var writer = new StandaloneStage(stage, catalog))
            {
                writer.Initialize();
                // Stream every omitted name and remap into the private sibling report.
                json.WriteStartObject();
                json.WriteStartArray("details");
                void Detail(PortableNotice notice)
                {
                    TransferReports.Detail(notice).WriteTo(json);
                    if (json.BytesPending >= 65536)
                        json.Flush();
                }
                plan = await PortablePackage.InspectAsync(source, importAs, token, writer, Detail);
                writer.Finish(plan);
                if (plan.Identity.Renamed)
                    foreach (var (name, target) in plan.Identity.Map)
                        Detail(new("remap", name, target));
                json.WriteEndArray();
                var summary = TransferReports.Summary(plan);
                foreach (var (key, value) in summary)
                {
                    json.WritePropertyName(key);
                    if (value is null)
                        json.WriteNullValue();
                    else
                        value.WriteTo(json);
                }
                json.WriteString("agent", plan.Identity.Destination);
                json.WriteNumber("convertedAt", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
                json.WriteEndObject();
                json.Flush();
                reportFile.Flush(true);
            }
            await new CommittedArchiveIdentity(stage).InitializeAsync(catalog);
            CommittedArchiveIdentity.ValidateStartupEvidence(stage);
            var agent = plan.Identity.Destination;
            foreach (var id in plan.Identity.Members)
            {
                token.ThrowIfCancellationRequested();
                var mapped = plan.Identity.MemberId(id);
                if (catalog.Get(mapped)?["agent"]?.ToString() != agent)
                    throw new InvalidDataException(
                        "Converted Session catalog verification failed."
                    );
                using var authority = File.OpenRead(
                    Path.Combine(stage, "state", "sessions", mapped + ".json")
                );
                _ = await TransferSelection.ReadAuthorityAsync(
                    authority,
                    mapped,
                    agent,
                    new(),
                    token
                );
            }
            catalog.Dispose();
            _ = InstanceKeys.OpenOrCreate(InstanceKeys.DefaultPath(stage));
            // Leave config and token absent so the installer can seed a loopback listener.
            using (File.Create(Path.Combine(stage, "state", InstallationLock.FileName))) { }
            new AtomicJsonFile(stage, "state/agents.json", privateFile: true).WritePayload(
                new JsonObject { [agent] = plan.Metadata.DeepClone() }
            );
            new AtomicJsonFile(stage, "state/installation.json", privateFile: true).WritePayload(
                new JsonObject { ["minimumReaderVersion"] = Math.Max(1, plan.RequiredReader) }
            );
            token.ThrowIfCancellationRequested();
            File.Move(Path.Combine(stage, ".report"), report, false);
            published = true;
            AgentExportFiles.Publish(stage, destination);
            return plan;
        }
        catch
        {
            if (published)
                File.Delete(report);
            throw;
        }
        finally
        {
            if (Directory.Exists(stage))
                Directory.Delete(stage, recursive: true);
        }
    }
}

// Everything below is private to the sibling staging tree. SQLite validates the finished
// graph before publication, so parent Tasks can appear later in the input order.
internal sealed class StandaloneStage(string root, SessionCatalog catalog)
    : ITransferStage,
        IDisposable
{
    private readonly SqliteConnection database = new(
        new SqliteConnectionStringBuilder
        {
            DataSource = Path.Combine(root, "state", "archive-store.sqlite"),
            Mode = SqliteOpenMode.ReadWrite,
            Pooling = false,
        }.ToString()
    );
    private readonly Dictionary<string, SqliteCommand> statements = new();
    private FileStream? clocks;
    private Utf8JsonWriter? timers;
    private string folder = null!;

    internal void Initialize()
    {
        database.Open();
        Run("ATTACH DATABASE $p0 AS work", State("tasks.sqlite"));
        Run(
            "PRAGMA foreign_keys=ON; CREATE TEMP TABLE titles(id TEXT PRIMARY KEY,display TEXT,archived INTEGER,pinned INTEGER,excerpt TEXT); BEGIN; PRAGMA defer_foreign_keys=ON"
        );
        clocks = NewFile(State("timers.json"));
        timers = new Utf8JsonWriter(clocks);
        timers.WriteStartObject();
        timers.WriteStartArray("timers");
    }

    private string State(string key) => Path.Combine(root, "state", key);

    private static FileStream NewFile(string name) =>
        new(name, FileMode.CreateNew, FileAccess.Write, FileShare.None);

    private SqliteCommand Command(string sql, params object?[] values)
    {
        if (!statements.TryGetValue(sql, out var cmd))
        {
            cmd = database.CreateCommand();
            cmd.CommandText = sql;
            for (var i = 0; i < values.Length; i++)
                cmd.Parameters.AddWithValue("$p" + i, DBNull.Value);
            statements.Add(sql, cmd);
        }
        for (var i = 0; i < values.Length; i++)
            cmd.Parameters[i].Value = values[i] ?? DBNull.Value;
        return cmd;
    }

    private void Run(string sql, params object?[] values) => Command(sql, values).ExecuteNonQuery();

    public void Begin(string agent)
    {
        folder = Path.Combine(root, "agents", agent);
        Directory.CreateDirectory(folder);
        Directory.CreateDirectory(State("sessions/" + agent));
    }

    public void Presentation(string id, PortableMember row) =>
        Run(
            "INSERT INTO titles VALUES($p0,$p1,$p2,$p3,$p4)",
            id,
            row.DisplayName,
            row.Archived,
            row.Pinned,
            row.LastReplyExcerpt
        );

    public void Reservation(string id, string target) =>
        Run(
            "INSERT INTO archive_session_id_reservations(session_id,canonical_session_id,created_at,updated_at) VALUES($p0,$p1,$p2,$p2)",
            id,
            target,
            DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
        );

    public void Branch(ArchiveBranch row) =>
        Run(
            "INSERT INTO archive_branches(session_id,parent_session_id,fork_message_seq,fork_block_id,created_at,updated_at) VALUES($p0,$p1,$p2,$p3,$p4,$p5)",
            row.SessionId,
            row.ParentSessionId,
            row.MessageCap,
            row.BlockCap,
            row.CreatedAt,
            row.UpdatedAt
        );

    public void Message(ArchiveMessageRecord row) =>
        Run(
            "INSERT INTO archive_messages(session_id,agent,seq,timestamp,role,message_json) VALUES($p0,$p1,$p2,$p3,$p4,$p5)",
            row.SessionId,
            row.Agent,
            row.Seq,
            row.Timestamp,
            row.Role,
            row.MessageJson
        );

    public void Block(ArchiveBlockRecord row) =>
        Run(
            "INSERT INTO archive_blocks(session_id,agent,id,level,source_kind,source_start,source_end,source_block_ids_json,raw_start_seq,raw_end_seq,raw_start_timestamp,raw_end_timestamp,summary,memory_facts_json,created_at,friction_score) VALUES($p0,$p1,$p2,$p3,$p4,$p5,$p6,$p7,$p8,$p9,$p10,$p11,$p12,$p13,$p14,$p15)",
            row.SessionId,
            row.Agent,
            row.Id,
            row.Level,
            row.SourceKind,
            row.SourceStart,
            row.SourceEnd,
            row.SourceBlockIds?.ToJsonString(),
            row.RawStartSeq,
            row.RawEndSeq,
            row.RawStartTimestamp,
            row.RawEndTimestamp,
            row.Summary,
            row.MemoryFacts?.ToJsonString(),
            row.CreatedAt,
            row.FrictionScore
        );

    public void Session(JsonObject authority)
    {
        var id = (string)authority["id"]!;
        using (var output = NewFile(State("sessions/" + id + ".json")))
            JsonSerializer.Serialize(output, authority, MainJsonContext.Text.JsonObject);
        var projection = SessionCatalog.Project(authority);
        using var titles = Command(
                "SELECT display,archived,pinned,excerpt FROM titles WHERE id=$p0",
                id
            )
            .ExecuteReader();
        if (!titles.Read())
            throw new InvalidDataException("Missing Session presentation.");
        if (!titles.IsDBNull(0))
            projection["displayName"] = titles.GetString(0);
        projection["archived"] = titles.GetBoolean(1);
        projection["pinned"] = titles.GetBoolean(2);
        if (!titles.IsDBNull(3))
            projection["lastReplyExcerpt"] = titles.GetString(3);
        catalog.Upsert([projection]);
    }

    public void Work(PortableTask row) =>
        Run(
            "INSERT INTO work.tasks(id,title,description,status,parentTaskId,createdByKind,createdBySessionId,ownerSessionId,attachedSessionId,result,createdAt,updatedAt,completedAt,cancelledAt) VALUES($p0,$p1,$p2,$p3,$p4,$p5,$p6,$p7,$p8,$p9,$p10,$p11,$p12,$p13)",
            row.Id,
            row.Title,
            row.Description,
            row.Status,
            row.ParentTaskId,
            row.CreatedByKind,
            row.CreatedBySessionId,
            row.OwnerSessionId,
            row.AttachedSessionId,
            row.Result,
            row.CreatedAt,
            row.UpdatedAt,
            row.CompletedAt,
            row.CancelledAt
        );

    public void Note(PortableNote row) =>
        Run(
            "INSERT INTO work.task_notes(taskId,authorKind,sessionId,text,createdAt) VALUES($p0,$p1,$p2,$p3,$p4)",
            row.TaskId,
            row.AuthorKind,
            row.SessionId,
            row.Text,
            row.CreatedAt
        );

    public void Timer(JsonObject timer) => timer.WriteTo(timers!);

    public void Folder(string path) => Directory.CreateDirectory(Path.Combine(folder, path));

    public Stream FileBody(string path) => NewFile(Path.Combine(folder, path));

    public void Original(string id, byte[] content)
    {
        var parent = State("image-blobs/" + id[..2]);
        Directory.CreateDirectory(parent);
        using var output = NewFile(Path.Combine(parent, id));
        output.Write(content);
    }

    internal void Finish(TransferPlan plan)
    {
        timers!.WriteEndArray();
        timers.WriteEndObject();
        timers.Flush();
        Run("COMMIT");
        foreach (
            var (table, kind) in new[]
            {
                ("archive_messages", PortableTag.Message),
                ("archive_blocks", PortableTag.Block),
                ("archive_branches", PortableTag.Branch),
                ("work.tasks", PortableTag.Task),
                ("work.task_notes", PortableTag.Note),
            }
        )
        {
            var count = plan.Inventory.Counts.FirstOrDefault(row => row.Tag == kind)?.Count ?? 0;
            if (Convert.ToInt64(Command("SELECT COUNT(*) FROM " + table).ExecuteScalar()) != count)
                throw new InvalidDataException("Converted store verification failed.");
        }
    }

    public void Dispose()
    {
        foreach (var command in statements.Values)
            command.Dispose();
        database.Dispose();
        timers?.Dispose();
        clocks?.Dispose();
    }
}
