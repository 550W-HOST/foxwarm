using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

// Operation authorization phase 1 through real dispatch and explanation: denials name the rule,
// the denied obligation, the capability and the command; explanations add the plan; nothing
// changes what is allowed or denied.
public sealed partial class ToolAuthorizationEffectsTests
{

    private static string Message(JsonObject response) =>
        response.FailureMessage()!;
}
