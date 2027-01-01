using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

internal sealed class TaskService : IDisposable
{
    internal sealed record AttachedChildResult(
        SessionOwner Child,
        bool AssignmentDelivered,
        string? Warning,
        int SentNotifications
    );

    private sealed class NotificationReceipt
    {
        internal int Count;
    }

    private readonly TaskStore store;
    private readonly SessionManager manager;
    private readonly Func<string, Task<string?>> resolveSessionId;
    private readonly Func<string, Task<string?>> resolveSessionAgent;
    private readonly Func<string, Task<long?>> anchorSeq;
    private readonly SemaphoreSlim mutationLane = new(1, 1);

    internal TaskService(SessionManager manager, TaskStore store, Func<string, Task<string?>> resolveSessionId,
        Func<string, Task<long?>> anchorSeq, Func<string, Task<string?>> resolveSessionAgent)
    {
        this.manager = manager;
        this.store = store;
        this.resolveSessionId = resolveSessionId;
        this.resolveSessionAgent = resolveSessionAgent;
        this.anchorSeq = anchorSeq;
    }

    internal Task<(string? Owner, string? Creator)> ReferencesAsync(string taskId) => store.ReferencesAsync(taskId);

    internal string? OwnerSessionId(string taskId) => store.OwnerSessionId(taskId);

    internal string? CreatorSessionId(string taskId) => store.CreatorSessionId(taskId);
    internal Task<bool> HasDelegatedWorkAsync(string creator) => store.HasDelegatedWorkAsync(creator);

    internal Task<JsonObject> ExecuteAsUserAsync(JsonObject args) => ExecuteAsUserAsync(args, null);

    internal async Task<JsonObject> ExecuteAsUserAsync(JsonObject args, TaskWorkScope? work)
    {
        var normalized = (JsonObject)args.DeepClone();
        // A user's create or assign notifies unless it opts out; comments notify only on request.
        if (
            Text(normalized["action"]) is "create" or "assign"
            && !normalized.ContainsKey("notifySession")
        )
            normalized["notifySession"] = true;
        TaskStoreResult result;
        string? fullDescription;
        await mutationLane.WaitAsync().ConfigureAwait(false);
        try
        {
            await NormalizeOwnerAsync(normalized);
            result = await store.ExecuteAsync(normalized, null, actorKind: "user", work: work).ConfigureAwait(false);
            fullDescription = result.Assignment is null
                ? null
                : await store.ReadStoredDescriptionAsync(Text(result.Payload["task"]?["id"])!).ConfigureAwait(false);
        }
        finally
        {
            mutationLane.Release();
        }

        var warnings = new List<string>();
        var receipt = new NotificationReceipt();
        var taskId = Text(result.Payload["task"]?["id"]) ?? Text(normalized["taskId"]);
        if (result.Assignment is { } assignment && taskId is not null)
            await DeliverAssignmentAsync(
                result.Payload["task"]!.AsObject(),
                fullDescription,
                null,
                assignment,
                warnings,
                receipt
            );
        await DeliverOutcomeAsync(result, normalized, null, taskId, warnings, receipt, null, work);
        result.Payload["sentNotifications"] = receipt.Count;
        return result.Payload;
    }

    internal JsonObject Summaries(IReadOnlyList<string> ids) => store.Summaries(ids);

    internal bool HasOpenOwnedTasks(string[] sessions) => store.HasOpenOwnedTasks(sessions);
    internal Task<bool> HasOpenOwnedTasksAsync(string[] sessions) => store.HasOpenOwnedTasksAsync(sessions);

    internal Task<Dictionary<string, JsonObject>> SessionTasksAsync(IReadOnlyList<string> sessionIds) =>
        store.SessionTasksAsync(sessionIds);

    internal IReadOnlyDictionary<string, string> Statuses(IReadOnlyList<string> ids) =>
        store.Statuses(ids);

    private static bool UsesAnchor(string? action) => action is "create" or "claim" or "assign" or "update";

    private async Task NormalizeOwnerAsync(JsonObject args)
    {
        if (args["ownerSessionId"] is JsonValue value && value.TryGetValue<string>(out var requested))
            args["ownerSessionId"] = await resolveSessionId(requested)
                ?? throw new TaskError("TASK_SESSION_NOT_FOUND", "Target Session was not found.", 404);
    }

