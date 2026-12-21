using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

// Operation rules (operation authorization phase 3): grammar, the two-domain evaluator, first
// match among mixed rules, secret composition and fallbacks, approval options, external
// principals and unresolved operations. Pure evaluator tests over synthetic requests.
public sealed partial class OperationRulesTests
{
    private static ToolAuthorizationPolicy Yaml(string text) =>
        ToolAuthorizationYaml.Parse(Encoding.UTF8.GetBytes("version: 1\n" + text));

    private static JsonObject Obj(string value) => JsonNode.Parse(value)!.AsObject();

    private static ToolAuthorizationRequest Request(
        string source,
        string name,
        string args = "{}",
        string principal = "internal",
        IReadOnlyList<string>? secrets = null,
        IReadOnlyList<string>? owned = null,
        IReadOnlyList<AuthorizationPath>? paths = null,
        string? targetNode = "master",
        AuthorizationTarget? target = null
    ) =>
        new(
            source,
            name,
            null,
            Obj(args),
            paths ?? [],
            principal == "internal" ? "alpha" : null,
            principal == "internal" ? "alpha-main" : null,
            targetNode,
            "/synthetic",
            "/synthetic/alpha",
            "/synthetic/alpha/memory",
            SessionTarget: target,
            Principal: principal,
            ExternalId: principal == "external" ? "remote" : null,
            NodeTargets: targetNode is null ? null : [targetNode],
            CurrentNode: "master",
            Secrets: secrets,
            OwnedSecrets: owned
        );

    private static AuthorizationDecision Decide(ToolAuthorizationPolicy policy, ToolAuthorizationRequest request) =>
        ToolAuthorizationEvaluation.Evaluate(policy, request);

    private static string? RuleId(AuthorizationDecision decision) =>
        decision.Rule?["id"]?.GetValue<string>();

    [Theory]
    [InlineData("{tool: {source: node, name: exec}, args: {command: pwd}, action: deny}")]
    [InlineData("{tool: {source: node, name: exec}, args: {command: pwd}, action: ask}")]
    [InlineData("{op: env.exec, path: {within: /project}, action: deny}")]
    [InlineData("{op: env.exec, path: {within: /project}, action: ask}")]
    public void Terminal_rejects_possible_restrictions_that_leave_secret_fallback_unchanged(string rule)
    {
        var request = Request("node", "exec");
        const string grant = "{op: env.exec, node: {current: true}, action: allow}";
        var before = Yaml($"defaultAction: deny\nrules:\n- {rule}\n- {grant}\n");
        var after = Yaml($"defaultAction: deny\nrules:\n- {grant}\n- {rule}\n");
        Assert.False(ToolAuthorizationEvaluation.AllowsFreeExec(before, request));
        Assert.True(ToolAuthorizationEvaluation.AllowsFreeExec(after, request));
        Assert.Equal(ToolAuthorizationEffect.Allow,
            ToolAuthorizationEvaluation.EvaluateUnrestrictedMasterExec(before, request).Effect);
    }

    [Fact]
    public void Terminal_evaluates_the_current_node_and_the_ordinary_default()
    {
        var request = Request("node", "exec") with { CurrentNode = "studio" };
        const string rules = "rules:\n- {op: env.exec, node: {exact: master}, action: deny}\n"
            + "- {op: env.exec, path: {within: /project}, action: allow}\n";
        Assert.True(ToolAuthorizationEvaluation.AllowsFreeExec(Yaml("defaultAction: allow\n" + rules), request));
        Assert.False(ToolAuthorizationEvaluation.AllowsFreeExec(Yaml("defaultAction: deny\n" + rules), request));
        Assert.False(ToolAuthorizationEvaluation.AllowsFreeExec(Yaml(rules), request with { CurrentNode = "master" }));
    }

