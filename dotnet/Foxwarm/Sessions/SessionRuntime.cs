using System.Text.Json.Nodes;
using Foxwarm.Models;

namespace Foxwarm.Sessions;

internal enum SessionEventKind
{
    MessageCommitted,
    QueueHistoryAppended,
    StateChanged,
    ModelStream,
    RequestProgress,
    DraftChanged,
    ProcessingError,
    CommandReply,
    Deleted,
}

internal sealed record SessionRuntimeEvent(
    string SessionId,
    SessionEventKind Kind,
    JsonNode? Data,
    SessionSnapshot? Snapshot = null
);

internal sealed record SessionMetadata(
    string Id,
    string Agent,
    JsonObject Display,
    bool Busy,
    bool Stopping,
    long? BusyStartedAt,
    int QueueLength,
    int MessageCount,
    long NextMessageSeq,
    long HistoryVersion,
    string? Model,
    double CachedTokens,
    double InputTokens,
    double OutputTokens,
    JsonObject? Wait = null,
    double? Cost = null,
    bool LlmFailed = false,
    string Runtime = "foxwarm",
    JsonObject? ExternalRuntime = null,
    JsonObject? Questions = null,
    string? LastReplyExcerpt = null,
    bool PreserveCatalogReplyExcerpt = false,
    JsonObject? Brief = null
)
{
    public string? ParentSessionId => SessionCatalog.Text(Display["parentSessionId"]);
    public string? DisplayName => SessionCatalog.Text(Display["displayName"]);
    public bool Archived => SessionCatalog.Flag(Display["archived"]);
    public bool Pinned => SessionCatalog.Flag(Display["pinned"]);
    public double? LastResultAt => SessionWait.Number(Display[SessionTurnResult.Field]);
    public double LastMessageTime => Display["lastMessageTime"]!.GetValue<double>();
    public string? Effort => SessionCatalog.Text(Display["effort"]);
    public string? ChildModel => SessionCatalog.Text(Display["childModelDefault"]);
    public string? ChildEffort => SessionCatalog.Text(Display["childEffortDefault"]);
    public string? CompactPrewarm => SessionCatalog.Text(Display["compactPrewarm"]);
}

/// <summary>Session-semantic in-process API. Channels receive cloned projections, never mutable owners.</summary>
internal sealed class SessionRuntime(SessionManager manager)
{
    internal SessionManager Manager => manager;
    internal Action<string>? SemanticOwnerLookupObserved { get; set; }

    public SessionOwner? Owner(string id)
    {
        SemanticOwnerLookupObserved?.Invoke(id);
        return manager.Find(id);
    }

    public Task<SessionOwner?> GetOwnerAsync(
        string id,
        CancellationToken cancellationToken = default
    ) => manager.GetExistingAsync(id, cancellationToken);

    public JsonObject? GetSession(string id) => Owner(id)?.BuildDto();

    public JsonObject[] ListSessions() => manager.ListPresentations();

    internal Task<JsonObject[]> ListSessionsAsync() => manager.CatalogPresentationsAsync(null, includeLocal: true);
    internal Task<SessionSearchRow[]> SearchRowsAsync() => manager.SearchRowsAsync();

    internal (long Total, JsonObject[] Page) ListPage(int start, int count) =>
        manager.CatalogMetadataOffset(start, count);

    internal ISessionCatalogStore Catalog => manager.Catalog;
    internal string PresentationRevision => manager.PresentationRevision;

    internal JsonObject[] LocalProjections() => manager.LocalProjections();

    internal JsonObject[] Projections(string[] ids, bool includeLocal = false) =>
        manager.CatalogPresentations(ids, includeLocal);

    internal Task<JsonObject[]> ProjectionsAsync(string[] ids, bool includeLocal = false) =>
        manager.CatalogPresentationsAsync(ids, includeLocal);

    internal JsonObject? Projection(string id) => Projections([id]).FirstOrDefault();

    public event Action<SessionRuntimeEvent> Changed
    {
        add => manager.Changed += value;
        remove => manager.Changed -= value;
    }
    internal void QueueBindingCheck(Func<Task> check) => manager.QueueBindingCheck(check);

    public event Action TopologyChanged
    {
        add => manager.TopologyChanged += value;
        remove => manager.TopologyChanged -= value;
    }

