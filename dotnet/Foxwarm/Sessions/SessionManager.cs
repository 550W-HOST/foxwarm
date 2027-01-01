using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using Foxwarm.Limits;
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
    internal bool ToolCallConfirmation { get; }
    internal readonly ISessionCatalogStore Catalog;
    private readonly AgentCatalog agents;
    private readonly AgentMemory memory;
    private readonly Skills skills;
    private readonly LocalExecManager executor;

    internal IEnumerable<string> ExecLogRoots() => agents.ExecLogRoots();

    private readonly SessionDeletionChannels deletionChannels;
    private readonly HttpClient http;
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

    /// <summary>
    /// How the user restarts this installation, read when asked: the control script records what
    /// it started only after Main runs. Null where the installation's operator restarts it.
    /// </summary>
    internal Func<InstallationRestart>? Restart { get; set; }
    private readonly ModelRouting modelRouting = new();
    private readonly ModelInteractionDiagnostics diagnostics;
    internal ILlmJournalStore Journal { get; }

    /// <summary>Installation-wide usage read from the journal's derived ledger.</summary>
    internal UsageOverview Usage { get; }

    /// <summary>Installation activity: the derived index of tool effects and its records.</summary>
    internal ActivityIndex Activity { get; }

    /// <summary>Which results each WebUI viewer has seen.</summary>
    internal SessionSeen Seen { get; }

    /// <summary>The live feed behind System › Overview, and its rolling counters.</summary>
    internal Foxwarm.Overview.OverviewFeed Overview { get; }
    internal Foxwarm.Vector.VectorService Vector { get; }
    private readonly IAsyncDisposable archiveWriter;
    internal TaskService Tasks { get; }
    internal Foxwarm.Proposals.ProposalService Proposals { get; }
    internal AgentCatalog AgentMetadata => agents;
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

    // The memory root of an existing Agent: its memory directory, or over an Agent store the
    // store path `<agent>/memory`. Throws when the Agent does not exist.
    internal string MemoryRoot(string agent) => agents.AuthorizationMemoryRoot(agent);

    /// <summary>
    /// Test-only seam: when set, builds the storage context of a manager constructed without
    /// one (and without file-store test hooks), so existing tests can run against another
    /// backend. Product code never sets it.
    /// </summary>
    internal static Func<string, Foxwarm.Storage.IStorageContext>? StorageForTests { get; set; }

    /// <summary>The runtime's capability profile, fixed at construction.</summary>
    internal RuntimeCapabilities Capabilities { get; }
    internal RuntimeTimeZone Clock { get; }

    /// <summary>The runtime's Node HTTP previews; null until its HTTP server starts them, and when no preview domain is configured.</summary>
    internal Foxwarm.Previews.PreviewService? Previews { get; set; }

    // The Agent store, when the Agents' files are in one: with a storage context that has one
    // and no master Node. A runtime with a master Node keeps Agent folders on it, whatever its
    // Session stores are.
    internal IAgentStore? AgentStore => Capabilities.MasterNode ? null : Storage.AgentFiles;

    internal Channels.WebUi.HostedUploadStaging? UploadStaging { get; }

    internal AgentCatalog AgentCatalog => agents;

    internal Task ChangeTimeZoneAsync(TimeZoneInfo zone) => timers.ChangeTimeZoneAsync(zone);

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
        // The runtime's features; null is file mode's full profile.
        RuntimeCapabilities? capabilities = null,
        // The hosted tenant profile prompts are built for (AgentMemory); null in file mode.
        string? memoryProfile = null,
        Foxwarm.Telemetry.FoxwarmTraces? traces = null
    )
    {
        Capabilities = capabilities ?? RuntimeCapabilities.File;
        Clock = new(Capabilities.Profile is null ? null : Capabilities.InitialTimeZone);
        // The model client and Responses WebSockets are the tenant's: the egress guard is on
        // their handlers, and no connection is shared with another runtime.
        http = ProviderHttpRequest.CreateClient(Capabilities.Egress);
        Traces = traces;
        this.hostPaths = hostPaths;
        websockets = new(clock: options.Clock, egress: Capabilities.Egress, configuration: models.ConfigurationOwner);
        // The test hooks belong to the default file context; a supplied context brings its own.
        Storage =
            storage
            ?? (
                authorityStageHook is null && canonicalCommitBarrier is null
                    ? StorageForTests?.Invoke(root)
                    : null
            )
            ?? new Foxwarm.Storage.FileStorageContext(
                root,
                new(authorityStageHook, canonicalCommitBarrier)
            );
        // The tenant's blob limit applies to new images and artifacts.
        var blobQuota = Capabilities.Limits is { } blobLimits
            ? new Foxwarm.Limits.BlobQuota(
                blobLimits.BlobBytes,
                Storage is Foxwarm.Limits.IBlobUsage usage ? usage.StoredBlobBytesAsync : null
            )
            : null;
        BlobQuota = blobQuota;
        if (Capabilities.Limits is not null)
            hotCharges = new(ReferenceEqualityComparer.Instance);
        limitedImageBlobs = blobQuota?.Apply(Storage.ImageBlobs);
        Images = new(
            root,
            limitedImageBlobs ?? Storage.ImageBlobs,
            Storage.ImageDecoder
        );
        Artifacts = new(
            Path.Combine(root, "state", "artifacts"),
            ArtifactPreparation,
            blobQuota?.Apply(Storage.ArtifactBlobs) ?? Storage.ArtifactBlobs
        );
        ToolScript = new(Storage.ToolScriptRuns);
        if (Capabilities.Limits is not null)
        {
            ToolScript.AdmitProcess = token => Admission!.ToolScripts.EnterAsync(token);
            ToolScript.AdmitWorker = (nested, token) => nested
                ? new ValueTask<IDisposable>(Admission!.Workers.TryEnter() ?? throw new InvalidOperationException("Too many ToolScript runs are active. Try again when one finishes."))
                : Admission!.Workers.EnterAsync(token);
        }
        this.root = Path.GetFullPath(root);
        if (Capabilities.Limits is not null)
            UploadStaging = new(this.root, ReceivedFileLimit);
        var runtimeFiles = Path.Combine(this.root, "state", "runtime-runs");
        if (Directory.Exists(runtimeFiles))
            Directory.Delete(runtimeFiles, recursive: true);
        // The wire diagnostics copy request and response bodies: off with the tenant's journal.
        // A journal that always records needs no callback.
        diagnostics = new(this.root)
        {
            Recording = Storage.Journal.RecordingPolicy,
        };
        RecallTargets = new(this.root);
        Nodes = new(this.root, Storage.Documents, Storage.Credentials, pendingWrites)
        {
            MasterNode = Capabilities.MasterNode,
        };
        if (Capabilities.Limits is { } nodeLimits)
        {
            Nodes.Registry.MaxApprovedNodes = nodeLimits.ResidentNodes;
            Nodes.AdmitCall = token => Admission!.NodeExecs.EnterAsync(token);
        }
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
            pendingWrites,
            Capabilities.Providers,
            Clock,
            Capabilities.Connections
        );
        Nodes.Changed += () => TopologyChanged?.Invoke();
        var workspaceRoot = Path.GetFullPath(workspace);
        toolWorkspace = workspaceRoot;
        // A configuration owner over a database brings its documents; otherwise they are this
        // manager's files, as they have always been.
        ConfigDocuments =
            models.ConfigurationOwner?.Documents is { } configured
            and not Foxwarm.Storage.FileConfigDocuments
                ? configured
                : new Foxwarm.Storage.FileConfigDocuments(this.root, hostPaths?.McpConfigPath);
        authorization = new ToolAuthorizationAuthority(ConfigDocuments)
        {
            CeilingSource = models.ConfigurationOwner?.OperatorCeiling,
        };
        Storage.Identities.ValidateStartupEvidence(allowPendingIdentityRecovery: true);
        Directory.CreateDirectory(this.root);
        deletionChannels = new(this.root, documents: Storage.Documents);
        Catalog = Storage.Catalog;
        Tasks = new TaskService(
            this,
            new TaskStore(Storage.Tasks, ResolveTaskSessionId, TaskSessionAliases, TaskSessionReferences),
            id => Catalog.QueryAsync(() => ResolveTaskSessionId(id)),
            TaskAnchorSeqAsync,
            id => Catalog.QueryAsync(() => Find(id)?.Agent ?? CatalogMetadata(id)?.Agent)
        );
        Catalog.Changed += () => TopologyChanged?.Invoke();
        Catalog.BeforePresentationMutation = BeginCatalogMutation;
        Seen = new(Storage.Documents.Open(Foxwarm.Storage.StateDocumentName.SessionSeen));
        Overview = new(
            new(
                token => Foxwarm.Overview.OverviewTopology.BuildAsync(this, token),
                () => LocalProjections()
                    .Concat(Catalog.QuestionRows(Foxwarm.Overview.OverviewFeed.MaxRows))
                    .Concat(Catalog.WaitAndFailureRows(
                        AttentionWindow.Current,
                        Foxwarm.Overview.OverviewFeed.MaxRows
                    ))
                    .DistinctBy(row => SessionCatalog.Text(row["id"]))
                    .ToArray(),
                // An idle Session named by an event has no overlay row; its catalog row names it.
                id => LocalProjection(id) ?? Catalog.Get(id),
                modelRouting.Cooldowns
            )
        );
        TopologyChanged += Overview.TopologyChanged;
        var recoveringMove = Storage.Identities.ReadPendingMove();
        agents = new AgentCatalog(
            this.root,
            workspaceRoot,
            recoveringMove is { OwnsAgent: true, Phase: "rolling-back" }
                ? recoveringMove.OwnedAgent
                : null,
            // An Agent store has one layout: membership is its roots.
            canonicalLayout: hostPaths is not null || AgentStore is not null,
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
            installDefaultNode: () => models.ConfigurationOwner?.AgentDefaultNode,
            documents: Storage.Documents,
            store: AgentStore
        );
        Proposals = new Foxwarm.Proposals.ProposalService(this);
        skills = new Skills(
            agents,
            Path.GetFullPath(
                skillsRoot
                    ?? hostPaths?.SkillsRoot
                    ?? Path.Combine(AppContext.BaseDirectory, "skills")
            ),
            Capabilities.MasterNode,
            githubConnections: Capabilities.Connections?.Services.HasFlag(ConnectionServices.GitHub) == true
        );
        memory = new AgentMemory(
            agents,
            skills,
            FrameworkPrompt.TemplatePath(hostPaths?.ResourceRoot ?? AppContext.BaseDirectory),
            models,
            skillAccess: CatalogSkillAccess,
            files: AgentStore,
            masterNode: Capabilities.MasterNode,
            profile: memoryProfile,
            operatorPrompt: Capabilities.OperatorPrompt,
            simpleMode: () => WebUiMode.Read(ConfigDocuments) == WebUiMode.Simple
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
                using var currentUse = await ResolveExecCompletionOwnerAsync(sessionId);
                var current = currentUse.Owner;
                var eventPart = CompletionEvent(message);
                try
                {
                    if (
                        !await current.Entry.SaveLane.CommitBackgroundExecCompletionAsync(
                            execId,
                            eventPart,
                            executor.Purpose(execId)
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
                ?? throw new InvalidDataException("Exec Session membership is missing."),
            Storage.Documents
        );
        executor.MainLocal = Capabilities.MasterNode;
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
            foreach (var definition in LocalExecManager.Definitions(Capabilities.Connections?.Services ?? ConnectionServices.None))
                definitions.Add(definition?.DeepClone());
        if (Capabilities.Connections is not null)
            definitions.Add(ConnectionTools.ListDefinition(Capabilities.Connections.Services));
        definitions.Add(ArtifactToolDefinition.Definition());
        definitions.Add(ArchiveRecallTool.Definition());
        foreach (var definition in ArchiveControlTools.Definitions())
            definitions.Add(definition?.DeepClone());
        definitions.Add(ToolAuthorizationToolDefinition.Definition(Capabilities.MasterNode));
        definitions.Add((JsonNode?)ToolAuthorizationToolDefinition.ExplainDefinition(Capabilities.MasterNode));
        foreach (var definition in SecretToolDefinitions.Definitions())
            definitions.Add(definition?.DeepClone());
        foreach (var definition in FileDeliveryDefinitions.Definitions())
            definitions.Add(definition?.DeepClone());
        foreach (var definition in ExecControlDefinitions.Definitions())
            definitions.Add(definition?.DeepClone());
        foreach (var definition in Foxwarm.Previews.PreviewTools.Definitions())
            definitions.Add(definition?.DeepClone());
        foreach (var definition in MainLocalToolDefinitions.Definitions())
            definitions.Add(definition?.DeepClone());
        foreach (var definition in AgentToolDefinitions.Definitions())
        {
            if (!Capabilities.FileAgentTools && SessionWait.Text(definition?["name"]) is "export_agent" or "unfreeze_agent")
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
        definitions.Add((JsonNode)AskUserToolDefinitions.DesktopAccess());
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
        foreach (var definition in UnifiedToolDefinitions.All(Capabilities.Connections is not null))
            definitions.Add(definition?.DeepClone());
        mcp = new Foxwarm.McpClient(
            Capabilities.Egress,
            this.root,
            SessionWait.Text(models.ConfigurationOwner?.AppConfiguration["url"]),
            hostPaths?.McpConfigPath,
            Storage.Documents,
            ConfigDocuments
        );
        mcp.Configuration.StdioAvailable = Capabilities.StdioMcp;
        mcp.Configuration.MaxServers = Capabilities.Limits?.McpServers;
        if (models.ConfigurationOwner is { } configurationOwner)
            configurationOwner.Limits = Capabilities.Limits;
        tools = SessionToolExecutor.CreateRegistry(
            definitions,
            mcp,
            // Over an Agent store there is no folder; the spool then never reaches master.
            owner => agents.PhysicalFolders ? agents.AgentDirectory(owner.Agent) : "",
            Nodes,
            NodeProviders,
            Capabilities
        );
        tools.AcpProjects = AcpProjects;
        secrets = models.ConfigurationOwner?.Secrets;
        if (secrets is { } owned)
        {
            Capabilities.Connections?.Attach(owned);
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
        ToolCallConfirmation = models.ConfigurationOwner?.AppConfiguration["toolCallConfirmation"]?.GetValue<bool>() == true;
        clientOptions = options with { Tools = tools.ModelDefinitions(ToolCallConfirmation) };
        this.models = models;
        timers = new(Storage.Documents, DeliverTimerAsync, Clock);
        timers.ReportedModel = model => this.models.Canonical(model);
        waitTimeouts = new SessionWaitTimeouts(this);
        waitLiveness = new WaitLiveness(this);
        Journal = Storage.Journal;
        Usage = new UsageOverview(this, Journal);
        archiveWriter = Storage.Archive.AcquireWriter();
        Activity = new ActivityIndex(this);
        var vectorFactory = Storage as Foxwarm.Vector.IVectorOwnerFactory;
        var app = models.ConfigurationOwner?.AppConfiguration;
        Vector = new(
            this.root,
            vectorFactory?.CaptureConfiguration(app)
                ?? Foxwarm.Vector.VectorConfiguration.Capture(Storage.Archive is SqliteArchiveStore ? app : null),
            admissionStop.Token,
            vectorFactory,
            Capabilities.Egress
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

    private Dictionary<string, TaskSessionReference> TaskSessionReferences(string[] ids)
    {
        var resolved = ids.Chunk(200).SelectMany(Catalog.ResolveMany)
            .ToDictionary(pair => pair.Key, pair => SessionCatalog.Text(pair.Value["sessionId"]) ?? pair.Key, StringComparer.Ordinal);
        var rows = resolved.Values.Distinct(StringComparer.Ordinal).Chunk(200).SelectMany(Catalog.GetMany)
            .ToDictionary(row => SessionCatalog.Text(row["id"])!, StringComparer.Ordinal);
        return resolved.ToDictionary(pair => pair.Key,
            pair => new TaskSessionReference(pair.Value, TaskSessionAliases(rows.GetValueOrDefault(pair.Value))), StringComparer.Ordinal);
    }

    internal IReadOnlyList<string> TaskSessionAliases(string id) => TaskSessionAliases(Catalog.Get(id));

    private static IReadOnlyList<string> TaskSessionAliases(JsonObject? row) =>
        row?["aliases"] is JsonArray aliases
            ? aliases
                .Select(SessionCatalog.Text)
                .Where(value => value is not null)
                .Cast<string>()
                .ToArray()
            : [];

    private async Task<long?> TaskAnchorSeqAsync(string canonical)
    {
        var row = await Catalog.QueryAsync(() => Catalog.Get(canonical));
        if (row is null)
            return null;
        var agent = SessionCatalog.Text(row["agent"]) ?? "main";
        if (await Storage.Authority.ReadEnvelopeAsync(canonical, agent) is { } rootValue)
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
        var live = FindCanonical(canonical)?.Entry.Snapshot().NextMessageSeq;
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
        foreach (var row in Catalog.BriefRows())
            WatchBrief(SessionWait.Text(row["id"])!, SessionWait.Text(row["agent"])!, SessionWait.Text(row["briefPath"])!);
        phases?.Mark("catalog");
        await executor.RegisterRecordsAsync(id => Catalog.Get(id) is not null);
        phases?.Mark("execRecords");
        if (startMainServices)
        {
            Usage.StartBackfill(admissionStop.Token);
            Activity.StartBackfill(admissionStop.Token);
            if (!Capabilities.MasterNode && AgentStore is not null)
                toolOutputSweep ??= Task.Run(() => RunToolOutputSweepAsync(admissionStop.Token));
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
        // With the tenant's hot-owner limit, recovery loads now only what fits; the rest loads
        // after the processors start, in order, as earlier owners finish and leave room.
        var deferred = new List<string>();
        if (Admission is null)
            await Task.WhenAll(ids.Select(id => RecoverOwnerAsync(id, deferred)));
        else
            using (HotOwnerBudget.WithoutWaiting())
                foreach (var id in ids)
                    await RecoverOwnerAsync(id, deferred);
        phases?.Mark("ownerRecovery");
        // Before any Session starts processing or a timer fires.
        await MaterializeMigratedPlacementAsync();
        phases?.Mark("placement");
        var lostWaits = new List<string>();
        foreach (var row in catalogRows)
        {
            var id = SessionCatalog.Text(row["id"])!;
            if (
                SessionWait
                    .Strings(CatalogMetadata(id)?.Wait?["waitExecIds"])
                    .Any(value => IsAcpExec(value) || SessionSaveLane.LostAfterRestart(value))
            )
                lostWaits.Add(id);
        }
        foreach (var id in lostWaits)
        {
            OwnerUse? acquired;
            try
            {
                acquired = await UseRecoveryOwnerAsync(id);
            }
            catch (TenantLimitException error) when (error.Limit == "hotOwnerBytes")
            {
                if (!deferred.Contains(id))
                    deferred.Add(id);
                continue;
            }
            using var use = acquired;
            if (use is not null)
                await RecoverBackgroundWaitsAsync(use.Owner);
        }
        phases?.Mark("lostWaits");
        if (startMainServices)
            Console.WriteLine($"Session startup: loadedOwners={sessions.Count}.");
        servicesReady = true;
        foreach (var row in catalogRows)
            if (row["meta"]?[SessionSaveLane.Listeners] is JsonObject runs)
                foreach (var (runId, _) in runs)
                    ObserveListener(SessionCatalog.Text(row["id"])!, runId, true);
        if (startMainServices)
            scriptRunSweep ??= Task.Run(() => RunScriptSweepAsync(admissionStop.Token));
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
        if (deferred.Count == 0)
            await executor.ReconcileNowAsync();
        StartIdleRelease();
        foreach (var owner in sessions.Values)
        {
            using var use = TryUseOwner(owner);
            if (use is not null)
                StartRecoveredProcessing(use.Owner);
        }
        // A completed exec owned by a deferred Session may itself need space. Deliver after
        // activation, independently of the runnable-owner pass and its progress.
        if (deferred.Count != 0)
        {
            deferredRecovery = RecoverDeferredAsync(deferred, lostWaits.ToHashSet(), startMainServices);
            deferredRecovery = Task.WhenAll(deferredRecovery, executor.ReconcileNowAsync());
        }
        executor.StartReconciliation();
        phases?.Mark("execReconcile");
    }

    private async Task<OwnerUse> ResolveExecCompletionOwnerAsync(string sessionId)
    {
        // A notification cannot hold a shared cold load waiting for space while the recovery
        // pass needs to get past this owner. Its durable exec record retries on reconciliation.
        using var immediate = Admission is not null && !deferredRecovery.IsCompleted
            ? HotOwnerBudget.WithoutWaiting() : null;
        return await UseRequiredAsync(sessionId);
    }

    private Task deferredRecovery = Task.CompletedTask;

    private void StartRecoveredProcessing(SessionOwner owner)
    {
        StartNotifyDeliveries(owner);
        var envelope = owner.Entry.Snapshot().AuthorityEnvelope;
        if (
            (
                !ExternalRuntimeState.IsExternal(envelope)
                || SessionWait.Text(envelope["externalRuntime"]?["status"]) == "complete"
            ) && owner.Registry.HasRunnableWork(owner.Entry)
        )
            _ = owner.StartProcessing();
    }

    private async Task<OwnerUse?> UseRecoveryOwnerAsync(string id, CancellationToken token = default)
    {
        using var immediate = Admission is null ? null : HotOwnerBudget.WithoutWaiting();
        return await UseExistingAsync(id, token);
    }

    // Try each outstanding owner once per pass. A smaller owner that fits behind a larger
    // blocked owner can start immediately, without spinning on the blocked owner.
    private async Task RecoverDeferredAsync(List<string> pending, HashSet<string> lostWaits, bool startMainServices)
    {
        var budget = Admission!.HotOwners;
        while (pending.Count > 0 && accepting)
        {
            long smallest = long.MaxValue;
            foreach (var id in pending.ToArray())
            {
                if (!accepting)
                    return;
                try
                {
                    OwnerUse? acquired;
                    try
                    {
                        acquired = await UseRecoveryOwnerAsync(id, admissionStop.Token);
                    }
                    catch (TenantLimitException error) when (error.Limit == "hotOwnerBytes")
                    {
                        smallest = Math.Min(smallest, error.RequestedBytes);
                        continue;
                    }
                    using var use = acquired;
                    if (use is not null)
                    {
                        var owner = use.Owner;
                        if (lostWaits.Contains(id))
                            await RecoverBackgroundWaitsAsync(owner);
                        if (startMainServices)
                            await ReconcileTimerWaitsAsync(owner);
                        StartRecoveredProcessing(owner);
                    }
                }
                catch (Exception) when (!accepting || admissionStop.IsCancellationRequested)
                {
                    return;
                }
                catch (Exception error)
                {
                    MainLog.Diagnostic("Session recovery failed: " + MainLog.SafeFailure(error), failure: true);
                }
                pending.Remove(id);
            }
            if (pending.Count > 0)
                try
                {
                    await budget.WaitForCapacityAsync(
                        smallest,
                        () => pending.Any(sessions.ContainsKey),
                        admissionStop.Token
                    );
                }
                catch (OperationCanceledException) when (admissionStop.IsCancellationRequested)
                {
                    return;
                }
        }
    }

    private async Task RecoverOwnerAsync(string id, List<string> deferred)
    {
        try
        {
            await RequiredAsync(id);
        }
        catch (TenantLimitException error) when (error.Limit == "hotOwnerBytes")
        {
            deferred.Add(id);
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
    internal event Action<SessionOwner, SessionAlert>? Alert;

    // Binding checks from this runtime's topology subscribers share the notification order,
    // including when an earlier subscriber is still completing a selected revocation.
    private readonly object bindingGate = new();
    private Task bindingChecks = Task.CompletedTask;

    internal void QueueBindingCheck(Func<Task> check)
    {
        lock (bindingGate)
            bindingChecks = bindingChecks.ContinueWith(_ => check(), CancellationToken.None,
                TaskContinuationOptions.None, TaskScheduler.Default).Unwrap();
    }


    // Identity changes must finish stale-binding checks before releasing their claims: a
    // later move or recreation could otherwise hide that a previously bound lifetime ended.
    private Task PendingBindingChecks()
    {
        lock (bindingGate)
            return bindingChecks;
    }

    internal void NotifyCreated(SessionOwner owner)
    {
        var wasBusy = false;
        owner.ChangedProjection = (value, row) =>
        {
            if (!IsCurrentOwner(owner))
                return;
            if (value.Kind is SessionEventKind.StateChanged or SessionEventKind.MessageCommitted)
            {
                row ??= Catalog.Get(owner.Id);
                var meta = OverlayMainMetadata(owner.AuthorityMetadata(), row);
                CaptureLocalProjection(owner, meta, row);
                if (value.Kind == SessionEventKind.StateChanged)
                {
                    if (servicesReady && !IsDeletionClaimed(owner.Id))
                    {
                        if (owner.Entry.IdentityAvailable)
                            waitTimeouts.Transition(owner.Id, meta.Wait ?? SessionCatalog.WaitProjection(row?["meta"]?["wait"]));
                        waitLiveness.Transition(owner.Id, meta);
                    }
                    var ended = wasBusy && !meta.Busy;
                    wasBusy = meta.Busy;
                    if (ended && briefFiles.ContainsKey(owner.Id))
                        _ = Task.Run(() => RefreshBriefAsync(owner.Id));
                    ObserveChannelTurn(owner, meta);
                }
                Overview.SessionChanged(owner.Id);
            }
            Changed?.Invoke(value);
        };
        var row = Catalog.Get(owner.Id);
        CaptureLocalProjection(owner, OverlayMainMetadata(owner.AuthorityMetadata(), row), row);
        if (servicesReady)
        {
            _ = ReconcileTimerWaitsAsync(owner);
            StartNotifyDeliveries(owner);
        }
        TopologyChanged?.Invoke();
    }

    // Detached: the owner's processor is still finishing its turn, and the delivery commits to
    // the creators' Sessions.
    private void NotifyTaskOwnerInterrupted(SessionOwner owner, bool failed)
    {
        if (!Accepting || IsDeletionClaimed(owner.Id))
            return;
        var error = failed ? owner.Entry.LastBackgroundProcessorFailure?.Message : null;
        var pending = Task.Run(async () =>
        {
            var parent = owner.Metadata().ParentSessionId;
            if (!await Tasks.NotifyOwnerInterruptedAsync(owner.Id, failed, error, parent))
                await NotifyListenerStoppedAsync(owner, failed ? "llm-failed" : "stopped", error);
        });
        TrackNotification(pending);
    }

    private void TrackNotification(Task pending)
    {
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
        owner.Entry.PauseTurns = () => turnsPaused;
        owner.Entry.QueuedInputsAppended = rows =>
        {
            // Detached; never delays the turn's model request.
            if (!ExternalRuntimeState.IsExternal(owner.Entry.Snapshot().AuthorityEnvelope))
                StartAutoTitle(owner, rows);
        };
        owner.Entry.NotifiesCommitted = () => StartNotifyDeliveries(owner);
        owner.Entry.ExternalTurn = (host, token) =>
        {
            RequireRuntimeAvailable(ExternalRuntimeState.ConditionName(owner.Entry.Snapshot().AuthorityEnvelope) ?? ExternalRuntimeState.ClaudeCode);
            return new AcpSessionDriver(this, owner, host).RunAsync(token);
        };
        owner.Entry.RevokeExternalRun = () => RuntimeCredentials.Revoke(owner);
        owner.Entry.ToolProgress = (call, start) => ChannelToolProgress(owner, call, start);
        owner.Entry.StructuredProgress = progress => ChannelStructuredProgress(owner, progress);
        owner.Entry.TurnEnded = error => NotifyListenerStoppedAsync(owner, error is null ? "idle" : "failed", error?.Message);
        owner.ProcessingEnded = async () =>
        {
            await RecheckListeningParentAsync(owner);
            await ArchiveIdleAgentAsync(owner.Agent);
        };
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

    // RuntimeCapabilities.ClaudeRuntime: without it no Session is created on, or runs a turn of,
    // the external Claude Code runtime.
    internal void RequireRuntimeAvailable(string runtime)
    {
        if (ExternalRuntimeState.IsExternalSelection(runtime) && !Capabilities.ClaudeRuntime)
            throw new InvalidDataException($"The {ExternalRuntimeState.SelectionDisplayName(runtime)} runtime is not available on this server.");
    }

    // The tool authorization policy, MCP servers and WebUI settings of this runtime.
    internal Foxwarm.Storage.IConfigDocumentStore ConfigDocuments { get; }

    internal RecallTargetLog RecallTargets { get; }
    public bool Accepting => accepting;
    public HostModels Models => models;

    internal IArchiveSession ArchiveReader(string sessionId) =>
        Storage.Archive.ForSession(sessionId);

    internal SessionOwner? FindCanonical(string id) =>
        sessions.TryGetValue(id, out var owner) && !owner.Entry.Retired && !IsRetiring(id) ? owner : null;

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
            MasterNode = Capabilities.MasterNode,
            Secrets = secrets,
        };
        hosted.RunningExecCount = () => RunningExecs(hosted).Length;
        hosted.Archive = store.Archive;
        hosted.AuthorityStore = store;
        hosted.Executor = executor;
        var requests = new ModelRequestOwner(
            http,
            clientOptions,
            modelRouting,
            Capabilities.Egress,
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
            Tasks,
            node => AcpProjects.TryGetValue(node, out var project) && project.Includes(hosted)
                ? project.DirectorySet : null
        );
        var registry = new SessionRegistry(
            store,
            new RequestChatService(chat, hosted),
            new SessionToolExecutor(
                AgentWorkspace(agent, pendingWrites, hosted.Id),
                hosted,
                this,
                tools
            ),
            migrateGoal: MigrateGoalSnapshotAsync,
            parentSessionResolver: _ => hosted.Metadata().ParentSessionId
        )
        {
            MasterNode = Capabilities.MasterNode,
            Clock = Clock,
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
            StartChannelTurn(hosted);
            try
            {
                await NodeProviders.RefreshAsync(CurrentNode(hosted), admissionStop.Token);
            }
            catch (Exception error) when (error is IOException or InvalidOperationException) { }
            await MaybeRefreshStaleAsync(hosted);
        };
        registry.HasOutstandingWork = () => HasOutstandingWorkAsync(hosted);
        registry.OnResult = alert => Alert?.Invoke(hosted, alert);
        registry.OnTurnCompleted = (_, result) =>
        {
            if (ExternalRuntimeState.IsExternal(hosted.Entry.Snapshot().AuthorityEnvelope))
                return Task.CompletedTask;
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
        if (Capabilities.Limits is not null)
        {
            registry.TurnAdmission = EnterTurnAsync;
            registry.AdmissionClosed = admissionStop.Token;
            registry.TurnAdmissionWaiting = hosted.PublishStateChanged;
        }
        registry.OnSafePoint = _ =>
            ExternalRuntimeState.IsExternal(hosted.Entry.Snapshot().AuthorityEnvelope)
                ? Task.CompletedTask
                : hosted.Compactor.SafePointAsync();
        registry.OnRetrySafePoint = _ =>
            ExternalRuntimeState.IsExternal(hosted.Entry.Snapshot().AuthorityEnvelope)
                ? Task.CompletedTask
                : hosted.Compactor.SafePointAsync(propagateFailure: true);
        registry.OnChildReportMissing = (_, parent, reply) =>
            DeliverChildReportMissingAsync(hosted, parent, reply);
        registry.HasCompletedCompact = _ => hosted.Compactor.HasCompletedJob;
        registry.TriggerOverride = _ =>
            Accepting && !IsDeletionClaimed(hosted.Id) && !hosted.Entry.Retired
                ? hosted.StartProcessing()
                : Task.CompletedTask;
        return hosted;
    }

    private async Task<bool> HasOutstandingWorkAsync(SessionOwner owner)
    {
        // Delivery can race with the command's deregistration or the reporting child's last turn.
        var reports = owner.Entry.TurnReports;
        if (RunningExecs(owner).Any(exec => !reports.Any(report => report.Exec == exec.Id))) return true;
        // Use the same live activity and durable waits as the Session panel. No child loads.
        var children = await Catalog.QueryAsync(() => Catalog.IdentityChildren(owner.Id));
        foreach (var row in children)
        {
            if (SessionCatalog.Flag(row["archived"]) || SessionCatalog.Text(row["id"]) is not { } id) continue;
            var current = LocalProjection(id) ?? row;
            if (current["meta"]?["wait"] is not null) return true;
            if (reports.Any(report => report.Session == id)) continue;
            if (SessionCatalog.Flag(current["busy"])
                || SessionCatalog.Flag(current["_runtimeState"]?["processing"])
                || SessionCatalog.Flag(current["_compacting"])
                || SessionWait.Number(current["queueLength"]) > 0 && !SessionCatalog.Flag(current["passiveQueue"])) return true;
        }
        return false;
    }

    // A persisted runtime event in the parent, like a background completion; it is
    // transparent to the parent's own report boundary and wakes an idle parent.
    private async Task DeliverChildReportMissingAsync(SessionOwner child, string parentId, string reply)
    {
        using var parentUse = await UseRequiredAsync(parentId);
        var parent = parentUse.Owner;
        var item = new QueueItem(
            QueueItemType.Background,
            [new JsonObject { ["system"] = SessionBoundary.ChildReportMissing(child.Id, reply) }]
        ) { Candidate = HasListeners(parent) ? ChildEvent(child, "stopped", "missing-report", reply) : null };
        try
        {
            await parent.Entry.SaveLane.AdmitAsync(item, SaveKind.Strict);
        }
        finally
        {
            if (item.Candidate?.ReservedFor is { } id)
                SignalListener(id);
            else if (
                Accepting
                && !parent.Entry.WithState(state => state.Busy || state.Stopping)
                && parent.Registry.HasRunnableWork(parent.Entry)
            )
                parent.Registry.Trigger(parent.Id);
        }
    }

    internal MainBrowserTools Browser { get; } = new();

    /// <summary>Adds the embedding host's tools to master (the Desktop app's desktop_* tools), before Main starts.</summary>
    internal void AddHostTools(Foxwarm.Nodes.INodeHostTools host)
    {
        tools.RegisterHostTools(host);
        if (host is Foxwarm.DesktopControl.DesktopTools desktop)
            desktopTools = desktop;
    }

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
        // ShutdownAsync publishes this task under lifecycle. Release that lock before
        // taking owner gates: a cancelling prewarm can publish readiness through lifecycle.
        await Task.Yield();
        try
        {
            await DrainForShutdownAsync(phases);
        }
        finally
        {
            // The terminal boundary every host reaches, also on composition rollback: the
            // replica's budgets forget this runtime even when a final save failed. It accepts
            // nothing more and offers no owners to release; its storage stays open.
            DisposeAdmission();
        }
    }

    private async Task DrainForShutdownAsync(MainPhaseTimeline? phases)
    {
        // Deferred recovery stops at BeginShutdown; it loads no owner after this.
        var listenerDrain = ToolScript.DrainListeningAsync();
        await deferredRecovery;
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
        if (toolOutputSweep is not null)
            await toolOutputSweep;
        if (scriptRunSweep is not null)
            await scriptRunSweep;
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
        await listenerDrain;
        ToolScript.BeginShutdown();
        executor.BeginShutdown();
        mcp.BeginShutdown();
        Nodes.BeginShutdown();
        websockets.BeginShutdown();
        await ToolScript.DrainAsync();
        await DrainListenersAsync();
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
        listenerStop.Cancel();
        ToolScript.CancelDetached();
        StopIdleRelease();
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
        {
            session.Compactor.CancelPrewarm();
            session.Registry.Runner.CancelPendingProvider();
        }
        admissionStop.Cancel();
        waitTimeouts.Stop();
        waitLiveness.Stop();
    }

    public ValueTask DisposeAsync() => DisposeAsync(null);

    /// <param name="phases">Main's shutdown timeline, which receives one mark per group.</param>
    internal async ValueTask DisposeAsync(MainPhaseTimeline? phases)
    {
        BeginShutdown();
        try
        {
            await DisposeServicesAsync(phases);
        }
        finally
        {
            // Also when disposal starts here, without a shutdown first.
            DisposeAdmission();
        }
    }

    private async Task DisposeServicesAsync(MainPhaseTimeline? phases)
    {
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
        UploadStaging?.Dispose();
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
    // The wire diagnostics' recording callback; null when the journal always records.
    internal Func<bool>? DiagnosticsRecordingForTest => diagnostics.Recording;
}