    [Fact]
    public void Op_rules_parse_beside_version1_rules_and_validate_against_declarations()
    {
        var policy = Yaml(
            """
            rules:
            - {id: no-select, op: node.select, action: deny}
            - {id: reads, op: [env.read], node: {exact: master}, path: {within: "${workspace}"}, action: allow}
            - {id: v1, tool: {source: builtin, name: node}, action: allow}
            - {id: secrets, op: secret.use, secret: {anyOf: [api-*]}, action: allow}
            - {id: family, op: "session.*", targetSession: {session: {self: true}}, action: allow}
            """
        );
        Assert.True(policy.HasOperationRules);
        Assert.False(Yaml("rules:\n- {id: v1, tool: {source: builtin, name: node}, action: deny}\n").HasOperationRules);
        var rules = policy.Value["rules"]!.AsArray();
        Assert.Equal("""["node.select"]""", rules[0]!["op"]!.ToJsonString());
        Assert.Equal("master", rules[1]!["resources"]!["node"]!["exact"]!.GetValue<string>());

        foreach (
            var (text, message) in new[]
            {
                ("- {op: node.teleport, action: deny}", "unknown operation `node.teleport`"),
                ("- {op: node.select, path: {within: /x}, action: deny}", "operation `node.select` has no `path` resource"),
                ("- {op: [secret.use, env.read], action: deny}", "`secret.use` must be the only operation"),
                ("- {op: node.lifecycle, with: {kind: x}, action: deny}", "has no `with.kind` attribute"),
                ("- {op: \"task.*\", path: {within: /x}, action: deny}", "no operation of `task.*` declares every selector"),
                ("- {op: node.select, tool: {source: builtin}, action: deny}", "Unsupported policy field `tool`"),
                ("- {op: node.select, externalId: remote, action: ask}", "cannot select external callers"),
                ("- {op: secret.use, externalId: remote, action: deny}", "Secrets selectors cannot select external callers"),
                ("- {op: node.select, action: allow, approval: {timeoutSeconds: 60}}", "approval options require action ask"),
            }
        )
        {
            var error = Assert.Throws<InvalidDataException>(() => Yaml("rules:\n" + text + "\n"));
            Assert.Contains(message, error.Message);
        }
        // Agent-local layers are JSON; a version-1 selector on an op rule is an unsupported field.
        Assert.Contains(
            "Unsupported policy field",
            Assert.Throws<InvalidDataException>(() =>
                AgentRulePolicy.Parse(JsonNode.Parse("""[{"op":"node.select","tool":"node","action":"deny"}]"""))
            ).Message
        );
    }

    [Theory]
    [InlineData("actoin: ask", "actoin", "action", 5)]
    [InlineData("tool: {naem: exec}", "tool.naem", "source, server, name", 12)]
    [InlineData("approval: {timeout: 30}", "approval.timeout", "timeoutSeconds, approvers", 16)]
    public void Unknown_policy_field_reports_the_rule_path_allowed_keys_and_source_position(
        string field, string path, string allowed, int column
    )
    {
        var error = Assert.Throws<InvalidDataException>(() =>
            Yaml($"rules:\n  - action: deny\n  - id: bad-rule\n    {field}\n")
        );
        Assert.Contains($"rules[1].{path}", error.Message);
        Assert.Contains("bad-rule", error.Message);
        Assert.Contains(allowed, error.Message);
        Assert.Contains($"line 5, column {column}", error.Message);
    }

    [Theory]
    [InlineData("tool", "exec")]
    [InlineData("op", "env.exec")]
    public void Unknown_agent_and_generated_fields_take_precedence_over_a_missing_action(
        string selector, string name
    )
    {
        var rules = new JsonArray(new JsonObject { [selector] = name, ["actoin"] = "deny" });
        var local = Assert.Throws<InvalidDataException>(() => AgentRulePolicy.Parse(rules));
        Assert.Contains("Unsupported policy field", local.Message);
        var output = Assert.Throws<InvalidDataException>(() => ToolAuthorizationPolicy.Normalize(
            new JsonObject { ["version"] = 1, ["rules"] = rules.DeepClone() }, fromScript: true
        ));
        Assert.Contains("Policy script output rule[0]: Unsupported policy field", output.Message);
    }

    [Theory]
    [InlineData("id: duplicate\n    action: ask\n    action: deny", "action", 6, 5)]
    [InlineData("tool: {name: exec, name: write}\n    id: duplicate", "tool.name", 4, 24)]
    public void Duplicate_policy_key_names_the_enclosing_rule_even_when_id_comes_last(
        string rule, string path, int line, int column
    )
    {
        var error = Assert.Throws<InvalidDataException>(() =>
            Yaml($"rules:\n  - action: allow\n  - {rule}\n")
        );
        var problem = Assert.IsType<ToolAuthorizationYaml.Problem>(error.Data[typeof(ToolAuthorizationYaml.Problem)]);
        Assert.Equal($"rules[1].{path}", problem.Path);
        Assert.Equal("duplicate", problem.RuleId);
        Assert.Equal(line, problem.Start.Line);
        Assert.Equal(column, problem.Start.Column);
    }

    [Fact]
    public void Incorrect_policy_action_points_at_the_key_in_an_unnamed_rule()
    {
        var error = Assert.Throws<InvalidDataException>(() =>
            Yaml("rules:\n  - op: env.exec\n    action: block\n")
        );
        Assert.Contains("rules[0].action", error.Message);
        Assert.Contains("line 4, column 5", error.Message);
    }

