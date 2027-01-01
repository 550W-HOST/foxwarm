using System.Text;
using Foxwarm.Proposals;
using Foxwarm.Sessions;

namespace Foxwarm;

// `/proposals`: the person's side of memory and skill proposals. Decisions are administrator
// actions, applied by Main through the memory tools' target resolution and atomic writes.
internal sealed partial class MessageRouter
{
    private ProposalService Proposals => runtime.Manager.Proposals;

    private static string Actor(UserCommand command) =>
        command.Source.Type
        + ":"
        + (command.Source.Username ?? command.Source.Sender ?? command.Source.Conversation);

    private async Task<string> ProposalAgentAsync(UserCommand command)
    {
        var agent = command.Text("agentName") ?? (await command.CurrentAsync())?.Agent ?? "main";
        if (!runtime.Manager.AgentMetadata.Exists(agent))
            throw new UserCommandException($"❌ Agent `{agent}` does not exist.");
        return agent;
    }

    private async Task ProposalsListAsync(UserCommand command)
    {
        var agent = await ProposalAgentAsync(command);
        var status = command.Text("status") ?? ProposalStatuses.Open;
        var list = Proposals.List(agent, status);
        if (list.Count == 0)
        {
            await command.Reply(
                $"No {(status == "all" ? "" : status + " ")}proposals for `{agent}`."
            );
            return;
        }
        var text = new StringBuilder(
            $"📋 *Proposals for {agent}* ({(status == "all" ? "all" : status)}, {list.Count})\n\n"
        );
        foreach (var proposal in list)
        {
            var rule = proposal.Draft.Rule.ReplaceLineEndings(" ");
            text.Append($"`{proposal.Id}` [{proposal.Draft.Kind}] ")
                .Append(ProposalValidator.Describe(proposal.Draft.Kind, proposal.Draft.Target));
            if (status == "all")
                text.Append($" ({proposal.Status})");
            text.Append("\n  ")
                .Append(rule.Length <= 200 ? rule : rule[..197] + "...")
                .Append('\n');
        }
        text.Append("\nShow one with `/proposals show <id>`.");
        await command.Reply(text.ToString());
    }

    private async Task ProposalsShowAsync(UserCommand command)
    {
        var id = command.Text("proposalId")!;
        var proposal =
            Proposals.Store.Get(id)
            ?? throw new UserCommandException($"❌ Proposal `{id}` not found.");
        await command.Reply(FormatProposal(proposal));
    }

    private string FormatProposal(Proposal proposal)
    {
        var draft = proposal.Draft;
        var text = new StringBuilder();
        text.Append($"📋 *{proposal.Id}* — {proposal.Status}\n");
        text.Append(
            $"Kind: {draft.Kind} · Target: {ProposalValidator.Describe(draft.Kind, draft.Target)}\n"
        );
        if (draft.Kind != "note")
            text.Append("Reaches: ").Append(string.Join(", ", Reaches(draft))).Append('\n');
        text.Append("From: ")
            .Append(proposal.Source == "facts" ? "fact promotion" : proposal.Source)
            .Append(" in ")
            .Append(proposal.SourceSessionId ?? proposal.SourceAgent);
        if (draft.Confidence is { } confidence)
            text.Append($" · confidence {confidence}");
        text.Append('\n');
        text.Append("Rule: ").Append(draft.Rule).Append('\n');
        text.Append("Why: ").Append(draft.Reason).Append('\n');
        if (draft.Basis is { } basis)
        {
            text.Append("Basis: ")
                .Append(
                    basis switch
                    {
                        ProposalBasis.Repeated => "happened more than once",
                        ProposalBasis.Stated => "stated by the user",
                        ProposalBasis.Wrong => "existing text is wrong",
                        _ => basis,
                    }
                );
            if (draft.Quote is { } quote)
                text.Append(" — “").Append(quote).Append('”');
            text.Append('\n');
        }
        text.Append("Evidence: ").Append(string.Join(", ", draft.Evidence)).Append('\n');
        if (proposal.Occurrences is { Count: > 0 } occurrences)
            text.Append($"Proposed again {occurrences.Count} time(s) since.\n");
        if (draft.Details is { } details)
            text.Append("Details:\n").Append(details).Append('\n');
        if (draft.Kind != "note")
            text.Append(draft.Creates ? "New file:\n" : "Changes:\n")
                .Append("```diff\n")
                .Append(ProposalText.Diff(draft))
                .Append("\n```\n");
        if (proposal.DecidedAt is not null || proposal.DecisionNote is not null)
        {
            text.Append("Decision: ").Append(proposal.Status);
            if (proposal.DecidedBy is { } by)
                text.Append(" by ").Append(by);
            if (proposal.DecisionNote is { } note)
                text.Append(" — ").Append(note);
            if (proposal.Handoff is { } handoff)
                text.Append(
                    $" (Task {SessionWait.Text(handoff["taskId"])} for {SessionWait.Text(handoff["sessionId"])})"
                );
            text.Append('\n');
        }
        if (proposal.Status is ProposalStatuses.Open or ProposalStatuses.Stale)
            text.Append(
                $"\nAccept with `/proposals accept {proposal.Id}`, or reject with `/proposals reject {proposal.Id} <reason>`."
            );
        return text.ToString().TrimEnd();
    }

