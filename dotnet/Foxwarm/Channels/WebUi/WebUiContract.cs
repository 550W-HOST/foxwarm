using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Channels.WebUi;

internal static partial class WebUiContract
{
    public static JsonObject Session(
        SessionSnapshot snapshot,
        HostModels models,
        bool toolActive,
        bool compacting,
        string? executionNode = null,
        JsonObject? runtimeState = null
    )
    {
        models = models.Capture();
        // A stored lookup alias is reported under its canonical key.
        var rawModel = models.Canonical(SessionWait.Text(snapshot.AuthorityEnvelope["model"]));
        var rawEffort = SessionWait.Text(snapshot.AuthorityEnvelope["effort"]);
        var model =
            ExternalRuntimeState.IsExternal(snapshot.AuthorityEnvelope) || models.All.Count == 0
                ? null
                : models.Resolve(rawModel);
        var allowed = model?.AllowedEfforts ?? HostModels.Efforts;
        var defaultEffort = model is null ? "high" : model.DefaultEffort;
        var effectiveEffort = model is null ? defaultEffort : models.EffectiveEffort(model, rawEffort);
        var queueLength = snapshot.Queue.Count(item => item.Type != QueueItemType.CompactCommit);
        var runtime = SessionRuntimeState.Build(
            snapshot.Busy,
            snapshot.Stopping,
            snapshot.BusyStartedAt,
            queueLength,
            SessionRuntimeState.WaitProjection(snapshot.Meta),
            toolActive,
            compacting,
            llmFailed: snapshot.Meta["llmFailed"]?.GetValue<bool>() == true
        );
        var result = new JsonObject
        {
            ["id"] = snapshot.Id,
            ["agent"] =
                snapshot.AuthorityEnvelope["agent"]?.DeepClone() ?? JsonValue.Create("main"),
            ["currentNode"] =
                executionNode ?? SessionManager.ResolveExecutionNode(snapshot.AuthorityEnvelope),
            ["cwd"] = snapshot.AuthorityEnvelope["cwd"]?.DeepClone(),
            ["busy"] = snapshot.Busy,
            ["busyStartedAt"] = snapshot.BusyStartedAt,
            ["queueLength"] = queueLength,
            ["messageCount"] = snapshot.History.Count,
            ["historyVersion"] = snapshot.HistoryVersion,
            ["runtimeState"] = runtimeState?.DeepClone() ?? runtime,
            ["model"] = rawModel,
            ["modelKey"] =
                rawModel is not null && models.Contains(rawModel) ? rawModel : models.DefaultKey,
            ["defaultModelKey"] = models.DefaultKey,
            ["effectiveEffort"] = effectiveEffort,
            ["effortAllowed"] = new JsonArray(
                allowed.Select(v => (JsonNode?)JsonValue.Create(v)).ToArray()
            ),
            ["effortDefault"] = defaultEffort,
        };
        SessionDisplayFields.WriteSnapshot(snapshot, result);
        if (SessionQuestions.Projection(snapshot.Meta) is { } questions)
            result["questions"] = questions;
        if (NotifiedSessions.Undelivered(snapshot.Meta) is { } undelivered)
            result["notifyDeliveries"] = undelivered;
        foreach (
            var (key, value) in SessionModelSettings.Presentation(
                snapshot.AuthorityEnvelope,
                models,
                snapshot.Id
            )
        )
            result[key] = value?.DeepClone();
        var external = snapshot.AuthorityEnvelope["externalRuntime"]?.DeepClone() as JsonObject;
        if (external is not null)
            external["canContinue"] = ExternalRuntimeState.CanContinue(
                snapshot.AuthorityEnvelope,
                queueLength > 0
            );
        SessionPresentation.ApplyExternalRuntime(
            result,
            SessionWait.Text(snapshot.AuthorityEnvelope["runtime"]) ?? "foxwarm",
            external
        );
        AcpSessionOptions.Present(result, snapshot.AuthorityEnvelope);
        return result;
    }

