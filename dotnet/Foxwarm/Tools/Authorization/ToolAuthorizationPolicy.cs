using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Sessions;

namespace Foxwarm.Tools;

internal sealed record ToolAuthorizationPolicy(JsonObject Value)
{
    internal const int MaxBytes = 256 * 1024;

    private bool? operationRules;

    // Whether the policy contains an operation rule (a rule with `op`). Only such a policy is
    // evaluated by the two-domain evaluator; a version-1-only policy decides as before.
    internal IReadOnlyDictionary<string, SkillRunGrant> SkillRunGrants { get; init; } =
        new Dictionary<string, SkillRunGrant>(StringComparer.Ordinal);

    internal bool HasOperationRules => operationRules ??= OperationRules.HasOperationRules(this);

    // Load-time notes about rules that can never match, such as rules naming a removed
    // discovery builtin. They never make a policy unavailable.
    internal IReadOnlyList<string> Warnings { get; init; } = [];

    // Zero-based preview rows for which the self exemption covers the entire selector.
    internal IReadOnlyList<int> SelfOnlyRules { get; init; } = [];

    // A layer whose unmatched calls pass for every principal, external ones included: the
    // operator ceiling. Other policies deny an unmatched external call whatever their default.
    internal bool PassesByDefault { get; init; }

    // True when the rule list was produced by a PolicyScriptRunner generator script.
    internal bool FromScript { get; init; }

    // Pre-normalization validated rule objects for read-only WebUI preview (preserves shorthand
    // selectors rather than expanding them into legacy `match` / `equals` wrappers).
    internal JsonArray? SourceRules { get; init; }

    internal JsonArray PreviewRules =>
        (SourceRules ?? Value["rules"] as JsonArray ?? new JsonArray()).DeepClone().AsArray();

    // Builtin names that are not concrete capabilities. search_tools only gated discovery,
    // which is now filtered by each target's own policy; ctl and the former call_tool are
    // permission-neutral front ends. A rule naming one is accepted and has no effect.
    internal static readonly IReadOnlyList<string> NonCapabilityBuiltins =
    [
        "search_tools",
        "call_tool",
        "ctl",
    ];

    [ThreadStatic]
    private static List<string>? warnings;

    internal static ToolAuthorizationPolicy Compatibility() =>
        Normalize(new JsonObject { ["version"] = 1 });

    internal static readonly Dictionary<string, (string Argument, string Family)> TargetResolvers =
        new(StringComparer.Ordinal)
        {
            ["send_to_session"] = ("sessionId", "send"),
            ["send_file"] = ("sessionId", "file"),
            // Every `session` action treats an omitted or blank sessionId as the caller.
            ["session"] = ("sessionId", "session"),
            ["recall"] = ("sessionId", "recall"),
            ["view_session"] = ("sessionId", "required"),
            ["get_session_messages"] = ("sessionId", "required"), // Persisted Session-target selectors.
            ["create_timer"] = ("sessionId", "timer"),
            ["list_timers"] = ("sessionId", "timer"),
            ["update_timer"] = ("sessionId", "timer"),
            ["delete_timer"] = ("sessionId", "timer"),
            ["get_archived_messages"] = ("sessionId", "archive"),
            ["get_archived_blocks"] = ("sessionId", "archive"),
            ["stop_session"] = ("sessionId", "required"),
            // An omitted sessionId reviews the caller.
            ["review_session"] = ("sessionId", "session"),
            ["task"] = ("ownerSessionId", "required"),
        };

    internal static void Fields(JsonObject obj, params string[] allowed)
    {
        if (obj.Any(pair => !allowed.Contains(pair.Key, StringComparer.Ordinal)))
            throw new InvalidDataException("Unsupported policy field.");
    }

    internal static string String(JsonNode? node, int bytes = 512)
    {
        var text =
            SessionWait.Text(node) ?? throw new InvalidDataException("Policy requires a string.");
        text = SessionGoal.Trim(text);
        if (text.Length == 0 || Encoding.UTF8.GetByteCount(text) > bytes)
            throw new InvalidDataException("Policy string is empty or exceeds its byte limit.");
        return text;
    }

    private static bool Scalar(JsonNode? node) =>
        node is null
        || node is JsonValue value
            && (
                value.TryGetValue<string>(out _)
                || value.TryGetValue<bool>(out _)
                || Number(node) is double number && double.IsFinite(number)
            );

