using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm;
using Foxwarm.Images;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// Runs against the file and the hosted stores (Hosted/Fixtures/HostedTestBackend.cs).
[Trait("Backend", "neutral")]
public sealed partial class CompactLifecycleTests
{
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task StandaloneCompactionHonorsTheOriginatingTurnSlot(bool fromTurn)
    {
        await using var fixture = await CompactFixture.CreateAsync(false, false);
        await fixture.SeedAsync();
        var slots = new Foxwarm.Limits.AdmissionSlots(1);
        fixture.Owner.Registry.TurnAdmission = slots.EnterAsync;
        using var held = await slots.EnterAsync();
        var source = new SessionRegistry(new InMemorySessionAuthorityStore(), new ControlledChat()).Add("source");
        using var turn = source.EnterTurnScope();
        if (fromTurn)
            turn.AttachSlot(held);
        try
        {
            var starting = fixture.Owner.Compactor.StartManualAsync(sourceTurn: fromTurn ? source : null);
            if (!fromTurn)
            {
                Assert.False(starting.IsCompleted);
                Assert.False(fixture.Owner.Metadata().Busy);
                held.Dispose();
            }
            Assert.True((await starting.WaitAsync(TimeSpan.FromSeconds(5))).Started);
            await fixture.Peer.PlanReached.Task.WaitAsync(TimeSpan.FromSeconds(5));
            Assert.True(fixture.Owner.Metadata().Busy);
            // The initiating turn can finish while the independent target is still busy.
            if (fromTurn)
                turn.ReleaseOwnerSlot();
            Assert.Equal(1, slots.InUse);
        }
        finally
        {
            fixture.Peer.ReleasePlan();
            if (fromTurn)
                turn.ReleaseOwnerSlot();
            else
                held.Dispose();
            await fixture.Owner.Compactor.DrainAsync();
        }
        Assert.Equal(0, slots.InUse);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task FailedFirstCompactNotificationLeavesNoRegisteredRun(bool limited)
    {
        await using var f = await CompactFixture.CreateAsync(false, false);
        await f.SeedAsync();
        var slots = new Foxwarm.Limits.AdmissionSlots(1);
        if (limited) f.Owner.Registry.TurnAdmission = slots.EnterAsync;
        void Fail(SessionRuntimeEvent _) => throw new IOException("initial compact notification failed");
        f.Owner.Changed += Fail;
        try { await Assert.ThrowsAsync<IOException>(() => f.Owner.Compactor.StartManualAsync()); }
        finally { f.Owner.Changed -= Fail; }
        Assert.False(f.Owner.Compactor.Active);
        Assert.False(f.Owner.Entry.HasProcessor);
        Assert.Equal(0, slots.InUse);
        await f.Owner.Compactor.DrainAsync().WaitAsync(TimeSpan.FromSeconds(2));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task FailedPostcommitBusyClaimIsStrictlyReleasedBeforeCompactionReturns(bool limited)
    {
        await using var f = await CompactFixture.CreateAsync(false, false);
        await f.SeedAsync();
        var slots = new Foxwarm.Limits.AdmissionSlots(1);
        if (limited) f.Owner.Registry.TurnAdmission = slots.EnterAsync;
        f.FailNextBusyCommit = true;
        var failure = await Assert.ThrowsAsync<AuthorityCommittedException>(() => f.Owner.Compactor.StartManualAsync());
        Assert.Contains("busy commit", failure.ToString());
        Assert.False(f.Owner.Metadata().Busy);
        Assert.False((await f.Store.LoadAsync(f.Owner.Id))!.Busy);
        Assert.False(f.Owner.Compactor.Active);
        Assert.False(f.Owner.Entry.HasProcessor);
        Assert.Equal(0, slots.InUse);
    }

    [Fact]
    public async Task ClosingAdmissionEndsAWaitingStandaloneCompact()
    {
        await using var f = await CompactFixture.CreateAsync(false, false);
        await f.SeedAsync();
        using var closing = new CancellationTokenSource();
        var slots = new Foxwarm.Limits.AdmissionSlots(1);
        f.Owner.Registry.AdmissionClosed = closing.Token;
        f.Owner.Registry.TurnAdmission = slots.EnterAsync;
        using var held = await slots.EnterAsync();
        var starting = f.Owner.Compactor.StartManualAsync();
        try
        {
            Assert.False(starting.IsCompleted);
            closing.Cancel();
            Assert.False((await starting.WaitAsync(TimeSpan.FromSeconds(3))).Started);
            Assert.False(f.Owner.Entry.HasProcessor);
        }
        finally { await f.Owner.Compactor.StopAsync(); }
    }

    [Fact]
    public async Task AFailedStandalonePhasePublicationReturnsTheBusyClaimAndSlot()
    {
        await using var f = await CompactFixture.CreateAsync(false, false);
        await f.SeedAsync();
        var slots = new Foxwarm.Limits.AdmissionSlots(1);
        f.Owner.Registry.TurnAdmission = slots.EnterAsync;
        f.Owner.Changed += _ =>
        {
            if (f.Owner.Compacting) throw new IOException("phase publication failed");
        };
        await Assert.ThrowsAsync<IOException>(() => f.Owner.Compactor.StartManualAsync());
        Assert.False(f.Owner.Compacting);
        Assert.False(f.Owner.Metadata().Busy);
        Assert.False(f.Owner.Entry.HasProcessor);
        Assert.False(f.Owner.Compactor.Active);
        Assert.Equal(0, slots.InUse);
    }

    [Fact]
    public async Task CancellingAWaitingCompactReschedulesItsQueuedInput()
    {
        await using var f = await CompactFixture.CreateAsync(false, false);
        await f.SeedAsync();
        var slots = new Foxwarm.Limits.AdmissionSlots(1);
        f.Owner.Registry.TurnAdmission = slots.EnterAsync;
        using var held = await slots.EnterAsync();
        var wake = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var starting = f.Owner.Compactor.StartManualAsync();
        f.Owner.Registry.TriggerOverride = _ =>
        {
            if (!f.Owner.Entry.HasProcessor) wake.TrySetResult();
            return Task.CompletedTask;
        };
        await f.Owner.Registry.Ingress.EnqueueAsync(f.Owner.Id, QueueItem.UserText("next input"));
        await f.Owner.Compactor.StopAsync();
        Assert.False((await starting).Started);
        await wake.Task.WaitAsync(TimeSpan.FromSeconds(3));
    }

    [Fact]
    public async Task A_retried_planner_request_keeps_its_round_until_it_has_a_result()
    {
        await using var fixture = await CompactFixture.CreateAsync();
        await fixture.SeedAsync();
        var retries = new System.Collections.Concurrent.ConcurrentQueue<JsonObject>();
        fixture.Owner.Changed += _ =>
        {
            if (fixture.Owner.RuntimeSnapshot()["compaction"] is JsonObject compact
                && compact["retry"] is JsonObject)
                retries.Enqueue(compact);
        };
        fixture.Peer.RetryPlanOnce = true;
        fixture.Peer.ReleasePlan();
        await fixture.Owner.Compactor.StartManualAsync();
        await fixture.Owner.DrainAsync().WaitAsync(TimeSpan.FromSeconds(15));
        Assert.Equal(2, fixture.Peer.PlannerRequests);
        Assert.NotEmpty(retries);
        Assert.All(retries, compact =>
        {
            Assert.Equal(1, compact["round"]!.GetValue<int>());
            Assert.Equal(2, compact["retry"]!["nextAttempt"]!.GetValue<int>());
            Assert.Equal("waiting-for-model", SessionWait.Text(compact["step"]));
        });
        var completion = Assert.Single(fixture.Owner.Archive.ReadMessages(), row => row.Message["compaction"] is not null);
        Assert.Equal(1, completion.Message["compaction"]!["planner"]!["steps"]!.GetValue<int>());
    }

    [Fact]
    public void Compact_plan_schema_allows_direct_or_repaired_file_submission()
    {
        var definition = CompactPrompt.ToolDefinition();
        var parameters = definition["parameters"]!.AsObject();
        var properties = parameters["properties"]!.AsObject();
        Assert.Equal("string", properties["argsFilePath"]!["type"]!.GetValue<string>());
        Assert.Null(parameters["required"]);
        Assert.NotNull(properties["replaceAsBlocks"]);
    }

    [Fact]
    public async Task Real_main_compaction_repairs_raw_arguments_in_one_owned_operation_and_commits_the_plan()
    {
        var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        var work = Path.Combine(temp.Path, "work");
        Directory.CreateDirectory(work);
        SessionManager? managerForPeer = null;
        var policyPath = Path.Combine(data, "state", "tool-authorization.yaml");
        await using var peer = new ScriptedResponsesSequenceServer(
            9,
            async (index, stream, captured) =>
            {
                var texts = JsonNode.Parse(captured.Body)!["input"]!
                    .AsArray()
                    .OfType<JsonObject>()
                    .SelectMany(row => (row["content"] as JsonArray)?.OfType<JsonObject>() ?? [])
                    .Select(row => SessionWait.Text(row["text"]) ?? "")
                    .ToArray();
                var all = string.Join("\n", texts);
                var match = Regex.Matches(
                    all,
                    "^- M#(\\d+)(?:-#(\\d+))?\\s",
                    RegexOptions.Multiline
                );
                var start = long.Parse(match[0].Groups[1].Value);
                var last = match[^1];
                var end = long.Parse(
                    last.Groups[2].Success ? last.Groups[2].Value : last.Groups[1].Value
                );
                var validBlocks = new JsonArray(
                    new JsonObject
                    {
                        ["level"] = 1,
                        ["sourceKind"] = "message",
                        ["sourceStart"] = start,
                        ["sourceEnd"] = end,
                        ["summary"] = "Repaired compact plan.",
                    }
                );
                var path =
                    index <= 1
                        ? null
                        : Directory
                            .EnumerateFiles(
                                Path.Combine(work, "tmp"),
                                "compact-plan-*.json",
                                SearchOption.AllDirectories
                            )
                            .Single();
                JsonObject call;
                if (index == 0)
                    call = FunctionCall(
                        "no-pending-file",
                        "submit_compact_plan",
                        new JsonObject { ["argsFilePath"] = "/tmp/no-pending-compact-plan.json" }
                    );
                else if (index == 1)
                    call = FunctionCall(
                        "malformed",
                        "submit_compact_plan",
                        new JsonObject(),
                        raw: "{\"replaceAsBlocks\":"
                    );
                else if (index == 2)
                    call = FunctionCall(
                        "bad-file-submit",
                        "submit_compact_plan",
                        new JsonObject { ["argsFilePath"] = path! }
                    );
                else if (index == 3)
                    call = FunctionCall(
                        "cancel-all",
                        "edit",
                        new JsonObject
                        {
                            ["filePath"] = path!,
                            ["oldText"] = "{\"replaceAsBlocks\":",
                            ["newText"] = "ignored",
                            ["__cancelAllToolsThisTurn"] = true,
                        }
                    );
                else if (index == 4)
                    call = FunctionCall(
                        "false-control",
                        "edit",
                        new JsonObject
                        {
                            ["filePath"] = path!,
                            ["oldText"] = "{\"replaceAsBlocks\":",
                            ["newText"] = "ignored",
                            ["__cancelTool"] = false,
                        }
                    );
                else if (index == 5)
                    call = FunctionCall(
                        "deny-edit",
                        "edit",
                        new JsonObject
                        {
                            ["filePath"] = path!,
                            ["oldText"] = "{\"replaceAsBlocks\":",
                            ["newText"] = "ignored",
                        }
                    );
                else if (index == 6)
                    call = FunctionCall(
                        "failed-hunk",
                        "edit",
                        new JsonObject
                        {
                            ["apply_patch"] =
                                "*** Begin Patch\n*** Update File: "
                                + path
                                + "\n@@ repair-target\n-old-content-not-in-file\n+required-added-line-tail\n*** End Patch",
                        }
                    );
                else if (index == 7)
                {
                    // Matching the original raw arguments proves the failed hunk left the held file unchanged.
                    var patch =
                        "*** Begin Patch\n*** Update File: "
                        + path
                        + "\n-{\"replaceAsBlocks\":\n+{\"replaceAsBlocks\":"
                        + validBlocks.ToJsonString()
                        + "}\n*** End Patch";
                    call = FunctionCall(
                        "repair-after-deny",
                        "edit",
                        new JsonObject { ["apply_patch"] = patch }
                    );
                }
                else
                {
                    var otherPath = Path.Combine(work, "other-plan.json");
                    await File.WriteAllTextAsync(
                        otherPath,
                        new JsonObject { ["replaceAsBlocks"] = validBlocks }.ToJsonString()
                    );
                    call = FunctionCall(
                        "submit",
                        "submit_compact_plan",
                        new JsonObject { ["argsFilePath"] = otherPath }
                    );
                }
                if (index == 5)
                {
                    Directory.CreateDirectory(Path.GetDirectoryName(policyPath)!);
                    await File.WriteAllTextAsync(
                        policyPath,
                        "version: 1\nrules: [{id: deny-edit, action: deny, match: {tool: {source: node, name: edit}}}]\n"
                    );
                    managerForPeer!.Authorization.Invalidate();
                }
                else if (index == 6)
                {
                    File.Delete(policyPath);
                    managerForPeer!.Authorization.Invalidate();
                }
                var output = new JsonArray(call);
                var payload = new JsonObject
                {
                    ["type"] = "response.completed",
                    ["response"] = new JsonObject
                    {
                        ["id"] = "compact-repair",
                        ["output"] = output,
                    },
                };
                await LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "text/event-stream",
                    Encoding.UTF8.GetBytes("data: " + payload.ToJsonString() + "\n\n")
                );
            }
        );
        var options = new ResponsesClientOptions(peer.BaseUri, "wire", "a/wire", "", "", 20000);
        var models = HostModels.ForTest(options);
        await using var manager = new SessionManager(
            data,
            work,
            options,
            models,
            Path.Combine(AppContext.BaseDirectory, "skills")
        );
        managerForPeer = manager;
        await manager.LoadMainHostAsync();
        var owner = await manager.CreateNamedAsync("main", "compact-repair", null, null);
        owner.Entry.WithState(state =>
        {
            for (var seq = 1; seq <= 8; seq++)
                state.History.Add(
                    new JsonObject
                    {
                        ["role"] = "user",
                        ["parts"] = new JsonArray(
                            new JsonObject
                            {
                                ["text"] = "context " + seq + " " + new string('x', 5000),
                            }
                        ),
                        ["__meta"] = new JsonObject { ["seq"] = seq, ["timestamp"] = seq },
                    }
                );
            state.NextMessageSeq = 9;
            state.Meta["messageCount"] = 8;
        });
        await owner.Entry.SaveLane.SaveStrictAsync();
        var observed = new System.Collections.Concurrent.ConcurrentQueue<(int?, string?)>();
        owner.Changed += _ =>
        {
            if (owner.RuntimeSnapshot()["compaction"] is JsonObject progress)
                observed.Enqueue((progress["round"]?.GetValue<int>(), SessionWait.Text(progress["step"])));
        };
        var before = owner.Entry.Snapshot().History.Count;
        var admission = await owner.Compactor.StartManualAsync();
        Assert.True(admission.Started);
        try
        {
            await owner.Compactor.DrainAsync().WaitAsync(TimeSpan.FromSeconds(30));
        }
        catch (TimeoutException error)
        {
            throw new TimeoutException(
                $"compact drain timeout; provider requests={peer.RequestCount}",
                error
            );
        }
        await owner.DrainAsync().WaitAsync(TimeSpan.FromSeconds(30));
        var journalRows = await manager.Journal.ListAsync(null, "compact-plan", null, null, 20);
        Assert.NotEmpty(journalRows);
        var compactJournal = await manager.Journal.ReconstructAsync(
            journalRows[0]!["requestId"]!.GetValue<string>()
        );
        Assert.Equal("compact-plan", compactJournal["purpose"]!.GetValue<string>());
        Assert.NotEmpty(compactJournal["attempts"]!.AsArray());
        Assert.Equal(9, peer.RequestCount);
        Assert.DoesNotContain("compact-plan-", (await peer.RequestAt(1)).Body);
        Assert.Contains(
            "This file was saved from the original provider arguments.",
            (await peer.RequestAt(2)).Body
        );
        Assert.Contains("plan file must contain valid JSON", (await peer.RequestAt(3)).Body);
        Assert.Contains("Compact repair canceled", (await peer.RequestAt(4)).Body);
        Assert.Contains("accepts only the boolean value true", (await peer.RequestAt(6)).Body);
        Assert.Contains("Compact repair failed", (await peer.RequestAt(7)).Body);
        var failedHunkRequest = JsonNode.Parse((await peer.RequestAt(7)).Body)!;
        var failedHunkOutput = Assert.Single(
            failedHunkRequest["input"]!.AsArray().OfType<JsonObject>(),
            row =>
                SessionWait.Text(row["type"]) == "function_call_output"
                && SessionWait.Text(row["call_id"]) == "failed-hunk"
        );
        var feedback = failedHunkOutput["output"]!.GetValue<string>();
        Assert.Contains("@@ repair-target", feedback);
        Assert.Contains("-old-content-not-in-file", feedback);
        Assert.Contains("+required-added-line-tail", feedback);
        Assert.Single(manager.Catalog.List());
        Assert.Single(owner.Archive.ReadBlocks());
        Assert.True(owner.Entry.Snapshot().History.Count < before);
        var completion = Assert.Single(
            owner.Entry.Snapshot().History.Materialize(),
            row => row["compaction"]?["planner"] is JsonObject
        );
        Assert.Contains((1, "waiting-for-model"), observed);
        Assert.Contains((2, "rejected"), observed);
        Assert.Contains((3, "waiting-for-revision"), observed);
        Assert.Contains((8, "repairing"), observed);
        Assert.Contains((9, "waiting-to-apply"), observed);
        Assert.Contains((9, "applying"), observed);
        Assert.Equal("manual", SessionWait.Text(completion["compaction"]!["trigger"]));
        var created = Assert.Single(completion["compaction"]!["blocks"]!.AsArray());
        var block = Assert.Single(owner.Archive.ReadBlocks());
        Assert.Equal(block.Id, created!["id"]!.GetValue<long>());
        Assert.Equal(block.Level, created["level"]!.GetValue<int>());
        var planner = completion["compaction"]!["planner"]!.AsObject();
        Assert.Equal(9, planner["steps"]!.GetValue<int>());
        Assert.Equal(
            new[]
            {
                "submit_compact_plan",
                "submit_compact_plan",
                "submit_compact_plan",
                "edit",
                "edit",
                "edit",
                "edit",
                "edit",
                "submit_compact_plan",
            },
            planner["toolCalls"]!.AsArray().Select(item => item!.GetValue<string>())
        );
        Assert.All(
            planner["messages"]!.AsArray(),
            message => Assert.Null(message?["__meta"]?["seq"])
        );
        var completionWithoutDiagnostics = (JsonObject)completion.DeepClone();
        completionWithoutDiagnostics.Remove("compaction");
        Assert.Equal(
            ImageTokenEstimate.Message(completionWithoutDiagnostics),
            ImageTokenEstimate.Message(completion)
        );
        var archivedCompletion = Assert.Single(
            owner.Archive.ReadMessages(),
            row => row.Message["compaction"]?["planner"] is JsonObject
        );
        Assert.Equal(completion.ToJsonString(), archivedCompletion.Message.ToJsonString());
        Assert.DoesNotContain(
            owner.Entry.Snapshot().History.Materialize(),
            row =>
                row["compaction"] is null
                && row.ToJsonString()
                    .Contains("Compact arguments file updated", StringComparison.Ordinal)
        );
        Assert.Empty(
            Directory.EnumerateFiles(
                Path.Combine(manager.IdentityWorkspace(owner).ToolDirectory, "tmp"),
                "compact-plan-*"
            )
        );
        await manager.ShutdownAsync().WaitAsync(TimeSpan.FromSeconds(30));
        temp.Dispose();
    }

    [Fact]
    public async Task Real_main_compact_provider_failure_cleans_pending_repair_artifact()
    {
        var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        var work = Path.Combine(temp.Path, "work");
        Directory.CreateDirectory(work);
        await using var peer = new ScriptedResponsesSequenceServer(
            2,
            async (index, stream, _) =>
            {
                if (index == 0)
                {
                    var output = new JsonArray(
                        FunctionCall(
                            "invalid",
                            "submit_compact_plan",
                            new JsonObject { ["replaceAsBlocks"] = new JsonArray() },
                            "{\"replaceAsBlocks\":[]}"
                        )
                    );
                    var payload = new JsonObject
                    {
                        ["type"] = "response.completed",
                        ["response"] = new JsonObject
                        {
                            ["id"] = "compact-failure",
                            ["output"] = output,
                        },
                    };
                    await LoopbackResponsesServer.WriteResponseAsync(
                        stream,
                        200,
                        "text/event-stream",
                        Encoding.UTF8.GetBytes("data: " + payload.ToJsonString() + "\n\n")
                    );
                }
                else
                    await LoopbackResponsesServer.WriteResponseAsync(
                        stream,
                        400,
                        "text/plain",
                        Encoding.UTF8.GetBytes("provider failed")
                    );
            }
        );
        var options = new ResponsesClientOptions(peer.BaseUri, "wire", "a/wire", "", "", 20000);
        var models = HostModels.ForTest(options);
        await using var manager = new SessionManager(
            data,
            work,
            options,
            models,
            Path.Combine(AppContext.BaseDirectory, "skills")
        );
        await manager.LoadMainHostAsync();
        var owner = await manager.CreateNamedAsync("main", "compact-failure", null, null);
        owner.Entry.WithState(state =>
        {
            for (var seq = 1; seq <= 8; seq++)
                state.History.Add(
                    new JsonObject
                    {
                        ["role"] = "user",
                        ["parts"] = new JsonArray(
                            new JsonObject
                            {
                                ["text"] = "context " + seq + " " + new string('x', 5000),
                            }
                        ),
                        ["__meta"] = new JsonObject { ["seq"] = seq, ["timestamp"] = seq },
                    }
                );
            state.NextMessageSeq = 9;
            state.Meta["messageCount"] = 8;
        });
        await owner.Entry.SaveLane.SaveStrictAsync();
        await owner.Compactor.StartManualAsync();
        await owner.Compactor.DrainAsync().WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal(2, peer.RequestCount);
        Assert.Empty(
            Directory.EnumerateFiles(
                Path.Combine(manager.IdentityWorkspace(owner).ToolDirectory, "tmp"),
                "compact-plan-*"
            )
        );
        await manager.ShutdownAsync().WaitAsync(TimeSpan.FromSeconds(30));
        temp.Dispose();
    }

    private static JsonObject FunctionCall(
        string id,
        string name,
        JsonObject args,
        string? raw = null
    ) =>
        new()
        {
            ["type"] = "function_call",
            ["id"] = id,
            ["call_id"] = id,
            ["name"] = name,
            ["arguments"] = raw ?? args.ToJsonString(),
        };

    [Fact]
    public async Task Actual_image_history_compacts_without_payloads_and_keeps_original_Archive_and_blob_references()
    {
        await using var fixture = await CompactFixture.CreateAsync();
        var bytes = ImageCodecTests.Raster(SkiaSharp.SKEncodedImageFormat.Png);
        await fixture.SeedAsync(bytes);
        var image = fixture.Owner.Entry.Snapshot().History[0].ToJson()["parts"]!
            .AsArray()
            .OfType<JsonObject>()
            .Single(part => part["inlineDataRef"] is not null);
        var reference = image["inlineDataRef"]!.AsObject();
        var audit = fixture.Store.Archive.ReadMessages().Select(row => row.MessageJson).ToArray();
        Assert.DoesNotContain(Convert.ToBase64String(bytes), string.Join('\n', audit));
        await fixture.Owner.Compactor.StartManualAsync();
        await fixture.Peer.PlanReached.Task.WaitAsync(TimeSpan.FromSeconds(5));
        fixture.Peer.ReleasePlan();
        await fixture.Owner.Compactor.DrainAsync();
        await fixture.Owner.DrainForegroundAsync();
        Assert.Single(fixture.Store.Archive.ReadBlocks());
        Assert.Contains(
            fixture.Owner.Entry.Snapshot().History.Materialize(),
            row => row["__meta"]?["contextBlock"] is JsonObject
        );
        Assert.Equal(
            audit,
            fixture.Store.Archive.ReadMessages().Take(audit.Length).Select(row => row.MessageJson)
        );
        Assert.Equal(bytes, await fixture.Store.Images.ReadAsync(reference));
        var transport = Foxwarm
            .Images.ImageTransport.Project(fixture.Store.Archive.ReadMessages()[0].Message)!
            .ToJsonString();
        Assert.Contains("/blobs/", transport);
        Assert.DoesNotContain(Convert.ToBase64String(bytes), transport);
    }

    [Fact]
    public async Task Real_compaction_checkpoints_task_progress_from_ordinary_visible_sequences_once()
    {
        await using var fixture = await CompactFixture.CreateAsync();
        var taskOwner = await fixture.AuthorizationManager.CreateNamedAsync(
            "main",
            "s",
            null,
            null
        );
        var created = await fixture.AuthorizationManager.Tasks.ExecuteForToolAsync(
            taskOwner,
            new JsonObject { ["action"] = "create", ["title"] = "compaction progress" }
        );
        var taskId = created["task"]!["id"]!.GetValue<string>();
        await fixture.AuthorizationManager.Tasks.ExecuteForToolAsync(
            taskOwner,
            new JsonObject { ["action"] = "claim", ["taskId"] = taskId }
        );

        await fixture.SeedAsync();
        var visible = TaskProgress.Sequences(fixture.Owner.Entry.Snapshot());
        Assert.NotEmpty(visible);
        await fixture.Owner.Compactor.StartManualAsync();
        await fixture.Peer.PlanReached.Task.WaitAsync(TimeSpan.FromSeconds(5));
        fixture.Peer.ReleasePlan();
        await fixture.Owner.Compactor.DrainAsync();
        await fixture.Owner.DrainForegroundAsync();

        var row = fixture.AuthorizationManager.Storage.Tasks.Run(TaskRowAccess.Read, rows => rows.Read(taskId));
        Assert.NotNull(row);
        Assert.Equal(visible.Max(), row["reminderLastSeq"]!.GetValue<long>());
        Assert.Equal(visible.Length, row["reminderMessageCount"]!.GetValue<long>());
        Assert.DoesNotContain(
            fixture.Owner.Entry.Snapshot().History.Materialize(),
            message => message["__meta"]?["goalReminder"] is not null
        );
        Assert.Empty(fixture.Owner.Entry.Snapshot().Queue);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Empty_background_or_awaited_operation_releases_without_provider_or_fake_input(
        bool background
    )
    {
        await using var fixture = await CompactFixture.CreateAsync(background);
        var admission = await fixture.Owner.Compactor.StartManualAsync();
        Assert.True(admission.Started);
        Assert.Equal(background, admission.Background);
        await fixture.Owner.Compactor.DrainAsync();
        await fixture.Owner.DrainForegroundAsync();
        Assert.Equal(0, fixture.Peer.NormalRequests);
        Assert.False(fixture.Peer.PlanReached.Task.IsCompleted);
        Assert.False(fixture.Owner.Compactor.Active);
        Assert.False(fixture.Owner.Compacting);
        Assert.False(fixture.Owner.Entry.Snapshot().Busy);
        Assert.Empty(fixture.Owner.Entry.Snapshot().History);
        Assert.Empty(fixture.Owner.Entry.Snapshot().Queue);
        Assert.Empty(fixture.Store.Archive.ReadMessages());
    }

    [Theory]
    [InlineData(true, false, false)]
    [InlineData(false, true, true)]
    [InlineData(true, null, true)]
    [InlineData(false, null, false)]
    public async Task Selected_model_controls_automatic_background_or_awaited_planning(
        bool providerBackground,
        bool? modelBackground,
        bool expectedBackground
    )
    {
        await using var fixture = await CompactFixture.CreateAsync(
            providerBackground,
            modelBackground
        );
        await fixture.SeedAsync();
        var automatic = fixture.Owner.Compactor.AutoAfterTurnAsync(
            new ChatResult(null) { Usage = new JsonObject { ["inputTokens"] = 19000L } }
        );
        await fixture.Peer.PlanReached.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal("wire", fixture.Peer.PlanRequestModel);
        if (expectedBackground)
            Assert.False(await automatic.WaitAsync(TimeSpan.FromSeconds(5)));
        else
            Assert.False(automatic.IsCompleted);
        fixture.Peer.ReleasePlan();
        var committed = await automatic.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(!expectedBackground, committed);
        await fixture.Owner.Compactor.DrainAsync();
        await fixture.Owner.DrainForegroundAsync();
        Assert.Single(fixture.Store.Archive.ReadBlocks());
        Assert.False(fixture.Owner.Compactor.Active);
    }

    [Theory]
    [InlineData(true, false)]
    [InlineData(false, true)]
    public async Task Model_override_controls_busy_manual_admission_and_idle_standalone_mode(
        bool providerBackground,
        bool modelBackground
    )
    {
        await using var fixture = await CompactFixture.CreateAsync(
            providerBackground,
            modelBackground
        );
        await fixture.SeedAsync();
        await fixture.Owner.Registry.Ingress.EnqueueAsync(
            "s",
            QueueItem.UserText("hold foreground")
        );
        await fixture.Peer.ForegroundReached.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var admission = await fixture.Owner.Compactor.StartManualAsync();
        Assert.Equal(modelBackground, admission.Started);
        Assert.Equal(modelBackground, admission.Background);
        Assert.Equal(!modelBackground, admission.BackgroundUnavailable);
        if (!modelBackground)
        {
            Assert.False(fixture.Peer.PlanReached.Task.IsCompleted);
            fixture.Peer.ReleaseForeground();
            await fixture.Owner.DrainForegroundAsync();
            admission = await fixture.Owner.Compactor.StartManualAsync();
            Assert.True(admission.Started);
            Assert.False(admission.Background);
            Assert.True(fixture.Owner.Compactor.Standalone);
        }
        await fixture.Peer.PlanReached.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal("wire", fixture.Peer.PlanRequestModel);
        fixture.Peer.ReleasePlan();
        fixture.Peer.ReleaseForeground();
        await fixture.Owner.Compactor.DrainAsync();
        await fixture.Owner.DrainForegroundAsync();
        Assert.Single(fixture.Store.Archive.ReadBlocks());
        Assert.False(fixture.Owner.Entry.Snapshot().Busy);
    }

    [Fact]
    public async Task Completion_records_the_estimated_context_before_and_after()
    {
        await using var fixture = await CompactFixture.CreateAsync();
        await fixture.SeedAsync();
        var expectedBefore = fixture
            .Owner.Entry.Snapshot()
            .History.Materialize()
            .Sum(CompactPlannerHistory.EstimatedTokens);
        await fixture.Owner.Compactor.StartManualAsync();
        await fixture.Peer.PlanReached.Task.WaitAsync(TimeSpan.FromSeconds(5));
        fixture.Peer.ReleasePlan();
        await fixture.Owner.Compactor.DrainAsync();
        await fixture.Owner.DrainForegroundAsync();

        var stored = (await fixture.Store.LoadAsync("s"))!;
        var memory = CompactCandidateBuilder.Tokens(
            SessionWait.Text(stored.AuthorityEnvelope["persistentMemorySnapshot"]) ?? ""
        );
        var history = stored.History.Materialize();
        var completion = Assert.Single(history, CompactCandidateBuilder.Completion);
        var estimate = completion["compaction"]!["estimatedTokens"]!;
        Assert.Equal(memory + expectedBefore, estimate["before"]!.GetValue<long>());
        Assert.Equal(
            memory
                + history.Where(row => row != completion).Sum(CompactPlannerHistory.EstimatedTokens),
            estimate["after"]!.GetValue<long>()
        );
        Assert.True(estimate["after"]!.GetValue<long>() < (memory + expectedBefore) / 2);
    }

    [Fact]
    public void Consecutive_compactions_keep_the_estimate_from_before_the_first()
    {
        JsonObject Completion(long before) =>
            new()
            {
                ["role"] = "user",
                ["parts"] = new JsonArray(
                    new JsonObject
                    {
                        ["system"] =
                            "<foxwarm-system kind=\"session-boundary\" event=\"compact-completed\" />",
                    }
                ),
                ["compaction"] = new JsonObject
                {
                    ["estimatedTokens"] = new JsonObject { ["before"] = before, ["after"] = 10 },
                },
            };
        JsonObject Reply(bool usage) =>
            new()
            {
                ["role"] = "model",
                ["parts"] = new JsonArray(new JsonObject { ["text"] = "reply" }),
                ["__meta"] = usage
                    ? new JsonObject { ["usage"] = new JsonObject { ["inputTokens"] = 5 } }
                    : new JsonObject(),
            };

        Assert.Null(SessionCompactor.PendingEstimateBefore([Reply(true)]));
        Assert.Equal(900, SessionCompactor.PendingEstimateBefore([Reply(true), Completion(900)]));
        Assert.Equal(
            900,
            SessionCompactor.PendingEstimateBefore([Completion(900), Reply(false)])
        );
        Assert.Null(SessionCompactor.PendingEstimateBefore([Completion(900), Reply(true)]));
    }

    [Theory]
    [InlineData(false, "currentNode=\"master\"")]
    [InlineData(true, "currentNode=\"build/worker\" cwd=\"/src/a  &amp; b\"")]
    public async Task Completion_records_the_owner_placement_at_commit(bool switchNode, string placement)
    {
        await using var fixture = await CompactFixture.CreateAsync();
        await fixture.SeedAsync();
        await fixture.Owner.Compactor.StartManualAsync();
        await fixture.Peer.PlanReached.Task.WaitAsync(TimeSpan.FromSeconds(5));
        if (switchNode)
        {
            await fixture.Owner.Entry.SaveLane.CommitNodeAsync("build/worker");
            await fixture.Owner.UpdateCwdAsync("/src/a  & b");
        }
        fixture.Peer.ReleasePlan();
        await fixture.Owner.Compactor.DrainAsync();
        await fixture.Owner.DrainForegroundAsync();

        var stored = (await fixture.Store.LoadAsync("s"))!;
        var row = Assert.Single(stored.History.Materialize(), CompactCandidateBuilder.Completion);
        var marker = row["parts"]![0]!["system"]!.GetValue<string>();
        Assert.Contains($" currentSessionId=\"s\" {placement} time=", marker);
        Assert.Equal(marker, OpenAIRequestText.System(marker));
    }

    [Fact]
    public async Task Failed_ready_planner_concludes_only_itself_and_preserves_followup_input()
    {
        await using var fixture = await CompactFixture.CreateAsync();
        await fixture.SeedAsync();
        await fixture.Owner.Registry.Ingress.EnqueueAsync(
            "s",
            QueueItem.UserText("hold foreground")
        );
        await fixture.Peer.ForegroundReached.Task.WaitAsync(TimeSpan.FromSeconds(5));
        fixture.Peer.FailPlan = true;
        await fixture.Owner.Compactor.StartManualAsync();
        await fixture.Peer.PlanReached.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await fixture.Owner.Registry.Ingress.EnqueueAsync(
            "s",
            QueueItem.UserText("ordinary after failed planner")
        );
        fixture.Peer.ReleasePlan();
        var deadline = DateTime.UtcNow.AddSeconds(5);
        while (!fixture.Owner.Compactor.HasCompletedJob && DateTime.UtcNow < deadline)
            await Task.Delay(1);
        Assert.True(fixture.Owner.Compactor.HasCompletedJob);
        fixture.Peer.ReleaseForeground();
        await fixture.Owner.DrainForegroundAsync();
        await fixture.Owner.Compactor.DrainAsync();
        Assert.Equal(9, fixture.Peer.NormalRequests);
        Assert.Empty(fixture.Store.Archive.ReadBlocks());
        Assert.Empty(fixture.Owner.Entry.Snapshot().Queue);
        Assert.Contains(
            fixture.Owner.Entry.Snapshot().History.Materialize(),
            row => row["parts"]?[0]?["text"]?.GetValue<string>() == "ordinary after failed planner"
        );
        Assert.Equal(0, fixture.Owner.Entry.BackgroundProcessorFailureCount);
        Assert.True(fixture.Owner.Entry.BestEffortFailureCount > 0);
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(true, false)]
    [InlineData(true, true)]
    public async Task Actual_background_owner_cancellation_at_authority_boundary_retains_only_committed_rows(
        bool postrename,
        bool failAfterRename
    )
    {
        await using var fixture = await CompactFixture.CreateAsync();
        await fixture.SeedAsync();
        var before = fixture.Owner.Entry.Snapshot();
        var archive = fixture.Store.Archive.ReadMessages().Select(row => row.MessageJson).ToArray();
        fixture.HoldStage = postrename
            ? AtomicJsonWriteStage.AfterRenameBeforeDirectorySync
            : AtomicJsonWriteStage.BeforeRename;
        fixture.FailHeldStage = failAfterRename;
        var admission = await fixture.Owner.Compactor.StartManualAsync();
        Assert.True(admission.Background);
        await fixture.Peer.PlanReached.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await File.WriteAllTextAsync(
            fixture.MemoryPath,
            "refreshed memory after planning admission"
        );
        fixture.Peer.ReleasePlan();
        await fixture.StageReached.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var stop = fixture.Owner.Compactor.StopAsync();
        Assert.False(stop.IsCompleted);
        fixture.StageRelease.Set();
        var outcome = await stop.WaitAsync(TimeSpan.FromSeconds(5));
        await fixture.Owner.DrainForegroundAsync();
        Assert.Equal(!postrename, outcome.Cancelled);
        Assert.Equal(postrename, outcome.TooLate);
        var live = fixture.Owner.Entry.Snapshot();
        var stored = (await fixture.Store.LoadAsync("s"))!;
        Assert.False(fixture.Owner.Compactor.Active);
        Assert.Empty(live.Queue);
        Assert.False(live.Busy);
        Assert.Equal(
            live.History.Select(row => row.ToJsonString()),
            stored.History.Select(row => row.ToJsonString())
        );
        Assert.Equal(
            archive,
            fixture.Store.Archive.ReadMessages().Take(archive.Length).Select(row => row.MessageJson)
        );
        if (postrename)
        {
            Assert.Single(fixture.Store.Archive.ReadBlocks());
            Assert.Equal(archive.Length + 1, fixture.Store.Archive.ReadMessages().Count);
            Assert.Contains(
                live.History.Materialize(),
                row => row["__meta"]?["contextBlock"] is JsonObject
            );
            Assert.Contains(
                "refreshed memory",
                SessionWait.Text(live.AuthorityEnvelope["persistentMemorySnapshot"])
            );
            Assert.Equal(before.HistoryVersion + 1, live.HistoryVersion);
        }
        else
        {
            Assert.Empty(fixture.Store.Archive.ReadBlocks());
            Assert.Equal(archive.Length, fixture.Store.Archive.ReadMessages().Count);
            Assert.Equal(
                before.History.Select(row => row.ToJsonString()),
                live.History.Select(row => row.ToJsonString())
            );
            Assert.Equal(
                before.AuthorityEnvelope["persistentMemorySnapshot"]!.ToJsonString(),
                live.AuthorityEnvelope["persistentMemorySnapshot"]!.ToJsonString()
            );
        }
        await fixture.Owner.Entry.SaveLane.SaveStrictAsync();
    }

    [Fact]
    public async Task Commit_refresh_uses_recorded_live_concrete_identity_not_the_new_planner_leaf()
    {
        await using var fixture = await CompactFixture.CreateAsync();
        await fixture.SeedAsync();
        await fixture.Owner.UpdateModelAsync(new JsonObject { ["model"] = "b" });
        await File.WriteAllTextAsync(
            fixture.MemoryPath,
            "<foxwarm-if model-id=\"a/wire\">\nlive concrete memory\n</foxwarm-if>\n<foxwarm-if model-id=\"b/wire-b\">\nplanner concrete memory\n</foxwarm-if>\n"
        );
        await fixture.Owner.Compactor.StartManualAsync();
        await fixture.Peer.PlanReached.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal("wire-b", fixture.Peer.PlanRequestModel);
        Assert.Contains("planner concrete memory", fixture.Peer.PlanInstructions);
        Assert.DoesNotContain("live concrete memory", fixture.Peer.PlanInstructions);
        fixture.Peer.ReleasePlan();
        await fixture.Owner.Compactor.DrainAsync();
        await fixture.Owner.DrainForegroundAsync();
        var memory = SessionWait.Text(
            fixture.Owner.Entry.Snapshot().AuthorityEnvelope["persistentMemorySnapshot"]
        )!;
        Assert.Equal("a/wire", ConditionalMemory.ReadCurrentModelSnapshotId(memory));
        Assert.Contains("live concrete memory", memory);
        Assert.DoesNotContain("planner concrete memory", memory);
        Assert.Single(fixture.Store.Archive.ReadBlocks());
    }

    [Fact]
    public async Task Ready_during_held_producer_publication_cancellation_waits_for_exact_producer_and_preserves_ordinary_input()
    {
        await using var fixture = await CompactFixture.CreateAsync();
        await fixture.SeedAsync();
        await fixture.Owner.Registry.Ingress.EnqueueAsync(
            "s",
            QueueItem.UserText("hold foreground")
        );
        await fixture.Peer.ForegroundReached.Task.WaitAsync(TimeSpan.FromSeconds(5));
        fixture.HoldSignal = true;
        await fixture.Owner.Compactor.StartManualAsync();
        await fixture.Peer.PlanReached.Task.WaitAsync(TimeSpan.FromSeconds(5));
        fixture.Peer.ReleasePlan();
        await fixture.StageReached.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.True(fixture.Owner.Compactor.HasCompletedJob);
        Assert.DoesNotContain(
            fixture.Owner.Entry.Snapshot().Queue,
            row => row.Type == QueueItemType.CompactCommit
        );
        var stop = fixture.Owner.Compactor.StopAsync();
        Assert.False(stop.IsCompleted);
        fixture.StageRelease.Set();
        Assert.True((await stop.WaitAsync(TimeSpan.FromSeconds(5))).Cancelled);
        Assert.False(fixture.Owner.Compactor.Active);
        Assert.DoesNotContain(
            fixture.Owner.Entry.Snapshot().Queue,
            row => row.Type == QueueItemType.CompactCommit
        );
        Assert.Empty(fixture.Store.Archive.ReadBlocks());
        await fixture.Owner.Registry.Ingress.EnqueueAsync(
            "s",
            QueueItem.UserText("ordinary after cancellation")
        );
        fixture.Peer.ReleaseForeground();
        await fixture.Owner.DrainForegroundAsync();
        Assert.Contains(
            fixture.Owner.Entry.Snapshot().History.Materialize(),
            row => row["parts"]?[0]?["text"]?.GetValue<string>() == "ordinary after cancellation"
        );
        Assert.Equal(0, fixture.Owner.Entry.BackgroundProcessorFailureCount);
    }

    [Fact]
    public async Task Applying_owner_survives_failed_signal_producer_until_postrename_cancellation_is_classified()
    {
        await using var fixture = await CompactFixture.CreateAsync();
        await fixture.SeedAsync();
        await fixture.Owner.Registry.Ingress.EnqueueAsync(
            "s",
            QueueItem.UserText("hold foreground")
        );
        await fixture.Peer.ForegroundReached.Task.WaitAsync(TimeSpan.FromSeconds(5));
        fixture.HoldSignal = true;
        fixture.FailHeldStage = true;
        fixture.HoldApplyAfterSignal = true;
        await fixture.Owner.Compactor.StartManualAsync();
        await fixture.Peer.PlanReached.Task.WaitAsync(TimeSpan.FromSeconds(5));
        fixture.Peer.ReleasePlan();
        await fixture.StageReached.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var applying = fixture.Owner.Compactor.ApplyCompletedAsync();
        fixture.StageRelease.Set();
        await fixture.ApplyReached.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.True(fixture.Owner.Compactor.Active);
        var stop = fixture.Owner.Compactor.StopAsync();
        Assert.False(stop.IsCompleted);
        fixture.ApplyRelease.Set();
        await applying.WaitAsync(TimeSpan.FromSeconds(5));
        var outcome = await stop.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.True(outcome.TooLate);
        Assert.False(outcome.Cancelled);
        Assert.Single(fixture.Store.Archive.ReadBlocks());
        Assert.False(fixture.Owner.Compactor.Active);
        fixture.Peer.ReleaseForeground();
        await fixture.Owner.DrainForegroundAsync();
    }

    [Fact]
    public async Task Wake_cleanup_is_operation_owned_across_clones_and_restart_stale_signal_preserves_declared_wait()
    {
        using var root = new TempDirectory();
        var store = new PersistentSessionAuthorityStore(root.Path, "s");
        var registry = new SessionRegistry(store, new NoChat())
        {
            TriggerOverride = _ => Task.CompletedTask,
        };
        var entry = registry.Add("s");
        await entry.SaveLane.StartWaitAsync(
            JsonNode.Parse("""{"id":"wait-one","startedAt":1,"waitForInput":true}""")!.AsObject()
        );
        var first = new object();
        var second = new object();
        await entry.SaveLane.PublishCompactWakeAsync(first, CancellationToken.None);
        await entry.SaveLane.PublishCompactWakeAsync(second, CancellationToken.None);
        Assert.Same(first, entry.Snapshot().Queue[0].CompactOwner);
        Assert.Same(second, entry.Snapshot().Queue[1].CompactOwner);
        await entry.SaveLane.RemoveCompactWakeAsync(first);
        Assert.Same(second, Assert.Single(entry.Snapshot().Queue).CompactOwner);
        var restarted = new SessionRegistry(store, new NoChat())
        {
            TriggerOverride = _ => Task.CompletedTask,
        };
        var loaded = await restarted.LoadOrAddAsync("s");
        Assert.Null(Assert.Single(loaded.Snapshot().Queue).CompactOwner);
        await restarted.Runner.ProcessQueueAsync("s");
        Assert.Empty(loaded.Snapshot().Queue);
        Assert.Equal("wait-one", SessionWait.Text(loaded.Snapshot().Meta["wait"]?["id"]));
        Assert.Empty(loaded.Snapshot().History);
        Assert.False(loaded.Snapshot().Busy);
    }

    [Fact]
    public async Task Cancelled_live_memory_refresh_precedes_compact_preparation_and_does_not_poison_save_lane()
    {
        using var root = new TempDirectory();
        var store = new PersistentSessionAuthorityStore(root.Path, "s");
        var registry = new SessionRegistry(store, new NoChat())
        {
            TriggerOverride = _ => Task.CompletedTask,
        };
        var entry = registry.Add("s");
        await entry.SaveLane.SaveStrictAsync();
        await registry.Ingress.EnqueueAsync("s", QueueItem.UserText("acknowledged"));
        using var cancellation = new CancellationTokenSource();
        var reached = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var prepared = 0;
        var operation = entry.SaveLane.CommitCompactionAsync(
            _ =>
            {
                prepared++;
                throw new InvalidOperationException("not reached");
            },
            cancellation.Token,
            async (_, token) =>
            {
                reached.TrySetResult();
                await Task.Delay(Timeout.Infinite, token);
                return "not published";
            }
        );
        await reached.Task;
        cancellation.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => operation);
        Assert.Equal(0, prepared);
        Assert.Empty(store.Archive.ReadBlocks());
        Assert.Empty(store.Archive.ReadMessages());
        Assert.Single(entry.Snapshot().Queue);
        Assert.Single((await store.LoadAsync("s"))!.Queue);
        await entry.SaveLane.SaveStrictAsync();
    }

    [Fact]
    public void Awaited_phase_release_is_exact_lease_owned_and_wake_is_not_visible_input_count()
    {
        var models = HostModels.ForTest(
            new ResponsesClientOptions(new Uri("http://localhost"), "wire", "a/wire", "", "", 713)
        );
        var owner = new SessionOwner("s", "main", models)
        {
            Registry = new SessionRegistry(new InMemorySessionAuthorityStore(), new NoChat()),
        };
        var entry = owner.Registry.Add("s");
        var old = owner.BeginCompactPhase();
        var current = owner.BeginCompactPhase();
        owner.EndCompactPhase(old);
        Assert.True(owner.Compacting);
        owner.EndCompactPhase(current);
        Assert.False(owner.Compacting);
        entry.State.Queue.Add(new QueueItem(QueueItemType.CompactCommit));
        entry.State.Queue.Add(QueueItem.UserText("ordinary"));
        Assert.Equal(1, owner.Metadata().QueueLength);
        var dto = Foxwarm.Channels.WebUi.WebUiContract.History(
            entry.Snapshot(),
            models,
            false,
            false,
            null,
            null,
            null
        );
        Assert.Equal(1, dto["queueLength"]!.GetValue<int>());
        Assert.Single(dto["queuedMessages"]!.AsArray());
        Assert.Equal(0, dto["queuedPreviewOmittedCount"]!.GetValue<int>());
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(true, false)]
    [InlineData(true, true)]
    public async Task Real_ready_compact_without_advisory_marker_is_applied_before_retry_input_and_strict_failure_blocks_send(
        bool inputs,
        bool failApply
    )
    {
        await using var fixture = await CompactFixture.CreateAsync();
        await fixture.SeedAsync();
        var key = fixture.Owner.Entry.Snapshot().AuthorityEnvelope[
            "promptCacheKey"
        ]!.GetValue<string>();
        fixture.Peer.FailForegroundOnce = true;
        fixture.Peer.Phase = () => fixture.Owner.Compacting;
        await fixture.Owner.Registry.Ingress.EnqueueAsync(
            "s",
            QueueItem.UserText("hold foreground")
        );
        await fixture.Peer.ForegroundReached.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await fixture.Owner.Compactor.StartManualAsync();
        await fixture.Peer.PlanReached.Task.WaitAsync(TimeSpan.FromSeconds(5));
        fixture.Peer.ReleasePlan();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        while (
            !fixture.Owner.Compactor.HasCompletedJob
            || !fixture
                .Owner.Entry.Snapshot()
                .Queue.Any(item => item.Type == QueueItemType.CompactCommit)
        )
            await Task.Delay(5, timeout.Token);
        // The confirmed contract does not depend on delivery of its advisory signal. Only remove that signal;
        // the actual producer, frozen plan, owner and persistence paths are unchanged.
        fixture.Owner.Entry.WithState(state =>
            state.Queue.RemoveAll(item => item.Type == QueueItemType.CompactCommit)
        );
        await File.WriteAllTextAsync(fixture.MemoryPath, "refreshed system snapshot during retry");
        if (inputs)
        {
            await fixture.Owner.Registry.Ingress.EnqueueAsync(
                "s",
                QueueItem.UserText("correction A")
            );
            await fixture.Owner.Registry.Ingress.EnqueueAsync(
                "s",
                QueueItem.UserText("correction B")
            );
        }
        if (failApply)
        {
            fixture.HoldStage = AtomicJsonWriteStage.BeforeRename;
            fixture.FailHeldStage = true;
            fixture.StageRelease.Set();
        }
        fixture.Peer.ReleaseForeground();
        await fixture.Owner.DrainForegroundAsync();
        var current = fixture.Owner.Entry.Snapshot();
        Assert.Equal(key, current.AuthorityEnvelope["promptCacheKey"]!.GetValue<string>());
        Assert.False(fixture.Owner.Compacting);
        if (failApply)
            Assert.True(
                fixture.StageReached.Task.IsCompleted,
                "Actual compact authority fault stage was reached."
            );
        Assert.Equal(failApply ? 8 : 9, fixture.Peer.NormalRequests);
        if (failApply)
        {
            Assert.IsType<ModelPreparationException>(
                fixture.Owner.Entry.LastBackgroundProcessorFailure
            );
            Assert.Equal(2, current.Queue.Count);
            Assert.DoesNotContain(
                current.History.Materialize(),
                row => row["__meta"]?["contextBlock"] is JsonObject
            );
        }
        else
        {
            Assert.Null(fixture.Owner.Entry.LastBackgroundProcessorFailure);
            Assert.Empty(current.Queue);
            Assert.Contains(
                current.History.Materialize(),
                row => row["__meta"]?["contextBlock"] is JsonObject
            );
            var body = fixture.Peer.NormalBodies.Last();
            Assert.Contains("CTX-BLOCK", body);
            Assert.Contains("refreshed system snapshot during retry", body);
            Assert.DoesNotContain("seed 0 ", body);
            Assert.False(fixture.Peer.CompactingAtSend.Last());
            if (inputs)
            {
                Assert.Contains("correction A", body);
                Assert.Contains("correction B", body);
                Assert.Single(
                    current.History.Materialize(),
                    row => row["parts"]!.ToJsonString().Contains("correction A")
                );
            }
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Stop_or_RunQueued_across_actual_retry_compact_write_rechecks_before_selecting_input(
        bool runQueued
    )
    {
        await using var fixture = await CompactFixture.CreateAsync();
        await fixture.SeedAsync();
        fixture.Peer.FailForegroundOnce = true;
        await fixture.Owner.Registry.Ingress.EnqueueAsync(
            "s",
            QueueItem.UserText("hold foreground")
        );
        await fixture.Peer.ForegroundReached.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await fixture.Owner.Compactor.StartManualAsync();
        await fixture.Peer.PlanReached.Task.WaitAsync(TimeSpan.FromSeconds(5));
        fixture.Peer.ReleasePlan();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        while (!fixture.Owner.Compactor.HasCompletedJob)
            await Task.Delay(5, timeout.Token);
        await fixture.Owner.Registry.Ingress.EnqueueAsync(
            "s",
            QueueItem.UserText("cross compact correction")
        );
        fixture.HoldStage = AtomicJsonWriteStage.BeforeRename;
        fixture.Peer.ReleaseForeground();
        await fixture.StageReached.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.DoesNotContain(
            fixture.Owner.Entry.Snapshot().History.Materialize(),
            row => row["parts"]!.ToJsonString().Contains("cross compact correction")
        );
        var action = runQueued
            ? (Task)fixture.Owner.Registry.Control.DequeueAsync("s")
            : fixture.Owner.Registry.Control.StopAsync("s");
        fixture.StageRelease.Set();
        await action;
        await fixture.Owner.DrainForegroundAsync();
        Assert.Equal(runQueued ? 9 : 8, fixture.Peer.NormalRequests);
        Assert.Empty(fixture.Owner.Entry.Snapshot().Queue);
        Assert.Single(
            fixture.Owner.Entry.Snapshot().History.Materialize(),
            row => row["parts"]!.ToJsonString().Contains("cross compact correction")
        );
        Assert.False(fixture.Owner.Compacting);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Stop_or_RunQueued_during_real_pending_ingress_after_backoff_does_not_dispatch_stale_context(
        bool runQueued
    )
    {
        await using var fixture = await CompactFixture.CreateAsync();
        await fixture.SeedAsync();
        fixture.Peer.FailForegroundOnce = true;
        await fixture.Owner.Registry.Ingress.EnqueueAsync(
            "s",
            QueueItem.UserText("hold foreground")
        );
        await fixture.Peer.ForegroundReached.Task.WaitAsync(TimeSpan.FromSeconds(5));
        fixture.Peer.ReleaseForeground();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        while (
            !fixture
                .Owner.Entry.Snapshot()
                .History.Materialize()
                .Any(row => row["__meta"]?["noticeType"]?.GetValue<string>() == "llm-retry")
        )
            await Task.Delay(5, timeout.Token);
        fixture.HoldIngress = true;
        var ingress = fixture.Owner.Registry.Ingress.EnqueueAsync(
            "s",
            QueueItem.UserText("ingress correction")
        );
        await fixture.StageReached.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await Task.Delay(2100);
        Assert.Equal(8, fixture.Peer.NormalRequests);
        var action = runQueued
            ? (Task)fixture.Owner.Registry.Control.DequeueAsync("s")
            : fixture.Owner.Registry.Control.StopAsync("s");
        fixture.StageRelease.Set();
        await ingress;
        await action;
        await fixture.Owner.DrainForegroundAsync();
        Assert.Equal(runQueued ? 9 : 8, fixture.Peer.NormalRequests);
        Assert.Empty(fixture.Owner.Entry.Snapshot().Queue);
        Assert.Single(
            fixture.Owner.Entry.Snapshot().History.Materialize(),
            row => row["parts"]!.ToJsonString().Contains("ingress correction")
        );
    }

    private sealed class NoChat : IChatService
    {
        public Task<ChatResult> ChatAsync(
            string sessionId,
            IReadOnlyList<JsonObject> history,
            CancellationToken cancellationToken
        ) => throw new InvalidOperationException("control-only work must not call provider");
    }

    private sealed class CompactFixture : IAsyncDisposable
    {
        private readonly TempDirectory temp = new();
        private readonly HttpClient http;
        internal readonly CompactPeer Peer = new();
        internal readonly TaskCompletionSource ContinuationReached = new(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        internal readonly TaskCompletionSource ContinuationRelease = new(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        internal bool HoldBeforeContinuation;
        internal Task? Continuation;
        internal readonly RecordingToolExecutor ToolExecutor = new(
            new JsonObject { ["output"] = "completed tool" }
        );
        internal readonly TaskCompletionSource StageReached = new(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        internal readonly ManualResetEventSlim StageRelease = new(false);
        internal AtomicJsonWriteStage? HoldStage;
        internal bool HoldSignal,
            FailHeldStage;
        internal bool HoldIngress;
        internal bool FailNextBusyCommit;
        internal bool HoldApplyAfterSignal;
        internal readonly TaskCompletionSource ApplyReached = new(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        internal readonly ManualResetEventSlim ApplyRelease = new(false);
        internal readonly PersistentSessionAuthorityStore Store;
        internal readonly SessionOwner Owner;
        internal readonly string MemoryPath;
        internal readonly SessionManager AuthorizationManager;

        internal readonly HostModels Models;

        private CompactFixture(
            bool background,
            bool? modelBackground,
            TimeProvider? idleClock,
            double idleMinutes
        )
        {
            var data = Path.Combine(temp.Path, "data");
            var work = Path.Combine(temp.Path, "work");
            Directory.CreateDirectory(work);
            MemoryPath = Path.Combine(work, "memory", "MEMORY.md");
            Directory.CreateDirectory(Path.GetDirectoryName(MemoryPath)!);
            File.WriteAllText(MemoryPath, "initial memory");
            var authorityPath = Path.Combine(data, "state", "sessions", "s.json");
            Store = new PersistentSessionAuthorityStore(
                data,
                "s",
                authorityStageHook: stage =>
                {
                    if (FailNextBusyCommit && stage == AtomicJsonWriteStage.AfterRenameBeforeDirectorySync
                        && JsonNode.Parse(File.ReadAllText(authorityPath))!["busy"]?.GetValue<bool>() == true)
                    {
                        FailNextBusyCommit = false;
                        throw new IOException("busy commit publication fault");
                    }
                    if (
                        HoldApplyAfterSignal
                        && stage == AtomicJsonWriteStage.AfterRenameBeforeDirectorySync
                        && JsonNode
                            .Parse(File.ReadAllText(authorityPath))!["historyVersion"]
                            ?.GetValue<long>() == 1
                    )
                    {
                        HoldApplyAfterSignal = false;
                        ApplyReached.TrySetResult();
                        if (!ApplyRelease.Wait(TimeSpan.FromSeconds(8)))
                            throw new TimeoutException("private applying barrier expired");
                    }
                    if (
                        stage != HoldStage
                        && !(
                            (HoldSignal || HoldIngress)
                            && stage == AtomicJsonWriteStage.BeforeRename
                        )
                    )
                        return;
                    var pending =
                        stage == AtomicJsonWriteStage.AfterRenameBeforeDirectorySync
                            ? authorityPath
                            : Directory
                                .GetFiles(Path.GetDirectoryName(authorityPath)!, "s.json.tmp-*")
                                .SingleOrDefault();
                    if (pending is null)
                        return;
                    var document = JsonNode.Parse(File.ReadAllText(pending))!.AsObject();
                    var matches =
                        HoldIngress
                            ? document["queue"]!.ToJsonString().Contains("ingress correction")
                        : HoldSignal
                            ? document["queue"]!
                                .AsArray()
                                .Any(row => row?["type"]?.GetValue<string>() == "compact-commit")
                        : document["historyVersion"]?.GetValue<long>() == 1;
                    if (!matches)
                        return;
                    HoldStage = null;
                    HoldSignal = false;
                    HoldIngress = false;
                    StageReached.TrySetResult();
                    if (!StageRelease.Wait(TimeSpan.FromSeconds(8)))
                        throw new TimeoutException("private compact barrier expired");
                    if (FailHeldStage)
                        throw new IOException("private postrename fault");
                }
            );
            http = new HttpClient(Peer) { Timeout = Timeout.InfiniteTimeSpan };
            var options = new ResponsesClientOptions(
                new Uri("http://localhost"),
                "wire",
                "a/wire",
                "",
                "",
                713
            );
            var configuration = JsonNode
                .Parse(
                    """{"default":"b","providers":{"a":{"providerType":"openai-responses","baseUrl":"http://localhost","models":["wire"],"contextLimit":20000},"b":{"providerType":"openai-responses","baseUrl":"http://localhost","models":["wire-b"],"contextLimit":20000}}}"""
                )!
                .AsObject();
            configuration["default"] = modelBackground is null ? "a" : "b";
            configuration["providers"]!["a"]!["asyncCompact"] = background;
            configuration["providers"]!["a"]!["idleCompactMinutes"] = idleMinutes;
            if (modelBackground is not null)
                configuration["providers"]!["a"]!["models"] = new JsonArray(
                    new JsonObject { ["id"] = "wire", ["asyncCompact"] = modelBackground.Value }
                );
            var models = HostModels.Parse(configuration, new JsonObject());
            Models = models;
            var agents = new AgentCatalog(data, work);
            var skills = new Skills(agents, Path.Combine(temp.Path, "skills"));
            var memory = new AgentMemory(agents, skills);
            Owner = new SessionOwner("s", "main", models) { Archive = Store.Archive };
            var requests = TestModelOwners.Create(
                http,
                options,
                new ModelRouting(),
                images: Store.Images
            );
            var authorizationData = Path.Combine(temp.Path, "authorization-data");
            var authorizationWork = Path.Combine(temp.Path, "authorization-work");
            Directory.CreateDirectory(authorizationWork);
            AuthorizationManager = new SessionManager(
                authorizationData,
                authorizationWork,
                options,
                models,
                Path.Combine(temp.Path, "skills")
            );
            var chat = new SessionChatService(
                requests,
                options,
                Owner,
                models,
                memory,
                (_, _) => { }
            );
            Owner.Registry = new SessionRegistry(Store, chat, ToolExecutor);
            Owner.Registry.Add("s");
            Owner.Compactor = new SessionCompactor(
                Owner,
                AuthorizationManager,
                Store,
                models,
                options,
                requests,
                memory,
                timeProvider: idleClock
            );
            Owner.EnableCommittedNotifications();
            Owner.Registry.OnTurnCompleted = (_, result) =>
                Owner.Compactor.AutoAfterTurnAsync(result);
            Owner.Registry.OnBeforeContinuation = async (_, result, consume, token) =>
            {
                if (HoldBeforeContinuation)
                {
                    ContinuationReached.TrySetResult();
                    await ContinuationRelease.Task;
                }
                Continuation = Owner.Compactor.BeforeContinuationAsync(result, consume, token);
                if (!HoldBeforeContinuation)
                    ContinuationReached.TrySetResult();
                await Continuation;
            };
            Owner.Registry.OnSafePoint = _ => Owner.Compactor.SafePointAsync();
            Owner.Registry.OnRetrySafePoint = _ =>
                Owner.Compactor.SafePointAsync(propagateFailure: true);
            Owner.Registry.HasCompletedCompact = _ => Owner.Compactor.HasCompletedJob;
            Owner.Registry.TriggerOverride = _ => Owner.StartProcessing();
        }

        internal static async Task<CompactFixture> CreateAsync(
            bool background = true,
            bool? modelBackground = null,
            TimeProvider? idleClock = null,
            double idleMinutes = 0
        )
        {
            var fixture = new CompactFixture(background, modelBackground, idleClock, idleMinutes);
            if (modelBackground is not null)
                await fixture.Owner.UpdateModelAsync(new JsonObject { ["model"] = "a" });
            await fixture.Owner.Entry.SaveLane.SaveStrictAsync();
            return fixture;
        }

        internal async Task SeedAsync(byte[]? image = null)
        {
            for (var i = 0; i < 7; i++)
            {
                var seedText = "seed " + i + " " + new string('x', 5000);
                var item = QueueItem.UserText(seedText);
                if (i == 0 && image is not null)
                    item = item with
                    {
                        Parts =
                        [
                            new JsonObject { ["text"] = seedText },
                            new JsonObject
                            {
                                ["inlineData"] = new JsonObject
                                {
                                    ["mimeType"] = "image/png",
                                    ["data"] = Convert.ToBase64String(image),
                                },
                            },
                        ],
                    };
                await Owner.Registry.Ingress.EnqueueAsync("s", item);
                await Owner.DrainForegroundAsync();
            }
        }

        public async ValueTask DisposeAsync()
        {
            Owner.Compactor.StopIdleScheduling();
            await Owner.Compactor.DrainIdleAsync();
            StageRelease.Set();
            ApplyRelease.Set();
            ContinuationRelease.TrySetResult();
            Peer.ReleaseForeground();
            Peer.ReleasePlan();
            if (Owner.Compactor.Active)
                await Owner.Compactor.StopAsync().WaitAsync(TimeSpan.FromSeconds(5));
            await Owner.DrainAsync().WaitAsync(TimeSpan.FromSeconds(10));
            await AuthorizationManager.DisposeAsync();
            http.Dispose();
            StageRelease.Dispose();
            ApplyRelease.Dispose();
            temp.Dispose();
        }
    }

    private sealed class CompactPeer : HttpMessageHandler
    {
        internal readonly TaskCompletionSource PlanReached =
                new(TaskCreationOptions.RunContinuationsAsynchronously),
            ForegroundReached = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly TaskCompletionSource plan =
                new(TaskCreationOptions.RunContinuationsAsynchronously),
            foreground = new(TaskCreationOptions.RunContinuationsAsynchronously);
        internal string? PlanRequestModel,
            PlanInstructions;
        internal bool RetryPlanOnce,
            FailPlan,
            FailForegroundOnce;
        internal int NormalRequests;
        internal int PlannerRequests;
        internal bool RejectFullHistory;
        internal readonly List<string> PlannerBodies = [];
        internal int? NextUsage;
        internal bool NextTool;
        internal readonly TaskCompletionSource NextNormalReached = new(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        internal Func<bool>? Phase;
        internal readonly List<string> NormalBodies = [];
        internal readonly List<bool> CompactingAtSend = [];

        internal void ReleasePlan() => plan.TrySetResult();

        internal void ReleaseForeground() => foreground.TrySetResult();

        protected override async Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken
        )
        {
            var body = await request.Content!.ReadAsStringAsync(cancellationToken);
            var owned = JsonNode.Parse(body)!.AsObject();
            var input = owned["input"]!
                .AsArray()
                .OfType<JsonObject>()
                .Where(row => SessionWait.Text(row["role"]) == "user")
                .SelectMany(row => row["content"]!.AsArray().OfType<JsonObject>())
                .Select(row => SessionWait.Text(row["text"]) ?? "")
                .ToArray();
            JsonArray output;
            var planning = input.Any(text =>
                text.Contains("COMPACTION STARTED:", StringComparison.Ordinal)
            );
            if (input.Any(text => text.Contains("COMPACTION STARTED:", StringComparison.Ordinal)))
            {
                Interlocked.Increment(ref PlannerRequests);
                PlanRequestModel = SessionWait.Text(owned["model"]);
                PlanInstructions = ResponsesRequestShape.SystemPrompt(owned);
                PlanReached.TrySetResult();
                await plan.Task.WaitAsync(cancellationToken);
                if (RetryPlanOnce)
                {
                    RetryPlanOnce = false;
                    return new HttpResponseMessage(HttpStatusCode.ServiceUnavailable)
                    {
                        Content = new StringContent("temporary planner failure"),
                    };
                }
                PlannerBodies.Add(body);
                if (RejectFullHistory && body.Contains("seed 6 xxx", StringComparison.Ordinal))
                    return new HttpResponseMessage(HttpStatusCode.OK)
                    {
                        Content = new StringContent(
                            "data: {\"type\":\"response.failed\",\"response\":{\"error\":{\"message\":\"context_length_exceeded\"}}}\n\n",
                            Encoding.UTF8,
                            "text/event-stream"
                        ),
                    };
                if (FailPlan)
                    return new HttpResponseMessage(HttpStatusCode.BadRequest)
                    {
                        Content = new StringContent("planner rejected"),
                    };
                var ranges = Regex.Matches(
                    string.Join('\n', input),
                    "^- M#(\\d+)(?:-#(\\d+))?\\s",
                    RegexOptions.Multiline
                );
                var start = long.Parse(ranges[0].Groups[1].Value);
                var last = ranges[^1];
                var end = long.Parse(
                    last.Groups[2].Success ? last.Groups[2].Value : last.Groups[1].Value
                );
                var args = new JsonObject
                {
                    ["replaceAsBlocks"] = new JsonArray(
                        new JsonObject
                        {
                            ["level"] = 1,
                            ["sourceKind"] = "message",
                            ["sourceStart"] = start,
                            ["sourceEnd"] = end,
                            ["summary"] = "Prior context.",
                        }
                    ),
                };
                output = new JsonArray(
                    new JsonObject
                    {
                        ["type"] = "function_call",
                        ["id"] = "output-plan",
                        ["call_id"] = "plan",
                        ["name"] = "submit_compact_plan",
                        ["arguments"] = args.ToJsonString(),
                    }
                );
            }
            else
            {
                Interlocked.Increment(ref NormalRequests);
                if (NormalRequests >= 9)
                    NextNormalReached.TrySetResult();
                NormalBodies.Add(body);
                CompactingAtSend.Add(Phase?.Invoke() ?? false);
                if (input.LastOrDefault() == "hold foreground")
                {
                    ForegroundReached.TrySetResult();
                    await foreground.Task.WaitAsync(cancellationToken);
                }
                if (FailForegroundOnce)
                {
                    FailForegroundOnce = false;
                    return new HttpResponseMessage(HttpStatusCode.ServiceUnavailable)
                    {
                        Content = new StringContent("owned foreground retry"),
                    };
                }
                output = new JsonArray(
                    new JsonObject
                    {
                        ["type"] = "message",
                        ["role"] = "assistant",
                        ["content"] = new JsonArray(
                            new JsonObject { ["type"] = "output_text", ["text"] = "answer" }
                        ),
                    }
                );
            }
            if (NextTool && !planning)
            {
                NextTool = false;
                output = new JsonArray(
                    FunctionCall(
                        "actual-tool",
                        "read",
                        new JsonObject { ["filePath"] = "fixture.txt" }
                    )
                );
            }
            var reportedUsage = planning ? null : NextUsage;
            if (!planning)
                NextUsage = null;
            var payload = new JsonObject
            {
                ["type"] = "response.completed",
                ["response"] = new JsonObject
                {
                    ["usage"] = reportedUsage is null
                        ? null
                        : new JsonObject
                        {
                            ["input_tokens"] = reportedUsage,
                            ["output_tokens"] = 1,
                        },
                    ["id"] = "response",
                    ["status"] = "completed",
                    ["output"] = output,
                },
            };
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    "data: " + payload.ToJsonString() + "\n\n",
                    Encoding.UTF8,
                    "text/event-stream"
                ),
            };
        }
    }
}
