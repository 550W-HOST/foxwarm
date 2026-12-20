using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using ScriptFixture = Foxwarm.Tests.MainToolScriptTests.Fixture;

namespace Foxwarm.Tests;

public sealed class SessionSequenceProjectionTests
{
    private static IEnumerable<JsonObject> Objects(JsonNode? array) =>
        (array as JsonArray)?.OfType<JsonObject>() ?? [];

    private static string? Text(JsonNode? node) => SessionWait.Text(node);

    private static double Now => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    [Fact]
    public async Task Legacy_deliveries_without_an_ID_pair_by_target_time_and_body_and_are_inferred()
    {
        await using var f = await ScriptFixture.Create();
        var sender = f.Owner;
        var receiver = await f.Manager.CreateNamedAsync("main", "receiver", null, null);
        var t0 = (long)Now - 60_000;
        string Time(long at) =>
            DateTimeOffset
                .FromUnixTimeMilliseconds(at)
                .ToOffset(TimeSpan.FromHours(8))
                .ToString("yyyy-MM-dd HH:mm:ss +0800", CultureInfo.InvariantCulture);
        await Append(
            sender,
            new JsonObject
            {
                ["role"] = "user",
                ["parts"] = new JsonArray(new JsonObject { ["text"] = "start" }),
                ["__meta"] = new JsonObject { ["timestamp"] = t0 - 1000 },
            },
            new JsonObject
            {
                ["role"] = "model",
                ["parts"] = new JsonArray(
                    new JsonObject
                    {
                        ["functionCall"] = new JsonObject
                        {
                            ["id"] = "c1",
                            ["name"] = "send_to_session",
                            ["args"] = new JsonObject
                            {
                                ["sessionId"] = receiver.Id,
                                ["message"] = "legacy hello",
                            },
                        },
                    }
                ),
                ["__meta"] = new JsonObject
                {
                    ["timestamp"] = t0,
                    ["llmRequestTiming"] = new JsonObject
                    {
                        ["startedAt"] = t0 - 500,
                        ["completedAt"] = t0,
                        ["durationMs"] = 500,
                    },
                },
            },
            new JsonObject
            {
                ["role"] = "tool",
                ["parts"] = new JsonArray(
                    new JsonObject
                    {
                        ["functionResponse"] = new JsonObject
                        {
                            ["tool_use_id"] = "c1",
                            ["name"] = "send_to_session",
                            ["response"] = new JsonObject { ["output"] = "Message sent" },
                            ["executionTiming"] = new JsonObject
                            {
                                ["startedAt"] = t0 + 10,
                                ["completedAt"] = t0 + 30,
                                ["durationMs"] = 20,
                            },
                            ["__meta"] = new JsonObject
                            {
                                ["sessionMessages"] = new JsonArray(
                                    new JsonObject
                                    {
                                        ["id"] = "c1",
                                        ["targetSessionId"] = receiver.Id,
                                        ["message"] = "legacy hello",
                                    }
                                ),
                            },
                        },
                    }
                ),
                ["__meta"] = new JsonObject { ["timestamp"] = t0 + 30 },
            }
        );
        JsonObject Wrapped(long sent, long consumed, string body) =>
            new()
            {
                ["role"] = "user",
                ["parts"] = new JsonArray(
                    new JsonObject
                    {
                        ["system"] =
                            $"<foxwarm-message type=\"inter-agent\" sourceSessionId=\"{sender.Id}\" replyTargetSessionId=\"{sender.Id}\" replyVia=\"send_to_session\" time=\"{Time(sent)}\" hint=\"inter-agent message from another session, not direct end-user input\">\n{body}\n</foxwarm-message>",
                    }
                ),
                ["__meta"] = new JsonObject { ["timestamp"] = consumed },
            };
        await Append(
            receiver,
            Wrapped(t0 + 10, t0 + 5000, "legacy hello"),
            Wrapped(t0 + 20_000, t0 + 21_000, "no sender evidence")
        );

        var projection = new SessionSequenceProjection(
            new SessionRuntime(f.Manager),
            f.Manager.Storage.Archive
        );
        var result = projection.BuildPage(new(), null);
        var links = Objects(result["links"])
            .Where(link => Text(link["kind"]) == "message")
            .ToArray();
        Assert.Equal(2, links.Length);
        var paired = links.Single(link => Text(link["preview"]) == "legacy hello");
        Assert.Equal("inferred", Text(paired["pairing"]));
        Assert.Null(paired["deliverySeq"]);
        Assert.Equal(t0 + 10, SessionWait.Number(paired["from"]!["at"]));
        Assert.NotNull(paired["from"]!["seq"]);
        Assert.Equal(t0 + 5000, SessionWait.Number(paired["consumedAt"]));
        var orphan = links.Single(link => Text(link["preview"]) == "no sender evidence");
        Assert.Equal("inferred", Text(orphan["pairing"]));
        Assert.Null(orphan["from"]!["seq"]);
        // The wrapper time has second resolution.
        Assert.InRange(SessionWait.Number(orphan["sentAt"])!.Value, t0 + 19_000, t0 + 20_000);
        // The matched send is not repeated as an unread delivery.
        Assert.DoesNotContain(Objects(result["links"]), link => link["state"] is not null);
    }

    internal static Task Append(SessionOwner owner, params JsonObject[] messages) =>
        owner.Entry.SaveLane.CommitCanonicalAppendAsync(state =>
            LocalSessionTurnHost.PrepareCanonicalAppend(
                state,
                messages,
                [],
                updateLastMessageTime: true,
                finalizing: false,
                () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
            )
        );
}
