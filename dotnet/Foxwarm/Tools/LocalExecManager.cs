using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Nodes;
using Foxwarm.Sessions;
using Foxwarm.ToolScript;

namespace Foxwarm.Tools;

/// <summary>Main's persistent native and primitive-provider exec owner. Cwd is not an OS sandbox.</summary>
internal sealed partial class LocalExecManager : IAsyncDisposable
{
    internal static bool IsSupported => ExecNative.Supported;
    private readonly Foxwarm.Storage.IStateDocument registryFile;
    private readonly Func<string, string> workspaceForSession;
    private readonly Func<string, string> agentForSession;
    private readonly Func<string, string> resolveLifetime;
    private readonly Func<string, string, string, Task> notify;
    private readonly ConcurrentDictionary<string, ExecRecord> pending = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, SemaphoreSlim> completionGates = new(
        StringComparer.Ordinal
    );
    private readonly SemaphoreSlim mutation = new(1, 1);
    private readonly SemaphoreSlim reconciliation = new(1, 1);
    private readonly Dictionary<string, string?> reserved = new(StringComparer.Ordinal);
    private readonly List<string> recent = [];
    private readonly object initializationGate = new();
    private Task? registration;
    private CancellationTokenSource? reconcileStop;
    private Task? reconcileTask;
    private volatile bool closing;
    internal Func<long> Now { get; init; } = () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    internal Func<string, string, bool>? RemoteIdentityReserved { get; set; }
    internal Func<string, string, ProviderExecDestination?, ProviderExecBackend>? ResolveProviderBackend { get; set; }

    // Resolves exec.secretEnv values just before launch; set by the host when a store exists.
    internal Func<JsonObject, IReadOnlyDictionary<string, string>?>? SecretEnvironment { get; set; }
    internal JsonObject[] Tracked => pending.Values.Select(record => record.ToJson()).ToArray();

    private sealed record ExecRecord(
        string SessionId,
        string Id,
        string Command,
        string Cwd,
        string AgentName,
        string NodeId,
        string LogPath,
        long StartedAt,
        bool Notify,
        long? Pid = null,
        string? StatusPath = null,
        string? CwdPath = null,
        string? CwdRaw = null,
        string? CwdSource = null,
        bool Recovered = false,
        string? ProcessStartTicks = null,
        string? ProviderId = null,
        string? Reference = null,
        string? CompletionCapability = null,
        long? StopRequestedAt = null,
        string? Summary = null,
        ProviderExecDestination? Destination = null
    )
    {
        internal ExecObservation Observation { get; init; } = new();

        // The stated summary as written, not persisted: admission masks secrets, then shortens it.
        internal string? Purpose { get; init; }

        internal JsonObject ToJson()
        {
            var value = new JsonObject
            {
                ["id"] = Id,
                ["sessionId"] = SessionId,
                ["agentName"] = AgentName,
                ["nodeId"] = NodeId,
                ["command"] = Command,
                ["initialCwd"] = Cwd,
                ["logPath"] = LogPath,
                ["startedAt"] = StartedAt,
                ["notifyOnCompletion"] = Notify,
            };
            if (Pid is not null)
                value["pid"] = Pid;
            if (StatusPath is not null)
                value["statusPath"] = StatusPath;
            if (CwdPath is not null)
                value["cwdPath"] = CwdPath;
            if (CwdRaw is not null)
                value["cwdRaw"] = CwdRaw;
            if (CwdSource is not null)
                value["cwdSource"] = CwdSource;
            if (Recovered)
                value["recoveredAfterRestart"] = true;
            if (ProcessStartTicks is not null)
                value["processStartTicks"] = ProcessStartTicks;
            if (ProviderId is not null)
            {
                value["backend"] = new JsonObject
                {
                    ["providerId"] = ProviderId,
                    ["ref"] = Reference,
                };
                if (Destination is not null)
                    value["backend"]!["resourceNamespace"] = Destination.ResourceNamespace;
            }
            if (Observation.Cwd is string cwd)
                value["resolvedCwd"] = cwd;
            if (CompletionCapability is not null)
                value["completionCapability"] = CompletionCapability;
            if (StopRequestedAt is not null)
                value["stopRequestedAt"] = StopRequestedAt;
            if (Summary is not null)
                value["summary"] = Summary;
            return value;
        }
    }

