using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Models;

// Dispatch is currently whole-response only. A streaming executor could instead deliver
// completed calls through onCallCompleted, with the owner still responsible for settlement.
internal interface IFastThreadExecutor
{
    SessionOwner.ToolModelSelection? ToolModel { get; }

    Task<ChatResult> RequestAsync(
        SessionSnapshot snapshot,
        int iteration,
        CancellationToken token,
        Func<JsonObject, Task>? onCallCompleted = null
    );
}

internal sealed partial class SessionChatService
{
    internal IFastThreadExecutor FastThread(string? model, string? effort)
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
        if (effort is not null && !route.AllowedEfforts.Contains(effort))
            throw new ArgumentException(UnsupportedEffort(key, effort, route));
        return new FastRequests(this, key, effort);
    }

    private static string UnsupportedEffort(string key, string effort, ConcreteHostModel model) =>
        $"Model {key} does not support effort {effort}. Supported: {string.Join(", ", model.AllowedEfforts)}.";

    private static string LowestEffort(ConcreteHostModel leaf) =>
        HostModels.Efforts.First(leaf.AllowedEfforts.Contains);

    private static void RequireResponses(ConcreteHostModel leaf)
    {
        if (leaf.ProviderType is not ("openai" or "openai-responses"))
            throw new ArgumentException("Fast threads require Responses over HTTP for both models.");
        if (leaf.Configuration["extraFields"] is JsonObject fields && fields.ContainsKey("input"))
            throw new ArgumentException("Fast threads require the Session history as Responses input.");
    }

    private sealed class FastRequests(SessionChatService chat, string model, string? effort)
        : IFastThreadExecutor
    {
        public SessionOwner.ToolModelSelection? ToolModel { get; private set; }

        public async Task<ChatResult> RequestAsync(
            SessionSnapshot snapshot,
            int iteration,
            CancellationToken token,
            Func<JsonObject, Task>? onCallCompleted = null
        )
        {
            if (onCallCompleted is not null)
                throw new NotSupportedException("Fast threads execute complete responses only.");
            var catalog = chat.ModelCatalog();
            if (!catalog.Contains(model))
                throw new ModelPreparationException($"Unknown fast thread model: {model}.");
            try
            {
                return await chat.RequestFastAsync(snapshot, catalog, model, effort, iteration,
                    leaf => ToolModel = new(catalog, leaf, model), token);
            }
            catch (Exception error) when (error is not (OperationCanceledException or ModelRequestException or ModelPreparationException))
            {
                throw new ModelPreparationException(
                    ConfiguredModelRequests.SafeError(error, ToolModel?.Model ?? catalog.Resolve(model)), error);
            }
        }
    }

    private HostModels ModelCatalog() => models.Capture();

    private Task<ChatResult> RequestFastAsync(
        SessionSnapshot snapshot,
        HostModels catalog,
        string key,
        string? effort,
        int iteration,
        Action<ConcreteHostModel> selected,
        CancellationToken token
    )
    {
        var ordinary = EffectiveRequestSelection.Read(snapshot.Meta["lastEffectiveRequest"]);
        var envelope = snapshot.AuthorityEnvelope;
        async Task<string> Prompt(ConcreteHostModel leaf, CancellationToken cancellation)
        {
            selected(leaf);
            RequireResponses(leaf);
            if (effort is not null && !leaf.AllowedEfforts.Contains(effort))
                throw new ModelPreparationException(UnsupportedEffort(leaf.Key, effort, leaf));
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
            new(
                snapshot.Id,
                requests.Capture(catalog, key, effort),
                SessionWait.Text(envelope["promptCacheKey"]) ?? snapshot.Id,
                hosted.LogicalTurnId,
                RequestHistory.FromSnapshot(snapshot.History),
                Prompt,
                ModelRequestScope.Canonical,
                "fast-thread"
            )
            {
                Definitions = definitions,
                Iteration = iteration,
                // Compare concrete leaves on each attempt, including failover.
                FastThreadEffort = leaf => (
                    effort ?? LowestEffort(leaf),
                    ordinary?.ModelId == leaf.Key ? ordinary.Effort : null
                ),
            },
            new()
            {
                Warning = hosted.Entry.RecordBestEffortFailure,
            },
            token
        );
    }
}
