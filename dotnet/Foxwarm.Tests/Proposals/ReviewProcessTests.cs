using System.Net.Sockets;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Channels.WebUi;
using Foxwarm.Proposals;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// How a run went, read back from the request journal it left on either storage backend.
[Trait("Backend", "neutral")]
public sealed class ReviewProcessTests
{
    private static string? Text(JsonNode? node) => SessionWait.Text(node);

    private static ReviewProcess Process(ExternalChannelFixture f) =>
        new(f.Manager.Journal, f.Manager.Proposals.Store.Clock);

    private static JsonObject[] Entries(JsonObject? batch) =>
        batch!["entries"]!.AsArray().OfType<JsonObject>().ToArray();

    private static string[] Types(JsonObject? batch) =>
        Entries(batch)
            .Select(entry =>
                Text(entry["type"]) == "message"
                    ? Text(entry["message"]!["role"])!
                    : Text(entry["type"])!
            )
            .ToArray();

    private static Task Reply(NetworkStream stream, params JsonNode?[] output) =>
        LoopbackResponsesServer.WriteResponseAsync(
            stream,
            200,
            "text/event-stream",
            ExternalChannelFixture.Complete(new JsonArray(output))
        );

    private static JsonObject MemoryRead(string id) =>
        new()
        {
            ["type"] = "function_call",
            ["call_id"] = id,
            ["name"] = "ctl",
            ["arguments"] = new JsonObject { ["command"] = "memory read MEMORY.md" }.ToJsonString(),
        };

    private static string Covered(IEnumerable<string> facts) =>
        "```json\n"
        + new JsonObject
        {
            ["proposals"] = new JsonArray(),
            ["none"] = "Already documented.",
            ["covered"] = new JsonArray(
                new JsonObject
                {
                    ["where"] = "README.md",
                    ["facts"] = new JsonArray(
                        facts.Select(hash => (JsonNode?)("fact:" + hash)).ToArray()
                    ),
                }
            ),
        }.ToJsonString()
        + "\n```";

    private static async Task WriteMemory(ExternalChannelFixture f, string agent)
    {
        Directory.CreateDirectory(f.Manager.MemoryDirectory(agent));
        await File.WriteAllTextAsync(
            Path.Combine(f.Manager.MemoryDirectory(agent), "MEMORY.md"),
            "# Memory\n\n- Existing rule.\n" + new string('x', ReviewProcess.ToolTextCharacters)
        );
    }

