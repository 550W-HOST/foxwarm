using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using System.Text.Json.Serialization.Metadata;
using Foxwarm.Sessions;

namespace Foxwarm.Transfer;

// These numbers and DTO field names are the external 1.0 format. Keep storage columns,
// private report state, dispatch types and file locations outside the wire types.
internal enum PortableTag : byte
{
    Header = 1,
    Agent = 2,
    Member = 3,
    Reservation = 4,
    Branch = 5,
    Message = 6,
    Block = 7,
    Authority = 8,
    History = 9,
    Task = 10,
    Note = 11,
    Timer = 12,
    Directory = 13,
    File = 14,
    Media = 15,
    Notice = 16,
    Trailer = 255,
}

internal interface IPortableRecord;

// Payload ownership stays with the producer until the writer advances its enumerator.
internal sealed record PortableEntry(
    IPortableRecord Record,
    Stream? Payload = null,
    byte[]? ExpectedDigest = null
);

internal sealed record PortableHeader(
    string Writer,
    string Agent,
    int SourceReader,
    int RequiredReader,
    int AuthorityVersion,
    string[] RequiredFeatures
) : IPortableRecord;

internal sealed record PortableAgent(
    string Name,
    string? DisplayName,
    string? Description,
    bool Inheritable,
    JsonArray? Rules
) : IPortableRecord;

internal sealed record PortableMember(
    string Id,
    string Agent,
    string[] Aliases,
    string? ParentSessionId,
    string? DisplayName,
    bool Archived,
    bool Pinned,
    string? LastReplyExcerpt
) : IPortableRecord;

internal sealed record PortableReservation(string Id, string CanonicalSessionId) : IPortableRecord;

internal sealed record PortableBranch(
    string SessionId,
    string? ParentSessionId,
    long MessageCap,
    long BlockCap,
    long CreatedAt,
    long UpdatedAt
) : IPortableRecord;

internal sealed record PortableMessage(
    string SessionId,
    string Agent,
    long Seq,
    double Timestamp,
    string Role,
    JsonObject Message
) : IPortableRecord;

internal sealed record PortableBlock(
    string SessionId,
    string Agent,
    long Id,
    int Level,
    string SourceKind,
    long SourceStart,
    long SourceEnd,
    JsonArray? SourceBlockIds,
    long RawStartSeq,
    long RawEndSeq,
    double? RawStartTimestamp,
    double? RawEndTimestamp,
    string Summary,
    JsonArray? MemoryFacts,
    long CreatedAt,
    int? FrictionScore
) : IPortableRecord;

// The portable envelope cannot express active work. Parent and aliases come exclusively
// from the catalog. No source snapshot or source execution environment is admitted.
internal sealed record PortableAuthority(
    string Id,
    string Agent,
    int SessionStateVersion,
    int MessageCount,
    double LastMessageTime,
    long NextMessageSeq,
    long NextBlockId,
    string? Model,
    string? Effort,
    string? ChildModelDefault,
    string? ChildEffortDefault
) : IPortableRecord;

internal sealed record PortableHistory(string SessionId, int Index, JsonObject Message)
    : IPortableRecord;

internal sealed record PortableTask(
    string Id,
    string Title,
    string? Description,
    string Status,
    string? ParentTaskId,
    string CreatedByKind,
    string? CreatedBySessionId,
    string? OwnerSessionId,
    string? AttachedSessionId,
    string? Result,
    long CreatedAt,
    long UpdatedAt,
    long? CompletedAt,
    long? CancelledAt
) : IPortableRecord;

internal sealed record PortableNote(
    string TaskId,
    int Index,
    string AuthorKind,
    string? SessionId,
    string Text,
    long CreatedAt
) : IPortableRecord;

internal sealed record PortableTimer(
    string Id,
    string SessionId,
    string Message,
    long CreatedAt,
    double? At,
    string? Cron,
    bool NewSession,
    string? AgentName,
    string? SessionPrefix,
    string? Model,
    string? Effort
) : IPortableRecord;

internal sealed record PortableDirectory(string Path) : IPortableRecord;

internal sealed record PortableFile(string Path, int Length) : IPortableRecord;

internal sealed record PortableMedia(string BlobId, string MimeType, int Length) : IPortableRecord;

internal sealed record PortableNotice(
    string Kind,
    string Name,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        string? TargetSessionId = null
) : IPortableRecord;

internal sealed record PortableCount(PortableTag Tag, int Count, long JsonBytes, long PayloadBytes);

internal sealed record PortableTrailer(long PrefixBytes, PortableCount[] Inventory, string Sha256)
    : IPortableRecord;

