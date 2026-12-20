using System.Text.Json.Nodes;
using static Foxwarm.AcpWire;

namespace Foxwarm.Sessions;

internal static class AcpConversation
{
    internal static long Sequence(JsonObject row) => row["__meta"]?["seq"]?.GetValue<long>()
        ?? throw new InvalidDataException("Missing message sequence.");

    // A parent can skip whole blocks. Even the span of a surviving leaf can contain
    // archived messages deleted before compacting. Active rows win at every seq.
    internal static IEnumerable<JsonObject> Effective(SessionSnapshot baseline, IArchiveSession archive)
    {
        var active = new SortedDictionary<long, JsonObject>();
        var deleted = (baseline.AuthorityEnvelope["acpBinding"]?["deletedSeqs"] as JsonArray)?
            .Select(value => value!.GetValue<long>()).ToHashSet();
        var spans = new List<(long Start, long End)>();
        var visited = new HashSet<long>();
        var reader = new ArchiveContextReader(archive);
        var pending = new Stack<ArchiveBlockRecord>();
        foreach (var message in baseline.History)
        {
            var row = message.ToJson();
            if (row["__meta"]?["contextBlock"]?["id"] is { } blockId)
                pending.Push(reader.Block(blockId.GetValue<long>()) ?? throw new InvalidDataException("Missing context block."));
            else
                active[Sequence(row)] = row;
        }
        while (pending.TryPop(out var block))
        {
            if (!visited.Add(block.Id))
                continue;
            if (block.SourceKind == "message")
            {
                spans.Add((block.SourceStart, block.SourceEnd));
                continue;
            }
            var children = reader.Children(block);
            var count = block.SourceBlockIds is { Count: > 0 } ids ? ids.Count : block.SourceEnd - block.SourceStart + 1;
            // Single-block rewrites keep the level above L1. Follow older block
            // identities instead of assuming every child decreases the level.
            if (children.Count == 0 || children.Count != count || children.Any(child => child.Id >= block.Id))
                throw new InvalidDataException("Incomplete context block.");
            foreach (var child in children)
                pending.Push(child);
        }
        using var current = active.GetEnumerator();
        var more = current.MoveNext();
        long through = 0;
        foreach (var (start, end) in spans.OrderBy(span => span.Start))
        {
            var first = Math.Max(start, through + 1);
            while (first <= end)
            {
                var page = archive.ReadEffectiveMessagesPage(first, end, 100);
                var limit = page.Count == 0 ? end : page[^1].Seq;
                var index = 0;
                while (first <= limit)
                {
                    while (more && current.Current.Key < first)
                    {
                        yield return current.Current.Value;
                        more = current.MoveNext();
                    }
                    var raw = index < page.Count && page[index].Seq == first ? page[index++].Message : null;
                    if (more && current.Current.Key == first)
                    {
                        yield return current.Current.Value;
                        more = current.MoveNext();
                    }
                    else if (deleted?.Contains(first) != true)
                        yield return raw ?? throw new InvalidDataException("Missing original message.");
                    first++;
                }
            }
            through = Math.Max(through, end);
        }
        while (more)
        {
            yield return current.Current.Value;
            more = current.MoveNext();
        }
    }
}

internal sealed partial class AcpAttachment
{
    private JsonObject Update(JsonObject update) => new()
    {
        ["jsonrpc"] = "2.0", ["method"] = "session/update",
        ["params"] = new JsonObject { ["sessionId"] = Binding.PublicId, ["update"] = update },
    };

    private ValueTask UpdateAsync(JsonObject update) => SendAsync(Update(update));

    private ValueTask CompactedAsync(long? seq, long version) => compaction
        ? UpdateAsync(new JsonObject
        {
            ["sessionUpdate"] = "compaction_update", ["status"] = "completed",
            ["compactionId"] = seq is long marker ? $"compact-{marker}" : $"prune-{version}",
        })
        : ValueTask.CompletedTask;

    private static JsonObject Content(string text) => new() { ["type"] = "text", ["text"] = text };

