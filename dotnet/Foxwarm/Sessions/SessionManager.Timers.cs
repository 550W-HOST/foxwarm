using System.Text.Json.Nodes;
using Foxwarm.Timers;
using Foxwarm.Tools;
using Foxwarm.ToolScript;

namespace Foxwarm.Sessions;

internal sealed partial class SessionManager
{
    private readonly MainTimers timers;
    internal MainTimers Timers => timers;

    /// <summary>In-memory webhook delivery history and handler state shown in System › Webhooks.</summary>
    internal WebhookActivity Webhooks { get; } = new();
    internal Func<string, string>? TimerSessionName { get; set; }

    // The Session whose timers a timer tool addresses: sessionId, trimmed, else the caller. The
    // handler and the operation plan (`timer-owner`) both use it.
    internal static string TimerOwner(string callerId, JsonObject args) =>
        SessionGoal.Trim(ToolRegistry.Text(args, "sessionId") ?? "") is { Length: > 0 } requested
            ? requested
            : callerId;

    private static string TimerOwner(SessionOwner source, JsonObject args) => TimerOwner(source.Id, args);

    internal Task<JsonObject> ExecuteTimerToolAsync(
        SessionOwner source,
        string name,
        JsonObject args,
        CancellationToken token
    ) => ExecuteTimerAsync(source, name, args, token, authorizeTool: true);

    internal Task<JsonObject> ExecuteTimerCommandAsync(
        SessionOwner source,
        string name,
        JsonObject args
    ) => ExecuteTimerAsync(source, name, args, CancellationToken.None, authorizeTool: false);

    /// <summary>Runs a timer operation for its owner Session, with the same validation and
    /// authority as the owner's human timer commands. Used by the administrator WebUI.</summary>
    internal async Task<JsonObject> ExecuteTimerForOwnerAsync(
        string ownerId,
        string name,
        JsonObject args
    )
    {
        using var use = await UseRequiredAsync(ownerId);
        return await ExecuteTimerCommandAsync(use.Owner, name, args);
    }

    /// <summary>Reads the ToolScript run recorded for one of a timer's recent results.</summary>
    internal async Task<JsonObject> ReadTimerRunAsync(
        string timerId,
        string ownerId,
        string runId,
        CancellationToken token
    )
    {
        var timer = timers.Detail(timerId, ownerId);
        if (
            timer["recentRuns"] is not JsonArray runs
            || !runs.Any(run => SessionWait.Text(run?["runId"]) == runId)
        )
            throw new InvalidDataException("Run is not among this timer's recent results.");
        return await ToolScript.ReadOwnedRunAsync(runId, ownerId, token);
    }

