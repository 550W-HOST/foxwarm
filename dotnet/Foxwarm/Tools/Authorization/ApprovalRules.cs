using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Storage;

namespace Foxwarm.Tools;

// A rule is an exception at one specific asking decision. Match the original policy first:
// no exception participates in a free-exec projection, changes a deny or covers another ask.
internal sealed record ApprovalRuleOffer(JsonObject Anchor, JsonObject Match, string Agent, string Session)
{
    internal const string ConnectionLayer = "connection";
    internal bool Global => (string?)Anchor["layer"] == "global";

    internal Func<Task<ApprovalRuleOffer>>? ResolvePaths { get; init; }
    private ApprovalRuleOffer? resolved;
    internal ApprovalRuleOffer Current => Volatile.Read(ref resolved) ?? this;

    // Bind the first usable preview to the decision. An unavailable Node can be retried.
    internal async Task<ApprovalRuleOffer> PreviewPathsAsync()
    {
        if (ResolvePaths is not null && ReferenceEquals(Current, this))
        {
            var preview = await ResolvePaths();
            if (preview.Match["file"] is not null)
                Interlocked.CompareExchange(ref resolved, preview, null);
        }
        return Current;
    }

    internal static JsonObject Trigger(string? layer, ToolAuthorizationPolicy policy, JsonObject? rule)
    {
        // The generated rule-N is a label for diagnostics, not part of the authored decision.
        if (rule is not null && policy.SourceRules is { } source && source[rule.GetElementIndex()]!["id"] is null)
        {
            rule = rule.DeepClone().AsObject();
            rule.Remove("id");
        }
        return new()
        {
            ["layer"] = OperatorCeiling.Label(layer),
            ["id"] = rule is null ? "defaultAction" : (string?)rule["id"],
            ["reason"] = (string?)rule?["reason"],
            ["revision"] = rule is null ? "ask" : ToolAuthorizationAuthority.Revision(Encoding.UTF8.GetBytes(rule.ToJsonText())),
        };
    }

    internal static ApprovalRuleOffer? For(AuthorizationAssessment assessment)
    {
        var request = assessment.Request;
        if (assessment.Effect != ToolAuthorizationEffect.Ask
            || request is not { Principal: "internal", Agent: { } agent, Session: { } session,
                Source: "node", TargetNode: { } node, Name: "exec" or "write" or "edit" }
            || request.Secrets is { Count: > 0 } || request.Args.ContainsKey("secretEnv"))
            return null;
        var match = new JsonObject { ["node"] = node, ["tool"] = request.Name };
        JsonObject anchor;
        if (request.Connection is { } connection)
        {
            if (assessment.Asking.Count != 0)
                return null;
            anchor = new() { ["layer"] = ConnectionLayer, ["id"] = "connection.use" };
            var target = new JsonObject();
            string[] keys = (string?)connection["provider"] == "github"
                ? ["provider", "id", "version", "accountId", "installationId", "repositoryId", "fullName", "access"]
                : ["provider", "id", "version", "accountId", "project"];
            foreach (var key in keys)
                target[key] = connection[key]!.DeepClone();
            match["connection"] = target;
        }
        else
        {
            if (assessment.Asking is not [var layer] || layer.Layer == OperatorCeiling.Layer
                || layer.Decision.AskingRules.ToArray() is not [var rule])
                return null;
            anchor = Trigger(layer.Layer, layer.Policy, rule);
        }
        if (request.Name == "exec")
        {
            if (SessionWait.Text(request.Args["command"]) is not { Length: > 0 } command)
                return null;
            match["command"] = command;
        }
        else
        {
            if (request.Name == "edit" && request.Args.ContainsKey("apply_patch"))
                return new(anchor, match, agent, session);
            if (request.Paths is not [{ Arg: "filePath", Tree: false } path])
                return null;
            if (path.Resolved is not { Length: > 0 } file)
                return new(anchor, match, agent, session);
            match["file"] = file;
            var separator = request.NodePaths?.FirstOrDefault(item => item.Node == path.Node)?.Separator
                ?? (path.Node == AgentStorePaths.Endpoint ? '/' : Path.DirectorySeparatorChar);
            var last = file.LastIndexOf(separator);
            if (last > 0 && !(last == 2 && file[1] == ':'))
                match["directory"] = file[..(last + 1)];
        }
        return new(anchor, match, agent, session);
    }

