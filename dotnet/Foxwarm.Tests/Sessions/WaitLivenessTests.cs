using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class WaitLivenessTests
{
    private static SessionManager Manager(string root, Peer peer) =>
        new(
            Path.Combine(root, "data"),
            Path.Combine(root, "work"),
            peer.Options,
            HostModels.ForTest(peer.Options)
        );

    private static async Task Settle(SessionManager manager)
    {
        await Task.Delay(800);
        foreach (var owner in manager.Owners())
        {
            await owner.DrainForegroundAsync().WaitAsync(TimeSpan.FromSeconds(10));
            Assert.Null(owner.Entry.LastBackgroundProcessorFailure);
        }
    }

    private sealed class Peer : IAsyncDisposable
    {
        private readonly HttpListener listener = new();
        private readonly CancellationTokenSource stop = new();
        private readonly Task loop;
        private readonly List<Task> responses = [];
        internal readonly ConcurrentQueue<JsonObject> Requests = new();
        internal ResponsesClientOptions Options { get; }

        internal Peer()
        {
            var reserve = new TcpListener(IPAddress.Loopback, 0);
            reserve.Start();
            var port = ((IPEndPoint)reserve.LocalEndpoint).Port;
            reserve.Stop();
            var uri = new Uri("http://127.0.0.1:" + port);
            Options = new(uri, "wire", "a/wire", "", "", 713);
            listener.Prefixes.Add(uri + "/");
            listener.Start();
            loop = Serve();
        }

        private async Task Serve()
        {
            try
            {
                while (!stop.IsCancellationRequested)
                {
                    var context = await listener.GetContextAsync().WaitAsync(stop.Token);
                    responses.Add(Respond(context));
                }
            }
            catch (Exception error)
                when (stop.IsCancellationRequested
                    && error
                        is OperationCanceledException
                            or HttpListenerException
                            or ObjectDisposedException
                ) { }
        }

        private async Task Respond(HttpListenerContext context)
        {
            Requests.Enqueue(
                JsonNode
                    .Parse(await new StreamReader(context.Request.InputStream).ReadToEndAsync())!
                    .AsObject()
            );
            var payload = new JsonObject
            {
                ["type"] = "response.completed",
                ["response"] = new JsonObject
                {
                    ["id"] = "synthetic-liveness",
                    ["output"] = new JsonArray(
                        new JsonObject
                        {
                            ["type"] = "message",
                            ["role"] = "assistant",
                            ["content"] = new JsonArray(
                                new JsonObject
                                {
                                    ["type"] = "output_text",
                                    ["text"] = "Synthetic diagnostic received.",
                                }
                            ),
                        }
                    ),
                    ["usage"] = new JsonObject { ["input_tokens"] = 10, ["output_tokens"] = 3 },
                },
            };
            context.Response.ContentType = "text/event-stream";
            await context.Response.OutputStream.WriteAsync(
                Encoding.UTF8.GetBytes("data: " + payload.ToJsonString() + "\n\n")
            );
            context.Response.Close();
        }

        public async ValueTask DisposeAsync()
        {
            stop.Cancel();
            listener.Stop();
            await loop;
            await Task.WhenAll(responses);
            listener.Close();
            stop.Dispose();
        }
    }

    [Fact]
    public async Task Ordinary_wait_all_reports_and_user_interruption_keep_their_queue_transitions()
    {
        using var temp = new TempDirectory();
        await using var peer = new Peer();
        await using var manager = Manager(temp.Path, peer);
        await manager.LoadAsync();
        var owner = await manager.CreateNamedAsync("main", "waiter", null, null);
        var first = await manager.CreateNamedAsync("main", "first", null, null);
        var second = await manager.CreateNamedAsync("main", "second", null, null);
        var args = new JsonObject
        {
            ["waitAllSessions"] = new JsonArray(first.Id, second.Id),
            ["wakeIfNoActivityAfterSeconds"] = 3600,
        };
        QueueItem Report(string source) =>
            new(
                QueueItemType.Intersession,
                [new JsonObject { ["text"] = "report from " + source }],
                SourceSessionId: source
            );
        await manager.DeclareWaitAsync(owner, args);
        Assert.True(await owner.Entry.SaveLane.AdmitAsync(Report(first.Id), SaveKind.Strict));
        Assert.Empty(owner.Entry.Snapshot().Queue);
        Assert.Single(owner.Entry.Snapshot().Meta["wait"]!["waitAll"]!["deferredQueue"]!.AsArray());
        Assert.True(await owner.Entry.SaveLane.AdmitAsync(Report(second.Id), SaveKind.Strict));
        Assert.Null(owner.WaitSnapshot());
        Assert.Equal(
            new[] { first.Id, second.Id },
            owner.Entry.Snapshot().Queue.Select(item => item.SourceSessionId)
        );
        await owner.StartProcessing();
        await Settle(manager);
        await manager.DeclareWaitAsync(owner, args);
        await owner.Entry.SaveLane.AdmitAsync(Report(first.Id), SaveKind.Strict);
        await owner.Entry.SaveLane.AdmitAsync(QueueItem.UserText("interrupt"), SaveKind.Strict);
        var queued = owner.Entry.Snapshot().Queue;
        Assert.Null(owner.WaitSnapshot());
        Assert.Equal(3, queued.Count);
        Assert.Equal(first.Id, queued[0].SourceSessionId);
        Assert.Equal(QueueItemType.User, queued[1].Type);
        Assert.Contains("wait-all-pending", queued[2].Parts![0].ToJsonString());
        Assert.Contains(second.Id, queued[2].Parts![0].ToJsonString());
        await owner.StartProcessing();
        await Settle(manager);
        Assert.Equal(2, peer.Requests.Count);
    }
}