    private async Task<JsonObject> ExecuteTimerAsync(
        SessionOwner source,
        string name,
        JsonObject args,
        CancellationToken token,
        bool authorizeTool
    )
    {
        var allowed = name switch
        {
            "create_timer" => new[]
            {
                "sessionId",
                "at",
                "afterSeconds",
                "cron",
                "message",
                "action",
                "script",
                "newSession",
                "sessionPrefix",
                "agentName",
            },
            "update_timer" =>
            [
                "timerId",
                "sessionId",
                "paused",
                "at",
                "afterSeconds",
                "cron",
                "message",
                "action",
                "script",
                "newSession",
                "sessionPrefix",
                "agentName",
            ],
            "delete_timer" => ["timerId", "sessionId"],
            _ => ["sessionId"],
        };
        ToolRegistry.Keys(args, allowed);
        var requested = TimerOwner(source, args);
        JsonObject Result(string key, JsonNode value)
        {
            var result = new JsonObject { [key] = value };
            if (Clock.TenantZone is { } zone)
            {
                // Promote the same snapshot that formatted nextRunLocal, even during a change.
                var first = value is JsonArray rows ? rows.FirstOrDefault() : value;
                result["timeZone"] = first is JsonObject item ? SessionWait.Text(item["timeZone"]) : zone.Id;
                if (value is JsonArray list)
                    foreach (var row in list.OfType<JsonObject>())
                        row.Remove("timeZone");
                else if (value is JsonObject row)
                    row.Remove("timeZone");
            }
            return result;
        }

        using var admitted = BeginOwnerMutation(source);
        JsonObject? creationCandidate = null;
        async Task PrepareAsync()
        {
            while (true)
            {
                await WaitForIdentityMutationAsync(source.Id, token);
                var id = source.Id;
                var agent = source.Agent;
                if (authorizeTool)
                {
                    await AuthorizeToolAsync(source, new(name, "builtin", name, args), null, token);
                    if (
                        creationCandidate is not null
                        && MainTimers.Flag(creationCandidate["newSession"])
                    )
                        await AuthorizeCreateSessionTargetAsync(
                            source,
                            SessionWait.Text(creationCandidate["agentName"])!,
                            token
                        );
                }
                if (source.Id == id && source.Agent == agent)
                    return;
            }
        }
        try
        {
            if (name == "list_timers")
            {
                return Result("timers", timers.List(requested));
            }
            var id = name == "create_timer" ? null : ToolRegistry.Text(args, "timerId");
            if (id is not null && name == "update_timer")
                id = SessionGoal.Trim(id);
            if (name != "create_timer" && string.IsNullOrEmpty(id))
                throw new InvalidDataException("timerId is required.");
            if (name == "delete_timer")
            {
                token.ThrowIfCancellationRequested();
                var deleted = await timers.DeleteAsync(id!, requested, token, PrepareAsync);
                return Result("deleted", deleted);
            }
            var existing = name == "update_timer" ? timers.Get(id!, requested) : null;
            using var targetUse = await UseRequiredAsync(
                existing is null ? requested : SessionWait.Text(existing["sessionId"])!,
                token
            );
            var owner = targetUse.Owner;
            await WaitForIdentityMutationAsync(source.Id, token);
            if (authorizeTool)
                await AuthorizeToolAsync(source, new(name, "builtin", name, args), null, token);
            if (
                (
                    TimerArguments.Script(args)
                    || existing is not null && TimerArguments.Script(existing)
                ) && (owner.Id != source.Id || existing is not null && requested != source.Id)
            )
                throw new InvalidDataException(
                    "Only the owner Session may configure a ToolScript timer."
                );
            var target = TimerSnapshot(owner);
            var row = existing is null
                ? MainTimers.CreateRow(
                    TimerArguments.Script(args) ? owner.Id : requested,
                    args,
                    target,
                    Clock.TenantZone
                )
                : MainTimers.UpdateRow(existing, args, target, Clock.TenantZone);
            if (MainTimers.Flag(row["newSession"]))
            {
                if (authorizeTool)
                    agents.RequireSessionTarget(source.Agent, SessionWait.Text(row["agentName"])!);
                var agent = SessionWait.Text(row["agentName"])!;
                if (!agents.Exists(agent) || !agents.DirectoryExists(agent))
                    throw new InvalidDataException("Timer target Agent does not exist: " + agent);
                NormalizeTimerSettings(row);
            }
            creationCandidate = row;
            token.ThrowIfCancellationRequested();
            source.Entry.RequireIdentityAuthority();
            var timer = existing is null
                ? await timers.CreateAsync(
                    row,
                    token,
                    async () =>
                    {
                        await PrepareAsync();
                        if (authorizeTool && MainTimers.Flag(row["newSession"]))
                            agents.RequireSessionTarget(
                                source.Agent,
                                SessionWait.Text(row["agentName"])!
                            );
                    }
                )
                : await timers.UpdateAsync(
                    id!,
                    row,
                    token,
                    async () =>
                    {
                        await PrepareAsync();
                        if (authorizeTool && MainTimers.Flag(row["newSession"]))
                            agents.RequireSessionTarget(
                                source.Agent,
                                SessionWait.Text(row["agentName"])!
                            );
                    }
                );
            return Result("timer", timer);
        }
        catch (TimerCommittedException error)
        {
            var result = ToolFailure.Result(error.Message);
            result["timerCommitted"] = true;
            result["timerId"] = error.TimerId;
            return result;
        }
    }

    private JsonObject TimerSnapshot(SessionOwner owner) =>
        owner.Entry.WithState(state =>
        {
            var result = new JsonObject { ["agent"] = owner.Agent };
            foreach (var key in new[] { "currentNode", "model", "effort" })
                if (state.AuthorityEnvelope[key] is not null)
                    result[key] = state.AuthorityEnvelope[key]!.DeepClone();
            return result;
        });