    private IEnumerable<string> Choices()
    {
        if (Match["command"] is not null)
        {
            if ((string?)Match["connection"]?["provider"] == "github")
            {
                var read = (string?)Match["connection"]!["access"] == "read";
                yield return read ? "repository" : "command";
                yield return read ? "command" : "repository";
            }
            else
            {
                yield return "command";
                yield return Match["connection"] is null ? "any" : "project";
            }
        }
        else
        {
            if (Match["file"] is not null)
                yield return "file";
            if (Match["directory"] is not null)
                yield return "directory";
            yield return "anyFile";
        }
    }

    private JsonObject Condition(string kind)
    {
        var condition = Match.DeepClone().AsObject();
        if (kind != "command") condition.Remove("command");
        if (kind != "file") condition.Remove("file");
        if (kind != "directory") condition.Remove("directory");
        if (kind != "project") condition["connection"]?.AsObject().Remove("project");
        condition["kind"] = kind;
        return condition;
    }

    internal JsonObject Preview(TimeZoneInfo zone) => new()
    {
        ["anchor"] = Anchor.DeepClone(),
        ["agent"] = Agent,
        ["session"] = Session,
        ["choices"] = new JsonArray(Choices().Select(kind => (JsonNode?)Condition(kind)).ToArray()),
        ["allowAll"] = Global,
        ["resolvePaths"] = ResolvePaths is not null,
        ["dayEnd"] = DayEnd(DateTimeOffset.UtcNow, zone),
    };

    private static long DayEnd(DateTimeOffset now, TimeZoneInfo zone)
    {
        var end = TimeZoneInfo.ConvertTime(now, zone).Date.AddDays(1);
        while (zone.IsInvalidTime(end)) end = end.AddMinutes(1);
        return new DateTimeOffset(TimeZoneInfo.ConvertTimeToUtc(end, zone)).ToUnixTimeMilliseconds();
    }

    internal JsonObject Create(JsonObject choice, string approvalId, string? accountId, TimeZoneInfo zone, string? displayName = null)
    {
        var kind = SessionWait.Text(choice["kind"]);
        var scope = SessionWait.Text(choice["scope"]);
        var duration = SessionWait.Text(choice["duration"]);
        if (choice.Count != 3 || kind is null || !Choices().Contains(kind)
            || scope is not ("session" or "agent" or "all") || scope == "all" && !Global
            || duration is not ("hour" or "today" or "always"))
            throw new InvalidDataException("Choose an available approval rule, scope and duration.");
        var now = DateTimeOffset.UtcNow;
        return new()
        {
            ["id"] = "ar-" + Guid.NewGuid().ToString("N"),
            ["anchor"] = Anchor.DeepClone(),
            ["match"] = Condition(kind),
            ["scope"] = scope,
            ["agent"] = Agent,
            ["session"] = Session,
            ["approvalId"] = approvalId,
            ["accountId"] = accountId,
            ["displayName"] = displayName,
            ["createdAt"] = now.ToUnixTimeMilliseconds(),
            ["expiresAt"] = duration == "always" ? null : duration == "today" ? DayEnd(now, zone) : now.AddHours(1).ToUnixTimeMilliseconds(),
        };
    }

    internal bool AppliesTo(JsonObject rule) =>
        JsonNode.DeepEquals(rule["anchor"], Anchor)
        && (string?)rule["match"]?["tool"] == (string?)Match["tool"]
        && (string?)rule["match"]?["node"] == (string?)Match["node"]
        && (string?)rule["scope"] switch
        {
            "session" => Session == (string?)rule["session"] && Agent == (string?)rule["agent"],
            "agent" => Agent == (string?)rule["agent"],
            "all" => Global,
            _ => false,
        };

