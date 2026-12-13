using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Tools;
using static Foxwarm.Tests.OperationEffectConformance;

namespace Foxwarm.Tests;

// Differential conformance (OperationEffectConformance) for secret and MCP configuration writers,
// in the fixture that opens a secret store.
public sealed partial class AgentRulesTreeTests
{
    private static readonly Dictionary<
        string,
        Func<ExternalChannelFixture, Case>
    > SecretDifferentialCases = new()
    {
        ["add_secret value"] = _ =>
            new(
                "",
                "add_secret",
                Obj(
                    """{"name":"d-token","description":"Synthetic","value":"synthetic-differential-0303"}"""
                )
            ),
        ["mcp_config"] = _ =>
            new(
                "",
                "mcp_config",
                Obj("""{"name":"d-server","url":"http://127.0.0.1:1/mcp","enable":false}""")
            ),
    };

    public static TheoryData<string> SecretDifferentialCaseNames()
    {
        var data = new TheoryData<string>();
        foreach (var name in SecretDifferentialCases.Keys)
            data.Add(name);
        return data;
    }
}