    internal static double? Number(JsonNode? node)
    {
        return
            node?.GetValueKind() == System.Text.Json.JsonValueKind.Number
            && double.TryParse(
                node.ToJsonText(),
                System.Globalization.NumberStyles.Float,
                System.Globalization.CultureInfo.InvariantCulture,
                out var number
            )
            ? number
            : null;
    }

    private static JsonNode? Finite(JsonNode? node)
    {
        if (
            !Scalar(node)
            || SessionWait.Text(node) is string text && Encoding.UTF8.GetByteCount(text) > 512
        )
            throw new InvalidDataException("Policy matcher requires a bounded finite scalar.");
        return node?.DeepClone();
    }

    private static JsonArray Scalars(JsonNode? node)
    {
        if (node is not JsonArray values || values.Count is < 1 or > 64)
            throw new InvalidDataException("Policy matcher list requires 1-64 items.");
        return new JsonArray(values.Select(Finite).ToArray());
    }

    private static JsonNode? Matcher(JsonNode? node)
    {
        if (Scalar(node))
            return Finite(node);
        if (node is JsonArray)
            return Scalars(node);
        if (node is not JsonObject map || map.Count == 0)
            throw new InvalidDataException("Invalid scalar matcher.");
        Fields(map, "equals", "oneOf", "exists");
        var result = new JsonObject();
        if (map.ContainsKey("equals"))
            result["equals"] = Finite(map["equals"]);
        if (map.ContainsKey("oneOf"))
            result["oneOf"] = Scalars(map["oneOf"]);
        if (map.ContainsKey("exists"))
            result["exists"] = Boolean(map["exists"]);
        return result;
    }

