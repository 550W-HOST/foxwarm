using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Sessions;

internal sealed partial class SessionManager : IAsyncDisposable
{
    private readonly PendingWriteRefs pendingWrites = new();
    private readonly string root;
    internal Foxwarm.Storage.IStorageContext Storage { get; }
    private readonly HostPaths? hostPaths;
    internal Foxwarm.Images.ImageBlobStore Images { get; }
    internal Foxwarm.Artifacts.ArtifactStore Artifacts { get; }
    internal Foxwarm.Artifacts.ArtifactPreparer ArtifactPreparation { get; } = new();
    private readonly ResponsesClientOptions clientOptions;
    private readonly HostModels models;
    internal readonly SessionCatalog Catalog;
    private readonly AgentCatalog agents;
    private readonly AgentMemory memory;
    private readonly Skills skills;
    private readonly LocalExecManager executor;

    internal IEnumerable<string> ExecLogRoots() => agents.ExecLogRoots();

    private readonly SessionDeletionChannels deletionChannels;
    private readonly CommittedArchiveIdentity archiveIdentities;
    private readonly HttpClient http = ProviderHttpRequest.CreateClient();
    private readonly Foxwarm.McpClient mcp;
    private readonly Foxwarm.Secrets.InstanceSecrets? secrets;
    internal Foxwarm.Secrets.InstanceSecrets? Secrets => secrets;
    internal Foxwarm.McpClient OutboundMcp => mcp;
    internal SessionRuntimeCredentialStore RuntimeCredentials { get; } = new();
    internal Uri? RuntimeMcpEndpoint { get; set; }
    private readonly Foxwarm.Telemetry.FoxwarmTraces? Traces;

    // Configured ACP runtimes of the active startup configuration.
    internal IReadOnlyDictionary<string, AcpRuntimeConfiguration> AcpRuntimes =>
        AcpRuntimeConfiguration.Capture(Models.ConfigurationOwner?.AppConfiguration);
    internal Foxwarm.Channels.ChannelRegistry ChannelRegistry { get; } = new();
    internal Foxwarm.Nodes.NodeConnectionHub Nodes { get; }
    internal Foxwarm.Nodes.NodeProviderRegistry NodeProviders { get; }
    internal Foxwarm.Nodes.NodeBootstrap? Bootstrap { get; set; }
    private readonly ModelRouting modelRouting = new();
    private readonly ModelInteractionDiagnostics diagnostics;
    internal LlmRequestJournalStore Journal { get; }

    /// <summary>Installation-wide usage read from the journal's derived ledger.</summary>
    internal UsageOverview Usage { get; }

    /// <summary>Installation activity: the derived index of tool effects and its records.</summary>
    internal ActivityIndex Activity { get; }

    /// <summary>The live feed behind System › Overview, and its rolling counters.</summary>
    internal Foxwarm.Overview.OverviewFeed Overview { get; }
    internal Foxwarm.Vector.VectorService Vector { get; }
    private readonly Foxwarm.Persistence.SqliteWriterOwners.Lease archiveWriter;
    internal TaskService Tasks { get; }
    internal Foxwarm.Proposals.ProposalService Proposals { get; }
    internal AgentCatalog AgentStore => agents;
    private readonly AnthropicThreadAvailability threadAvailability = new();
    private readonly ResponsesWsTransport websockets;
    private readonly ToolRegistry tools;
    internal ToolRegistry ToolRegistry => tools;
    internal Foxwarm.ToolScript.MainToolScript ToolScript { get; }
    private readonly SessionWaitTimeouts waitTimeouts;
    private readonly WaitLiveness waitLiveness;
    private readonly ConcurrentDictionary<string, SessionOwner> sessions = new();
    private volatile bool accepting = true;
    private readonly object lifecycle = new();

    internal string MemoryDirectory(string agent) => agents.MemoryDirectory(agent);

