using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.ToolScript;

internal sealed partial class MainToolScript : IAsyncDisposable
{
    private readonly IToolScriptRunStore store;

    /// <summary>
    /// Admission of one Monty process (the tenant's ToolScript limit); null admits at once.
    /// </summary>
    internal Func<bool, CancellationToken, ValueTask<IDisposable>>? AdmitWorker { get; set; }
    internal Action<int>? WorkerStarted { get; set; }
    internal Func<CancellationToken, ValueTask<IDisposable>>? AdmitProcess { get; set; }

    // Runs after a worker's disposal; a test makes that disposal fail.
    internal Func<Task>? WorkerDisposedForTest { get; set; }
    private readonly string binary;
    private readonly ConcurrentDictionary<string, ActiveRun> active = new(StringComparer.Ordinal);
    private volatile bool closing;
    private readonly HashSet<TaskCompletionSource> activities = [];
    private readonly object gate = new();
    internal IToolScriptRunStore Store => store;

    internal bool HasActiveRuns => !active.IsEmpty;

    private sealed class ActiveRun : IDisposable
    {
        internal readonly JsonObject Record;
        internal readonly ToolScriptContext Context;
        internal readonly CancellationTokenSource Cancel;
        private readonly CancellationTokenSource hostCancellation;
        internal readonly CancellationToken Caller;
        internal readonly CancellationToken Token;
        internal readonly string RecordOwner;
        internal volatile string? CommittedStatus;
        internal readonly TaskCompletionSource Settled = new(TaskCreationOptions.RunContinuationsAsynchronously);

        internal ActiveRun(JsonObject record, ToolScriptContext context, CancellationToken token)
        {
            Record = record;
            Context = context;
            RecordOwner = Required(record, "ownerSessionId");
            // Foreground cancellation fences host effects; explicit run/shutdown cancellation owns the VM lifetime.
            Caller = token;
            if (context.Grant is { } granted)
            {
                Cancel = CancellationTokenSource.CreateLinkedTokenSource(
                    context.Owner.Entry.IdentityLossToken,
                    granted.Lifetime,
                    context.Shutdown,
                    token
                );
                var left = granted.Deadline - Now();
                if (left <= 0)
                    Cancel.Cancel();
                else
                    Cancel.CancelAfter(TimeSpan.FromMilliseconds(left));
            }
            else
                Cancel = context.Shutdown.CanBeCanceled
                    ? CancellationTokenSource.CreateLinkedTokenSource(context.Shutdown)
                    : new CancellationTokenSource();
            hostCancellation = CancellationTokenSource.CreateLinkedTokenSource(token, Cancel.Token);
            Token = hostCancellation.Token;
            CommittedStatus = record["snapshotBase64"] is not null ? "waiting" : null;
        }

        internal void RequireHostAdmission()
        {
            Cancel.Token.ThrowIfCancellationRequested();
            if (Caller.IsCancellationRequested)
                throw new InvalidOperationException(
                    $"Tool call was not started because {Context.Owner.Entry.ToolCancellationSource} cancelled it; it was not executed."
                );
        }

        public void Dispose()
        {
            Settled.TrySetResult();
            hostCancellation.Dispose();
            Cancel.Dispose();
        }

        internal void RequestCancel()
        {
            // A stale observer can race only with settled-owner disposal; no mutable record is read.
            try
            {
                Cancel.Cancel();
            }
            catch (ObjectDisposedException) { }
        }
    }

    internal MainToolScript(string root, string? binary = null)
        : this(new ToolScriptRunStore(root), binary) { }

    internal MainToolScript(IToolScriptRunStore store, string? binary = null)
    {
        this.store = store;
        this.binary = Path.GetFullPath(
            binary
                ?? Path.Combine(
                    AppContext.BaseDirectory,
                    "ToolScript",
                    "native",
                    OperatingSystem.IsWindows() ? "monty.exe" : "monty"
                )
        );
    }

