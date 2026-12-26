using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.Sessions;

// Session and Agent list visibility is a presentation projection of tool authorization, like the
// Node list. A listed Session or Agent may still reject a call, and a hidden one is hidden only
// because no addressing probe could pass; every use still runs the strict per-call authorization.
internal sealed partial class SessionManager
{
    private sealed record TargetProbe(
        string Name,
        string? Action,
        string Argument,
        IReadOnlySet<string> Known
    );

    private static IReadOnlySet<string> KnownArgs(params string[] keys) =>
        new HashSet<string>(keys, StringComparer.Ordinal);

    // Capabilities that read, message, assign to, stop or rename a Session admit it to a list.
    // Delivery, scheduling, self-maintenance, deletion, moves and parent changes do not.
    private static readonly TargetProbe[] SessionProbes =
    [
        new("session", "status", "sessionId", KnownArgs("action", "sessionId")),
        new("session", "update-display-name", "sessionId", KnownArgs("action", "sessionId")),
        new("view_session", null, "sessionId", KnownArgs("sessionId")),
        new("send_to_session", null, "sessionId", KnownArgs("sessionId")),
        new("recall", null, "sessionId", KnownArgs("sessionId")),
        new("get_archived_messages", null, "sessionId", KnownArgs("sessionId")),
        new("get_archived_blocks", null, "sessionId", KnownArgs("sessionId")),
        new("stop_session", null, "sessionId", KnownArgs("sessionId")),
        new("task", "create", "ownerSessionId", KnownArgs("action", "ownerSessionId")),
        new("task", "assign", "ownerSessionId", KnownArgs("action", "ownerSessionId")),
    ];

    // Actions that name an existing Agent as their object admit it to `list_agents`.
    private static readonly TargetProbe[] AgentProbes =
    [
        new("create_session", null, "agentName", KnownArgs("agentName")),
        new("create_child_session", null, "agentName", KnownArgs("agentName", "newAgent")),
        new("move_session", null, "newAgentName", KnownArgs("newAgentName")),
        new("skill", "list", "agentName", KnownArgs("action", "agentName")),
        new("skill", "load", "agentName", KnownArgs("action", "agentName")),
        new("set_agent_inherit", null, "agentName", KnownArgs("agentName")),
        new("set_agent_rules", null, "agentName", KnownArgs("agentName")),
        new("update_agent", null, "agentName", KnownArgs("agentName")),
    ];

    internal SessionListVisibility SessionVisibilityFor(SessionOwner owner, bool memoize = true) =>
        new(this, owner, memoize);

    // One caller's Session and Agent list projection over one policy snapshot. Probe results
    // depend only on a target's relation to the caller (self, parent, child, same Agent), on
    // whether a Session condition names its Agent and on which of its spellings a rule names
    // literally, so they are memoized per such class and the
    // cost does not grow with the catalog.
    internal sealed class SessionListVisibility
    {
        // Never equal to a literal in a rule; stands for any target spelling no rule names.
        private const string Unnamed = "\u0000unnamed";
        private const string OtherAgent = "\u0000other-agent";

        private readonly SessionManager manager;
        private readonly ToolVisibilityContext context;
        private readonly Lazy<bool> globalRuleWriter;
        private readonly bool memoize;
        private readonly string? callerParent;
        private readonly HashSet<string> callerAliases;
        private readonly string callerMain;
        private readonly HashSet<string> literals;
        // Canonical Session IDs and ID patterns operation rules name (targetSession.id,
        // parent.id). They compare the target's canonical ID, not a spelling.
        private readonly HashSet<string> operationIds;
        private readonly string[] operationPatterns;
        // Agents a Session condition names (`session: {agent}`): a Session of one of them is its
        // own class rather than one of "another Agent".
        private readonly HashSet<string> namedAgents;
        private readonly Dictionary<string, bool> classes = new(StringComparer.Ordinal);
        private Dictionary<string, int>? hiddenPerAgent;