    internal async Task<TaskStoreResult> ExecuteAsync(
        JsonObject args,
        string? actor,
        int? httpLimit = null,
        long? anchor = null,
        Action<SessionDelivery>? delivered = null,
        int httpOffset = 0,
        TaskWorkScope? work = null
    )
    {
        TaskStore.Validate(args, httpLimit);
        var action = Text(args["action"]);
        var read = action is "list" or "get";
        TaskStoreResult result;
        string? fullDescription;
        if (!read)
            await mutationLane.WaitAsync().ConfigureAwait(false);
        try
        {
            if (actor is null && action is not ("list" or "get"))
                actor = await store.DefaultActorAsync(args).ConfigureAwait(false);
            if (action is not ("list" or "get") && actor is null)
                throw new TaskError(
                    "TASK_SESSION_REQUIRED",
                    "Select an existing Session for this operation."
                );
            actor = actor is null ? null : await resolveSessionId(actor) ?? actor;
            var normalizedArgs = (JsonObject)args.DeepClone();
            if (action is "assign" or "create")
                await NormalizeOwnerAsync(normalizedArgs);
            if (actor is not null) work?.Require(actor);
            var selectedAnchor = actor is not null && UsesAnchor(action) ? anchor ?? await anchorSeq(actor) : null;
            IReadOnlyList<string>? scopeIds = null;
            if (action == "list" && Text(args["scope"]) is string scope && scope != "all")
            {
                if (actor is null)
                    throw new TaskError(
                        "TASK_SESSION_REQUIRED",
                        "A current Session is required for this task list scope."
                    );
                if (scope is "current-session" or "owned")
                    scopeIds = [actor];
                else
                {
                    var agent =
                        await resolveSessionAgent(actor)
                        ?? throw new TaskError(
                            "TASK_SESSION_NOT_FOUND",
                            "The current Session Agent could not be resolved for this task list scope.",
                            404
                        );
                    scopeIds = await manager.Catalog.QueryAsync(() => manager.Catalog.List()
                        .Where(row => Text(row["agent"]) == agent)
                        .Select(row => Text(row["id"])!)
                        .ToArray());
                }
            }
            result = await store.ExecuteAsync(
                normalizedArgs,
                actor,
                httpLimit,
                selectedAnchor,
                scopeSessionIds: scopeIds,
                httpOffset: httpOffset,
                work: work
            ).ConfigureAwait(false);
            fullDescription = result.Assignment is null
                ? null
                : await store.ReadStoredDescriptionAsync(Text(result.Payload["task"]?["id"])!).ConfigureAwait(false);
        }
        finally
        {
            if (!read)
                mutationLane.Release();
        }
        var warnings = new List<string>();
        var receipt = new NotificationReceipt();
        var resultTaskId = Text(result.Payload["task"]?["id"]) ?? Text(args["taskId"]);
        if (result.Assignment is { } assignment)
        {
            if (resultTaskId is null)
                throw new InvalidDataException("Task assignment did not return a task ID.");
            await DeliverAssignmentAsync(
                result.Payload["task"]!.AsObject(),
                fullDescription,
                actor!,
                assignment,
                warnings,
                receipt,
                delivered: delivered
            );
        }
        await DeliverOutcomeAsync(result, args, actor, resultTaskId, warnings, receipt, delivered, work);
        if (action is not ("list" or "get"))
            result.Payload["sentNotifications"] = receipt.Count;
        return result;
    }