    public static JsonObject History(
        SessionSnapshot snapshot,
        HostModels models,
        bool toolActive,
        bool compacting,
        int? tail,
        int? prefixLength,
        long? afterSeq,
        string? executionNode = null,
        JsonObject? runtimeState = null
    )
    {
        IReadOnlyList<HistoryMessage> selected = snapshot.History;
        var prefix = 0;
        var complete = true;
        if (tail is int count)
        {
            prefix = Math.Max(0, selected.Count - count);
            selected = selected.Skip(prefix).ToArray();
            complete = prefix == 0;
        }
        else if (prefixLength is int size)
            selected = selected.Take(size).ToArray();
        else if (afterSeq is long seq)
            selected = selected
                .Where(message => message.Sequence is long actual && actual > seq)
                .ToArray();
        var preview = QueuedPreview(snapshot);
        var pruning = snapshot.AuthorityEnvelope["pruningEstimate"] as JsonObject;
        var boundary = SessionWait.Number(pruning?["seq"]);
        var result = new JsonObject
        {
            ["session"] = Session(
                snapshot,
                models,
                toolActive,
                compacting,
                executionNode,
                runtimeState
            ),
            ["messages"] = new JsonArray(
                selected
                    .Select(message =>
                    {
                        var projected = message.ToJson();
                        // Only the browser copy carries the estimate, on the last row covered by it.
                        if (boundary.HasValue && message.Sequence == boundary && projected["__meta"] is JsonObject meta)
                            meta["pruningEstimate"] = pruning!.DeepClone();
                        WebUiMessageTransport.ProjectMessage(projected);
                        return (JsonNode?)projected;
                    })
                    .ToArray()
            ),
            ["persistentMemorySnapshot"] =
                snapshot.AuthorityEnvelope["persistentMemorySnapshot"]?.DeepClone()
                ?? JsonValue.Create(""),
            ["memorySize"] = MemorySize
                .Measure(
                    SessionWait.Text(snapshot.AuthorityEnvelope["persistentMemorySnapshot"]) ?? "",
                    models.Capture()
                )
                .ToJson(),
            ["queuedMessages"] = preview,
            ["queueLength"] = snapshot.Queue.Count(item => item.Type != QueueItemType.CompactCommit),
            ["latestSeq"] = snapshot.NextMessageSeq - 1,
            ["nextMessageSeq"] = snapshot.NextMessageSeq,
            ["historyVersion"] = snapshot.HistoryVersion,
            ["prefixLength"] = prefix,
            ["historyComplete"] = complete,
            ["queuedPreviewLimit"] = 20,
            ["queuedPreviewOmittedCount"] = Math.Max(
                0,
                snapshot.Queue.Count(item => item.Type != QueueItemType.CompactCommit) - preview.Count
            ),
        };
        if (ExternalRuntimeState.IsExternal(snapshot.AuthorityEnvelope))
        {
            result["windowedHistory"] = true;
            result["hasEarlier"] = prefix > 0 || snapshot.AuthorityEnvelope.ContainsKey(AcpHistory.Key);
            result["session"]!["latestMessageSeq"] = snapshot.NextMessageSeq - 1;
        }
        return result;
    }

    internal static JsonArray QueuedPreview(SessionSnapshot snapshot)
    {
        var preview = new JsonArray();
        for (var i = 0; i < snapshot.Queue.Count && preview.Count < 20; i++)
        {
            var item = snapshot.Queue[i];
            var type = item.Type switch
            {
                QueueItemType.User => "user",
                QueueItemType.Intersession => "intersession",
                QueueItemType.Background => "background",
                QueueItemType.Trigger => "trigger",
                QueueItemType.OnBoot => "onboot",
                _ => null,
            };
            if (type is null)
                continue;
            // The same message commit would append; only long text and unsent bytes differ.
            if (LocalSessionTurnHost.QueuedInputMessage(item) is not { } message)
                continue;
            DeferredQueueInput.StampDelivery(item, message);
            var parts = SanitizeQueuedPreviewParts(
                (message["parts"] as JsonArray ?? []).OfType<JsonObject>()
            );
            if (parts.Count == 0)
                continue;
            message["parts"] = parts;
            WebUiMessageTransport.ProjectMessage(message);
            var meta = message["__meta"] as JsonObject ?? new JsonObject();
            meta["synthetic"] = $"queued-{i}-{type}";
            meta["temporary"] = true;
            meta["queuedPreview"] = true;
            meta["queueIndex"] = i;
            meta["queueType"] = type;
            if (item.QueuedAt > 0)
                meta["queuedAt"] = item.QueuedAt;
            if (item.Purpose is not null)
                meta[InputSender.QueuedPurpose] = item.Purpose;
            if (item.SentToModel)
                meta["sentToModel"] = true;
            if (item.ScriptRunId is not null)
                meta["scriptRunId"] = item.ScriptRunId;
            message["__meta"] = meta;
            preview.Add(message);
        }
        return preview;
    }

    internal static JsonArray SanitizeQueuedPreviewParts(IEnumerable<JsonObject> source)
    {
        var parts = new JsonArray();
        foreach (var part in source)
        {
            var projected = (JsonObject)part.DeepClone();
            foreach (var field in new[] { "text", "system", "thinking" })
                if (SessionWait.Text(projected[field]) is { } text)
                    projected[field] = TruncateQueuedPreviewText(text);
            // Stored references stay, so images open as they do in history. Admission externalizes
            // queued bytes; any that remain are never copied into a response.
            if (projected["inlineData"] is JsonObject inline)
            {
                projected.Remove("inlineData");
                projected["inlineDataUnavailable"] = new JsonObject
                {
                    ["mimeType"] =
                        SessionWait.Text(inline["mimeType"])
                        ?? SessionWait.Text(inline["mime_type"])
                        ?? "application/octet-stream",
                };
            }
            parts.Add(projected);
        }
        return parts;
    }