    private ValueTask MessageAsync(bool user, string text, string? id = null) => UpdateAsync(new JsonObject
    {
        ["sessionUpdate"] = user ? "user_message_chunk" : "agent_message_chunk",
        ["content"] = Content(Sessions.RedactActivity(text, exact)),
        ["messageId"] = id ?? Guid.NewGuid().ToString("N"),
    });

    private ValueTask EventAsync(string text) => notices
        ? UpdateAsync(new JsonObject { ["sessionUpdate"] = "notice", ["severity"] = "info", ["title"] = Sessions.RedactActivity(text, exact) })
        : live || presenting ? MessageAsync(false, text) : ValueTask.CompletedTask;

    private static string Kind(string name) => name switch
    {
        "read" => "read", "write" or "edit" => "edit", "exec" => "execute",
        "web_search" => "search", _ => "other",
    };

    private string Title(string name, JsonObject? args)
    {
        var label = name switch
        {
            "exec" => Text(args?["summary"]),
            "read" or "write" or "edit" => Text(args?["filePath"]),
            "ctl" when Text(args?["command"])?.Split(' ', StringSplitOptions.RemoveEmptyEntries)
                is ["tool", "call", var tool, ..] && tool.StartsWith("mcp:", StringComparison.Ordinal) => tool,
            _ => null,
        };
        var title = label is { Length: > 0 and <= 200 } && !label.Contains("://", StringComparison.Ordinal)
            && !label.Any(char.IsControl) ? $"{name}: {label}" : name;
        return Sessions.RedactActivity(title, exact);
    }

    private static JsonArray ToolContent(string value) => new(new JsonObject { ["type"] = "content", ["content"] = Content(value) });

    private async Task ProjectAsync(JsonObject row)
    {
        var seq = AcpConversation.Sequence(row);
        if (row["compaction"] is JsonObject && CompactCandidateBuilder.Completion(row))
        {
            await CompactedAsync(seq, historyVersion);
            return;
        }
        if (row["parts"] is not JsonArray parts)
            return;
        var model = Text(row["role"]) == "model";
        if (!model && Text(row["role"]) == "user")
        {
            var visible = parts.OfType<JsonObject>().Where(part => part["text"] is not null ||
                Text(part["system"])?.StartsWith("<foxwarm-message type=\"channel\"", StringComparison.Ordinal) == true);
            if (SessionQuestions.PlainText(visible.ToArray()) is { Length: > 0 } input)
                await MessageAsync(true, input, $"user-{seq}");
        }
        for (var index = 0; index < parts.Count; index++)
        {
            if (parts[index] is not JsonObject part)
                continue;
            if (model && part["thought"] is null && part["reasoning"] is null && Text(part["text"]) is { Length: > 0 } text)
                await MessageAsync(false, text, $"message-{seq}-{index}");
            if (model && part["functionCall"] is JsonObject call)
            {
                var name = Text(call["name"]) ?? "tool";
                var key = $"call-{seq}-{index}";
                calls[Text(call["id"]) ?? name] = key;
                await UpdateAsync(new JsonObject
                {
                    ["sessionUpdate"] = "tool_call", ["toolCallId"] = key,
                    ["title"] = Title(name, call["args"] as JsonObject), ["kind"] = Kind(name), ["status"] = "in_progress",
                });
            }
            if (part["functionResponse"] is not JsonObject receipt)
                continue;
            var raw = Text(receipt["tool_use_id"]) ?? Text(receipt["name"]) ?? "";
            if (!calls.Remove(raw, out var card))
                continue;
            var result = receipt["response"] as JsonObject;
            var failed = result?["error"] is not null || result?["canceled"]?.ToString() == "true" || result?["isError"]?.ToString() == "true";
            var update = new JsonObject
            {
                ["sessionUpdate"] = "tool_call_update", ["toolCallId"] = card,
                ["status"] = failed ? "failed" : "completed",
            };
            if ((ToolFailure.Message(result) ?? Text(result?["output"])) is { Length: > 0 } preview
                && !preview.Contains("://", StringComparison.Ordinal))
            {
                var masked = Sessions.RedactActivity(preview, exact);
                update["content"] = ToolContent(masked.Length > 2000 ? masked[..2000] + "…" : masked);
            }
            await UpdateAsync(update);
        }
    }
}
