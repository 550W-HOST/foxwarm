using Foxwarm.Sessions;
using System.Text;
using System.Text.Json.Nodes;

namespace Foxwarm.Tools;

internal static class ToolOutputGuard
{
    private const int CharLimit = 40_000;

    internal sealed record SavedOutput(
        string Path,
        string Node,
        bool Relative = false,
        string? Cwd = null,
        // In the Agent's folder without master: whether the Session has a Node, so the output
        // is read through `node:@agent/read` rather than `read`.
        bool NodeSelected = false
    );

    internal static async Task<JsonNode?> GuardAsync(
        JsonNode? response,
        Func<string, Task<SavedOutput>> save,
        bool toolScriptExecution = false
    )
    {
        if (response is not JsonObject)
            return await GuardTextAsync(response, save, toolScriptExecution);
        // Keep recognized image and audio carriers outside the text guard, as Source extraction does.
        var plain = (JsonObject)response.DeepClone();
        var carriers = new JsonObject();
        static bool Media(JsonObject item) =>
            Foxwarm.Images.ImageBlobStore.Mime(item) is var mime
            && (
                mime.StartsWith("image/", StringComparison.Ordinal)
                || Foxwarm.Images.ImageBlobStore.IsAudioMime(mime)
            );
        if (plain["inlineData"] is JsonObject single && Media(single))
        {
            carriers["inlineData"] = single.DeepClone();
            plain.Remove("inlineData");
        }
        if (plain["inlineDataItems"] is JsonArray items)
        {
            var images = items.OfType<JsonObject>().Where(Media).ToArray();
            if (images.Length > 0)
            {
                carriers["inlineDataItems"] = new JsonArray(
                    images.Select(item => item.DeepClone()).ToArray()
                );
                var other = new JsonArray(
                    items
                        .Where(item => !images.Contains(item))
                        .Select(item => item?.DeepClone())
                        .ToArray()
                );
                if (other.Count > 0)
                    plain["inlineDataItems"] = other;
                else
                    plain.Remove("inlineDataItems");
            }
        }
        foreach (
            var (key, valid) in new (string, Func<JsonObject, JsonObject?>)[]
            {
                ("imageParts", Foxwarm.Images.ImageBlobStore.NormalizeToolReference),
                ("audioParts", Foxwarm.Images.ImageBlobStore.NormalizeAudioReference),
            }
        )
        {
            if (plain[key] is not JsonArray references)
                continue;
            var media = references
                .OfType<JsonObject>()
                .Where(item => valid(item) is not null)
                .ToArray();
            if (media.Length == 0)
                continue;
            carriers[key] = new JsonArray(media.Select(item => item.DeepClone()).ToArray());
            var other = new JsonArray(
                references
                    .Where(item => !media.Contains(item))
                    .Select(item => item?.DeepClone())
                    .ToArray()
            );
            if (other.Count > 0)
                plain[key] = other;
            else
                plain.Remove(key);
        }
        if (carriers.Count == 0)
            return await GuardTextAsync(response, save, toolScriptExecution);
        var guarded = await GuardTextAsync(plain, save, toolScriptExecution);
        foreach (var (key, value) in carriers)
            if (guarded![key] is JsonArray existing && value is JsonArray extracted)
                foreach (var item in extracted)
                    existing.Add(item?.DeepClone());
            else
                guarded![key] = value?.DeepClone();
        return guarded;
    }

    private static async Task<JsonNode?> GuardTextAsync(
        JsonNode? response,
        Func<string, Task<SavedOutput>> save,
        bool toolScriptExecution
    )
    {
        string Format(JsonNode? value) =>
            toolScriptExecution
                ? ToolResponseFormatting.FormatToolScriptExecution(value)
                : ToolResponseFormatting.Format(value);
        var originalText = Format(response);
        var result = response;
        try
        {
            if (response is JsonObject source && source.ContainsKey("output"))
            {
                var output = ToolResponseFormatting.FormatStructuredValue(source["output"]);
                if (output.Length > CharLimit)
                {
                    var saved = await save(output);
                    var shortened = (JsonObject)source.DeepClone();
                    shortened["output"] = Excerpt(output, 30_000, Location(saved));
                    AddLocation(shortened, saved, output.Length);
                    result = shortened;
                }
            }
            if (Format(result).Length <= CharLimit)
                return result;
            // Stage B saves the original response, not the already-shortened Stage A envelope.
            var complete = await save(originalText);
            return Summary(response, originalText, complete, null);
        }
        catch (Exception error) when (SaveFailure(error))
        {
            // Saving a presentation artifact must not turn a successful tool effect into an error.
            return Summary(response, originalText, null, error.Message);
        }
    }

