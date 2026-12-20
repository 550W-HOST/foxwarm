using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class LlmFailureStateTests
{
    private static TaskCompletionSource Signal() =>
        new(TaskCreationOptions.RunContinuationsAsynchronously);

    private static HttpResponseMessage Failure(HttpStatusCode status = HttpStatusCode.BadRequest) =>
        new(status)
        {
            Content = new StringContent("{\"error\":{\"message\":\"owned provider rejection\"}}"),
        };

    private static string State(SessionOwner owner) =>
        owner.RuntimeSnapshot()["state"]!.GetValue<string>();

    [Theory]
    [InlineData(1)]
    [InlineData(6)]
    public async Task Real_terminal_failure_settles_only_after_the_retry_callback_and_survives_reopen(
        int attempts
    )
    {
        using var fixture = new Provider(_ =>
            Failure(attempts == 1 ? HttpStatusCode.BadRequest : HttpStatusCode.ServiceUnavailable)
        );
        var owner = fixture.Owner;
        var terminal = Signal();
        var release = Signal();
        var originalFailure = owner.Registry.OnTurnFailure!;
        owner.Registry.OnTurnFailure = async (error, durable) =>
        {
            Assert.IsType<ModelRequestException>(error);
            Assert.Equal("requesting-model", State(owner));
            Assert.Null(owner.Entry.Snapshot().Meta["llmFailed"]);
            terminal.TrySetResult();
            await release.Task;
            await originalFailure(error, durable);
        };
        await fixture.Enqueue("fail");
        var running = fixture.Run();
        try
        {
            await terminal.Task.WaitAsync(TimeSpan.FromSeconds(10));
            Assert.True(owner.Entry.Snapshot().Busy);
            Assert.True(owner.RuntimeSnapshot()["retry"]!["final"]!.GetValue<bool>());
            Assert.Equal(attempts, fixture.Attempts);
            Assert.Equal(attempts - 1, fixture.Delays.Count);
        }
        finally
        {
            release.TrySetResult();
            await running;
        }
        Assert.Equal("llm-failed", State(owner));
        Assert.False(owner.Metadata().Busy);
        Assert.True(owner.Metadata().LlmFailed);
        Assert.Null(owner.RuntimeSnapshot()["retry"]);
        Assert.Equal(
            "llm-failed",
            WebUiContract.Session(owner.Entry.Snapshot(), fixture.Models, false, false)[
                "runtimeState"
            ]!["state"]!.GetValue<string>()
        );
        var reopened = (await fixture.Store.LoadAsync("s"))!;
        Assert.False(reopened.Busy);
        Assert.True(reopened.Meta["llmFailed"]!.GetValue<bool>());
        Assert.Equal(
            1,
            reopened.History.Count(row =>
                row.Data.GetProperty("__meta").TryGetProperty("noticeType", out var type)
                && type.GetString() == "llm-retry"
            )
        );
    }

    [Fact]
    public async Task Compaction_failure_keeps_its_title_alongside_the_platform_refusal()
    {
        using var fixture = new Provider(_ => Failure());
        var retry = new ModelRetryEvent(
            1, 6, "platform-budget", "Budget exhausted.", "shared/chat", null,
            Final: true,
            Platform: new("platform_budget_exhausted", "2026-12-21T17:05:00Z")
        );
        var error = new ModelRequestException(retry.Reason, retry, ModelRequestScope.CompactPlan);
        await fixture.Owner.PresentFailureAsync(error, true, "compaction", "plan");

        var saved = (await fixture.Store.LoadAsync("s"))!;
        var meta = Assert.Single(saved.History).ToJson()["__meta"]!;
        Assert.Equal("Compaction failed", (string?)meta["sessionNotice"]!["title"]);
        Assert.Equal("platform_budget_exhausted", (string?)meta["retry"]!["code"]);
    }

    private sealed class Peer(Provider fixture) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken token
        )
        {
            var attempt = ++fixture.Attempts;
            token.ThrowIfCancellationRequested();
            return Task.FromResult(fixture.response(attempt));
        }
    }

    private sealed class Provider : IDisposable
    {
        private readonly TempDirectory temp = new();
        private readonly HttpClient http;
        internal readonly Func<int, HttpResponseMessage> response;
        internal readonly SessionOwner Owner;
        internal readonly PersistentSessionAuthorityStore Store;
        internal readonly HostModels Models;
        private readonly ResponsesClientOptions options;
        internal readonly ModelRequestOwner Requests;
        internal int Attempts;
        internal readonly List<int> Delays = [];

        internal Provider(
            Func<int, HttpResponseMessage> response,
            Action<AtomicJsonWriteStage, string>? stage = null,
            Func<int, CancellationToken, Task>? delay = null
        )
        {
            this.response = response;
            Store = new PersistentSessionAuthorityStore(
                temp.Path,
                "s",
                authorityStageHook: value => stage?.Invoke(value, temp.Path)
            );
            options = new(new Uri("http://localhost"), "wire", "a/wire", "", "", 50);
            Models = HostModels.ForTest(options);
            Owner = new SessionOwner("s", "main", Models) { Archive = Store.Archive };
            http = new HttpClient(new Peer(this));
            Requests = TestModelOwners.Create(
                http,
                options,
                new ModelRouting(),
                (milliseconds, token) =>
                {
                    Delays.Add(milliseconds);
                    return delay?.Invoke(milliseconds, token) ?? Task.CompletedTask;
                }
            );
            var agents = new AgentCatalog(temp.Path, Path.Combine(temp.Path, "work"));
            var memory = new AgentMemory(
                agents,
                new Skills(agents, Path.Combine(temp.Path, "skills"))
            );
            var chat = new SessionChatService(
                Requests,
                options,
                Owner,
                Models,
                memory,
                (_, _) => { }
            );
            Owner.Registry = new SessionRegistry(Store, chat);
            Owner.Registry.Add("s");
            Owner.EnableCommittedNotifications();
            Owner.Registry.TriggerOverride = _ => Task.CompletedTask;
            Owner.Registry.OnTurnFailure = (error, durable) =>
                Owner.PresentFailureAsync(error, durable);
        }

        internal Task<ChatResult> Request(ModelRequestScope scope) =>
            Requests.RequestAsync(
                "s",
                Models,
                Models.DefaultKey,
                null,
                "cache",
                "turn",
                [],
                (_, _) => Task.FromResult("instructions"),
                null,
                null,
                null,
                null,
                default,
                scope
            );

        internal Task Enqueue(string text) =>
            Owner.Registry.Ingress.EnqueueAsync(
                "s",
                QueueItem.UserText(text, clientMessageId: text)
            );

        internal Task Run() => Owner.Registry.Runner.ProcessQueueAsync("s");

        public void Dispose()
        {
            http.Dispose();
            temp.Dispose();
        }
    }
}