    [Fact]
    public async Task Batches_show_reads_corrections_answers_and_a_failure_while_running_and_afterwards()
    {
        var held = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var server = new ScriptedResponsesSequenceServer(
            4,
            async (index, stream, request) =>
            {
                var facts = Regex
                    .Matches(request.Body, @"fact:([0-9a-f]{24}) \[pending\]")
                    .Select(match => match.Groups[1].Value);
                if (index == 0)
                    await Reply(stream, MemoryRead("c1"));
                else if (index == 1)
                    await Reply(stream, ExternalChannelFixture.Output("Nothing to report."));
                else if (index == 2)
                    await Reply(stream, ExternalChannelFixture.Output(Covered(facts)));
                else
                {
                    held.SetResult();
                    await release.Task;
                    await LoopbackResponsesServer.WriteResponseAsync(
                        stream,
                        400,
                        "application/json",
                        Encoding.UTF8.GetBytes("{\"error\":{\"message\":\"synthetic rejection\"}}")
                    );
                }
            }
        );
        await using var f = await ExternalChannelFixture.CreateAsync(
            new JsonObject { ["alpha"] = ExternalChannelFixture.Channel() },
            server.BaseUri
        );
        await WriteMemory(f, "main");
        f.Manager.Storage.Archive.ForSession("main/a")
            .WriteBlocks([
                new(
                    "main/a",
                    "main",
                    1,
                    1,
                    "message",
                    1,
                    4,
                    null,
                    1,
                    4,
                    null,
                    null,
                    "Summary.",
                    new JsonArray(
                        Enumerable
                            .Range(0, FactPromotion.BatchSize + 1)
                            .Select(i =>
                                (JsonNode?)
                                    new JsonObject
                                    {
                                        ["kind"] = "fact",
                                        ["text"] = $"Checklist step {i} (kitchen): sweep.",
                                        ["attributedTo"] = "assistant",
                                    }
                            )
                            .ToArray()
                    ),
                    DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
                ),
            ]);
        var store = f.Manager.Proposals.Store;
        var process = Process(f);
        var work = f.Manager.Proposals.RunFactPromotionAsync("main", default);
        await held.Task.WaitAsync(TimeSpan.FromSeconds(30));

        // Running: the finished batch is complete, the other one waits for its first answer.
        var run = store.LastRun("facts", "main")!;
        Assert.Equal("running", run.Status);
        var overview = await process.OverviewAsync(run, default);
        Assert.Equal(ReviewProcess.Recorded, Text(overview["state"]));
        Assert.Equal(4, (int)overview["requests"]!);
        Assert.Equal([3, 1], overview["batches"]!.AsArray().Select(b => (int)b!["requests"]!));
        var first = await process.BatchAsync(run, 0, 0, default);
        Assert.False((bool)first!["running"]!);
        Assert.Equal(0, (int)first["history"]!);
        Assert.Equal(["model", "tool", "user", "answer", "user", "answer"], Types(first));
        var waiting = await process.BatchAsync(run, 1, 0, default);
        Assert.True((bool)waiting!["running"]!);
        Assert.Empty(Entries(waiting));

        var entries = Entries(first);
        Assert.Equal("ctl", Text(entries[0]["message"]!["parts"]![0]!["functionCall"]!["name"]));
        Assert.Contains("Existing rule.", entries[1].ToJsonString());
        // A long tool result is shortened, and says so.
        Assert.True((long)entries[1]["clipped"]! > 0);
        Assert.True(entries[1].ToJsonString().Length < ReviewProcess.ToolTextCharacters + 2000);
        Assert.Null(entries[3]["answer"]);
        Assert.Equal("Nothing to report.", Text(entries[3]["text"]));
        Assert.Contains("not accepted", entries[4].ToJsonString());
        Assert.Equal("Already documented.", Text(entries[5]["answer"]!["none"]));
        // Cited facts read as their own words, whatever punctuation they hold.
        Assert.Equal(FactPromotion.BatchSize, entries[5]["facts"]!.AsObject().Count);
        Assert.All(
            entries[5]["facts"]!.AsObject(),
            fact => Assert.Matches(@"^Checklist step \d+ \(kitchen\): sweep\.$", Text(fact.Value))
        );
        // A later page starts where the previous one ended.
        var rest = await process.BatchAsync(run, 0, 4, default);
        Assert.Equal(["user", "answer"], Types(rest));
        Assert.Null(rest!["parts"]);

        // The instruction comes in parts, each fetched on its own.
        var parts = first["parts"]!.AsArray();
        Assert.Equal(
            ["task", "agents", "proposals", "facts", "answer", "system", "tools"],
            parts.Select(part => Text(part!["id"]))
        );
        Assert.True((int)parts[^1]!["count"]! > 0);
        var facts = await process.TextAsync(run, 0, "facts", 0, default);
        Assert.StartsWith("Facts:\n- fact:", Text(facts!["text"]));
        Assert.Null(facts["next"]);
        Assert.Contains(
            "Existing rule.",
            Text((await process.TextAsync(run, 0, "system", 0, default))!["text"])
        );
        Assert.Null(await process.TextAsync(run, 0, "other", 0, default));
        Assert.Null(await process.BatchAsync(run, 2, 0, default));

        release.SetResult();
        await Assert.ThrowsAnyAsync<Exception>(() => work.WaitAsync(TimeSpan.FromSeconds(30)));
        run = store.Run(run.Id)!;
        Assert.Equal("partial", run.Status);
        var failure = Assert.Single(Entries(await process.BatchAsync(run, 1, 0, default)));
        Assert.Equal("failure", Text(failure["type"]));
        Assert.False((bool)failure["cancelled"]!);
        Assert.Contains("synthetic rejection", Text(failure["message"]));
        // Nothing was written to the Session.
        var owner = (await f.Manager.GetExistingAsync(run.SessionId!))!;
        Assert.Empty(owner.Entry.Snapshot().History.Materialize());
    }