    // Media has already moved to separate parts. Bound only the provider-visible text,
    // before either active history or Archive sees the batch.
    internal static async Task GuardBatchAsync(
        JsonArray parts,
        IReadOnlyList<(JsonObject Call, JsonObject? Preset)> calls,
        TurnToolExecution?[] results,
        double contextLimit,
        Func<int, string, Task<SavedOutput>> save
    )
    {
        const int fraction = 4;
        var budget = (int)Math.Min(int.MaxValue, contextLimit / fraction);
        var items = parts.Select(p => p!["functionResponse"]).OfType<JsonObject>()
            .Select((fn, i) =>
            {
                var text = results[i]!.ToolScriptSubCalls is null
                    ? ToolResponseFormatting.Format(fn["response"])
                    : ToolResponseFormatting.FormatToolScriptExecution(fn["response"]);
                return (Index: i, Function: fn, Text: text, Tokens: CompactCandidateBuilder.Tokens(text));
            }).ToArray();
        var excess = items.Sum(item => item.Tokens) - budget;
        if (excess <= 0)
            return;

        // Lower the tallest results to a common ceiling. Protect skill instructions
        // until the other results have only enough room for their locators.
        foreach (var group in items.GroupBy(item => SessionCompactor.IsSkillLoad(calls[item.Index].Call)).OrderBy(g => g.Key))
        {
            var largest = group.OrderByDescending(item => item.Tokens).ToArray();
            var total = 0;
            var ceiling = 0;
            for (var i = 0; i < largest.Length; i++)
            {
                total += largest[i].Tokens;
                ceiling = (total - excess) / (i + 1);
                if (i + 1 == largest.Length || ceiling >= largest[i + 1].Tokens)
                    break;
            }
            foreach (var item in largest)
            {
                if (excess <= 0)
                    return;
                if (item.Tokens <= ceiling)
                    break;
                var response = item.Function["response"];
                var execution = results[item.Index]!;
                var saved = execution.SavedOutput;
                var originalLength = saved is null ? null : response?["outputOriginalLengthChars"]?.GetValue<int>();
                string? failure = null;
                try
                {
                    saved ??= await save(item.Index, item.Text);
                }
                catch (Exception error) when (SaveFailure(error))
                {
                    failure = error.Message;
                }
                var summary = Summary(response, item.Text, saved, failure, Math.Max(0, ceiling), originalLength);
                var size = CompactCandidateBuilder.Tokens(ToolResponseFormatting.Format(summary));
                if (size >= item.Tokens)
                    continue;
                item.Function["response"] = summary;
                excess -= item.Tokens - size;
            }
        }
    }

    private static bool SaveFailure(Exception error) => error is IOException or UnauthorizedAccessException
        or InvalidOperationException or NotSupportedException or TimeoutException or OperationCanceledException
        or ToolAuthorizationUnavailableException;