    internal static bool Boolean(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue<bool>(out var flag)
            ? flag
            : throw new InvalidDataException("Policy requires a boolean.");

    private static JsonArray Names(JsonNode? node)
    {
        var array = Scalars(node);
        return new JsonArray(
            array.Select(item => (JsonNode?)JsonValue.Create(String(item))).ToArray()
        );
    }

    private static JsonNode Tool(JsonNode? node)
    {
        JsonNode result;
        if (node is JsonArray)
            result = Names(node);
        else if (SessionWait.Text(node) is not null)
            result = JsonValue.Create(String(node))!;
        else
        {
            if (node is not JsonObject map || map.Count == 0)
                throw new InvalidDataException("Invalid policy tool selector.");
            Fields(map, "source", "server", "name");
            var copy = new JsonObject();
            foreach (var pair in map)
                copy[pair.Key] = Matcher(pair.Value);
            if (copy.ContainsKey("source"))
            {
                var source = copy["source"];
                var values =
                    source is JsonArray list ? list.ToArray()
                    : source is JsonObject match
                        ? (match.ContainsKey("equals") ? new[] { match["equals"] } : [])
                            .Concat((match["oneOf"] as JsonArray ?? []).ToArray())
                            .ToArray()
                    : [source];
                if (
                    values.Any(value =>
                        SessionWait.Text(value) is not ("builtin" or "mcp" or "node")
                    )
                )
                    throw new InvalidDataException(
                        "Policy tool source must be builtin, mcp or node."
                    );
            }
            result = copy;
        }
        var requested = result is JsonObject selected ? selected["name"] : result;
        bool Explicit(string name) =>
            SessionWait.Text(requested) == name
            || requested is JsonArray list && list.Any(value => SessionWait.Text(value) == name)
            || requested is JsonObject map
                && (
                    SessionWait.Text(map["equals"]) == name
                    || (map["oneOf"] as JsonArray ?? []).Any(value =>
                        SessionWait.Text(value) == name
                    )
                );
        foreach (var retired in NonCapabilityBuiltins)
            if (
                Explicit(retired)
                && ToolAuthorizationEvaluation.ToolMatches(result, "builtin", retired, null)
            )
                warnings?.Add(
                    $"builtin {retired} is not a capability and is ignored; access to tools through ctl is decided by each target's own rules."
                );
        if (
            Explicit("update_session_snapshot")
            && ToolAuthorizationEvaluation.ToolMatches(
                result,
                "builtin",
                "update_session_snapshot",
                null
            )
        )
            throw new InvalidDataException(
                "Obsolete builtin update_session_snapshot; migrate to refresh_session_snapshot."
            );
        if (
            Explicit("set_tool_rules")
            && ToolAuthorizationEvaluation.ToolMatches(result, "builtin", "set_tool_rules", null)
        )
            throw new InvalidDataException(
                "Obsolete builtin set_tool_rules; migrate to set_config with an explicit target constraint (tool-rules for the former policy setter)."
            );
        return result;
    }

    // Selector parsers shared with operation rules (OperationRules.Normalize).
    internal static JsonNode? CallerMatcher(JsonNode? node) => Matcher(node);

    internal static JsonNode? ValueMatcher(JsonNode? node) => Matcher(node);

    internal static JsonNode Identities(JsonNode? node) => IdentityPattern(node);

    internal static JsonNode NodeSelector(JsonNode? node) => NodeMatcher(node);

    internal static JsonObject SecretSelector(JsonNode? node) => SecretsMatcher(node);

    internal static JsonObject SessionCondition(JsonNode? node) =>
        Argument(node) as JsonObject
        ?? throw new InvalidDataException("Invalid Session-target matcher.");

    internal static string PathRoot(JsonNode? node)
    {
        var text = String(node);
        if (
            Regex
                .Matches(text, @"\$\{[^}]+\}")
                .Any(match =>
                    match.Value is not ("${agent.dir}" or "${agent.memoryDir}" or "${workspace}")
                )
        )
            throw new InvalidDataException("Unsupported policy path variable.");
        return text;
    }

    private static JsonObject PathMatcher(JsonNode? node)
    {
        if (node is not JsonObject map)
            throw new InvalidDataException("Invalid path matcher.");
        Fields(map, "arg", "allWithin", "anyNotWithin");
        if (!map.ContainsKey("allWithin") && !map.ContainsKey("anyNotWithin"))
            throw new InvalidDataException("Path matcher requires a containment condition.");
        var result = new JsonObject();
        if (map.ContainsKey("arg"))
            result["arg"] =
                map["arg"] is JsonArray ? Names(map["arg"]) : JsonValue.Create(String(map["arg"]));
        foreach (var key in new[] { "allWithin", "anyNotWithin" })
            if (map.ContainsKey(key))
            {
                var text = String(map[key]);
                if (
                    Regex
                        .Matches(text, @"\$\{[^}]+\}")
                        .Any(match =>
                            match.Value
                                is not ("${agent.dir}" or "${agent.memoryDir}" or "${workspace}")
                        )
                )
                    throw new InvalidDataException("Unsupported policy path variable.");
                result[key] = text;
            }
        return result;
    }

    // endpoint: the Agent-folder endpoint `@agent` is also accepted, as a whole value.
    private static JsonNode IdentityPattern(JsonNode? node, bool endpoint = false)
    {
        var values = node is JsonArray list ? list.ToArray() : [node];
        if (values.Length is < 1 or > 64)
            throw new InvalidDataException("Identity pattern requires 1-64 items.");
        var patterns = values.Select(value => String(value)).ToArray();
        if (
            patterns.Any(value =>
                !(endpoint && value == AgentStorePaths.Endpoint)
                && !Regex.IsMatch(value, @"^[A-Za-z0-9._:/*-]+$", RegexOptions.CultureInvariant)
            )
        )
            throw new InvalidDataException(
                "Identity pattern supports identity characters and '*' only."
            );
        return node is JsonArray
            ? new JsonArray(patterns.Select(value => (JsonNode?)JsonValue.Create(value)).ToArray())
            : JsonValue.Create(patterns[0])!;
    }

    private static JsonNode NodeMatcher(JsonNode? node)
    {
        if (node is not JsonObject map)
            return IdentityPattern(node);
        Fields(map, "current", "provider", "exact");
        if (map.Count != 1)
            throw new InvalidDataException(
                "Node matcher requires exactly one of current, provider or exact."
            );
        if (map.ContainsKey("exact"))
        {
            var exact = IdentityPattern(map["exact"], endpoint: true);
            var identities = exact is JsonArray exactValues ? exactValues.ToArray() : [exact];
            if (identities.Any(value => String(value).Contains('*')))
                throw new InvalidDataException("Node exact matcher requires literal Node IDs.");
            return new JsonObject { ["exact"] = exact };
        }
        if (map.ContainsKey("current"))
        {
            if (!Boolean(map["current"]))
                throw new InvalidDataException("Node current matcher must be true.");
            return new JsonObject { ["current"] = true };
        }
        var provider = IdentityPattern(map["provider"], endpoint: true);
        var values = provider is JsonArray list ? list.ToArray() : [provider];
        if (values.Any(value => String(value).Contains('*') || String(value).Contains('/')))
            throw new InvalidDataException("Node provider matcher requires exact Provider IDs.");
        return new JsonObject { ["provider"] = provider };
    }

    // `secrets: {anyOf: [...], owned: true}` selects calls by the stored secrets they would send
    // somewhere. Patterns use secret-name characters and `*`; `owned` selects secrets the
    // caller's Agent owns. Both conditions apply to each name.
    private static JsonObject SecretsMatcher(JsonNode? node)
    {
        if (node is not JsonObject map || !map.ContainsKey("anyOf") && !map.ContainsKey("owned"))
            throw new InvalidDataException(
                "`secrets` requires `anyOf` names, `owned: true`, or both."
            );
        Fields(map, "anyOf", "owned");
        var result = new JsonObject();
        if (map.ContainsKey("anyOf"))
        {
            var values = map["anyOf"] is JsonArray list ? list.ToArray() : [map["anyOf"]];
            if (values.Length is < 1 or > 64)
                throw new InvalidDataException("Secrets matcher requires 1-64 names.");
            var patterns = values.Select(value => String(value, 128)).ToArray();
            if (
                patterns.Any(value =>
                    !Regex.IsMatch(value, @"^[a-z0-9._*-]+$", RegexOptions.CultureInvariant)
                )
            )
                throw new InvalidDataException(
                    "Secret name pattern supports secret name characters and '*' only."
                );
            result["anyOf"] = new JsonArray(
                patterns.Select(value => (JsonNode?)JsonValue.Create(value)).ToArray()
            );
        }
        if (map.ContainsKey("owned"))
        {
            if (
                map["owned"] is not JsonValue owned
                || !owned.TryGetValue<bool>(out var value)
                || !value
            )
                throw new InvalidDataException("`secrets.owned` accepts only true.");
            result["owned"] = true;
        }
        return result;
    }

    private static JsonNode? Argument(JsonNode? node)
    {
        if (node is JsonObject agentWrapper && agentWrapper.ContainsKey("agent"))
        {
            Fields(agentWrapper, "agent");
            if (
                agentWrapper["agent"] is not JsonObject agent
                || agent.Count != 1
                || !agent.ContainsKey("sameAgent")
            )
                throw new InvalidDataException("Agent matcher requires { sameAgent: boolean }.");
            return new JsonObject
            {
                ["agent"] = new JsonObject { ["sameAgent"] = Boolean(agent["sameAgent"]) },
            };
        }
        if (node is JsonObject taskWrapper && taskWrapper.ContainsKey("task"))
        {
            Fields(taskWrapper, "task");
            if (
                taskWrapper["task"] is not JsonObject task
                || task.Count != 1
                || !task.ContainsKey("owned")
                || !Boolean(task["owned"])
            )
                throw new InvalidDataException("Task matcher requires { owned: true }.");
            return new JsonObject { ["task"] = new JsonObject { ["owned"] = true } };
        }
        if (node is not JsonObject wrapper || !wrapper.ContainsKey("session"))
            return Matcher(node);
        Fields(wrapper, "session");
        if (wrapper["session"] is not JsonObject match || match.Count == 0)
            throw new InvalidDataException("Invalid Session-target matcher.");
        Fields(match, "self", "sameAgent", "agent", "relation");
        var result = new JsonObject();
        foreach (var key in new[] { "self", "sameAgent" })
            if (match.ContainsKey(key))
            {
                if (!Boolean(match[key]))
                    throw new InvalidDataException("Session-target condition must be true.");
                result[key] = true;
            }
        // A Session whose current canonical Agent is the named one.
        if (match.ContainsKey("agent"))
        {
            if (
                SessionWait.Text(match["agent"]) is not string agent
                || !SessionIdentity.IsValidAgent(agent)
            )
                throw new InvalidDataException("Session-target agent must be an Agent name.");
            result["agent"] = agent;
        }
        if (match.ContainsKey("relation"))
        {
            var relations = match["relation"] is JsonArray values
                ? values.ToArray()
                : [match["relation"]];
            if (
                relations.Length is < 1 or > 2
                || relations.Any(item => SessionWait.Text(item) is not ("parent" or "child"))
                || relations.Select(SessionWait.Text).Distinct(StringComparer.Ordinal).Count()
                    != relations.Length
            )
                throw new InvalidDataException("Invalid Session relation.");
            result["relation"] = match["relation"]!.DeepClone();
        }
        return new JsonObject { ["session"] = result };
    }

    internal const int MinApprovalTimeoutSeconds = 30;
    internal const int MaxApprovalTimeoutSeconds = 7 * 24 * 60 * 60;

    // Approval options of an ask rule: an optional deadline and the scoped WebUI identities that
    // may decide in addition to the administrator.
    private static JsonObject Approval(JsonNode? value)
    {
        if (value is not JsonObject approval)
            throw new InvalidDataException("Policy approval must be an object.");
        Fields(approval, "timeoutSeconds", "approvers");
        var result = new JsonObject();
        if (approval.ContainsKey("timeoutSeconds"))
        {
            var seconds = Number(approval["timeoutSeconds"]);
            if (
                seconds is not double number
                || number != Math.Floor(number)
                || number < MinApprovalTimeoutSeconds
                || number > MaxApprovalTimeoutSeconds
            )
                throw new InvalidDataException(
                    $"Policy approval timeoutSeconds must be an integer from {MinApprovalTimeoutSeconds} to {MaxApprovalTimeoutSeconds}."
                );
            result["timeoutSeconds"] = (long)number;
        }
        if (approval.ContainsKey("approvers"))
        {
            if (approval["approvers"] is not JsonArray list || list.Count is < 1 or > 64)
                throw new InvalidDataException(
                    "Policy approval approvers must list 1 to 64 identity IDs."
                );
            var approvers = new JsonArray();
            var seen = new HashSet<string>(StringComparer.Ordinal);
            foreach (var item in list)
            {
                if (
                    SessionWait.Text(item) is not string identity
                    || !Regex.IsMatch(identity, "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
                )
                    throw new InvalidDataException("Policy approver must be an identity ID.");
                if (seen.Add(identity))
                    approvers.Add((JsonNode?)identity);
            }
            result["approvers"] = approvers;
        }
        return result;
    }

    // Literal names a normalized selector can match. An unconstrained name can apply to
    // non-self capabilities too, so it never justifies marking a whole rule ineffective.
    private static IEnumerable<string> ExplicitNames(JsonNode tool) =>
        MatcherNames(tool is JsonObject selected ? selected["name"] : tool);

    internal static IEnumerable<string> MatcherNames(JsonNode? requested)
    {
        var names = requested switch
        {
            JsonArray list => list.Select(SessionWait.Text),
            JsonObject map => (map["oneOf"] as JsonArray ?? [])
                .Select(SessionWait.Text)
                .Prepend(SessionWait.Text(map["equals"])),
            _ => [SessionWait.Text(requested)],
        };
        return names.OfType<string>().Distinct(StringComparer.Ordinal);
    }

    private static bool SelfScoped(string name)
    {
        var declaration = OperationDeclarations.Find("builtin", name);
        return declaration is { Opaque: false, Prefix: false, Branches.Count: > 0 }
            && declaration.Name == name
            && declaration.Branches.All(branch => branch.Self is not null);
    }

    internal static ToolAuthorizationPolicy Normalize(
        JsonObject root,
        bool fromScript = false,
        IReadOnlyList<PolicyYamlNode>? sourceRules = null
    )
    {
        var previous = warnings;
        warnings = [];
        try
        {
            var policy = NormalizeCore(root, fromScript, sourceRules);
            return warnings.Count == 0
                ? policy
                : policy with
                {
                    Warnings = warnings.Distinct(StringComparer.Ordinal).ToArray(),
                };
        }
        finally
        {
            warnings = previous;
        }
    }

    internal static string ValidateHeader(JsonObject root)
    {
        if (Number(root["version"]) != 1)
            throw new InvalidDataException("Tool policy version must be 1.");
        var action = root.ContainsKey("defaultAction")
            ? SessionWait.Text(root["defaultAction"])
            : "allow";
        if (action is not ("allow" or "ask" or "deny"))
            throw new InvalidDataException("Invalid policy defaultAction.");
        return action;
    }

    // The approval options and reason of a rule of either kind.
    private static void Options(JsonObject rule, JsonObject normalized)
    {
        if (rule.ContainsKey("approval"))
            normalized["approval"] = Approval(rule["approval"]);
        if (rule.ContainsKey("reason"))
        {
            var reason =
                SessionWait.Text(rule["reason"])
                ?? throw new InvalidDataException("Policy reason must be a string.");
            if (Encoding.UTF8.GetByteCount(reason) > 1024)
                throw new InvalidDataException("Policy reason exceeds 1024 bytes.");
            if (reason.Length > 0)
                normalized["reason"] = reason;
        }
    }

    private static string RuleAction(JsonObject rule, int index, PolicyYamlNode? source)
    {
        var effect = SessionWait.Text(rule["action"]);
        if (effect is "allow" or "ask" or "deny")
            return effect;
        const string message = "Invalid policy action. Expected allow, ask or deny.";
        if (source is null)
            throw new InvalidDataException(message);
        throw ToolAuthorizationYaml.Invalid(
            $"rules[{index}].action",
            source.KeyStarts!.GetValueOrDefault("action", source.Start),
            message,
            SessionWait.Text(rule["id"])
        );
    }

    // An operation rule (a rule with `op`): the same id, enabled, action, approval and reason as
    // a version-1 rule, with operation selectors instead of tool, args and match.
    private static JsonObject OperationRule(
        JsonObject rule,
        int position,
        HashSet<string> ids,
        PolicyYamlNode? source
    )
    {
        Fields(rule, ["id", "enabled", "action", "reason", "approval", .. OperationRules.Selectors]);
        var id = rule.ContainsKey("id") ? String(rule["id"], 128) : $"rule-{position + 1}";
        if (!ids.Add(id))
            throw new InvalidDataException("Duplicate policy rule ID.");
        var enabled = !rule.ContainsKey("enabled") || Boolean(rule["enabled"]);
        var effect = RuleAction(rule, position, source);
        if (rule.ContainsKey("approval") && effect != "ask")
            throw new InvalidDataException("Policy approval options require action ask.");
        var normalized = new JsonObject { ["id"] = id, ["enabled"] = enabled };
        OperationRules.Normalize(rule, id, normalized);
        normalized["action"] = effect;
        var match = normalized["match"]!.AsObject();
        if (effect == "ask" && match.ContainsKey("externalId"))
            throw new InvalidDataException(
                "Action ask cannot select external callers; they cannot wait for approval."
            );
        if (OperationRules.NamesSecretUse(normalized) && match.ContainsKey("externalId"))
            throw new InvalidDataException("Secrets selectors cannot select external callers.");
        Options(rule, normalized);
        return normalized;
    }

    private static ToolAuthorizationPolicy NormalizeCore(
        JsonObject root,
        bool fromScript,
        IReadOnlyList<PolicyYamlNode>? sourceRules
    )
    {
        Fields(root, "version", "defaultAction", "rules", "skillRunGrants");
        var grants = SkillRunGrant.Parse(root);
        var action = ValidateHeader(root);
        var raw = root.ContainsKey("rules")
            ? root["rules"] as JsonArray
                ?? throw new InvalidDataException("Policy rules must be an array.")
            : new JsonArray();
        if (raw.Count > 256)
            throw new InvalidDataException("Policy exceeds 256 rules.");
        var rules = new JsonArray();
        var selfOnly = new List<int>();
        var ids = new HashSet<string>(StringComparer.Ordinal);
        foreach (var node in raw)
        {
            var index = rules.Count;
            try
            {
            if (node is not JsonObject rule)
                throw new InvalidDataException("Policy rule must be an object.");
            if (rule.ContainsKey("op"))
            {
                rules.Add(OperationRule(rule, index, ids, sourceRules?[index]));
                continue;
            }
            Fields(
                rule,
                "id",
                "enabled",
                "match",
                "action",
                "reason",
                "approval",
                "agent",
                "session",
                "externalId",
                "tool",
                "node",
                "secrets",
                "args",
                "path"
            );
            var shorthandKeys = new[]
            {
                "agent",
                "session",
                "externalId",
                "tool",
                "node",
                "secrets",
                "args",
                "path",
            };
            var shorthand = shorthandKeys.Any(rule.ContainsKey);
            if (shorthand && rule.ContainsKey("match"))
                throw new InvalidDataException("Cannot mix top-level selectors with match.");
            var id = rule.ContainsKey("id") ? String(rule["id"], 128) : $"rule-{rules.Count + 1}";
            if (!ids.Add(id))
                throw new InvalidDataException("Duplicate policy rule ID.");
            var enabled = !rule.ContainsKey("enabled") || Boolean(rule["enabled"]);
            var effect = RuleAction(rule, index, sourceRules?[index]);
            if (rule.ContainsKey("approval") && effect != "ask")
                throw new InvalidDataException("Policy approval options require action ask.");
            var match = new JsonObject();
            if (shorthand || rule.ContainsKey("match"))
            {
                var rawMatch = shorthand
                    ? new JsonObject(
                        rule.Where(pair => shorthandKeys.Contains(pair.Key))
                            .Select(pair => new KeyValuePair<string, JsonNode?>(
                                pair.Key,
                                pair.Value?.DeepClone()
                            ))
                    )
                    : rule["match"];
                if (rawMatch is not JsonObject source)
                    throw new InvalidDataException("Policy match must be an object.");
                Fields(
                    source,
                    "agent",
                    "session",
                    "externalId",
                    "tool",
                    "targetNode",
                    "args",
                    "path",
                    shorthand ? "node" : "targetNode",
                    shorthand ? "secrets" : "targetNode"
                );
                foreach (var key in new[] { "agent", "externalId", "targetNode" })
                    if (source.ContainsKey(key))
                        match[key] = Matcher(source[key]);
                if (source.ContainsKey("session"))
                    match[shorthand ? "sessionPattern" : "session"] = shorthand
                        ? IdentityPattern(source["session"])
                        : Matcher(source["session"]);
                if (shorthand && source.ContainsKey("node"))
                    match["node"] = NodeMatcher(source["node"]);
                if (shorthand && source.ContainsKey("secrets"))
                    match["secrets"] = SecretsMatcher(source["secrets"]);
                if (source.ContainsKey("tool"))
                    match["tool"] = Tool(source["tool"]);
                if (source.ContainsKey("path"))
                    match["path"] = PathMatcher(source["path"]);
                if (source.ContainsKey("args"))
                {
                    if (source["args"] is not JsonObject args || args.Count > 64)
                        throw new InvalidDataException(
                            "Invalid or oversized policy argument matchers."
                        );
                    var arguments = new JsonObject();
                    foreach (var pair in args)
                    {
                        if (
                            pair
                                .Key.Split('.')
                                .Any(part =>
                                    part.Length == 0
                                    || part is "__proto__" or "prototype" or "constructor"
                                )
                        )
                            throw new InvalidDataException("Unsafe dotted policy argument.");
                        arguments[pair.Key] = Argument(pair.Value);
                    }
                    var agents = arguments
                        .Where(pair => pair.Value is JsonObject agent && agent.ContainsKey("agent"))
                        .ToArray();
                    if (
                        agents.Length > 0
                        && (
                            agents.Length != 1
                            || agents[0].Key != "agentName"
                            || match["tool"] is not JsonObject agentSelector
                            || agentSelector.ContainsKey("server")
                            || SessionWait.Text(agentSelector["source"]) != "builtin"
                            || SessionWait.Text(agentSelector["name"]) != "create_session"
                        )
                    )
                        throw new InvalidDataException(
                            "Agent matcher requires agentName and exact builtin create_session selector."
                        );
                    var tasks = arguments
                        .Where(pair => pair.Value is JsonObject task && task.ContainsKey("task"))
                        .ToArray();
                    if (
                        tasks.Length > 0
                        && (
                            tasks.Length != 1
                            || tasks[0].Key != "taskId"
                            || match["tool"] is not JsonObject taskSelector
                            || taskSelector.ContainsKey("server")
                            || SessionWait.Text(taskSelector["source"]) != "builtin"
                            || SessionWait.Text(taskSelector["name"]) != "task"
                        )
                    )
                        throw new InvalidDataException(
                            "Task matcher requires taskId and exact builtin task selector."
                        );
                    var targets = arguments
                        .Where(pair =>
                            pair.Value is JsonObject target && target.ContainsKey("session")
                        )
                        .ToArray();
                    if (targets.Length > 0)
                    {
                        if (
                            targets.Length != 1
                            || match["tool"] is not JsonObject selector
                            || selector.ContainsKey("server")
                            || SessionWait.Text(selector["source"]) != "builtin"
                        )
                            throw new InvalidDataException(
                                "Session-target matcher requires an exact registered builtin selector."
                            );
                        var names = selector["name"] is JsonArray list
                            ? list.Select(SessionWait.Text).ToArray()
                            : [SessionWait.Text(selector["name"])];
                        if (
                            names.Length == 0
                            || names.Any(name => name is null || !TargetResolvers.ContainsKey(name))
                            || names.Select(name => TargetResolvers[name!]).Distinct().Count() != 1
                            || targets[0].Key != TargetResolvers[names[0]!].Argument
                        )
                            throw new InvalidDataException(
                                "Session-target tool names and argument must share one registered resolver."
                            );
                    }
                    match["args"] = arguments;
                }
            }
            if (effect is "deny" or "ask" && match["tool"] is { } named)
            {
                var names = ExplicitNames(named)
                    .Where(name => ToolAuthorizationEvaluation.ToolMatches(named, "builtin", name, null))
                    .ToArray();
                var exempt = names.Where(SelfScoped).ToArray();
                foreach (var self in exempt)
                    warnings?.Add(
                        $"rule `{id}` names builtin `{self}`, which acts only on the caller's own turn, runs or history. Rules don't apply to it, so the rule has no effect on it."
                    );
                // A name by itself may still decide a same-named Node or MCP tool.
                if (enabled && exempt.Length > 0 && exempt.Length == names.Length
                    && named is JsonObject tool && tool["source"] is { } sourceSelector
                    && !ToolAuthorizationEvaluation.Scalar(sourceSelector, AuthorizationFact.Of("node"))
                    && !ToolAuthorizationEvaluation.Scalar(sourceSelector, AuthorizationFact.Of("mcp")))
                    selfOnly.Add(index);
            }
            // An inbound external principal has no Session or approver; an ask rule naming one
            // could never be satisfied.
            if (effect == "ask" && match.ContainsKey("externalId"))
                throw new InvalidDataException(
                    "Action ask cannot select external callers; they cannot wait for approval."
                );
            // External callers never send stored secrets, so such a rule could never match.
            if (match.ContainsKey("secrets") && match.ContainsKey("externalId"))
                throw new InvalidDataException("Secrets selectors cannot select external callers.");
            var normalized = new JsonObject
            {
                ["id"] = id,
                ["enabled"] = enabled,
                ["match"] = match,
                ["action"] = effect,
            };
            Options(rule, normalized);
            rules.Add(normalized);
            }
            catch (InvalidDataException error) when (sourceRules is not null && !error.Data.Contains(typeof(ToolAuthorizationYaml.Problem)))
            {
                var source = sourceRules[index];
                throw ToolAuthorizationYaml.Invalid(
                    $"rules[{index}]",
                    source.Start,
                    error.Message,
                    source.Map?.GetValueOrDefault("id")?.Scalar?.Value
                );
            }
            catch (InvalidDataException error) when (fromScript)
            {
                var label =
                    node is JsonObject obj && SessionWait.Text(obj["id"]) is { Length: > 0 } ruleId
                        ? $" (id `{ruleId}`)"
                        : "";
                throw new InvalidDataException(
                    $"Policy script output rule[{index}]{label}: {error.Message}",
                    error
                );
            }
        }
        return new(
            new JsonObject
            {
                ["version"] = 1,
                ["defaultAction"] = action,
                ["rules"] = rules,
            }
        )
        {
            FromScript = fromScript,
            SkillRunGrants = grants,
            SourceRules = (JsonArray)raw.DeepClone(),
            SelfOnlyRules = selfOnly,
        };
    }
}

internal sealed class PolicyLoadWarnings
{
    private readonly HashSet<string> reported = new(StringComparer.Ordinal);

    // Logs each distinct warning of a loaded policy once for this policy owner.
    internal void Report(string scope, ToolAuthorizationPolicy policy)
    {
        foreach (var warning in policy.Warnings)
        {
            var line = $"Tool authorization {scope}: {warning}";
            lock (reported)
            {
                if (reported.Count >= 1024 || !reported.Add(line))
                    continue;
            }
            MainLog.Diagnostic(line);
        }
    }
}