    private sealed class ExecObservation
    {
        internal string? Cwd;
        internal Task<JsonObject?>? Poll;

        // When reconciliation last asked, as a Stopwatch timestamp.
        internal long? ScheduledPoll;
    }

    internal LocalExecManager(
        string dataRoot,
        Func<string, string> workspaceForSession,
        Func<string, string, string, Task> notify,
        Func<string, string>? resolveLifetime = null,
        Func<string, string>? agentForSession = null,
        Foxwarm.Storage.IStateDocuments? documents = null
    )
    {
        registryFile = (documents ?? new Foxwarm.Storage.FileStateDocuments(dataRoot)).Open(
            Foxwarm.Storage.StateDocumentName.RunningExec
        );
        this.workspaceForSession = workspaceForSession;
        this.notify = notify;
        this.resolveLifetime = resolveLifetime ?? (id => id);
        this.agentForSession = agentForSession ?? (_ => "main");
    }

    internal void RebindIdentity(string oldId, string newId) =>
        completionGates[newId] = completionGates.GetOrAdd(oldId, _ => new(1, 1));

    internal string[] OwnerIds =>
        pending
            .Values.Select(record => resolveLifetime(record.SessionId))
            .Distinct(StringComparer.Ordinal)
            .ToArray();

    internal bool IsOwnedActive(string sessionId, string execId) =>
        pending.TryGetValue(execId, out var record)
        && resolveLifetime(record.SessionId) == sessionId;

    internal void BeginShutdown() => closing = true;

    internal async Task InitializeAsync(Func<string, bool> hasSession)
    {
        await RegisterRecordsAsync(hasSession);
        await ReconcileNowAsync();
        StartReconciliation();
    }

    internal Task RegisterRecordsAsync(Func<string, bool> hasSession)
    {
        lock (initializationGate)
            return registration ??= LoadAsync(hasSession);
    }

    internal int TrackedCount => pending.Count;

    private async Task LoadAsync(Func<string, bool> hasSession)
    {
        if (!IsSupported)
            return;
        JsonObject? data;
        try
        {
            if (await registryFile.ReadTextAsync() is not { } text)
                return;
            data = JsonNode.Parse(text) as JsonObject;
        }
        catch (System.Text.Json.JsonException)
        {
            Console.Error.WriteLine("Failed to load running exec registry: invalid JSON.");
            return;
        }
        if (data is null)
            return;
        if (data["recentExecIds"] is JsonArray ids)
            recent.AddRange(
                ids.Select(value =>
                        value is JsonValue scalar && scalar.TryGetValue<string>(out var id)
                            ? id
                            : null
                    )
                    .OfType<string>()
                    .Where(SupportedId)
                    .Distinct(StringComparer.Ordinal)
                    .TakeLast(1024)
            );
        var changed = false;
        foreach (var raw in (data["execs"] as JsonArray ?? []).OfType<JsonObject>())
        {
            var id = Text(raw, "id");
            var session = Text(raw, "sessionId");
            var log = Text(raw, "logPath");
            var started = SessionWait.Number(raw["startedAt"]);
            var backend = raw["backend"] as JsonObject;
            var provider = backend is null ? null : Text(backend, "providerId");
            var reference = backend is null ? null : Text(backend, "ref");
            ProviderExecDestination? destination = null;
            if (backend?.TryGetPropertyValue("resourceNamespace", out var binding) == true)
            {
                var resourceNamespace = SessionWait.Text(binding);
                if (binding is not null && string.IsNullOrEmpty(resourceNamespace)) continue;
                destination = new(resourceNamespace);
            }
            var pid = SessionWait.Number(raw["pid"]);
            if (
                id is null
                || !SupportedId(id)
                || log is null
                || started is null
                || !double.IsFinite(started.Value)
                || raw.ContainsKey("externalOwner")
                || (raw.ContainsKey("backend") && (provider is null || reference is null))
                || (
                    provider is null
                    && (
                        Text(raw, "statusPath") is null
                        || pid is null
                        || !double.IsFinite(pid.Value)
                    )
                )
            )
                continue;
            if (session is null || !hasSession(resolveLifetime(session)))
                throw new InvalidDataException(
                    "Exec tracking references a missing or foreign Session authority."
                );
            var agent = Text(raw, "agentName") is { Length: > 0 } name ? name : "main";
            var record = new ExecRecord(
                session,
                id,
                Text(raw, "command") ?? "",
                Text(raw, "initialCwd") is { Length: > 0 } cwd
                    ? cwd
                    : workspaceForSession(resolveLifetime(session)),
                agent,
                Text(raw, "nodeId") is { Length: > 0 } node ? node : "master",
                log,
                checked((long)started.Value),
                true,
                pid is null ? null : checked((long)pid.Value),
                Text(raw, "statusPath"),
                Text(raw, "cwdPath") ?? log + ".cwd.txt",
                Text(raw, "cwdRaw"),
                Text(raw, "cwdSource"),
                raw["recoveredAfterRestart"]?.GetValue<bool>() == true
                    || raw["notifyOnCompletion"]?.GetValue<bool>() != true,
                Text(raw, "processStartTicks"),
                provider,
                reference,
                Text(raw, "completionCapability"),
                SessionWait.Number(raw["stopRequestedAt"]) is double stopped
                && double.IsFinite(stopped)
                    ? (long)stopped
                    : null,
                Text(raw, "summary"),
                destination
            );
            record.Observation.Cwd = Text(raw, "resolvedCwd");
            pending[id] = record;
            changed |= raw["notifyOnCompletion"]?.GetValue<bool>() != true;
        }
        if (changed)
            Save();
    }

