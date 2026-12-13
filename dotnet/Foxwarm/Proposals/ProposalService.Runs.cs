using System.Collections.Concurrent;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Proposals;

// Producer runs: at most one per Session (or per Agent for fact promotion), at most
// MaxConcurrent at once, background only, never resumed after a restart.
internal sealed partial class ProposalService
{
    internal const int MaxConcurrent = 2;
    internal const string FactSessionName = "fact-review";
    internal static readonly TimeSpan FactInterval = TimeSpan.FromDays(7);

    private readonly SemaphoreSlim slots = new(MaxConcurrent);
    private readonly ConcurrentDictionary<string, CancellationTokenSource> running = new();
    private readonly ConcurrentDictionary<Task, byte> tasks = new();
    private readonly CancellationTokenSource stopping = new();
    private Task? scheduler;

    internal TimeSpan SchedulerPeriod { get; set; } = TimeSpan.FromHours(1);

    internal static string FactKey(string agent) => "facts:" + agent;

    // Called once the Main services start: runs left `running` by an earlier process are
    // closed, and the weekly fact-promotion check begins.
    internal void Start()
    {
        Store.AbandonRunning();
        scheduler ??= Task.Run(async () =>
        {
            // A dormant tenant may have been activated specifically for a due promotion.
            var delay = manager.ScheduledProducers is null
                ? TimeSpan.FromMinutes(1)
                : TimeSpan.Zero;
            while (!stopping.IsCancellationRequested)
            {
                try
                {
                    await Task.Delay(delay, stopping.Token);
                    RunDueFactPromotions();
                }
                catch (OperationCanceledException)
                {
                    return;
                }
                catch (Exception error)
                {
                    MainLog.Diagnostic(
                        "Fact promotion scheduling failed: " + MainLog.SafeFailure(error),
                        failure: true
                    );
                }
                delay = SchedulerPeriod;
            }
        });
    }

    internal bool IsRunning(string key) => running.ContainsKey(key);

    // Test seams: the shared run slots and the cancellation token of an in-flight run.
    internal SemaphoreSlim Slots => slots;

    internal CancellationToken RunToken(string key) => running[key].Token;

    // Sessions with a running review; fact-promotion runs are keyed by Agent and left out.
    internal IReadOnlyList<string> RunningReviews() =>
        running
            .Keys.Where(key => !key.StartsWith("facts:", StringComparison.Ordinal))
            .Order(StringComparer.Ordinal)
            .ToArray();

    internal bool Cancel(string key)
    {
        if (!running.TryGetValue(key, out var source))
            return false;
        try
        {
            source.Cancel();
        }
        catch (ObjectDisposedException) { }
        return true;
    }

    // Starts `run` in the background unless a run with the same key is in flight. `report`
    // receives its one-line outcome.
    internal bool TryStart(
        string key,
        Func<CancellationToken, Task<string>> run,
        Func<string, Task>? report
    )
    {
        var gate = manager.ScheduledProducers;
        var admission = gate?.TryEnterProducer();
        if (gate is not null && admission is null)
            return false;
        var source = CancellationTokenSource.CreateLinkedTokenSource(
            stopping.Token,
            gate?.StartupAborted ?? default
        );
        if (stopping.IsCancellationRequested || !running.TryAdd(key, source))
        {
            source.Dispose();
            admission?.Dispose();
            return false;
        }
        // Queued here, before TryStart returns, so waiting runs start in call order.
        var acquire = slots.WaitAsync(source.Token);
        var task = Task.Run(async () =>
        {
            using var admitted = admission;
            string summary;
            try
            {
                await acquire;
                try
                {
                    // SemaphoreSlim can still grant the slot to a waiter whose token was just
                    // cancelled (a Release lands before the cancelled waiter is dequeued), so a
                    // run cancelled while queued must not start.
                    source.Token.ThrowIfCancellationRequested();
                    summary = await run(source.Token);
                }
                finally
                {
                    slots.Release();
                }
            }
            catch (OperationCanceledException)
            {
                summary = "⚠️ Cancelled.";
            }
            catch (Exception error)
            {
                summary = "❌ Failed: " + error.Message;
            }
            finally
            {
                running.TryRemove(new KeyValuePair<string, CancellationTokenSource>(key, source));
                source.Dispose();
                RaiseChanged();
            }
            if (report is not null)
                try
                {
                    await report(summary);
                }
                catch (Exception error)
                {
                    Console.Error.WriteLine("Proposal run report failed: " + error.Message);
                }
        });
        tasks[task] = 0;
        _ = task.ContinueWith(done => tasks.TryRemove(done, out _), TaskScheduler.Default);
        RaiseChanged();
        return true;
    }