    public SessionManager(
        string root,
        string workspace,
        ResponsesClientOptions options,
        HostModels models,
        string? skillsRoot = null,
        HostPaths? hostPaths = null,
        Action<string, AtomicJsonWriteStage>? authorityStageHook = null,
        Func<string, int, CancellationToken, Task>? canonicalCommitBarrier = null,
        Foxwarm.Storage.IStorageContext? storage = null,
        Foxwarm.Telemetry.FoxwarmTraces? traces = null
    )
    {
        Traces = traces;
        this.hostPaths = hostPaths;
        websockets = new(clock: options.Clock, configuration: models.ConfigurationOwner);
        // The test hooks belong to the default file context; a supplied context brings its own.
        Storage =
            storage
            ?? new Foxwarm.Storage.FileStorageContext(
                root,
                new(authorityStageHook, canonicalCommitBarrier)
            );
        Images = new(root);
        Artifacts = new(Path.Combine(root, "state", "artifacts"), ArtifactPreparation);
        ToolScript = new(root);
        this.root = Path.GetFullPath(root);
        var runtimeFiles = Path.Combine(this.root, "state", "runtime-runs");
        if (Directory.Exists(runtimeFiles))
            Directory.Delete(runtimeFiles, recursive: true);
        diagnostics = new(this.root);
        RecallTargets = new(this.root);
        Nodes = new(this.root, pendingWrites);
        Nodes.Registry.ConfigureLimits(() =>
            (
                (int)(
                    SessionWait.Number(
                        models.ConfigurationOwner?.AppConfiguration["nodeTree"]?["maxDepth"]
                    ) ?? 16
                ),
                (int)(
                    SessionWait.Number(
                        models.ConfigurationOwner?.AppConfiguration["nodeTree"]?["maxChildren"]
                    ) ?? 256
                )
            )
        );
        NodeProviders = new(
            Nodes,
            models.ConfigurationOwner?.AppConfiguration["nodeProviders"] as JsonObject,
            pendingWrites
        );
        Nodes.Changed += () => TopologyChanged?.Invoke();
        var workspaceRoot = Path.GetFullPath(workspace);
        toolWorkspace = workspaceRoot;
        authorization = new ToolAuthorizationAuthority(this.root);
        CommittedArchiveIdentity.ValidateStartupEvidence(
            this.root,
            allowPendingIdentityRecovery: true
        );
        Directory.CreateDirectory(this.root);
        deletionChannels = new(this.root);
        archiveIdentities = new(this.root);
        Catalog = new SessionCatalog(this.root);
        Tasks = new TaskService(
            this,
            this.root,
            id => ResolveTaskSessionId(id),
            id => TaskSessionAliases(id),
            id => TaskAnchorSeq(id),
            id => Find(id)?.Agent
        );
        Catalog.Changed += () => TopologyChanged?.Invoke();
        Catalog.BeforePresentationMutation = BeginCatalogMutation;
        Overview = new(
            new(
                token => Foxwarm.Overview.OverviewTopology.BuildAsync(this, token),
                LocalProjections,
                // An idle Session named by an event has no overlay row; its catalog row names it.
                id => LocalProjection(id) ?? Catalog.Get(id),
                modelRouting.Cooldowns
            )
        );
        TopologyChanged += Overview.TopologyChanged;
        var recoveringMove = IdentityJournal.Read();
        agents = new AgentCatalog(
            this.root,
            workspaceRoot,
            recoveringMove is { OwnsAgent: true, Phase: "rolling-back" }
                ? recoveringMove.OwnedAgent
                : null,
            canonicalLayout: hostPaths is not null,
            treeLimits: () =>
                (
                    (int)(
                        SessionWait.Number(
                            models.ConfigurationOwner?.AppConfiguration["agentTree"]?["maxDepth"]
                        ) ?? 16
                    ),
                    (int)(
                        SessionWait.Number(
                            models.ConfigurationOwner?.AppConfiguration["agentTree"]?["maxChildren"]
                        ) ?? 128
                    )
                ),
            installDefaultNode: () => models.ConfigurationOwner?.AgentDefaultNode
        );
        Proposals = new Foxwarm.Proposals.ProposalService(this, this.root);
        skills = new Skills(
            agents,
            Path.GetFullPath(
                skillsRoot
                    ?? hostPaths?.SkillsRoot
                    ?? Path.Combine(AppContext.BaseDirectory, "skills")
            )
        );
        memory = new AgentMemory(
            agents,
            skills,
            FrameworkPrompt.TemplatePath(hostPaths?.ResourceRoot ?? AppContext.BaseDirectory),
            models,
            skillAccess: CatalogSkillAccess,
            simpleMode: () => WebUiMode.IsSimple(this.root)
        );
        executor = new LocalExecManager(
            this.root,
            sessionId =>
                agents.AgentDirectory(
                    SessionCatalog.Text(Catalog.Get(sessionId)?["agent"])
                        ?? throw new InvalidDataException("Exec Session membership is missing.")
                ),
            async (sessionId, execId, message) =>
            {
                if (!accepting)
                    throw new InvalidOperationException(
                        "Exec completion owner is unavailable; retry after recovery."
                    );
                var current = await RequiredAsync(sessionId);
                var eventPart = CompletionEvent(message);
                try
                {
                    if (
                        !await current.Entry.SaveLane.CommitBackgroundExecCompletionAsync(
                            execId,
                            eventPart
                        )
                    )
                        return;
                }
                catch (AuthorityCommittedException)
                {
                    if (
                        Accepting
                        && !current.Entry.WithState(state => state.Busy || state.Stopping)
                        && current.Registry.HasRunnableWork(current.Entry)
                    )
                        current.Registry.Trigger(sessionId);
                    throw;
                }
                if (
                    Accepting
                    && !current.Entry.WithState(state => state.Busy || state.Stopping)
                    && current.Registry.HasRunnableWork(current.Entry)
                )
                    current.Registry.Trigger(sessionId);
            },
            ResolveExecLifetime,
            sessionId =>
                SessionCatalog.Text(Catalog.Get(sessionId)?["agent"])
                ?? throw new InvalidDataException("Exec Session membership is missing.")
        );
        executor.ResolveProviderBackend = NodeProviders.ResolveExecBackend;
        executor.ResolveProviderStop = NodeProviders.ExecStopBackendAsync;
        executor.Untracked = session => Find(session)?.PublishStateChanged();
        executor.RemoteIdentityReserved = (session, id) =>
            Find(session) is { } owner && Nodes.ExecClaims.Has(owner, id, activeOnly: false);
        Nodes.LocalExecActive = (owner, id) => executor.IsOwnedActive(owner.Id, id);
        Nodes.ReadEditSource = async (owner, node, file, cwd, token) =>
        {
            var files = IdentityWorkspace(owner);
            await AuthorizeNodeFileAsync(owner, node, file, "read", files, token);
            var source = await ReadResidentSourceAsync(owner, node, file, cwd, files, token);
            return System.Text.Encoding.UTF8.GetString(source.Bytes);
        };
        Nodes.SessionEvent = AdmitNodeSessionEventAsync;
        Nodes.SessionRequest = HandleNodeSessionRequestAsync;
        Nodes.BackgroundRegistration = RegisterRemoteExecBackgroundAsync;
        var definitions = WorkspaceTools.Definitions();
        foreach (var definition in Foxwarm.Nodes.NodeToolDefinitions.All())
            definitions.Add(definition?.DeepClone());
        if (LocalExecManager.IsSupported)
            foreach (var definition in LocalExecManager.Definitions())
                definitions.Add(definition?.DeepClone());
        definitions.Add(ArtifactToolDefinition.Definition());
        definitions.Add(ArchiveRecallTool.Definition());
        foreach (var definition in ArchiveControlTools.Definitions())
            definitions.Add(definition?.DeepClone());
        definitions.Add(ToolAuthorizationToolDefinition.Definition());
        definitions.Add((JsonNode?)ToolAuthorizationToolDefinition.ExplainDefinition());
        foreach (var definition in SecretToolDefinitions.Definitions())
            definitions.Add(definition?.DeepClone());
        foreach (var definition in FileDeliveryDefinitions.Definitions())
            definitions.Add(definition?.DeepClone());
        foreach (var definition in ExecControlDefinitions.Definitions())
            definitions.Add(definition?.DeepClone());
        foreach (var definition in MainLocalToolDefinitions.Definitions())
            definitions.Add(definition?.DeepClone());
        foreach (var definition in AgentToolDefinitions.Definitions())
        {
            if (Storage is not Foxwarm.Storage.FileStorageContext && SessionWait.Text(definition?["name"]) is "export_agent" or "unfreeze_agent")
                continue;
            definitions.Add(definition?.DeepClone());
        }
        foreach (var definition in TimerToolDefinitions.Definitions())
            definitions.Add(definition?.DeepClone());
        if (Foxwarm.ToolScript.MontyWorker.IsSupported)
            foreach (var definition in ToolScriptToolDefinitions.Definitions())
                definitions.Add(definition?.DeepClone());
        definitions.Add(WaitToolDefinitions.Definition());
        definitions.Add(AskUserToolDefinitions.Definition());
        foreach (var definition in KnowledgeToolDefinitions.Definitions())
            definitions.Add(definition);
        foreach (var definition in ObservationToolDefinitions.Definitions())
            definitions.Add(definition);
        foreach (var definition in SessionSettingsDefinitions.Definitions())
            definitions.Add(definition?.DeepClone());
        foreach (var definition in Foxwarm.Proposals.ProposalTools.Definitions())
            definitions.Add(definition?.DeepClone());
        definitions.Add(CompactToolDefinition.Definition());
        definitions.Add(CompactPrompt.ToolDefinition());
        foreach (var definition in UnifiedToolDefinitions.All())
            definitions.Add(definition?.DeepClone());
        mcp = new Foxwarm.McpClient(
            this.root,
            SessionWait.Text(models.ConfigurationOwner?.AppConfiguration["url"]),
            hostPaths?.McpConfigPath
        );
        tools = SessionToolExecutor.CreateRegistry(
            definitions,
            mcp,
            owner => agents.AgentDirectory(owner.Agent),
            Nodes,
            NodeProviders
        );
        secrets = models.ConfigurationOwner?.Secrets;
        if (secrets is { } owned)
        {
            mcp.Configuration.SecretLookup = owned.Lookup;
            owned.AddSource("mcp", () => McpSecretLiterals(mcp));
            tools.Redaction = (result, sessionId) => owned.Redact(result, "tool-output", sessionId);
            tools.KnownSecretLabel = label => owned.Redactor.HasLabel(label);
            executor.InheritedSecret = value => owned.Redactor.IsKnownValue(value);
            executor.SecretEnvironment = ResolveSecretEnvironment;
            Nodes.SecretEnvironment = ResolveSecretEnvironment;
            owned.AddSource(
                "nodes",
                () =>
                    Nodes.Registry.PairingToken is { Length: > 0 } pairing
                        ? [new Foxwarm.Secrets.KnownSecret("node-pairing-token", pairing)]
                        : []
            );
        }
        clientOptions = options with { Tools = tools.ModelDefinitions() };
        this.models = models;
        timers = Foxwarm.Timers.MainTimers.Reporting(this.root, DeliverTimerAsync);
        timers.ReportedModel = model => this.models.Canonical(model);
        waitTimeouts = new SessionWaitTimeouts(this);
        waitLiveness = new WaitLiveness(this);
        Journal = new LlmRequestJournalStore(this.root);
        Usage = new UsageOverview(this, Journal);
        archiveWriter = SqliteArchiveMessageStore.AcquireWriter(ArchiveDatabase);
        Activity = new ActivityIndex(this);
        Vector = new(
            this.root,
            Foxwarm.Vector.VectorConfiguration.Capture(models.ConfigurationOwner?.AppConfiguration),
            admissionStop.Token
        );
        if (secrets is { } embeddingSecrets)
            Vector.EmbeddingRedaction = text => embeddingSecrets.Redact(text, "embedding");
        Vector.Diagnostic = (code, id) =>
            Console.Error.WriteLine("Vector " + code + (id.Length == 0 ? "" : " session=" + id));
    }