    private volatile bool registryFenced;

    private void Save()
    {
        if (registryFenced)
            return;
        try
        {
            ReplaceRegistry();
        }
        catch (Storage.StorageFencedException)
        {
            // The refusal is final for this generation. Let accepted commands settle in
            // memory, but leave the last committed registry for its next owner to reconcile.
            registryFenced = true;
            closing = true;
        }
    }

    private void ReplaceRegistry()
    {
        registryFile.ReplaceText(
            new JsonObject
            {
                ["execs"] = new JsonArray(
                    pending.Values.Select(record => (JsonNode)record.ToJson()).ToArray()
                ),
                ["recentExecIds"] = new JsonArray(
                    recent.Select(id => (JsonNode?)JsonValue.Create(id)).ToArray()
                ),
            }.ToJsonText(indented: true) + "\n",
            default
        );
    }

    // Set while an applied change has not reached the registry file. A save can fail after the
    // in-memory change, for example on Windows while another process has the registry open, which
    // blocks replacing it. Reconciliation writes it again, so the file does not keep a completed
    // entry (and repeat its completion after a restart) until some unrelated later change.
    private bool savePending;

    private async Task MutateAsync(Action action)
    {
        await mutation.WaitAsync();
        try
        {
            action();
            savePending = true;
            Save();
            savePending = false;
        }
        finally
        {
            mutation.Release();
        }
    }

    private void Remove(ExecRecord record)
    {
        pending.TryRemove(record.Id, out _);
        if (!recent.Contains(record.Id))
            recent.Add(record.Id);
        if (recent.Count > 1024)
            recent.RemoveRange(0, recent.Count - 1024);
    }

