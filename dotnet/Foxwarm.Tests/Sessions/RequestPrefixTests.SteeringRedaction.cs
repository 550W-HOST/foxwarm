using System.Collections.Concurrent;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class RequestPrefixTests
{
    [Fact]
    public async Task Redacted_steer_replays_the_same_input_and_restores_only_the_adopted_child()
    {
        const string first = "private-parent";
        const string correction = "private-correction";
        const string kept = "kept-phrase";
        const string excluded = "excluded-phrase";
        using var tmp = new TempDirectory();
        await using var detector = await TextDetectionPeer.StartAsync(
            first,
            correction,
            kept,
            excluded
        );
        detector.Labels[excluded] = "skip";
        detector.Labels[correction] = "correction";
        var settings = TextRedactionTests.Settings(detector.Endpoint);
        settings["keepValues"] = new JsonArray(kept);
        settings["excludeLabels"] = new JsonArray("skip");
        settings["knownLabels"] = new JsonArray(); // Detection and attempt restoration still apply.
        settings["batchBytes"] = 1024;
        await using var peer = await WsPeer.StartAsync();
        await using var manager = await CreateManager(
            tmp.Path,
            peer.Uri,
            websocket: true,
            steering: true,
            redaction: settings
        );
        var owner = await manager.CreateNamedAsync("main", "redacting", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        var drafts = new ConcurrentQueue<string>();
        var foreground = new ConcurrentQueue<ForegroundEvent>();
        owner.Entry.Foreground.Changed += foreground.Enqueue;
        owner.Changed += e =>
        {
            if (e.Kind == SessionEventKind.ModelStream)
                drafts.Enqueue(e.Data!.ToJsonString());
        };
        var ready = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var redactor = manager.Secrets!.TextRedactor();
        var parentKey = redactor.Placeholder(Encoding.UTF8.GetBytes(first));
        var childKey = redactor.Placeholder(Encoding.UTF8.GetBytes(correction));
        JsonObject E(string type, JsonObject response) =>
            new() { ["type"] = type, ["response"] = response };
        peer.Exchange = async (wire, n, send) =>
        {
            if (n == 1)
            {
                await send(E("response.created", new JsonObject { ["id"] = "response-1" }));
                ready.SetResult();
            }
            else if ((string?)wire["type"] == "response.steer")
            {
                await send(
                    new JsonObject
                    {
                        ["type"] = "response.steer.accepted",
                        ["steer"] = new JsonObject
                        {
                            ["id"] = "s",
                            ["previous_response_id"] = "response-1",
                        },
                    }
                );
                var parent = ResponsesWsTests.Response(1);
                // The parent never received the correction. Its echo of that literal must
                // remain untouched even though the speculative batch detected it.
                parent["output"]![0]!["content"]![0]!["text"] =
                    "Parent: " + parentKey + " literal " + childKey;
                await send(E("response.completed", parent));
                await send(
                    E(
                        "response.created",
                        new JsonObject
                        {
                            ["id"] = "response-2",
                            ["previous_response_id"] = "response-1",
                        }
                    )
                );
                var child = ResponsesWsTests.Response(2);
                var text = "Child: " + parentKey + " then " + childKey;
                var msg = child["output"]![0]!;
                msg["phase"] = "commentary";
                msg["status"] = "completed";
                msg["content"]![0]!["text"] = text;
                await send(
                    new JsonObject
                    {
                        ["type"] = "response.output_text.delta",
                        ["output_index"] = 0,
                        ["content_index"] = 0,
                        ["delta"] = text,
                    }
                );
                await send(
                    new JsonObject
                    {
                        ["type"] = "response.output_item.done",
                        ["output_index"] = 0,
                        ["item"] = msg.DeepClone(),
                    }
                );
                child["output"]!
                    .AsArray()
                    .Add(
                        new JsonObject
                        {
                            ["type"] = "function_call",
                            ["name"] = "task",
                            ["call_id"] = "restored-task",
                            ["arguments"] = new JsonObject
                            {
                                ["action"] = "create",
                                ["title"] = childKey,
                            }.ToJsonString(),
                        }
                    );
                await send(
                    new JsonObject
                    {
                        ["type"] = "response.output_item.done",
                        ["output_index"] = 1,
                        ["item"] = child["output"]![1]!.DeepClone(),
                    }
                );
                await send(E("response.completed", child));
            }
            else
                await send(E("response.completed", ResponsesWsTests.Response(n)));
        };
        await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText(first));
        var turn = owner.StartProcessing();
        await ready.Task.WaitAsync(TimeSpan.FromSeconds(10));
        await owner.Registry.Ingress.EnqueueAsync(
            owner.Id,
            new QueueItem(
                QueueItemType.User,
                SessionBoundary.ChannelInput(
                    [new JsonObject { ["text"] = $"{correction} {kept} {excluded}" }],
                    "webui"
                ),
                ClientMessageId: "correction"
            )
        );
        await turn.WaitAsync(TimeSpan.FromSeconds(20));
        var sent = Assert.Single(foreground, e => e.Kind == ForegroundEventKind.SentToModel);
        var committed = Assert.Single(foreground, e => e.Kind == ForegroundEventKind.Committed);
        var end = Assert.Single(foreground, e => e.End is not null);
        Assert.Equal("correction", sent.ClientMessageId);
        Assert.Equal(sent.ClientMessageId, committed.ClientMessageId);
        Assert.Equal(end.TurnId, sent.TurnId);
        Assert.Equal(end.TurnId, committed.TurnId);
        Assert.Null(sent.InputSeq);
        Assert.NotNull(committed.InputSeq);
        Assert.True(sent.Sequence < committed.Sequence && committed.Sequence < end.Sequence);
        Assert.Equal(3, peer.Requests.Count);
        var original = peer.Requests[0]["input"]!.AsArray();
        var steered = Assert.Single(peer.Requests[1]["input"]!.AsArray())!;
        Assert.DoesNotContain(" seq=", steered.ToJsonString());
        Assert.Contains(childKey, steered.ToJsonString());
        Assert.Contains(kept + " " + excluded, steered.ToJsonString());
        Assert.DoesNotContain(correction, steered.ToJsonString());
        var replay = peer.Requests[2];
        Assert.Null(replay["previous_response_id"]);
        var full = replay["input"]!.AsArray();
        Assert.Equal(
            original.Select(x => EcmaJson.Stringify(x!)),
            full.Take(original.Count).Select(x => EcmaJson.Stringify(x!))
        );
        Assert.Contains(full, item => EcmaJson.Stringify(item!) == EcmaJson.Stringify(steered));
        Assert.DoesNotContain(correction, full.ToJsonString());
        var rows = owner.History();
        var correctionRow = Assert.Single(
            rows,
            r => (string?)r["__meta"]?["clientMessageId"] == "correction"
        );
        Assert.Contains(" seq=", correctionRow["parts"]!.ToJsonString());
        var sentView = TextRedactionView.Describe(
            correctionRow,
            TextRedactionView.Candidates(manager.Models, "synthetic/wire"),
            manager.Secrets
        );
        Assert.Equal("available", (string?)sentView["state"]);
        string? TextOf(JsonObject row) => (string?)row["parts"]?[0]?["text"];
        var parentRow = Assert.Single(
            rows,
            r => TextOf(r) == "Parent: " + first + " literal " + childKey
        );
        var childRow = Assert.Single(
            rows,
            r => TextOf(r) == "Child: " + first + " then " + correction
        );
        var childId = (string)childRow["__meta"]!["llmRequestId"]!;
        // The commentary is already committed. The child's final suffix carries the counts
        // for the correction alone, even though both placeholders were restored in its output.
        var childSummary = Assert.Single(rows, row =>
            (string?)row["__meta"]?["llmRequestId"] == childId
            && row["__meta"]?["textRedaction"] is not null
        )["__meta"]!["textRedaction"]!;
        Assert.Equal(1, (int)childSummary["replaced"]!);
        var label = Assert.Single(childSummary["labels"]!.AsObject());
        Assert.Equal("correction", label.Key);
        Assert.Equal(1, (int)label.Value!["detected"]!);
        var journal = await manager.Journal.ReconstructAsync(childId);
        Assert.Equal("server-steer", (string?)journal["attempts"]![0]!["start"]!["origin"]);
        Assert.Equal(
            (string?)parentRow["__meta"]!["llmRequestId"],
            (string?)journal["attempts"]![0]!["start"]!["parentRequestId"]
        );
        Assert.Contains(
            "Child: " + first + " then " + correction,
            journal["attempts"]![0]!["result"]!.ToJsonString()
        );
        var childDrafts = drafts.Where(draft => draft.Contains(childId)).ToArray();
        Assert.Contains(childDrafts, draft => draft.Contains(correction));
        Assert.All(
            childDrafts,
            draft =>
            {
                Assert.DoesNotContain(childKey, draft);
                Assert.DoesNotContain(parentKey, draft);
            }
        );
        var tasks = await manager.Tasks.ExecuteAsync(
            new JsonObject { ["action"] = "list" },
            owner.Id
        );
        Assert.Contains(
            tasks.Payload["tasks"]!.AsArray(),
            task => (string?)task?["title"] == correction
        );
    }
}
