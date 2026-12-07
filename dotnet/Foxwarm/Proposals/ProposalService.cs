using System.Collections.Concurrent;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Proposals;

// The opt-in of one Agent (Agent metadata `review`, off by default and not inherited).
// Enabled admits `/review` and `/proposals facts` for the Agent; Facts schedules weekly fact
// promotion.
internal sealed record ReviewSettings(bool Enabled, string Facts)
{
    internal bool WeeklyFacts => Enabled && Facts == "weekly";

    internal static ReviewSettings From(JsonObject value) =>
        new(
            value["enabled"] is JsonValue flag
                && flag.TryGetValue<bool>(out var enabled)
                && enabled,
            SessionWait.Text(value["facts"]) == "weekly" ? "weekly" : "off"
        );

    internal JsonObject ToJson() =>
        Enabled || Facts != "off"
            ? new JsonObject { ["enabled"] = Enabled, ["facts"] = Facts }
            : new JsonObject();
}

internal enum AcceptOutcome
{
    Applied,
    NeedsRebase,
    Stale,
    HandedOff,
}

internal sealed record AcceptResult(AcceptOutcome Outcome, Proposal Proposal, string Message);

// Main-owned proposal operations: settings, decisions and the apply path. The administrator's
// decision is not a Session tool call, so no Agent tool policy is consulted; the memory tools'
// target resolution and atomic writes are.
internal sealed partial class ProposalService : IAsyncDisposable
{
    private readonly SessionManager manager;

    internal ProposalService(SessionManager manager, string root)
    {
        this.manager = manager;
        Store = new ProposalStore(root);
        Targets = new ProposalTargets(manager);
    }

    internal ProposalStore Store { get; }
    internal ProposalTargets Targets { get; }

    internal ReviewSettings Settings(string agent) =>
        ReviewSettings.From(manager.AgentStore.ReviewSettings(agent));

    internal async Task<ReviewSettings> SetSettingsAsync(string agent, bool? enabled, string? facts)
    {
        var current = Settings(agent);
        var next = new ReviewSettings(enabled ?? current.Enabled, facts ?? current.Facts);
        await manager.AgentStore.SetReviewSettingsAsync(agent, next.ToJson());
        return next;
    }

    // Agents connected to `agent` through inheritance, in either direction: the family whose
    // facts and memory one fact-promotion run reads.
    internal IReadOnlyList<string> Family(string agent)
    {
        var snapshot = manager.AgentStore.MetadataSnapshot();
        var edges = new Dictionary<string, HashSet<string>>(StringComparer.Ordinal);
        void Link(string left, string right)
        {
            (edges.TryGetValue(left, out var a) ? a : edges[left] = []).Add(right);
            (edges.TryGetValue(right, out var b) ? b : edges[right] = []).Add(left);
        }
        foreach (var (name, row) in snapshot)
            if (row is JsonObject value && SessionWait.Text(value["inherit"]) is { } parent)
                Link(name, parent);
        var seen = new HashSet<string>(StringComparer.Ordinal) { agent };
        var queue = new Queue<string>([agent]);
        while (queue.Count > 0)
            foreach (var next in edges.TryGetValue(queue.Dequeue(), out var linked) ? linked : [])
                if (seen.Add(next))
                    queue.Enqueue(next);
        return seen.Where(name => name == agent || manager.AgentStore.Exists(name))
            .Order(StringComparer.Ordinal)
            .ToArray();
    }

    // ---- Decisions ----

    internal async Task<AcceptResult> AcceptAsync(
        string id,
        string actor,
        bool rebase,
        string? handoffSessionId,
        string? note,
        CancellationToken token = default
    )
    {
        var proposal =
            Store.Get(id) ?? throw new InvalidDataException($"Proposal `{id}` not found.");
        if (proposal.Status is not (ProposalStatuses.Open or ProposalStatuses.Stale))
            throw new InvalidDataException($"Proposal `{id}` is already {proposal.Status}.");
        if (proposal.Draft.Kind == "note")
            return await HandOffAsync(proposal, actor, handoffSessionId, note);
        if (handoffSessionId is not null)
            throw new InvalidDataException(
                "--session-id applies to notes; memory and skill proposals are applied directly."
            );
        var draft = proposal.Draft;
        var file = Targets.Resolve(draft.Kind, draft.Target);
        string updated;
        if (draft.Creates)
        {
            if (file.Exists)
                return MarkStale(proposal, actor, "The file it would create now exists.");
            updated = draft.Content!;
            // Resolve checked that no existing component is a link.
            Directory.CreateDirectory(Path.GetDirectoryName(file.FullPath)!);
        }
        else
        {
            if (!file.Exists)
                return MarkStale(proposal, actor, "The target file no longer exists.");
            var current = await MemoryTools.ReadText(file.FullPath, token);
            try
            {
                updated = ProposalText.Apply(current, draft.Edits);
            }
            catch (InvalidDataException error)
            {
                return MarkStale(
                    proposal,
                    actor,
                    "The target file changed and the edits no longer apply: " + error.Message
                );
            }
            if (ProposalText.Sha256(current) != draft.BaseSha256 && !rebase)
                return new(
                    AcceptOutcome.NeedsRebase,
                    proposal,
                    "The target file changed since the proposal was made, but every edit still applies once."
                );
        }
        await MemoryTools.WriteAtomic(file.FullPath, updated, token);
        var accepted = proposal with
        {
            Status = ProposalStatuses.Accepted,
            DecidedAt = Store.Clock(),
            DecidedBy = actor,
            DecisionNote = note,
        };
        // The file is written; a concurrent decision recorded first keeps its own record.
        Store.Update(accepted, ProposalStatuses.Open, ProposalStatuses.Stale);
        return new(
            AcceptOutcome.Applied,
            accepted,
            $"Applied to {ProposalValidator.Describe(draft.Kind, draft.Target)}. Sessions see it when their prompt is next rebuilt."
        );
    }