    // What follows any operation's assignment notices: the note, completion or cancellation
    // notice, the warnings, and the Task as it is after delivery. A null actor is the user.
    private async Task DeliverOutcomeAsync(
        TaskStoreResult result,
        JsonObject args,
        string? actor,
        string? taskId,
        List<string> warnings,
        NotificationReceipt receipt,
        Action<SessionDelivery>? delivered,
        TaskWorkScope? work
    )
    {
        if (result.CommentOwner is { } commentOwner && commentOwner != actor)
        {
            try
            {
                // TaskStore sets CommentOwner only after loading the Task by its required ID.
                var title = Text(result.Payload["task"]?["title"]) ?? taskId!;
                await manager.SendTaskNotificationAsync(
                    actor,
                    commentOwner,
                    $"Note on task {taskId} — {title}\n{Text(args["note"])}",
                    true,
                    taskId!,
                    "note",
                    "note",
                    TaskDelivery(delivered, taskId!, "note", title, "note"),
                    Text(result.Payload["task"]?["status"])
                );
                receipt.Count++;
            }
            catch
            {
                warnings.Add("Comment saved, but the owner notification could not be delivered.");
            }
        }
        if (result.Completed)
        {
            if (taskId is null)
                throw new InvalidDataException("Task completion did not return a task ID.");
            await DeliverCompletionAsync(
                result.Payload["task"]!.AsObject(),
                actor,
                warnings,
                receipt,
                delivered
            );
        }
        if (result.Cancelled)
            await DeliverCancellationAsync(
                result.Payload["task"]!.AsObject(), actor, Text(args["reason"]), warnings, receipt, delivered);
        if ((result.Completed || result.Cancelled) && Text(result.Payload["task"]?["ownerSessionId"]) is { } owner)
            await manager.TaskEndedForArchiveAsync(owner);
        if (warnings.Count > 0)
            result.Payload["warning"] = string.Join(" ", warnings);
        if (result.Assignment is not null || result.Completed || result.CommentOwner is not null)
            result.Payload["task"] = (await store.ExecuteAsync(new JsonObject { ["action"] = "get", ["taskId"] = taskId! }, null, work: work))
                .Payload["task"]!.DeepClone();
    }

    internal Task MigrateLegacyGoalAsync(string sessionId, string goal, long anchorSeq)
    {
        store.MigrateLegacyGoal(sessionId, goal, anchorSeq);
        return Task.CompletedTask;
    }

    internal JsonObject TaskContext(
        string sessionId,
        IReadOnlyList<long> sequences,
        bool consume
    ) => store.TaskContext(sessionId, sequences, consume);

    internal async Task RequireAssignableAsync(string taskId, string source)
    {
        var task = (await store.ExecuteAsync(new JsonObject { ["action"] = "get", ["taskId"] = taskId }, source))
            .Payload["task"]!.AsObject();
        if (Text(task["status"]) is "completed" or "cancelled")
            throw new TaskError("TASK_TERMINAL", $"Task {taskId} is terminal.", 409);
        if (Text(task["createdBySessionId"]) != source && Text(task["ownerSessionId"]) != source)
            throw new TaskError(
                "TASK_FORBIDDEN",
                $"Session {source} cannot assign task {taskId} (creator or owner required).",
                403
            );
    }

    internal Task<AttachedChildResult> CreateAttachedChildAsync(
        string taskId,
        string sourceSessionId,
        Func<Task<SessionOwner>> create,
        string? additionalMessage = null
    ) => CreateAttachedChildAsync(taskId, sourceSessionId, create, () => additionalMessage, null);

    /// <param name="additionalMessage">Read after creation, so a creator can omit an instruction
    /// the new child already has in context.</param>
    internal async Task<AttachedChildResult> CreateAttachedChildAsync(
        string taskId,
        string sourceSessionId,
        Func<Task<SessionOwner>> create,
        Func<string?> additionalMessage,
        Action<SessionDelivery>? delivered
    )
    {
        var source = await resolveSessionId(sourceSessionId) ?? sourceSessionId;
        TaskStoreResult attached;
        string? fullDescription;
        SessionOwner child;
        await mutationLane.WaitAsync().ConfigureAwait(false);
        try
        {
            await RequireAssignableAsync(taskId, source);
            child = await create().ConfigureAwait(false);
            try
            {
                attached = await store.ExecuteAsync(
                    new JsonObject
                    {
                        ["action"] = "assign",
                        ["taskId"] = taskId,
                        ["ownerSessionId"] = child.Id,
                        ["notifySession"] = true,
                    },
                    source
                ).ConfigureAwait(false);
                await store.AttachChildAsync(taskId, child.Id);
                fullDescription = await store.ReadStoredDescriptionAsync(taskId).ConfigureAwait(false);
            }
            catch (Exception error)
            {
                throw new CommittedSessionCreationException(
                    child.Id,
                    $"Child Session '{child.Id}' was committed but task attachment was not durable: {error.Message}",
                    error
                );
            }
        }
        finally
        {
            mutationLane.Release();
        }
        var warnings = new List<string>();
        var receipt = new NotificationReceipt();
        var assignment = attached.Assignment;
        if (assignment is null)
            return new AttachedChildResult(child, true, null, 0);
        var assignmentDelivered = await DeliverAssignmentAsync(
            attached.Payload["task"]!.AsObject(),
            fullDescription,
            source,
            assignment,
            warnings,
            receipt,
            additionalMessage(),
            delivered
        );
        return new AttachedChildResult(
            child,
            assignmentDelivered,
            warnings.Count == 0 ? null : string.Join(" ", warnings),
            receipt.Count
        );
    }

