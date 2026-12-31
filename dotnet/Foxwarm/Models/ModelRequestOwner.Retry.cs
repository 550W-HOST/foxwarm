using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Models;

internal sealed partial class ModelRequestOwner
{
    private sealed class AttemptOverview(Foxwarm.Overview.OverviewFeed? feed)
    {
        // The attempt in progress was reported to Overview (counted, and a flight when watched);
        // its end is reported once. Attempts that never reached the prepared stage aren't.
        private bool open;
        internal long Flight { get; private set; }
        internal void End(
            string outcome,
            string? status = null,
            string? errorKind = null,
            bool retry = false,
            bool cooldown = false
        )
        {
            if (!open)
                return;
            open = false;
            feed!.ModelAttemptEnded(Flight, outcome, status, errorKind, retry, cooldown);
            Flight = 0;
        }

        internal void Begin(RequestSpec spec, CapturedRequest captured, ConcreteHostModel leaf, int attempt)
        {
            if (!open && feed is { } overview)
            {
                open = true;
                Flight = overview.ModelAttemptStarted(
                    spec.SessionId,
                    spec.Purpose,
                    captured.RouteKey,
                    captured.Routing is null ? null : captured.Route.Key,
                    leaf.Key,
                    leaf.ProviderKey,
                    attempt
                );
            }
        }
    }

    private static ModelAttemptFailure ClassifyFailure(Exception error, ConcreteHostModel leaf)
    {
        var failure = error switch
        {
            ModelAttemptFailure known => known,
            OpenAiResponsesTerminalException { TerminalKind: "response.incomplete" } incomplete =>
                new ModelAttemptFailure(error.Message, "request-error", true, true)
                {
                    Stop = SessionWait.Text((incomplete.Details?["incomplete_details"] as JsonObject)?["reason"]) switch
                    {
                        "max_output_tokens" => ModelStop.MaxTokens,
                        "content_filter" => ModelStop.Refusal,
                        _ => null,
                    },
                },
            ResponsesHttpException response => ModelAttemptFailure.Http(
                (int)response.StatusCode!,
                response.ClassificationBody
            ),
            OperationCanceledException or TimeoutException => new ModelAttemptFailure(
                "Configured provider request timed out.",
                "request-error",
                true,
                true
            ),
            // A blocked address stays blocked: no retry, and the reason is kept.
            _ when Foxwarm.Net.EgressDeniedException.Find(error) is { } denied =>
                ModelAttemptFailure.Refused(denied),
            _ when Foxwarm.Net.EgressCertificateException.Find(error) is { } chain =>
                new ModelAttemptFailure(chain.Message, "request-error", true, true),
            _ => new ModelAttemptFailure(error.Message, "request-error", true, true),
        };
        if (leaf.UsesChatGptPlan)
            failure = Foxwarm.ChatGpt.ChatGptFailures.Classify(error, failure);
        return failure;
    }

    // Immediate recoveries bypass health, notification and delay. Authentication failures
    // after visible output or a second rejection instead go through ordinary retry policy.
    private static (FailedSend Failure, bool RetryImmediately) ResolveFailure(
        RequestRun run,
        SendAttempt send,
        FailedSend failed
    )
    {
        var spec = run.Spec;
        var failure = failed.Failure;
        var bodyLimit = failed.BodyLimit;
        var planAccess = send.PlanAccess;
        if (
            spec.PlannerHistory is not null
            && !failed.HistoryOverridden
            && failure.Cause is null
            && failure.Kind != "text-redaction"
            && (
                spec.PlannerHistory.IncludesTail
                    && (bodyLimit || failed.ContextRejected || RequestSizeDiagnostics.IsSizeFailure(failure))
                || bodyLimit && failed.CanOmitImages
                || failed.ContextRejected
                    && spec.PlannerHistory.TryShortenPrefix()
            )
        )
        {
            // Preserve the route and redaction requirement. The rejected input is already
            // journaled. Dropping the tail alone could bring older images back into view.
            run.ShortenPlan(spec.PlannerHistory, omitImages: bodyLimit);
            return (failed, true);
        }
        if (planAccess is not null && failure.Cause == "authentication")
        {
            var first = run.RejectedAccess is null;
            run.RejectedAccess ??= planAccess;
            if (first && !send.HasOutput)
            {
                return (failed, true);
            }
            if (first)
                // Part of the reply is already out: an interrupted stream, whose ordinary
                // retry settles it first and then uses the renewed token.
                failure = new ModelAttemptFailure(
                    failure.Message, failure.Kind, true, true, failure.Status
                );
            else
            {
                // A second admission failure doesn't invalidate a successful OAuth renewal.
                failure = new ModelAttemptFailure(
                    failure.Message, failure.Kind, false, false, failure.Status,
                    cause: Foxwarm.ChatGpt.ChatGptFailures.Verification
                );
            }
        }
        return (failed with { Failure = failure }, false);
    }

    private readonly record struct FailedSend(
        ModelAttemptFailure Failure,
        string? SizeDiagnostic,
        string? RequestCause,
        bool BodyLimit,
        bool HistoryOverridden,
        bool CanOmitImages,
        bool ContextRejected,
        string Fault
    );

    private readonly record struct RetryDecision(bool Final, bool Cooldown, string? Cause);