    internal async Task<JsonObject> ExecuteAsync(
        string name,
        JsonObject args,
        ToolScriptContext context,
        CancellationToken token
    )
    {
        var activity = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        lock (gate)
        {
            if (closing)
                throw new InvalidOperationException("ToolScript host is closing.");
            activities.Add(activity);
        }
        try
        {
            return await ExecuteAdmittedAsync(name, args, context, token);
        }
        finally
        {
            lock (gate)
                activities.Remove(activity);
            activity.TrySetResult();
        }
    }

    private async Task<JsonObject> ExecuteAdmittedAsync(
        string name,
        JsonObject args,
        ToolScriptContext context,
        CancellationToken token
    )
    {
        token.ThrowIfCancellationRequested();
        new ToolScriptDataBudget().JsonValue(args);
        switch (name)
        {
            case "run_script":
            case "start_toolscript_run":
                return await StartAsync(args, context, name == "start_toolscript_run", token);
            case "continue_script":
                return await ContinueAsync(args, context, token);
            case "get_toolscript_run":
                return await ReadOwnedRunAsync(
                    Required(args, "runId"),
                    context.LiteralOwner,
                    token
                );
            case "list_toolscript_runs":
                var count = Number(args["limit"], 20);
                var limit = double.IsFinite(count)
                    ? (int)Math.Clamp(Math.Truncate(count), 1, 200)
                    : 20;
                var status = Text(args["status"]);
                // Filter and project against the same grant deadline.
                var asOf = Now();
                var indexing = store.IsIndexing;
                var rows = await store.ListAsync(
                    context.LiteralOwner,
                    limit,
                    status,
                    asOf,
                    token,
                    SkillRunRequester.For(context.Owner)
                );
                // Granted entries include diagnostics when listed by their execution owner.
                var output = new JsonArray();
                foreach (var row in rows)
                {
                    if (row["skillRunGrant"] is not null)
                    {
                        if (Text(row["ownerSessionId"]) == context.LiteralOwner)
                        {
                            output.Add(Project(row, lean: false, executionOwner: true, asOf: asOf));
                            continue;
                        }
                        var grant = GrantedToolScript.Project(row, asOf);
                        output.Add(
                            new JsonObject
                            {
                                ["runId"] = grant["runId"]?.DeepClone(),
                                ["status"] = grant["status"]?.DeepClone(),
                            }
                        );
                        continue;
                    }
                    var summary = new JsonObject();
                    foreach (
                        var key in new[]
                        {
                            "runId",
                            "status",
                            "mode",
                            "scriptPath",
                            "createdAt",
                            "completedAt",
                        }
                    )
                        if (row[key] is { } value)
                            summary[key] = value.DeepClone();
                    output.Add(summary);
                }
                var list = new JsonObject { ["runs"] = output };
                if (indexing)
                    list["notice"] = "Older runs are still being indexed.";
                return list;
            case "cancel_toolscript_run":
                return await CancelAsync(Required(args, "runId"), context, token);
            default:
                throw new InvalidDataException("Unknown ToolScript tool.");
        }
    }

