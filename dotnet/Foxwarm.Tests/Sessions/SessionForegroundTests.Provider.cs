using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using ScriptFixture = Foxwarm.Tests.MainToolScriptTests.Fixture;

namespace Foxwarm.Tests;

public sealed partial class SessionForegroundTests
{
    private static JsonObject Tool(string name, JsonObject args) =>
        new()
        {
            ["type"] = "function_call",
            ["call_id"] = "call-" + name,
            ["name"] = name,
            ["arguments"] = args.ToJsonString(),
        };

    private static Task Respond(NetworkStream stream, JsonObject response) =>
        LoopbackResponsesServer.WriteResponseAsync(
            stream,
            200,
            "text/event-stream",
            Encoding.UTF8.GetBytes(
                "data: "
                    + new JsonObject
                    {
                        ["type"] = "response.completed",
                        ["response"] = response,
                    }.ToJsonString()
                    + "\n\n"
            )
        );

    private static async Task<ScriptFixture> Connected(ScriptedResponsesSequenceServer peer)
    {
        var f = await ScriptFixture.Create(
            suppliedOptions: new ResponsesClientOptions(peer.BaseUri, "wire", "a", "", "", 713)
        );
        f.Owner.Registry.TriggerOverride = _ => f.Owner.StartProcessing();
        return f;
    }

