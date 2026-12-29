using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Channels.WebUi;

internal sealed partial class WebUIChannel
{
    // The administrator decides every approval. A scoped identity decides only records whose
    // asking rules all name it; FindRouteAsync has already checked its Session scope.
    private static bool MayDecide(HttpRequest request, JsonObject record) =>
        MayDecide(request.HttpContext.Features.Get<BrowserPrincipal>(), record);

    internal static bool MayDecide(BrowserPrincipal? principal, JsonObject record) =>
        principal switch
        {
            { Administrator: true } => true,
            { Kind: "identity", Id: { } id } => SessionWait.Strings(record["approvers"]).Contains(id),
            _ => false,
        };

    private static JsonObject Decider(HttpRequest request) =>
        request.HttpContext.Features.Get<BrowserPrincipal>() is { Kind: "identity", Id: { } id }
            ? InputSender.Identity(id)
            : InputSender.Administrator();

    // Both the current Session and a subtree project permissions for the requesting browser.
    private void MarkDecidableRequests(HttpRequest request, JsonObject view)
    {
        foreach (var record in (view["questions"] as JsonArray ?? []).OfType<JsonObject>())
            if (SessionQuestions.DesktopAccess(record) is not null)
                record["canDecide"] = request.HttpContext.Features.Get<BrowserPrincipal>() is { Administrator: true };
        foreach (var record in (view["approvals"] as JsonArray ?? []).OfType<JsonObject>())
        {
            record["canDecide"] =
                SessionApprovals.Status(record) == "pending" && MayDecide(request, record);
            if (request.HttpContext.Features.Get<BrowserPrincipal>() is { Administrator: true }
                && SessionApprovals.Status(record) == "pending"
                && SessionWait.Text(view["sessionId"]) is { } id)
            {
                if (sessions.FindCanonical(id)?.ApprovalWaiters.Offer((string)record["id"]!) is { } offer)
                    record["ruleOffer"] = offer.Preview(sessions.Clock.Zone);
                else if (record["rules"] is JsonArray rules && rules.Count + (record["facts"]?["connection"] is null ? 0 : 1) > 1)
                    record["ruleUnavailable"] = "multipleAsks";
            }
        }
    }

    private static IResult NotApprover() =>
        Results.Json(
            new JsonObject
            {
                ["error"] = "You are not an approver for this request.",
                ["code"] = "APPROVAL_NOT_ALLOWED",
            },
            statusCode: 403
        );