    private AcceptResult MarkStale(Proposal proposal, string actor, string reason)
    {
        var stale = proposal with { Status = ProposalStatuses.Stale, DecisionNote = reason };
        Store.Update(stale, ProposalStatuses.Open, ProposalStatuses.Stale);
        return new(AcceptOutcome.Stale, stale, reason);
    }

    // Accepting a note hands it, as a Task, to a Session of the Agent that owns the work: the
    // named Session or that Agent's main Session. That Session judges and carries it out.
    private async Task<AcceptResult> HandOffAsync(
        Proposal proposal,
        string actor,
        string? sessionId,
        string? note
    )
    {
        var draft = proposal.Draft;
        var owner = sessionId ?? SessionIdentity.Build(draft.Target.Agent, "main");
        JsonObject created;
        try
        {
            created = await manager.Tasks.ExecuteAsUserAsync(
                new JsonObject
                {
                    ["action"] = "create",
                    ["title"] = HandoffTitle(draft),
                    ["description"] = HandoffDescription(proposal, note),
                    ["ownerSessionId"] = owner,
                }
            );
        }
        catch (TaskError error) when (error.Code == "TASK_SESSION_NOT_FOUND")
        {
            throw new InvalidDataException(
                $"Session `{owner}` was not found; name the Session to hand the note to with --session-id."
            );
        }
        var taskId = SessionWait.Text(created["task"]?["id"]);
        var canonical = SessionWait.Text(created["task"]?["ownerSessionId"]) ?? owner;
        var accepted = proposal with
        {
            Status = ProposalStatuses.Accepted,
            DecidedAt = Store.Clock(),
            DecidedBy = actor,
            DecisionNote = note,
            Handoff = new JsonObject { ["sessionId"] = canonical, ["taskId"] = taskId },
        };
        Store.Update(accepted, ProposalStatuses.Open, ProposalStatuses.Stale);
        return new(
            AcceptOutcome.HandedOff,
            accepted,
            $"Handed to {canonical} as Task {taskId}."
                + (created["warning"] is { } warning ? " " + SessionWait.Text(warning) : "")
        );
    }

    private static string HandoffTitle(ProposalDraft draft)
    {
        var rule = draft.Rule.ReplaceLineEndings(" ");
        return "Proposed note: " + (rule.Length <= 150 ? rule : rule[..147] + "...");
    }

    // Model-facing: the Task the receiving Session reads.
    internal static string HandoffDescription(Proposal proposal, string? note)
    {
        var draft = proposal.Draft;
        var text = new StringBuilder();
        text.Append(
            "The administrator accepted this proposal as work for this Agent. Check it against the current state of its subject, then carry it out, adapt it, or decline it with a reason in the Task result.\n\n"
        );
        text.Append("Subject: ").Append(draft.Target.About).Append('\n');
        text.Append("Proposed rule: ").Append(draft.Rule).Append('\n');
        text.Append("Why: ").Append(draft.Reason).Append('\n');
        if (draft.Details is { } details)
            text.Append("Details:\n").Append(details).Append('\n');
        text.Append("Evidence: ").Append(string.Join(", ", draft.Evidence));
        if (proposal.SourceSessionId is { } source)
            text.Append(" (in Session ").Append(source).Append(')');
        text.Append('\n');
        if (!string.IsNullOrWhiteSpace(note))
            text.Append("Administrator's note: ").Append(note.Trim()).Append('\n');
        text.Append("Proposal: ").Append(proposal.Id);
        return text.ToString();
    }

    internal Proposal Reject(string id, string actor, string? note)
    {
        var proposal =
            Store.Get(id) ?? throw new InvalidDataException($"Proposal `{id}` not found.");
        if (proposal.Status is not (ProposalStatuses.Open or ProposalStatuses.Stale))
            throw new InvalidDataException($"Proposal `{id}` is already {proposal.Status}.");
        var rejected = proposal with
        {
            Status = ProposalStatuses.Rejected,
            DecidedAt = Store.Clock(),
            DecidedBy = actor,
            DecisionNote = string.IsNullOrWhiteSpace(note) ? null : note.Trim(),
        };
        if (!Store.Update(rejected, ProposalStatuses.Open, ProposalStatuses.Stale))
            throw new InvalidDataException($"Proposal `{id}` was decided concurrently.");
        // Rejected facts stay out of later runs unless new facts from other Sessions recur.
        Store.MarkFacts(FactHashes(proposal), FactStates.Dropped, "rejected:" + proposal.Id);
        return rejected;
    }

    internal static IEnumerable<string> FactHashes(Proposal proposal) =>
        proposal
            .Draft.Evidence.Concat(
                (proposal.Occurrences ?? []).SelectMany(item =>
                    (item["evidence"] as JsonArray ?? []).Select(SessionWait.Text).OfType<string>()
                )
            )
            .Where(locator => locator.StartsWith("fact:", StringComparison.Ordinal))
            .Select(locator => locator[5..]);

    // Agents whose queues a person sees for `agent`: its own, plus proposals filed elsewhere
    // from its Sessions.
    internal IReadOnlyList<Proposal> List(string? agent, string? status, int limit = 50)
    {
        IReadOnlyCollection<string>? statuses = status is null or "all" ? null : [status];
        if (agent is null)
            return Store.List(null, statuses, limit);
        return Store
            .List(null, statuses, 500)
            .Where(proposal => proposal.TargetAgent == agent || proposal.SourceAgent == agent)
            .Take(limit)
            .ToArray();
    }

    public async ValueTask DisposeAsync()
    {
        await StopRunsAsync();
        Store.Dispose();
    }
}