    private static IEnumerable<Foxwarm.Secrets.KnownSecret> McpSecretLiterals(
        Foxwarm.McpClient client
    )
    {
        var values = new List<Foxwarm.Secrets.KnownSecret>();
        foreach (var (name, server) in client.Configuration.Snapshot())
            values.AddRange(
                Foxwarm.Secrets.InstanceSecrets.Literals(
                    Foxwarm.Secrets.SecretSinks.McpServer,
                    server,
                    path => "mcp." + name + "." + path
                )
            );
        values.AddRange(
            client
                .OAuth.Credentials()
                .Select(value => new Foxwarm.Secrets.KnownSecret("mcp-oauth", value))
        );
        return values;
    }

    internal string? ResolveTaskSessionId(string requested)
    {
        var resolution = Catalog.Resolve(requested);
        return SessionCatalog.Text(resolution["sessionId"]);
    }

    internal IReadOnlyList<string> TaskSessionAliases(string id) =>
        Catalog.Get(id)?["aliases"] is JsonArray aliases
            ? aliases
                .Select(SessionCatalog.Text)
                .Where(value => value is not null)
                .Cast<string>()
                .ToArray()
            : [];

    internal long? TaskAnchorSeq(string id)
    {
        var canonical = ResolveTaskSessionId(id);
        if (canonical is null)
            return null;
        var row = Catalog.Get(canonical);
        var agent = SessionCatalog.Text(row?["agent"]) ?? "main";
        if (Storage.Authority.ReadEnvelope(canonical, agent) is { } rootValue)
        {
            if (rootValue["nextMessageSeq"] is JsonValue value)
            {
                if (value.TryGetValue<long>(out var detachedNext))
                {
                    return detachedNext - 1;
                }
                if (value.TryGetValue<double>(out var detachedDouble))
                {
                    return checked((long)detachedDouble) - 1;
                }
            }
        }
        var live = Find(canonical)?.Entry.Snapshot().NextMessageSeq;
        return live is { } next ? next - 1 : null;
    }