        internal SessionListVisibility(SessionManager manager, SessionOwner owner, bool memoize)
        {
            this.manager = manager;
            this.memoize = memoize;
            context = manager.VisibilityFor(owner);
            globalRuleWriter = new(() =>
            {
                var writer = manager.AuthorizationRequest(owner, "builtin", "set_config", null, new(), []);
                var write = ToolAuthorizationEvaluation.GlobalRuleOperation();
                var read = manager.GlobalRuleReadOperation();
                return context.Policies.All(policy =>
                    ToolAuthorizationEvaluation.GlobalRuleWrite(policy, writer, write).Effect != ToolAuthorizationEffect.Deny
                    && ToolAuthorizationEvaluation.GlobalRuleRead(policy, writer, read).Effect != ToolAuthorizationEffect.Deny);
            });
            var row = manager.Catalog.Get(owner.Id);
            callerParent = manager.AuthorizationParent(row);
            callerAliases = Strings(row?["aliases"]).ToHashSet(StringComparer.Ordinal);
            callerMain = SessionIdentity.Build(owner.Agent, "main");
            // Reading the policies here makes an unavailable global policy fail the list.
            literals = Literals(context.Policies);
            (operationIds, operationPatterns) = OperationIds(context.Policies);
            literals.UnionWith(operationIds);
            namedAgents = NamedAgents(context.Policies);
        }

        private static HashSet<string> NamedAgents(IEnumerable<ToolAuthorizationPolicy> policies)
        {
            var result = new HashSet<string>(StringComparer.Ordinal);
            foreach (var policy in policies)
            foreach (var rule in policy.Value["rules"]!.AsArray().OfType<JsonObject>())
            foreach (
                var selector in new[]
                {
                    rule["match"]?["args"]?["sessionId"],
                    rule["match"]?["args"]?["ownerSessionId"],
                    rule["resources"]?["targetSession"],
                    rule["resources"]?["parent"],
                }
            )
                if (SessionWait.Text((selector as JsonObject)?["session"]?["agent"]) is { } agent)
                    result.Add(agent);
            return result;
        }

        // The Agent a class of rows stands for: the caller's, one a rule names, or any other.
        private string AgentClass(string? agent) =>
            agent == Agent ? Agent
            : agent is not null && namedAgents.Contains(agent) ? agent
            : OtherAgent;

        // With an operation ID pattern, the Sessions outside the explicit set are not one class:
        // lists scan their scope and count each row.
        private bool Patterned => operationPatterns.Length > 0;

        private static (HashSet<string> Ids, string[] Patterns) OperationIds(
            IEnumerable<ToolAuthorizationPolicy> policies
        )
        {
            var ids = new HashSet<string>(StringComparer.Ordinal);
            var patterns = new HashSet<string>(StringComparer.Ordinal);
            foreach (var policy in policies)
            foreach (var rule in policy.Value["rules"]!.AsArray().OfType<JsonObject>())
            {
                if (!OperationRules.IsOperationRule(rule))
                    continue;
                foreach (var key in new[] { "targetSession", "parent" })
                {
                    var selector = rule["resources"]?[key]?["id"];
                    var values = selector is JsonArray list
                        ? list.Select(SessionWait.Text)
                        : [SessionWait.Text(selector)];
                    foreach (var value in values.OfType<string>())
                        (value.Contains('*') ? patterns : ids).Add(value);
                }
            }
            return (ids, patterns.Order(StringComparer.Ordinal).ToArray());
        }

        // The operation patterns a canonical ID matches; the class of a Session they name.
        private string[] PatternsOf(string id) =>
            operationPatterns
                .Where(pattern => ToolAuthorizationEvaluation.Pattern(pattern, id))
                .ToArray();

        internal string Caller => context.Session;
        internal string Agent => context.Agent;

        // Number of single-probe policy evaluations, for cost checks.
        internal int Evaluations { get; private set; }

        private static IEnumerable<string> Strings(JsonNode? node) =>
            node is JsonArray list ? list.Select(SessionWait.Text).OfType<string>() : [];

        // Every literal a rule compares a Session target argument with. Other matcher shapes
        // (relationship, existence) behave alike for every spelling no rule names.
        private static HashSet<string> Literals(IEnumerable<ToolAuthorizationPolicy> policies)
        {
            var result = new HashSet<string>(StringComparer.Ordinal);
            void Add(JsonNode? value)
            {
                if (value is JsonArray list)
                    foreach (var item in list)
                        Add(item);
                else if (SessionWait.Text(value) is string text)
                    result.Add(text);
            }
            foreach (var policy in policies)
            foreach (var rule in policy.Value["rules"]!.AsArray().OfType<JsonObject>())
            {
                if (rule["match"]?["args"] is not JsonObject args)
                    continue;
                foreach (var key in new[] { "sessionId", "ownerSessionId" })
                {
                    var matcher = args[key];
                    if (matcher is JsonObject map)
                    {
                        Add(map["equals"]);
                        Add(map["oneOf"]);
                    }
                    else
                        Add(matcher);
                }
            }
            return result;
        }

