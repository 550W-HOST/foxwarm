using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Models;

internal static class ResponsesRequestPlan
{
    private const string FastThreadRole =
        "You are the fast thread of this Session, a second loop working beside the ordinary thread on the same history. Do the latest task given by `ctl fast start` or `ctl fast update`, acting through tool calls without waiting for confirmation, and keep any text to a few words. The ordinary thread talks to the user, plans and controls the Session; don't address the user. When the task is done or you are blocked, run `ctl fast stop --reason \"<result or blocker>\"`.";

    internal static JsonObject Build(
        IReadOnlyList<JsonObject> history,
        ResponsesClientOptions options
    )
    {
        if (options.ImageGenerationOnly)
            return ImageGenerationRequests.Build(history, options);
        var messageEffort = MessageEffort.Replays(options, anthropic: false);
        var effort = messageEffort ? MessageEffort.TopLevel(options, history)
            : !options.PerMessageEffort && options.FastThreadEffort is { } ownEffort ? ownEffort
            : options.Effort;
        var body = ResponsesRequestSerializer.BuildRequestWithImages(
            history,
            options.RequestModel,
            options.ConcreteModelId,
            options.Instructions,
            options.MaxOutputTokens,
            options.Tools,
            effort,
            options.Images,
            options.HistoryCompatibility,
            messageEffort
        );
        var hostedTools = body["tools"] as JsonArray ?? new JsonArray();
        if (HostedResponsesTools.BuildWebSearchTool(options.WebSearch) is JsonObject search)
        {
            hostedTools.Add(search);
            body["tool_choice"] = SessionWait.Text(options.WebSearch?["toolChoice"]) ?? "auto";
        }
        if (ImageTool(options.ImageGeneration) is { } image)
            hostedTools.Add(image);
        body["tools"] = hostedTools;
        if (options.ProviderPromptCacheKey is not null)
            body["prompt_cache_key"] = options.ProviderPromptCacheKey;
        if (options.ExtraFields is not null)
            foreach (var (key, value) in options.ExtraFields)
                body[key] = value?.DeepClone();
        if (effort is not null)
        {
            var reasoning = body["reasoning"] as JsonObject ?? new JsonObject();
            reasoning["effort"] = effort;
            var include = body["include"] as JsonArray ?? new JsonArray();
            if (effort == "none")
            {
                reasoning.Remove("summary");
                var filtered = new JsonArray(
                    include
                        .Where(value => SessionWait.Text(value) != "reasoning.encrypted_content")
                        .Select(value => value?.DeepClone())
                        .ToArray()
                );
                if (filtered.Count > 0)
                    body["include"] = filtered;
                else
                    body.Remove("include");
            }
            else
            {
                if (!reasoning.ContainsKey("summary"))
                    reasoning["summary"] = "auto";
                if (!include.Any(value => SessionWait.Text(value) == "reasoning.encrypted_content"))
                    include.Add((System.Text.Json.Nodes.JsonNode?)("reasoning.encrypted_content"));
                body["include"] = include.DeepClone();
            }
            body["reasoning"] = reasoning.DeepClone();
        }
        if (options.CompactPrewarm)
            body["max_output_tokens"] = 16;
        if (options.ChatGptPlan)
            body.Remove("max_output_tokens");
        // Inspect the final declarations, after extraFields and effort precedence.
        if (HasSearchTool(body))
        {
            var include = body["include"] as JsonArray ?? new JsonArray();
            if (!include.Any(value => SessionWait.Text(value) == HostedSearchSources.Include))
                include.Add((System.Text.Json.Nodes.JsonNode?)(HostedSearchSources.Include));
            body["include"] = include.DeepClone();
        }
        if (options.FastThreadEffort is { } fast)
        {
            // Keep the ordinary request intact through the last committed item, including its
            // base effort and any durable updates. Neither of these items enters Session history.
            var input = body["input"]!.AsArray();
            if (options.PerMessageEffort
                && fast != (MessageEffort.Response(options, history, anthropic: false) ?? "none"))
                input.Add(new JsonObject
                {
                    ["type"] = "configuration_update",
                    ["reasoning"] = new JsonObject { ["effort"] = fast },
                });
            input.Add(new JsonObject
            {
                ["type"] = "message",
                ["role"] = "developer",
                ["content"] = FastThreadRole,
            });
        }
        return body;
    }

    internal static bool HasSearchTool(JsonObject body) =>
        (body["tools"] as JsonArray)
            ?.OfType<JsonObject>()
            .Any(tool => SessionWait.Text(tool["type"]) is "web_search" or "web_search_preview") == true;

    internal static JsonObject? ImageTool(JsonObject? configuration)
    {
        if (configuration?["enabled"]?.GetValue<bool>() != true)
            return null;
        var image = new JsonObject { ["type"] = "image_generation", ["partial_images"] = 0 };
        foreach (var key in new[] { "model", "action" })
            if (configuration[key] is JsonNode value)
                image[key] = value.DeepClone();
        foreach (var (field, value) in ImageGenerationRequests.WireImageOptions(configuration))
            image[field] = value;
        return image;
    }
}