    private static bool IsFalsyGoal(JsonNode value) =>
        value is JsonValue scalar
        && (
            scalar.TryGetValue<bool>(out var boolean) && !boolean
            || scalar.TryGetValue<double>(out var number) && number == 0
            || scalar.TryGetValue<string>(out var text) && text.Length == 0
        );

    private async Task<SessionSnapshot> MigrateGoalSnapshotAsync(SessionSnapshot snapshot)
    {
        if (!snapshot.AuthorityEnvelope.TryGetPropertyValue("goalState", out var rawGoal))
            return snapshot;
        if (rawGoal is null || IsFalsyGoal(rawGoal))
            return snapshot;
        if (rawGoal is not JsonObject goalState)
            throw new InvalidDataException("Session authority goalState must be an object.");
        if (
            goalState["goal"] is not JsonValue goalValue
            || !goalValue.TryGetValue<string>(out var goal)
        )
            throw new InvalidDataException(
                "Session authority goalState must contain a goal string."
            );
        var envelope = (JsonObject)snapshot.AuthorityEnvelope.DeepClone();
        envelope.Remove("goalState");
        if (SessionGoal.Trim(goal).Length == 0)
            return snapshot with { AuthorityEnvelope = envelope };
        var anchor =
            goalState["anchorSeq"] is JsonValue anchorValue
            && anchorValue.TryGetValue<long>(out var storedAnchor)
            && storedAnchor >= 0
                ? storedAnchor
                : Math.Max(0, snapshot.NextMessageSeq - 1);
        await Tasks.MigrateLegacyGoalAsync(snapshot.Id, goal, anchor).ConfigureAwait(false);
        return snapshot with { AuthorityEnvelope = envelope };
    }

    internal async Task PrepareLegacyGoalBeforeIdentityAsync(SessionOwner owner)
    {
        var snapshot = owner.Entry.Snapshot();
        if (snapshot.AuthorityEnvelope["goalState"] is null)
            return;
        var migrated = await MigrateGoalSnapshotAsync(snapshot).ConfigureAwait(false);
        try
        {
            await owner.AuthorityStore.CommitAsync(migrated, SaveKind.Strict).ConfigureAwait(false);
        }
        catch (AuthorityCommittedException)
        {
            owner.Entry.WithState(state => state.AuthorityEnvelope.Remove("goalState"));
            throw;
        }
        owner.Entry.WithState(state => state.AuthorityEnvelope.Remove("goalState"));
    }