    [Fact]
    public async Task A_review_counts_the_Sessions_history_and_each_run_keeps_its_own_requests()
    {
        using var stop = new CancellationTokenSource();
        await using var server = new ScriptedResponsesSequenceServer(
            3,
            async (index, stream, _) =>
            {
                if (index == 2)
                    stop.Cancel();
                else
                    await Reply(
                        stream,
                        ExternalChannelFixture.Output(
                            index == 0
                                ? "Built."
                                : "```json\n{\"proposals\":[],\"none\":\"Routine.\"}\n```"
                        )
                    );
            }
        );
        await using var f = await ExternalChannelFixture.CreateAsync(
            new JsonObject { ["alpha"] = ExternalChannelFixture.Channel() },
            server.BaseUri
        );
        await WriteMemory(f, "main");
        var owner = await f.Manager.CreateNamedAsync("main", "work", "Work", null);
        await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText("Build it."));
        _ = owner.StartProcessing();
        await server.RequestAt(0).WaitAsync(TimeSpan.FromSeconds(30));
        await owner.DrainForegroundAsync().WaitAsync(TimeSpan.FromSeconds(30));

        var service = f.Manager.Proposals;
        var range = service.ResolveRange(owner, null)!;
        await service.RunReviewAsync(owner, range, default);
        await Task.Delay(5);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            service.RunReviewAsync(owner, range, stop.Token)
        );
        var runs = service.Store.Runs(null, owner.Id, "review", 5);
        Assert.Equal(["cancelled", "done"], runs.Select(run => run.Status));

        var process = Process(f);
        var history = owner.Entry.Snapshot().History.Count;
        var done = await process.BatchAsync(runs[1], 0, 0, default);
        Assert.Equal(history, (int)done!["history"]!);
        Assert.Equal(["answer"], Types(done));
        Assert.Equal("Routine.", Text(Entries(done)[0]["answer"]!["none"]));
        Assert.Equal(
            ["task", "proposals", "answer", "system", "tools"],
            done["parts"]!.AsArray().Select(part => Text(part!["id"]))
        );
        Assert.DoesNotContain("Build it.", done.ToJsonString());
        Assert.Equal(1, (int)(await process.OverviewAsync(runs[1], default))["requests"]!);

        var cancelled = Assert.Single(Entries(await process.BatchAsync(runs[0], 0, 0, default)));
        Assert.True((bool)cancelled["cancelled"]!);

        // A run that sent nothing has no process to show.
        var idle = service.Store.StartRun("facts", "main", null);
        Assert.Equal(
            ReviewProcess.None,
            Text((await process.OverviewAsync(idle, default))["state"])
        );
        Assert.Null(await process.BatchAsync(idle, 0, 0, default));
    }

    [Fact]
    public void Quoted_memory_does_not_move_the_instruction_parts()
    {
        var memory =
            "Facts:\n- kept\n"
            + ReviewPrompts.ProposalsStart
            + "none\nAnswer with one fenced json block";
        var text = ReviewPrompts.Facts(
            "main",
            ["main"],
            "- main",
            memory,
            "",
            "- main: MEMORY.md",
            "- p1 [open] rule",
            "- fact:abc [pending] (fact; main/a B#1): One.",
            90,
            5
        );
        var sections = ReviewProcess.Sections("facts", text);
        Assert.Equal(
            ["task", "agents", "proposals", "facts", "answer"],
            sections.Select(section => section.Id)
        );
        Assert.Contains("- kept", sections[1].Text);
        Assert.EndsWith("- p1 [open] rule", sections[2].Text);
        Assert.Equal("Facts:\n- fact:abc [pending] (fact; main/a B#1): One.", sections[3].Text);
        // An instruction without the known lines is still shown, as one part.
        Assert.Equal(
            ("task", "Something else."),
            Assert.Single(ReviewProcess.Sections("review", "Something else."))
        );
    }
}