    public async Task ContinueAsync(string id)
    {
        using var use = await manager.UseRequiredAsync(id);
        await use.Owner.StartProcessing(retry: true);
    }

    public async Task SubmitAndRunAsync(
        string id,
        QueueItem item,
        QueueDelivery delivery = QueueDelivery.Now
    )
    {
        using var use = await manager.UseRequiredAsync(id);
        var owner = use.Owner;
        await owner.Registry.Ingress.EnqueueAsync(owner.Id, item, delivery);
    }

    internal async Task<bool> SubmitAndRunAsync(
        SessionOwner owner,
        QueueItem item,
        Action? beforeAdmission = null,
        QueueDelivery delivery = QueueDelivery.Now,
        WebSend? send = null
    )
    {
        await manager.WaitForIdentityMutationAsync(owner.Id);
        manager.RequireFileIngressOwner(owner);
        if (send is not null)
            return await owner.Registry.Ingress.EnqueueWebSendAsync(owner.Id, item, send, beforeAdmission, delivery);
        if (beforeAdmission is null)
            await owner.Registry.Ingress.EnqueueAsync(owner.Id, item, delivery);
        else
            await owner.Registry.Ingress.EnqueueCheckedAsync(
                owner.Id,
                item,
                beforeAdmission,
                delivery
            );
        return true;
    }

    internal async Task SubmitChannelAsync(SessionOwner owner, QueueItem item, bool polled = false, string? receipt = null, Action? beforeAdmission = null)
    {
        await manager.WaitForIdentityMutationAsync(owner.Id);
        owner.Entry.RequireIdentityAuthority();
        if (!ReferenceEquals(manager.Find(owner.Id), owner))
            throw new InvalidOperationException(
                "Channel input Session owner is no longer current."
            );
        if (polled)
            await owner.Registry.Ingress.EnqueuePolledInputAsync(owner.Id, item, receipt, () =>
            {
                if (!manager.Accepting) throw new OperationCanceledException();
            });
        else if (beforeAdmission is null)
            await owner.Registry.Ingress.EnqueueAsync(owner.Id, item);
        else
            await owner.Registry.Ingress.EnqueueCheckedAsync(owner.Id, item, beforeAdmission);
    }

    internal async Task SubmitExternalAsync(
        SessionOwner owner,
        QueueItem item,
        Action beforeAdmission
    )
    {
        await RequireExternalOwnerAsync(owner);
        await owner.Registry.Ingress.EnqueueExternalAsync(owner.Id, item, beforeAdmission);
    }

    /// <summary>
    /// Strictly admits one verified webhook delivery to an existing Session. Returns false when
    /// the same delivery receipt was already accepted or <paramref name="shape"/> declined it;
    /// a missing target is never created.
    /// </summary>
    internal async Task<bool> SubmitWebhookAsync(
        string id,
        QueueItem item,
        string? receipt,
        bool wake = true,
        Func<IReadOnlyList<QueueItem>, QueueItem, QueueItem?>? shape = null
    )
    {
        using var use = await manager.UseRequiredAsync(id);
        var owner = use.Owner;
        await RequireExternalOwnerAsync(owner);
        return await owner.Registry.Ingress.EnqueueWebhookAsync(
            owner.Id,
            item,
            receipt,
            () =>
            {
                if (!manager.Accepting)
                    throw new HostShuttingDownException();
            },
            wake,
            shape
        );
    }

    /// <summary>Runs a webhook handler as an unattended ToolScript owned by the target Session.</summary>
    internal Task<JsonObject?> RunWebhookScriptAsync(
        string id,
        JsonObject script,
        string webhookId,
        CancellationToken shutdown
    ) => manager.RunWebhookScriptAsync(id, script, webhookId, shutdown);

    internal Task<JsonObject> ReadScriptRunAsync(
        string runId,
        string ownerId,
        CancellationToken token
    ) => manager.ToolScript.ReadOwnedRunAsync(runId, ownerId, token);

    internal WebhookActivity Webhooks => manager.Webhooks;

    internal bool Accepting => manager.Accepting;

    private async Task RequireExternalOwnerAsync(SessionOwner owner)
    {
        await manager.WaitForIdentityMutationAsync(owner.Id);
        // Text-only external admission has no attachment/Node materialization dependency.
        owner.Entry.RequireIdentityAuthority();
        if (!ReferenceEquals(manager.Find(owner.Id), owner))
            throw new InvalidOperationException(
                "External input Session owner is no longer current."
            );
    }

