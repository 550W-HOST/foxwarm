using System.Diagnostics;
using System.Text.Json.Nodes;
using Foxwarm.Models;

namespace Foxwarm.Sessions;

internal sealed partial class SessionManager
{
    private static readonly TimeSpan AutoTitleTimeout = TimeSpan.FromMinutes(2);

    // Called once queued input rows are committed to history, by a turn before its model
    // request or by a stop. It decides synchronously from the committed snapshot and
    // detaches the request; failures stay silent.
    private void StartAutoTitle(SessionOwner owner, IReadOnlyList<JsonObject> appended)
    {
        var state = owner.AutoTitle;
        // Off when unconfigured. Not settling keeps a Session without input eligible if
        // the setting is enabled live before its first message.
        if (state.Settled || models.ConfigurationOwner?.SessionAutoTitleEnabled != true)
            return;
        try
        {
            var snapshot = owner.Entry.Snapshot();
            var name = SessionCatalog.Text(Catalog.Get(owner.Id)?["displayName"]);
            var provisional = SessionAutoTitle.ProvisionalName(snapshot.History, name)
                ? name
                : null;
            if (name is { Length: > 0 } && (provisional is null || state.UserNamed))
            {
                state.Settle();
                return;
            }
            var firstAppended = appended
                .Select(row => SessionCatalog.Number(row["__meta"]?["seq"]))
                .Min();
            if (firstAppended is not { } since)
                return;
            var selection = SessionAutoTitle.Select(snapshot.History, (long)since);
            if (selection.Outcome == SessionAutoTitle.Outcome.Pending)
                return;
            if (!state.Settle() || selection.Outcome != SessionAutoTitle.Outcome.Ready)
                return;
            if (!Accepting || IsDeletionClaimed(owner.Id) || owner.Entry.Retired)
                return;
            var lifetime = TrackCreation();
            MainLog.Detached(() =>
                state.Pending = Task.Run(() =>
                    RunAutoTitleAsync(snapshot, selection.Exchange!, provisional, lifetime)
                )
            );
        }
        catch (Exception error)
        {
            Trace.TraceWarning("Automatic Session title was skipped: {0}", error.Message);
        }
    }

    private async Task RunAutoTitleAsync(
        SessionSnapshot snapshot,
        SessionAutoTitle.Exchange exchange,
        string? provisional,
        IDisposable lifetime
    )
    {
        using var _ = lifetime;
        ChatResult? result = null;
        try
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(
                admissionStop.Token
            );
            timeout.CancelAfter(AutoTitleTimeout);
            var catalog = models.Capture();
            var selected = catalog.Select(snapshot.AuthorityEnvelope);
            var requests = new ModelRequestOwner(
                http,
                clientOptions,
                modelRouting,
                Capabilities.Egress,
                websockets: websockets,
                journal: Journal,
                diagnostics: diagnostics,
                retryIntervals: models.GetRetryIntervals,
                secrets: secrets,
                traces: Traces
            )
            {
                Overview = Overview,
            };
            var captured = requests.Capture(
                catalog,
                selected.RawModel ?? catalog.DefaultKey,
                SessionAutoTitle.Effort
            );
            result = await requests.RequestAsync(
                new(
                    snapshot.Id,
                    captured,
                    SessionAutoTitle.CacheLineage,
                    Guid.NewGuid().ToString(),
                    RequestHistory.FromMutable([SessionAutoTitle.RequestMessage(exchange)]),
                    (_, _) => Task.FromResult(SessionAutoTitle.Instructions),
                    ModelRequestScope.LowLevel,
                    SessionAutoTitle.JournalPurpose
                )
                {
                    Definitions = _ => new JsonArray(),
                    MaxAttempts = 1,
                },
                new()
                {
                    Warning = error => Trace.TraceWarning("Automatic Session title warning: {0}", error.Message),
                },
                timeout.Token
            );
            var title = SessionAutoTitle.Normalize(
                SessionAutoTitle.AssistantText(result.AssistantMessage)
            );
            if (title is null)
                return;
            // Resolve after the request: a move keeps an alias, deletion leaves nothing to label.
            if (SessionCatalog.Text(Catalog.Resolve(snapshot.Id)["sessionId"]) is not { } current)
                return;
            // A rename during the request makes even the prepared name the user's own.
            if (provisional is not null && Find(current)?.AutoTitle.UserNamed == true)
                return;
            RenameIfUnnamed(current, title, provisional);
        }
        catch (Exception error)
        {
            Trace.TraceWarning("Automatic Session title failed: {0}", error.Message);
        }
        finally
        {
            // A detached result is not a canonical history continuation.
            result?.FinalizeHistory(null);
        }
    }
}
