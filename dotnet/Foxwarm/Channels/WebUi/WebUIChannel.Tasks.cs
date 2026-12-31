using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Channels.WebUi;

internal sealed partial class WebUIChannel
{
    private const int WaitingTaskLimit = 200;

    private static IResult TaskErrorResult(TaskError error) =>
        Results.Json(
            new JsonObject { ["code"] = error.Code, ["error"] = error.Message },
            statusCode: error.StatusCode
        );

    private static IResult TaskUnavailable(bool comment = false) =>
        Results.Json(
            new JsonObject
            {
                ["code"] = comment ? "TASK_WRITE_FAILED" : "TASK_READ_FAILED",
                ["error"] = comment
                    ? "Task operation could not be completed."
                    : "Tasks could not be loaded.",
            },
            statusCode: 500
        );

    private async Task<TaskWorkScope?> TaskScopeAsync(HttpRequest request)
    {
        if (WebUiAccess.Request(request) is not { } member) return null;
        var ids = await runtime.Catalog.QueryAsync(() =>
        {
            var ids = new HashSet<string>(StringComparer.Ordinal);
            foreach (var agent in member.Principal.Agents)
            foreach (var row in runtime.Catalog.OffsetPage(int.MaxValue, 0, agent))
            {
                ids.Add(SessionCatalog.Text(row["id"])!);
                foreach (var alias in (row["aliases"] as JsonArray ?? []).Select(SessionCatalog.Text).OfType<string>())
                    if (member.CanWork(alias)) ids.Add(alias);
            }
            return ids;
        });
        return new TaskWorkScope(ids, member.CanWork);
    }

    private void RegisterTaskRoutes(WebApplication app)
    {
        app.MapGet(
            "/api/tasks",
            async (HttpRequest request) =>
            {
                try
                {
                    foreach (var key in request.Query.Keys)
                        if (key is not ("status" or "limit" or "offset" or "sessionId"))
                            throw new TaskError("TASK_INVALID_ARGS", "Invalid task query.");
                    var args = new JsonObject { ["action"] = "list" };
                    if (request.Query.TryGetValue("status", out var status))
                        args["status"] = status.ToString();
                    // One Session's Tasks (created or owned, through its aliases), as that
                    // Session's own `current-session` list sees them.
                    string? sessionId = null;
                    if (request.Query.TryGetValue("sessionId", out var rawSession))
                    {
                        var requested = rawSession.ToString().Trim();
                        if (requested.Length == 0)
                            throw new TaskError("TASK_INVALID_ARGS", "Invalid task query.");
                        // Through the catalog, so a Session nobody has opened since a restart
                        // resolves too.
                        if (WebUiAccess.Request(request) is { } member && !member.CanWork(requested)) throw TaskWorkScope.Denied();
                        var resolution = await sessions.Catalog.QueryAsync(() => sessions.Catalog.Resolve(requested));
                        sessionId =
                            SessionCatalog.Text(resolution["kind"]) is "exact" or "alias"
                                ? SessionCatalog.Text(resolution["sessionId"])
                                : null;
                        if (sessionId is null)
                            throw new TaskError(
                                "TASK_SESSION_NOT_FOUND",
                                "Target Session was not found.",
                                404
                            );
                        args["scope"] = "current-session";
                    }
                    int? limit = null;
                    if (request.Query.TryGetValue("limit", out var rawLimit))
                    {
                        var raw = rawLimit.ToString();
                        if (!System.Text.RegularExpressions.Regex.IsMatch(raw, "^[1-9]\\d*$"))
                            throw new TaskError("TASK_INVALID_ARGS", "Invalid task query.");
                        limit = int.TryParse(raw, out var parsed) ? parsed : 51;
                    }
                    // Paging for the Session panel: the rows after `offset` in the same order.
                    var offset = 0;
                    if (request.Query.TryGetValue("offset", out var rawOffset))
                    {
                        var raw = rawOffset.ToString();
                        if (
                            !System.Text.RegularExpressions.Regex.IsMatch(raw, "^(0|[1-9]\\d*)$")
                            || !int.TryParse(raw, out offset)
                        )
                            throw new TaskError("TASK_INVALID_ARGS", "Invalid task query.");
                    }
                    return Results.Ok(
                        JsonData.WebNode(
                            await sessions.Tasks.ExecuteForWebUiAsync(args, sessionId, limit, offset, await TaskScopeAsync(request))
                        )
                    );
                }
                catch (TaskError error)
                {
                    return TaskErrorResult(error);
                }
                catch
                {
                    return TaskUnavailable();
                }
            }
        );

        app.MapGet(
            "/api/tasks/{id}",
            async (HttpRequest request, string id) =>
            {
                try
                {
                    if (request.Query.Count > 0)
                        throw new TaskError(
                            "TASK_INVALID_ARGS",
                            "Task details do not accept query parameters."
                        );
                    var result = await sessions.Tasks.ExecuteForWebUiAsync(
                        new JsonObject { ["action"] = "get", ["taskId"] = id }, null,
                        work: await TaskScopeAsync(request));
                    return Results.Ok(JsonData.WebNode(result));
                }
                catch (TaskError error)
                {
                    return TaskErrorResult(error);
                }
                catch
                {
                    return TaskUnavailable();
                }
            }
        );

        // The unfinished Tasks whose owner has an open question or approval, however old they are.
        app.MapGet(
            "/api/tasks/waiting",
            async (HttpRequest request) =>
            {
                try
                {
                    var owners = await (await ListViewAsync(request)).QuestionIdsAsync(WaitingTaskLimit);
                    return Results.Ok(JsonData.WebNode(
                        await sessions.Tasks.UnfinishedOwnedAsync(owners, await TaskScopeAsync(request), WaitingTaskLimit)));
                }
                catch (TaskError error)
                {
                    return TaskErrorResult(error);
                }
                catch
                {
                    return TaskUnavailable();
                }
            }
        );

        // The files a Task's owner and its descendants sent and changed while it worked on the Task.
        // Administrators only, as every other file list.
        app.MapGet(
            "/api/tasks/{id}/files",
            async (HttpRequest request, string id) =>
            {
                try
                {
                    if (await sessions.Tasks.WorkPeriodAsync(id) is not { } work)
                        return Results.Json(sessions.Activity.PeriodFiles([], 0, 0));
                    var scope = await sessions.Catalog.QueryAsync<IReadOnlyCollection<string>>(() =>
                        SessionCatalog.Text(sessions.Catalog.Resolve(work.Owner)["sessionId"]) is { } owner
                            ? sessions.Activity.TreeSessions(owner) : []);
                    return Results.Json(await Task.Run(() => sessions.Activity.PeriodFiles(scope, work.From, work.Until),
                        request.HttpContext.RequestAborted));
                }
                catch (TaskError error)
                {
                    return TaskErrorResult(error);
                }
                catch (Exception error) when (error is not OperationCanceledException)
                {
                    return TaskUnavailable();
                }
            }
        );

        MapTaskWrite(app, "/api/tasks", "create", false, 201);
        MapTaskWrite(app, "/api/tasks/{id}/claim", "claim", true, 200);
        MapTaskWrite(app, "/api/tasks/{id}/assign", "assign", true, 200);
        MapTaskWrite(app, "/api/tasks/{id}", "update", true, 200, "PATCH");
        MapTaskWrite(app, "/api/tasks/{id}/complete", "complete", true, 200);
        MapTaskWrite(app, "/api/tasks/{id}/cancel", "cancel", true, 200);
        MapTaskWrite(app, "/api/tasks/{id}/comments", "comment", true, 200);
    }

