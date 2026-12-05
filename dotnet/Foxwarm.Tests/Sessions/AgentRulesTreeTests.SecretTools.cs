using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed partial class AgentRulesTreeTests
{
    private const string ModelsWithPendingSecret = """
        default: local/wire
        providers:
          local:
            providerType: openai-responses
            baseUrl: 'http://127.0.0.1:1/v1/'
            apiKey: '${secret:provider-key}'
            models: [wire]
          pending:
            providerType: openai-responses
            baseUrl: 'http://127.0.0.1:2/v1/'
            apiKey: '${secret:pending-key}'
            models: [wire]
        """;

    private static JsonObject Output(JsonNode? result)
    {
        Successful(result);
        return result!.AsObject();
    }

    private static string? ErrorMessage(JsonNode? result) => result?.FailureMessage();
}
