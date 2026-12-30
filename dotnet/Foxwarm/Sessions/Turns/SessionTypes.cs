using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Sessions;

public enum QueueItemType
{
    User,
    Intersession,
    Background,
    Trigger,
    OnBoot,
    CompactCommit,
    Tools,
    Retry,
    Wait,
    Managed,
    Channel,
}

/// <summary>
/// How queued input reaches the Session. <see cref="NoWake"/> input never starts a turn or ends
/// a wait; <see cref="WhenIdle"/> input is held while the Session runs or waits and released when
/// a turn is about to end idle.
/// </summary>
public enum QueueDelivery
{
    Now,
    NoWake,
    WhenIdle,
}

public sealed record QueueSource(
    string Platform,
    string ChannelUserId,
    string? ChannelId = null,
    string? ChannelType = null,
    string? ConversationId = null,
    string? Username = null,
    string? SenderId = null,
    JsonObject? OpenFields = null
);

public sealed record QueueItem(
    QueueItemType Type,
    IReadOnlyList<JsonObject>? Parts = null,
    JsonObject? Message = null,
    QueueSource? Source = null,
    string? ClientMessageId = null,
    string? SourceSessionId = null,
    string? SourceSessionRelation = null,
    JsonObject? OpenFields = null,
    bool Trigger = true
)
{
    internal bool QueuedInput { get; set; }

    public QueueDelivery Delivery { get; init; }

    // Held when-idle input: skipped by every drain until it is released at an idle turn end.
    internal string? ScriptRunId => SessionWait.Text(OpenFields?["scriptRunId"]);
    internal JsonObject? ScriptEvent => OpenFields?["scriptEvent"] as JsonObject;
    internal ScriptCandidate? Candidate { get; init; }
    internal bool Held => ScriptRunId is null && Delivery == QueueDelivery.WhenIdle && !Trigger;

    // Runtime-only: when this item was made, for the queue preview. Zero for items read from disk.
    internal long QueuedAt { get; init; } = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    // Runtime-only: what the finished command or script was for, as its call stated it. Queue preview only.
    internal string? Purpose { get; init; }

    // Runtime-only: the model request in flight when no-wake input arrived at a busy Session.
    internal object? AdmittedDuringRequest { get; init; }

    internal ForegroundInput? ForegroundInput { get; init; }

    // An in-flight submission already owns this item; changing delivery cannot recall it.
    internal bool SentToModel { get; set; }

    // Runtime-only: set when a user replaced or removed this queued item; a pending drain skips it.
    internal bool Withdrawn { get; set; }

    // Runtime-only: this item replaced a user's queued item in place.
    internal bool UserReplacement { get; init; }

    // An owner wake is opaque on disk; this exact identity survives only runtime clones.
    internal object? CompactOwner { get; init; }

    public static QueueItem UserText(
        string text,
        QueueSource? source = null,
        string? clientMessageId = null
    ) =>
        new(
            QueueItemType.User,
            new[] { new JsonObject { ["text"] = text } },
            null,
            source,
            clientMessageId
        );

    public static QueueItem Prebuilt(JsonObject message, QueueSource? source = null) =>
        new(QueueItemType.User, null, (JsonObject)message.DeepClone(), source);

    public QueueItem CloneItem() =>
        this with
        {
            Parts = Parts?.Select(p => (JsonObject)p.DeepClone()).ToArray(),
            Message = Message is null ? null : (JsonObject)Message.DeepClone(),
            Source = Source is null
                ? null
                : Source with
                {
                    OpenFields = Source.OpenFields is null
                        ? null
                        : (JsonObject)Source.OpenFields.DeepClone(),
                },
            OpenFields = OpenFields is null ? null : (JsonObject)OpenFields.DeepClone(),
        };
}

public sealed class SessionState
{
    public string Id { get; internal set; }
    public SessionHistoryBuffer History { get; } = new();
    public List<QueueItem> Queue { get; } = new();
    public bool Busy { get; internal set; }
    public long? BusyStartedAt { get; internal set; }
    public bool Stopping { get; internal set; }

    // Runtime-only identity of the current model request, renewed at busy claim and before each
    // request and cleared at release; it tells whether queued input reached the next request.
    internal object? RequestToken { get; set; }
    // Immediate human admissions invalidate dispatch by an older fast-thread plan, even
    // after the ordinary loop has consumed the input. Only an explicit update resumes it.
    internal long HumanInputVersion { get; set; }
    public JsonObject Meta { get; } = new();
    public long NextMessageSeq { get; internal set; } = 1;
    public long HistoryVersion { get; internal set; }
    // An attached, append-only view can survive context maintenance. Only explicit
    // deletions and clears invalidate its already presented messages on this owner.
    internal long ConversationVersion { get; set; }
    public JsonObject AuthorityEnvelope { get; } = new();
    // Runtime capability used when recording placement in model-facing history, not tenant data.
    internal bool MasterNode { get; init; } = true;
    internal RuntimeTimeZone Clock { get; init; } = new();