        private bool Probe(
            TargetProbe probe,
            string value,
            AuthorizationTarget? target,
            string? sourceParent
        )
        {
            if (context.ExternalRuntime && !ExternalRuntimeToolSupport.Visible("builtin", probe.Name))
                return false;
            var args = new JsonObject();
            if (probe.Action is not null)
                args["action"] = probe.Action;
            args[probe.Argument] = value;
            Evaluations++;
            return manager.VisibleRequest(
                context,
                "builtin",
                probe.Name,
                null,
                args,
                "master",
                null,
                unknownNode: false,
                unknownNodeTargets: false,
                probe.Known,
                target,
                sourceParent
            );
        }

        // Whether any addressing probe might be allowed for one of the target's spellings. The
        // `<parent>` and `<main>` references are spellings only for send_to_session.
        private bool Addressable(
            AuthorizationTarget target,
            IReadOnlyList<string> spellings,
            IReadOnlyList<string> references
        ) =>
            SessionProbes.Any(probe =>
                spellings
                    .Concat(probe.Name == "send_to_session" ? references : [])
                    .Any(value => Probe(probe, value, target, callerParent))
            );

        private bool Child(string? rawParent) =>
            rawParent is not null
            && (
                rawParent == Caller
                || callerAliases.Contains(rawParent)
                    && SessionCatalog.Text(manager.Catalog.Resolve(rawParent)["sessionId"])
                        == Caller
            );

        // Whether a catalog or presentation row is listed for the caller.
        internal bool Admits(JsonObject row)
        {
            var id = SessionCatalog.Text(row["id"]);
            if (id is null)
                return false;
            if (id == Caller)
                return true;
            var parent = callerParent is not null && id == callerParent;
            var references = new List<string>();
            if (parent && literals.Contains("<parent>"))
                references.Add("<parent>");
            if (id == callerMain && literals.Contains("<main>"))
                references.Add("<main>");
            var forms = Strings(row["aliases"]).Prepend(id).Distinct(StringComparer.Ordinal);
            if (!memoize)
            {
                var exact = manager.AuthorizationTarget(id);
                return exact is not null && Addressable(exact, forms.ToArray(), references);
            }
            var agent = SessionCatalog.Text(row["agent"]);
            var named = forms.Where(literals.Contains).Order(StringComparer.Ordinal).ToArray();
            // Operation rules compare the canonical ID: a named or pattern-matched one is part of
            // the class and its representative.
            var patterns = PatternsOf(id);
            var canonical =
                operationIds.Contains(id) || !patterns.SequenceEqual(PatternsOf(Unnamed))
                    ? id
                    : null;
            return Class(
                parent,
                Child(SessionCatalog.Text(row["parentSessionId"])),
                AgentClass(agent),
                named,
                unnamed: forms.Any(form => !literals.Contains(form)),
                references,
                canonical
            );
        }

        private bool Class(
            bool parent,
            bool child,
            string agentClass,
            IReadOnlyList<string> named,
            bool unnamed,
            IReadOnlyList<string> references,
            string? canonical = null
        )
        {
            var key = string.Join(
                '\u0001',
                new[] { parent ? "p" : "-", child ? "c" : "-", agentClass }
                    .Concat(unnamed ? ["*"] : [])
                    .Concat(named)
                    .Append("\u0002")
                    .Concat(references)
                    .Append("\u0003")
                    .Concat(
                        canonical is null ? []
                        : operationIds.Contains(canonical) ? [canonical]
                        : PatternsOf(canonical)
                    )
            );
            if (classes.TryGetValue(key, out var known))
                return known;
            var target = new AuthorizationTarget(
                parent ? callerParent! : canonical ?? Unnamed,
                agentClass,
                child ? Caller : null
            );
            var spellings = named.Concat(unnamed ? [Unnamed] : []).ToArray();
            return classes[key] = Addressable(target, spellings, references);
        }

        private bool UnrelatedVisible(string agentClass) =>
            Class(false, false, agentClass, [], unnamed: true, []);

        // The Agent classes of a list scope: every class, or the one of its Agent.
        private IEnumerable<string> AgentClasses(string? scopeAgent) =>
            scopeAgent is null
                ? [Agent, OtherAgent, .. namedAgents.Where(agent => agent != Agent).Order(StringComparer.Ordinal)]
                : [AgentClass(scopeAgent)];