    private async Task StartVectorAsync(bool logStartup)
    {
        // Vector starts before HTTP and continues beside it; its elapsed time shows the overlap.
        var started = System.Diagnostics.Stopwatch.GetTimestamp();
        try
        {
            await Vector.StartAsync();
            if (logStartup)
                Console.WriteLine(
                    $"Vector startup: mode={Vector.Mode}, ready={Vector.Ready}, elapsedMs={MainPhaseTimeline.ElapsedMilliseconds(started)}."
                );
        }
        catch (Exception error)
            when (Vector.Stopping
                && error is OperationCanceledException or Foxwarm.Vector.VectorUnavailableException
            )
        {
            // Main stopped while the Vector owner was still starting; nothing failed.
            Console.WriteLine(
                $"Vector startup stopped because Main is shutting down: elapsedMs={MainPhaseTimeline.ElapsedMilliseconds(started)}."
            );
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(
                "Vector initialization failed; Main will continue without semantic search: "
                    + MainLog.SafeFailure(error)
            );
        }
    }

    public Task LoadAsync() => LoadOwnersAsync(startMainServices: false);

    private async Task LoadOwnersAsync(bool startMainServices, MainPhaseTimeline? phases = null)
    {
        await EnsureIdentityStartupAsync();
        phases?.Mark("identity");
        // Legacy isolation is no longer enforced: every isolated Agent gets its generated
        // layer before any Session can run a tool.
        await MigrateLegacyIsolationCatalogAsync();
        phases?.Mark("isolationMigration");
        _ = StartVectorAsync(startMainServices);
        phases?.Mark("vectorStart");
        await timers.LoadAsync();
        phases?.Mark("timers");
        var catalogRows = Catalog.List();
        foreach (var row in catalogRows)
        {
            var id = SessionCatalog.Text(row["id"])!;
            var agent = SessionCatalog.Text(row["agent"])!;
            if (!SessionIdentity.IsValid(id) || !agents.Exists(agent))
                throw new InvalidDataException(
                    "Catalog Session binding is unsupported or its Agent is missing."
                );
        }
        phases?.Mark("catalog");
        await executor.RegisterRecordsAsync(id => Catalog.Get(id) is not null);
        phases?.Mark("execRecords");
        if (startMainServices)
        {
            Usage.StartBackfill(admissionStop.Token);
            Activity.StartBackfill(admissionStop.Token);
        }
        phases?.Mark("backfillStart");
        var ids = Catalog
            .RestartIds()
            .Concat(Catalog.PendingApprovalIds())
            .Concat(executor.OwnerIds)
            .Distinct(StringComparer.Ordinal)
            .ToArray();
        if (startMainServices)
        {
            Console.WriteLine(
                $"Exec startup: supported={LocalExecManager.IsSupported}, tracked={executor.TrackedCount}."
            );
            Console.WriteLine(
                $"Session catalog loaded: entries={catalogRows.Length}, requiredOwners={ids.Length}."
            );
        }
        var mandatory = ids.Select(RecoverOwnerAsync).ToList();
        await Task.WhenAll(mandatory);
        phases?.Mark("ownerRecovery");
        // Before any Session starts processing or a timer fires.
        await MaterializeMigratedPlacementAsync();
        phases?.Mark("placement");
        foreach (var row in catalogRows)
        {
            var id = SessionCatalog.Text(row["id"])!;
            if (
                SessionWait
                    .Strings(CatalogMetadata(id)?.Wait?["waitExecIds"])
                    .Any(SessionSaveLane.LostAfterRestart)
                && await GetExistingAsync(id) is { } owner
            )
                await owner.Entry.SaveLane.ClearLostBackgroundWaitsAsync();
        }
        phases?.Mark("lostWaits");
        if (startMainServices)
            Console.WriteLine($"Session startup: loadedOwners={sessions.Count}.");
        servicesReady = true;
        foreach (var row in catalogRows)
            waitTimeouts.Transition(SessionCatalog.Text(row["id"])!);
        foreach (
            var id in Catalog.RecentWaitIds(
                WaitLiveness.ActivityCutoff(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds())
            )
        )
            waitLiveness.Transition(id);
        phases?.Mark("waitTransitions");
        if (startMainServices)
            await StartMainServicesAsync(phases);
        await executor.ReconcileNowAsync();
        executor.StartReconciliation();
        phases?.Mark("execReconcile");
        foreach (var owner in sessions.Values)
        {
            var envelope = owner.Entry.Snapshot().AuthorityEnvelope;
            if (
                (
                    !ExternalRuntimeState.IsExternal(envelope)
                    || SessionWait.Text(envelope["externalRuntime"]?["status"]) == "complete"
                ) && owner.Registry.HasRunnableWork(owner.Entry)
            )
                _ = owner.StartProcessing();
        }
        phases?.Mark("ownerProcessing");
    }

    private async Task RecoverOwnerAsync(string id)
    {
        try
        {
            await RequiredAsync(id);
        }
        catch (SessionAuthorityUnavailableException error)
        {
            MainLog.Diagnostic(
                "Session recovery failed: " + MainLog.SafeFailure(error),
                failure: true
            );
        }
    }

    private async Task StartMainServicesAsync(MainPhaseTimeline? phases)
    {
        foreach (var owner in sessions.Values)
            await ReconcileTimerWaitsAsync(owner);
        phases?.Mark("timerWaits");
        timers.Start();
        phases?.Mark("timerStart");
        Proposals.Start();
        phases?.Mark("proposals");
    }

