using System.Collections.Concurrent;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Channels;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class ExternalChannelDeliveryContractTests
{
    private static TaskCompletionSource Signal() =>
        new(TaskCreationOptions.RunContinuationsAsynchronously);

    private static byte[] Complete(JsonArray output) =>
        Encoding.UTF8.GetBytes(
            "data: "
                + new JsonObject
                {
                    ["type"] = "response.completed",
                    ["response"] = new JsonObject { ["status"] = "completed", ["output"] = output },
                }.ToJsonString()
                + "\n\n"
        );

    [Theory]
    [InlineData("answer")]
    [InlineData("empty")]
    [InlineData("error")]
    public async Task Held_automatic_text_or_terminal_acknowledgement_does_not_own_busy_next_input_stop_or_drain(
        string kind
    )
    {
        await using var provider = new ScriptedResponsesSequenceServer(
            2,
            (index, stream, _) =>
                LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    kind == "error" && index == 0 ? 400 : 200,
                    kind == "error" && index == 0 ? "application/json" : "text/event-stream",
                    kind == "error" && index == 0
                        ? Encoding.UTF8.GetBytes(
                            "{\"error\":{\"message\":\"controlled refusal\",\"type\":\"invalid_request_error\"}}"
                        )
                        : Complete(
                            kind == "empty" && index == 0
                                ? new JsonArray()
                                : new JsonArray(ExternalChannelFixture.Output("answer-" + index))
                        )
                )
        );
        await using var f = await ExternalChannelFixture.CreateAsync(provider: provider.BaseUri);
        var entered = Signal();
        var release = Signal();
        var sent = new ConcurrentQueue<string>();
        var finals = 0;
        f.Manager.ChannelRegistry.Register(
            "controlled",
            new RegisteredChannel(
                "controlled",
                async (_, text, options, _) =>
                {
                    sent.Enqueue(text);
                    if (options.TurnFinal)
                        Interlocked.Increment(ref finals);
                    entered.TrySetResult();
                    await release.Task;
                },
                Finalize: async (_, _, _) =>
                {
                    Interlocked.Increment(ref finals);
                    entered.TrySetResult();
                    await release.Task;
                }
            )
        );
        f.Manager.AttachChannel("controlled:42", f.Owner);
        try
        {
            await new SessionRuntime(f.Manager).SubmitAndRunAsync(
                f.Owner.Id,
                QueueItem.UserText("first")
            );
            var processing = f.Owner.StartProcessing();
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(10));
            await processing.WaitAsync(TimeSpan.FromSeconds(2));
            Assert.False(f.Owner.Metadata().Busy);
            Assert.Equal(1, finals);
            await new SessionRuntime(f.Manager).SubmitAndRunAsync(
                f.Owner.Id,
                QueueItem.UserText("second")
            );
            await f.Owner.StartProcessing().WaitAsync(TimeSpan.FromSeconds(5));
            Assert.Equal(2, provider.RequestCount);
            Assert.Contains("answer-1", sent);
            await new SessionRuntime(f.Manager)
                .StopAsync(f.Owner.Id)
                .WaitAsync(TimeSpan.FromSeconds(2));
            await f.Manager.ShutdownAsync().WaitAsync(TimeSpan.FromSeconds(2));
            Assert.False(release.Task.IsCompleted);
            Assert.DoesNotContain(
                sent,
                text => text.Contains("Execution stopped", StringComparison.Ordinal)
            );
        }
        finally
        {
            release.TrySetResult();
        }
    }
}