    public SessionState(string id) => Id = id;

    // Main's known-secret masking for content entering this Session (queue admission and
    // canonical history). Not persisted; null when the host has no secret store.
    internal Func<string, JsonObject, string, JsonObject>? HistoryRedaction { get; set; }

    internal JsonObject RedactForHistory(JsonObject message, string source) =>
        HistoryRedaction is { } redact ? redact(Id, message, source) : message;

    // Invoked only after the staged Archive→JSON rewrite has committed, while
    // SessionEntry owns the short publication gate. Queue/Stop/model metadata
    // are deliberately not replaced by the older compaction snapshot.
    public void PublishCommittedHistoryRewrite(
        SessionHistory history,
        long expectedHistoryVersion,
        long expectedNextSeq,
        long nextSeq,
        long? nextBlockId = null
    )
    {
        if (HistoryVersion != expectedHistoryVersion || NextMessageSeq != expectedNextSeq)
            throw new InvalidOperationException(
                "History rewrite publication base changed after authority commit."
            );
        History.Reset(history);
        NextMessageSeq = nextSeq;
        HistoryVersion++;
        Meta["messageCount"] = History.Count;
        if (nextBlockId is not null)
            AuthorityEnvelope["nextBlockId"] = nextBlockId.Value;
    }

    public SessionSnapshot Snapshot() =>
        new(
            Id,
            History.Snapshot(),
            Queue.Select(item => item.CloneItem()).ToArray(),
            Busy,
            BusyStartedAt,
            Stopping,
            (JsonObject)Meta.DeepClone(),
            NextMessageSeq,
            HistoryVersion,
            (JsonObject)AuthorityEnvelope.DeepClone()
        );
}

public sealed record SessionSnapshot(
    string Id,
    SessionHistory History,
    IReadOnlyList<QueueItem> Queue,
    bool Busy,
    long? BusyStartedAt,
    bool Stopping,
    JsonObject Meta,
    long NextMessageSeq,
    long HistoryVersion,
    JsonObject AuthorityEnvelope
)
{
    public SessionSnapshot(
        string id,
        IReadOnlyList<JsonObject> history,
        IReadOnlyList<QueueItem> queue,
        bool busy,
        long? busyStartedAt,
        bool stopping,
        JsonObject meta,
        long nextMessageSeq,
        long historyVersion,
        JsonObject authorityEnvelope
    )
        : this(
            id,
            SessionHistory.FromJson(history),
            queue,
            busy,
            busyStartedAt,
            stopping,
            meta,
            nextMessageSeq,
            historyVersion,
            authorityEnvelope
        ) { }
}

public enum SaveKind
{
    Strict,
    BestEffort,
}

public interface ISessionAuthorityStore
{
    Task CommitAsync(
        SessionSnapshot snapshot,
        SaveKind kind,
        CancellationToken cancellationToken = default
    );
    Task<SessionSnapshot?> LoadAsync(
        string sessionId,
        CancellationToken cancellationToken = default
    );
}

public interface ICanonicalAppendAuthorityStore
{
    Task CommitCanonicalAppendAsync(
        SessionSnapshot stagedSnapshot,
        IReadOnlyList<JsonObject> appendedMessages,
        CancellationToken cancellationToken = default
    );
}

public interface ICompactionAuthorityStore
{
    Task CommitCompactionAsync(
        SessionSnapshot stagedSnapshot,
        IReadOnlyList<ArchiveBlockRecord> blocks,
        IReadOnlyList<JsonObject> messages,
        CancellationToken cancellationToken = default
    );
}

public sealed record CompactionPreparation(
    SessionSnapshot StagedSnapshot,
    IReadOnlyList<ArchiveBlockRecord> Blocks,
    IReadOnlyList<JsonObject> ArchivedMessages,
    Action<SessionState> Publish
);

internal sealed record CanonicalAppendPreparation(
    SessionSnapshot StagedSnapshot,
    IReadOnlyList<JsonObject> AppendedMessages,
    Action<SessionState> Publish
)
{
    /// <summary>The append records message copies to deliver once it is committed.</summary>
    internal bool Notifies { get; init; }
}

/// <summary>Test-only authority snapshot store. It proves ordering and round-trip cloning only.</summary>
