using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Foxwarm.Sessions;

internal sealed partial class SessionCatalog
{
    private static readonly string[] MainFields =
    [
        "agent",
        "aliases",
        .. SessionDisplayFields.Root.Where(f => f.From == SessionDisplayFields.Source.Main).Select(f => f.Key),
    ];
    private static readonly string[] Efforts = ["none", "low", "medium", "high", "xhigh", "max"];

    internal static string? Text(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;

    internal static double? Number(JsonNode? node) =>
        SessionWait.Number(node) is { } number && double.IsFinite(number) ? number : null;

    internal static bool Flag(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue<bool>(out var flag) && flag;

    internal static string Trim(string value) =>
        Regex.Replace(
            value,
            "^[\\u0009-\\u000D\\u0020\\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF]+|[\\u0009-\\u000D\\u0020\\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF]+$",
            ""
        );

    private static string Bounded(string text, int length) => text[..Math.Min(length, text.Length)];

    private static JsonArray? Strings(JsonNode? value, int count, int length)
    {
        if (value is not JsonArray array)
            return null;
        var result = new JsonArray();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var node in array)
        {
            if (Text(node) is not { } raw)
                continue;
            var entry = Bounded(Trim(raw), length);
            if (entry.Length == 0 || !seen.Add(entry))
                continue;
            result.Add((System.Text.Json.Nodes.JsonNode?)(entry));
            if (result.Count == count)
                break;
        }
        return result.Count == 0 ? null : result;
    }

    internal static JsonObject? WaitProjection(JsonNode? value)
    {
        if (value is not JsonObject wait || Text(wait["id"]) is not { } id || Trim(id).Length == 0)
            return null;
        var result = new JsonObject { ["id"] = Bounded(Trim(id), 128) };
        if (Number(wait["startedAt"]) is { } start)
            result["startedAt"] = start;
        if (Text(wait["reason"]) is { } reason && Trim(reason).Length > 0)
            result["reason"] = Bounded(Trim(reason), 500);
        if (Number(wait["timeoutSeconds"]) is > 0 and var timeout)
            result["timeoutSeconds"] = timeout;
        foreach (var key in new[] { "waitExecIds", "waitAnySessions", "waitQuestionIds" })
            if (Strings(wait[key], 64, key == "waitAnySessions" ? 512 : 256) is { } entries)
                result[key] = entries;
        if (Flag(wait["waitForInput"]))
            result["waitForInput"] = true;
        if (Number(wait["declarationVersion"]) == 1)
            result["declarationVersion"] = 1;
        if (wait["waitAll"] is JsonObject all && Strings(all["sessions"], 64, 512) is { } sessions)
        {
            var projected = new JsonObject { ["sessions"] = sessions };
            if (Strings(all["satisfiedSessions"], 64, 512) is { } satisfied)
                projected["satisfiedSessions"] = satisfied;
            result["waitAll"] = projected;
        }
        return result;
    }

    // Accepts either authority meta.questions or an already bounded projection.
    internal static JsonObject? QuestionProjection(JsonNode? value, JsonNode? wait = null)
    {
        if (value is not JsonObject questions)
            return null;
        if (questions["items"] is JsonArray)
        {
            var meta = new JsonObject { ["questions"] = questions.DeepClone() };
            if (wait is not null)
                meta["wait"] = wait.DeepClone();
            return SessionQuestions.Projection(meta);
        }
        if (Number(questions["open"]) is not { } open || open < 0)
            return null;
        var result = new JsonObject
        {
            ["open"] = (long)Math.Min(open, SessionQuestions.MaxOpen + SessionApprovals.MaxPending),
            ["revision"] = (long)(Number(questions["revision"]) ?? 0),
        };
        if (Number(questions["approvals"]) is { } approvals && approvals > 0)
            result["approvals"] = (long)Math.Min(approvals, SessionApprovals.MaxPending);
        if (Flag(questions["waiting"]))
            result["waiting"] = true;
        if (Strings(questions["waitingQuestionIds"], SessionQuestions.MaxOpen, 256) is { } waited)
            result["waitingQuestionIds"] = waited;
        return result;
    }

    internal static JsonObject Project(JsonObject raw)
    {
        raw = ExternalRuntimeState.Current(raw);
        var id = Text(raw["id"]);
        if (string.IsNullOrEmpty(id))
            throw new InvalidDataException("Invalid Session catalog ID.");
        if (
            raw.ContainsKey("aliases")
            && (
                raw["aliases"] is not JsonArray aliases
                || aliases.Any(node => Text(node) is not { Length: > 0 })
            )
        )
            throw new InvalidDataException($"Session '{id}' has invalid aliases.");
        foreach (
            var key in new[]
            {
                "agent",
                "parentSessionId",
                "displayName",
                "currentNode",
                "cwd",
                "model",
                "effort",
                "briefPath",
                "childModelDefault",
                "childEffortDefault",
                "compactPrewarm",
                "lastReplyExcerpt",
            }
        )
            if (raw[key] is not null && Text(raw[key]) is null)
                throw new InvalidDataException($"Session '{id}' has invalid {key}.");
        foreach (var key in new[] { "effort", "childEffortDefault" })
            if (raw.ContainsKey(key) && !Efforts.Contains(Text(raw[key]), StringComparer.Ordinal))
                throw new InvalidDataException($"Session '{id}' has invalid {key}.");
        if (raw.ContainsKey("compactPrewarm") && !Models.SessionModelSettings.IsPrewarmMode(raw["compactPrewarm"]))
            throw new InvalidDataException($"Session '{id}' has invalid compactPrewarm.");
        foreach (var key in new[] { "archived", "pinned", "busy", "stopping", "verbose" })
            if (
                raw[key] is not null
                && (raw[key] is not JsonValue flag || !flag.TryGetValue<bool>(out _))
            )
                throw new InvalidDataException($"Session '{id}' has invalid {key}.");
        foreach (
            var key in new[]
            {
                "vectorIndexPosition",
                "compactThresholdTokens",
                "busyStartedAt",
                "queueLength",
                "managedPendingCount",
            }
        )
            CheckNumber(raw[key], key);
        foreach (var key in new[] { "stats", "meta" })
            if (raw.ContainsKey(key) && raw[key] is not JsonObject)
                throw new InvalidDataException($"Session '{id}' has invalid {key}.");
        if (raw.ContainsKey("queue") && raw["queue"] is not JsonArray)
            throw new InvalidDataException("Invalid queue projection source.");
        var meta = new JsonObject();
        var inputMeta = raw["meta"] as JsonObject;
        CheckNumber(inputMeta?["messageCount"], "messageCount");
        Copy(inputMeta, meta, "messageCount");
        Copy(inputMeta, meta, SessionSaveLane.Listeners);
        foreach (var field in SessionDisplayFields.Nested)
        {
            if (field.Type == SessionDisplayFields.Kind.ZeroDefault)
            {
                CheckNumber(inputMeta?[field.Key], field.Key);
                Copy(inputMeta, meta, field.Key);
            }
            else if (field.Read(inputMeta?[field.Key], catalog: true) is { } value)
                meta[field.Key] = value;
        }
        if (inputMeta?.ContainsKey("lastChannel") == true)
        {
            if (inputMeta["lastChannel"] is not JsonObject channel)
                throw new InvalidDataException("Invalid catalog lastChannel.");
            var channelId =
                Text(channel["channelId"])
                ?? Text(channel["platform"])
                ?? Text(channel["channelType"]);
            var userId = Text(channel["channelUserId"]) ?? Text(channel["conversationId"]);
            if (string.IsNullOrEmpty(channelId) || string.IsNullOrEmpty(userId))
                throw new InvalidDataException("Invalid catalog lastChannel.");
            var last = new JsonObject { ["channelId"] = channelId, ["channelUserId"] = userId };
            if ((Text(channel["channelType"]) ?? Text(channel["platform"])) is { } type)
                last["channelType"] = type;
            if (Text(channel["conversationId"]) is { } conversation)
                last["conversationId"] = conversation;
            meta["lastChannel"] = last;
        }
        if (inputMeta?["llmFailed"] is JsonNode failed)
        {
            if (failed is not JsonValue flag || !flag.TryGetValue<bool>(out _))
                throw new InvalidDataException("Invalid catalog llmFailed.");
            meta["llmFailed"] = failed.DeepClone();
        }
        if (WaitProjection(inputMeta?["wait"]) is { } wait)
            meta["wait"] = wait;
        if (QuestionProjection(inputMeta?["questions"], inputMeta?["wait"]) is { } questions)
            meta["questions"] = questions;
        var result = new JsonObject
        {
            ["id"] = id,
            ["agent"] = Text(raw["agent"]) is { Length: > 0 } agent ? agent : "main",
            ["aliases"] = raw["aliases"]?.DeepClone() ?? new JsonArray(),
            ["busy"] = Flag(raw["busy"]),
            ["queueLength"] =
                Number(raw["queueLength"])
                ?? (raw["queue"] as JsonArray)?.Count(item =>
                    Text((item as JsonObject)?["type"]) != "compact-commit"
                )
                ?? 0,
            ["managedPendingCount"] =
                Number(raw["managedPendingCount"])
                ?? (
                    (inputMeta?["managedSession"] as JsonObject)?["pendingInbox"] as JsonArray
                )?.Count
                ?? 0,
            ["currentNode"] = Text(raw["currentNode"]) is { Length: > 0 } nodeName
                ? nodeName
                : "master",
        };
        if (Number(result["queueLength"]) > 0 && (raw["queue"] is JsonArray queue
            ? queue.All(item => item is JsonObject entry && entry["trigger"] is JsonValue trigger
                && trigger.TryGetValue<bool>(out var wake) && !wake)
            : Flag(raw["passiveQueue"])))
            result["passiveQueue"] = true;
        if (meta.Count > 0)
            result["meta"] = meta;
        if (AcpBinding.Read(raw) is { } binding)
            result["acpBinding"] = binding.ToJson();
        if (ExternalRuntimeState.IsExternalKind(Text(raw["runtime"])))
        {
            result["runtime"] = Text(raw["runtime"]);
            var external = new JsonObject();
            foreach (var key in ExternalRuntimeState.PresentedKeys)
                Copy(raw["externalRuntime"] as JsonObject, external, key);
            external["canContinue"] = ExternalRuntimeState.CanContinue(
                raw,
                Number(result["queueLength"]) > 0
            );
            result["externalRuntime"] = external;
        }
        foreach (var field in SessionDisplayFields.Root)
            Copy(raw, result, field.Key);
        foreach (var key in new[]
            { "cwd", "model", "briefPath", "vectorIndexPosition", "stopping", "verbose", "busyStartedAt" })
            Copy(raw, result, key);
        Copy(raw, result, "brief");
        if (Text(raw["lastReplyExcerpt"]) is { Length: > 0 } lastReplyExcerpt)
            result["lastReplyExcerpt"] = lastReplyExcerpt;
        if (raw["stats"] is JsonObject stats)
        {
            var output = new JsonObject();
            foreach (
                var key in new[] { "totalCachedTokens", "totalInputTokens", "totalOutputTokens" }
            )
            {
                CheckNumber(stats[key], key);
                Copy(stats, output, key);
            }
            CopyCost(stats, output, "totalCost");
            if (stats.ContainsKey("lastUsage"))
            {
                if (stats["lastUsage"] is null)
                    output["lastUsage"] = null;
                else if (stats["lastUsage"] is JsonObject usage)
                {
                    var last = new JsonObject();
                    foreach (
                        var key in new[]
                        {
                            "cachedTokens",
                            "inputTokens",
                            "reasoningTokens",
                            "outputTokens",
                        }
                    )
                    {
                        CheckNumber(usage[key], key);
                        Copy(usage, last, key);
                    }
                    CopyCost(usage, last, "cost");
                    output["lastUsage"] = last;
                }
                else
                    throw new InvalidDataException("Invalid catalog stats.lastUsage.");
            }
            result["stats"] = output;
        }
        return result;
    }

    private static void CopyCost(JsonObject source, JsonObject target, string key)
    {
        if (!source.ContainsKey(key))
            return;
        if (Number(source[key]) is not double number || !double.IsFinite(number) || number < 0)
            throw new InvalidDataException("Invalid catalog " + key + ".");
        target[key] = number;
    }

    private static void CheckNumber(JsonNode? value, string key)
    {
        if (value is not null && Number(value) is null)
            throw new InvalidDataException($"Invalid catalog numeric {key}.");
    }

    internal static void Copy(JsonObject? from, JsonObject to, string key)
    {
        if (from?.ContainsKey(key) == true)
            to[key] = from[key]?.DeepClone();
    }

    internal static void OverlayAuthorityContext(JsonObject authority, JsonObject main)
    {
        foreach (var key in MainFields)
        {
            authority.Remove(key);
            Copy(main, authority, key);
        }
        if (authority["parentSessionId"] is null)
            authority.Remove("parentSessionId");
        authority.Remove("lastReplyExcerpt");
        if (authority["meta"] is JsonObject meta)
            meta.Remove("lastChannel");
    }

    internal static void OverlayMain(JsonObject authority, JsonObject main)
    {
        foreach (var key in MainFields)
        {
            authority.Remove(key);
            Copy(main, authority, key);
        }
        if (Text(authority["briefPath"]) is { } path && path == Text(main["briefPath"]))
            Copy(main, authority, "brief");
        if (!authority.ContainsKey("lastReplyExcerpt"))
            Copy(main, authority, "lastReplyExcerpt");
        if (authority["meta"] is not JsonObject meta)
            authority["meta"] = meta = new JsonObject();
        meta.Remove("lastChannel");
        Copy(main["meta"] as JsonObject, meta, "lastChannel");
    }
}
