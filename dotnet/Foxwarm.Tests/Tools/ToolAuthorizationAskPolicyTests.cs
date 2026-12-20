using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

// Grammar and evaluation of the ask action. Effects of an approval request are covered by the
// approval gate tests.
public sealed class ToolAuthorizationAskPolicyTests
{

    private static ToolAuthorizationPolicy Yaml(string text) =>
        ToolAuthorizationYaml.Parse(Encoding.UTF8.GetBytes(text));

    [Fact]
    public void Syntax_errors_report_the_parsers_one_based_position()
    {
        var error = Assert.Throws<InvalidDataException>(() => Yaml("version: 1\nx: ]\n"));
        Assert.Equal("Invalid tool policy YAML at line 2, column 4.", error.Message);
        Assert.Equal((2, 4), YamlSyntaxError.Position(error));
    }

    private static ToolAuthorizationRequest Request(
        string source = "node",
        string name = "exec",
        string principal = "internal",
        JsonObject? args = null,
        IReadOnlyList<string>? nodeTargets = null
    ) =>
        new(
            source,
            name,
            null,
            args ?? new JsonObject(),
            [],
            principal == "internal" ? "alpha" : null,
            principal == "internal" ? "alpha/main" : null,
            "master",
            "/synthetic",
            "/synthetic/alpha",
            "/synthetic/alpha/memory",
            Principal: principal,
            ExternalId: principal == "external" ? "remote" : null,
            NodeTargets: nodeTargets
        );

    [Fact]
    public void First_match_decides_and_external_principals_are_never_asked()
    {
        var policy = Yaml(
            """
            version: 1
            defaultAction: deny
            rules:
              - id: read-ok
                action: allow
                tool: {source: node, name: read}
              - id: confirm-all
                action: ask
              - id: never-reached
                action: allow
                tool: {source: node, name: exec}
            """
        );
        var read = ToolAuthorizationEvaluation.Evaluate(policy, Request(name: "read"));
        Assert.Equal(ToolAuthorizationEffect.Allow, read.Effect);
        var exec = ToolAuthorizationEvaluation.Evaluate(policy, Request());
        Assert.Equal(ToolAuthorizationEffect.Ask, exec.Effect);
        Assert.False(exec.Allowed);
        Assert.Equal("confirm-all", exec.Rule!["id"]!.GetValue<string>());

        // An identity-neutral ask rule denies an external caller in its first-match position.
        var external = ToolAuthorizationEvaluation.Evaluate(policy, Request(principal: "external"));
        Assert.Equal(ToolAuthorizationEffect.Deny, external.Effect);
        Assert.Equal("confirm-all", external.Rule!["id"]!.GetValue<string>());

        var askDefault = Yaml("version: 1\ndefaultAction: ask");
        Assert.Equal(
            ToolAuthorizationEffect.Ask,
            ToolAuthorizationEvaluation.Evaluate(askDefault, Request()).Effect
        );
        Assert.Equal(
            ToolAuthorizationEffect.Deny,
            ToolAuthorizationEvaluation.Evaluate(askDefault, Request(principal: "external")).Effect
        );
    }

    [Fact]
    public void Layers_combine_deny_over_ask_over_allow_and_intersect_approval_options()
    {
        var request = Request();
        AuthorizationLayerDecision Layer(string? agent, string action, string? approval = null)
        {
            var policy = Yaml(
                $"version: 1\nrules: [{{id: {action}-{agent ?? "global"}, action: {action}{(approval is null ? "" : ", approval: " + approval)}}}]"
            );
            return new(agent, policy, ToolAuthorizationEvaluation.Evaluate(policy, request));
        }
        var asking = new AuthorizationAssessment(
            request,
            [
                Layer(null, "ask", "{timeoutSeconds: 600, approvers: [a, b]}"),
                Layer("alpha", "allow"),
                Layer("beta", "ask", "{timeoutSeconds: 120, approvers: [b, c]}"),
            ]
        );
        Assert.Equal(ToolAuthorizationEffect.Ask, asking.Effect);
        Assert.Null(asking.Denied);
        Assert.Equal(2, asking.Asking.Count);
        Assert.Equal(120, asking.Approval.TimeoutSeconds);
        Assert.Equal(["b"], asking.Approval.Approvers);

        // A layer without approvers admits only the administrator.
        var adminOnly = new AuthorizationAssessment(
            request,
            [Layer(null, "ask", "{approvers: [a]}"), Layer("alpha", "ask")]
        );
        Assert.Empty(adminOnly.Approval.Approvers);
        Assert.Null(adminOnly.Approval.TimeoutSeconds);

        var denied = new AuthorizationAssessment(
            request,
            [Layer(null, "ask"), Layer("alpha", "deny")]
        );
        Assert.Equal(ToolAuthorizationEffect.Deny, denied.Effect);
        Assert.Equal("alpha", denied.Denied!.Layer);

        var allowed = new AuthorizationAssessment(
            request,
            [Layer(null, "allow"), Layer("alpha", "allow")]
        );
        Assert.Equal(ToolAuthorizationEffect.Allow, allowed.Effect);
    }
}
