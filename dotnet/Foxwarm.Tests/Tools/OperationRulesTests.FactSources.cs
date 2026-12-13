using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

// Every declared operation resource has a fact source, and visibility never treats a value the
// caller has not stated as known (operation authorization phase 3).
public sealed partial class OperationRulesTests
{
    [Fact]
    public void Every_declared_operation_resource_has_a_fact_source()
    {
        var missing = new List<string>();
        foreach (var declaration in OperationDeclarations.Capabilities)
        foreach (var branch in declaration.Branches)
        foreach (var template in branch.Operations)
        foreach (var (key, expression) in template.Resources.Concat(template.With))
            if (OperationPlan.FactSource(declaration, branch, expression) is null)
                missing.Add($"{declaration.Capability} {branch.Name} {template.Op} {key}={expression}");
        Assert.Empty(missing);
    }
}