[JsonSourceGenerationOptions(
    GenerationMode = JsonSourceGenerationMode.Metadata,
    PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase,
    RespectNullableAnnotations = true,
    RespectRequiredConstructorParameters = true,
    UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
    MaxDepth = PortableBounds.Depth
)]
[JsonSerializable(typeof(PortableHeader))]
[JsonSerializable(typeof(PortableTag), TypeInfoPropertyName = "RecordTag")]
[JsonSerializable(typeof(PortableAgent))]
[JsonSerializable(typeof(PortableMember))]
[JsonSerializable(typeof(PortableReservation))]
[JsonSerializable(typeof(PortableBranch))]
[JsonSerializable(typeof(PortableMessage))]
[JsonSerializable(typeof(PortableBlock))]
[JsonSerializable(typeof(PortableAuthority))]
[JsonSerializable(typeof(PortableHistory))]
[JsonSerializable(typeof(PortableTask))]
[JsonSerializable(typeof(PortableNote))]
[JsonSerializable(typeof(PortableTimer))]
[JsonSerializable(typeof(PortableDirectory))]
[JsonSerializable(typeof(PortableFile))]
[JsonSerializable(typeof(PortableMedia))]
[JsonSerializable(typeof(PortableNotice))]
[JsonSerializable(typeof(PortableTrailer))]
internal sealed partial class PortableJson : JsonSerializerContext
{
    internal static JsonTypeInfo TypeFor(PortableTag tag) =>
        tag switch
        {
            PortableTag.Header => Default.PortableHeader,
            PortableTag.Agent => Default.PortableAgent,
            PortableTag.Member => Default.PortableMember,
            PortableTag.Reservation => Default.PortableReservation,
            PortableTag.Branch => Default.PortableBranch,
            PortableTag.Message => Default.PortableMessage,
            PortableTag.Block => Default.PortableBlock,
            PortableTag.Authority => Default.PortableAuthority,
            PortableTag.History => Default.PortableHistory,
            PortableTag.Task => Default.PortableTask,
            PortableTag.Note => Default.PortableNote,
            PortableTag.Timer => Default.PortableTimer,
            PortableTag.Directory => Default.PortableDirectory,
            PortableTag.File => Default.PortableFile,
            PortableTag.Media => Default.PortableMedia,
            PortableTag.Notice => Default.PortableNotice,
            PortableTag.Trailer => Default.PortableTrailer,
            _ => throw new InvalidDataException(
                "Unknown Agent package record kind. Upgrade or re-export."
            ),
        };

    private static readonly Dictionary<Type, PortableTag> Tags;

    static PortableJson() =>
        Tags = Enum.GetValues<PortableTag>().ToDictionary(tag => TypeFor(tag).Type);

    internal static PortableTag Tag(IPortableRecord record) => Tags[record.GetType()];
}

internal sealed class TransferReport(Action<PortableNotice>? observe = null)
{
    // Installation-owned omissions are fixed by v1. Individual dependencies and omissions
    // are notices; counts cover every notice even when the inline preview is full.
    internal static IReadOnlyList<string> ExcludedStores { get; } =
    [
        "secrets",
        "credentials",
        "configuration",
        "access",
        "bindings",
        "devices",
        "workspaces",
        "artifacts",
        "execution",
        "reviews",
        "accounting",
        "journal",
        "diagnostics",
        "indexes",
    ];

    private const int PreviewLimit = 100;
    private readonly List<PortableNotice> preview = [];
    // A dependency is listed once however many Sessions name it.
    private static readonly HashSet<string> DependencyKinds = new(StringComparer.Ordinal) { "node", "model", "modelFallback", "channel" };
    private readonly HashSet<(string Kind, string Name)> dependencies = [];
    private readonly Dictionary<string, int> totals = new(StringComparer.Ordinal);
    private readonly Dictionary<string, string> dropped = new(StringComparer.Ordinal);

    internal IReadOnlyList<PortableNotice> Preview => preview;
    internal IReadOnlyDictionary<string, int> Totals => totals;
    internal IReadOnlyDictionary<string, string> DroppedIdentities => dropped;

    // The catalog, committed ledger and authority can all name the same old identity.
    // Keep a single full mapping for paged details, independently of the preview bound.
    internal void DropIdentity(string name, string target)
    {
        if (!SessionIdentity.IsValid(name) || !SessionIdentity.IsValid(target))
            throw new InvalidDataException("Invalid omitted Session identity.");
        if (!dropped.TryAdd(name, target))
            return;
        if (dropped.Count > PortableBounds.Records)
            throw new InvalidDataException("Too many omitted Session identities.");
        const string kind = "droppedIdentity";
        totals[kind] = dropped.Count;
        observe?.Invoke(new(kind, name, target));
        if (preview.Count < PreviewLimit)
            preview.Add(new(kind, PreviewName(name), PreviewName(target)));
    }

    internal void Add(string kind, string name)
    {
        if (DependencyKinds.Contains(kind) && !dependencies.Add((kind, name)))
            return;
        totals[kind] = totals.GetValueOrDefault(kind) + 1;
        observe?.Invoke(new(kind, name));
        if (preview.Count < PreviewLimit)
            preview.Add(new(kind, PreviewName(name)));
    }

    private static string PreviewName(string name) => name.Length > 256 ? name[..256] : name;
}