    public async Task<JsonObject> UpdateSettingsAsync(string id, JsonObject settings)
    {
        using var use = await manager.UseRequiredAsync(id);
        return await use.Owner.UpdateModelAsync(settings);
    }

    internal Task<PresentationChange> ChangePresentationAsync(
        Func<ISessionCatalogStore, Task<PresentationChange>> action
    ) => manager.ChangePresentationAsync(action);

    internal void ReplyToCommand(string id, string text) => manager.ReplyToCommand(id, text);

    internal Task<JsonObject> MoveIdentityAsync(SessionOwner caller, JsonObject args) =>
        manager.MoveIdentityAsync(caller, args);

    internal Task<JsonObject> DeleteAsync(
        string id,
        bool recursive = false,
        SessionOwner? source = null
    ) => manager.DeleteAsync(id, recursive, source);

    public Task UpdateDisplayNameAsync(string id, string? name) => manager.RenameAsync(id, name);

    public async Task<string?> RefreshSnapshotAsync(string id)
    {
        using var use = await manager.UseRequiredAsync(id);
        return await manager.RefreshSnapshotAsync(use.Owner);
    }

    public async Task<StopResult> StopAsync(string id)
    {
        using var use = await manager.UseRequiredAsync(id);
        var owner = use.Owner;
        if (owner.Compactor.Standalone)
        {
            owner.Compactor.CancelPrewarm();
            return new(false, false);
        }
        var result = await owner.Registry.Control.StopAsync(owner.Id);
        await owner.DrainForegroundAsync();
        return result;
    }

    public async Task<ClearHistoryResult> ClearHistoryAsync(string id)
    {
        using var use = await manager.UseRequiredAsync(id);
        return await manager.ClearAsync(use.Owner);
    }

    public async Task<SessionOwner> ForkAsync(string id, string? suffix = null)
    {
        using var use = await manager.UseRequiredAsync(id);
        return await manager.ForkAsync(use.Owner, suffix);
    }

    public async Task<SessionOwner> ForkCommandAsync(string id, string suffix, string? message)
    {
        using var use = await manager.UseRequiredAsync(id);
        var parent = use.Owner;
        var child = await manager.ForkAsync(parent, suffix, childMode: true);
        var delivered = false;
        if (message is not null)
        {
            try
            {
                await SubmitAndRunAsync(child, QueueItem.UserText(message));
                delivered = true;
            }
            catch (Exception error)
            {
                throw new CommittedSessionCreationException(
                    child.Id,
                    $"Forked Session '{child.Id}' was committed but its initial message delivery failed.",
                    error,
                    error is AuthorityCommittedException
                );
            }
        }
        try
        {
            await manager.NotifyManualForkAsync(parent, child, message);
        }
        catch (Exception error)
        {
            throw new CommittedSessionCreationException(
                child.Id,
                $"Forked Session '{child.Id}' was committed but the parent notice failed.",
                error,
                delivered,
                error is AuthorityCommittedException
            );
        }
        return child;
    }

    public async Task<DequeueResult> DequeueAsync(string id)
    {
        using var use = await manager.UseRequiredAsync(id);
        var owner = use.Owner;
        return await owner.Registry.Control.DequeueAsync(owner.Id);
    }

    /// <summary>Changes the delivery of a queued WebUI message, or removes it when null.</summary>
    public async Task<QueuedInputChange> ChangeQueuedInputAsync(
        string id,
        string clientMessageId,
        QueueDelivery? delivery,
        Func<System.Text.Json.Nodes.JsonObject, bool>? owns = null
    )
    {
        using var use = await manager.UseRequiredAsync(id);
        var owner = use.Owner;
        return await owner.Registry.Control.ChangeQueuedInputAsync(
            owner.Id,
            clientMessageId,
            delivery,
            owns
        );
    }
}

internal sealed partial class SessionOwner
{
    internal Func<SessionMetadata, SessionMetadata>? MainMetadata { get; init; }
    private readonly object replyExcerptGate = new();
    private SessionHistory? replyExcerptHistory;
    private string? replyExcerpt;
    private bool replyExcerptHasContextBlock;

