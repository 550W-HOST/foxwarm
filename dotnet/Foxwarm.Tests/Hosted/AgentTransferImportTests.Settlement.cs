using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Sessions;
using Foxwarm.Transfer;
using Npgsql;
using static Foxwarm.Tests.AgentTransferHttpTests;
using static Foxwarm.Tests.PortablePackageTests;
using static Foxwarm.Tests.StandaloneTransferTests;

namespace Foxwarm.Tests.Hosted;

public sealed partial class AgentTransferImportTests
{
    // Hold the first quota read after the confirmation write. This opens the
    // same window as online object preparation without depending on S3 latency.
    internal static async Task DuringPreparation(
        HostedTestDatabase db,
        HttpClient client,
        string path,
        JsonObject confirmation,
        Func<Task> change
    )
    {
        await using var blocker = new NpgsqlConnection(db.SuperuserConnectionString);
        await blocker.OpenAsync();
        await using var tx = await blocker.BeginTransactionAsync();
        await using (
            var cmd = new NpgsqlCommand(
                "LOCK TABLE agent_import_charges IN ACCESS EXCLUSIVE MODE",
                blocker,
                tx
            )
        )
            await cmd.ExecuteNonQueryAsync();
        var accepted = await Job(await client.PostAsJsonAsync(path + "/commit", confirmation));
        Assert.Equal("preparing", (string?)accepted["progress"]!["phase"]);
        await change();
        await tx.RollbackAsync();
    }

