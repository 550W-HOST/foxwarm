using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class AnthropicMessageThreadsTests
{
    [Fact]
    public async Task Ordinary_tool_loop_and_later_turn_continue_BTW_and_compaction_are_plain_then_summary_creates()
    {
        using var temp = new TempDirectory();
        await using var peer = new ScriptedResponsesSequenceServer(
            6,
            async (index, stream, request) =>
            {
                var reply = Reply(index);
                if (index is 0 or 4)
                {
                    var tool = Obj(
                        """{"type":"tool_use","id":"call","name":"task","input":{"action":"list"}}"""
                    );
                    if (index == 4)
                    {
                        var matches = Regex.Matches(
                            request.Body.Replace("\\n", "\n"),
                            @"^- M#(\d+)(?:-#(\d+))?\s",
                            RegexOptions.Multiline
                        );
                        var end = matches[^1].Groups;
                        tool["name"] = "submit_compact_plan";
                        tool["input"] = new JsonObject
                        {
                            ["replaceAsBlocks"] = new JsonArray(
                                new JsonObject
                                {
                                    ["level"] = 1,
                                    ["sourceKind"] = "message",
                                    ["sourceStart"] = long.Parse(matches[0].Groups[1].Value),
                                    ["sourceEnd"] = long.Parse(
                                        (end[2].Success ? end[2] : end[1]).Value
                                    ),
                                    ["summary"] = "Synthetic compacted history.",
                                }
                            ),
                        };
                    }
                    reply["content"] = new JsonArray(tool);
                    reply["stop_reason"] = "tool_use";
                }
                await LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "application/json",
                    Encoding.UTF8.GetBytes(reply.ToJsonString())
                );
            }
        );
        var provider = Provider();
        provider["baseUrl"] = new Uri(peer.BaseUri, "/").AbsoluteUri;
        provider["asyncCompact"] = false;
        provider["perMessageEffort"] = true;
        var data = Path.Combine(temp.Path, "data");
        Directory.CreateDirectory(Path.Combine(data, "state"));
        await File.WriteAllTextAsync(Path.Combine(data, "state", "config.yaml"), "vector: false\n");
        await using var manager = new SessionManager(
            data,
            Path.Combine(temp.Path, "work"),
            new(peer.BaseUri, "wire", Leaf, "", "", 1024),
            Catalog(provider)
        );
        await manager.LoadMainHostAsync();
        var owner = await manager.CreateNamedAsync("main", "threads", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        for (var i = 0; i < 6; i++)
        {
            var row = User($"Source {i} " + new string('a', 2500));
            if (i % 2 == 1)
                row["role"] = "model";
            await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.Prebuilt(row));
            await owner
                .Registry.HostFor(owner.Id)
                .AppendQueuedInputsAsync(owner.Entry.State.Queue.ToArray());
        }
        async Task Turn(string prompt)
        {
            await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText(prompt));
            await owner.StartProcessing().WaitAsync(TimeSpan.FromSeconds(20));
            Assert.Null(owner.Entry.LastBackgroundProcessorFailure);
        }
        await Turn("List tasks.");
        await manager.RunBtwAsync(owner, "Side question.");
        await owner.UpdateSettingsAsync(new JsonObject { ["effort"] = "low" }, false);
        await Turn("Second turn.");
        var admission = await owner
            .Compactor.StartManualAsync(keepPercent: .3)
            .WaitAsync(TimeSpan.FromSeconds(20));
        Assert.True(admission.Started);
        await owner.Compactor.DrainAsync().WaitAsync(TimeSpan.FromSeconds(20));
        Assert.Contains(owner.History(), row => row["__meta"]?["contextBlock"] is not null);
        await Turn("After compaction.");
        var captured = await Task.WhenAll(Enumerable.Range(0, 6).Select(peer.RequestAt));
        var bodies = captured.Select(r => Obj(r.Body)).ToArray();
        Assert.Equal(
            ["create", "continue", null, "continue", null, "create"],
            bodies.Select(b => SessionWait.Text(b["thread"]?["type"]))
        );
        var toolResult = Assert.Single(bodies[1]["messages"]!.AsArray())!;
        Assert.Equal("user", toolResult["role"]!.ToString());
        Assert.Equal("tool_result", toolResult["content"]![0]!["type"]!.ToString());
        Assert.Equal("call", toolResult["content"]![0]!["tool_use_id"]!.ToString());
        Assert.Equal("reply-0", bodies[1]["thread"]!["previous_message_id"]!.ToString());
        Assert.Equal("reply-1", bodies[3]["thread"]!["previous_message_id"]!.ToString());
        Assert.Contains(
            bodies[3]["messages"]!.AsArray(),
            m => SessionWait.Text(m?["output_config"]?["effort"]) == "low"
        );
        foreach (var i in new[] { 1, 3 })
        {
            Assert.False(bodies[i].ContainsKey("system"));
            Assert.False(bodies[i].ContainsKey("tools"));
            Assert.True(
                JsonNode.DeepEquals(bodies[0]["output_config"], bodies[i]["output_config"])
            );
            Assert.Equal(
                captured[0].Headers["anthropic-beta"],
                captured[i].Headers["anthropic-beta"]
            );
        }
        foreach (var i in new[] { 2, 4 })
            Assert.DoesNotContain(
                AnthropicMessageThreads.Beta,
                captured[i].Headers["anthropic-beta"]
            );
        Assert.Contains("Synthetic compacted history.", bodies[5]["messages"]!.ToJsonString());
        await manager.ShutdownAsync();
    }
}