    private void RegisterApprovalRoutes(WebApplication app)
    {
        // Setup routes require an administrator. These rules are never writable via set_config.
        app.MapGet("/api/setup/authorization/approval-rules", async (CancellationToken token) =>
            Results.Ok(await sessions.ApprovalRuleListAsync(token)));
        app.MapDelete("/api/setup/authorization/approval-rules/{ruleId}", async (string ruleId) =>
            await sessions.Authorization.ApprovalRules.UpdateAsync(null, rule => (string?)rule["id"] == ruleId)
                ? Results.NoContent() : Results.NotFound());

        // Start optional remote path inspection only when an administrator opens the rule form.
        app.MapGet("/api/sessions/{id}/approvals/{approvalId}/rule-offer", async (string id, string approvalId, HttpRequest request) =>
        {
            if (request.HttpContext.Features.Get<BrowserPrincipal>() is not { Administrator: true })
                return NotApprover();
            var owner = await FindRouteAsync(request, id);
            if (owner?.ApprovalWaiters.Offer(approvalId) is not { } offer)
                return Results.NotFound();
            var resolved = await offer.PreviewPathsAsync();
            return Results.Ok(resolved.Preview(sessions.Clock.Zone));
        });

        // Full arguments of one approval request, including any beyond the stored preview.
        app.MapGet(
            "/api/sessions/{id}/approvals/{approvalId}",
            async (string id, string approvalId, HttpRequest request) =>
            {
                var hosted = await FindRouteAsync(request, id);
                if (hosted is null)
                    return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
                var record = hosted.Entry.WithState(state =>
                    SessionApprovals.Find(state.Meta, approvalId)?.DeepClone() as JsonObject
                );
                if (record is null)
                    return Results.NotFound(new JsonObject { ["error"] = "Approval not found" });
                if (!MayDecide(request, record))
                    return NotApprover();
                var args = hosted.ApprovalWaiters.Args(approvalId) ?? record["args"];
                var response = new JsonObject
                {
                    ["sessionId"] = hosted.Id,
                    ["approval"] = record,
                    ["args"] = args?.DeepClone(),
                };
                if (
                    ApprovalPatch.Describe(
                        SessionWait.Text(record["tool"]?["source"]),
                        SessionWait.Text(record["tool"]?["name"]),
                        args as JsonObject
                    ) is
                    { } patch
                )
                    response["patch"] = patch;
                return Results.Ok(JsonData.WebNode(response));
            }
        );
        app.MapPost(
            "/api/sessions/{id}/approvals/{approvalId}",
            async (string id, string approvalId, HttpRequest request) =>
            {
                var hosted = await FindRouteAsync(request, id);
                if (hosted is null)
                    return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
                if (!sessions.Accepting)
                    return Results.StatusCode(503);
                JsonObject body;
                try
                {
                    body =
                        await JsonNode.ParseAsync(request.Body) as JsonObject
                        ?? throw new InvalidDataException("Decision must be an object.");
                    if (body.Any(pair => pair.Key is not ("decision" or "note" or "rule")))
                        throw new InvalidDataException("Decision accepts only decision, note and rule.");
                    if (body.ContainsKey("rule"))
                    {
                        if (request.HttpContext.Features.Get<BrowserPrincipal>() is not { Administrator: true })
                            return NotApprover();
                        if (body["rule"] is not JsonObject || SessionWait.Text(body["decision"]) != "approve")
                            throw new InvalidDataException("Only an approval may include a rule object.");
                    }
                    if (SessionWait.Text(body["decision"]) is not ("approve" or "reject"))
                        throw new InvalidDataException("decision must be approve or reject.");
                    if (body.ContainsKey("note") && SessionWait.Text(body["note"]) is null)
                        throw new InvalidDataException("note must be a string.");
                }
                catch (JsonException)
                {
                    return Results.BadRequest(new JsonObject { ["error"] = "Invalid JSON" });
                }
                catch (InvalidDataException error)
                {
                    return Results.BadRequest(new JsonObject { ["error"] = error.Message });
                }
                using var use = await UseRouteOwnerAsync(request, id, admitMutation: true);
                if (use is null)
                    return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
                hosted = use.Owner;
                var record = hosted.Entry.WithState(state =>
                    SessionApprovals.Find(state.Meta, approvalId)?.DeepClone() as JsonObject
                );
                if (record is null)
                    return Results.NotFound(new JsonObject { ["error"] = "Approval not found" });
                if (!MayDecide(request, record))
                    return NotApprover();
                JsonObject decided;
                try
                {
                    decided = await sessions.DecideToolApprovalAsync(
                        hosted,
                        approvalId,
                        SessionWait.Text(body["decision"]) == "approve",
                        SessionWait.Text(body["note"]),
                        Decider(request),
                        ruleChoice: body["rule"] as JsonObject,
                        accountId: request.HttpContext.Features.Get<BrowserPrincipal>()?.Id,
                        displayName: request.HttpContext.Features.Get<BrowserPrincipal>()?.DisplayName
                    );
                }
                catch (KeyNotFoundException error)
                {
                    return Results.NotFound(new JsonObject { ["error"] = error.Message });
                }
                catch (ToolApprovalNotAllowedException)
                {
                    return NotApprover();
                }
                catch (ToolApprovalNotPendingException error)
                {
                    return Results.Json(
                        new JsonObject
                        {
                            ["error"] = error.Message,
                            ["code"] = "APPROVAL_NOT_PENDING",
                        },
                        statusCode: 409
                    );
                }
                catch (InvalidDataException error)
                {
                    return Results.BadRequest(new JsonObject { ["error"] = error.Message });
                }
                return Results.Accepted(
                    value: new JsonObject
                    {
                        ["accepted"] = true,
                        ["approvalId"] = approvalId,
                        ["status"] = decided["status"]?.DeepClone(),
                        ["ruleSaved"] = decided["ruleSaved"]?.DeepClone(),
                    }
                );
            }
        );
    }
}
