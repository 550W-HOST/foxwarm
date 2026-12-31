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

// Who decides and with which authority. The administrator's decision is not a Session tool
// call, so it consults no Agent policy. A Session's decision is checked as that Session's own
// requests (ProposalTools.Requests) before anything changes, and its note Task is created with
// its own Task authority.
internal sealed record ProposalDecider(
    string Label,
    Func<Proposal, string?, CancellationToken, Task>? Authorize,
    Func<JsonObject, Task<JsonObject>> CreateTask
)
{
    internal static ProposalDecider Administrator(SessionManager manager, string label) =>
        new(label, null, manager.Tasks.ExecuteAsUserAsync);
}

// What accepting would do to the target file now. Current is the file's text (null for a note
// or a file to create); Edits or Content are what would be applied.
internal sealed record ProposalPreview(
    string State,
    string? Message,
    string? Current,
    IReadOnlyList<ProposalEdit> Edits,
    string? Content
);

internal static class PreviewStates
{
    // Accepting applies it as proposed.
    internal const string Applies = "applies";

    // The file changed since the proposal, and every edit still applies once.
    internal const string Rebase = "rebase";

    // An edit no longer applies, or a file to create exists.
    internal const string Stale = "stale";
    internal const string Note = "note";
    internal const string Decided = "decided";
}

// Main-owned proposal operations: settings, decisions and the apply path. The memory tools'
// target resolution and atomic writes apply every accepted edit.
internal sealed partial class ProposalService : IAsyncDisposable
{
    private readonly SessionManager manager;

    internal ProposalService(SessionManager manager)
    {
        this.manager = manager;
        Store = manager.Storage.Proposals;
        Store.Changed = RaiseChanged;
        Targets = new ProposalTargets(manager);
    }

    internal ProposalStore Store { get; }
    internal ProposalTargets Targets { get; }

    // A proposal, run or setting changed. Carries no data; readers reread.
    internal event Action? Changed;

    private void RaiseChanged()
    {
        try
        {
            Changed?.Invoke();
        }
        catch (Exception error)
        {
            MainLog.Diagnostic("Proposal change notice failed: " + MainLog.SafeFailure(error));
        }
    }

    internal ReviewSettings Settings(string agent) =>
        ReviewSettings.From(manager.AgentMetadata.ReviewSettings(agent));

    internal async Task<ReviewSettings> SetSettingsAsync(string agent, bool? enabled, string? facts)
    {
        var current = Settings(agent);
        var next = new ReviewSettings(enabled ?? current.Enabled, facts ?? current.Facts);
        await manager.AgentMetadata.SetReviewSettingsAsync(agent, next.ToJson());
        RaiseChanged();
        return next;
    }

    // Agents connected to `agent` through inheritance, in either direction: the family whose
    // facts and memory one fact-promotion run reads, and whose proposals a Session may see.
    internal IReadOnlyList<string> Family(string agent)
    {
        var snapshot = manager.AgentMetadata.MetadataSnapshot();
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
        return seen.Where(name => name == agent || manager.AgentMetadata.Exists(name))
            .Order(StringComparer.Ordinal)
            .ToArray();
    }

    // A proposal filed under, or produced from, one of these Agents. A proposal carries the
    // memory text and evidence of the Agents it names, so a Session sees only its family's.
    internal static bool InFamily(Proposal proposal, IReadOnlyCollection<string> family) =>
        family.Contains(proposal.TargetAgent) || family.Contains(proposal.SourceAgent);

    // Every Agent a memory or skill edit reaches: the owner and the Agents inheriting from it.
    // Null for installation-wide targets. A higher-priority skill may shadow a shared one.
    internal IReadOnlyList<string>? Reaches(ProposalDraft draft)
    {
        if (draft.Target.Agent is ProposalTargets.Framework or Skills.SharedDirectory)
            return null;
        var agents = manager.AgentMetadata;
        var seen = new List<string> { draft.Target.Agent };
        for (var index = 0; index < seen.Count; index++)
            foreach (var inheritor in agents.Inheritors(seen[index]))
                if (!seen.Contains(inheritor))
                    seen.Add(inheritor);
        return seen;
    }

    // ---- Decisions ----

    private Proposal Undecided(string id)
    {
        var proposal =
            Store.Get(id) ?? throw new InvalidDataException($"Proposal `{id}` not found.");
        if (proposal.Status is not (ProposalStatuses.Open or ProposalStatuses.Stale))
            throw new InvalidDataException($"Proposal `{id}` is already {proposal.Status}.");
        return proposal;
    }

