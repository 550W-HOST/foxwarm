using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm;

// The public JavaScript frontend owns flag parsing/help and stdin collection.
// These one-shot operations share runtime owners, never MainHost/SessionManager.
internal static class CliCommands
{
    private sealed class UsageException(string message) : Exception(message);

    internal static bool IsCommand(string[] args) => args is ["--cli-model"] or ["--cli-archive"];

    internal static async Task<int> RunAsync(string command, string? applicationRoot = null)
    {
        try
        {
            await using var lifetime = await CliFrontendLifetime.ConnectAsync();
            Console.InputEncoding = new UTF8Encoding(false);
            Console.OutputEncoding = new UTF8Encoding(false);
            var input =
                JsonNode.Parse(await Console.In.ReadLineAsync() ?? "") as JsonObject
                ?? throw new InvalidDataException("Expected a CLI input document.");
            var paths = HostPaths.Capture(applicationRoot);
            var configuration = new ModelConfiguration(paths);
            if (command == "--cli-model")
                await ModelAsync(configuration, input);
            else
                await ArchiveAsync(configuration.Paths.DataRoot, input);
            return 0;
        }
        catch (Exception error)
        {
            await Console.Error.WriteLineAsync(
                (error is UsageException ? "Usage error: " : "Error: ") + error.Message
            );
            return error is UsageException ? 2 : 1;
        }
    }

    private static async Task ModelAsync(ModelConfiguration configuration, JsonObject input)
    {
        var catalog = configuration.Models.Capture();
        if (input["list"]?.GetValue<bool>() == true)
        {
            Console.WriteLine(
                $"Default: {(catalog.DefaultKey.Length == 0 ? "(none)" : catalog.DefaultKey)}\n\nAvailable models:"
            );
            foreach (var entry in catalog.Options)
            {
                var marker = entry.Key == catalog.DefaultKey ? " (default)" : "";
                var modelId = entry.ProviderType == "alias" ? entry.Targets[0] : entry.ModelId;
                var model = modelId.Length == 0 ? "" : " -> " + modelId;
                Console.WriteLine($"  {entry.Key}{marker}{model}");
                if (!string.IsNullOrEmpty(entry.DisplayName))
                    Console.WriteLine("    name:     " + entry.DisplayName);
                if (entry.ProviderType.Length > 0)
                    Console.WriteLine("    provider: " + entry.ProviderType);
                if (entry.ProviderType != "alias" && !string.IsNullOrEmpty(entry.BaseUrl))
                    Console.WriteLine("    baseUrl:  " + entry.BaseUrl);
                var contextText = HostModels.FormatTokens(entry.ContextLimit);
                if (!entry.IsVirtual)
                    contextText += " (maxOutput: " + HostModels.FormatTokens(entry.MaxOutput) + ")";
                Console.WriteLine("    context:  " + contextText);
                if (entry.AllowedEfforts.Length > 0)
                {
                    var effortRange = FormatEffortRange(entry.AllowedEfforts);
                    if (!string.IsNullOrEmpty(entry.DefaultEffort))
                        effortRange += " (default: " + entry.DefaultEffort + ")";
                    Console.WriteLine("    effort:   " + effortRange);
                }
            }
            return;
        }
        var key = SessionWait.Text(input["model"]);
        if (!string.IsNullOrEmpty(key) && !catalog.Contains(key))
            throw new UsageException(
                $"Unknown model key: {key}. Use `foxwarm model --list` to inspect configured keys."
            );
        // Two processes renewing one sign-in would end it.
        if (catalog.Resolve(key).UsesChatGptPlan)
            throw new UsageException(
                "ChatGPT plan models work only inside Foxwarm. Choose another model with --model."
            );
        var prompt = input.ContainsKey("prompt")
            ? SessionWait.Text(input["prompt"])
            : await Console.In.ReadToEndAsync();
        if (prompt is null || OpenAIRequestText.Trim(prompt).Length == 0)
            throw new UsageException(
                "No prompt provided. Use --prompt or pipe text through stdin."
            );
        var root = configuration.Paths.DataRoot;
        await using var journal = new LlmRequestJournalStore(root);
        await SqliteOnlyArchivesMigration.RunAsync(root, journal);
        // The local `foxwarm model` command is file mode.
        using var http = ProviderHttpRequest.CreateClient(Foxwarm.Net.EgressPolicy.Unguarded);
        await using var websockets = new ResponsesWsTransport(Foxwarm.Net.EgressPolicy.Unguarded, configuration: configuration);
        var defaults = new ResponsesClientOptions(
            new Uri("http://localhost"),
            "",
            "",
            "",
            "",
            configuration.MaxOutput,
            new JsonArray()
        )
        {
            HardTimeoutMs = SessionWait.Number(input["timeoutMs"]),
        };
        var owner = new ModelRequestOwner(
            http,
            defaults,
            new ModelRouting(),
            Foxwarm.Net.EgressPolicy.Unguarded,
            websockets: websockets,
            journal: journal,
            diagnostics: new ModelInteractionDiagnostics(root),
            retryIntervals: configuration.Models.GetRetryIntervals,
            secrets: configuration.Secrets
        );
        var result = await owner.RequestAsync(
            new(
                "",
                owner.Capture(catalog, key ?? catalog.DefaultKey, null),
                Guid.NewGuid().ToString(),
                Guid.NewGuid().ToString(),
                RequestHistory.FromMutable([
                    new JsonObject
                    {
                        ["role"] = "user",
                        ["parts"] = new JsonArray(new JsonObject { ["text"] = prompt }),
                    },
                ]),
                (_, _) => Task.FromResult(SessionWait.Text(input["system"]) ?? ""),
                ModelRequestScope.LowLevel,
                "cli"
            ),
            new()
            {
                Warning = error => Console.Error.WriteLine("Warning: " + error.Message),
            },
            CancellationToken.None
        );
        // Low-level one-shot calls must not retain a reusable WS history chain.
        result.FinalizeHistory(null);
        var text = string.Concat(
            (result.AssistantMessage?["parts"] as JsonArray ?? new JsonArray())
                .OfType<JsonObject>()
                .Select(part => SessionWait.Text(part["text"]) ?? "")
        );
        if (OpenAIRequestText.Trim(text).Length == 0)
            throw new InvalidDataException("Model returned an empty text response.");
        if (input["json"]?.GetValue<bool>() == true)
            Console.WriteLine(
                new JsonObject
                {
                    ["text"] = text,
                    ["modelId"] = result.AssistantMessage?["__meta"]?["modelId"]?.DeepClone(),
                    ["usage"] = result.Usage?.DeepClone(),
                }.ToJsonText(indented: true)
            );
        else
        {
            Console.Write(text);
            if (!text.EndsWith('\n'))
                Console.WriteLine();
        }
    }