    private async Task<JsonObject> StartAsync(
        JsonObject args,
        ToolScriptContext context,
        bool background,
        CancellationToken token
    )
    {
        if (closing)
            throw new InvalidOperationException("ToolScript host is closing.");
        var requestedTimeout = args["timeoutSecs"];
        args = NormalizeStartArgs(args, background);
        // The compatibility starter keeps the slice contract of existing automation.
        var detachable =
            !background && context.Detach is not null && Text(args["mode"]) == "background";
        string? warning = null;
        var supplied = Text(args["code"]);
        var file = Text(args["filePath"]) is { } filePath ? SessionGoal.Trim(filePath) : null;
        var sourceNode = Foxwarm.Tools.ToolRegistry.ToolScriptSourceNode(
            args,
            context.SourceNode
                ?? SessionManager.ResolveExecutionNode(
                    context.Owner.Entry.Snapshot().AuthorityEnvelope
                )
        );
        string code;
        string path;
        if (supplied is not null)
        {
            code = supplied;
            path = context.SourceSkill?.Path ?? "<inline>";
        }
        else
            (path, code) = await context.ReadSource(
                SessionGoal.Trim(file!),
                new ToolScriptDataBudget(),
                token
            );
        var prep = new ToolScriptDataBudget();
        prep.JsonValue(args);
        var input = args["args"]!.DeepClone();
        prep.Charge(8L * System.Text.Encoding.UTF8.GetByteCount(code));
        if (Regex.IsMatch(code, @"^\s*def\s+main\s*\(\s*args\b", RegexOptions.Multiline))
            code = code.TrimEnd() + "\n\nmain(args)\n";
        var seconds = Number(args["timeoutSecs"], 30);
        if (detachable)
            (seconds, warning) = DetachWait(requestedTimeout, DefaultDetachWait);
        var mode = Text(args["mode"])!;
        while (true)
        {
            var id =
                (context.Grant is null ? "tsr_" : ToolScriptRunStore.GrantRunPrefix)
                + Now()
                + "_"
                + System
                    .Security.Cryptography.RandomNumberGenerator.GetHexString(8)
                    .ToLowerInvariant();
            var lane = await store.AcquireAsync(id, token);
            if (store.Exists(id))
            {
                lane.Dispose();
                continue;
            }
            var now = Now();
            var record = new JsonObject
            {
                ["runId"] = id,
                ["mode"] = mode,
                ["status"] = "running",
                ["ownerSessionId"] = context.Owner.Id,
                ["agentName"] = context.Owner.Agent,
                ["filePath"] = file ?? "<inline>",
                ["scriptPath"] = path,
                ["scriptName"] = path == "<inline>" ? "inline.py" : Path.GetFileName(path),
                ["vmRuntime"] = RuntimeIdentity(),
                ["stdout"] = "",
                ["executedTools"] = new JsonArray(),
                // Image provenance: present from the start on every run this code begins, so a
                // checkpoint without it began before image admission (see MainToolScript.Images).
                ["producedImages"] = new JsonArray(),
                ["relatedManagedSessions"] = new JsonArray(),
                ["hostCallCount"] = 0,
                ["timeoutSecs"] = seconds,
                ["createdAt"] = now,
                ["updatedAt"] = now,
                ["startedAt"] = now,
            };
            if (context.Grant is { } grant)
                record["skillRunGrant"] = grant.Record();
            if (sourceNode is not null)
                record["sourceNode"] = sourceNode;
            if (context.SourceSkill is { } skill)
                record["sourceSkill"] = skill.Provenance();
            if (detachable)
            {
                record["detachable"] = true;
                return await RunDetachableAsync(record, lane, context, token, warning, code, input);
            }
            using (lane)
                return await RunAsync(record, context, token, code, input, resume: null);
        }
    }

    // Shared starter intent normalization. No source reads or owner routing occur here.
    internal static JsonObject NormalizeStartArgs(JsonObject args, bool background = false)
    {
        var mode = Mode(args, background);
        var timeout = Timeout(args["timeoutSecs"], 30);
        var budget = new ToolScriptDataBudget();
        budget.JsonValue(args);
        JsonNode input;
        if (args["args"] is JsonObject primary)
            input = primary.DeepClone();
        else if (args.ContainsKey("argsJson"))
        {
            var json = Required(args, "argsJson");
            input =
                budget.ParseJson(System.Text.Encoding.UTF8.GetBytes(json))
                ?? throw new InvalidDataException("ToolScript argsJson must parse as an object.");
            if (input is not JsonObject)
                throw new InvalidDataException("ToolScript argsJson must parse as an object.");
        }
        else if (args.ContainsKey("args"))
            throw new InvalidDataException(
                "ToolScript args must be an object, or provide argsJson."
            );
        else
            input = new JsonObject();
        _ = Foxwarm.Tools.ToolRegistry.ToolScriptSourceNode(args, "master");
        var code = Text(args["code"]);
        var file = Text(args["filePath"]);
        var inline = !string.IsNullOrWhiteSpace(code);
        if (!inline && string.IsNullOrWhiteSpace(file))
            throw new InvalidDataException("Supply code or filePath for run_script.");
        var normalized = new JsonObject
        {
            [inline ? "code" : "filePath"] = inline ? code : file,
            ["args"] = input,
            ["mode"] = mode,
            ["timeoutSecs"] = timeout,
        };
        if (!inline && args.ContainsKey("node"))
            normalized["node"] = args["node"]?.DeepClone();
        return normalized;
    }

