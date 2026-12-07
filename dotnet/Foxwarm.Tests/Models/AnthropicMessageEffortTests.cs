using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class AnthropicMessageEffortTests
{
    private const string Leaf = "a/wire";
    private const string DefaultBetas = "interleaved-thinking-2025-05-14";
    private const string Beta = "mid-conversation-output-config-2026-07-01";

    private static JsonObject Obj(string json) => JsonNode.Parse(json)!.AsObject();

    private static JsonObject[] Wire(JsonObject body) =>
        body["messages"]!.AsArray().Select(message => message!.AsObject()).ToArray();

    private static bool IsEffortMessage(JsonObject message, string effort) =>
        SessionWait.Text(message["role"]) == "system"
        && message["content"] is JsonArray { Count: 0 }
        && SessionWait.Text(message["output_config"]?["effort"]) == effort
        && message.Count == 3;

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Session_effort_change_is_persisted_once_and_extends_the_previous_request_prefix(
        bool enabled
    )
    {
        await using var peer = new ScriptedResponsesSequenceServer(
            5,
            (index, stream, _) =>
                LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "application/json",
                    Encoding.UTF8.GetBytes(
                        $$"""{"content":[{"type":"text","text":"reply {{index}}"}],"stop_reason":"end_turn"}"""
                    )
                )
        );
        using var temp = new TempDirectory();
        var catalog = HostModels.Parse(
            new JsonObject
            {
                ["default"] = Leaf,
                ["providers"] = new JsonObject
                {
                    ["a"] = new JsonObject
                    {
                        ["providerType"] = "anthropic",
                        ["baseUrl"] = new Uri(peer.BaseUri, "/").ToString(),
                        ["perMessageEffort"] = enabled,
                        ["models"] = new JsonArray("wire"),
                        ["extraFields"] = new JsonObject { ["stream"] = false },
                    },
                },
            },
            new JsonObject()
        );
        await using var manager = new SessionManager(
            Path.Combine(temp.Path, "data"),
            Path.Combine(temp.Path, "work"),
            new(peer.BaseUri, "wire", Leaf, "", "", 1000),
            catalog
        );
        await manager.LoadMainHostAsync();
        var owner = await manager.CreateNamedAsync("main", "effort", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        async Task<JsonObject> Turn(int index, string text, string? effort = null)
        {
            if (effort is not null)
                await owner.UpdateSettingsAsync(new JsonObject { ["effort"] = effort }, false);
            await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText(text));
            await owner.Registry.Runner.ProcessQueueAsync(owner.Id);
            Assert.Null(owner.Entry.LastBackgroundProcessorFailure);
            return Obj((await peer.RequestAt(index)).Body);
        }
        JsonObject[] Records() => owner.History().Where(EffortChangeRecord.Is).ToArray();
        string?[] ResponseEfforts() =>
            owner
                .History()
                .Where(row => row["role"]?.ToString() == "model")
                .Select(row => row["__meta"]?["effort"]?.ToString())
                .ToArray();
        static string Envelope(JsonObject body)
        {
            var copy = (JsonObject)body.DeepClone();
            copy.Remove("messages");
            return copy.ToJsonString();
        }
        static void ExtendsPrefix(JsonObject earlier, JsonObject later) =>
            Assert.Equal(
                Wire(earlier).Select(message => message.ToJsonString()),
                Wire(later).Take(Wire(earlier).Length).Select(message => message.ToJsonString())
            );

        var first = await Turn(0, "first", "high");
        var second = await Turn(1, "second", "low");
        var third = await Turn(2, "third");
        ExtendsPrefix(first, second);
        ExtendsPrefix(second, third);
        if (!enabled)
        {
            Assert.Empty(Records());
            Assert.Equal("low", second["output_config"]!["effort"]!.ToString());
            Assert.NotEqual(Envelope(first), Envelope(second));
            Assert.DoesNotContain(Wire(third), message => message["role"]!.ToString() == "system");
            Assert.Equal(DefaultBetas, (await peer.RequestAt(2)).Headers["anthropic-beta"]);
            Assert.Equal(["high", "low", "low"], ResponseEfforts());
            await manager.ShutdownAsync();
            return;
        }
        // One record, at the position where the change took effect.
        var record = Assert.Single(Records());
        Assert.Equal(new EffortChangeRecord(Leaf, "high", "low"), EffortChangeRecord.Read(record));
        var rows = owner.History().ToArray();
        var at = Array.IndexOf(rows, rows.Single(EffortChangeRecord.Is));
        Assert.Contains("second", rows[at - 1].ToJsonString());
        Assert.Equal("model", rows[at + 1]["role"]!.ToString());
        Assert.Equal(Envelope(first), Envelope(second));
        Assert.Equal(Envelope(second), Envelope(third));
        Assert.Equal("high", third["output_config"]!["effort"]!.ToString());
        var marker = Wire(second).Single(message => message["role"]!.ToString() == "system");
        Assert.True(IsEffortMessage(marker, "low"));
        Assert.Same(marker, Wire(second)[^1]);
        Assert.Equal(DefaultBetas, (await peer.RequestAt(0)).Headers["anthropic-beta"]);
        Assert.Equal(DefaultBetas + "," + Beta, (await peer.RequestAt(1)).Headers["anthropic-beta"]);
        Assert.Equal(DefaultBetas + "," + Beta, (await peer.RequestAt(2)).Headers["anthropic-beta"]);

        // Thinking disabled is a top-level change: nothing is recorded and no record is sent.
        var disabled = await Turn(3, "fourth", "none");
        Assert.Single(Records());
        Assert.Equal("disabled", disabled["thinking"]!["type"]!.ToString());
        Assert.DoesNotContain(Wire(disabled), message => message["role"]!.ToString() == "system");
        // Leaving `none` records the change from the effort last in force for this model.
        var medium = await Turn(4, "fifth", "medium");
        Assert.Equal(
            [new EffortChangeRecord(Leaf, "high", "low"), new EffortChangeRecord(Leaf, "low", "medium")],
            Records().Select(row => EffortChangeRecord.Read(row)!)
        );
        Assert.Equal(Envelope(first), Envelope(medium));
        Assert.Equal(
            ["low", "medium"],
            Wire(medium)
                .Where(message => message["role"]!.ToString() == "system")
                .Select(message => message["output_config"]!["effort"]!.ToString())
        );
        var persisted = await File.ReadAllTextAsync(
            Path.Combine(temp.Path, "data/state/sessions/effort.json")
        );
        Assert.Equal(2, persisted.Split("\"effortChange\"").Length - 1);
        // Each response carries the effort in force where it was produced, although the top
        // level stays `high`; the thinking-disabled response carries none.
        Assert.Equal(["high", "low", "low", null, "medium"], ResponseEfforts());
        await manager.ShutdownAsync();
    }
}
