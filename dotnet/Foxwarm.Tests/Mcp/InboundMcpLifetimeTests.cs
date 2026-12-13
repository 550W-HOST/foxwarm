using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using ModelContextProtocol.Client;
using ModelContextProtocol.Protocol;
using SdkClient = ModelContextProtocol.Client.McpClient;

namespace Foxwarm.Tests;

public sealed class InboundMcpLifetimeTests
{
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Actual_strict_Session_failure_never_reports_accepted_and_retains_only_the_committed_outcome(
        bool renamed
    )
    {
        await using var f = await InboundMcpFixture.CreateAsync();
        await using var client = await f.ClientAsync();
        f.WriteStage = (id, stage) =>
        {
            if (
                id != f.Target.Id
                || stage
                    != (
                        renamed
                            ? AtomicJsonWriteStage.AfterRenameBeforeDirectorySync
                            : AtomicJsonWriteStage.BeforeRename
                    )
            )
                return;
            f.WriteStage = null;
            throw new IOException("Owned strict admission write failure.");
        };
        var result = await InboundMcpFixture.CallAsync(
            client,
            "foxwarm_session",
            new JsonObject
            {
                ["action"] = "send",
                ["sessionId"] = f.Target.Id,
                ["message"] = "strict-one",
            }
        );
        Assert.True(result["isError"]!.GetValue<bool>());
        Assert.Null(result["structuredContent"]?["accepted"]);
        Assert.Equal(renamed ? 1 : 0, f.Target.Entry.Snapshot().Queue.Count);
        var persisted = JsonNode.Parse(
            File.ReadAllText(Path.Combine(f.Data, "state", "sessions", f.Target.Id + ".json"))
        )!;
        Assert.Equal(
            renamed,
            persisted.ToJsonString().Contains("strict-one", StringComparison.Ordinal)
        );
    }
}