    // What accepting would do now, without changing anything.
    internal async Task<ProposalPreview> PreviewAsync(
        Proposal proposal,
        CancellationToken token = default
    )
    {
        var draft = proposal.Draft;
        if (draft.Kind == "note")
            return new(PreviewStates.Note, null, null, [], null);
        var undecided = proposal.Status is ProposalStatuses.Open or ProposalStatuses.Stale;
        var file = Targets.Resolve(draft.Kind, draft.Target);
        if (draft.Creates)
            return !undecided ? new(PreviewStates.Decided, null, null, [], draft.Content)
                : file.Exists
                    ? new(
                        PreviewStates.Stale,
                        "The file it would create now exists.",
                        null,
                        [],
                        draft.Content
                    )
                : new(PreviewStates.Applies, null, null, [], draft.Content);
        if (!file.Exists)
            return new(
                undecided ? PreviewStates.Stale : PreviewStates.Decided,
                undecided ? "The target file no longer exists." : null,
                null,
                draft.Edits,
                null
            );
        var (current, _) = await file.ReadAsync(token);
        if (!undecided)
            return new(PreviewStates.Decided, null, current, draft.Edits, null);
        try
        {
            ProposalText.Apply(current, draft.Edits);
        }
        catch (InvalidDataException error)
        {
            return new(PreviewStates.Stale, error.Message, current, draft.Edits, null);
        }
        return new(
            ProposalText.Sha256(current) != draft.BaseSha256
                ? PreviewStates.Rebase
                : PreviewStates.Applies,
            null,
            current,
            draft.Edits,
            null
        );
    }

    // Replacement text chosen by the person accepting, checked with the rules a producer's
    // proposal meets: each oldText occurs once in the current file, edits don't overlap, a
    // memory file gains at most the memory-addition limit, a created file stays bounded.
    internal static void ValidateEdited(
        ProposalDraft draft,
        string? current,
        IReadOnlyList<ProposalEdit>? edits,
        string? content
    )
    {
        if (draft.Kind == "note")
            throw new InvalidDataException("A note has no text to edit; accept or reject it.");
        if (draft.Creates)
        {
            if (edits is not null)
                throw new InvalidDataException("A new file takes content, not edits.");
            if (
                string.IsNullOrWhiteSpace(content)
                || content.Length > ProposalValidator.ContentLimit
            )
                throw new InvalidDataException(
                    $"The new file needs content of at most {ProposalValidator.ContentLimit} characters."
                );
            return;
        }
        if (content is not null)
            throw new InvalidDataException("An edit proposal takes edits, not content.");
        if (edits is not { Count: > 0 })
            throw new InvalidDataException("Give at least one replacement.");
        ProposalText.Apply(current ?? "", edits);
        if (
            draft.Kind == "memory"
            && ProposalText.Added(edits, null) > ProposalValidator.MemoryAdditionLimit
        )
            throw new InvalidDataException(
                $"A memory change adds at most {ProposalValidator.MemoryAdditionLimit} characters."
            );
    }