    internal static bool Compatible(JsonObject record) =>
        record["vmRuntime"] is JsonObject identity
        && Text(identity["engine"]) == "@pydantic/monty"
        && Text(identity["version"]) == MontyWorker.Version
        && Text(identity["snapshotFormat"]) == MontyWorker.SnapshotFormat;

    internal static JsonObject ListenerOutcome(JsonObject record) => Project(record, true, "");

    private async Task<JsonObject> ContinueAsync(
        JsonObject args,
        ToolScriptContext context,
        CancellationToken token
    )
    {
        var id = Required(args, "runId");
        if (active.ContainsKey(id))
            throw new InvalidOperationException("ToolScript run is already executing.");
        var lane = await store.AcquireAsync(id, token);
        var handedOff = false;
        try
        {
            var record = await RequiredAsync(id, context, token);
            ToolScriptRunStore.RequireUnmanaged(record);
            if (record["skillRunGrant"] is not null)
            {
                if (context.Grant is null)
                    throw new InvalidDataException(
                        "A granted run must be continued by its requester."
                    );
                if (GrantedToolScript.Expired(record))
                    return GrantedToolScript.Project(record);
            }
            var waiting = record["waiting"] as JsonObject;
            if (
                Text(record["status"]) != "waiting"
                || waiting is null
                || Text(record["snapshotBase64"]) is not { Length: > 0 }
            )
                throw new InvalidDataException(
                    "ToolScript run is not waiting for continue_script."
                );
            if (Required(args, "continuationId") != Text(waiting["continuationId"]))
                throw new InvalidDataException(
                    "continuationId does not match the pending ToolScript continuation."
                );
            var automatic = Text(waiting["reason"]) is "receive" or "restart";
            if (automatic != (context.Automatic is not null))
                throw new InvalidDataException("A receive checkpoint resumes automatically.");
            if (record["listening"] is not null && !automatic && context.Detach is null)
                throw new InvalidDataException("Continue a listening script from a model turn.");
            if (!Compatible(record))
                throw new NotSupportedException(
                    "ToolScript snapshot runtime is incompatible. The historical record and snapshot were retained."
                );
            _ = new ToolScriptStdout(Text(record["stdout"]) ?? ""); // Reject over-budget old output before record mutation.
            JsonObject resume;
            if (Text(waiting["reason"]) == "receive")
                resume = new JsonObject { ["mode"] = "return", ["value"] = context.Automatic!.Message?.DeepClone() };
            else if (Text(waiting["reason"]) == "agent")
                resume = new JsonObject
                {
                    ["mode"] = "return",
                    ["value"] = args["input"]?.DeepClone(),
                };
            else if (
                Text(waiting["reason"]) is "timeout" or "restart"
                && waiting["timeout"]?["pendingResume"] is JsonObject pending
            )
                resume = (JsonObject)pending.DeepClone();
            else
                throw new InvalidDataException(
                    "ToolScript waiting record has no supported pending resume payload."
                );
            var snapshotText = Required(record, "snapshotBase64");
            var budget = new ToolScriptDataBudget();
            budget.Retain(
                System.Text.Encoding.UTF8.GetByteCount(Text(record["stdout"]) ?? ""),
                snapshotText.Length * 3L / 4
            );
            budget.JsonValue(record, "stdout", "snapshotBase64");
            budget.Charge(4L * snapshotText.Length * 3 / 4);
            var snapshot = Convert.FromBase64String(snapshotText); // Invalid old encoding must not enter the write lane as running.
            // A run started under the detach contract keeps it for every attended continuation.
            if (
                context.Detach is not null
                && record["detachable"] is JsonValue flag
                && flag.TryGetValue<bool>(out var detachable)
                && detachable
            )
            {
                string? warning = null;
                if (
                    context.Grant is null
                    && args["timeoutSecs"] is not null
                    && Text(args["timeoutSecs"]) != ""
                )
                {
                    (var seconds, warning) = DetachWait(args["timeoutSecs"], DefaultDetachWait);
                    record["timeoutSecs"] = seconds;
                }
                handedOff = true;
                return await RunDetachableAsync(
                    record,
                    lane,
                    context,
                    token,
                    warning,
                    null,
                    null,
                    resume,
                    snapshot
                );
            }
            if (context.Grant is null && !automatic)
                record["timeoutSecs"] = Timeout(
                    args["timeoutSecs"],
                    Number(record["timeoutSecs"], 30)
                );
            token.ThrowIfCancellationRequested();
            // Shutdown can interrupt scheduling and approval. Once admitted, a listening
            // slice settles its host call within the shared shutdown grace window.
            return await RunAsync(record, context, automatic ? CancellationToken.None : token, null, null, resume, snapshot);
        }
        finally
        {
            if (!handedOff)
                lane.Dispose();
        }
    }