    internal static async Task<JsonObject> WaitForPhase(
        HttpClient client,
        string path,
        string phase
    )
    {
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(45));
        while (true)
        {
            var status = await Job(await client.GetAsync(path, limit.Token), HttpStatusCode.OK);
            if ((string?)status["progress"]!["phase"] == phase)
                return status;
            Assert.True((string?)status["state"] == "confirmed", status.ToJsonString());
            await Task.Delay(50, limit.Token);
        }
    }

    private static async Task Until(Func<bool> done)
    {
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        while (!done())
            await Task.Delay(40, limit.Token);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Preparation_settles_live_turns_and_preserves_new_queue_input(bool outlast)
    {
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        var db = harness.Database;
        var retire = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var returned = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        string path;
        try
        {
            await using (
                var owner = await Start(
                    harness,
                    () =>
                    {
                        retire.TrySetResult();
                        return returned.Task;
                    }
                )
            )
            {
                var client = owner.Client;
                var sessions = owner.Main.Sessions;
                await harness.InstallModelsAsync(owner);
                await HostedRuntimeHarness.TurnsAsync(client, "chat", 1);
                await HostedRuntimeHarness.TurnsAsync(client, "inbox", 0);
                await Until(() => !sessions.HasDrainWork);
                var chat = await sessions.RequiredAsync("chat");
                var inbox = await sessions.RequiredAsync("inbox");
                path = await Upload(client, await File.ReadAllBytesAsync(Golden));
                var preview = await Plan(client, path, "previous");
                var approved = Confirm(preview);
                Task<object?> Stage() =>
                    db.ScalarAsync(
                        "SELECT xmin::text FROM agent_transfer_stage WHERE kind='agent'"
                    );
                var original = await Stage();
                Assert.NotNull(original);
                async Task Send(string id, string text) =>
                    Assert.Equal(
                        HttpStatusCode.Accepted,
                        (
                            await client.PostAsJsonAsync($"api/sessions/{id}/message", new { text })
                        ).StatusCode
                    );
                try
                {
                    await DuringPreparation(
                        db,
                        client,
                        path,
                        approved,
                        async () =>
                        {
                            harness.HoldModelReplies = release.Task;
                            var requests = harness.ModelRequests;
                            await Send("chat", "Running at preparation time");
                            await Until(() => harness.ModelRequests > requests);
                        }
                    );
                    await WaitForPhase(client, path, "settling");
                    // New work at the active owner must not steer its old request;
                    // work at an idle owner must not claim a new processor.
                    await Send("chat", "A queued follow-up");
                    await Send("inbox", "An inbound message");
                    // A polling adapter can redeliver a request before observing
                    // its acknowledgement. Both the input and receipt survive.
                    var runtime = new SessionRuntime(sessions);
                    Task Deliver() =>
                        runtime.SubmitChannelAsync(
                            inbox,
                            QueueItem.UserText("Channel message"),
                            polled: true,
                            receipt: "channel:42"
                        );
                    await Deliver();
                    await Deliver();
                    await sessions.Timers.CreateAsync(
                        Timers.MainTimers.CreateRow(
                            "inbox",
                            new() { ["message"] = "A due timer", ["at"] = TransferJob.Now + 300 },
                            new()
                        ),
                        default
                    );
                    await Until(() => inbox.Entry.Snapshot().Queue.Count == 3);
                    Assert.False(inbox.Processing);
                    Assert.False(inbox.Entry.HasProcessor);
                    Assert.Single(chat.Entry.Snapshot().Queue);
                    Assert.False(retire.Task.IsCompleted);
                    if (outlast)
                    {
                        var busy = await WaitForPhase(client, path, "preview");
                        Assert.Equal("busy", (string?)busy["error"]!["code"]);
                        Assert.Contains(
                            busy["error"]!["sessionIds"]!.AsArray(),
                            id => (string?)id == "chat"
                        );
                        Assert.NotNull(busy["planRevision"]);
                        Assert.NotEqual(
                            (string?)preview["planRevision"],
                            (string?)busy["planRevision"]
                        );
                        Assert.Equal(1, (int)busy["attempt"]!);
                        Assert.True(JsonNode.DeepEquals(preview["report"], busy["report"]));
                        var replay = await Job(
                            await client.PostAsJsonAsync(path + "/commit", approved)
                        );
                        Assert.Equal("preview", (string?)replay["state"]);
                        Assert.False(retire.Task.IsCompleted);
                        // The gate has reopened even though the long turn is still active.
                        await Until(() => inbox.Entry.HasProcessor);
                        release.TrySetResult();
                        await Until(() => !sessions.HasDrainWork);
                        var ready = await Job(
                            await client.PostAsJsonAsync(path + "/commit", Confirm(busy))
                        );
                        Assert.Null(ready["error"]);
                    }
                    release.TrySetResult();
                    await retire.Task.WaitAsync(TimeSpan.FromSeconds(15));
                    Assert.Equal(original, await Stage());
                    if (!outlast)
                    {
                        Assert.Single(chat.Entry.Snapshot().Queue);
                        Assert.Equal(3, inbox.Entry.Snapshot().Queue.Count);
                    }
                    Assert.False(sessions.HasDrainWork);
                }
                finally
                {
                    release.TrySetResult();
                }
            }
            await using var next = await Start(harness);
            returned.TrySetResult();
            var status = await Job(await next.Client.GetAsync(path), HttpStatusCode.OK);
            Assert.True((string?)status["state"] == "complete", status.ToJsonString());
            var manager = next.Main.Sessions;
            await Until(() => !manager.HasDrainWork);
            async Task Answered(string id, params string[] messages)
            {
                var history = await next.Client.GetStringAsync($"api/sessions/{id}/history");
                foreach (var text in messages)
                {
                    Assert.Contains(text, history);
                    Assert.True(
                        history.LastIndexOf("done-reply", StringComparison.Ordinal)
                            > history.IndexOf(text, StringComparison.Ordinal),
                        history
                    );
                }
            }
            await Answered("chat", "A queued follow-up");
            await Answered("inbox", "An inbound message", "Channel message", "A due timer");
        }
        finally
        {
            returned.TrySetResult();
        }
    }

    [Fact]
    public async Task Preparation_refreshes_the_model_plan_without_revalidating_the_upload()
    {
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        var db = harness.Database;
        string path;
        await using (var owner = await Start(harness))
        {
            var client = owner.Client;
            await harness.InstallModelsAsync(owner);
            var package = await Encode([
                Agent,
                new PortableMember("work", "main", [], null, "Work", false, true, null),
                new PortableBranch("work", null, 0, 0, 1000, 1000),
                new PortableAuthority(
                    "work",
                    "main",
                    1,
                    0,
                    0,
                    1,
                    1,
                    "local/wire",
                    "low",
                    "local/new",
                    "medium"
                ),
            ]);
            path = await Upload(client, package);
            var preview = await Plan(client, path, "previous");
            Assert.Equal("local/wire", (string?)preview["report"]!["defaultModel"]);
            Assert.Equal(1, (int)preview["report"]!["totals"]!["modelFallback"]!);
            var original = await db.ScalarAsync(
                "SELECT xmin::text FROM agent_transfer_stage WHERE kind='session'"
            );
            await DuringPreparation(
                db,
                client,
                path,
                Confirm(preview),
                async () =>
                {
                    var saved = await client.PostAsJsonAsync(
                        "api/setup/models",
                        new
                        {
                            yaml = harness.Models.Replace("wire", "new", StringComparison.Ordinal),
                        }
                    );
                    Assert.True(saved.IsSuccessStatusCode, await saved.Content.ReadAsStringAsync());
                }
            );
            var revised = await WaitForPhase(client, path, "preview");
            Assert.Equal("stale_plan", (string?)revised["error"]!["code"]);
            Assert.Equal("local/new", (string?)revised["report"]!["defaultModel"]);
            Assert.NotEqual((string?)preview["planRevision"], (string?)revised["planRevision"]);
            var details = revised["report"]!["details"]!.AsArray();
            var paged = await Job(await client.GetAsync(path + "/report"), HttpStatusCode.OK);
            Assert.True(JsonNode.DeepEquals(details, paged["items"]));
            Assert.Contains(
                details,
                row =>
                    (string?)row!["kind"] == "modelFallback" && (string?)row["name"] == "local/wire"
            );
            Assert.Contains(
                details,
                row => (string?)row!["kind"] == "model" && (string?)row["name"] == "local/new"
            );
            var stale = await Job(
                await client.PostAsJsonAsync(path + "/commit", Confirm(preview)),
                HttpStatusCode.Conflict
            );
            Assert.Equal("stale_plan", (string?)stale["code"]);
            await Job(await client.PostAsJsonAsync(path + "/commit", Confirm(revised)));
            await AwaitHandoff(client, path);
            Assert.Equal(
                original,
                await db.ScalarAsync(
                    "SELECT xmin::text FROM agent_transfer_stage WHERE kind='session'"
                )
            );
        }
        await using var next = await Start(harness);
        Assert.Equal(
            "complete",
            (string?)(await Job(await next.Client.GetAsync(path), HttpStatusCode.OK))["state"]
        );
        var root = (await next.Main.Sessions.RequiredAsync("previous/work"))
            .Entry.Snapshot()
            .AuthorityEnvelope;
        Assert.Null(root["model"]);
        Assert.Null(root["effort"]);
        Assert.Equal("local/new", (string?)root["childModelDefault"]);
        Assert.Equal("medium", (string?)root["childEffortDefault"]);
    }

    [Fact]
    public async Task New_destination_references_reopen_a_blocked_preview_with_paged_conflicts()
    {
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        await using var owner = await Start(harness);
        var client = owner.Client;
        var ids = Enumerable.Range(0, 105).Select(i => $"work-{i:D3}").ToArray();
        var body = await Encode([
            Agent,
            .. ids.Select(id => new PortableMember(id, "main", [], null, null, false, false, null)),
            .. ids.Select(id => new PortableBranch(id, null, 0, 0, 1000, 1000)),
            .. ids.Select(id => new PortableAuthority(
                id,
                "main",
                1,
                0,
                0,
                1,
                1,
                null,
                null,
                null,
                null
            )),
        ]);
        var path = await Upload(client, body);
        var original = await Plan(client, path, "previous");
        var storage = (PostgresStorageContext)owner.Main.Sessions.Storage;
        await DuringPreparation(
            harness.Database,
            client,
            path,
            Confirm(original),
            () =>
            {
                var channels = new JsonObject();
                foreach (var id in ids)
                    channels["test:" + id] = new JsonObject { ["sessionId"] = "previous/" + id };
                storage.Database.Write(tx =>
                    tx.Execute(
                        """
                        INSERT INTO state_documents(name,text) VALUES('channels',$1)
                        ON CONFLICT (tenant_id,name) DO UPDATE SET text=excluded.text,generation=state_documents.generation+1
                        """,
                        new JsonObject { ["channels"] = channels }.ToJsonString()
                    )
                );
                return Task.CompletedTask;
            }
        );
        var blocked = await WaitForPhase(client, path, "preview");
        Assert.Null(blocked["planRevision"]);
        Assert.Equal("stale_plan", (string?)blocked["error"]!["code"]);
        Assert.Equal(105, (int)blocked["report"]!["conflictCount"]!);
        var offset = (int)original["report"]!["detailCount"]!;
        var more = await Job(
            await client.GetAsync(path + "/report?offset=" + offset),
            HttpStatusCode.OK
        );
        Assert.Equal(5, more["items"]!.AsArray().Count);
        Assert.Equal("previous/work-104", (string?)more["items"]![4]!["name"]);
        Assert.NotNull((await Plan(client, path, "alternative"))["planRevision"]);
    }

    [Fact]
    public async Task Unrelated_shutdown_during_preparation_reports_interruption()
    {
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        var owner = await Start(harness);
        Task? shutdown = null;
        string path;
        try
        {
            path = await Upload(owner.Client, await File.ReadAllBytesAsync(Golden));
            var plan = await Plan(owner.Client, path, "previous");
            await DuringPreparation(
                harness.Database,
                owner.Client,
                path,
                Confirm(plan),
                async () =>
                {
                    shutdown = owner.DisposeAsync().AsTask();
                    await Until(() => !owner.Main.Sessions.Accepting);
                }
            );
        }
        finally
        {
            await (shutdown ?? owner.DisposeAsync().AsTask());
        }
        await using var next = await Start(harness);
        var job = await Job(await next.Client.GetAsync(path), HttpStatusCode.OK);
        Assert.Equal("failed", (string?)job["state"]);
        Assert.Equal("interrupted", (string?)job["error"]!["code"]);
        Assert.Null(next.Main.Sessions.Catalog.Get("previous/work"));
    }
}