    [Fact]
    public async Task An_idle_wait_finishes_the_ticket_before_a_later_independent_wake()
    {
        await using var peer = new ScriptedResponsesSequenceServer(
            2,
            (index, stream, _) =>
                Respond(
                    stream,
                    index == 0
                        ? new JsonObject
                        {
                            ["output"] = new JsonArray(
                                Tool("wait", new JsonObject { ["waitForInput"] = true })
                            ),
                        }
                        : ResponsesWsTests.Response(2)
                )
        );
        await using var f = await Connected(peer);
        var owner = f.Owner;
        var ends = new ConcurrentQueue<ForegroundEnd>();
        owner.Entry.Foreground.Changed += e =>
        {
            if (e.End is not null)
                ends.Enqueue(e.End);
        };
        var ticket = Submit(owner.Registry, id: owner.Id);
        var suspended = await ticket.Completion.WaitAsync(Deadline);
        Assert.Equal(ForegroundEnding.Suspended, suspended.Ending);
        Assert.NotNull(owner.WaitSnapshot());
        Assert.False(owner.Entry.Snapshot().Busy);
        ticket.Cancel();
        Assert.NotNull(owner.WaitSnapshot());
        var next = Submit(owner.Registry, "wake", id: owner.Id);
        var woke = await next.Completion.WaitAsync(Deadline);
        Assert.Equal(ForegroundEnding.Completed, woke.Ending);
        Assert.Null(owner.WaitSnapshot());
        Assert.NotEqual(suspended.TurnId, woke.TurnId);
        Assert.Equal([suspended, woke], ends.ToArray());
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task A_wait_settles_after_its_tool_row_and_a_fast_input_runs_independently_unless_a_sibling_failed(
        bool error
    )
    {
        var sendWait = Signal();
        var finish = Signal();
        await using var peer = new ScriptedResponsesSequenceServer(
            2,
            async (index, stream, _) =>
            {
                if (index == 0)
                {
                    await sendWait.Task.WaitAsync(Deadline);
                    var calls = new JsonArray(
                        Tool("wait", new JsonObject { ["waitForInput"] = true })
                    );
                    if (error)
                        calls.Add(Tool("read", new JsonObject { ["filePath"] = "missing.txt" }));
                    await Respond(stream, new JsonObject { ["output"] = calls });
                    return;
                }
                await finish.Task.WaitAsync(Deadline);
                await Respond(stream, ResponsesWsTests.Response(2));
            }
        );
        await using var f = await Connected(peer);
        var owner = f.Owner;
        var events = new ConcurrentQueue<ForegroundEvent>();
        owner.Entry.Foreground.Changed += events.Enqueue;
        var ticket = Submit(owner.Registry, id: owner.Id);
        await peer.RequestAt(0).WaitAsync(Deadline);
        var firstId = owner.LogicalTurnId;
        await owner.Registry.Ingress.EnqueueAsync(
            owner.Id,
            QueueItem.UserText("early", clientMessageId: "web")
        );
        sendWait.SetResult();
        try
        {
            var request = await peer.RequestAt(1).WaitAsync(Deadline);
            Assert.Contains("early", request.Body);
            Assert.Null(owner.WaitSnapshot());
            Assert.Equal(error, firstId == owner.LogicalTurnId);
            if (error)
            {
                Assert.False(ticket.Completion.IsCompleted);
                Assert.Contains(
                    owner.History(),
                    m => (string?)m["role"] == "tool" && m.ToJsonString().Contains("error")
                );
            }
            else
            {
                var suspended = await ticket.Completion.WaitAsync(Deadline);
                Assert.Equal(ForegroundEnding.Suspended, suspended.Ending);
                Assert.Equal(firstId, suspended.TurnId);
                ticket.Cancel();
                Assert.False(owner.Entry.Snapshot().Stopping);
                var web = Assert.Single(
                    events,
                    e => e.Kind == ForegroundEventKind.Committed && e.ClientMessageId == "web"
                );
                Assert.True(web.Sequence > suspended.EventSequence);
                Assert.NotEqual(suspended.TurnId, web.TurnId);
            }
        }
        finally
        {
            finish.TrySetResult();
            await owner.DrainForegroundAsync().WaitAsync(Deadline);
        }
        var end = await ticket.Completion.WaitAsync(Deadline);
        var tool = Assert.Single(
            events,
            e =>
                e.Update?.Kind == SessionEventKind.MessageCommitted
                && (string?)e.Update.Data?["role"] == "tool"
        );
        Assert.True(tool.Sequence < end.EventSequence);
        Assert.Equal(firstId, tool.TurnId);
        Assert.Equal(error ? 1 : 2, events.Count(e => e.Kind == ForegroundEventKind.Ended));
        Assert.Single(events, e => e.End?.InputId == ticket.InputId);
        Assert.Equal(ForegroundEnding.Completed, events.Last(e => e.End is not null).End!.Ending);
    }

    [Fact]
    public async Task Pending_approval_is_part_of_the_turn_and_cancel_finishes_after_the_paired_receipt()
    {
        await using var peer = new ScriptedResponsesSequenceServer(
            1,
            (_, stream, _) =>
                Respond(
                    stream,
                    new JsonObject
                    {
                        ["output"] = new JsonArray(
                            Tool(
                                "write",
                                new JsonObject
                                {
                                    ["filePath"] = "not-written.txt",
                                    ["content"] = "text",
                                }
                            )
                        ),
                    }
                )
        );
        await using var f = await Connected(peer);
        await f.Manager.Authorization.InstallAsync(
            Encoding.UTF8.GetBytes(
                """
                version: 1
                rules:
                  - id: ask-write
                    action: ask
                    tool: {source: node, name: write}
                    approval: {approvers: [ops]}
                """
            ),
            default
        );
        var owner = f.Owner;
        var pending = Signal();
        var events = new ConcurrentQueue<ForegroundEvent>();
        owner.Entry.Foreground.Changed += events.Enqueue;
        owner.Changed += change =>
        {
            if (
                change.Kind == SessionEventKind.StateChanged
                && SessionApprovals
                    .Records(owner.Entry.Snapshot().Meta)
                    .Any(record => SessionApprovals.Status(record) == "pending")
            )
                pending.TrySetResult();
        };
        var ticket = Submit(owner.Registry, id: owner.Id);
        await pending.Task.WaitAsync(Deadline);
        Assert.False(ticket.Completion.IsCompleted);
        ticket.Cancel();
        var end = await ticket.Completion.WaitAsync(Deadline);
        Assert.Equal(ForegroundEnding.Cancelled, end.Ending);
        Assert.False(File.Exists(Path.Combine(f.Work, "not-written.txt")));
        Assert.Equal(
            "cancelled",
            SessionApprovals.Status(
                Assert.Single(SessionApprovals.Records(owner.Entry.Snapshot().Meta))
            )
        );
        var tool = Assert.Single(
            events,
            e =>
                e.Update?.Kind == SessionEventKind.MessageCommitted
                && (string?)e.Update.Data?["role"] == "tool"
        );
        Assert.True(tool.Sequence < end.EventSequence);
        Assert.Equal(
            "call-write",
            (string?)tool.Update!.Data!["parts"]![0]!["functionResponse"]!["tool_use_id"]
        );
        Assert.Single(events, e => e.End is not null);
    }
}

public sealed partial class LlmFailureStateTests
{
    [Theory]
    [InlineData("failure")]
    [InlineData("refusal")]
    [InlineData("limit")]
    public async Task Foreground_waits_through_real_retries_and_reports_only_the_terminal_attempt(
        string outcome
    )
    {
        var backoff = Signal();
        var resume = Signal();
        HttpResponseMessage Reply(int attempt)
        {
            if (attempt == 1 || outcome == "failure")
                return Failure(HttpStatusCode.ServiceUnavailable);
            var frame =
                outcome == "limit"
                    ? """{"type":"response.incomplete","response":{"incomplete_details":{"reason":"max_output_tokens"}}}"""
                    : """{"type":"response.completed","response":{"output":[{"type":"message","role":"assistant","content":[{"type":"refusal","refusal":"declined"}]}]}}""";
            return new(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    "data: " + frame + "\n\n",
                    Encoding.UTF8,
                    "text/event-stream"
                ),
            };
        }
        using var provider = new Provider(
            Reply,
            delay: (_, token) =>
            {
                backoff.TrySetResult();
                return resume.Task.WaitAsync(token);
            }
        );
        var owner = provider.Owner;
        owner.Registry.TriggerOverride = _ => provider.Run();
        var events = new ConcurrentQueue<ForegroundEvent>();
        owner.Entry.Foreground.Changed += events.Enqueue;
        var ticket = owner.Registry.Ingress.SubmitForeground(
            "s",
            [new JsonObject { ["text"] = "hello" }],
            () => { },
            default
        );
        await backoff.Task.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.False(ticket.Completion.IsCompleted);
        await provider.Enqueue("retry-input");
        resume.SetResult();
        var end = await ticket.Completion.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal(
            outcome switch
            {
                "failure" => ForegroundEnding.Failed,
                "limit" => ForegroundEnding.MaxTokens,
                _ => ForegroundEnding.Refusal,
            },
            end.Ending
        );
        Assert.Equal(outcome == "refusal" ? 2 : 6, provider.Attempts);
        Assert.Single(events, e => e.End is not null);
        var input = Assert.Single(
            events,
            e => e.Kind == ForegroundEventKind.Committed && e.ClientMessageId == "retry-input"
        );
        Assert.Equal(end.TurnId, input.TurnId);
        Assert.True(input.Sequence < end.EventSequence);
        Assert.Equal(outcome != "refusal", end.RequestFailed);
        Assert.Equal(end.RequestFailed, owner.Metadata().LlmFailed);
    }
}
