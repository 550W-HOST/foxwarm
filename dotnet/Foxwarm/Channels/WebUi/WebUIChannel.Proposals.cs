using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Proposals;
using Foxwarm.Sessions;

namespace Foxwarm.Channels.WebUi;

/// <summary>
/// Administrator Proposals routes: the WebUI side of `/proposals` and `/review`. Every
/// operation calls the same ProposalService operation as the commands and the model's
/// `ctl proposals`; there is no second apply path. Scoped browser identities are not on the
/// browser route allowlist and cannot reach them. Review status comes from the run ledger and
/// the in-memory run table, never from Session rows: a review writes nothing to its Session.
/// </summary>
internal sealed partial class WebUIChannel
{
    private const string ProposalActor = "webui:administrator";
    private const int ProposalListLimit = 500;
    private const int ProposalContextLines = 3;
    private const int ReviewRunPage = 20;

    private sealed class ProposalRouteError(int status, string code, string message)
        : Exception(message)
    {
        internal int Status { get; } = status;
        internal string Code { get; } = code;
    }

    private static IResult ProposalFailure(Exception error) =>
        error switch
        {
            ProposalRouteError route => Results.Json(
                new JsonObject { ["code"] = route.Code, ["error"] = route.Message },
                statusCode: route.Status
            ),
            AgentFileConflictException => Results.Json(new JsonObject { ["code"] = "PROPOSAL_FILE_CHANGED", ["error"] = error.Message }, statusCode: 409),
            AgentStoreQuotaException => Results.Json(new JsonObject { ["code"] = "AGENT_STORE_LIMIT", ["error"] = error.Message }, statusCode: 413),
            JsonException => Results.Json(
                new JsonObject
                {
                    ["code"] = "PROPOSAL_INVALID_ARGS",
                    ["error"] = "The request needs a JSON object body.",
                },
                statusCode: 400
            ),
            InvalidDataException or ArgumentException => Results.Json(
                new JsonObject
                {
                    ["code"] = error.Message.Contains(
                        "not found",
                        StringComparison.OrdinalIgnoreCase
                    )
                        ? "PROPOSAL_NOT_FOUND"
                        : "PROPOSAL_INVALID",
                    ["error"] = error.Message,
                },
                statusCode: error.Message.Contains("not found", StringComparison.OrdinalIgnoreCase)
                    ? 404
                    : 400
            ),
            _ => Results.Json(
                new JsonObject
                {
                    ["code"] = "PROPOSAL_FAILED",
                    ["error"] = "The proposal operation could not be completed.",
                },
                statusCode: 500
            ),
        };

    private static async Task<JsonObject> ProposalBody(HttpContext context)
    {
        if (context.Request.ContentLength is 0)
            return [];
        using var reader = new StreamReader(context.Request.Body);
        var text = await reader.ReadToEndAsync();
        if (string.IsNullOrWhiteSpace(text))
            return [];
        return JsonNode.Parse(text) as JsonObject
            ?? throw new ProposalRouteError(
                400,
                "PROPOSAL_INVALID_ARGS",
                "The request needs a JSON object body."
            );
    }

    private static string? ProposalBodyText(JsonObject body, string key)
    {
        if (body[key] is null)
            return null;
        var text =
            SessionWait.Text(body[key])
            ?? throw new ProposalRouteError(
                400,
                "PROPOSAL_INVALID_ARGS",
                $"{key} must be a string."
            );
        text = text.Trim();
        return text.Length == 0 ? null : text;
    }

    private static bool ProposalBodyFlag(JsonObject body, string key) =>
        body[key] switch
        {
            null => false,
            JsonValue value when value.TryGetValue<bool>(out var flag) => flag,
            _ => throw new ProposalRouteError(
                400,
                "PROPOSAL_INVALID_ARGS",
                $"{key} must be a boolean."
            ),
        };

