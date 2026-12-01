using System.Text.Json.Nodes;
using Foxwarm.Tools;
using Foxwarm.ToolScript;

namespace Foxwarm.Sessions;

internal sealed partial class SessionManager
{
    private const string GrantUnavailable = "The requested skill run grant is unavailable.";

    internal string? GrantAgent(ToolAuthorizationPolicy? policy, string id) =>
        policy?.SkillRunGrants.GetValueOrDefault(id) is { } grant
            ? SessionCatalog.Text(Catalog.Get(grant.RunAs)?["agent"])
            : null;

    internal SkillRunGrant RequireSkillRunGrant(
        ToolAuthorizationPolicy policy,
        SkillRunRequester requester,
        JsonObject args
    )
    {
        if (
            SessionWait.Text(args["grant"]) is not { } id
            || !policy.SkillRunGrants.TryGetValue(id, out var grant)
            || SessionWait.Text(args["skillName"]) != grant.Skill
            || !grant.Callers.Any(caller => caller.Matches(requester))
            || GrantAgent(policy, grant.Id) is null
        )
            throw new ToolAuthorizationDeniedException(GrantUnavailable);
        return grant;
    }

    internal async Task<SkillRunGrant> RequireSkillRunGrantAsync(
        SessionOwner caller,
        JsonObject args,
        CancellationToken token
    ) =>
        RequireSkillRunGrant(
            await authorization.LoadAsync(token),
            SkillRunRequester.For(caller),
            args
        );

    internal async Task<SkillEntry> GrantedSkillHelpAsync(
        SessionOwner caller,
        JsonObject args,
        CancellationToken token
    )
    {
        var policy = await authorization.LoadAsync(token);
        var grant = RequireSkillRunGrant(policy, SkillRunRequester.For(caller), args);
        var assessment = await AssessToolAsync(
            caller,
            new("run_skill", "builtin", "run_skill", args),
            null,
            token,
            global: policy
        );
        if (assessment.Denied is not null)
            throw new ToolAuthorizationDeniedException(GrantUnavailable);
        return await SkillCatalog.ReadGrantedEntryAsync(
            grant.Skill,
            GrantAgent(policy, grant.Id)!,
            token
        );
    }

    internal async Task<JsonObject> StartGrantedSkillAsync(
        SkillRunGrant grant,
        SkillRunRequester requester,
        JsonObject args,
        CancellationToken lifetime,
        Action requireCaller,
        ToolScriptDetach? detach,
        CancellationToken token
    )
    {
        var started = DateTimeOffset.UtcNow;
        try
        {
            ToolRegistry.Keys(args, ["skillName", "grant", "args", "mode"]);
            var deadline = started.AddSeconds(grant.TimeoutSecs).ToUnixTimeMilliseconds();
            using var admission = CancellationTokenSource.CreateLinkedTokenSource(token, lifetime);
            admission.CancelAfter(
                TimeSpan.FromMilliseconds(
                    Math.Max(0, deadline - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds())
                )
            );
            var context = MakeGrantedContext(
                grant,
                requester,
                args,
                deadline,
                lifetime,
                requireCaller
            );
            await context.RequireAsync(admission.Token);
            var runner = await RequiredGrantRunnerAsync(grant, admission.Token);
            var entry = await SkillCatalog.ReadGrantedEntryAsync(
                grant.Skill,
                runner.Agent,
                admission.Token
            );
            admission.Token.ThrowIfCancellationRequested();
            var input = args["args"] ?? new JsonObject();
            Skills.ValidateArgs(entry.Run!.Args, input);
            var start = new JsonObject
            {
                ["code"] = entry.Code,
                ["args"] = input.DeepClone(),
                ["mode"] = SessionWait.Text(args["mode"]) ?? entry.Run.Mode,
            };
            var result = await RunGrantedScriptAsync(
                runner,
                "run_skill",
                start,
                context,
                detach,
                entry,
                token
            );
            RecordGrantedSkillCall(grant, requester, "run_skill", started, result);
            return result;
        }
        catch (OperationCanceledException)
            when (!token.IsCancellationRequested && !lifetime.IsCancellationRequested)
        {
            return ToolFailure.Result(
                "The skill run grant deadline expired.",
                "skill_run_grant_expired"
            );
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception error)
            when (error
                    is InvalidDataException
                        or IOException
                        or InvalidOperationException
                        or ArgumentException
                        or UnauthorizedAccessException
                        or NotSupportedException
                        or YamlDotNet.Core.YamlException
            )
        {
            return ToolFailure.Result("The granted skill could not run.", "skill_run_grant_failed");
        }
    }

    internal async Task<JsonObject?> GrantedSkillRecordAsync(
        string id,
        SkillRunRequester requester,
        CancellationToken token
    )
    {
        var record = await ToolScript.Store.ReadAsync(id, token);
        if (record?["skillRunGrant"] is not JsonObject)
            return null;
        ToolScriptRunStore.RequireGrantRequester(record, requester);
        return record;
    }

