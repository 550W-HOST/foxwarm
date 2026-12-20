using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using SkiaSharp;

namespace Foxwarm.Tests;

// Mid-turn input commits only while its tool call, the run and the Session still take it, and
// only what the agent will receive whole.
public sealed partial class AcpRuntimeTests
{
    // Holds the Session's next authority write at its rename once the tool row of the next call
    // is committed. With `blocker`, that write is a strict save the test starts then, so the
    // mid-turn commit waits behind it in the save lane; otherwise it is the mid-turn commit.
    private sealed class WriteHold
    {
        private int armed;
        internal TaskCompletionSource Reached { get; } =
            new(TaskCreationOptions.RunContinuationsAsynchronously);
        internal ManualResetEventSlim Release { get; } = new();

        internal WriteHold(AcpRuntimeFixture f, bool blocker = false)
        {
            f.Main.WriteStage = (id, stage) =>
            {
                if (
                    id == f.Owner.Id
                    && stage == AtomicJsonWriteStage.BeforeRename
                    && Interlocked.CompareExchange(ref armed, 3, 2) == 2
                )
                {
                    Reached.TrySetResult();
                    Release.Wait(TimeSpan.FromSeconds(20));
                }
            };
            f.Owner.Entry.BeforeCanonicalNotification = () =>
            {
                if (ToolRowLast(f) && Interlocked.CompareExchange(ref armed, 2, 1) == 1 && blocker)
                    _ = f.Owner.Entry.SaveLane.SaveStrictAsync();
                return Task.CompletedTask;
            };
        }

        // Call right before the tool call.
        internal void Arm() => Interlocked.Exchange(ref armed, 1);
    }

    // Whether the latest committed row is a tool result: the notification after a tool row.
    private static bool ToolRowLast(AcpRuntimeFixture f) =>
        SessionWait.Text(f.Owner.Entry.Snapshot().History.Materialize().Last()["role"]) == "tool";

    private static string RunBearer(JsonObject session) =>
        session["params"]!["mcpServers"]![0]!["headers"]![0]!["value"]!.GetValue<string>()[
            "Bearer ".Length..
        ];

    private static double Frontier(AcpRuntimeFixture f) =>
        SessionWait.Number(
            f.Owner.Entry.Snapshot().AuthorityEnvelope["externalRuntime"]?["submittedThroughSeq"]
        ) ?? 0;

    private static bool Recorded(AcpRuntimeFixture f, string marker) =>
        Rows(f)
            .Any(row =>
                SessionWait.Text(row["role"]) == "user" && row.ToJsonString().Contains(marker)
            );