    private string ExistingAgent(string agent) =>
        sessions.AgentMetadata.Exists(agent)
            ? agent
            : throw new ProposalRouteError(
                404,
                "AGENT_NOT_FOUND",
                $"Agent `{agent}` does not exist."
            );

    private static JsonObject ProposalRow(Proposal proposal)
    {
        var row = ProposalStore.Serialize(proposal);
        row["targetAgent"] = proposal.TargetAgent;
        row["targetLabel"] = ProposalValidator.Describe(proposal.Draft.Kind, proposal.Draft.Target);
        row["edited"] = proposal.Edited;
        row["creates"] = proposal.Draft.Creates;
        return row;
    }

    private static JsonObject RunRow(ReviewRun run, IReadOnlyList<Proposal>? produced = null)
    {
        var row = new JsonObject
        {
            ["id"] = run.Id,
            ["kind"] = run.Kind,
            ["agent"] = run.Agent,
            ["sessionId"] = run.SessionId,
            ["startedAt"] = run.StartedAt,
            ["finishedAt"] = run.FinishedAt,
            ["status"] = run.Status,
            ["detail"] = run.Detail,
            ["outcome"] = run.Outcome?.DeepClone(),
            ["proposals"] = run.Proposals,
        };
        if (produced is not null)
            row["proposalIds"] = new JsonArray(
                produced
                    .Where(proposal => proposal.RunId == run.Id)
                    .Select(proposal => (JsonNode?)proposal.Id)
                    .ToArray()
            );
        return row;
    }

    private JsonObject AgentReviewRow(string agent)
    {
        var settings = sessions.Proposals.Settings(agent);
        return new JsonObject
        {
            ["name"] = agent,
            ["review"] = settings.Enabled,
            ["facts"] = settings.WeeklyFacts ? "weekly" : "off",
            ["factsRunning"] = sessions.Proposals.IsRunning(ProposalService.FactKey(agent)),
        };
    }

    // Three lines of the current file around each replacement, so a change reads in place and
    // a rebased one shows the file as it is now.
    private static JsonArray EditContexts(string? current, IReadOnlyList<ProposalEdit> edits)
    {
        var result = new JsonArray();
        foreach (var edit in edits)
        {
            var row = edit.ToJson();
            var index = current is null
                ? -1
                : current.IndexOf(edit.OldText, StringComparison.Ordinal);
            if (current is not null && index >= 0)
            {
                static int LineStart(string text, int position)
                {
                    while (position > 0 && text[position - 1] != '\n')
                        position--;
                    return position;
                }
                var start = LineStart(current, index);
                for (var line = 0; line < ProposalContextLines && start > 0; line++)
                    start = LineStart(current, start - 1);
                var end = index + edit.OldText.Length;
                var stop = end;
                // The rest of the edit's last line, then the lines after it.
                var remaining =
                    stop > 0 && current[stop - 1] == '\n'
                        ? ProposalContextLines
                        : ProposalContextLines + 1;
                while (remaining-- > 0 && stop < current.Length)
                {
                    var newline = current.IndexOf('\n', stop);
                    stop = newline < 0 ? current.Length : newline + 1;
                }
                row["before"] = current[start..index];
                row["after"] = current[end..stop];
            }
            result.Add(row);
        }
        return result;
    }

    [GeneratedRegex(@"^msg#(\d+)(?:-#?(\d+))?$")]
    private static partial Regex ProposalMessageLocator();

    [GeneratedRegex(@"^B#(\d+)$")]
    private static partial Regex ProposalBlockLocator();

    // The first raw message a block summarizes, so a block opens where it starts. Null when the
    // Archive has no such block.
    private long? BlockStart(string? sessionId, long blockId)
    {
        if (sessionId is null)
            return null;
        try
        {
            return sessions
                .ArchiveReader(sessionId)
                .ReadEffectiveBlocksRange(blockId, blockId)
                .FirstOrDefault()
                ?.RawStartSeq;
        }
        catch (Exception error) when (error is not OperationCanceledException)
        {
            return null;
        }
    }

