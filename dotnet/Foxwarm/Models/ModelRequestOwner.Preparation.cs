using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Models;

internal sealed partial class ModelRequestOwner
{
    private sealed class SendAttempt(RequestRun run, AttemptTarget target, int number)
    {
        internal RequestSpec Spec { get; } = run.Spec;
        internal RequestHooks Hooks { get; } = run.Hooks;
        internal CapturedRequest Captured { get; } = run.Captured;
        internal JournalCursor Cursor { get; } = run.Cursor;
        internal RequestHistory History { get; set; } = run.History;
        internal long? StartedAt { get; set; } = run.StartedAt;
        internal AttemptTarget Target { get; } = target;
        internal int Number { get; } = number;
        internal required string Instructions { get; init; }
        internal required string ProviderCache { get; init; }
        internal required ResponsesClientOptions Defaults { get; init; }
        internal required ResponsesClientOptions Options { get; init; }
        internal string? ResponseEffort { get; init; }
        internal Foxwarm.ChatGpt.ChatGptAccess? PlanAccess { get; init; }
        internal ModelAttemptFailure? AccessFailure { get; init; }
        internal bool HasOutput { get; private set; }

        // A plan must also notice partial output when no progress consumer is attached.
        internal Action<string, ResponsesStreamProgress>? ObserveProgress(
            AttemptOverview overview,
            Foxwarm.Overview.OverviewFeed? feed
        )
        {
            var progress = Hooks.Progress;
            var watched = progress is not null && feed is { Active: true };
            if (!watched && PlanAccess is null && Hooks.Turn?.RecoverContext is null)
                return progress;
            var firstOutput = false;
            return (id, value) =>
            {
                if (value.Text.Length > 0 || value.Reasoning.Length > 0 || value.ToolCalls.Count > 0
                    || value.Parts is { Count: > 0 })
                {
                    HasOutput = true;
                    if (watched && !firstOutput && overview.Flight != 0)
                    {
                        firstOutput = true;
                        feed!.ModelFirstToken(overview.Flight);
                    }
                }
                progress?.Invoke(id, value);
            };
        }
    }