    private static string FormatEffortRange(string[] allowed)
    {
        if (allowed.Length <= 1)
            return string.Join(", ", allowed);
        var indices = allowed
            .Select(level => Array.IndexOf(HostModels.Efforts, level))
            .ToArray();
        var contiguous =
            indices.All(index => index >= 0)
            && Enumerable
                .Range(1, indices.Length - 1)
                .All(i => indices[i] == indices[i - 1] + 1);
        return contiguous ? $"{allowed[0]}..{allowed[^1]}" : string.Join(", ", allowed);
    }

    private static async Task ArchiveAsync(string root, JsonObject input)
    {
        var output = Path.GetFullPath(input["output"]!.GetValue<string>());
        await using var journal = new LlmRequestJournalStore(root);
        await SqliteOnlyArchivesMigration.RunAsync(root, journal);
        var sessions = await SqliteArchiveMessageStore.ExportJsonlAsync(
            Path.Combine(root, "state", "archive-store.sqlite"),
            Path.Combine(output, "sessions")
        );
        var records = await journal.ExportJsonlAsync(
            Path.Combine(output, "llm-request-journal.jsonl")
        );
        Console.WriteLine(
            JsonData.Serialize(
                new JsonObject
                {
                    ["output"] = output,
                    ["sessions"] = new JsonObject
                    {
                        ["files"] = sessions.Files,
                        ["records"] = sessions.Records,
                    },
                    ["llm"] = new JsonObject { ["records"] = records },
                },
                new JsonSerializerOptions(JsonData.Options) { WriteIndented = true }
            )
        );
    }
}