    [Fact]
    public void Only_wholly_self_scoped_builtin_restrictions_are_flagged_as_ineffective()
    {
        var policy = Yaml(
            """
            rules:
            - {id: mixed, tool: {source: builtin, name: [wait, run_script]}, action: deny}
            - {id: own, tool: {source: builtin, name: {oneOf: [wait, submit_compact_plan]}}, action: ask}
            - {id: any-source, tool: wait, action: deny}
            - {id: script, tool: {source: builtin, name: run_script}, action: deny}
            - {id: other, tool: {source: [builtin, mcp], name: wait}, action: ask}
            """
        );
        Assert.Equal([1], policy.SelfOnlyRules);
        Assert.Contains(policy.Warnings, warning => warning.Contains("`own`"));
        Assert.DoesNotContain(policy.Warnings, warning => warning.Contains("`script`"));
    }

    [Fact]
    public void Policy_diagnostics_follow_merged_keys()
    {
        var error = Assert.Throws<InvalidDataException>(() => Yaml(
            "rules:\n  - action: ask\n    args: &args {mode: safe}\n  - tool: {<<: *args}\n    action: deny\n"
        ));
        Assert.Contains("rules[1].tool.mode", error.Message);
        Assert.Contains("line 4, column 18", error.Message);
    }

    [Fact]
    public void Mixed_rules_are_first_match_never_deny_wins()
    {
        var request = Request("builtin", "node", """{"action":"select","nodeId":"master"}""");
        // A broad version-1 allow above an op deny wins; the deny is reported unreached.
        var allowFirst = Yaml(
            "rules:\n- {id: v1-allow, tool: {source: builtin, name: node}, action: allow}\n- {id: op-deny, op: node.select, action: deny}\n"
        );
        var decision = Decide(allowFirst, request);
        Assert.Equal(ToolAuthorizationEffect.Allow, decision.Effect);
        var only = Assert.Single(decision.Operations!);
        Assert.Equal("v1-allow", only.Rule!["id"]!.GetValue<string>());
        Assert.Equal("op-deny", Assert.Single(only.Unreached)["id"]!.GetValue<string>());
        // The op deny placed first wins.
        var denyFirst = Yaml(
            "rules:\n- {id: op-deny, op: node.select, action: deny}\n- {id: v1-allow, tool: {source: builtin, name: node}, action: allow}\n"
        );
        Assert.Equal("op-deny", RuleId(Decide(denyFirst, request)));
        // An op allow below a terminal deny grants nothing.
        var terminal = Yaml(
            "defaultAction: allow\nrules:\n- {id: all, action: deny}\n- {id: op-allow, op: node.select, action: allow}\n"
        );
        Assert.Equal("all", RuleId(Decide(terminal, request)));
    }

    [Fact]
    public void Secret_domain_keeps_whole_set_version1_matching_and_composes_op_grants_per_name()
    {
        var exec = Request("node", "exec", """{"command":"true"}""", secrets: ["api-a", "api-b"], owned: []);
        // Two single-name op allows together allow a call that uses both names.
        var perName = Yaml(
            "defaultAction: deny\nrules:\n- {id: exec, tool: {source: node, name: exec}, action: allow}\n- {id: a, op: secret.use, secret: {anyOf: api-a}, action: allow}\n- {id: b, op: secret.use, secret: {anyOf: api-b}, action: allow}\n"
        );
        var decision = Decide(perName, exec);
        Assert.Equal(ToolAuthorizationEffect.Allow, decision.Effect);
        Assert.Equal(["a", "b"], decision.SecretNames!.Select(item => item.Rule!["id"]!.GetValue<string>()));
        // A version-1 secrets allow must cover the original complete set: one name is not enough,
        // so the unmatched name falls to the unrestricted master exec fallback (here: default deny).
        var wholeSet = Yaml(
            "defaultAction: deny\nrules:\n- {id: exec, tool: {source: node, name: exec}, args: {command: {equals: \"true\"}}, action: allow}\n- {id: v1-a, tool: {source: node, name: exec}, secrets: {anyOf: api-a}, action: allow}\n- {id: b, op: secret.use, secret: {anyOf: api-b}, action: allow}\n"
        );
        decision = Decide(wholeSet, exec);
        var names = decision.SecretNames!.ToDictionary(item => item.Name);
        Assert.NotNull(names["api-a"].Fallback);
        Assert.Equal(ToolAuthorizationEffect.Deny, names["api-a"].Effect);
        Assert.Equal("b", names["api-b"].Rule!["id"]!.GetValue<string>());
        Assert.Equal(ToolAuthorizationEffect.Deny, decision.Effect);
        // A version-1 secrets rule matching the whole set decides every name without an earlier
        // winner.
        var v1Covers = Yaml(
            "defaultAction: deny\nrules:\n- {id: exec, tool: {source: node, name: exec}, args: {command: {equals: \"true\"}}, action: allow}\n- {id: a, op: secret.use, secret: {anyOf: api-a}, action: ask}\n- {id: v1-all, tool: {source: node, name: exec}, secrets: {anyOf: \"api-*\"}, action: allow}\n"
        );
        decision = Decide(v1Covers, exec);
        names = decision.SecretNames!.ToDictionary(item => item.Name);
        Assert.Equal("a", names["api-a"].Rule!["id"]!.GetValue<string>());
        Assert.Equal("v1-all", names["api-b"].Rule!["id"]!.GetValue<string>());
        Assert.Equal(ToolAuthorizationEffect.Ask, decision.Effect);
        // Patterns never include secret.use.
        var star = Yaml("defaultAction: deny\nrules:\n- {id: exec, tool: {source: node, name: exec}, args: {command: {equals: \"true\"}}, action: allow}\n- {id: star, op: \"*\", node: {exact: other}, action: allow}\n");
        Assert.All(Decide(star, exec).SecretNames!, item => Assert.Null(item.Rule));
    }

