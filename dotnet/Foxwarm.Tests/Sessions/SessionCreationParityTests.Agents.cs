using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Channels;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class SessionCreationParityTests
{
    private static void Successful(JsonNode? response) =>
        Assert.True(response is JsonObject && response["error"] is null, response?.ToJsonString());
}
