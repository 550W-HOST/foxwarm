using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Sessions;

namespace Foxwarm.Proposals;

// The reviewed range of a Session: raw message seqs, optionally named by one block.
internal sealed record ReviewRange(long First, long Last, long? Block)
{
    internal string Locator =>
        Block is { } id ? $"B#{id} (msg#{First}-{Last})" : $"msg#{First}-{Last}";
}

// Manual `/review`: a read-only review of a range of the Session's own history, run as a
// detached job of that Session (D-proposals-review-job).
internal sealed partial class ProposalService
{
    internal const int MaxReviewProposals = 3;

    [GeneratedRegex(@"^msg#(\d+)(?:-#?(\d+))?$")]
    private static partial Regex MessageLocator();

    [GeneratedRegex(@"^B#(\d+)$")]
    private static partial Regex BlockLocator();

    // The range a review covers: the explicit locator, else everything after the Session's
    // review watermark. Null when nothing is new.
    internal ReviewRange? ResolveRange(SessionOwner owner, string? locator)
    {
        var snapshot = owner.Entry.Snapshot();
        var last = snapshot.NextMessageSeq - 1;
        if (locator is null)
        {
            var first = (Store.ReviewedThrough(owner.Id) ?? 0) + 1;
            return first > last ? null : new ReviewRange(first, last, null);
        }
        locator = locator.Trim();
        if (MessageLocator().Match(locator) is { Success: true } message)
        {
            var first = long.Parse(message.Groups[1].Value);
            var end = message.Groups[2].Success ? long.Parse(message.Groups[2].Value) : first;
            if (first < 1 || end < first || end > last)
                throw new InvalidDataException(
                    $"Range {locator} is outside this Session's messages (msg#1-{last})."
                );
            return new ReviewRange(first, end, null);
        }
        if (BlockLocator().Match(locator) is { Success: true } block)
        {
            var id = long.Parse(block.Groups[1].Value);
            var record =
                owner.Archive.ReadEffectiveBlocksRange(id, id).FirstOrDefault()
                ?? throw new InvalidDataException($"Block B#{id} was not found in this Session.");
            return new ReviewRange(record.RawStartSeq, record.RawEndSeq, id);
        }
        throw new InvalidDataException(
            "Give the range as msg#<first>-<last>, msg#<seq> or B#<id>."
        );
    }

    // Starts a review of `owner` in the background; `report` gets the outcome.
    internal string StartReview(SessionOwner owner, string? locator, Func<string, Task>? report)
    {
        if (!Settings(owner.Agent).Enabled)
            throw new InvalidDataException(
                $"Review is off for `{owner.Agent}`. Turn it on with `/proposals settings --agent-name {owner.Agent} --review on`."
            );
        var range =
            ResolveRange(owner, locator)
            ?? throw new InvalidDataException(
                $"Nothing new to review since msg#{Store.ReviewedThrough(owner.Id)}; give a range to review it again."
            );
        if (!TryStart(owner.Id, token => RunReviewAsync(owner, range, token), report))
            throw new InvalidDataException("A review of this Session is already running.");
        return range.Locator;
    }