    [Fact]
    public void Sharing_requires_an_unconditional_cross_session_grant_through_every_layer()
    {
        bool Warn(params ToolAuthorizationPolicy[] layers) =>
            ToolAuthorizationEvaluation.UnrestrictedSessionAccess(layers, Request("node", "exec", targetNode: null));
        var open = Yaml("rules: []");
        var viewOnly = Yaml("defaultAction: deny\nrules:\n- {op: session.view, action: allow}");
        var sendOnly = Yaml("defaultAction: deny\nrules:\n- {tool: send_to_session, action: allow}");
        Assert.True(Warn(open));
        Assert.True(Warn(open, sendOnly));
        Assert.False(Warn(viewOnly, sendOnly));
        Assert.False(Warn(open, Yaml("""
            rules:
            - {op: session.view, targetSession: {session: {self: true}}, action: allow}
            - {tool: recall, args: {sessionId: {equals: alpha-main}}, action: allow}
            - {op: session.send, action: deny}
            """)));
        Assert.True(Warn(Yaml("defaultAction: deny\nrules:\n- {op: history.read, action: allow}")));
    }

    [Fact]
    public void Unresolved_resources_never_reach_an_allow_they_cannot_decide()
    {
        // The Session target does not exist: a rule testing it cannot decide, and no default
        // allow is reached.
        var policy = Yaml("rules:\n- {id: own, op: session.view, targetSession: {session: {self: true}}, action: allow}\n");
        var decision = Decide(policy, Request("builtin", "view_session", """{"sessionId":"ghost"}"""));
        Assert.Equal(ToolAuthorizationEffect.Deny, decision.Effect);
        Assert.NotNull(decision.Unresolved);
        Assert.Equal("own", decision.Unresolved!.Rule!["id"]!.GetValue<string>());
        // A rule that does not test the unknown resource still decides.
        var plain = Yaml("rules:\n- {id: views, op: session.view, action: allow}\n");
        Assert.Equal(ToolAuthorizationEffect.Allow, Decide(plain, Request("builtin", "view_session", """{"sessionId":"ghost"}""")).Effect);
        // A version-1 rule decides the whole call as before.
        var whole = Yaml("rules:\n- {id: v1, tool: {source: builtin, name: view_session}, action: allow}\n- {id: marker, op: node.list, action: deny}\n");
        Assert.Equal(ToolAuthorizationEffect.Allow, Decide(whole, Request("builtin", "view_session", """{"sessionId":"ghost"}""")).Effect);
        // A capability without a branch for its action is underivable and rejected.
        var node = Decide(plain, Request("builtin", "node", """{"action":"teleport"}"""));
        Assert.Equal(ToolAuthorizationEffect.Deny, node.Effect);
        Assert.NotNull(node.Unresolved!.Operation.Underivable);
        // Version-1-only policies never reject for unresolved resources.
        var version1 = Yaml("rules: []\n");
        Assert.Equal(ToolAuthorizationEffect.Allow, Decide(version1, Request("builtin", "node", """{"action":"teleport"}""")).Effect);
    }
}