    // Once its command has started, an exec's in-memory record is its tracking authority. A save
    // that still fails (on Windows, a reader that does not allow deletion holds the registry)
    // stays pending for reconciliation. It must not turn the started command's receipt into a
    // tool error, or leave the record outside foreground finalization and completion delivery.
    private async Task TrackAsync(Action action)
    {
        try
        {
            await MutateAsync(action);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
    }

    private Task FinalizeForegroundAsync(ExecRecord record) => TrackAsync(() => Remove(record));

    private async Task<ExecRecord> BackgroundAsync(ExecRecord record)
    {
        var updated = record with { Notify = true };
        await TrackAsync(() => pending[record.Id] = updated);
        return updated;
    }

    internal async Task RetireSessionAsync(string id)
    {
        var gate = completionGates.GetOrAdd(id, _ => new(1, 1));
        await gate.WaitAsync();
        try
        {
            await MutateAsync(() =>
            {
                foreach (
                    var record in pending.Values.Where(value =>
                        resolveLifetime(value.SessionId) == id
                    )
                )
                    Remove(record);
            });
            if (registryFenced)
                throw new HostShuttingDownException();
        }
        finally
        {
            gate.Release();
        }
    }

    private async Task<string> ReserveAsync(string session, ProviderExecBackend? provider)
    {
        await mutation.WaitAsync();
        try
        {
            if (provider?.ConcurrentLimit is int limit)
            {
                var used = pending.Values.Count(record => record.ProviderId == provider.ProviderId)
                    + reserved.Count(pair => pair.Value == provider.ProviderId && !pending.ContainsKey(pair.Key));
                if (used >= limit)
                    throw new NodeProviderException(
                        "NODE_PROVIDER_EXEC_LIMIT",
                        $"This tenant has reached its limit of {limit} concurrent executions on Provider '{provider.ProviderId}'. Wait for one to finish."
                    );
            }
            for (var attempt = 0; attempt < 128; attempt++)
            {
                var id =
                    ExecPetnames.Adjectives[
                        System.Security.Cryptography.RandomNumberGenerator.GetInt32(
                            ExecPetnames.Adjectives.Length
                        )
                    ]
                    + "-"
                    + ExecPetnames.Nouns[
                        System.Security.Cryptography.RandomNumberGenerator.GetInt32(
                            ExecPetnames.Nouns.Length
                        )
                    ];
                if (
                    pending.ContainsKey(id)
                    || reserved.ContainsKey(id)
                    || recent.Contains(id)
                    || RemoteIdentityReserved?.Invoke(session, id) == true
                )
                    continue;
                reserved.Add(id, provider?.ProviderId);
                return id;
            }
            throw new IOException(
                "Persistent exec petname space did not yield a unique ID after 128 attempts."
            );
        }
        finally
        {
            mutation.Release();
        }
    }

    // RuntimeCapabilities.MasterNode: without it only Provider executions (with a backend) run;
    // nothing is launched in this process's environment.
    internal bool MainLocal { get; set; } = true;

    internal async Task<JsonObject> ExecuteAsync(
        string sessionId,
        JsonObject? args,
        CancellationToken ct,
        MainNativePaths? paths = null,
        Action<string, string>? observeCwd = null,
        ToolScriptDataBudget? programmatic = null,
        Func<string>? cancellationSource = null,
        ProviderExecBackend? backend = null,
        string? providerCwd = null,
        Action? beforeLaunch = null,
        CancellationToken hardCancellation = default,
        Action<JsonObject>? observePlacement = null,
        Func<string?, CancellationToken, Task<IReadOnlyDictionary<string, string>>>? connectionEnvironment = null
    )
    {
        if (backend is null && !MainLocal)
            return Error(RuntimeCapabilities.MasterUnavailable().Message);
        if (!IsSupported)
            return Error(
                "Local shell execution is not supported on this platform. Select a supported Node."
            );
        if (closing)
            return Error("Host is shutting down.");
        if (
            args is null
            || args.Count
                - (args.ContainsKey("summary") ? 1 : 0)
                - (args.ContainsKey("secretEnv") ? 1 : 0)
                - (connectionEnvironment is not null ? 1 : 0)
                is < 1
                    or > 3
            || Text(args, "command") is not string command
            || (args.ContainsKey("cwd") && Text(args, "cwd") is null)
        )
            return Error(
                "exec requires command, optional cwd, optional timeout and optional secretEnv."
            );
        double seconds;
        string? warning;
        try
        {
            (seconds, warning) = ExecOutput.Timeout(args["timeout"]);
        }
        catch (InvalidDataException error)
        {
            return Error(error.Message);
        }
        ct.ThrowIfCancellationRequested();
        if (backend is not null && string.IsNullOrWhiteSpace(command))
            return Error("exec requires command.");
        string? cwd = Text(args, "cwd") ?? providerCwd;
        if (backend is null)
        {
            paths ??= MainNativePaths.Default(workspaceForSession(sessionId));
            Directory.CreateDirectory(Path.Combine(paths.AgentDirectory, "tmp"));
            try
            {
                cwd = paths.ExecCwd(Text(args, "cwd"));
                ValidateCwd(cwd);
            }
            catch (ArgumentException error)
            {
                return Error(error.Message);
            }
        }
        else if (cwd is { Length: 0 })
            return Error("Exec cwd must be a non-empty string.");
        IReadOnlyDictionary<string, string>? environment = null;
        if (args.ContainsKey("secretEnv"))
            try
            {
                environment =
                    SecretEnvironment?.Invoke(args)
                    ?? throw new InvalidDataException(
                        "The secret store is unavailable on this host."
                    );
            }
            catch (InvalidDataException error)
            {
                return Error(error.Message);
            }
        // A supported identity move may commit while reservation or start is awaiting a receipt.
        var agent = agentForSession(sessionId);
        var id = await ReserveAsync(sessionId, backend);
        ExecRecord record;
        try
        {
            if (connectionEnvironment is not null)
                environment = await connectionEnvironment(cwd, ct);
            record = backend is null
                ? await StartNativeAsync(
                    sessionId,
                    agent,
                    id,
                    command,
                    cwd!,
                    paths!,
                    Text(args, "cwd"),
                    ct,
                    beforeLaunch,
                    environment
                )
                : await StartProviderAsync(
                    sessionId,
                    agent,
                    id,
                    command,
                    cwd,
                    backend,
                    environment,
                    () =>
                    {
                        ct.ThrowIfCancellationRequested();
                        beforeLaunch?.Invoke();
                        hardCancellation.ThrowIfCancellationRequested();
                        if (connectionEnvironment is not null)
                            ToolApprovalScope.Current!.Dispatched = true;
                    },
                    hardCancellation
                );
            // The call's stated purpose, kept for the running-command list.
            record = record with
            {
                Summary = ToolActivity.CaptionSummary("exec", args),
                Purpose = ToolActivity.StatedSummary("exec", args),
            };
            await TrackAsync(() => pending[record.Id] = record);
        }
        finally
        {
            await mutation.WaitAsync();
            try
            {
                reserved.Remove(id);
            }
            finally
            {
                mutation.Release();
            }
        }
        var placement = ExecPlacement.Create(
            record.Cwd,
            record.CwdSource
                ?? (
                    Text(args, "cwd") is not null ? "explicit"
                    : providerCwd is not null ? "session"
                    : "default"
                ),
            record.Id,
            record.LogPath
        );
        placement["nodeId"] = record.NodeId;
        if ((backend is null ? paths!.SessionCwd : providerCwd) is string suppliedCwd)
            placement["sessionCwd"] = suppliedCwd;
        var clock = Stopwatch.StartNew();
        var status = await WaitAsync(record, seconds, ct, hardCancellation);
        if (status is null)
        {
            var liveCwd = ReadLiveCwd(record);
            record = await BackgroundAsync(record);
            if (liveCwd is not null)
                observeCwd?.Invoke(record.Cwd, liveCwd);
        }
        using var output = CancellationTokenSource.CreateLinkedTokenSource(ct, hardCancellation);
        ExecOutput.Files? files = null;
        if (record.ProviderId is not null)
        {
            var budget = status is null
                ? TimeSpan.FromMilliseconds(500)
                : TimeSpan.FromSeconds(seconds) - clock.Elapsed;
            if (budget <= TimeSpan.Zero)
                output.Cancel();
            else
                output.CancelAfter(budget);
            files = ProviderOutput(record, providerCwd, output.Token);
        }
        try
        {
            var entry = record.ToJson();
            var outcome = new JsonObject();
            var text = status is null
                ? await ExecOutput.BackgroundOutput(
                    entry,
                    seconds,
                    warning,
                    ct.IsCancellationRequested || hardCancellation.IsCancellationRequested,
                    Now(),
                    cancellationSource?.Invoke(),
                    files,
                    outcome
                )
                : await ExecOutput.Foreground(entry, status, warning, files, outcome);
            ExecPlacement.AddOutcome(placement, outcome);
            if (status is not null && await ReadFinishedCwdAsync(record) is string finalCwd)
            {
                placement["finalCwd"] = finalCwd;
                observeCwd?.Invoke(record.Cwd, finalCwd);
            }
            observePlacement?.Invoke(placement);
            return await ExecOutput.Result(
                entry,
                status,
                text,
                programmatic is not null,
                files,
                programmatic is null ? null : programmatic.Charge
            );
        }
        finally
        {
            if (status is not null)
                await FinalizeForegroundAsync(record);
        }
    }
}