    public IEnumerable<SessionOwner> Owners() => sessions.Values;

    public IEnumerable<object> List() =>
        sessions.OrderBy(pair => pair.Key).Select(pair => pair.Value.State());

    internal event Action<SessionRuntimeEvent>? Changed;
    internal event Action? TopologyChanged;

    internal void NotifyCreated(SessionOwner owner)
    {
        owner.Changed += value =>
        {
            if (!IsCurrentOwner(owner))
                return;
            if (value.Kind is SessionEventKind.StateChanged or SessionEventKind.MessageCommitted)
            {
                CaptureLocalProjection(owner);
                Overview.SessionChanged(owner.Id);
            }
            if (
                servicesReady
                && !IsDeletionClaimed(owner.Id)
                && value.Kind == SessionEventKind.StateChanged
            )
                WaitTransition(owner.Id);
            ObserveChannelTurn(owner, value);
            Changed?.Invoke(value);
        };
        CaptureLocalProjection(owner);
        if (servicesReady)
            _ = ReconcileTimerWaitsAsync(owner);
        TopologyChanged?.Invoke();
    }

    // Detached: the owner's processor is still finishing its turn, and the delivery commits to
    // the creators' Sessions.
    private void NotifyTaskOwnerInterrupted(SessionOwner owner, bool failed)
    {
        if (!Accepting || IsDeletionClaimed(owner.Id))
            return;
        var error = failed ? owner.Entry.LastBackgroundProcessorFailure?.Message : null;
        var pending = Task.Run(() => Tasks.NotifyOwnerInterruptedAsync(owner.Id, failed, error));
        lock (taskOwnerNotifications)
            taskOwnerNotifications.Add(pending);
        _ = pending.ContinueWith(
            done =>
            {
                lock (taskOwnerNotifications)
                    taskOwnerNotifications.Remove(done);
            },
            TaskScheduler.Default
        );
    }

    private readonly HashSet<Task> taskOwnerNotifications = [];

    private Task DrainTaskOwnerNotificationsAsync()
    {
        lock (taskOwnerNotifications)
            return Task.WhenAll(taskOwnerNotifications.ToArray());
    }

    private void WaitTransition(string id)
    {
        if (!IsDeletionClaimed(id))
        {
            waitTimeouts.Transition(id);
            waitLiveness.Transition(id);
        }
    }

    private void BindMutations(SessionOwner owner)
    {
        owner.Entry.MutationAdmission = () => BeginOwnerMutation(owner);
        owner.Entry.InputAdmission = () => BeginTransferInput(owner);
        owner.Entry.ExternalTurn = (host, token) =>
            new AcpSessionDriver(this, owner, host).RunAsync(token);
        owner.Entry.RevokeExternalRun = () => RuntimeCredentials.Revoke(owner);
        owner.Entry.ToolProgress = (call, start) => ChannelToolProgress(owner, call, start);
        owner.Entry.StructuredProgress = progress => ChannelStructuredProgress(owner, progress);
        owner.Entry.TurnStopped = async () =>
        {
            await ChannelStoppedAsync(owner);
            NotifyTaskOwnerInterrupted(owner, failed: false);
        };
        owner.Entry.TurnFailed = () =>
        {
            NotifyTaskOwnerInterrupted(owner, failed: true);
            return Task.CompletedTask;
        };
        owner.Entry.AssistantCommitted = message => ChannelAssistantCommittedAsync(owner, message);
        owner.Entry.RetryPresented = (retry, initial, same) =>
            ChannelRetryAsync(owner, retry, initial, same);
    }

    public string DataRoot => root;

    internal RecallTargetLog RecallTargets { get; }
    public bool Accepting => accepting;
    public HostModels Models => models;

    internal SqliteArchiveMessageStore ArchiveReader(string sessionId) =>
        new(ArchiveDatabase, sessionId);

    public SessionOwner? Find(string id)
    {
        if (sessions.TryGetValue(id, out var exact))
            return exact.Entry.Retired || IsRetiring(id) ? null : exact;
        var canonical = SessionCatalog.Text(Catalog.Resolve(id)["sessionId"]);
        return
            canonical is not null
            && sessions.TryGetValue(canonical, out var value)
            && !value.Entry.Retired
            && !IsRetiring(canonical)
            ? value
            : null;
    }

    public Task<SessionOwner> CreateAsync() => CreateNamedAsync("main", null, null, null);

