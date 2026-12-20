using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tests.Hosted;

namespace Foxwarm.Tests;

[Trait("Backend", "neutral")]
public sealed class TaskReminderHistoryTests
{
    private const string ReminderText = "Continue the active tasks:";

    private static HttpResponseMessage Success() =>
        new(HttpStatusCode.OK)
        {
            Content = new StringContent(
                "data: {\"type\":\"response.completed\",\"response\":{\"output\":[{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"done\"}]}]}}\n\n",
                Encoding.UTF8,
                "text/event-stream"
            ),
        };

    private static HttpResponseMessage Failure(HttpStatusCode status) =>
        new(status)
        {
            Content = new StringContent("{\"error\":{\"message\":\"owned provider rejection\"}}"),
        };

    private static int Occurrences(string text, string value)
    {
        var count = 0;
        for (
            var index = text.IndexOf(value, StringComparison.Ordinal);
            index >= 0;
            index = text.IndexOf(value, index + value.Length, StringComparison.Ordinal)
        )
            count++;
        return count;
    }

    private static HistoryMessage[] Reminders(IEnumerable<HistoryMessage> history) =>
        history
            .Where(row =>
                row.Data.TryGetProperty("__meta", out var meta)
                && meta.TryGetProperty(TaskReminder.MetaKey, out var flag)
                && flag.ValueKind == JsonValueKind.True
            )
            .ToArray();

    private static string Role(HistoryMessage row) => row.Data.GetProperty("role").GetString()!;

    /// <summary>Runs ordinary user turns; each adds one user and one model visible message.</summary>
    private static async Task Turns(Fixture fixture, int count)
    {
        for (var turn = 0; turn < count; turn++)
        {
            await fixture.Enqueue($"turn {fixture.Turns++}");
            await fixture.Run();
        }
    }

    [Fact]
    public async Task Interrupted_due_request_survives_restart_and_continue_sends_the_same_row_once()
    {
        using var root = new TempDirectory();
        var failDue = false;
        string? taskId;
        using (
            var first = new Fixture(
                root.Path,
                _ => failDue ? Failure(HttpStatusCode.BadRequest) : Success()
            )
        )
        {
            await first.CreateTaskAsync("Ship the release");
            taskId = first.TaskId;
            await Turns(first, 15);
            failDue = true;
            await Turns(first, 1);
            Assert.Single(Reminders(first.History()));
            Assert.True(first.Owner.Metadata().LlmFailed);
            // The failed request leaves the turn continuable; the reminder does not change that.
            Assert.True(SessionContinuation.IsIncomplete(first.History()));
        }

        using var second = new Fixture(root.Path, _ => Success(), restore: true);
        second.TaskId = taskId;
        var restored = second.History();
        Assert.Single(Reminders(restored));
        Assert.True(SessionContinuation.IsIncomplete(restored));

        await second.Runner.ProcessQueueAsync("s", retry: true);
        var history = second.History();
        Assert.Single(Reminders(history));
        Assert.Equal("model", Role(history[^1]));
        Assert.Equal(1, Occurrences(Assert.Single(second.Bodies), ReminderText));
        Assert.False(SessionContinuation.IsIncomplete(history));

        // Restarted progress is retained: the next reminder still needs a full new interval.
        second.Turns = 16;
        await Turns(second, 14);
        Assert.Single(Reminders(second.History()));
        await Turns(second, 1);
        Assert.Equal(2, Reminders(second.History()).Length);
    }

    [Fact]
    public async Task Stop_during_the_reminder_write_keeps_the_reminder_for_Continue()
    {
        using var root = new TempDirectory();
        var sessions = Path.Combine(root.Path, "state", "sessions");
        Fixture? fixture = null;
        Task? stopping = null;
        var armed = false;
        string? taskId;
        // Stop arrives while the write that carries the due reminder waits for its rename.
        using (
            var running = new Fixture(
                root.Path,
                _ => Success(),
                stage: stage =>
                {
                    if (
                        !armed
                        || stage != AtomicJsonWriteStage.BeforeRename
                        || !Directory
                            .GetFiles(sessions, "s.json.tmp-*")
                            .Any(file => File.ReadAllText(file).Contains(ReminderText))
                    )
                        return;
                    armed = false;
                    stopping = fixture!.Owner.Registry.Control.StopAsync("s");
                }
            )
        )
        {
            fixture = running;
            await running.CreateTaskAsync("Ship the release");
            taskId = running.TaskId;
            await Turns(running, 15);
            armed = true;
            await Turns(running, 1);
            Assert.NotNull(stopping);
            await stopping!;
            Assert.False(armed);
            // The reminder was taken, so it is persisted although the turn stopped.
            var stopped = running.History();
            Assert.Single(Reminders(stopped));
            Assert.NotEqual("model", Role(stopped[^1]));
        }

        // After a restart, Continue sends the persisted reminder once.
        using var second = new Fixture(root.Path, _ => Success(), restore: true);
        second.TaskId = taskId;
        Assert.Single(Reminders(second.History()));
        await second.Runner.ProcessQueueAsync("s", retry: true);
        var history = second.History();
        Assert.Single(Reminders(history));
        Assert.Equal("model", Role(history[^1]));
        Assert.Equal(1, Occurrences(Assert.Single(second.Bodies), ReminderText));
    }