    // Accepts a proposal. With `edits` (or `content` for a created file) the person deciding
    // applies their own version, checked by ValidateEdited, and the decision records it.
    internal async Task<AcceptResult> AcceptAsync(
        string id,
        ProposalDecider decider,
        bool rebase,
        string? handoffSessionId,
        string? note,
        IReadOnlyList<ProposalEdit>? edits = null,
        string? content = null,
        CancellationToken token = default
    )
    {
        var proposal = Undecided(id);
        var draft = proposal.Draft;
        if (draft.Kind != "note" && handoffSessionId is not null)
            throw new InvalidDataException(
                "--session-id applies to notes; memory and skill proposals are applied directly."
            );
        if (draft.Kind == "note" && (edits is not null || content is not null))
            throw new InvalidDataException("A note has no text to edit; accept or reject it.");
        // A Session's authority is checked before anything changes, the stale mark included.
        if (decider.Authorize is { } authorize)
            await authorize(proposal, handoffSessionId, token);
        if (draft.Kind == "note")
            return await HandOffAsync(proposal, decider, handoffSessionId, note);
        var edited = edits is not null || content is not null;
        var file = Targets.Resolve(draft.Kind, draft.Target);
        string updated;
        long generation = 0;
        if (draft.Creates)
        {
            if (file.Exists)
                return MarkStale(proposal, "The file it would create now exists.");
            if (edited)
                ValidateEdited(draft, null, edits, content);
            updated = content ?? draft.Content!;
        }
        else
        {
            if (!file.Exists)
                return MarkStale(proposal, "The target file no longer exists.");
            string current;
            (current, generation) = await file.ReadAsync(token);
            if (edited)
            {
                // Replacements the person wrote are checked against the current file; a
                // failure is theirs to fix, so the proposal is not marked stale.
                ValidateEdited(draft, current, edits, content);
                updated = ProposalText.Apply(current, edits!);
            }
            else
            {
                try
                {
                    updated = ProposalText.Apply(current, draft.Edits);
                }
                catch (InvalidDataException error)
                {
                    return MarkStale(
                        proposal,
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
        }
        await file.WriteAsync(updated, generation, token);
        var accepted = proposal with
        {
            Status = ProposalStatuses.Accepted,
            DecidedAt = Store.Clock(),
            DecidedBy = decider.Label,
            DecisionNote = note,
            AppliedEdits = edits?.ToArray(),
            AppliedContent = content,
        };
        // The file is written; a concurrent decision recorded first keeps its own record.
        Store.Update(accepted, ProposalStatuses.Open, ProposalStatuses.Stale);
        return new(
            AcceptOutcome.Applied,
            accepted,
            $"Applied {(edited ? "an edited version " : "")}to {ProposalValidator.Describe(draft.Kind, draft.Target)}. {(draft.Kind == "memory" && draft.Target.File?.Contains('/') == true ? "Sessions read this file when they need it." : "Sessions see it when their prompt is next rebuilt.")}"
        );
    }

    private AcceptResult MarkStale(Proposal proposal, string reason)
    {
        var stale = proposal with { Status = ProposalStatuses.Stale, DecisionNote = reason };
        Store.Update(stale, ProposalStatuses.Open, ProposalStatuses.Stale);
        return new(AcceptOutcome.Stale, stale, reason);
    }

    // The Session a note is handed to: the named one, else the note Agent's main Session.
    internal static string HandoffOwner(Proposal proposal, string? sessionId) =>
        sessionId ?? SessionIdentity.Build(proposal.Draft.Target.Agent, "main");

    // The Session a note goes to unless the person names another; null when the Agent has no
    // main Session.
    internal string? DefaultHandoff(Proposal proposal) =>
        manager.ResolveTaskSessionId(HandoffOwner(proposal, null));

    // The Task that hands a note over, as the deciding identity creates it.
    internal static JsonObject HandoffTask(Proposal proposal, string owner, string? note) =>
        new()
        {
            ["action"] = "create",
            ["title"] = HandoffTitle(proposal.Draft),
            ["description"] = HandoffDescription(proposal, note),
            ["ownerSessionId"] = owner,
            ["notifySession"] = true,
        };

    // Accepting a note hands it, as a Task, to a Session of the Agent that owns the work: the
    // named Session or that Agent's main Session. That Session judges and carries it out.
    private async Task<AcceptResult> HandOffAsync(
        Proposal proposal,
        ProposalDecider decider,
        string? sessionId,
        string? note
    )
    {
        var owner = HandoffOwner(proposal, sessionId);
        JsonObject created;
        try
        {
            created = await decider.CreateTask(HandoffTask(proposal, owner, note));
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
            DecidedBy = decider.Label,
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
            "This proposal was accepted as work for this Agent. Check it against the current state of its subject, then carry it out, adapt it, or decline it with a reason in the Task result.\n\n"
        );
        var target = draft.Target;
        if (target.File is { } file)
        {
            text.Append("Project file: ").Append(file);
            if (target.Root is { } root)
                text.Append(" (relative to ").Append(root).Append(')');
            if (target.Node is { } node)
                text.Append(" on Node ").Append(node);
            text.Append('\n');
        }
        else if (target.Component is { } component)
            text.Append("Foxwarm component: ").Append(component).Append('\n');
        else
            text.Append("Subject: ").Append(target.About).Append('\n');
        text.Append("Proposed rule: ").Append(draft.Rule).Append('\n');
        text.Append("Why: ").Append(draft.Reason).Append('\n');
        if (draft.Details is { } details)
            text.Append("Details:\n").Append(details).Append('\n');
        if (draft.Quote is { } quote)
            text.Append(
                    draft.Basis == ProposalBasis.Wrong ? "Wrong sentence: " : "The user's words: "
                )
                .Append(quote)
                .Append('\n');
        text.Append("Evidence: ").Append(string.Join(", ", draft.Evidence));
        if (proposal.SourceSessionId is { } source)
            text.Append(" (in Session ").Append(source).Append(')');
        text.Append('\n');
        if (!string.IsNullOrWhiteSpace(note))
            text.Append("Note from the decision: ").Append(note.Trim()).Append('\n');
        text.Append("Proposal: ").Append(proposal.Id);
        return text.ToString();
    }

    internal async Task<Proposal> RejectAsync(
        string id,
        ProposalDecider decider,
        string? note,
        CancellationToken token = default
    )
    {
        var proposal = Undecided(id);
        // Rejecting needs the authority accepting would.
        if (decider.Authorize is { } authorize)
            await authorize(proposal, null, token);
        var rejected = proposal with
        {
            Status = ProposalStatuses.Rejected,
            DecidedAt = Store.Clock(),
            DecidedBy = decider.Label,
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
    // from its Sessions. `family` limits the result to proposals a Session may see.
    internal IReadOnlyList<Proposal> List(
        string? agent,
        string? status,
        int limit = 50,
        IReadOnlyCollection<string>? family = null
    )
    {
        IReadOnlyCollection<string>? statuses = status is null or "all" ? null : [status];
        if (agent is null && family is null)
            return Store.List(null, statuses, limit);
        return Store
            .List(null, statuses, 1000)
            .Where(proposal =>
                agent is null || proposal.TargetAgent == agent || proposal.SourceAgent == agent
            )
            .Where(proposal => family is null || InFamily(proposal, family))
            .Take(limit)
            .ToArray();
    }

    public async ValueTask DisposeAsync()
    {
        await StopRunsAsync();
        Store.Dispose();
    }
}