    internal JsonObject GrantedSkillInvocation(JsonObject record) =>
        (JsonObject)record["skillRunGrant"]!["invocation"]!.DeepClone();

    internal async Task<JsonObject> ContinueGrantedSkillAsync(
        JsonObject record,
        SkillRunGrant grant,
        SkillRunRequester requester,
        JsonObject args,
        CancellationToken lifetime,
        Action requireCaller,
        ToolScriptDetach? detach,
        CancellationToken token
    )
    {
        var started = DateTimeOffset.UtcNow;
        try
        {
            ToolRegistry.Keys(args, ["runId", "continuationId", "input", "timeoutSecs"]);
            ToolScriptRunStore.RequireGrantRequester(record, requester);
            var metadata = record["skillRunGrant"]!;
            if (
                !JsonNode.DeepEquals(metadata["grant"], grant.ToJson())
                || SessionWait.Text(record["ownerSessionId"]) != grant.RunAs
            )
                throw new ToolAuthorizationDeniedException(GrantUnavailable);
            if (GrantedToolScript.Expired(record))
                return GrantedToolScript.Project(record);
            var deadline = (long)MainToolScript.Number(metadata["deadlineAt"], 0);
            var context = MakeGrantedContext(
                grant,
                requester,
                GrantedSkillInvocation(record),
                deadline,
                lifetime,
                requireCaller
            );
            await context.RequireAsync(token);
            var runner = await RequiredGrantRunnerAsync(grant, token);
            var result = await RunGrantedScriptAsync(
                runner,
                "continue_script",
                args,
                context,
                detach,
                null,
                token
            );
            RecordGrantedSkillCall(grant, requester, "continue_script", started, result);
            return result;
        }
        catch (OperationCanceledException)
            when (GrantedToolScript.Expired(record) && !token.IsCancellationRequested)
        {
            return GrantedToolScript.Project(record);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception error)
            when (error
                    is InvalidDataException
                        or IOException
                        or InvalidOperationException
                        or ArgumentException
                        or UnauthorizedAccessException
                        or NotSupportedException
            )
        {
            return ToolFailure.Result(
                "The granted skill could not continue.",
                "skill_run_grant_failed"
            );
        }
    }

    private void RecordGrantedSkillCall(
        SkillRunGrant grant,
        SkillRunRequester requester,
        string invocation,
        DateTimeOffset started,
        JsonObject result
    ) =>
        Activity.RecordDirect(() =>
            ArchiveToolEffects.FromDirectCall(
                requester.Session,
                requester.Agent,
                "grant-request",
                started.ToUnixTimeMilliseconds(),
                new JsonObject
                {
                    ["source"] = "builtin",
                    ["grantId"] = grant.Id,
                    ["requester"] = requester.ToJson(),
                    ["runAs"] = grant.RunAs,
                },
                invocation,
                null,
                result,
                null,
                null,
                SessionWait.Text(result["runId"])
            )
        );

    private GrantedToolScript MakeGrantedContext(
        SkillRunGrant grant,
        SkillRunRequester requester,
        JsonObject args,
        long deadline,
        CancellationToken lifetime,
        Action requireCaller
    ) =>
        new(
            grant,
            requester,
            (JsonObject)args.DeepClone(),
            deadline,
            lifetime,
            async token =>
            {
                token.ThrowIfCancellationRequested();
                if (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() >= deadline)
                    throw new OperationCanceledException("The skill run grant deadline expired.");
                requireCaller();
                var policy = await authorization.LoadAsync(token);
                var current = RequireSkillRunGrant(policy, requester, args);
                if (!JsonNode.DeepEquals(current.ToJson(), grant.ToJson()))
                    throw new ToolAuthorizationDeniedException(GrantUnavailable);
            }
        );

    private async Task<SessionOwner> RequiredGrantRunnerAsync(
        SkillRunGrant grant,
        CancellationToken token
    )
    {
        var runner = await GetExistingAsync(grant.RunAs, token);
        if (runner is null || runner.Id != grant.RunAs || !IsCurrentOwner(runner))
            throw new ToolAuthorizationDeniedException(GrantUnavailable);
        return runner;
    }

    private Task<JsonObject> RunGrantedScriptAsync(
        SessionOwner runner,
        string tool,
        JsonObject args,
        GrantedToolScript grant,
        ToolScriptDetach? detach,
        SkillEntry? entry,
        CancellationToken token
    )
    {
        // Owner-scoped authorization, delivery and mutation flows use AsyncLocal. Only the
        // explicit requester, cancellation and detach capabilities cross into the runner.
        if (ExecutionContext.IsFlowSuppressed())
            return Task.Run(Run);
        using (ExecutionContext.SuppressFlow())
            return Task.Run(Run);

        async Task<JsonObject> Run()
        {
            await AdmitOwnerScriptAsync(runner, acceptedTimer: false, GrantUnavailable, token);
            var executor = OwnerScriptExecutor(runner, "grant", grant.Grant.Id, grant);
            return await executor.ExecuteToolScriptAsync(tool, args, token, entry, grant, detach);
        }
    }
}