    // Cuts long text without leaving half a tag, closes the blocks the cut left open and keeps
    // the attachment references behind it, so the preview renders as history will.
    private static string TruncateQueuedPreviewText(string text)
    {
        if (text.Length <= 4000)
            return text;
        var cut = 4000;
        var tag = text.LastIndexOf('<', cut - 1);
        if (tag >= 0 && text.IndexOf('>', tag) >= cut && PreviewTag().IsMatch(text, tag))
            cut = tag;
        var result = text[..cut];
        foreach (var (open, close) in new[] { ("<pasted-text>", "</pasted-text>"), ("<quote ", "</quote>"), ("<ref session=", "</ref>") })
            if (result.LastIndexOf(open, StringComparison.Ordinal) > result.LastIndexOf(close, StringComparison.Ordinal))
                result += close;
        // Only references outside pasted blocks name attachments.
        var kept = AttachmentReference().Matches(PastedBlock().Replace(result, "")).Select(match => match.Value);
        var lost = AttachmentReference()
            .Matches(PastedBlock().Replace(text, ""))
            .Select(match => match.Value)
            .Except(kept)
            .ToArray();
        result += "\n… [preview truncated]";
        if (lost.Length > 0)
            result += "\n" + string.Concat(lost);
        var trimmed = text.TrimEnd();
        foreach (var close in new[] { "\n</foxwarm-message>", "\n</foxwarm-system>" })
            if (trimmed.EndsWith(close, StringComparison.Ordinal))
                result += close;
        return result;
    }

    [GeneratedRegex(@"\G</?(?:pasted-text|quote|ref|attachment-ref|foxwarm-[a-z]+)\b")]
    private static partial Regex PreviewTag();

    [GeneratedRegex("<pasted-text>.*?</pasted-text>", RegexOptions.Singleline)]
    private static partial Regex PastedBlock();

    [GeneratedRegex("<attachment-ref\\s+ref=\"attachment[1-9][0-9]*\"\\s*/>")]
    private static partial Regex AttachmentReference();

    private static JsonObject QueueHistoryAppend(SessionRuntimeEvent entry)
    {
        var snapshot =
            entry.Snapshot
            ?? throw new InvalidOperationException("Queue append snapshot is missing.");
        var preview = QueuedPreview(snapshot);
        var queueLength = snapshot.Queue.Count(item => item.Type != QueueItemType.CompactCommit);
        var messages = entry.Data?.DeepClone();
        WebUiMessageTransport.ProjectMessages(messages);
        return new JsonObject
        {
            ["type"] = "history-append",
            ["sessionId"] = entry.SessionId,
            ["messages"] = messages,
            ["queuedMessages"] = preview,
            ["queueLength"] = queueLength,
            ["queuedPreviewOmittedCount"] = Math.Max(0, queueLength - preview.Count),
            ["messageCount"] = snapshot.History.Count,
            ["historyVersion"] = snapshot.HistoryVersion,
            ["latestSeq"] = snapshot.NextMessageSeq - 1,
        };
    }

    public static JsonObject Event(SessionRuntimeEvent entry, SessionRuntime runtime) =>
        entry.Kind switch
        {
            SessionEventKind.QueueHistoryAppended => QueueHistoryAppend(entry),
            SessionEventKind.MessageCommitted or SessionEventKind.CommandReply => new JsonObject
            {
                ["type"] = "message",
                ["sessionId"] = entry.SessionId,
                ["message"] = entry.Data is JsonObject message
                    ? WebUiMessageTransport.Message(message)
                    : entry.Data?.DeepClone(),
            },
            SessionEventKind.Deleted => new JsonObject
            {
                ["type"] = "session-deleted",
                ["sessionId"] = entry.SessionId,
            },
            SessionEventKind.StateChanged => new JsonObject
            {
                ["type"] = "session-state",
                ["sessionId"] = entry.SessionId,
                ["session"] = runtime.GetSession(entry.SessionId),
            },
            SessionEventKind.ModelStream => new JsonObject
            {
                ["type"] = "session-event",
                ["sessionId"] = entry.SessionId,
                ["event"] = entry.Data?.DeepClone(),
            },
            SessionEventKind.DraftChanged => Draft(runtime.Owner(entry.SessionId)!),
            _ => new JsonObject
            {
                ["type"] = "processing-error",
                ["sessionId"] = entry.SessionId,
                ["message"] = entry.Data?.DeepClone(),
            },
        };

    public static JsonObject ToolCalls(SessionOwner owner) =>
        new()
        {
            ["type"] = "session-event",
            ["sessionId"] = owner.Id,
            ["event"] = owner.ToolCallActivitySnapshot(),
        };

    public static JsonObject Draft(SessionOwner owner)
    {
        var data = owner.DraftSnapshot();
        return new JsonObject
        {
            ["type"] = "model-stream-snapshot",
            ["sessionId"] = owner.Id,
            ["draft"] = data.Count == 0 ? null : data,
        };
    }

    public static JsonObject Models(HostModels config, string? current = null)
    {
        config = config.Capture();
        return new()
        {
            ["defaultKey"] = config.DefaultKey,
            ["defaultEffort"] = config.DefaultEffort,
            ["defaultChildModel"] = config.DefaultChildModel,
            ["defaultChildEffort"] = config.DefaultChildEffort,
            ["currentKey"] =
                current is not null && config.Contains(current)
                    ? config.Canonical(current)
                    : config.DefaultKey,
            ["models"] = ModelOptions.Present(config),
        };
    }
}
