using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed partial class ToolAuthorizationEffectsTests
{

    private static async Task<JsonObject> Explain(SessionToolExecutor tools, JsonObject args)
    {
        var response = await Call(tools, "explain_tool_authorization", args);
        Assert.Null(response["error"]);
        Assert.Null(response["output"]);
        return response;
    }
}