    [Fact]
    public async Task A_call_cancelled_while_its_commit_waits_in_the_save_lane_takes_no_input()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        var output = Path.Combine(f.Main.Manager.AgentDirectory("main"), "effect.txt");
        var hold = new WriteHold(f, blocker: true);
        using var cancel = new CancellationTokenSource();
        JsonObject? result = null;
        var (queued, frontier, before) = (-1, -1.0, -1.0);
        string? next = null;
        await f.RunAsync(
            "first input",
            async peer =>
            {
                var (session, mcp) = await peer.OpenAsync("s");
                var prompt = await peer.NextAsync("session/prompt");
                // The request's own token, as an aborted HTTP request cancels it.
                var run = f.Main.Manager.RuntimeCredentials.Authenticate(RunBearer(session))!;
                var original = run.Call!;
                run.Call = (name, args, token) =>
                {
                    var linked = CancellationTokenSource.CreateLinkedTokenSource(
                        token,
                        cancel.Token
                    );
                    return original(name, args, linked.Token);
                };
                await EnqueueAsync(f, "steer now");
                before = Frontier(f);
                hold.Arm();
                var call = InboundMcpFixture.CallAsync(mcp, "ctl", WriteCall(output, "one"));
                await hold.Reached.Task.WaitAsync(TimeSpan.FromSeconds(10));
                // The mid-turn commit now waits behind the held save.
                await Task.Delay(300);
                cancel.Cancel();
                hold.Release.Set();
                result = await call;
                queued = f.Owner.Entry.Snapshot().Queue.Count;
                frontier = Frontier(f);
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            },
            async peer =>
            {
                await peer.OpenAsync();
                var prompt = await peer.NextAsync("session/prompt");
                next = prompt["params"]!["prompt"]!.ToJsonString();
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.Null(f.Failure);
        Assert.Equal("one", await File.ReadAllTextAsync(output));
        // The tool row stands; the input stayed queued, behind no advanced frontier.
        Assert.Single(Texts(result!));
        Assert.Equal(1, queued);
        Assert.Equal(before, frontier);
        Assert.Contains("steer now", next);
        Assert.Single(Rows(f), row => row.ToJsonString().Contains("steer now"));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Stop_or_Run_queued_during_the_commit_write_takes_no_input(bool runQueued)
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        var output = Path.Combine(f.Main.Manager.AgentDirectory("main"), "effect.txt");
        var hold = new WriteHold(f);
        var (queued, frontier, before) = (-1, -1.0, -1.0);
        var recorded = true;
        Task? control = null;
        string? next = null;
        Func<AcpPeerConnection, Task> following = async peer =>
        {
            await peer.OpenAsync();
            var prompt = await peer.NextAsync("session/prompt");
            next = prompt["params"]!["prompt"]!.ToJsonString();
            await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
        };
        Func<AcpPeerConnection, Task> held = async peer =>
        {
            var (_, mcp) = await peer.OpenAsync("s");
            await peer.NextAsync("session/prompt");
            await EnqueueAsync(f, "steer now");
            before = Frontier(f);
            hold.Arm();
            var call = InboundMcpFixture.CallAsync(mcp, "ctl", WriteCall(output, "one"));
            await hold.Reached.Task.WaitAsync(TimeSpan.FromSeconds(10));
            control = runQueued
                ? f.Owner.Registry.Control.DequeueAsync(f.Owner.Id)
                : new SessionRuntime(f.Main.Manager).StopAsync(f.Owner.Id);
            while (!f.Owner.Entry.WithState(state => state.Stopping))
                await Task.Delay(10);
            hold.Release.Set();
            try
            {
                await call;
            }
            catch (Exception) { }
            queued = f.Owner.Entry.Snapshot().Queue.Count;
            frontier = Frontier(f);
            recorded = Recorded(f, "steer now");
        };
        if (runQueued)
            await f.RunAsync("first input", held, following);
        else
        {
            await f.RunAsync("first input", held);
            await control!;
            // Stop records the queued input unrun, after the frontier, for Continue to submit.
            Assert.True(Seq(UserRow(f, "steer now")) > Frontier(f));
            await f.RunAsync(null, following);
        }
        await control!;
        Assert.Equal(1, queued);
        Assert.Equal(before, frontier);
        Assert.False(recorded);
        // The next prompt, Run queued's successor or Continue, carries the input.
        Assert.Contains("steer now", next);
        Assert.Single(Rows(f), row => row.ToJsonString().Contains("steer now"));
    }

    [Fact]
    public async Task Input_whose_attachment_cannot_be_prepared_waits_with_everything_after_it()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        var output = Path.Combine(f.Main.Manager.AgentDirectory("main"), "effect.txt");
        JsonObject? result = null;
        string[] left = [];
        await f.RunAsync(
            "first input",
            async peer =>
            {
                var (_, mcp) = await peer.OpenAsync("s");
                var prompt = await peer.NextAsync("session/prompt");
                await EnqueueAsync(f, "ready");
                await f.Owner.Registry.Ingress.EnqueueAsync(
                    f.Owner.Id,
                    new QueueItem(
                        QueueItemType.User,
                        [
                            new JsonObject { ["text"] = "broken" },
                            new JsonObject
                            {
                                ["inlineData"] = new JsonObject
                                {
                                    ["mimeType"] = "image/png",
                                    ["data"] = Convert.ToBase64String(
                                        ImageCodecTests.Raster(SKEncodedImageFormat.Png)
                                    ),
                                },
                            },
                        ]
                    )
                );
                await EnqueueAsync(f, "after");
                // The stored attachment disappears before the next tool boundary.
                var reference = f
                    .Owner.Entry.Snapshot()
                    .Queue.SelectMany(item => item.Parts ?? [])
                    .Select(part => part["inlineDataRef"])
                    .OfType<JsonObject>()
                    .Single();
                File.Delete(
                    f.Main.Manager.Images.Blobs.LocalPath(reference["blobId"]!.GetValue<string>())!
                );
                result = await InboundMcpFixture.CallAsync(mcp, "ctl", WriteCall(output, "one"));
                left =
                [
                    .. f
                        .Owner.Entry.Snapshot()
                        .Queue.Select(item => SessionWait.Text(item.Parts?[0]?["text"]) ?? ""),
                ];
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.False(result!.ContainsKey("isError") && result["isError"]!.GetValue<bool>());
        Assert.Equal(["ready"], Texts(result).Skip(1));
        Assert.Equal(["broken", "after"], left);
        Assert.True(Recorded(f, "ready"));
        Assert.False(Recorded(f, "after"));
    }

    [Fact]
    public async Task Input_that_would_reach_the_agent_only_as_a_preview_with_its_projected_notes_waits()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        var output = Path.Combine(f.Main.Manager.AgentDirectory("main"), "effect.txt");
        JsonObject? baseline = null;
        JsonObject? result = null;
        var queued = -1;
        await f.RunAsync(
            "first input",
            async peer =>
            {
                var (_, mcp) = await peer.OpenAsync("s");
                var prompt = await peer.NextAsync("session/prompt");
                baseline = await InboundMcpFixture.CallAsync(mcp, "ctl", WriteCall(output, "one"));
                // Unprojected, the input fits just below agy's limit; the agent would also
                // receive a note for each recording, which pushes it over. The sizes are measured
                // on the same recordings admitted to another Session.
                JsonObject[] Recordings() =>
                    [
                        .. Enumerable
                            .Range(0, 6)
                            .SelectMany(index =>
                                new[]
                                {
                                    new JsonObject
                                    {
                                        ["text"] =
                                            $"<foxwarm-audio name=\"a{index}.wav\" node=\"master\" path=\"/uploads/a{index}.wav\" mime=\"audio/wav\" />",
                                    },
                                    new JsonObject
                                    {
                                        ["inlineData"] = new JsonObject
                                        {
                                            ["mimeType"] = "audio/wav",
                                            ["data"] = Convert.ToBase64String(
                                                AudioClipTests.Wav(1)
                                            ),
                                        },
                                        ["audioMeta"] = new JsonObject
                                        {
                                            ["name"] = $"a{index}.wav",
                                            ["node"] = "master",
                                            ["path"] = $"/uploads/a{index}.wav",
                                        },
                                    },
                                }
                            ),
                    ];
                await f.Main.Target.Registry.Ingress.EnqueueAsync(
                    f.Main.Target.Id,
                    new QueueItem(QueueItemType.User, Recordings())
                );
                var admitted = new JsonObject
                {
                    ["role"] = "user",
                    ["parts"] = new JsonArray([
                        .. Assert
                            .Single(f.Main.Target.Entry.Snapshot().Queue)
                            .Parts!.Select(part => part.DeepClone()),
                    ]),
                };
                var unprojected = RuntimeMcpService.TextBytes(
                    RuntimeMcpService.InputContent([admitted])
                );
                var projected = RuntimeMcpService.TextBytes(
                    RuntimeMcpService.InputContent(
                        await f.Main.Manager.Images.HydrateAsync([admitted], "anthropic")
                    )
                );
                Assert.True(projected - unprojected > 100, $"{unprojected} {projected}");
                var room =
                    10_240
                    - 512
                    - RuntimeMcpService.TextBytes(baseline["content"]!.AsArray())
                    - unprojected
                    - 1
                    - (projected - unprojected) / 2;
                JsonObject[] parts =
                [
                    new() { ["text"] = new string('狐', room / 3) },
                    .. Recordings(),
                ];
                await f.Owner.Registry.Ingress.EnqueueAsync(
                    f.Owner.Id,
                    new QueueItem(QueueItemType.User, parts)
                );
                result = await InboundMcpFixture.CallAsync(mcp, "ctl", WriteCall(output, "two"));
                queued = f.Owner.Entry.Snapshot().Queue.Count;
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            },
            async peer =>
            {
                await peer.OpenAsync();
                var prompt = await peer.NextAsync("session/prompt");
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.Null(f.Failure);
        Assert.Single(Texts(result!));
        Assert.Equal(1, queued);
    }

    [Fact]
    public async Task A_projection_failure_after_the_commit_keeps_the_advanced_frontier()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        var output = Path.Combine(f.Main.Manager.AgentDirectory("main"), "effect.txt");
        var failures = 0;
        var armed = 0;
        f.Main.Manager.Catalog.File().BeforeAuthorityProjection = id =>
        {
            if (id == f.Owner.Id && Interlocked.CompareExchange(ref armed, 3, 2) == 2)
            {
                Interlocked.Increment(ref failures);
                throw new IOException("projection failed once");
            }
        };
        f.Owner.Entry.BeforeCanonicalNotification = () =>
        {
            if (ToolRowLast(f))
                Interlocked.CompareExchange(ref armed, 2, 1);
            return Task.CompletedTask;
        };
        JsonObject? result = null;
        string? next = null;
        await f.RunAsync(
            "first input",
            async peer =>
            {
                var (_, mcp) = await peer.OpenAsync("s");
                var prompt = await peer.NextAsync("session/prompt");
                await EnqueueAsync(f, "steer now");
                Interlocked.Exchange(ref armed, 1);
                result = await InboundMcpFixture.CallAsync(mcp, "ctl", WriteCall(output, "one"));
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.Null(f.Failure);
        Assert.Equal(1, failures);
        // The call reports the failure as before.
        Assert.True(result!["isError"]!.GetValue<bool>());
        Assert.DoesNotContain("steer now", result.ToJsonString());
        var steer = UserRow(f, "steer now");
        Assert.Empty(f.Owner.Entry.Snapshot().Queue);
        // The completed turn's checkpoint save kept the frontier the commit published.
        Assert.Equal("complete", f.Checkpoint["status"]!.GetValue<string>());
        Assert.True(SessionWait.Number(f.Checkpoint["submittedThroughSeq"]) >= Seq(steer));
        await f.RunAsync(
            "second input",
            async peer =>
            {
                await peer.OpenAsync();
                var prompt = await peer.NextAsync("session/prompt");
                next = prompt["params"]!["prompt"]!.ToJsonString();
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.Contains("second input", next);
        Assert.DoesNotContain("steer now", next);
    }
}