    // Each evidence locator with where it can be opened: a message or block of the Session it
    // came from, or the Sessions and blocks a fact was recorded in.
    private JsonArray EvidenceRows(Proposal proposal)
    {
        var result = new JsonArray();
        void Add(string locator, string? sessionId, bool occurrence)
        {
            var row = new JsonObject { ["locator"] = locator, ["sessionId"] = sessionId };
            if (occurrence)
                row["occurrence"] = true;
            if (ProposalMessageLocator().Match(locator) is { Success: true } message)
                row["seq"] = long.Parse(message.Groups[1].Value);
            else if (ProposalBlockLocator().Match(locator) is { Success: true } block)
            {
                var blockId = long.Parse(block.Groups[1].Value);
                row["blockId"] = blockId;
                row["seq"] = BlockStart(sessionId, blockId);
            }
            else if (locator.StartsWith("fact:", StringComparison.Ordinal))
                row["facts"] = new JsonArray(
                    sessions
                        .Proposals.Store.FactSources(locator[5..])
                        .Select(fact =>
                            (JsonNode?)
                                new JsonObject
                                {
                                    ["sessionId"] = fact.SessionId,
                                    ["blockId"] = fact.BlockId,
                                    ["seq"] = BlockStart(fact.SessionId, fact.BlockId),
                                    ["kind"] = fact.Kind,
                                    ["text"] = fact.Text,
                                }
                        )
                        .ToArray()
                );
            result.Add(row);
        }
        foreach (var locator in proposal.Draft.Evidence)
            Add(locator, proposal.SourceSessionId, false);
        foreach (var occurrence in proposal.Occurrences ?? [])
        foreach (
            var locator in (occurrence["evidence"] as JsonArray ?? []).Select(SessionWait.Text)
        )
            if (locator is not null)
                Add(locator, SessionWait.Text(occurrence["sessionId"]), true);
        return result;
    }

    private async Task<JsonObject> ProposalDetail(Proposal proposal)
    {
        var service = sessions.Proposals;
        var detail = new JsonObject { ["proposal"] = ProposalRow(proposal) };
        detail["reaches"] = service.Reaches(proposal.Draft) is { } reaches
            ? new JsonArray(reaches.Select(agent => (JsonNode?)agent).ToArray())
            : null;
        detail["evidence"] = EvidenceRows(proposal);
        try
        {
            var preview = await service.PreviewAsync(proposal);
            detail["preview"] = new JsonObject
            {
                ["state"] = preview.State,
                ["message"] = preview.Message,
                // A decided proposal shows its edits as proposed; the file now holds the result.
                ["edits"] = EditContexts(
                    preview.State == PreviewStates.Decided ? null : preview.Current,
                    preview.Edits
                ),
                ["content"] = preview.Content,
            };
        }
        catch (InvalidDataException error)
        {
            detail["preview"] = new JsonObject
            {
                ["state"] = PreviewStates.Stale,
                ["message"] = error.Message,
                ["edits"] = new JsonArray(),
            };
        }
        return detail;
    }

    // The route's Session, decoded from the raw path as the other Session routes do (an ID
    // contains a slash), then resolved to its canonical ID.
    private async Task<string> CanonicalSessionAsync(HttpRequest request)
    {
        try
        {
            return await CatalogRouteAsync(request) ?? throw new InvalidDataException("not found");
        }
        catch (Exception error) when (error is not OperationCanceledException)
        {
            throw new ProposalRouteError(
                404,
                "SESSION_NOT_FOUND",
                $"Session `{RouteIdentity(request)}` not found."
            );
        }
    }

    private JsonObject ReviewStatus(string sessionId)
    {
        var service = sessions.Proposals;
        var agent = SessionIdentity.Agent(sessionId);
        var runs = service.Store.Runs(null, sessionId, "review", 5);
        var produced = service.Store.ByRuns(runs.Select(run => run.Id));
        return new JsonObject
        {
            ["sessionId"] = sessionId,
            ["agent"] = agent,
            ["review"] = service.Settings(agent).Enabled,
            ["running"] = service.IsRunning(sessionId),
            ["reviewedThrough"] = service.Store.ReviewedThrough(sessionId),
            ["runs"] = new JsonArray(
                runs.Select(run => (JsonNode?)RunRow(run, produced)).ToArray()
            ),
        };
    }