    private void NormalizeTimerSettings(JsonObject row)
    {
        var model = TimerArguments.Optional(row["model"]);
        var effort = SessionWait.Text(row["effort"]);
        var catalog = models.Capture();
        var leaf = catalog.Resolve(model);
        if (model is null)
            row.Remove("model");
        else
            row["model"] = catalog.Canonical(model);
        if (effort is not null && leaf.AllowedEfforts.Contains(effort, StringComparer.Ordinal))
            row["effort"] = effort;
        else
            row.Remove("effort");
    }

    private async Task<JsonObject?> DeliverTimerAsync(JsonObject timer, TimeZoneInfo zone, CancellationToken shutdown)
    {
        var producerToken = producers?.StartupAborted ?? default;
        producerToken.ThrowIfCancellationRequested();
        if (TimerArguments.Script(timer))
        {
            using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(producerToken, shutdown);
            using var use =
                await UseExistingAsync(SessionWait.Text(timer["sessionId"])!, lifetime.Token, acceptedScriptDelivery: true)
                ?? throw new InvalidDataException("Timer owner Session not found.");
            var outcome = await RunOwnerScriptAsync(
                use.Owner,
                (JsonObject)timer["script"]!,
                "Timer owner lifetime is unavailable.",
                "timer",
                SessionWait.Text(timer["id"]),
                lifetime.Token,
                once: string.IsNullOrWhiteSpace(SessionWait.Text(timer["cron"]))
            );
            producerToken.ThrowIfCancellationRequested();
            if (outcome is JsonObject result && result["error"] is not null)
                Console.Error.WriteLine(
                    "Timer ToolScript failed: "
                        + SessionWait.Text(timer["id"])
                        + " "
                        + result.ToJsonText()
                );
            return outcome;
        }
        using var targetUse = MainTimers.Flag(timer["newSession"]) ? null
            : await UseRequiredAsync(SessionWait.Text(timer["sessionId"])!, producerToken);
        var target = targetUse?.Owner ?? await CreateTimerSessionAsync(timer, producerToken);
        using var admission = BeginOwnerMutation(target);
        await WaitForIdentityMutationAsync(target.Id, producerToken);
        producerToken.ThrowIfCancellationRequested();
        target.Entry.RequireIdentityAuthority();
        if (!IsCurrentOwner(target))
            throw new InvalidOperationException("Timer target lifetime is unavailable.");
        await target.Registry.Ingress.EnqueueTimerAsync(
            target.Id,
            new QueueItem(
                QueueItemType.Background,
                [new JsonObject { ["system"] = MainTimers.TriggeredMessage(timer, zone) }]
            )
        );
        Overview.InputAdmitted(target.Id, "timer", SessionWait.Text(timer["id"]));
        return new JsonObject { ["sessionId"] = target.Id };
    }

    /// <summary>
    /// Runs a verified webhook handler already started by its identity's delivery lane.
    /// </summary>
    internal async Task<JsonObject?> RunWebhookScriptAsync(
        string sessionId,
        JsonObject script,
        string webhookId, CancellationToken shutdown
    )
    {
        using var use = await UseExistingAsync(sessionId, shutdown, acceptedScriptDelivery: true) ?? throw new InvalidDataException("Webhook owner Session not found.");
        return await RunOwnerScriptAsync(
            use.Owner,
            script,
            "Webhook target lifetime is unavailable.",
            "webhook",
            webhookId,
            shutdown
        );
    }