    private async Task<bool> DeliverAssignmentAsync(
        JsonObject task,
        string? fullDescription,
        string? actor,
        TaskAssignmentPlan plan,
        List<string> warnings,
        NotificationReceipt receipt,
        string? additionalMessage = null,
        Action<SessionDelivery>? delivered = null
    )
    {
        var taskId = Text(task["id"])!;
        var title = Text(task["title"]) ?? taskId;
        var newOwnerDelivered = plan.NewOwner is null;
        if (plan.PreviousOwner is { } previous)
            await DeliverAsync(
                taskId,
                actor,
                previous,
                $"Task ownership {(plan.NewOwner is null ? "released" : $"transferred to {plan.NewOwner}")}: {Summary(task)}",
                false,
                "previousOwnerNotificationStatus",
                plan.Revision,
                warnings,
                receipt,
                "previous",
                plan.NewOwner is null ? "released" : "transferred",
                TaskDelivery(
                    delivered,
                    taskId,
                    plan.NewOwner is null ? "released" : "transferred",
                    title,
                    "previous"
                ),
                Text(task["status"])
            );
        if (plan.NewOwner is { } next)
            newOwnerDelivered = await DeliverAsync(
                taskId,
                actor,
                next,
                $"You have been assigned a task: {Summary(task, fullDescription: fullDescription)}{(additionalMessage is null ? "" : $"\n\nAdditional instruction:\n{additionalMessage}")}",
                true,
                "assignmentNotificationStatus",
                plan.Revision,
                warnings,
                receipt,
                "new",
                plan.PreviousOwner is null ? "assigned" : "transferred",
                TaskDelivery(
                    delivered,
                    taskId,
                    plan.PreviousOwner is null ? "assigned" : "transferred",
                    title,
                    "new"
                ),
                Text(task["status"])
            );
        return newOwnerDelivered;
    }

    internal const int OwnerErrorSummaryLength = 400;