        // True when some Session outside the explicit set (self, parent, children and Sessions a
        // rule names) might be listed, so the whole scope must be scanned.
        internal bool Broad(string? scopeAgent, bool? sameAgent = null) =>
            Patterned
            || AgentClasses(scopeAgent)
                .Where(value => sameAgent is null || (value == Agent) == sameAgent)
                .Any(UnrelatedVisible);

        // True when every Session in scope is listed, so the unfiltered indexed page applies.
        internal bool Covers(string? scopeAgent)
        {
            if (Patterned)
                return false;
            foreach (var agentClass in AgentClasses(scopeAgent))
                if (
                    !UnrelatedVisible(agentClass)
                    || !Class(false, true, agentClass, [], unnamed: true, [])
                )
                    return false;
            return ExplicitRows()
                .Where(row => scopeAgent is null || SessionCatalog.Text(row["agent"]) == scopeAgent)
                .All(Admits);
        }

        private string[]? explicitIds;

        // The only Sessions that can be listed when the unrelated classes are hidden: the caller,
        // its parent and children, and every Session a rule names by ID, alias or reference.
        internal string[] ExplicitIds()
        {
            if (explicitIds is not null)
                return explicitIds;
            var ids = new HashSet<string>(StringComparer.Ordinal) { Caller };
            if (callerParent is not null)
                ids.Add(callerParent);
            var children = manager.Catalog.Count(parent: Caller);
            foreach (
                var row in manager.Catalog.OffsetPage(
                    (int)Math.Min(children + 1, int.MaxValue),
                    0,
                    parent: Caller
                )
            )
                if (SessionCatalog.Text(row["id"]) is string child)
                    ids.Add(child);
            foreach (var literal in literals)
            {
                var resolved = literal switch
                {
                    "<parent>" => callerParent,
                    "<main>" => callerMain,
                    _ => SessionCatalog.Text(manager.Catalog.Resolve(literal)["sessionId"]),
                };
                if (resolved is not null)
                    ids.Add(resolved);
            }
            return explicitIds = ids.ToArray();
        }

        private JsonObject[]? explicitRows;

        // Catalog rows of the explicit set, plus children not yet persisted.
        private JsonObject[] ExplicitRows()
        {
            if (explicitRows is not null)
                return explicitRows;
            var rows = new Dictionary<string, JsonObject>(StringComparer.Ordinal);
            foreach (var chunk in ExplicitIds().Chunk(200))
            foreach (var row in manager.Catalog.GetMany(chunk))
                rows[SessionCatalog.Text(row["id"])!] = row;
            foreach (var local in manager.LocalProjections())
                if (
                    SessionCatalog.Text(local["id"]) is string id
                    && !rows.ContainsKey(id)
                    && Child(SessionCatalog.Text(local["parentSessionId"]))
                    && manager.Catalog.Get(id) is null
                )
                    rows[id] = local;
            return explicitRows = rows.Values.ToArray();
        }

        // Listed Sessions of one Agent, given its full Session count. Sessions outside the explicit
        // set all share the Agent's unrelated class.
        internal int ListedCount(string agent, int total)
        {
            hiddenPerAgent ??= ExplicitRows()
                .GroupBy(row => SessionCatalog.Text(row["agent"]) ?? "")
                .ToDictionary(
                    group => group.Key,
                    group => group.Count(row => !Admits(row)),
                    StringComparer.Ordinal
                );
            if (Patterned)
                return manager.Catalog.OffsetPage(int.MaxValue, 0, agent: agent).Count(Admits);
            if (UnrelatedVisible(AgentClass(agent)))
                return Math.Max(0, total - hiddenPerAgent.GetValueOrDefault(agent));
            return ExplicitRows()
                .Count(row => SessionCatalog.Text(row["agent"]) == agent && Admits(row));
        }

        // Whether an Agent-targeted action might be allowed on the Agent, with the structural
        // creator-chain limits the actions themselves apply.
        internal bool AgentAddressable(string agent)
        {
            bool Structural(string name)
            {
                try
                {
                    return name switch
                    {
                        "create_session" or "create_child_session" or "move_session" =>
                            manager.agents.SessionTargetAllowed(Agent, agent),
                        "set_agent_rules" => Agent == agent || manager.agents.StrictCreatorAncestor(Agent, agent)
                            || globalRuleWriter.Value,
                        _ => true,
                    };
                }
                catch (InvalidDataException)
                {
                    return false;
                }
            }
            return AgentProbes.Any(probe =>
                Structural(probe.Name) && Probe(probe, agent, null, callerParent)
            );
        }
    }
}