    // Starts weekly fact promotion for every opted-in Agent whose last run is a week old.
    // Returns the Agents started.
    internal IReadOnlyList<string> RunDueFactPromotions()
    {
        var started = new List<string>();
        var now = Store.Clock();
        foreach (var (agent, due) in FactDeadlines(now))
        {
            if (IsRunning(FactKey(agent)) || due > now)
                continue;
            if (TryStart(FactKey(agent), token => RunFactPromotionAsync(agent, token), null))
                started.Add(agent);
        }
        return started;
    }

    private IEnumerable<(string Agent, long Due)> FactDeadlines(long now)
    {
        foreach (var agent in manager.Agents())
            if (Settings(agent).WeeklyFacts)
                yield return (
                    agent,
                    Store.LastRun("facts", agent) is { } last
                        ? last.StartedAt + (long)FactInterval.TotalMilliseconds
                        : now
                );
    }

    // Read only after the owner has settled accepted work when handing back its lease.
    internal DateTimeOffset? NextFactPromotion() =>
        FactDeadlines(Store.Clock())
            .Select(item => (DateTimeOffset?)DateTimeOffset.FromUnixTimeMilliseconds(item.Due))
            .Min();

    private async Task<SessionOwner> FactSessionAsync(string agent)
    {
        var id = SessionIdentity.Build(agent, FactSessionName);
        return await manager.GetExistingAsync(id)
            ?? await manager.CreateNamedAsync(agent, FactSessionName, "Fact promotion", null);
    }