    internal bool Matches(JsonObject rule)
    {
        if (!AppliesTo(rule) || rule["match"] is not JsonObject condition
            || SessionWait.Text(condition["kind"]) is not { } kind || !Choices().Contains(kind))
            return false;
        var expected = Condition(kind);
        if (kind == "directory" && SessionWait.Text(condition["directory"]) is { Length: > 0 } root
            && ((string)Match["directory"]!).StartsWith(root, StringComparison.Ordinal))
            expected["directory"] = root;
        return JsonNode.DeepEquals(condition, expected);
    }
}

// One writer per runtime (the serving tenant lease in hosted mode). Publish only committed
// immutable snapshots. The document is private to administration, outside editable YAML.
internal sealed class ApprovalRules(IConfigDocumentStore documents)
{
    private const ConfigDocumentName Document = ConfigDocumentName.ApprovalRules;
    private readonly SemaphoreSlim writer = new(1);
    private volatile JsonObject[]? snapshot;

    private static bool Active(JsonObject rule, long now) =>
        rule["expiresAt"] is null || (long)rule["expiresAt"]! > now;

    private async Task<JsonObject[]> LoadAsync(CancellationToken token)
    {
        if (snapshot is { } current) return current;
        var bytes = await documents.ReadBoundedAsync(Document, ToolAuthorizationPolicy.MaxBytes, token);
        if (bytes is null) return snapshot = [];
        if (JsonNode.Parse(bytes) is not JsonObject data || (int?)data["version"] != 1 || data["rules"] is not JsonArray rules)
            throw new InvalidDataException("Unsupported approval rule document.");
        return snapshot = rules.Select(item => item!.AsObject()).ToArray();
    }

    internal async Task<JsonObject[]> ReadAsync(CancellationToken token, bool forManagement = false)
    {
        if (snapshot is { } current) return current;
        await writer.WaitAsync(token);
        try { return await LoadAsync(token); }
        catch (Exception error) when (!forManagement && error is not OperationCanceledException)
        {
            MainLog.Diagnostic($"Cannot read approval rules: {error.GetType().Name}. Continuing without rules.", failure: true);
            return [];
        }
        finally { writer.Release(); }
    }

    internal async Task<bool> NeedsPathAsync(ApprovalRuleOffer offer, CancellationToken token)
    {
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        return (await ReadAsync(token)).Any(rule => Active(rule, now) && offer.AppliesTo(rule)
            && (string?)rule["match"]?["kind"] is "file" or "directory");
    }

    internal async Task<string?> MatchAsync(ApprovalRuleOffer offer, CancellationToken token)
    {
        var rules = await ReadAsync(token);
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        return (string?)rules.FirstOrDefault(rule => Active(rule, now) && offer.Matches(rule))?["id"];
    }

    internal async Task<bool> UpdateAsync(JsonObject? add, Predicate<JsonObject>? remove = null)
    {
        await writer.WaitAsync();
        try
        {
            JsonObject[] original;
            try { original = await LoadAsync(default); }
            catch (Exception error) when (add is null && error is not OperationCanceledException)
            {
                MainLog.Diagnostic($"Cannot remove approval rules: {error.GetType().Name}.", failure: true);
                return false;
            }
            var next = original.ToList();
            if (remove is not null && next.RemoveAll(remove) == 0) return false;
            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            next.RemoveAll(rule => !Active(rule, now));
            if (add is not null) next.Add(add);
            var data = new JsonObject
            {
                ["version"] = 1,
                ["rules"] = new JsonArray(next.Select(rule => rule.DeepClone()).ToArray()),
            };
            var bytes = Encoding.UTF8.GetBytes(data.ToJsonText());
            if (bytes.Length > ToolAuthorizationPolicy.MaxBytes)
                throw new InvalidDataException("Approval rule document is full.");
            try { await documents.ReplaceAsync(Document, bytes, CancellationToken.None); }
            finally { snapshot = null; }
            snapshot = next.ToArray();
            return true;
        }
        finally { writer.Release(); }
    }
}