    private (string? Excerpt, bool HasContextBlock) ReplyExcerptState(SessionHistory history)
    {
        lock (replyExcerptGate)
        {
            if (ReferenceEquals(history, replyExcerptHistory))
                return (replyExcerpt, replyExcerptHasContextBlock);
            var excerpt = SessionReplyExcerpt.FromHistory(history);
            var hasBlock = excerpt is null && SessionReplyExcerpt.HasContextBlock(history);
            replyExcerptHistory = history;
            replyExcerpt = excerpt;
            replyExcerptHasContextBlock = hasBlock;
            return (excerpt, hasBlock);
        }
    }

    internal string ExecutionNode(JsonObject authority) =>
        SessionManager.ResolveExecutionNode(authority);

    // False when the runtime has no master Node (RuntimeCapabilities.MasterNode).
    internal bool MasterNode { get; init; } = true;

    // The current Node as Session presentation reports it: null for none.
    internal string? PresentedNode(JsonObject authority) =>
        SessionManager.PresentedNode(ExecutionNode(authority), MasterNode);

    public SessionMetadata Metadata()
    {
        var value = AuthorityMetadata();
        return MainMetadata?.Invoke(value) ?? value;
    }

    internal SessionMetadata AuthorityMetadata() => Entry.WithState(state =>
        {
            var envelope = state.AuthorityEnvelope;
            var (excerpt, hasContextBlock) = ReplyExcerptState(state.History.Snapshot());
            static string? Text(JsonNode? node) =>
                node is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;
            static double Number(JsonNode? node) => SessionWait.Number(node) ?? 0;
            static bool Flag(JsonNode? node) =>
                node is JsonValue value && value.TryGetValue<bool>(out var flag) && flag;
            var external = envelope["externalRuntime"]?.DeepClone() as JsonObject;
            if (external is not null)
                external["canContinue"] = ExternalRuntimeState.CanContinue(
                    envelope,
                    state.Queue.Any(SessionTurnRunner.Deliverable)
                );
            return new SessionMetadata(
                Id,
                Agent,
                SessionDisplayFields.Capture(envelope, state.Meta, catalog: false),
                state.Busy,
                state.Stopping,
                state.BusyStartedAt,
                state.Queue.Count(SessionCompactor.Ordinary),
                state.History.Count,
                state.NextMessageSeq,
                state.HistoryVersion,
                ExternalRuntimeState.IsExternal(envelope)
                    ? Text(envelope["externalRuntime"]?["model"])
                    : Text(envelope["model"]),
                Number(envelope["stats"]?["totalCachedTokens"]),
                Number(envelope["stats"]?["totalInputTokens"]),
                Number(envelope["stats"]?["totalOutputTokens"]),
                SessionRuntimeState.WaitProjection(state.Meta),
                Cost: SessionWait.Number(envelope["stats"]?["totalCost"]),
                LlmFailed: Flag(state.Meta["llmFailed"]),
                Runtime: Text(envelope["runtime"]) ?? "foxwarm",
                ExternalRuntime: external,
                Questions: SessionQuestions.Projection(state.Meta),
                LastReplyExcerpt: excerpt,
                PreserveCatalogReplyExcerpt: hasContextBlock
            );
        });

    internal Func<int>? RunningExecCount { get; set; }

    public JsonObject BuildDto() => BuildDto(Metadata());

    public JsonObject BuildDto(SessionMetadata meta)
    {
        var catalog = models.Capture();
        var dto = SessionPresentation.Build(meta, catalog, ResolveAncestry, ToolActive, Compacting);
        if (!ExternalRuntimeState.IsExternalKind(meta.Runtime) && catalog.All.Count > 0 && Compactor is not null)
        {
            var prewarm = Compactor.PrewarmSettings(catalog, meta);
            dto["effectiveCompactPrewarm"] = prewarm.Mode;
            dto["asyncCompact"] = prewarm.Background;
        }
        dto["runtimeState"] = RuntimeSnapshot(meta);
        // Background commands still tracked for this Session; the WebUI lists them on request.
        dto["runningExecs"] = RunningExecCount?.Invoke() ?? 0;
        Entry.WithState(state =>
        {
            dto["currentNode"] = PresentedNode(state.AuthorityEnvelope);
            dto["cwd"] = state.AuthorityEnvelope["cwd"]?.DeepClone();
            AcpSessionOptions.Present(dto, state.AuthorityEnvelope);
            if (NotifiedSessions.Undelivered(state.Meta) is { } undelivered)
                dto["notifyDeliveries"] = undelivered;
        });
        return dto;
    }
}