    private ReviewProcess ReviewProcess => new(sessions.Journal, sessions.Proposals.Store.Clock);

    private ReviewRun ExistingRun(string id) =>
        sessions.Proposals.Store.Run(id)
        ?? throw new ProposalRouteError(404, "RUN_NOT_FOUND", $"Run `{id}` not found.");

    private static int ProcessPosition(HttpRequest request, string name) =>
        request.Query[name].ToString() is not { Length: > 0 } text ? 0
        : int.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out var value) ? value
        : throw new ProposalRouteError(
            400,
            "PROPOSAL_INVALID_ARGS",
            $"{name} must be a non-negative integer."
        );

    private static ProposalRouteError NoProcess() =>
        new(404, "PROCESS_NOT_FOUND", "This part of the run was not found.");

    // Runs and how each one went, for the administrator only like every Proposals route: the
    // process quotes whole memory files and other Sessions.
    private void RegisterReviewRunRoutes(WebApplication app)
    {
        app.MapGet(
            "/api/proposals/runs",
            (HttpRequest request) =>
            {
                try
                {
                    var service = sessions.Proposals;
                    var kind = request.Query["kind"].ToString();
                    if (kind is not ("" or "review" or "facts"))
                        throw new ProposalRouteError(
                            400,
                            "PROPOSAL_INVALID_ARGS",
                            "kind must be review or facts."
                        );
                    long? before = null;
                    if (request.Query["before"].ToString() is { Length: > 0 } text)
                        before = long.TryParse(
                            text,
                            NumberStyles.None,
                            CultureInfo.InvariantCulture,
                            out var at
                        )
                            ? at
                            : throw new ProposalRouteError(
                                400,
                                "PROPOSAL_INVALID_ARGS",
                                "before must be a time in milliseconds."
                            );
                    var agent = request.Query["agent"].ToString();
                    var runs = service.Store.Runs(
                        agent.Length == 0 ? null : ExistingAgent(agent),
                        null,
                        kind.Length == 0 ? null : kind,
                        ReviewRunPage + 1,
                        before
                    );
                    var shown = runs.Take(ReviewRunPage).ToArray();
                    var produced = service.Store.ByRuns(shown.Select(run => run.Id));
                    return Results.Json(
                        new JsonObject
                        {
                            ["runs"] = new JsonArray(
                                shown.Select(run => (JsonNode?)RunRow(run, produced)).ToArray()
                            ),
                            ["more"] = runs.Count > shown.Length,
                        }
                    );
                }
                catch (Exception error)
                {
                    return ProposalFailure(error);
                }
            }
        );
        app.MapGet(
            "/api/proposals/runs/{id}",
            async (HttpContext context, string id) =>
            {
                try
                {
                    var run = ExistingRun(id);
                    var produced = sessions.Proposals.Store.ByRuns([id]);
                    var row = RunRow(run, produced);
                    row["produced"] = new JsonArray(
                        produced
                            .Select(proposal =>
                                (JsonNode?)
                                    new JsonObject
                                    {
                                        ["id"] = proposal.Id,
                                        ["rule"] = proposal.Draft.Rule,
                                        ["status"] = proposal.Status,
                                        ["kind"] = proposal.Draft.Kind,
                                    }
                            )
                            .ToArray()
                    );
                    row["process"] = await ReviewProcess.OverviewAsync(run, context.RequestAborted);
                    return Results.Json(row);
                }
                catch (Exception error)
                {
                    return ProposalFailure(error);
                }
            }
        );
        app.MapGet(
            "/api/proposals/runs/{id}/batches/{index:int:min(0)}",
            async (HttpContext context, string id, int index) =>
            {
                try
                {
                    var page =
                        await ReviewProcess.BatchAsync(
                            ExistingRun(id),
                            index,
                            ProcessPosition(context.Request, "after"),
                            context.RequestAborted
                        ) ?? throw NoProcess();
                    await sessions.Images.ExternalizeTreeAsync(
                        page,
                        strict: false,
                        context.RequestAborted
                    );
                    return Results.Json(page);
                }
                catch (Exception error)
                {
                    return ProposalFailure(error);
                }
            }
        );
        app.MapGet(
            "/api/proposals/runs/{id}/batches/{index:int:min(0)}/text",
            async (HttpContext context, string id, int index) =>
            {
                try
                {
                    return Results.Json(
                        await ReviewProcess.TextAsync(
                            ExistingRun(id),
                            index,
                            context.Request.Query["part"].ToString(),
                            ProcessPosition(context.Request, "offset"),
                            context.RequestAborted
                        ) ?? throw NoProcess()
                    );
                }
                catch (Exception error)
                {
                    return ProposalFailure(error);
                }
            }
        );
    }

    private void RegisterProposalRoutes(WebApplication app)
    {
        RegisterReviewRunRoutes(app);
        // The installation-wide state every administrator page shows: the open count for the
        // navigation entry and the Sessions with a running review for their review bars. One read
        // serves both, so opening a Session adds no request.
        app.MapGet(
            "/api/proposals/summary",
            () =>
            {
                try
                {
                    var service = sessions.Proposals;
                    return Results.Json(
                        new JsonObject
                        {
                            ["openCount"] = service.Store.Count(ProposalStatuses.Open),
                            ["reviewing"] = new JsonArray(
                                service.RunningReviews().Select(id => (JsonNode?)id).ToArray()
                            ),
                        }
                    );
                }
                catch (Exception error)
                {
                    return ProposalFailure(error);
                }
            }
        );

        app.MapGet(
            "/api/proposals",
            (HttpRequest request) =>
            {
                try
                {
                    var service = sessions.Proposals;
                    var status = request.Query["status"].ToString() is { Length: > 0 } requested
                        ? requested
                        : ProposalStatuses.Open;
                    if (status != "all" && !ProposalStatuses.All.Contains(status))
                        throw new ProposalRouteError(
                            400,
                            "PROPOSAL_INVALID_ARGS",
                            "status must be open, accepted, rejected, stale or all."
                        );
                    var agent = request.Query["agent"].ToString() is { Length: > 0 } named
                        ? ExistingAgent(named)
                        : null;
                    var list = service.List(agent, status, ProposalListLimit);
                    var open = service.Store.List(null, [ProposalStatuses.Open], 5000);
                    return Results.Json(
                        new JsonObject
                        {
                            ["proposals"] = new JsonArray(
                                list.Select(item => (JsonNode?)ProposalRow(item)).ToArray()
                            ),
                            ["openCount"] = open.Count,
                            ["agents"] = new JsonArray(
                                sessions
                                    .Agents()
                                    .Select(name =>
                                    {
                                        var row = AgentReviewRow(name);
                                        row["open"] = open.Count(item => item.TargetAgent == name);
                                        return (JsonNode?)row;
                                    })
                                    .ToArray()
                            ),
                        }
                    );
                }
                catch (Exception error)
                {
                    return ProposalFailure(error);
                }
            }
        );

        app.MapGet(
            "/api/proposals/{id}",
            async (string id) =>
            {
                try
                {
                    var proposal =
                        sessions.Proposals.Store.Get(id)
                        ?? throw new ProposalRouteError(
                            404,
                            "PROPOSAL_NOT_FOUND",
                            $"Proposal `{id}` not found."
                        );
                    return Results.Json(await ProposalDetail(proposal));
                }
                catch (Exception error)
                {
                    return ProposalFailure(error);
                }
            }
        );

        app.MapPost(
            "/api/proposals/{id}/accept",
            async (HttpContext context, string id) =>
            {
                try
                {
                    var body = await ProposalBody(context);
                    IReadOnlyList<ProposalEdit>? edits = null;
                    if (body["edits"] is JsonArray editValues)
                        edits = editValues
                            .Select(item =>
                                item is JsonObject pair
                                && SessionWait.Text(pair["oldText"]) is { } oldText
                                && SessionWait.Text(pair["newText"]) is { } newText
                                    ? new ProposalEdit(oldText, newText)
                                    : throw new ProposalRouteError(
                                        400,
                                        "PROPOSAL_INVALID_ARGS",
                                        "Each edit needs oldText and newText."
                                    )
                            )
                            .ToArray();
                    else if (body["edits"] is not null)
                        throw new ProposalRouteError(
                            400,
                            "PROPOSAL_INVALID_ARGS",
                            "edits must be an array."
                        );
                    var content = body["content"] is null
                        ? null
                        : SessionWait.Text(body["content"])
                            ?? throw new ProposalRouteError(
                                400,
                                "PROPOSAL_INVALID_ARGS",
                                "content must be a string."
                            );
                    var result = await sessions.Proposals.AcceptAsync(
                        id,
                        ProposalDecider.Administrator(sessions, ProposalActor),
                        ProposalBodyFlag(body, "rebase"),
                        ProposalBodyText(body, "sessionId"),
                        ProposalBodyText(body, "note"),
                        edits,
                        content
                    );
                    return Results.Json(
                        new JsonObject
                        {
                            ["outcome"] = result.Outcome switch
                            {
                                AcceptOutcome.Applied => "applied",
                                AcceptOutcome.HandedOff => "handed-off",
                                AcceptOutcome.NeedsRebase => "needs-rebase",
                                _ => "stale",
                            },
                            ["message"] = result.Message,
                            ["proposal"] = ProposalRow(result.Proposal),
                        }
                    );
                }
                catch (Exception error)
                {
                    return ProposalFailure(error);
                }
            }
        );

        app.MapPost(
            "/api/proposals/{id}/reject",
            async (HttpContext context, string id) =>
            {
                try
                {
                    var body = await ProposalBody(context);
                    var rejected = await sessions.Proposals.RejectAsync(
                        id,
                        ProposalDecider.Administrator(sessions, ProposalActor),
                        ProposalBodyText(body, "note")
                    );
                    return Results.Json(new JsonObject { ["proposal"] = ProposalRow(rejected) });
                }
                catch (Exception error)
                {
                    return ProposalFailure(error);
                }
            }
        );

        app.MapGet(
            "/api/proposals/agents/{agent}",
            (string agent) =>
            {
                try
                {
                    var service = sessions.Proposals;
                    ExistingAgent(agent);
                    var runs = service.Store.Runs(agent, null, null, 20);
                    var row = AgentReviewRow(agent);
                    row["family"] = new JsonArray(
                        service.Family(agent).Select(name => (JsonNode?)name).ToArray()
                    );
                    var produced = service.Store.ByRuns(runs.Select(item => item.Id));
                    row["runs"] = new JsonArray(
                        runs.Select(run => (JsonNode?)RunRow(run, produced)).ToArray()
                    );
                    return Results.Json(row);
                }
                catch (Exception error)
                {
                    return ProposalFailure(error);
                }
            }
        );

        app.MapMethods(
            "/api/proposals/agents/{agent}/settings",
            ["PUT"],
            async (HttpContext context, string agent) =>
            {
                try
                {
                    ExistingAgent(agent);
                    var body = await ProposalBody(context);
                    bool? review = body["review"] is null ? null : ProposalBodyFlag(body, "review");
                    var facts = ProposalBodyText(body, "facts");
                    if (facts is not (null or "weekly" or "off"))
                        throw new ProposalRouteError(
                            400,
                            "PROPOSAL_INVALID_ARGS",
                            "facts must be weekly or off."
                        );
                    var service = sessions.Proposals;
                    // Turning review off stops the weekly run too, as `/proposals settings` does.
                    if (facts == "weekly" && !(review ?? service.Settings(agent).Enabled))
                        throw new ProposalRouteError(
                            400,
                            "PROPOSAL_INVALID_ARGS",
                            "Weekly fact promotion needs review on."
                        );
                    await service.SetSettingsAsync(agent, review, review == false ? "off" : facts);
                    return Results.Json(AgentReviewRow(agent));
                }
                catch (Exception error)
                {
                    return ProposalFailure(error);
                }
            }
        );

        app.MapPost(
            "/api/proposals/agents/{agent}/facts",
            (string agent) =>
            {
                try
                {
                    var service = sessions.Proposals;
                    ExistingAgent(agent);
                    if (!service.Settings(agent).Enabled)
                        throw new ProposalRouteError(
                            409,
                            "REVIEW_OFF",
                            $"Review is off for `{agent}`."
                        );
                    var started = service.TryStart(
                        ProposalService.FactKey(agent),
                        token => service.RunFactPromotionAsync(agent, token),
                        null
                    );
                    return Results.Json(new JsonObject { ["started"] = started });
                }
                catch (Exception error)
                {
                    return ProposalFailure(error);
                }
            }
        );

        app.MapPost(
            "/api/proposals/agents/{agent}/facts/cancel",
            (string agent) =>
            {
                try
                {
                    ExistingAgent(agent);
                    return Results.Json(
                        new JsonObject
                        {
                            ["cancelled"] = sessions.Proposals.Cancel(
                                ProposalService.FactKey(agent)
                            ),
                        }
                    );
                }
                catch (Exception error)
                {
                    return ProposalFailure(error);
                }
            }
        );

        app.MapGet(
            "/api/sessions/{id}/review",
            async (HttpRequest request) =>
            {
                try
                {
                    return Results.Json(ReviewStatus(await CanonicalSessionAsync(request)));
                }
                catch (Exception error)
                {
                    return ProposalFailure(error);
                }
            }
        );

        app.MapPost(
            "/api/sessions/{id}/review",
            async (HttpContext context) =>
            {
                try
                {
                    var canonical = await CanonicalSessionAsync(context.Request);
                    var body = await ProposalBody(context);
                    var service = sessions.Proposals;
                    if (!service.Settings(SessionIdentity.Agent(canonical)).Enabled)
                        throw new ProposalRouteError(
                            409,
                            "REVIEW_OFF",
                            $"Review is off for `{SessionIdentity.Agent(canonical)}`."
                        );
                    if (service.IsRunning(canonical))
                        throw new ProposalRouteError(
                            409,
                            "REVIEW_RUNNING",
                            "A review of this Session is already running."
                        );
                    var owner =
                        await sessions.GetExistingAsync(canonical)
                        ?? throw new ProposalRouteError(
                            404,
                            "SESSION_NOT_FOUND",
                            $"Session `{canonical}` not found."
                        );
                    string range;
                    try
                    {
                        range = service.StartReview(owner, ProposalBodyText(body, "range"), null);
                    }
                    catch (InvalidDataException error)
                        when (error.Message.StartsWith("Nothing new", StringComparison.Ordinal))
                    {
                        throw new ProposalRouteError(409, "REVIEW_NOTHING_NEW", error.Message);
                    }
                    var status = ReviewStatus(canonical);
                    status["range"] = range;
                    return Results.Json(status);
                }
                catch (Exception error)
                {
                    return ProposalFailure(error);
                }
            }
        );

        app.MapPost(
            "/api/sessions/{id}/review/cancel",
            async (HttpRequest request) =>
            {
                try
                {
                    var canonical = await CanonicalSessionAsync(request);
                    var cancelled = sessions.Proposals.Cancel(canonical);
                    var status = ReviewStatus(canonical);
                    status["cancelled"] = cancelled;
                    return Results.Json(status);
                }
                catch (Exception error)
                {
                    return ProposalFailure(error);
                }
            }
        );
    }
}