    private IEnumerable<string> Reaches(ProposalDraft draft) =>
        Proposals.Reaches(draft) ?? ["every Agent"];

    private async Task ProposalsAcceptAsync(UserCommand command)
    {
        var id = command.Text("proposalId")!;
        AcceptResult result;
        try
        {
            result = await Proposals.AcceptAsync(
                id,
                ProposalDecider.Administrator(runtime.Manager, Actor(command)),
                command.Flag("rebase"),
                command.Text("sessionId"),
                command.Text("note")?.Trim() is { Length: > 0 } note ? note : null
            );
        }
        catch (InvalidDataException error)
        {
            throw new UserCommandException("❌ " + error.Message);
        }
        await command.Reply(
            result.Outcome switch
            {
                AcceptOutcome.Applied => $"✅ {id} accepted. {result.Message}",
                AcceptOutcome.HandedOff => $"✅ {id} accepted. {result.Message}",
                AcceptOutcome.NeedsRebase =>
                    $"⚠️ {result.Message} Run `/proposals accept {id} --rebase` to apply it to the current file.",
                _ =>
                    $"⚠️ {id} is stale: {result.Message} Reject it, or wait for a new proposal against the current text.",
            }
        );
    }

    private async Task ProposalsRejectAsync(UserCommand command)
    {
        var id = command.Text("proposalId")!;
        try
        {
            await Proposals.RejectAsync(
                id,
                ProposalDecider.Administrator(runtime.Manager, Actor(command)),
                command.Text("note")
            );
        }
        catch (InvalidDataException error)
        {
            throw new UserCommandException("❌ " + error.Message);
        }
        await command.Reply($"🗑️ {id} rejected. Later reviews see it and won't propose it again.");
    }

    private async Task ProposalsSettingsAsync(UserCommand command)
    {
        var agent = await ProposalAgentAsync(command);
        var review = command.Text("review");
        var facts = command.Text("facts");
        var settings = Proposals.Settings(agent);
        if (review is not null || facts is not null)
        {
            var enabled = review is null ? (bool?)null : review == "on";
            if (facts == "weekly" && !(enabled ?? settings.Enabled))
                throw new UserCommandException(
                    "❌ Weekly fact promotion needs `--review on` for the Agent."
                );
            settings = await Proposals.SetSettingsAsync(
                agent,
                enabled,
                enabled == false ? "off" : facts
            );
        }
        await command.Reply(
            $"⚙️ Review settings for `{agent}`: review {(settings.Enabled ? "on" : "off")}, fact promotion {(settings.WeeklyFacts ? "weekly" : "off")}."
        );
    }

    private async Task ProposalsFactsAsync(UserCommand command)
    {
        var agent = await ProposalAgentAsync(command);
        if (!Proposals.Settings(agent).Enabled)
            throw new UserCommandException(
                $"❌ Review is off for `{agent}`. Turn it on with `/proposals settings --agent-name {agent} --review on`."
            );
        await StartRunAsync(
            command,
            ProposalService.FactKey(agent),
            token => Proposals.RunFactPromotionAsync(agent, token),
            $"🔎 Fact promotion for `{agent}` started. I'll post the result here when it finishes.",
            $"⚠️ Fact promotion for `{agent}` is already running."
        );
    }

    // The outcome is posted after the start reply, even when the run ends at once.
    private async Task StartRunAsync(
        UserCommand command,
        string key,
        Func<CancellationToken, Task<string>> run,
        string started,
        string busy
    )
    {
        var replied = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var admitted = Proposals.TryStart(
            key,
            run,
            async summary =>
            {
                await replied.Task;
                await command.Reply(summary);
            }
        );
        try
        {
            await command.Reply(admitted ? started : busy);
        }
        finally
        {
            replied.TrySetResult();
        }
    }

    private async Task SessionReviewAsync(UserCommand command)
    {
        var owner = await command.TargetAsync();
        var replied = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        string range;
        try
        {
            range = Proposals.StartReview(
                owner,
                command.Text("range"),
                async summary =>
                {
                    await replied.Task;
                    await command.Reply(summary);
                }
            );
        }
        catch (InvalidDataException error)
        {
            replied.TrySetResult();
            throw new UserCommandException("❌ " + error.Message);
        }
        try
        {
            await command.Reply(
                $"🔎 Review of {range} started on the Session's own model. Proposals will be listed in `/proposals list`; I'll post the result here."
            );
        }
        finally
        {
            replied.TrySetResult();
        }
    }
}