    // One fact-promotion run: reads the family's facts from the Archive, records new ones in
    // the ledger, asks the Agent's fact-review Session (as a detached read-only job) for
    // proposals and files them.
    internal async Task<string> RunFactPromotionAsync(string agent, CancellationToken token)
    {
        var family = Family(agent);
        var now = Store.Clock();
        var since = now - (long)TimeSpan.FromDays(FactPromotion.WindowDays).TotalMilliseconds;
        var ledger = Store.Ledger(
            FactPromotion.ReadArchive(manager.Storage.Archive, family, since)
        );
        if (ledger.All(fact => fact.State != FactStates.Pending))
        {
            var idle = Store.StartRun("facts", agent, null);
            Store.FinishRun(idle.Id, "done", "No new facts.", 0);
            return $"Fact promotion for `{agent}`: no new facts.";
        }
        var owner = await FactSessionAsync(agent);
        var run = Store.StartRun("facts", agent, owner.Id);
        try
        {
            var chain = manager.AgentMetadata.InheritanceChain(agent);
            var memoryFiles = new List<(string Agent, string File, string Text)>();
            foreach (var member in family)
            {
                foreach (var entry in manager.FolderFiles.List(member, "memory", "*.md"))
                    if (!entry.IsDirectory && !entry.IsLink)
                        memoryFiles.Add(
                            (
                                member,
                                entry.Name,
                                await manager.FolderFiles.ReadTextAsync(
                                    member,
                                    "memory/" + entry.Name,
                                    token
                                )
                            )
                        );
            }
            var memory = new StringBuilder();
            foreach (
                var (member, file, text) in memoryFiles.Where(item => !chain.Contains(item.Agent))
            )
            {
                if (memory.Length + text.Length > 40_000)
                    break;
                memory.Append(
                    $"<memory_file agent={member} path={file}>\n{text.TrimEnd()}\n</memory_file>\n"
                );
            }
            var skills = new StringBuilder();
            foreach (var member in family)
            foreach (var skill in await manager.SkillCatalog.ListAsync(member))
                if (skill.SourceType == "agent-local")
                    skills
                        .Append($"- {member}: {skill.Name}")
                        .Append(
                            skill.Description is { Length: > 0 } description
                                ? " — " + description
                                : ""
                        )
                        .Append('\n');
            var relations = string.Join(
                "\n",
                family.Select(member =>
                    manager.AgentMetadata.Inherit(member) is { } parent
                        ? $"- {member} (inherits from {parent})"
                        : $"- {member}"
                )
            );
            var (factText, shown) = FactPromotion.Render(ledger, memoryFiles);
            var instruction = ReviewPrompts.Facts(
                agent,
                family,
                relations,
                memory.ToString().TrimEnd(),
                skills.ToString().TrimEnd(),
                PriorProposals(family),
                factText,
                FactPromotion.WindowDays
            );
            var validator = new ProposalValidator
            {
                Targets = Targets,
                MaxProposals = FactPromotion.MaxProposals,
                TargetAgents = family.ToHashSet(StringComparer.Ordinal),
                DefaultAgent = agent,
                Facts = shown,
                CheckEvidence = locator =>
                    locator.StartsWith("fact:", StringComparison.Ordinal)
                    && shown.ContainsKey(locator[5..])
                        ? null
                        : $"{locator} is not a fact listed here; cite facts as fact:<hash>.",
            };
            var outcome = await RunValidatedAsync(
                owner,
                instruction,
                "review-facts",
                validator,
                token
            );
            var filed = FileAll(outcome.Answer, "facts", agent, owner.Id, run.Id);
            foreach (var (proposal, _) in filed)
            {
                var hashes = proposal
                    .Draft.Evidence.Where(locator =>
                        locator.StartsWith("fact:", StringComparison.Ordinal)
                    )
                    .Select(locator => locator[5..]);
                if (proposal.Status == ProposalStatuses.Rejected)
                    Store.MarkFacts(
                        hashes,
                        FactStates.Dropped,
                        "rejected:" + proposal.Id,
                        FactStates.Pending
                    );
                else
                    Store.MarkFacts(hashes, FactStates.Promoted, proposal.Id, FactStates.Pending);
            }
            var covered = 0;
            var dropped = 0;
            foreach (var entry in outcome.Answer?.Covered.OfType<JsonObject>() ?? [])
                covered += Store.MarkFacts(
                    FactPromotion.Hashes(entry).Where(shown.ContainsKey),
                    FactStates.Covered,
                    Bound(SessionWait.Text(entry["where"])),
                    FactStates.Pending
                );
            foreach (var entry in outcome.Answer?.Dropped.OfType<JsonObject>() ?? [])
                dropped += Store.MarkFacts(
                    FactPromotion.Hashes(entry).Where(shown.ContainsKey),
                    FactStates.Dropped,
                    Bound(SessionWait.Text(entry["reason"])),
                    FactStates.Pending
                );
            var summary =
                Summary($"Fact promotion for `{agent}`", filed, outcome)
                + (
                    covered + dropped > 0
                        ? $" Facts recorded as covered: {covered}, dropped: {dropped}."
                        : ""
                );
            Store.FinishRun(
                run.Id,
                outcome.Failure is null ? "done" : "partial",
                summary,
                filed.Count(item => item.Created)
            );
            return summary;
        }
        catch (OperationCanceledException)
        {
            Store.FinishRun(run.Id, "cancelled", null, 0);
            throw;
        }
        catch (Exception error)
        {
            Store.FinishRun(run.Id, "failed", error.Message, 0);
            throw;
        }
    }

