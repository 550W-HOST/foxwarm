using System.Diagnostics;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Telemetry;

namespace Foxwarm.Models;

internal sealed partial class ModelRequestOwner
{
    private async Task<(ChatResult? Result, FailedSend Failure)> ExecuteAsync(
        SendAttempt send,
        AttemptOverview overview,
        CancellationToken cancellationToken
    )
    {
        var spec = send.Spec;
        var hooks = send.Hooks;
        var catalog = send.Captured.Catalog;
        var request = send.Captured.Routing;
        var leaf = send.Target.Leaf;
        var responses = new ResponseChain(send, overview, journal, traces, secrets, cancellationToken);
        var options = responses.Bind();
        var sizeAware = spec.Scope != ModelRequestScope.LowLevel && leaf.ProviderType != "anthropic";
        if (sizeAware)
            options = options with { WireSize = new() };
        var historyOverridden = options.ExtraFields?.ContainsKey(
            leaf.ProviderType is "openai-completions" or "anthropic" ? "messages" : "input"
        ) == true;
        var (prepared, imageBudget) = await PrepareMessagesAsync(
            send, sizeAware, historyOverridden, cancellationToken
        );
        var service = ConfiguredModelRequests.CreatePreparedService(
            http, leaf, options, send.ProviderCache, egress,
            send.ObserveProgress(overview, Overview), websockets, spec.Scope
        );
        cancellationToken.ThrowIfCancellationRequested();

        ModelAttemptFailure failure;
        string fault;
        string? sizeDiagnostic = null;
        string? requestCause = null;
        var bodyLimit = false;
        var contextRejected = false;
        ChatResult? result = null;
        var succeeded = false;
        try
        {
            if (send.AccessFailure is { } accessFailure)
                throw accessFailure;
            if (leaf.IsPlatform)
                await (catalog.PlatformBudget ?? throw new ModelPreparationException("Platform model budget is unavailable."))
                    .AdmitAsync(cancellationToken).ConfigureAwait(false);
            send.StartedAt ??= Stopwatch.GetTimestamp();
            try
            {
                result = await service.ChatAsync(spec.SessionId, prepared, cancellationToken);
            }
            catch (OpenAiResponsesTerminalException error) when (
                options.CompactPrewarm && error.TerminalKind == "response.incomplete"
                && error.Details is { } terminal
                && SessionWait.Text(terminal["incomplete_details"]?["reason"]) == "max_output_tokens"
            )
            {
                // The short output cap is intentional. Settle usage even for SSE/WS
                // terminals that would be retryable failures on an ordinary request.
                result = new ChatResult(null, ResponsesCanonicalConverter.ResponseUsage(terminal));
            }
            if (!result.ConfirmedSteeringParent)
                cancellationToken.ThrowIfCancellationRequested();
            result = await responses.SettleAsync(result);
            if (request is not null && !options.CompactPrewarm)
                routing.Success(request, leaf.Key);
            overview.End("ok");
            succeeded = true;
            return (result, default);
        }
        catch (OperationCanceledException error)
            when (error is SessionTurnShutdownException || cancellationToken.IsCancellationRequested)
        {
            FoxwarmTraces.End(responses.Span, "cancelled", nameof(OperationCanceledException));
            await responses.RecordFailedAttemptAsync(
                "abort",
                new JsonObject { ["message"] = "Request cancelled.", ["kind"] = "abort" }
            ).ConfigureAwait(false);
            throw;
        }
        catch (TextRedactionException error) when (!responses.Prepared)
        {
            // Nothing was sent: the row records the failure kind without an attempt
            // start or result, so it never reads as a provider attempt.
            await responses.RecordRedactionAsync(error.Kind).ConfigureAwait(false);
            failure = new ModelAttemptFailure(
                error.Message,
                "text-redaction",
                error.Retryable,
                false
            );
            fault = ModelFault.Of(failure, error);
        }
        catch (ModelAttemptFailure error) when (error.Platform is not null || error.BeforeSend)
        {
            failure = error;
            fault = ModelFault.Of(failure, error);
        }
        catch (Exception) when (!responses.Prepared)
        {
            // Serialization and local attempt callbacks are not provider failures.
            throw;
        }
        catch (ModelPreparationException error)
        {
            FoxwarmTraces.End(responses.Span, "failed", nameof(ModelPreparationException));
            throw new ModelPreparationException(
                ConfiguredModelRequests.SafeReason(error.Message, leaf),
                error
            );
        }
        catch (UnsupportedResponsesFeatureException)
        {
            FoxwarmTraces.End(
                responses.Span,
                "failed",
                nameof(UnsupportedResponsesFeatureException)
            );
            throw;
        }
        catch (LlmJournalPreparationException)
        {
            FoxwarmTraces.End(
                responses.Span,
                "failed",
                nameof(LlmJournalPreparationException)
            );
            throw;
        }
        catch (Exception error)
        {
            failure = ClassifyFailure(error, leaf);
            fault = ModelFault.Of(failure, error);
            FoxwarmTraces.End(responses.Span, "failed", failure.Kind);
            var limitCode = sizeAware ? RequestSizeDiagnostics.LimitCode(error) : null;
            bodyLimit = sizeAware && failure.Cause is null
                && (failure.Status == "413" || limitCode is not null and not "too_many_images");
            requestCause = failure.RequestCause(error, bodyLimit);
            contextRejected = (spec.PlannerHistory is not null || hooks.Turn?.RecoverContext is not null)
                && !historyOverridden && failure.Cause is null && !failure.PolicyRefusal
                && failure.Status is null or "400" or "413" or "422" or "500"
                && (failure.ContextRejected || RequestSizeDiagnostics.ContextRejected(failure.Message)
                    || error is OpenAiResponsesTerminalException terminalError
                        && RequestSizeDiagnostics.ContextRejected(terminalError.Code));
            if (contextRejected)
                requestCause = "context-length-exceeded";
            if ((bodyLimit || contextRejected) && (failure.Retryable || failure.Countable))
                failure = new ModelAttemptFailure(
                    failure.Message, failure.Kind, false, false, failure.Status
                ) { Truncated = failure.Truncated };
            if (
                spec.Purpose == "compact-plan"
                || contextRejected
                || limitCode is not null
                || RequestSizeDiagnostics.IsSizeFailure(failure)
            )
            {
                sizeDiagnostic = RequestSizeDiagnostics.Breakdown(
                    send.Instructions,
                    send.Defaults.Instructions,
                    send.Defaults.Tools,
                    send.History,
                    ProviderAudioParts.TokensPerSecondForProvider(leaf.ProviderType)
                );
                if (options.WireSize is { } wire)
                    sizeDiagnostic += RequestSizeDiagnostics.Details(
                        wire, imageBudget, spec.PlannerHistory, failure.Status, limitCode
                    );
            }
            await responses.RecordFailedAttemptAsync(
                "failure",
                new JsonObject
                {
                    ["kind"] = failure.Kind,
                    ["message"] =
                        ConfiguredModelRequests.SafeReason(failure.Message, leaf, failure.Truncated)
                        + (sizeDiagnostic is null ? "" : "\n" + sizeDiagnostic),
                    ["retryable"] = failure.Retryable,
                    ["countable"] = failure.Countable,
                }
            ).ConfigureAwait(false);
        }
        finally
        {
            responses.Span?.Dispose();
            if (!succeeded)
                result?.FinalizeHistory(null, hooks.Warning);
        }
        return (null, new FailedSend(
            failure, sizeDiagnostic, requestCause, bodyLimit, historyOverridden,
            imageBudget is { LabelsOnly: false, HasImages: true }, contextRejected, fault
        ));
    }
}
