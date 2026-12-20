using System.Collections.Concurrent;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.ToolScript;

/// <summary>
/// Durable ToolScript run records, one per run ID, with a per-run lane that serializes their
/// read-modify-write. Records are whole JSON documents read and written under the run's data
/// budget. The file implementation is <see cref="ToolScriptRunStore"/>.
/// </summary>
internal interface IToolScriptRunStore
{
    /// <summary>Waits for the run's lane; disposing the result releases it.</summary>
    Task<IDisposable> AcquireAsync(string id, CancellationToken token);

    bool Exists(string id);

    /// <summary>The run's record, or null when none exists.</summary>
    Task<JsonObject?> ReadAsync(string id, CancellationToken token);

    /// <summary>
    /// The owner's newest records by update time, at most <paramref name="limit"/>, optionally
    /// with one status. Unreadable records are skipped; a record over the data budget fails.
    /// </summary>
    Task<IReadOnlyList<JsonObject>> ListAsync(
        string owner,
        int limit,
        string? status,
        long asOf,
        CancellationToken token,
        SkillRunRequester? requester = null
    );

    /// <summary>Replaces the record named by its <c>runId</c> atomically.</summary>
    Task WriteAsync(
        JsonObject record,
        CancellationToken token,
        ToolScriptDataBudget? activity = null
    );
}

/// <summary>File-mode run records: <c>state/toolscript-runs/&lt;runId&gt;.json</c>.</summary>
internal sealed class ToolScriptRunStore(string root) : IToolScriptRunStore
{
    private readonly string directory = Path.Combine(
        Path.GetFullPath(root),
        "state",
        "toolscript-runs"
    );
    private readonly ToolScriptRunLanes lanes = new();
    internal Func<string, AtomicJsonWriteStage, Task>? StageForTests { get; set; }

    public Task<IDisposable> AcquireAsync(string id, CancellationToken token) =>
        lanes.AcquireAsync(id, token);

    internal const string GrantRunPrefix = "tsr_grant_";

    // Older readers cannot safely distinguish a granted snapshot from a runner-owned run.
    internal static string RecordKey(string id) =>
        id.StartsWith(GrantRunPrefix, StringComparison.Ordinal) ? "grants/" + id : id;

    internal static string RecordName(string id) => RecordKey(id) + ".json";

    internal string PathFor(string id)
    {
        ToolScriptRunLanes.ValidateId(id);
        return Path.Combine(directory, RecordName(id));
    }

    public bool Exists(string id) => File.Exists(PathFor(id));

    public async Task<JsonObject?> ReadAsync(string id, CancellationToken token)
    {
        var path = PathFor(id);
        try
        {
            return await new ToolScriptDataBudget().ReadRecordAsync(path, token);
        }
        catch (FileNotFoundException)
        {
            return null;
        }
        catch (DirectoryNotFoundException)
        {
            return null;
        }
    }

    public async Task<IReadOnlyList<JsonObject>> ListAsync(
        string owner,
        int limit,
        string? status,
        long asOf,
        CancellationToken token,
        SkillRunRequester? requester = null
    )
    {
        if (!Directory.Exists(directory))
            return [];
        var records = new List<JsonObject>();
        var files = Directory.EnumerateFiles(directory, "*.json");
        var grants = Path.Combine(directory, "grants");
        if (requester is not null && Directory.Exists(grants))
            files = files.Concat(Directory.EnumerateFiles(grants, "*.json"));
        foreach (var file in files)
        {
            token.ThrowIfCancellationRequested();
            try
            {
                var budget = new ToolScriptDataBudget();
                foreach (var retained in records)
                    budget.JsonValue(retained);
                var record = await budget.ReadRecordAsync(file, token);
                if (
                    (
                        record["ownerSessionId"]?.GetValue<string>() != owner
                        && (requester is null || !GrantedToolScript.MayAccess(record, requester))
                    )
                    || status is not null && GrantedToolScript.EffectiveStatus(record, asOf) != status
                )
                    continue;
                records.Add(record);
                records.Sort(
                    (left, right) =>
                        MainToolScript
                            .Number(right["updatedAt"], 0)
                            .CompareTo(MainToolScript.Number(left["updatedAt"], 0))
                );
                if (records.Count > limit)
                    records.RemoveAt(records.Count - 1);
            }
            catch (ToolScriptDataLimitException)
            {
                throw;
            }
            catch (Exception error)
                when (error is JsonException or InvalidDataException or FileNotFoundException) { }
        }
        return records;
    }

    public async Task WriteAsync(
        JsonObject record,
        CancellationToken token,
        ToolScriptDataBudget? activity = null
    )
    {
        var id =
            record["runId"]?.GetValue<string>()
            ?? throw new InvalidDataException("ToolScript record requires runId.");
        PathFor(id);
        var budget = activity ?? new ToolScriptDataBudget();
        budget.JsonValue(record);
        budget.Charge(ToolScriptRecordJson.ScratchReservation);
        // Existing durability primitive; streaming avoids whole-record escaped UTF-16/UTF-8 copies.
        var writer = new AtomicJsonFile(
            root,
            "state/toolscript-runs/" + RecordName(id),
            stage =>
            {
                if (StageForTests is { } hook)
                    hook(id, stage).GetAwaiter().GetResult();
            }
        );
        await Task.Run(
            () =>
                writer.WriteStreamPayload(
                    stream =>
                    {
                        ToolScriptRecordJson.Write(stream, record, budget);
                    },
                    token
                ),
            CancellationToken.None
        );
    }

    internal static void RequireOwned(JsonObject record, string owner)
    {
        if (record["ownerSessionId"]?.GetValue<string>() != owner)
            throw new InvalidDataException("ToolScript run is not owned by this session.");
    }

    internal static void RequireGrantRequester(JsonObject record, SkillRunRequester requester)
    {
        if (!GrantedToolScript.MayAccess(record, requester))
            throw new InvalidDataException("The granted run is unavailable to this caller.");
    }

    internal static void RequireUnmanaged(JsonObject record)
    {
        if (
            record["relatedManagedSessions"] is JsonArray { Count: > 0 }
            || record["waiting"]?["reason"]?.GetValue<string>() == "managed_event"
        )
            throw new NotSupportedException(
                "This Main server cannot continue or cancel a managed ToolScript run. The run, snapshot and lease references were retained."
            );
    }
}

/// <summary>The process-local lane shared by the run stores.</summary>
internal sealed class ToolScriptRunLanes
{
    private readonly ConcurrentDictionary<string, SemaphoreSlim> lanes = new(StringComparer.Ordinal);

    internal async Task<IDisposable> AcquireAsync(string id, CancellationToken token)
    {
        ValidateId(id);
        var lane = lanes.GetOrAdd(id, _ => new(1, 1));
        await lane.WaitAsync(token);
        return new Lane(lane);
    }

    private sealed class Lane(SemaphoreSlim lane) : IDisposable
    {
        public void Dispose() => lane.Release();
    }

    internal static void ValidateId(string id)
    {
        if (string.IsNullOrWhiteSpace(id) || id.Contains('/') || id.Contains('\\') || id.Contains('\0'))
            throw new InvalidDataException("Invalid ToolScript runId.");
    }
}