    /// <summary>Returns a run's inspection projection, as get_toolscript_run does.</summary>
    internal async Task<JsonObject> ReadOwnedRunAsync(
        string runId,
        string owner,
        CancellationToken token
    )
    {
        var record =
            await store.ReadAsync(runId, token)
            ?? throw new InvalidDataException("ToolScript run not found: " + runId);
        if (Text(record["ownerSessionId"]) == owner)
            return Project(record, lean: false, executionOwner: true);
        if (record["skillRunGrant"] is not null)
            ToolScriptRunStore.RequireGrantRequester(
                record,
                new(SessionIdentity.Agent(owner), owner)
            );
        else
            ToolScriptRunStore.RequireOwned(record, owner);
        return Project(record, lean: false);
    }

    private async Task<JsonObject> RequiredAsync(
        string id,
        ToolScriptContext context,
        CancellationToken token
    )
    {
        var record =
            await store.ReadAsync(id, token)
            ?? throw new InvalidDataException("ToolScript run not found: " + id);
        if (record["skillRunGrant"] is not null)
            ToolScriptRunStore.RequireGrantRequester(
                record,
                context.Grant?.Requester ?? SkillRunRequester.For(context.Owner)
            );
        else
            ToolScriptRunStore.RequireOwned(record, context.LiteralOwner);
        return record;
    }

    private async Task<JsonObject> CancelAsync(
        string id,
        ToolScriptContext context,
        CancellationToken token
    )
    {
        if (active.TryGetValue(id, out var run))
        {
            if (
                run.Context.Grant is { } grant
                    ? grant.Requester != SkillRunRequester.For(context.Owner)
                    : run.RecordOwner != context.LiteralOwner
            )
                throw new InvalidDataException("ToolScript run is not owned by this session.");
            run.RequestCancel();
            return new JsonObject
            {
                ["runId"] = id,
                ["status"] = run.CommittedStatus ?? "running",
                ["cancellationRequested"] = true,
            };
        }
        using var lane = await store.AcquireAsync(id, token);
        var record = await RequiredAsync(id, context, token);
        ToolScriptRunStore.RequireUnmanaged(record);
        _ = new ToolScriptStdout(Text(record["stdout"]) ?? "");
        if (Text(record["status"]) is "completed" or "failed" or "cancelled")
            return Project(record, false);
        record["status"] = "cancelled";
        record.Remove("snapshotBase64");
        record.Remove("waiting");
        record["updatedAt"] = Now();
        record["cancelledAt"] = Now();
        await store.WriteAsync(record, token);
        if (record["listening"] is not null)
            context.Sessions!.SignalListener(id);
        return Project(record, false);
    }