    // Unattended ToolScript owned by one Session, shared by ToolScript timers and webhook handlers.
    private async Task<JsonObject?> RunOwnerScriptAsync(
        SessionOwner owner,
        JsonObject script,
        string unavailable,
        string origin,
        string? originId,
        CancellationToken shutdown,
        bool once = false
    )
    {
        using var input = BeginTransferInput(owner);
        await AdmitOwnerScriptAsync(owner, acceptedTimer: true, unavailable, shutdown);
        // A webhook handler counted as input when its delivery lane queued it.
        if (origin == "timer")
            Overview.InputAdmitted(owner.Id, "timer", originId);
        var dispatcher = OwnerScriptExecutor(owner, origin, originId, shutdown: shutdown, once: once);
        var outcome = await dispatcher.ExecuteAsync(
            new JsonObject { ["name"] = "run_script", ["args"] = script.DeepClone() },
            shutdown
        ) as JsonObject;
        if (
            shutdown.IsCancellationRequested
            && (SessionWait.Text(outcome?["status"]) == "cancelled"
                || ToolFailure.Code(outcome) == "tool_call_cancelled")
        )
            return new JsonObject
            {
                ["status"] = "interrupted",
                ["runId"] = outcome?["runId"]?.DeepClone(),
            };
        return outcome;
    }

    private async Task AdmitOwnerScriptAsync(
        SessionOwner owner,
        bool acceptedTimer,
        string unavailable,
        CancellationToken token
    )
    {
        using var admission = BeginOwnerMutation(owner, acceptedTimer);
        await WaitForIdentityMutationAsync(owner.Id, token);
        owner.Entry.RequireIdentityAuthority();
        if (!IsCurrentOwner(owner))
            throw new InvalidOperationException(unavailable);
    }

    // Admission fences the exact owner, not the script's nested mutations. The independent
    // dispatcher has no foreground batch, wait control or abort slot.
    private SessionToolExecutor OwnerScriptExecutor(
        SessionOwner owner,
        string origin,
        string? originId,
        GrantedToolScript? grant = null,
        CancellationToken shutdown = default,
        ScriptResume? resume = null,
        bool once = false
    ) =>
        new(
            AgentWorkspace(owner.Agent, pendingWrites, owner.Id),
            owner,
            this,
            tools,
            unattended: true,
            unattendedOrigin: origin,
            unattendedOriginId: originId,
            grantExecution: grant,
            unattendedOnce: once
        ) { ScriptShutdown = shutdown, ScriptResume = resume };

    private async Task<SessionOwner> CreateTimerSessionAsync(JsonObject timer, CancellationToken token)
    {
        var owner = AuthorizationTarget(SessionWait.Text(timer["sessionId"])!);
        var agent = TimerArguments.Optional(timer["agentName"]) ?? owner?.Agent ?? "main";
        if (!agents.Exists(agent) || !agents.DirectoryExists(agent))
            throw new InvalidDataException("Timer target Agent does not exist.");
        var settings = (JsonObject)timer.DeepClone();
        NormalizeTimerSettings(settings);
        var inherited = (SessionWait.Text(settings["model"]), SessionWait.Text(settings["effort"]));
        // The stored owner Node acts as a parent Node, so only within the owner's Agent.
        var node =
            SessionIdentity.Agent(SessionWait.Text(timer["sessionId"])!) == agent
                ? TimerArguments.Optional(timer["currentNode"])
                : null;
        var prefix = TimerArguments.Prefix(timer["sessionPrefix"]);
        using var creation = TrackCreation();
        while (true)
        {
            var name =
                TimerSessionName?.Invoke(prefix)
                ?? prefix
                    + "_"
                    + DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
                    + "_"
                    + Convert.ToHexStringLower(
                        System.Security.Cryptography.RandomNumberGenerator.GetBytes(2)
                    );
            var id = SessionIdentity.Build(agent, name);
            var key = CreationKey(id);
            await key.WaitAsync(token);
            try
            {
                if (await IdReservedAsync(id))
                    continue;
                return await CreateNamedLockedAsync(
                    agent,
                    name,
                    null,
                    null,
                    inherited,
                    null,
                    timerCreation: true,
                    timerNode: node
                );
            }
            finally
            {
                key.Release();
            }
        }
    }

    private async Task ReconcileTimerWaitsAsync(SessionOwner owner)
    {
        if (!IsCurrentOwner(owner))
            return;
        var waitId = owner.Entry.WithState(state => SessionWait.Text(state.Meta["wait"]?["id"]));
        foreach (var requested in timers.InternalOwners())
            if (ReferenceEquals(Find(requested), owner))
                await timers.ConsumeValidatedWaitAsync(requested, waitId);
    }
}
