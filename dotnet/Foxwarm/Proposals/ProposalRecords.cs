using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Proposals;

// One fact occurrence: a memory fact of one level-1 block. Hash is the Vector fact identity hash
// (kind and normalized text), so the same wording in two Sessions has one hash.
internal sealed record FactOccurrence(
    string SessionId,
    string Agent,
    long BlockId,
    string Hash,
    string Kind,
    string Text,
    string? Context,
    string AttributedTo,
    long CreatedAt,
    string State = FactStates.Pending,
    string? StateRef = null
);

internal static class FactStates
{
    internal const string Pending = "pending";
    internal const string Promoted = "promoted";
    internal const string Covered = "covered";
    internal const string Dropped = "dropped";
}

// One review or fact-promotion run, as the ledger records it.
internal sealed record ReviewRun(
    string Id,
    string Kind,
    string Agent,
    string? SessionId,
    long StartedAt,
    long? FinishedAt,
    string Status,
    string? Detail,
    int Proposals,
    JsonObject? Outcome = null
);

internal sealed record ReviewOutcome(
    string Reason,
    int Matched = 0,
    int? Reviewed = null,
    int? Pending = null,
    string? Diagnostic = null
)
{
    // The existing text column travels unchanged through hosted import and export.
    internal const string Prefix = "foxwarm-review-v1:";

    internal string Encode(string? detail)
    {
        var data = new JsonObject
        {
            ["reason"] = Reason,
            ["matched"] = Matched,
            ["detail"] = detail,
        };
        if (Reviewed is not null)
            data["reviewed"] = Reviewed;
        if (Pending is not null)
            data["pending"] = Pending;
        if (Diagnostic is not null)
            data["diagnostic"] = Diagnostic;
        return Prefix + data.ToJsonText();
    }
}

internal sealed partial class ProposalStore
{
    internal static JsonObject Serialize(Proposal proposal)
    {
        var draft = proposal.Draft;
        var result = new JsonObject
        {
            ["id"] = proposal.Id,
            ["status"] = proposal.Status,
            ["source"] = proposal.Source,
            ["sourceAgent"] = proposal.SourceAgent,
            ["sourceSessionId"] = proposal.SourceSessionId,
            ["runId"] = proposal.RunId,
            ["kind"] = draft.Kind,
            ["target"] = draft.Target.ToJson(),
            ["rule"] = draft.Rule,
            ["reason"] = draft.Reason,
            ["edits"] = new JsonArray(
                draft.Edits.Select(edit => (JsonNode?)edit.ToJson()).ToArray()
            ),
            ["content"] = draft.Content,
            ["details"] = draft.Details,
            ["confidence"] = draft.Confidence,
            ["basis"] = draft.Basis,
            ["quote"] = draft.Quote,
            ["evidence"] = new JsonArray(draft.Evidence.Select(item => (JsonNode?)item).ToArray()),
            ["baseSha256"] = draft.BaseSha256,
            ["createdAt"] = proposal.CreatedAt,
            ["updatedAt"] = proposal.UpdatedAt,
            ["decidedAt"] = proposal.DecidedAt,
            ["decidedBy"] = proposal.DecidedBy,
            ["decisionNote"] = proposal.DecisionNote,
            ["handoff"] = proposal.Handoff?.DeepClone(),
            ["occurrences"] = new JsonArray(
                (proposal.Occurrences ?? []).Select(item => (JsonNode?)item.DeepClone()).ToArray()
            ),
        };
        if (proposal.AppliedEdits is { } applied)
            result["appliedEdits"] = new JsonArray(
                applied.Select(edit => (JsonNode?)edit.ToJson()).ToArray()
            );
        if (proposal.AppliedContent is { } appliedContent)
            result["appliedContent"] = appliedContent;
        return result;
    }

    internal static Proposal Parse(string payload)
    {
        var value = JsonNode.Parse(payload)!.AsObject();
        string? Text(string key) => SessionWait.Text(value[key]);
        long? Number(string key) => value[key] is JsonValue number ? number.GetValue<long>() : null;
        var draft = new ProposalDraft(
            Text("kind")!,
            ProposalTarget.FromJson(value["target"]!.AsObject()),
            Text("rule") ?? "",
            Text("reason") ?? "",
            Edits(value["edits"] as JsonArray ?? []),
            Text("content"),
            Text("confidence"),
            (value["evidence"] as JsonArray ?? [])
                .Select(SessionWait.Text)
                .OfType<string>()
                .ToArray(),
            Text("baseSha256"),
            Text("details"),
            Text("basis"),
            Text("quote")
        );
        return new Proposal(
            Text("id")!,
            Text("status")!,
            Text("source")!,
            Text("sourceAgent") ?? draft.Target.Agent,
            Text("sourceSessionId"),
            Text("runId"),
            draft,
            Number("createdAt") ?? 0,
            Number("updatedAt") ?? 0,
            Number("decidedAt"),
            Text("decidedBy"),
            Text("decisionNote"),
            value["handoff"] as JsonObject is { } handoff ? (JsonObject)handoff.DeepClone() : null,
            (value["occurrences"] as JsonArray ?? [])
                .OfType<JsonObject>()
                .Select(item => (JsonObject)item.DeepClone())
                .ToArray(),
            value["appliedEdits"] is JsonArray applied ? Edits(applied) : null,
            Text("appliedContent")
        );
    }

    private static ProposalEdit[] Edits(JsonArray value) =>
        value
            .OfType<JsonObject>()
            .Select(edit => new ProposalEdit(
                SessionWait.Text(edit["oldText"]) ?? "",
                SessionWait.Text(edit["newText"]) ?? ""
            ))
            .ToArray();
}