    internal void CancelForegroundForShutdown(SessionEntry entry)
    {
        // Stop may already have taken the foreground handle. Unattended deliveries own their deadline.
        foreach (var run in active.Values)
            if (
                ReferenceEquals(run.Context.Owner.Entry, entry)
                && !run.Context.Shutdown.CanBeCanceled
                && run.Caller.IsCancellationRequested
            )
                run.RequestCancel();
    }

    // Each unattended scheduler closes admission first. The deadline covers the VM, its
    // started effects and the scheduler's own result publication, not unrelated work.
    internal static async Task DrainUnattendedAsync(Task settled, CancellationTokenSource shutdown)
    {
        if (!settled.IsCompleted)
            shutdown.CancelAfter(SessionTurnRunner.ShutdownGrace);
        try
        {
            await settled.WaitAsync(
                SessionTurnRunner.ShutdownGrace + SessionTurnRunner.CancellationGrace
            );
        }
        catch (TimeoutException error) when (!settled.IsFaulted)
        {
            throw new SessionTurnDrainException(error);
        }
    }

    internal void BeginShutdown()
    {
        ActiveRun[] runs;
        lock (gate)
        {
            closing = true;
            runs = active.Values.ToArray();
        }
        foreach (var run in runs)
            run.RequestCancel();
    }

    internal async Task DrainAsync()
    {
        Task[] pending;
        lock (gate)
            pending = activities.Select(activity => activity.Task).ToArray();
        await Task.WhenAll(pending);
    }

    public async ValueTask DisposeAsync()
    {
        BeginShutdown();
        await DrainAsync();
    }

    private static string? Text(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;

    private static string Required(JsonObject args, string key) =>
        Text(args[key]) is { Length: > 0 } text
            ? text
            : throw new InvalidDataException(key + " is required.");

    private static long Now() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    internal static double Number(JsonNode? node, double fallback) =>
        node is JsonValue value
            ? value.TryGetValue<double>(out var number)
                ? number
                : value.TryGetValue<long>(out var integer)
                    ? integer
                    : value.TryGetValue<int>(out var int32)
                        ? int32
                        : fallback
            : fallback;

    /// <summary>Whole milliseconds for recorded ToolScript and tool timings.</summary>
    internal static long WholeMilliseconds(TimeSpan elapsed) =>
        (long)Math.Round(elapsed.TotalMilliseconds, MidpointRounding.AwayFromZero);

    private static double Timeout(JsonNode? node, double fallback)
    {
        if (node is null || Text(node) == "")
            return fallback;
        var number = Number(node, double.NaN);
        return double.IsFinite(number) && number > 0
            ? number
            : throw new InvalidDataException("timeoutSecs must be a positive number.");
    }

    private static string Mode(JsonObject args, bool background)
    {
        JsonNode? value = args["mode"] ?? args["runMode"] ?? args["background"];
        if (background)
            value = Truthy(args["mode"]) ? args["mode"] : JsonValue.Create("background");
        if (value is null || Text(value) == "")
            return "foreground";
        if (value is JsonValue scalar && scalar.TryGetValue<bool>(out var flag))
            return flag ? "background" : "foreground";
        var text = Text(value);
        return text is "foreground" or "background"
            ? text
            : throw new InvalidDataException("mode must be foreground or background.");
    }

    private static bool Truthy(JsonNode? value) =>
        value switch
        {
            null => false,
            JsonValue scalar when scalar.TryGetValue<bool>(out var flag) => flag,
            JsonValue scalar when scalar.TryGetValue<string>(out var text) => text.Length > 0,
            JsonValue scalar when scalar.TryGetValue<double>(out var number) => number != 0
                && !double.IsNaN(number),
            _ => true,
        };

    private static JsonObject RuntimeIdentity() =>
        new()
        {
            ["engine"] = "@pydantic/monty",
            ["version"] = MontyWorker.Version,
            ["snapshotFormat"] = MontyWorker.SnapshotFormat,
        };
}