    internal async Task<string> RunReviewAsync(
        SessionOwner owner,
        ReviewRange range,
        CancellationToken token
    )
    {
        var run = Store.StartRun("review", owner.Agent, owner.Id);
        try
        {
            var snapshot = owner.Entry.Snapshot();
            var history = snapshot.History.ToArray();
            var visible = history
                .Select(message => message.Sequence)
                .OfType<long>()
                .DefaultIfEmpty(long.MaxValue)
                .Min();
            var blocks = new StringBuilder();
            foreach (var message in history)
            {
                if (message.ToJson()["__meta"]?["contextBlock"] is not JsonObject block)
                    continue;
                var start = CompactCandidateBuilder.Number(block["rawStartSeq"]) ?? 0;
                var end = CompactCandidateBuilder.Number(block["rawEndSeq"]) ?? 0;
                if (end < range.First || start > range.Last)
                    continue;
                blocks
                    .Append($"- B#{block["id"]} (msg#{start}-{end})")
                    .Append(
                        CompactCandidateBuilder.Number(block["frictionScore"]) is long score
                            ? $": {score}"
                            : ": unscored"
                    )
                    .Append('\n');
            }
            var inRange = history.Where(message =>
                message.Sequence is long seq && seq >= range.First && seq <= range.Last
            );
            var skills = string.Join(", ", SessionCompactor.CompactedSkillNames(inRange));
            // Raw rows before the oldest one still in active history were summarized.
            var archivedNote =
                range.First < visible
                    ? $"Part of this range is summarized in your active history. Read the raw messages you need with `ctl history recall msg#<first>-<last>`, about 40 messages around the friction at most."
                    : null;
            var chain = manager.AgentMetadata.InheritanceChain(owner.Agent);
            // Files are checked, compared and recorded from here, also when the Session moves.
            var node = SessionManager.ResolveExecutionNode(snapshot.AuthorityEnvelope);
            var cwd = SessionWait.Text(snapshot.AuthorityEnvelope["cwd"]);
            var instruction = ReviewPrompts.Review(
                range.Locator,
                chain,
                archivedNote,
                blocks.ToString().TrimEnd(),
                skills,
                Targets.NestedMemoryFiles(chain),
                PriorProposals(Family(owner.Agent))
            );
            var last = snapshot.NextMessageSeq - 1;
            var nextBlock = (long)(
                SessionWait.Number(snapshot.AuthorityEnvelope["nextBlockId"]) ?? 1
            );
            var targets = chain.ToHashSet(StringComparer.Ordinal);
            targets.Add(ProposalTargets.Framework);
            targets.Add(Skills.SharedDirectory);
            var validator = new ProposalValidator
            {
                Targets = Targets,
                MaxProposals = MaxReviewProposals,
                TargetAgents = targets,
                DefaultAgent = owner.Agent,
                CheckEvidence = locator => CheckLocator(locator, last, nextBlock),
                Session = new(
                    owner.Archive,
                    history.Select(message => message.ToJson()),
                    range,
                    SessionManager.PresentedNode(node, manager.Capabilities.MasterNode),
                    cwd
                ),
            };
            var outcome = await RunValidatedAsync(
                owner,
                instruction,
                "review",
                validator,
                token,
                new(node, cwd)
            );
            var filed = FileAll(outcome.Answer, "review", owner.Agent, owner.Id, run.Id);
            if (outcome.Failure is null)
                Store.SetReviewedThrough(owner.Id, range.Last);
            var summary = Summary($"Review of {owner.Id} {range.Locator}", filed, outcome);
            Store.FinishRun(
                run.Id,
                outcome.Failure is null ? "done"
                    : filed.Count > 0 ? "partial"
                    : "failed",
                summary,
                filed.Count(item => item.Created),
                new(outcome.Reason, filed.Count(item => !item.Created), Diagnostic: outcome.Failure)
            );
            return summary;
        }
        catch (OperationCanceledException)
        {
            Store.FinishRun(run.Id, "cancelled", null, 0, new("cancelled"));
            throw;
        }
        catch (Exception error)
        {
            Store.FinishRun(
                run.Id,
                "failed",
                error.Message,
                0,
                new("failed", Diagnostic: error.Message)
            );
            throw;
        }
    }

    internal static (long First, long Last)? MessageSpan(string locator) =>
        MessageLocator().Match(locator) is { Success: true } match
            ? (
                long.Parse(match.Groups[1].Value),
                long.Parse(match.Groups[match.Groups[2].Success ? 2 : 1].Value)
            )
            : null;

    internal static long? BlockId(string locator) =>
        BlockLocator().Match(locator) is { Success: true } match
            ? long.Parse(match.Groups[1].Value)
            : null;

    private static string? CheckLocator(string locator, long lastSeq, long nextBlock)
    {
        if (MessageLocator().Match(locator) is { Success: true } message)
        {
            var first = long.Parse(message.Groups[1].Value);
            var end = message.Groups[2].Success ? long.Parse(message.Groups[2].Value) : first;
            return first >= 1 && end >= first && end <= lastSeq
                ? null
                : $"{locator} is outside this Session's messages (msg#1-{lastSeq}).";
        }
        if (BlockLocator().Match(locator) is { Success: true } block)
            return long.Parse(block.Groups[1].Value) is var id && id >= 1 && id < nextBlock
                ? null
                : $"{locator} is not a block of this Session.";
        return $"{locator} is not a locator; use msg#<seq>, msg#<first>-<last> or B#<id>.";
    }
}