    private static JsonObject Summary(
        JsonNode? response,
        string text,
        SavedOutput? saved,
        string? saveError,
        int? budget = null,
        int? originalLength = null
    )
    {
        var result = new JsonObject();
        foreach (
            var key in new[]
            {
                "error",
                "code",
                "status",
                "runId",
                "continuationId",
                "waitingReason",
                "question",
                "cancelled",
                "fullPath",
                "filePath",
                "node",
                "nodeId",
                "offset",
                "nextOffset",
                "totalBytes",
                "exitCode",
            }
        )
            if (
                response is JsonObject obj
                && obj.TryGetPropertyValue(key, out var value)
                && (value is null || value.ToJsonText().Length <= 2000)
            )
                result[key] = value?.DeepClone();
        var notice = saved is not null
            ? Location(saved)
            : "Saving complete tool output failed: " + ShortError(saveError!);
        void SetExcerpt(int length)
        {
            var excerpt = Excerpt(text, length, notice);
            if (response is JsonObject error && error["error"] is not null)
                result["error"] = "TOOL ERROR OUTPUT TOO LONG\n" + excerpt;
            else
                result["output"] = excerpt;
        }
        if (saved is not null)
            AddLocation(result, saved, originalLength ?? text.Length);
        else
        {
            result["outputOriginalLengthChars"] = text.Length;
            result["outputTruncated"] = true;
            result["toolOutputGuardError"] = ShortError(saveError!);
        }
        if (budget is null)
            SetExcerpt(18_000);
        else
        {
            // Measure the formatted envelope as well: YAML quoting and the locator
            // can cost more than the excerpt, especially for short results.
            var low = 0;
            var high = text.Length / 2;
            while (low < high)
            {
                var middle = (low + high + 1) / 2;
                SetExcerpt(middle * 2);
                if (CompactCandidateBuilder.Tokens(ToolResponseFormatting.Format(result)) <= budget)
                    low = middle;
                else
                    high = middle - 1;
            }
            SetExcerpt(low * 2);
        }
        return result;
    }

    private static string ShortError(string error) =>
        error[..Boundary(error, Math.Min(1200, error.Length))];

    private static void AddLocation(JsonObject result, SavedOutput saved, int length)
    {
        result["outputFullPath"] = saved.Path;
        result["outputFullNode"] = saved.Node;
        result["outputOriginalLengthChars"] = length;
        result["outputTruncated"] = true;
    }

    private static string Location(SavedOutput saved) =>
        saved.Node == AgentStorePaths.Endpoint
            ? $"Tool output truncated; the complete output is in this Agent's folder: {saved.Path}. Use {(saved.NodeSelected ? "node:@agent/read in run_script" : "read")} to inspect it."
        : $"Tool output truncated; complete output on Node {saved.Node}: {saved.Path}. Use read on that Node to inspect it."
        + (
            saved.Relative
                ? saved.Cwd is null
                    ? " This path uses the Node's default directory; the Session cwd was unset when saved."
                    : $" This path is relative to Session cwd {saved.Cwd} at save time; use read with that cwd."
                : ""
        );

    private static string Excerpt(string text, int limit, string notice)
    {
        var headEnd = Boundary(text, Math.Min(limit / 2, text.Length));
        var tailStart = Boundary(text, Math.Max(headEnd, text.Length - limit / 2));
        var head = text[..headEnd];
        var line = head.LastIndexOf('\n');
        if (line > head.Length / 2)
            head = head[..(line + 1)];
        var tail = text[tailStart..];
        line = tail.IndexOf('\n');
        if (line >= 0 && line < tail.Length / 2)
            tail = tail[(line + 1)..];
        return head + $"\n[{notice}]\n" + tail;
    }

    internal static async Task<SavedOutput> SaveLocalAsync(
        string text,
        string workspace,
        string? fileName = null
    )
    {
        var directory = Path.Combine(workspace, ".temp", "tool-output");
        var parent = Path.GetDirectoryName(directory)!;
        if (
            Directory.Exists(parent)
            && (File.GetAttributes(parent) & FileAttributes.ReparsePoint) != 0
        )
            throw new IOException("Tool output parent cannot be a symbolic link.");
        Directory.CreateDirectory(directory);
        if ((File.GetAttributes(directory) & FileAttributes.ReparsePoint) != 0)
            throw new IOException("Tool output directory cannot be a symbolic link.");
        var file = Path.Combine(
            directory,
            fileName ?? ("result-" + Guid.NewGuid().ToString("N") + ".txt")
        );
        await File.WriteAllTextAsync(file, text, new UTF8Encoding(false));
        return new(file, "master");
    }

    private static int Boundary(string text, int index) =>
        index > 0
        && index < text.Length
        && char.IsLowSurrogate(text[index])
        && char.IsHighSurrogate(text[index - 1])
            ? index - 1
            : index;
}
