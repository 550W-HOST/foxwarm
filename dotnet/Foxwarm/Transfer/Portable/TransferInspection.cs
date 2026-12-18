using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Transfer;

// Receives destination projections only into private staging. The caller may publish them
// only after the complete validation pass, including graph closure and trailer, succeeds.
internal interface ITransferStage
{
    void Begin(string agent);
    void Presentation(string id, PortableMember row);
    void Reservation(string id, string target);
    void Branch(ArchiveBranch row);
    void Message(ArchiveMessageRecord row);
    void Block(ArchiveBlockRecord row);
    void Session(JsonObject root);
    void Work(PortableTask row);
    void Note(PortableNote row);
    void Timer(JsonObject timer);
    void Folder(string path);
    Stream FileBody(string path);
    void Original(string id, byte[] content);
}

internal sealed class TransferInspection(
    TransferTarget? target,
    ITransferStage? stage = null,
    Action<PortableNotice>? observe = null
)
{
    private readonly TransferReport report = new(observe);
    private readonly Dictionary<string, string?> tasks = new(StringComparer.Ordinal);
    private readonly Dictionary<string, int> notes = new(StringComparer.Ordinal);
    private string? lastTimer;
    private readonly Dictionary<string, string?> files = new(StringComparer.OrdinalIgnoreCase);
    private PortableTag phase;
    private PortableAuthority? current;
    private JsonArray active = [];
    private TransferIdentity identity = null!;
    private TransferArchive? archive;
    private JsonObject metadata = null!;
    private int reader;
    private TransferHistory? history;
    internal TransferHistory History => history ??= new(report);

    private void Header(PortableHeader header)
    {
        if (
            string.IsNullOrWhiteSpace(header.Writer)
            || header.AuthorityVersion != 1
            || header.SourceReader < 0
            || header.RequiredReader < 0
            || header.RequiredReader > AgentCatalog.ReaderVersion
            || header.RequiredFeatures.Length != 0
        )
            throw new InvalidDataException(
                "Unsupported Agent package requirements. Upgrade or re-export."
            );
        reader = Math.Max(header.RequiredReader, target?.ReaderFloor ?? 0);
        identity = new(header.Agent, target, report);
        stage?.Begin(identity.Destination);
    }

    private void Agent(PortableAgent agent)
    {
        if (agent.Name != identity.Source)
            throw new InvalidDataException("Agent package header and membership disagree.");
        var name = identity.Destination;
        if (target?.BlockedName is { } block && identity.Renamed && agent.Rules is { Count: > 0 })
        {
            block("policy");
            name = identity.Source;
        }
        metadata = TransferSelection.Metadata(agent, name);
        var level = AgentCatalog.RequiredReaderLevel(
            new() { [identity.Destination] = metadata.DeepClone() }
        );
        reader = Math.Max(reader, level);
    }

    internal async ValueTask AcceptAsync(PortableTag tag, IPortableRecord record)
    {
        var group = tag switch
        {
            PortableTag.History => PortableTag.Authority,
            PortableTag.File => PortableTag.Directory,
            _ => tag,
        };
        if (
            group < phase
            || phase == 0 && tag != PortableTag.Header
            || phase == PortableTag.Header && tag != PortableTag.Agent
        )
            throw new InvalidDataException("Unexpected Agent package record order.");
        if (tag != PortableTag.History)
            await FinishSessionAsync();
        if (group > PortableTag.Reservation && phase <= PortableTag.Reservation)
            OpenArchive();
        if (group > PortableTag.Branch && phase <= PortableTag.Branch)
            archive!.CheckBranches();
        if (group > PortableTag.Authority && phase <= PortableTag.Authority)
        {
            archive!.Complete();
            archive = null;
        }
        phase = group;
        switch (record)
        {
            case PortableHeader header:
                Header(header);
                break;
            case PortableAgent agent when metadata is null:
                Agent(agent);
                break;
            case PortableMember member:
                identity.Add(member);
                stage?.Presentation(identity.MemberId(member.Id), member);
                break;
            case PortableReservation reservation:
                identity.Add(reservation);
                break;
            case PortableBranch branch:
                var mappedBranch = archive!.Branch(branch);
                stage?.Branch(mappedBranch);
                break;
            case PortableMessage message:
                var mappedMessage = archive!.Message(message, History);
                stage?.Message(mappedMessage);
                break;
            case PortableBlock block:
                var mappedBlock = archive!.AddBlock(block);
                stage?.Block(mappedBlock);
                break;
            case PortableAuthority envelope:
                if (envelope.MessageCount is < 0 or > PortableBounds.Records)
                    throw new InvalidDataException("Invalid active history length.");
                current = envelope;
                break;
            case PortableHistory item
                when current is not null
                    && item.SessionId == current.Id
                    && item.Index == active.Count
                    && active.Count < current.MessageCount:
                active.Add(History.Project(item.Message));
                break;
            case PortableTask task:
                identity.RequireFree(TransferKey.Task, task.Id);
                if (!tasks.TryAdd(task.Id, task.ParentTaskId))
                    throw new InvalidDataException("Duplicate Task ID.");
                var mappedTask = TransferSelection.Restore(task, identity);
                stage?.Work(mappedTask);
                break;
            case PortableNote note:
                if (
                    !tasks.ContainsKey(note.TaskId)
                    || note.Index != notes.GetValueOrDefault(note.TaskId)
                )
                    throw new InvalidDataException("Missing Task or out-of-order Task note.");
                notes[note.TaskId] = note.Index + 1;
                var mappedNote = TransferSelection.Restore(note, identity);
                stage?.Note(mappedNote);
                break;
            case PortableTimer timer:
                identity.RequireFree(TransferKey.Timer, timer.Id);
                if (string.CompareOrdinal(lastTimer, timer.Id) >= 0)
                    throw new InvalidDataException("Duplicate or out-of-order timer ID.");
                lastTimer = timer.Id;
                var mappedTimer = TransferSelection.Restore(timer, identity);
                stage?.Timer(mappedTimer);
                break;
            case PortableDirectory directory:
                AddPath(directory.Path, true);
                stage?.Folder(directory.Path);
                break;
            case PortableFile file:
                AddPath(file.Path, false);
                break;
            case PortableMedia media:
                // Refuse a duplicate or alien declaration before reading the binary body.
                History.RequireOriginal(media);
                break;
            case PortableNotice { Kind: "droppedIdentity", TargetSessionId: { } targetId } notice:
                report.DropIdentity(notice.Name, targetId);
                break;
            case PortableNotice { TargetSessionId: null } notice:
                if (
                    notice.Kind
                    is not (
                        "node"
                        or "defaultNode"
                        or "channel"
                        or "secret"
                        or "createdBy"
                        or "inherit"
                        or "excludedFile"
                        or "mixedTask"
                        or "detachedTaskParent"
                        or "excludedTimer"
                        or "closedWait"
                        or "closedQuestions"
                        or "artifact"
                        or "fileDelivery"
                        or "globalRules"
                        or "model"
                    )
                )
                    throw new InvalidDataException("Unknown Agent package notice.");
                report.Add(notice.Kind, notice.Name);
                break;
            default:
                throw new InvalidDataException("Unexpected Agent package record.");
        }
    }

    private void OpenArchive()
    {
        identity.Seal(stage);
        archive = new(identity);
    }

    private async ValueTask FinishSessionAsync()
    {
        if (current is null)
            return;
        var root = TransferSelection.Restore(current, active, identity);
        active = [];
        await TransferHistory.CheckActiveAsync(root);
        archive!.Authority(identity.MemberId(current.Id), root);
        stage?.Session(root);
        current = null;
    }

    private void AddPath(string path, bool directory)
    {
        PortableBounds.FilePath(identity.Source, path);
        if (identity.Renamed)
            PortableBounds.FilePath(identity.Destination, path);
        var parent = AgentFilePaths.Parent(path);
        if (
            parent.Length > 0 && files.GetValueOrDefault(parent) != parent
            || !files.TryAdd(path, directory ? path : null)
        )
            throw new InvalidDataException("Duplicate, ambiguous or missing Agent file parent.");
    }

    internal async Task<TransferPlan> CompleteAsync(PortableInventory inventory)
    {
        if (metadata is null)
            throw new InvalidDataException("Agent package lacks membership.");
        await FinishSessionAsync();
        if (phase <= PortableTag.Authority)
        {
            if (archive is null)
                OpenArchive();
            if (phase <= PortableTag.Branch)
                archive!.CheckBranches();
            archive!.Complete();
        }
        if (History.Media.Any())
            throw new InvalidDataException("Agent package is missing referenced media.");
        TransferIdentity.ValidateParents(
            tasks.Keys,
            id =>
                tasks.TryGetValue(id, out var parent)
                    ? parent
                    : throw new InvalidDataException("Task parent is outside the package.")
        );
        return new(inventory, identity, metadata, reader, report);
    }
}
