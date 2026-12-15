using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

namespace Foxwarm.Transfer;

internal sealed class TransferError(
    int status,
    string code,
    string message,
    string[]? sessionIds = null
) : Exception(message)
{
    internal int Status => status;
    internal string Code => code;

    internal JsonObject Body() =>
        new()
        {
            ["code"] = code,
            ["error"] = Message,
            ["sessionIds"] =
                sessionIds == null
                    ? null
                    : new JsonArray(sessionIds.Take(100).Select(id => (JsonNode?)id).ToArray()),
        };

    internal static TransferError Missing() => new(404, "not_found", "Transfer not found.");

    internal static TransferError State() =>
        new(409, "invalid_state", "This action is not available in the current transfer state.");

    internal static TransferError Capacity() =>
        new(429, "capacity", "Transfer capacity is occupied. Try again later.");

    internal static TransferError Invalid() =>
        new(400, "invalid_request", "Invalid transfer request.");
}

internal sealed record TransferProgress(
    string Phase,
    long Bytes = 0,
    int Records = 0,
    long? TotalBytes = null
);

// Durable receipt. Package bytes, detail pages and credentials never enter this object.
internal sealed record TransferJob(
    Guid Id,
    Guid RequestId,
    string Initiator,
    string Agent,
    string Mode,
    int Attempt,
    long CreatedAt,
    long UpdatedAt,
    long? ExpiresAt,
    string State,
    TransferProgress Progress,
    bool CleanupPending = false,
    long? Bytes = null,
    string? Sha256 = null,
    JsonObject? Report = null,
    JsonObject? Error = null
)
{
    internal static long Now => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    internal static readonly TimeSpan Deadline = TimeSpan.FromMinutes(10);
    internal static readonly TimeSpan Availability = TimeSpan.FromHours(24);
    internal static readonly TimeSpan Retention = TimeSpan.FromDays(7);
    internal bool Running => State is "queued" or "exporting";
    internal bool Occupied => Running || State == "ready" || CleanupPending;
    internal bool Retryable => !CleanupPending && State is "failed" or "expired";
    internal string Prefix => $"{Id:D}/{Attempt}/";

    internal string Serialize() =>
        JsonSerializer.Serialize(this, TransferJobsJson.Default.TransferJob);

    internal static TransferJob Parse(string text) =>
        JsonSerializer.Deserialize(text, TransferJobsJson.Default.TransferJob)!;

    internal JsonObject Public(bool list = false)
    {
        var node = JsonNode.Parse(Serialize())!.AsObject();
        node.Remove("requestId");
        node.Remove("initiator");
        node["operation"] = "export";
        node["retryable"] = Retryable;
        node["cancellable"] = Running;
        if (list)
            node.Remove("report");
        return node;
    }

    internal TransferJob End(string state, TransferError? error = null) =>
        this with
        {
            State = state,
            Progress = Progress with { Phase = state },
            Error = error?.Body(),
            UpdatedAt = Now,
            Report = null,
            CleanupPending = Occupied,
        };

    internal void RequireReady()
    {
        if (State == "expired" || State == "ready" && ExpiresAt <= Now)
            throw new TransferError(410, "expired", "The package has expired.");
        if (State != "ready")
            throw TransferError.State();
    }
}

[JsonSourceGenerationOptions(
    GenerationMode = JsonSourceGenerationMode.Metadata,
    PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase
)]
[JsonSerializable(typeof(TransferJob))]
internal sealed partial class TransferJobsJson : JsonSerializerContext;

internal abstract class TransferStore
{
    internal abstract TransferJob? Occupied();
    internal abstract TransferJob? Get(Guid id);
    internal abstract TransferJob? Request(Guid id);
    internal abstract TransferJob[] List(int offset, int count);
    internal abstract void Save(TransferJob job);
    internal abstract Task WritePartAsync(
        TransferJob job,
        int index,
        ReadOnlyMemory<byte> bytes,
        byte[] digest,
        CancellationToken token
    );
    internal abstract Task<int> ReadPartAsync(
        TransferJob job,
        int index,
        Memory<byte> buffer,
        CancellationToken token
    );
    internal abstract void Details(TransferJob job, int page, JsonArray items);
    internal abstract JsonArray DetailPage(TransferJob job, int page);
    internal abstract void Maintain();
    internal virtual bool Enabled => true;
    internal virtual CancellationToken Lost => CancellationToken.None;
}