    /// <summary>
    /// [2026-12-09, user decision] When a Task's owner stops working on it because its turn
    /// failed (<c>llm-failed</c>) or was stopped, each open or active Task it owns notifies its
    /// creator once, like a completion. Self-created and user-created Tasks notify nobody; the
    /// Task's status and owner don't change.
    /// </summary>
    internal async Task<bool> NotifyOwnerInterruptedAsync(
        string ownerSessionId,
        bool failed,
        string? error,
        string? parent = null
    )
    {
        var notified = false;
        var owner = await resolveSessionId(ownerSessionId) ?? ownerSessionId;
        foreach (var task in await store.OpenOwnedTasksAsync(owner))
        {
            var creator =
                Text(task["createdByKind"]) == "session" ? Text(task["createdBySessionId"]) : null;
            if (creator is null || (await resolveSessionId(creator) ?? creator) == owner)
                continue;
            var taskId = Text(task["id"])!;
            var title = Text(task["title"]) ?? taskId;
            var message = failed
                ? $"Task owner failed: {taskId} — {title}\nOwner: {owner}\nError: {Bounded(manager.RedactActivity(error ?? "", owner))}\nThe Task is still active and assigned to the owner. Send the owner a message to continue, reassign the Task, or cancel it."
                : $"Task owner stopped: {taskId} — {title}\nOwner: {owner}\nThe owner's turn was stopped before the Task was completed. The Task is still active and assigned to the owner. Send the owner a message to continue, reassign the Task, or cancel it.";
            try
            {
                await manager.SendTaskNotificationAsync(
                    owner,
                    creator,
                    message,
                    true,
                    taskId,
                    failed ? "failed" : "stopped",
                    "completion",
                    status: Text(task["status"])
                );
                if (parent is not null && (await resolveSessionId(creator) ?? creator) == parent)
                    notified = true;
            }
            catch (Exception failure)
            {
                MainLog.Diagnostic(
                    $"Task {taskId} owner notification was not delivered: "
                        + MainLog.SafeFailure(failure),
                    failure: true
                );
            }
        }

        return notified;

        static string Bounded(string? text)
        {
            var value = string.Join(
                ' ',
                (text ?? "").Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries)
            );
            if (value.Length == 0)
                return "The model request failed.";
            return value.Length > OwnerErrorSummaryLength
                ? value[..(OwnerErrorSummaryLength - 1)] + "…"
                : value;
        }
    }

    /// <summary>
    /// [2026-12-24, user decision] A cancelled Task tells its owner, unless the owner cancelled it,
    /// so it stops working on it; a user's cancellation also tells the creator. The owner is not
    /// woken: a running one reads the notice at its next step. The creator is woken only when
    /// another Session owned the Task, because only then can it be waiting for the result.
    /// </summary>
    private async Task DeliverCancellationAsync(
        JsonObject task,
        string? actor,
        string? reason,
        List<string> warnings,
        NotificationReceipt receipt,
        Action<SessionDelivery>? delivered
    )
    {
        var taskId = Text(task["id"])!;
        var title = Text(task["title"]) ?? taskId;
        var source = actor is null ? null : await resolveSessionId(actor) ?? actor;
        var owner = Text(task["ownerSessionId"]) is { } ownerId ? await resolveSessionId(ownerId) ?? ownerId : null;
        var creator = actor is null ? await CreatorSessionAsync(task) : null;
        var message = $"Task cancelled: {taskId} — {title}\nStatus: cancelled"
            + (string.IsNullOrWhiteSpace(reason) ? "" : $"\nReason: {reason}");
        if (owner is not null && owner != source)
            await SendAsync(owner, message + "\nStop any remaining work on this Task.", false, "note");
        if (creator is not null && creator != owner)
            await SendAsync(creator, message, owner is not null, "completion");

        async Task SendAsync(string target, string text, bool trigger, string recipient)
        {
            try
            {
                await manager.SendTaskNotificationAsync(
                    source, target, text, trigger, taskId, "cancelled", recipient,
                    TaskDelivery(delivered, taskId, "cancelled", title, recipient), "cancelled"
                );
                receipt.Count++;
            }
            catch
            {
                warnings.Add(
                    $"Task cancelled, but the {(recipient == "note" ? "owner" : "creator")} notification could not be delivered."
                );
            }
        }
    }

    /// <summary>The Session that created a Task, or null when a user did.</summary>
    private async Task<string?> CreatorSessionAsync(JsonObject task) =>
        Text(task["createdByKind"]) == "session" && Text(task["createdBySessionId"]) is { } creator
            ? await resolveSessionId(creator) ?? creator
            : null;

    /// <param name="actor">The completing Session, or null for a user.</param>
    private async Task DeliverCompletionAsync(
        JsonObject task,
        string? actor,
        List<string> warnings,
        NotificationReceipt receipt,
        Action<SessionDelivery>? delivered
    )
    {
        var taskId = Text(task["id"])!;
        var creator = await CreatorSessionAsync(task);
        if (creator is null || actor is not null && creator == (await resolveSessionId(actor) ?? actor))
        {
            await store.MarkNotificationAsync(taskId, "completionNotificationStatus", "skipped");
            return;
        }
        // A user can close a Task nobody else worked on. Its creator isn't waiting for a result
        // then, so it reads the notice later instead of starting a turn for it.
        var owner = Text(task["ownerSessionId"]) is { } ownerId ? await resolveSessionId(ownerId) ?? ownerId : null;
        var trigger = actor is not null || owner is not null && owner != creator;
        var usage = await OwnerUsageLineAsync(task);
        await DeliverAsync(
            taskId,
            actor,
            creator,
            $"Task completed: {Summary(task, includeResult: true)}{(usage is null ? "" : "\n" + usage)}",
            trigger,
            "completionNotificationStatus",
            null,
            warnings,
            receipt,
            "completion",
            "completed",
            TaskDelivery(delivered, taskId, "completed", Text(task["title"]) ?? taskId, "completion"),
            "completed"
        );
    }

    // Best effort: a usage lookup failure must not block the completion notification.
    private async Task<string?> OwnerUsageLineAsync(JsonObject task)
    {
        try
        {
            var owner = Text(task["ownerSessionId"]);
            var taskId = Text(task["id"]);
            if (
                owner is null
                || taskId is null
                || await store.OwnerAssignedAtAsync(taskId) is not long assignedAt
                || task["completedAt"] is not JsonValue completed
                || !completed.TryGetValue<long>(out var completedAt)
            )
                return null;
            return await manager.TaskOwnerUsageLineAsync(owner, assignedAt, completedAt);
        }
        catch
        {
            return null;
        }
    }

    private async Task<bool> DeliverAsync(
        string taskId,
        string? actor,
        string target,
        string message,
        bool trigger,
        string field,
        long? revision,
        List<string> warnings,
        NotificationReceipt receipt,
        string recipient,
        string eventName,
        Action<SessionDelivery>? delivered,
        string? status
    )
    {
        var canonicalTarget = await resolveSessionId(target) ?? target;
        if (actor is not null && canonicalTarget == (await resolveSessionId(actor) ?? actor))
        {
            await store.MarkNotificationAsync(taskId, field, "skipped", revision);
            return true;
        }
        try
        {
            await manager.SendTaskNotificationAsync(
                actor,
                target,
                message,
                trigger,
                taskId,
                eventName,
                recipient,
                delivered,
                status
            );
            receipt.Count++;
            await store.MarkNotificationAsync(taskId, field, "sent", revision);
            return true;
        }
        catch
        {
            try
            {
                await store.MarkNotificationAsync(taskId, field, "failed", revision);
            }
            catch { }
            warnings.Add(
                recipient switch
                {
                    "new" =>
                        "Task assigned, but the new owner notification could not be delivered.",
                    "previous" =>
                        "Task assigned, but the previous owner notification could not be delivered.",
                    _ => "Task completed, but the completion notification could not be delivered.",
                }
            );
            return false;
        }
    }

    // Adds the Task's identity and the recipient's role to a delivery reported by SendAsync.
    private static Action<SessionDelivery>? TaskDelivery(
        Action<SessionDelivery>? delivered,
        string taskId,
        string eventName,
        string title,
        string recipient
    ) =>
        delivered is null
            ? null
            : delivery =>
                delivered(
                    delivery with
                    {
                        Task = new JsonObject
                        {
                            ["taskId"] = taskId,
                            ["event"] = eventName,
                            ["title"] = title,
                            ["recipient"] = SessionManager.TaskRecipientRole(recipient),
                        },
                    }
                );

    private static string Summary(
        JsonObject task,
        bool includeResult = false,
        string? fullDescription = null
    )
    {
        var taskId = Text(task["id"])!;
        var title = Text(task["title"]) ?? taskId;
        var status = Text(task["status"]) ?? "unknown";
        var body = includeResult
            ? Text(task["result"])
            : fullDescription ?? Text(task["description"]);
        var limit = fullDescription is not null || includeResult ? int.MaxValue : 1000;
        return $"{taskId} — {title}\nStatus: {status}{(string.IsNullOrEmpty(body) ? "" : $"\n{body[..Math.Min(limit, body.Length)]}")}";
    }

    /// <summary>
    /// The Session that owns a Task and when it worked on it: from its assignment (a Task owned
    /// before that was recorded: from its creation) until the Task ended, or now. Null without an owner.
    /// </summary>
    internal async Task<(string Owner, long From, long Until)?> WorkPeriodAsync(string taskId)
    {
        var task = (await store.ExecuteAsync(new JsonObject { ["action"] = "get", ["taskId"] = taskId }, null)).Payload["task"]!;
        if (Text(task["ownerSessionId"]) is not { } owner)
            return null;
        long? At(string field) => task[field] is JsonValue value && value.TryGetValue<long>(out var at) ? at : null;
        return (owner, await store.OwnerAssignedAtAsync(taskId) ?? At("createdAt") ?? 0,
            At("completedAt") ?? At("cancelledAt") ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
    }

    // `tasks` names Sessions by their current IDs.
    private async Task AddAgentsAsync(IReadOnlyList<JsonObject> tasks)
    {
        var ids = tasks.SelectMany(item => new[] { Text(item["createdBySessionId"]), Text(item["ownerSessionId"]) })
            .OfType<string>().Distinct(StringComparer.Ordinal).ToArray();
        var agents = await manager.Catalog.QueryAsync(() => ids.Chunk(200).SelectMany(manager.Catalog.GetMany)
            .ToDictionary(row => Text(row["id"])!, row => Text(row["agent"]), StringComparer.Ordinal));
        foreach (var item in tasks)
        {
            item["createdByAgent"] = agents.GetValueOrDefault(Text(item["createdBySessionId"]) ?? "");
            item["ownerAgent"] = agents.GetValueOrDefault(Text(item["ownerSessionId"]) ?? "");
        }
    }

    /// <summary>List rows of the unfinished Tasks these Sessions own.</summary>
    internal async Task<JsonObject> UnfinishedOwnedAsync(IReadOnlyList<string> owners, TaskWorkScope? work, int limit)
    {
        var tasks = await store.UnfinishedOwnedAsync(owners, work, limit);
        await AddAgentsAsync(tasks);
        return new JsonObject { ["tasks"] = new JsonArray(tasks.ToArray<JsonNode?>()) };
    }

    internal async Task<JsonObject> ExecuteForWebUiAsync(
        JsonObject args,
        string? targetSessionId,
        int? limit = null,
        int offset = 0,
        TaskWorkScope? work = null
    )
    {
        var action = Text(args["action"]);
        if (action is "list" or "get")
        {
            // A list may be scoped to one Session, which reads as that Session's actor.
            var payload = (
                await ExecuteAsync(
                    args,
                    action == "list" ? targetSessionId : null,
                    limit,
                    httpOffset: offset,
                    work: work
                )
            ).Payload;
            if (action == "list" && payload["tasks"] is JsonArray tasks)
                await AddAgentsAsync(tasks.OfType<JsonObject>().ToArray());
            else if (payload["task"] is JsonObject task)
                await AddAgentsAsync([task]);
            return payload;
        }
        var target = targetSessionId;
        if (target is null && action is not "create")
            target = await store.DefaultActorAsync(args).ConfigureAwait(false);
        if (target is null)
            throw new TaskError(
                "TASK_SESSION_REQUIRED",
                "Select an existing Session for this operation."
            );
        var canonical =
            await resolveSessionId(target)
            ?? throw new TaskError("TASK_SESSION_NOT_FOUND", "Target Session was not found.", 404);
        var result = (await ExecuteAsync(args, canonical, limit, work: work)).Payload;
        result["sessionId"] = canonical;
        return result;
    }

    internal async Task<(
        JsonObject Payload,
        string? CompletionTarget
    )> ExecuteForToolWithReceiptAsync(
        SessionOwner source,
        JsonObject args,
        Action<SessionDelivery>? delivered = null
    )
    {
        var normalized = (JsonObject)args.DeepClone();
        if (Text(normalized["action"]) == "list" && !normalized.ContainsKey("scope"))
            normalized["scope"] = "current-session";
        var payload = (
            await ExecuteAsync(
                normalized,
                source.Id,
                anchor: UsesAnchor(Text(args["action"])) ? source.Entry.Snapshot().NextMessageSeq - 1 : null,
                delivered: delivered
            )
        ).Payload;
        var task = payload["task"] as JsonObject;
        var completionTarget =
            Text(args["action"]) == "complete"
            && task?["completionNotificationStatus"]?.GetValue<string>() == "sent"
                ? task["createdBySessionId"]?.GetValue<string>()
                : null;
        return (payload, completionTarget);
    }

    internal async Task<JsonObject> ExecuteForToolAsync(SessionOwner source, JsonObject args) =>
        (await ExecuteForToolWithReceiptAsync(source, args)).Payload;

    public void Dispose() => store.Dispose();

    private static string? Text(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;
}