    private SessionOwner MakeSession(string id, string agent, ISessionAuthority store)
    {
        var hosted = new SessionOwner(id, agent, models)
        {
            ResolveAncestry = CatalogMetadata,
            MainMetadata = OverlayMainMetadata,
        };
        hosted.RunningExecCount = () => RunningExecs(hosted).Length;
        hosted.Archive = store.Archive;
        hosted.AuthorityStore = store;
        hosted.Executor = executor;
        var requests = new ModelRequestOwner(
            http,
            clientOptions,
            modelRouting,
            websockets: websockets,
            images: Images,
            journal: Journal,
            diagnostics: diagnostics,
            retryIntervals: models.GetRetryIntervals,
            secrets: secrets,
            traces: Traces,
            threadAvailability: threadAvailability
        )
        {
            Overview = Overview,
        };
        JsonArray Definitions(ConcreteHostModel leaf) =>
            ModelDefinitions(CaptureModelTools(hosted), leaf);
        var chat = new SessionChatService(
            requests,
            clientOptions,
            hosted,
            models,
            memory,
            (sessionId, update) =>
            {
                hosted.PublishDraftProgress(update);
                hosted.Emit(
                    SessionEventKind.RequestProgress,
                    new JsonObject { ["text"] = update.Text, ["reasoning"] = update.Reasoning }
                );
            },
            Definitions,
            Tasks
        );
        var registry = new SessionRegistry(
            store,
            new RequestChatService(chat, hosted),
            new SessionToolExecutor(
                new WorkspaceTools(agents.AgentDirectory(agent), pendingWrites, hosted.Id, agent),
                hosted,
                this,
                tools
            ),
            migrateGoal: MigrateGoalSnapshotAsync,
            parentSessionResolver: _ => hosted.Metadata().ParentSessionId
        )
        {
            Traces = Traces,
        };
        if (secrets is { } owner)
            // Canonical append runs under the Session state gate: use the last built
            // matcher there. Queue admission (outside the gate) refreshes it.
            registry.HistoryRedaction = (sessionId, message, source) =>
                owner.RedactMessage(owner.Redactor, message, source, sessionId);
        hosted.Registry = registry;
        hosted.Compactor = new SessionCompactor(
            hosted,
            this,
            store,
            models,
            clientOptions,
            requests,
            memory,
            Definitions
        );
        registry.OnTurnFailure = async (error, durable) =>
        {
            await hosted.PresentFailureAsync(error, durable);
            await ChannelFailureAsync(hosted, error);
        };
        registry.OnTurnStarting = async _ =>
        {
            AutoTitleTurnStarting(hosted);
            StartChannelTurn(hosted);
            try
            {
                await NodeProviders.RefreshAsync(CurrentNode(hosted), admissionStop.Token);
            }
            catch (Exception error) when (error is IOException or InvalidOperationException) { }
            await MaybeRefreshStaleAsync(hosted);
        };
        registry.OnTurnCompleted = (_, result) =>
        {
            if (ExternalRuntimeState.IsExternal(hosted.Entry.Snapshot().AuthorityEnvelope))
                return Task.CompletedTask;
            // Detached; never delays continuation maintenance or the next turn.
            StartAutoTitle(hosted);
            return hosted.Compactor.AutoAfterTurnAsync(result);
        };
        registry.OnProcessorFinalizing = async (_, error, interrupted, suspended) =>
        {
            // Retire this run's draft before a queued successor can claim the processor.
            hosted.ClearDraft();
            await FinishChannelTurnAsync(hosted, error, interrupted, suspended);
        };
        registry.OnBeforeContinuation = (_, result, consume, token) =>
            ExternalRuntimeState.IsExternal(hosted.Entry.Snapshot().AuthorityEnvelope)
                ? Task.CompletedTask
                : hosted.Compactor.BeforeContinuationAsync(result, consume, token);
        registry.OnSafePoint = _ =>
            ExternalRuntimeState.IsExternal(hosted.Entry.Snapshot().AuthorityEnvelope)
                ? Task.CompletedTask
                : hosted.Compactor.SafePointAsync();
        registry.OnRetrySafePoint = _ =>
            ExternalRuntimeState.IsExternal(hosted.Entry.Snapshot().AuthorityEnvelope)
                ? Task.CompletedTask
                : hosted.Compactor.SafePointAsync(propagateFailure: true);
        registry.OnChildReportMissing = (_, parent, reply) =>
            DeliverChildReportMissingAsync(hosted.Id, parent, reply);
        registry.HasCompletedCompact = _ => hosted.Compactor.HasCompletedJob;
        registry.TriggerOverride = _ =>
            Accepting && !IsDeletionClaimed(hosted.Id) && !hosted.Entry.Retired
                ? hosted.StartProcessing()
                : Task.CompletedTask;
        return hosted;
    }

    // A persisted runtime event in the parent, like a background completion; it is
    // transparent to the parent's own report boundary and wakes an idle parent.
    private async Task DeliverChildReportMissingAsync(string childId, string parentId, string reply)
    {
        var parent = await RequiredAsync(parentId);
        var item = new QueueItem(
            QueueItemType.Background,
            [new JsonObject { ["system"] = SessionBoundary.ChildReportMissing(childId, reply) }]
        );
        try
        {
            await parent.Entry.SaveLane.AdmitAsync(item, SaveKind.Strict);
        }
        finally
        {
            if (
                Accepting
                && !parent.Entry.WithState(state => state.Busy || state.Stopping)
                && parent.Registry.HasRunnableWork(parent.Entry)
            )
                parent.Registry.Trigger(parent.Id);
        }
    }

    internal MainBrowserTools Browser { get; } = new();

    /// <summary>Adds the embedding host's tools to master (the Desktop app's desktop_* tools), before Main starts.</summary>
    internal void AddHostTools(Foxwarm.Nodes.INodeHostTools host) => tools.RegisterHostTools(host);

    private Task? shutdown;

