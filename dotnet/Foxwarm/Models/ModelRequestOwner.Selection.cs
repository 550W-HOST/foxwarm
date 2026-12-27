using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Models;

internal sealed partial class ModelRequestOwner
{
    // Owned by one invocation. Only a new explicit selection resets the local target policy.
    private sealed class RequestRun(
        RequestSpec spec,
        RequestHooks hooks,
        ModelInteractionDiagnostics? diagnostics,
        ILlmJournalStore? journal
    )
    {
        internal RequestSpec Spec { get; } = spec;
        internal RequestHooks Hooks { get; } = hooks;
        internal CapturedRequest Captured { get; private set; } = spec.Selection;
        internal RequestHistory History { get; set; } = spec.History;
        internal int Limit { get; set; } = spec.MaxAttempts;
        internal long? StartedAt { get; set; }
        internal JournalCursor Cursor { get; } = new(journal, spec.Iteration);
        internal ModelInteractionDiagnostics.Interaction? Interaction { get; private set; } =
            diagnostics?.Begin(spec.Iteration);
        internal bool? RedactionRequired { get; set; }
        internal HashSet<string> Refused { get; } = new(StringComparer.Ordinal);
        internal ModelRetryEvent? LastRefusal { get; set; }
        internal Foxwarm.ChatGpt.ChatGptAccess? RejectedAccess { get; set; }

        internal void ReplaceSelection(CapturedRequest next)
        {
            Captured = next;
            RestartInput();
            RedactionRequired = null;
            Refused.Clear();
            LastRefusal = null;
        }

        internal void RefreshAfterRetry(RequestHistory updated)
        {
            History = updated;
            RestartInput();
        }

        private void RestartInput()
        {
            Interaction = diagnostics?.Begin(Cursor.Iteration);
            StartedAt = null;
            Cursor.End();
        }

        internal void RefreshAfterAdoption(RequestHistory updated)
        {
            // An adoption notice changes the input but not the elapsed response time.
            History = updated;
            Interaction = diagnostics?.Begin(Cursor.Iteration);
            Cursor.End();
        }

        internal void ShortenPlan(CompactPlannerHistory planner, bool omitImages = false)
        {
            History = planner.OmitTail(omitImages);
            Cursor.End();
        }
    }

    // A manifest can span sends. A server-observed successor replaces it during a send.
    private sealed class JournalCursor(ILlmJournalStore? journal, int iteration)
    {
        internal int Iteration { get; set; } = iteration;
        internal string? Id { get; private set; }
        internal int Attempt { get; private set; }
        internal Task Pending { get; private set; } = Task.CompletedTask;

        internal void Admit(JournalRequestAdmission admission)
        {
            Id = admission.RequestId;
            Pending = admission.Completion;
        }

        internal void NextAttempt()
        {
            if (Id is not null)
                Attempt++;
        }

        internal void AdoptSuccessor(string childId)
        {
            End();
            Id = childId;
            Attempt = 1;
            // The transition awaits the child's own completion before recording its start.
        }

        internal void End()
        {
            if (Id is not null)
                journal!.EndRequest(Id);
            Id = null;
            Attempt = 0;
        }
    }

    private sealed record AttemptTarget(
        ConcreteHostModel Leaf,
        ModelRouting.Selection? Selection,
        Func<string, bool>? Eligible,
        AnthropicMessageThreads.Attempt? Thread,
        string Effort,
        string? FastEffort
    );

    private async Task<AttemptTarget> SelectAndAdoptAsync(
        RequestRun run,
        int attempt,
        CancellationToken cancellationToken
    )
    {
        var spec = run.Spec;
        var turn = run.Hooks.Turn;
        var explicitSelectionChanged = false;
        if (attempt > 1 && spec.Scope == ModelRequestScope.Canonical
            && turn?.RecaptureSelection?.Invoke() is { } next)
        {
            run.ReplaceSelection(next);
            explicitSelectionChanged = true;
        }
        var catalog = run.Captured.Catalog;
        var request = run.Captured.Routing;
        var route = run.Captured.Route;
        // Route health is shared by every Session. When a failover route's primary
        // target redacts, every request on it admits only redacting targets from its
        // first attempt, so a cooling primary never starts a request on a plain one.
        if (
            run.RedactionRequired is null
            && request is { Strategy: "failover" }
            && Redacts(catalog, request.Targets[0])
        )
            run.RedactionRequired = true;
        Func<string, bool>? redacting =
            run.RedactionRequired == true ? target => Redacts(catalog, target) : null;
        Func<string, bool>? eligible =
            run.Refused.Count == 0
                ? redacting
                : target => !run.Refused.Contains(target) && redacting?.Invoke(target) != false;
        var selection = request is null
            ? null
            : routing.Select(request, spec.CacheKey, eligible);
        var leaf =
            selection is null ? route
            : catalog.Contains(selection.TargetKey) ? catalog.Resolve(selection.TargetKey)
            : throw new ModelPreparationException(
                "Virtual target is missing from the captured catalog."
            );
        if (leaf.IsVirtual)
            throw new ModelPreparationException("Virtual targets must be concrete models.");
        // A request that started on a redacting model never fails over to one that
        // would receive its originals.
        run.RedactionRequired ??=
            leaf.Configuration["textRedaction"] is JsonObject started
            && TextRedactionOptions.FromResolved(started) is not null;
        // Selection falls back to an ineligible target when nothing else is left (route
        // health can also change between the refusal and this selection): a refused
        // target is never tried again, the request ends with its refusal.
        if (run.Refused.Contains(leaf.Key) && run.LastRefusal is { } ended)
            throw new ModelRequestException(
                ended.Platform is not null
                    ? ended.Reason
                    : $"API request failed after {ended.Attempt} attempts: {ended.Reason}",
                ended with { NextAttempt = null, DelayMs = null, Final = true },
                spec.Scope
            );
        if (run.RedactionRequired == true && !Redacts(catalog, leaf.Key))
            throw new ModelPreparationException(
                string.Format(RedactionFailoverRefused, leaf.Key)
            );
        var thread =
            spec.Scope == ModelRequestScope.Canonical && spec.Purpose == "normal-turn"
                ? threads.Begin(leaf, spec.SessionId, spec.CacheKey)
                : null;
        leaf.RequireSecrets();
        var fast = spec.FastThreadEffort?.Invoke(leaf);
        var fastEffort = fast?.Effort;
        var baseline = fast?.Baseline ?? run.Captured.RawEffort;
        var effort =
            baseline is not null && leaf.AllowedEfforts.Contains(baseline)
                ? baseline
                : fastEffort ?? leaf.DefaultEffort!;
        if (spec.Scope == ModelRequestScope.Canonical && turn?.AdoptSelection is not null)
        {
            var updated = await turn.AdoptSelection(
                leaf,
                effort,
                attempt > 1 && !explicitSelectionChanged && request is not null,
                cancellationToken
            );
            cancellationToken.ThrowIfCancellationRequested();
            if (updated is not null)
                run.RefreshAfterAdoption(updated);
        }
        return new(leaf, selection, eligible, thread, effort, fastEffort);
    }
}