    private static string? Bound(string? text) =>
        text is null ? null
        : text.Length <= 300 ? text
        : text[..297] + "...";

    // Open, stale and recently rejected proposals of these Agents, one line each: the
    // producer's guard against proposing the same lesson again.
    internal string PriorProposals(IReadOnlyCollection<string> agents)
    {
        var since = Store.Clock() - (long)TimeSpan.FromDays(180).TotalMilliseconds;
        var lines = Store
            .List(
                agents,
                [ProposalStatuses.Open, ProposalStatuses.Stale, ProposalStatuses.Rejected],
                60,
                since
            )
            .Select(proposal =>
            {
                var rule = proposal.Draft.Rule.ReplaceLineEndings(" ");
                var line =
                    $"- {proposal.Id} [{proposal.Status}] {ProposalValidator.Describe(proposal.Draft.Kind, proposal.Draft.Target)}: {(rule.Length <= 300 ? rule : rule[..297] + "...")}";
                return
                    proposal.Status == ProposalStatuses.Rejected
                    && proposal.DecisionNote is { } note
                    ? line + " — rejected: " + note.ReplaceLineEndings(" ")
                    : line;
            });
        return string.Join("\n", lines);
    }

    internal sealed record ValidatedOutcome(
        ProposalAnswer? Answer,
        string? Failure,
        int Rounds,
        JsonObject? Usage
    );

    // Runs the review loop with host validation and up to two repair rounds. Proposals that
    // are still invalid after the repairs are dropped; the valid ones are kept.
    private async Task<ValidatedOutcome> RunValidatedAsync(
        SessionOwner owner,
        string instruction,
        string purpose,
        ProposalValidator validator,
        CancellationToken token
    )
    {
        ProposalAnswer? last = null;
        var result = await manager.RunReviewJobAsync(
            owner,
            new ReviewJobRequest(
                instruction,
                purpose,
                async (text, checkToken) =>
                {
                    last = await validator.ValidateAsync(text, checkToken);
                    return last.Valid ? null : ReviewPrompts.Repair(last.Errors);
                }
            ),
            token
        );
        return new(last, result.Failure, result.Rounds, result.Usage);
    }

    private List<(Proposal Proposal, bool Created)> FileAll(
        ProposalAnswer? answer,
        string source,
        string sourceAgent,
        string? sourceSessionId,
        string runId
    ) =>
        (answer?.Proposals ?? [])
            .Select(draft => Store.File(draft, source, sourceAgent, sourceSessionId, runId))
            .ToList();

    private static string Summary(
        string title,
        IReadOnlyList<(Proposal Proposal, bool Created)> filed,
        ValidatedOutcome outcome
    )
    {
        var created = filed.Where(item => item.Created).Select(item => item.Proposal.Id).ToArray();
        var merged = filed.Count(item => !item.Created);
        var text = new StringBuilder(title).Append(": ");
        text.Append(
            created.Length == 0
                ? "no new proposals"
                : $"{created.Length} new proposal(s): {string.Join(", ", created)}"
        );
        if (merged > 0)
            text.Append($"; {merged} matched an existing proposal");
        text.Append('.');
        if (created.Length == 0 && outcome.Answer?.None is { } none)
            text.Append(' ').Append(none);
        if (outcome.Failure is { } failure)
            text.Append(" Invalid proposals were dropped: ")
                .Append(failure.ReplaceLineEndings(" ")[..Math.Min(400, failure.Length)]);
        return text.ToString();
    }

    private async Task StopRunsAsync()
    {
        stopping.Cancel();
        var pending = tasks.Keys.ToList();
        if (scheduler is not null)
            pending.Add(scheduler);
        try
        {
            await Task.WhenAll(pending);
        }
        catch (Exception) { }
        stopping.Dispose();
        slots.Dispose();
    }

    internal void CancelRuns() => stopping.Cancel();
}