    private sealed class Peer(Fixture fixture) : HttpMessageHandler
    {
        protected override async Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken token
        )
        {
            var attempt = ++fixture.Attempts;
            fixture.Bodies.Add(await request.Content!.ReadAsStringAsync(token));
            return fixture.Response(attempt);
        }
    }

    private sealed class Fixture : IDisposable
    {
        private readonly HttpClient http;
        internal readonly Func<int, HttpResponseMessage> Response;
        internal readonly SessionOwner Owner;
        internal readonly PersistentSessionAuthorityStore Store;
        internal readonly HostModels Models;
        internal readonly ModelRequestOwner Requests;
        internal readonly TaskService Tasks;
        internal readonly List<string> Bodies = [];
        internal readonly List<int> Delays = [];
        internal int Attempts;
        internal int Turns;
        internal string? TaskId;

        private readonly ITaskRowStore rows;

        internal Fixture(
            string root,
            Func<int, HttpResponseMessage> response,
            bool restore = false,
            Action<AtomicJsonWriteStage>? stage = null
        )
        {
            rows = HostedTestBackend.Active ? HostedTestBackend.Create(root).Tasks : new SqliteTaskRowStore(root);
            Response = response;
            Store = new PersistentSessionAuthorityStore(root, "s", authorityStageHook: stage);
            var options = new ResponsesClientOptions(
                new Uri("http://localhost"),
                "wire",
                "a/wire",
                "",
                "",
                50
            );
            Models = HostModels.ForTest(options);
            Owner = new SessionOwner("s", "main", Models) { Archive = Store.Archive };
            http = new HttpClient(new Peer(this));
            Requests = TestModelOwners.Create(
                http,
                options,
                new ModelRouting(),
                (delay, _) =>
                {
                    Delays.Add(delay);
                    return Task.CompletedTask;
                }
            );
            Tasks = new TaskService(
                null!,
                new TaskStore(rows, id => id, _ => []),
                id => Task.FromResult<string?>(id),
                _ => Task.FromResult<long?>(null),
                _ => Task.FromResult<string?>("main")
            );
            var agents = new AgentCatalog(root, Path.Combine(root, "work"));
            var memory = new AgentMemory(agents, new Skills(agents, Path.Combine(root, "skills")));
            var chat = new SessionChatService(
                Requests,
                options,
                Owner,
                Models,
                memory,
                (_, _) => { },
                tasks: Tasks
            );
            Owner.Registry = new SessionRegistry(Store, chat);
            Owner.Registry.Add("s", restore ? Store.LoadAsync("s").GetAwaiter().GetResult() : null);
            Owner.EnableCommittedNotifications();
            Owner.Registry.TriggerOverride = _ => Task.CompletedTask;
            Owner.Registry.OnTurnFailure = (error, durable) =>
                Owner.PresentFailureAsync(error, durable);
        }

        internal SessionTurnRunner Runner => Owner.Registry.Runner;

        internal async Task CreateTaskAsync(string title)
        {
            // A self-created, self-owned active task anchored before any Session message.
            await Tasks.MigrateLegacyGoalAsync("s", title, 0);
            TaskId = rows.Run(TaskRowAccess.Read, db => db.FindLegacyGoal(["s"]));
        }

        internal HistoryMessage[] History() =>
            Owner.Entry.WithState(state => state.History.Snapshot()).ToArray();

        internal Task Enqueue(string text) =>
            Owner.Registry.Ingress.EnqueueAsync(
                "s",
                QueueItem.UserText(text, clientMessageId: text)
            );

        internal Task Run() => Owner.Registry.Runner.ProcessQueueAsync("s");

        public void Dispose()
        {
            Tasks.Dispose();
            http.Dispose();
        }
    }
}
