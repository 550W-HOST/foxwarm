using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Models;

// Dispatch is currently whole-response only. A streaming executor could instead deliver
// completed calls through onCallCompleted, with the owner still responsible for settlement.
internal interface IFastThreadExecutor
{
    Task<ChatResult> RequestAsync(
        SessionSnapshot snapshot,
        int iteration,
        CancellationToken token,
        Func<JsonObject, Task>? onCallCompleted = null
    );
}

internal sealed partial class SessionChatService
{
    internal IFastThreadExecutor FastThread(string? model, string effort)
    {
        var ordinary = hosted.ToolModel
            ?? throw new InvalidOperationException("No ordinary model request is active.");
        RequireResponses(ordinary.Model);
        var key = model ?? ordinary.Model.Key;
        var catalog = models.Capture();
        if (!catalog.Contains(key))
            throw new ArgumentException($"Unknown fast thread model: {key}.");
        var route = catalog.Resolve(key);
        if (!route.IsVirtual)
            RequireResponses(route);
        if (!route.AllowedEfforts.Contains(effort))
            throw new ArgumentException($"Model {key} does not support effort {effort}.");
        return new FastRequests(this, key, effort);
    }

    private static void RequireResponses(ConcreteHostModel leaf)
    {
        if (leaf.ProviderType is not ("openai" or "openai-responses"))
            throw new ArgumentException("Fast threads require Responses over HTTP for both models.");
        if (leaf.Configuration["extraFields"] is JsonObject fields && fields.ContainsKey("input"))
            throw new ArgumentException("Fast threads require the Session history as Responses input.");
    }

    private sealed class FastRequests(SessionChatService chat, string model, string effort)
        : IFastThreadExecutor
    {
        public Task<ChatResult> RequestAsync(
            SessionSnapshot snapshot,
            int iteration,
            CancellationToken token,
            Func<JsonObject, Task>? onCallCompleted = null
        )
        {
            if (onCallCompleted is not null)
                throw new NotSupportedException("Fast threads execute complete responses only.");
            return chat.RequestFastAsync(snapshot, model, effort, iteration, token);
        }
    }

    private Task<ChatResult> RequestFastAsync(
        SessionSnapshot snapshot,
        string key,
        string effort,
        int iteration,
        CancellationToken token
    )
    {
        var catalog = models.Capture();
        if (!catalog.Contains(key))
            throw new ModelPreparationException($"Unknown fast thread model: {key}.");
        var ordinary = EffectiveRequestSelection.Read(snapshot.Meta["lastEffectiveRequest"]);
        var baseline = ordinary?.ModelId == catalog.Resolve(key).Key ? ordinary.Effort : effort;
        var envelope = snapshot.AuthorityEnvelope;
        async Task<string> Prompt(ConcreteHostModel leaf, CancellationToken cancellation)
        {
            RequireResponses(leaf);
            if (!leaf.AllowedEfforts.Contains(effort))
                throw new ModelPreparationException($"Model {leaf.Key} does not support effort {effort}.");
            // A different leaf may need different conditional memory. Never replace the
            // ordinary turn's snapshot, model selection, steering exchange or foreground draft.
            var text = memory.SnapshotCurrent(envelope, leaf)
                ? SessionWait.Text(envelope["persistentMemorySnapshot"]) ?? ""
                : await memory.BuildAsync(
                    hosted.Agent,
                    snapshot.Id,
                    leaf.Key,
                    cancellation,
                    AgentMemory.Selection(envelope),
                    topLevel: AgentMemory.TopLevel(envelope),
                    webSearch: AgentMemory.WebSearch(leaf)
                );
            return baseOptions.Instructions.Length == 0 ? text : baseOptions.Instructions + "\n\n" + text;
        }
        return requests.RequestAsync(
            snapshot.Id,
            requests.Capture(catalog, key, baseline),
            SessionWait.Text(envelope["promptCacheKey"]) ?? snapshot.Id,
            hosted.LogicalTurnId,
            RequestHistory.FromSnapshot(snapshot.History),
            Prompt,
            null,
            null,
            null,
            hosted.Entry.RecordBestEffortFailure,
            token,
            ModelRequestScope.Canonical,
            definitions,
            journalPurpose: "fast-thread",
            journalIteration: iteration,
            fastThreadEffort: effort
        );
    }
}