    private void MapTaskWrite(
        WebApplication app,
        string route,
        string action,
        bool hasId,
        int success,
        string method = "POST"
    )
    {
        var comment = action == "comment";
        RequestDelegate handler = async context =>
        {
            try
            {
                if (context.Request.Query.Count > 0)
                    throw new TaskError(
                        "TASK_INVALID_ARGS",
                        "Task operations do not accept query parameters."
                    );
                var body =
                    await JsonNode.ParseAsync(context.Request.Body) as JsonObject
                    ?? throw new TaskError(
                        "TASK_INVALID_ARGS",
                        "Task operations require a JSON object body."
                    );
                string? target = null;
                if (!comment && body.ContainsKey("sessionId"))
                {
                    if (action == "create")
                        throw new TaskError(
                            "TASK_INVALID_ARGS",
                            "A WebUI task is created by the user; choose ownerSessionId for its recipient."
                        );
                    if (
                        body["sessionId"] is not JsonValue value
                        || !value.TryGetValue<string>(out target)
                        || string.IsNullOrWhiteSpace(target)
                        || target.Length > 256
                    )
                        throw new TaskError(
                            "TASK_INVALID_ARGS",
                            "sessionId must identify an existing Session."
                        );
                    body.Remove("sessionId");
                }
                if (body.ContainsKey("action") || body.ContainsKey("taskId"))
                    throw new TaskError(
                        "TASK_INVALID_ARGS",
                        "The route selects the task and action."
                    );
                body["action"] = action;
                if (hasId)
                    body["taskId"] = context.Request.RouteValues["id"]?.ToString();
                var work = await TaskScopeAsync(context.Request);
                if (target is not null) work?.Require(target);
                if (SessionWait.Text(body["ownerSessionId"]) is { } owner) work?.Require(owner);
                var result =
                    comment || (action is "create" or "assign" or "complete" or "cancel" && target is null)
                        ? await sessions.Tasks.ExecuteAsUserAsync(body, work)
                        : await sessions.Tasks.ExecuteForWebUiAsync(body, target, work: work);
                context.Response.StatusCode = success;
                await Results.Json(JsonData.WebNode(result)).ExecuteAsync(context);
            }
            catch (TaskError error)
            {
                await TaskErrorResult(error).ExecuteAsync(context);
            }
            catch (JsonException)
            {
                await TaskErrorResult(
                        new TaskError(
                            "TASK_INVALID_ARGS",
                            "Task operations require a JSON object body."
                        )
                    )
                    .ExecuteAsync(context);
            }
            catch
            {
                await TaskUnavailable(comment).ExecuteAsync(context);
            }
        };
        if (method == "PATCH")
            app.MapMethods(route, ["PATCH"], handler);
        else
            app.MapPost(route, handler);
    }
}
