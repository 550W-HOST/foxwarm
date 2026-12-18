using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.ToolScript;

internal sealed record GrantedToolScript(
    SkillRunGrant Grant,
    SkillRunRequester Requester,
    JsonObject Invocation,
    long Deadline,
    CancellationToken Lifetime,
    Func<CancellationToken, Task> RequireAsync
)
{
    internal JsonObject Record() =>
        new()
        {
            ["grantId"] = Grant.Id,
            ["grant"] = Grant.ToJson(),
            ["requester"] = Requester.ToJson(),
            ["invocation"] = Invocation.DeepClone(),
            ["deadlineAt"] = Deadline,
        };

    internal static bool MayAccess(JsonObject record, SkillRunRequester requester) =>
        record["skillRunGrant"] is JsonObject grant
        && SkillRunRequester.FromJson(grant["requester"]) == requester;

    internal static bool Expired(JsonObject record, long? asOf = null) =>
        record["skillRunGrant"] is JsonObject grant
        && MainToolScript.Number(grant["deadlineAt"], 0)
            <= (asOf ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());

    internal static string? EffectiveStatus(JsonObject record, long? asOf = null)
    {
        var status = SessionWait.Text(record["status"]);
        return status is "waiting" or "running" && Expired(record, asOf) ? "cancelled" : status;
    }

    internal static JsonObject Project(JsonObject record, long? asOf = null)
    {
        const int limit = 12_000; // Keep this projection below the generic output spool threshold.
        var status = EffectiveStatus(record, asOf);
        var result = new JsonObject
        {
            ["runId"] = record["runId"]?.DeepClone(),
            ["status"] = status,
        };
        if (status == "completed")
        {
            var value = record["lastResult"];
            if ((value?.ToJsonString().Length ?? 0) <= limit)
                result["result"] = value?.DeepClone();
            else
            {
                result["status"] = "failed";
                result["error"] = "The skill run result exceeds the output limit.";
            }
        }
        else if (status == "waiting" && record["waiting"] is JsonObject waiting)
        {
            var question = SessionWait.Text(waiting["question"]) ?? "";
            const int questionLimit = limit / 6; // JSON can escape a character as six code units.
            result["question"] =
                question.Length <= questionLimit ? question : question[..questionLimit];
            result["continuationId"] = waiting["continuationId"]?.DeepClone();
            result["waitingReason"] = "agent";
        }
        else if (status is "failed" or "cancelled")
            result["error"] =
                status == "failed" ? "The granted skill run failed."
                : Expired(record, asOf) ? "The skill run grant deadline expired."
                : "The granted skill run was cancelled.";
        return result;
    }
}