    private async Task<SendAttempt> PrepareSendAsync(
        RequestRun run,
        AttemptTarget target,
        int attempt,
        CancellationToken cancellationToken
    )
    {
        var spec = run.Spec;
        var cursor = run.Cursor;
        var (leaf, _, _, thread, effort, fastEffort) = target;
        var captured = run.Captured;
        var catalog = captured.Catalog;
        var route = captured.Route;
        var request = captured.Routing;
        // Local canonical/snapshot/cache/plan preparation is deliberately outside provider retry handling.
        var instructions = await spec.Prompt(leaf, cancellationToken);
        cancellationToken.ThrowIfCancellationRequested();
        var providerCache = ProviderPromptCache.Resolve(
            leaf.ProviderType,
            spec.SessionId,
            spec.CacheKey,
            spec.Scope
        );
        var requestDefaults = spec.Definitions is null
            ? defaults
            : defaults with
            {
                Tools = spec.Definitions(leaf),
            };
        if (
            spec.PlannerHistory?.NeedsShorterInput(leaf, instructions, requestDefaults.Tools)
            == true
        )
        {
            // This attempt may have selected a smaller failover leaf.
            run.ShortenPlan(spec.PlannerHistory);
        }
        if (secrets is not null)
        {
            // Stage S runs before the journal manifest, text redaction and serialization.
            var masked = Foxwarm.Secrets.SecretRequestStage.Apply(
                secrets,
                instructions,
                requestDefaults.Tools,
                run.History,
                spec.SessionId.Length == 0 ? null : spec.SessionId
            );
            instructions = masked.Instructions;
            run.History = masked.History;
            if (!ReferenceEquals(masked.Tools, requestDefaults.Tools))
                requestDefaults = requestDefaults with { Tools = masked.Tools };
        }
        ModelAttemptFailure? accessFailure = null;
        Foxwarm.ChatGpt.ChatGptAccess? planAccess = null;
        if (leaf.UsesChatGptPlan)
            try
            {
                var account = catalog.ChatGpt ?? throw Foxwarm.ChatGpt.ChatGptAccount.SignInAgain();
                planAccess = run.RejectedAccess is null
                    ? await account.AccessAsync(cancellationToken).ConfigureAwait(false)
                    : await account.ReplaceAsync(run.RejectedAccess, cancellationToken).ConfigureAwait(false);
                leaf = leaf with { Token = planAccess.Token };
                target = target with { Leaf = leaf };
            }
            catch (Exception error)
                when (error is Foxwarm.ChatGpt.ChatGptException or HttpRequestException)
            {
                accessFailure = Foxwarm.ChatGpt.ChatGptFailures.Access(error);
            }
        var options = ConfiguredModelRequests.Plan(
            leaf,
            requestDefaults,
            effort,
            instructions,
            providerCache,
            spec.TurnId,
            spec.Purpose,
            spec.DisableToolCalls
        );
        if (MessageEffort.Applies(options))
        {
            var records = spec.FullActiveHistory is null
                ? run.History.Messages.Select(EffortChangeRecord.Read)
                : spec.FullActiveHistory.Select(EffortChangeRecord.Read);
            options = options with
            {
                HistoryBaseEffort = MessageEffort.BaseEffort(records, leaf.Key) ?? effort,
            };
        }
        // Attribution of the finished response, like its model; never request input.
        var responseEffort = fastEffort ?? MessageEffort.Response(
            options,
            run.History.Messages,
            leaf.ProviderType == "anthropic"
        );
        var redactionStats = options.TextRedaction is null
            ? null
            : new TextRedactionStats();
        if (leaf.IsPlatform && catalog.PlatformBudget is { } budget)
        {
            // Observe terminal wire usage before conversion, local validation and cancellation:
            // even a failed or empty response can have billed tokens. One debit per attempt.
            var settled = false;
            options = options with { ReportPlatformUsage = raw =>
            {
                if (settled) return;
                settled = true;
                var usage = ResponsesCanonicalConverter.ResponseUsage(raw);
                var priced = ModelUsageCost.Complete(leaf, new ChatResult(null, usage));
                if (SessionWait.Number(priced?["cost"]) is { } cost) budget.Settle((decimal)cost);
            } };
        }
        options = options with
        {
            FastThreadEffort = fastEffort,
            MessageThread = thread,
            Images = images,
            TextRedactorSource = secrets is null ? null : secrets.TextRedactor,
            TextRedactionStats = redactionStats,
            Diagnostics = run.Interaction?.StartAttempt(
                leaf,
                options,
                attempt,
                request is null ? null : route.Key
            ),
        };
        if (journal is not null && cursor.Id is null)
        {
            cancellationToken.ThrowIfCancellationRequested();
            // Accepted manifests must remain available to a later prepared start/abort,
            // even when Stop arrives before this early write reaches the writer.
            var admission = await journal.EnqueueRequestAsync(
                spec.SessionId.Length == 0 ? null : spec.SessionId,
                spec.Purpose,
                cursor.Iteration,
                instructions,
                requestDefaults.Tools ?? new JsonArray(),
                RequestHistoryRepair.SelectAndRepair(run.History),
                captured.RouteKey,
                spec.CacheKey
            );
            cursor.Admit(admission);
        }
        cursor.NextAttempt();
        return new(run, target, attempt)
        {
            Instructions = instructions,
            ProviderCache = providerCache,
            Defaults = requestDefaults,
            Options = options,
            ResponseEffort = responseEffort,
            PlanAccess = planAccess,
            AccessFailure = accessFailure,
        };
    }

    private async Task<(IReadOnlyList<JsonObject> Messages, Foxwarm.Images.ImageRequestBudget? Budget)>
        PrepareMessagesAsync(
            SendAttempt send,
            bool sizeAware,
            bool historyOverridden,
            CancellationToken cancellationToken
        )
    {
        var spec = send.Spec;
        var leaf = send.Target.Leaf;
        var options = send.Options;
        var prepared = ConcreteRequestHistory.PrepareRequest(
            send.History.Messages,
            leaf.Key,
            options.HistoryCompatibility,
            websocket: leaf.ProviderType == "openai-ws"
        );
        var imageBudget = sizeAware && images is not null && !historyOverridden
            ? new Foxwarm.Images.ImageRequestBudget(
                leaf.MaxRequestImageBytes,
                leaf.MaxRequestImages,
                spec.PlannerHistory?.OmitImages == true
            )
            : null;
        if (images is not null)
        {
            try
            {
                prepared = await images.HydrateAsync(
                    prepared,
                    leaf.ProviderType == "openai-completions" ? "completions"
                        : leaf.ProviderType is "openai" or "openai-responses" or "openai-ws"
                            ? "responses"
                        : "anthropic",
                    outputFormat: leaf.ProviderImageOutputFormat,
                    token: cancellationToken,
                    concreteModelId: leaf.Key,
                    compatibility: options.HistoryCompatibility,
                    imageInput: leaf.ImageInput,
                    audioInput: leaf.AudioInput,
                    imageBudget: imageBudget,
                    compactPlan: spec.PlannerHistory is not null
                );
            }
            catch (Foxwarm.Images.ImageInputException error)
            {
                throw new ModelPreparationException(error.Message, error);
            }
        }
        return (prepared, imageBudget);
    }
}