    private RetryDecision DecideRetry(
        RequestRun run,
        SendAttempt send,
        ModelAttemptFailure failure
    )
    {
        var target = send.Target;
        var attempt = send.Number;
        var spec = run.Spec;
        var catalog = run.Captured.Catalog;
        var request = run.Captured.Routing;
        var leaf = target.Leaf;
        var selection = target.Selection;
        var eligible = target.Eligible;
        // Key, access and model-ID rejections do not improve by repeating the same
        // target. A failover route moves to its next target; otherwise the turn ends.
        var cause =
            failure.Cause == "authentication" && leaf.Token.Length == 0
                ? "missing-api-key"
                : failure.Cause;
        var routed =
            !send.Options.CompactPrewarm && failure.Countable && request is not null && selection is not null
                ? routing.Failed(request, selection, cause is not null)
                : null;
        var terminalTarget = routed?.Terminal == true;
        // With only ineligible alternatives left, the next selection is this same
        // target again; a configuration cause then ends the request as it does for a
        // single model.
        var failsOver =
            routed is { Terminal: false, EnteredCooldown: true }
            && (
                eligible is null
                || routing.Select(request!, spec.CacheKey, eligible).TargetKey
                    != selection!.TargetKey
            );
        // A refused target is final for this request; a failover route moves on to
        // another eligible target without waiting.
        if (failure.PolicyRefusal)
        {
            run.Refused.Add(leaf.Key);
            if (failure.Platform is not null && request is not null)
                run.Refused.UnionWith(request.Targets.Where(target => catalog.Resolve(target).IsPlatform));
            // The redaction requirement as this leaf settled it, not as it stood
            // before selection: an alternative must satisfy both conditions.
            var requireRedaction = run.RedactionRequired == true;
            bool Admissible(string target) =>
                !run.Refused.Contains(target) && (!requireRedaction || Redacts(catalog, target));
            failsOver =
                request is not null
                && routing.Select(request, spec.CacheKey, Admissible) is { } alternative
                && Admissible(alternative.TargetKey);
        }
        var final =
            failure.PolicyRefusal ? !failsOver || attempt == run.Limit
            : !failure.Retryable
            || terminalTarget
            || attempt == run.Limit
            || cause is not null && !failsOver;
        return new(final, routed?.EnteredCooldown == true, cause);
    }

    private async Task NotifyWaitAndRefreshAsync(
        RequestRun run,
        SendAttempt send,
        FailedSend failed,
        RetryDecision decision,
        CancellationToken cancellationToken
    )
    {
        var spec = run.Spec;
        var leaf = send.Target.Leaf;
        var attempt = send.Number;
        var hooks = run.Hooks;
        var captured = run.Captured;
        var catalog = captured.Catalog;
        var request = captured.Routing;
        var route = captured.Route;
        var failure = failed.Failure;
        var sizeDiagnostic = failed.SizeDiagnostic;
        var requestCause = failed.RequestCause;
        var final = decision.Final;
        var cause = decision.Cause;
        // Known secrets are masked before the summary cuts the text: history masks it again, but
        // can't recognize a value that was cut.
        var message = ConfiguredModelRequests.SafeReason(failure.Message, leaf);
        var reason = failure.Platform is not null
            ? failure.Message
            : ModelAttemptFailure.Summary(
                secrets?.Redact(message, "provider-error", spec.SessionId) ?? message
            ) + (sizeDiagnostic is null ? "" : "\n" + sizeDiagnostic);
        var explanation = cause is null
            ? null
            : ModelAttemptFailure.ConfigurationExplanation(cause, leaf);
        var retryDelay = final || failure.PolicyRefusal
            ? 0
            : RetryDelay(
                attempt,
                retryIntervals?.Invoke(captured.RouteKey) ?? route.RetryIntervalsMs
            );
        // Armed before the notice, so Retry now also ends a wait that hasn't started yet.
        using var backoff = final ? null : hooks.RetryWake?.Arm(cancellationToken);
        var value = new ModelRetryEvent(
            attempt,
            run.Limit,
            failure.Kind,
            reason,
            leaf.Key,
            request is null ? null : route.Key,
            failure.Status,
            final ? null : attempt + 1,
            final ? null : retryDelay,
            final,
            cause ?? requestCause,
            explanation,
            backoff?.Id,
            failure.Platform is { } platform
                ? platform with { HasOwnModels = catalog.All.Any(m => !m.IsVirtual && !m.IsPlatform) }
                : null,
            Host: requestCause == "connection-failed" && !leaf.IsPlatform ? leaf.BaseUri.Authority : null
        )
        {
            Fault = ModelFault.OfCause(cause ?? requestCause) ?? failed.Fault,
        };
        if (failure.PolicyRefusal)
            run.LastRefusal = value;
        var delivered = false;
        if (hooks.Retry is not null)
        {
            try
            {
                delivered = await hooks.Retry(value);
            }
            catch (Exception error)
            {
                try
                {
                    hooks.Warning?.Invoke(error);
                }
                catch { }
            }
        }
        // Notice/channel delivery can yield to Stop or Run queued after the failed attempt.
        cancellationToken.ThrowIfCancellationRequested();
        if (final)
            throw new ModelRequestException(
                value.UserMessage()
                    ?? $"API request failed after {attempt} attempts: {reason}",
                value,
                spec.Scope
            )
            {
                TerminalNoticeDelivered = delivered,
                ContextRejected = failed.ContextRejected,
                Stop = failure.Stop,
            };
        try
        {
            // Yield, so Retry now's caller never runs the next attempt inline.
            await (delay ?? Task.Delay)(retryDelay, backoff?.Token ?? cancellationToken)
                .ConfigureAwait(ConfigureAwaitOptions.ForceYielding);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            // Retry now ended the backoff.
        }
        backoff?.Dispose();
        cancellationToken.ThrowIfCancellationRequested();
        // Semantic owner preparation is awaited outside provider failure/health handling.
        if (spec.Scope == ModelRequestScope.Canonical && hooks.Turn?.PrepareRetry is not null)
        {
            var updated = await hooks.Turn.PrepareRetry(cancellationToken);
            cancellationToken.ThrowIfCancellationRequested();
            if (updated is not null)
                run.RefreshAfterRetry(updated);
        }
    }
}