    public Task ShutdownAsync() => ShutdownAsync(null);

    /// <param name="phases">Main's shutdown timeline; marked only by the call that starts shutdown.</param>
    internal Task ShutdownAsync(MainPhaseTimeline? phases)
    {
        BeginShutdown();
        lock (lifecycle)
            return shutdown ??= ShutdownCoreAsync(phases);
    }

    private async Task ShutdownCoreAsync(MainPhaseTimeline? phases)
    {
        SessionOwner[] current;
        lock (lifecycle)
            current = sessions.Values.ToArray();
        var timerDrain = timers.DisposeAsync().AsTask();
        var webhookDrain = Webhooks.DrainAsync();
        // Start bounded foreground settlement immediately; accepted effects retain
        // their dependencies throughout grace and cancellation.
        await Task.WhenAll(
            current.Select(session =>
                session.Registry.Runner.ShutdownAsync(
                    cancelForeground: ToolScript.CancelForegroundForShutdown
                )
            )
        );
        phases?.Mark("turnDrain");
        await webhookDrain;
        phases?.Mark("webhooks");
        await timerDrain;
        phases?.Mark("timers");
        await DrainPublicationsAsync();
        phases?.Mark("publications");
        lock (lifecycle)
            current = sessions.Values.ToArray();
        // An accepted creation can publish during closure, but its runner is fenced.
        await Task.WhenAll(
            current.Select(session =>
                session.Registry.Runner.ShutdownAsync(
                    cancelForeground: ToolScript.CancelForegroundForShutdown
                )
            )
        );
        await Task.WhenAll(current.Select(session => session.DrainForegroundAsync()));
        // Deliveries are best-effort: one that meets the closed host only logs.
        await DrainTaskOwnerNotificationsAsync();
        phases?.Mark("turnDrain");
        await DrainCopyTransfersAsync();
        await waitTimeouts.DrainAsync();
        await waitLiveness.DrainAsync();
        phases?.Mark("transfersAndWaits");
        // Planners are independently owned. Release foreground waits first, then
        // cancel/drain planning without reclassifying interruption as user Stop.
        await Task.WhenAll(current.Select(session => session.Compactor.DrainIdleAsync()));
        await Task.WhenAll(current.Select(session => session.Compactor.StopAsync()));
        phases?.Mark("compaction");
        await Task.WhenAll(current.Select(session => session.DrainAsync()));
        phases?.Mark("ownerDrain");
        ToolScript.BeginShutdown();
        executor.BeginShutdown();
        mcp.BeginShutdown();
        Nodes.BeginShutdown();
        websockets.BeginShutdown();
        await ToolScript.DrainAsync();
        phases?.Mark("toolScript");
        await SaveFinalOwnersAsync(current);
        phases?.Mark("saves");
        await DrainVectorHooksAsync();
        await Vector.DisposeAsync();
        phases?.Mark("vector");
        foreach (var session in current)
            session.CloseSubscribers();
    }

    public void BeginShutdown()
    {
        RuntimeCredentials.Close();
        mcp.StopNotificationProducer();
        timers.StopFuture();
        Webhooks.CloseAdmission();
        Proposals.CancelRuns();
        // Detached runs do not survive the process; end them before draining their owners.
        ToolScript.CancelDetached();
        SessionOwner[] current;
        lock (lifecycle)
        {
            accepting = false;
            current = sessions.Values.ToArray();
            foreach (var session in current)
            {
                session.Registry.Runner.CloseAdmission();
                session.Compactor.StopIdleScheduling();
            }
        }
        // All owners are fenced before provider cancellation runs transport callbacks.
        foreach (var session in current)
            session.Registry.Runner.CancelPendingProvider();
        admissionStop.Cancel();
        waitTimeouts.Stop();
        waitLiveness.Stop();
    }

    public ValueTask DisposeAsync() => DisposeAsync(null);

    /// <param name="phases">Main's shutdown timeline, which receives one mark per group.</param>
    internal async ValueTask DisposeAsync(MainPhaseTimeline? phases)
    {
        BeginShutdown();
        // A failed drain is not permission to close dependencies beneath its owner.
        await ShutdownAsync(phases);
        await DrainPublicationsAsync();
        // Its pump reads the catalogs and services closed below.
        await Overview.DisposeAsync();
        await waitTimeouts.DisposeAsync();
        await waitLiveness.DisposeAsync();
        await ToolScript.DisposeAsync();
        await executor.DisposeAsync();
        await Browser.DisposeAsync();
        phases?.Mark("services");
        await mcp.DisposeAsync();
        await NodeProviders.DisposeAsync();
        Nodes.Dispose();
        await websockets.DisposeAsync();
        phases?.Mark("nodesAndTransports");
        // Each waits for its backfill to observe cancellation.
        await Usage.DisposeAsync();
        await Activity.DisposeAsync();
        phases?.Mark("backfills");
        await Journal.DisposeAsync();
        phases?.Mark("journal");
        await archiveWriter.DisposeAsync();
        phases?.Mark("archive");
        Tasks.Dispose();
        await Proposals.DisposeAsync();
        admissionStop.Dispose();
        Catalog.Dispose();
        http.Dispose();
        phases?.Mark("stores");
    }
}
