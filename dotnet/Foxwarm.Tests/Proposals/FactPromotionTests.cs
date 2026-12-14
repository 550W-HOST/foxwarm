using System.Text.Json.Nodes;
using Foxwarm.Channels;
using Foxwarm.Proposals;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Foxwarm.Vector;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Tests;

public sealed class FactPromotionTests
{
    private const string Recurring =
        "Build the WebUI with `--configLoader runner` on read-only mounts.";
    private const string OneOff = "The release branch was cut on Tuesday.";

    private static async Task<ExternalChannelFixture> Fixture(Uri? provider = null)
    {
        var f = await ExternalChannelFixture.CreateAsync(
            new JsonObject { ["alpha"] = ExternalChannelFixture.Channel() },
            provider
        );
        await f.Manager.CreateAgentAsync("shared", createMainSession: false);
        await f.Manager.CreateAgentAsync("worker", createMainSession: true, inherit: "shared");
        Directory.CreateDirectory(f.Manager.MemoryDirectory("shared"));
        await File.WriteAllTextAsync(
            Path.Combine(f.Manager.MemoryDirectory("shared"), "MEMORY.md"),
            "# Shared\n\n- Rule one.\n"
        );
        return f;
    }

    private static void InsertFacts(
        ExternalChannelFixture f,
        string session,
        long block,
        params (string Kind, string Text, string By)[] facts
    )
    {
        using var connection = new SqliteConnection(
            new SqliteConnectionStringBuilder
            {
                DataSource = f.Manager.ArchiveDatabase,
                Pooling = false,
            }.ToString()
        );
        connection.Open();
        using var create = connection.CreateCommand();
        create.CommandText =
            "CREATE TABLE IF NOT EXISTS archive_blocks (session_id TEXT NOT NULL, agent TEXT NOT NULL DEFAULT 'main', id INTEGER NOT NULL, level INTEGER NOT NULL, source_kind TEXT NOT NULL, source_start INTEGER NOT NULL, source_end INTEGER NOT NULL, source_block_ids_json TEXT, raw_start_seq INTEGER NOT NULL, raw_end_seq INTEGER NOT NULL, raw_start_timestamp INTEGER, raw_end_timestamp INTEGER, summary TEXT NOT NULL, memory_facts_json TEXT, created_at INTEGER NOT NULL, friction_score INTEGER, PRIMARY KEY (session_id, id)); PRAGMA busy_timeout=5000;";
        create.ExecuteNonQuery();
        using var insert = connection.CreateCommand();
        insert.CommandText =
            "INSERT INTO archive_blocks(session_id,agent,id,level,source_kind,source_start,source_end,raw_start_seq,raw_end_seq,summary,memory_facts_json,created_at) VALUES($s,$agent,$id,1,'message',1,4,1,4,'Summary.',$facts,$at)";
        insert.Parameters.AddWithValue("$s", session);
        insert.Parameters.AddWithValue("$agent", SessionIdentity.Agent(session));
        insert.Parameters.AddWithValue("$id", block);
        insert.Parameters.AddWithValue(
            "$facts",
            new JsonArray(
                facts
                    .Select(fact =>
                        (JsonNode?)
                            new JsonObject
                            {
                                ["kind"] = fact.Kind,
                                ["text"] = fact.Text,
                                ["attributedTo"] = fact.By,
                            }
                    )
                    .ToArray()
            ).ToJsonString()
        );
        insert.Parameters.AddWithValue("$at", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        insert.ExecuteNonQuery();
    }

    private static JsonObject Call(string id, string name, JsonObject args) =>
        new()
        {
            ["type"] = "function_call",
            ["call_id"] = id,
            ["name"] = name,
            ["arguments"] = args.ToJsonString(),
        };

    private static string Answer(JsonObject value) => "```json\n" + value.ToJsonString() + "\n```";

    private static JsonObject MemoryProposal(string hash) =>
        new()
        {
            ["kind"] = "memory",
            ["target"] = new JsonObject { ["agent"] = "shared", ["file"] = "MEMORY.md" },
            ["rule"] =
                "Build the WebUI with `--configLoader runner` where node_modules is read-only.",
            ["reason"] = "Two Sessions rediscovered it.",
            ["edits"] = new JsonArray(
                new JsonObject
                {
                    ["oldText"] = "- Rule one.\n",
                    ["newText"] =
                        "- Rule one.\n- Build the WebUI with `--configLoader runner` where node_modules is read-only.\n",
                }
            ),
            ["evidence"] = new JsonArray("fact:" + hash),
        };

    [Fact]
    public async Task Fact_promotion_runs_a_gated_read_only_review_in_the_Agents_fact_review_Session()
    {
        var recurring = VectorRows.FactHash("environment", Recurring);
        var oneOff = VectorRows.FactHash("fact", OneOff);
        var bodies = new List<JsonObject>();
        var marker = Path.Combine(
            Path.GetTempPath(),
            "review-gate-" + Guid.NewGuid().ToString("N")
        );
        await using var server = new ScriptedResponsesSequenceServer(
            3,
            (index, stream, request) =>
            {
                bodies.Add(JsonNode.Parse(request.Body)!.AsObject());
                var output = index switch
                {
                    0 => new JsonArray(
                        Call("c1", "exec", new JsonObject { ["command"] = "touch " + marker }),
                        Call(
                            "c2",
                            "ctl",
                            new JsonObject { ["command"] = "memory read MEMORY.md --agent shared" }
                        ),
                        Call(
                            "c3",
                            "ctl",
                            new JsonObject
                            {
                                ["command"] = "memory write NEW.md --agent shared --content x",
                            }
                        )
                    ),
                    // Only the one-off fact: the recurrence rule rejects it.
                    1 => new JsonArray(
                        ExternalChannelFixture.Output(
                            Answer(
                                new JsonObject
                                {
                                    ["proposals"] = new JsonArray(MemoryProposal(oneOff)),
                                }
                            )
                        )
                    ),
                    _ => new JsonArray(
                        ExternalChannelFixture.Output(
                            Answer(
                                new JsonObject
                                {
                                    ["proposals"] = new JsonArray(MemoryProposal(recurring)),
                                    ["dropped"] = new JsonArray(
                                        new JsonObject
                                        {
                                            ["facts"] = new JsonArray("fact:" + oneOff),
                                            ["reason"] = "Work state.",
                                        }
                                    ),
                                }
                            )
                        )
                    ),
                };
                return LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "text/event-stream",
                    ExternalChannelFixture.Complete(output)
                );
            }
        );
        await using var f = await Fixture(server.BaseUri);
        InsertFacts(
            f,
            "worker/a",
            1,
            ("environment", Recurring, "assistant"),
            ("fact", OneOff, "assistant")
        );
        InsertFacts(f, "worker/b", 3, ("environment", Recurring, "assistant"));

        var summary = await f.Manager.Proposals.RunFactPromotionAsync("worker", default);

        Assert.Contains("1 new proposal", summary);
        Assert.Equal(3, bodies.Count);
        // Declarations are the Session's ordinary tool set, unfiltered, in every round.
        static string[] Tools(JsonObject body) =>
            (body["tools"] as JsonArray ?? [])
                .Select(tool => tool?["name"]?.GetValue<string>() ?? "")
                .ToArray();
        Assert.Contains("exec", Tools(bodies[0]));
        Assert.Equal(Tools(bodies[0]), Tools(bodies[1]));
        Assert.Equal(Tools(bodies[0]), Tools(bodies[2]));
        var second = bodies[1].ToJsonString();
        Assert.False(File.Exists(marker));
        Assert.Equal(
            2,
            System.Text.RegularExpressions.Regex.Matches(second, "Review mode: only read").Count
        );
        Assert.Contains("Rule one.", second);
        Assert.Contains("fact:" + recurring, bodies[0].ToJsonString());
        Assert.False(File.Exists(Path.Combine(f.Manager.MemoryDirectory("shared"), "NEW.md")));
        Assert.Contains("one Session", bodies[2].ToJsonString());

        var proposal = Assert.Single(
            f.Manager.Proposals.Store.List(["shared"], [ProposalStatuses.Open])
        );
        Assert.Equal("facts", proposal.Source);
        Assert.Equal("worker/" + ProposalService.FactSessionName, proposal.SourceSessionId);
        Assert.All(
            f.Manager.Proposals.Store.FactStatesOf(recurring),
            state => Assert.Equal((FactStates.Promoted, proposal.Id), (state.State, state.StateRef))
        );
        Assert.Equal(
            FactStates.Dropped,
            Assert.Single(f.Manager.Proposals.Store.FactStatesOf(oneOff)).State
        );
        // The run wrote nothing to its Session.
        var owner = (
            await f.Manager.GetExistingAsync("worker/" + ProposalService.FactSessionName)
        )!;
        Assert.Empty(owner.Entry.Snapshot().History);
        Assert.Equal("done", f.Manager.Proposals.Store.LastRun("facts", "worker")!.Status);

        // Decided facts don't start another model request.
        Assert.Contains(
            "no new facts",
            await f.Manager.Proposals.RunFactPromotionAsync("worker", default)
        );
        Assert.Equal(3, server.RequestCount);
    }

    [Fact]
    public async Task Weekly_fact_promotion_starts_only_for_opted_in_Agents_once_a_week()
    {
        await using var f = await Fixture();
        var service = f.Manager.Proposals;
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        service.Store.Clock = () => now;
        Assert.Empty(service.RunDueFactPromotions());
        await service.SetSettingsAsync("worker", true, "weekly");
        Assert.Equal(["worker"], service.RunDueFactPromotions());
        await WaitIdle(service, "worker");
        Assert.Equal("No new facts.", service.Store.LastRun("facts", "worker")!.Detail);
        Assert.Empty(service.RunDueFactPromotions());
        now += (long)TimeSpan.FromDays(6).TotalMilliseconds;
        Assert.Empty(service.RunDueFactPromotions());
        now += (long)TimeSpan.FromDays(2).TotalMilliseconds;
        Assert.Equal(["worker"], service.RunDueFactPromotions());
        await WaitIdle(service, "worker");

        // The manual command needs the Agent's review setting.
        var replies = new List<string>();
        var source = new ExternalChannelContext(
            "alpha",
            "telegram",
            "commands",
            "11",
            "operator",
            text =>
            {
                lock (replies)
                    replies.Add(text);
                return Task.CompletedTask;
            }
        );
        await f.Router.HandleExternalCommandAsync(
            source,
            "/proposals",
            "facts --agent-name shared",
            f.Owner
        );
        Assert.Contains("Review is off", Assert.Single(replies));
        replies.Clear();
        await f.Router.HandleExternalCommandAsync(
            source,
            "/proposals",
            "facts --agent-name worker",
            f.Owner
        );
        await WaitIdle(service, "worker");
        for (var attempt = 0; attempt < 100 && replies.Count < 2; attempt++)
            await Task.Delay(20);
        Assert.Equal(2, replies.Count);
        Assert.Contains("started", replies[0]);
        Assert.Contains("no new facts", replies[1]);
    }

    [Fact]
    public async Task Runs_are_single_per_key_and_limited_to_two_at_once()
    {
        await using var f = await Fixture();
        var service = f.Manager.Proposals;
        var release = new TaskCompletionSource();
        var started = new List<string>();
        Func<CancellationToken, Task<string>> Run(string key) =>
            async token =>
            {
                lock (started)
                    started.Add(key);
                await release.Task.WaitAsync(token);
                return key;
            };
        var reports = new List<string>();
        Task Report(string summary)
        {
            lock (reports)
                reports.Add(summary);
            return Task.CompletedTask;
        }
        Assert.True(service.TryStart("a", Run("a"), Report));
        Assert.False(service.TryStart("a", Run("a"), Report));
        Assert.True(service.TryStart("b", Run("b"), Report));
        Assert.True(service.TryStart("c", Run("c"), Report));
        for (var attempt = 0; attempt < 100 && started.Count < 2; attempt++)
            await Task.Delay(10);
        await Task.Delay(100);
        lock (started)
            Assert.Equal(2, started.Count);
        Assert.True(service.Cancel("c"));
        release.SetResult();
        for (var attempt = 0; attempt < 200 && reports.Count < 3; attempt++)
            await Task.Delay(10);
        lock (reports)
        {
            Assert.Contains("a", reports);
            Assert.Contains("b", reports);
            Assert.Contains("⚠️ Cancelled.", reports);
        }
        Assert.False(service.IsRunning("a"));
    }

    [Fact]
    public async Task A_queued_run_cancelled_while_a_slot_is_released_does_not_start()
    {
        await using var f = await Fixture();
        var service = f.Manager.Proposals;
        service.Slots.Wait();
        service.Slots.Wait();
        var invoked = false;
        var reported = new TaskCompletionSource<string>(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        Assert.True(
            service.TryStart(
                "c",
                _ =>
                {
                    invoked = true;
                    return Task.FromResult("c");
                },
                summary =>
                {
                    reported.TrySetResult(summary);
                    return Task.CompletedTask;
                }
            )
        );
        // TryStart queues "c" on the slots before it returns, so this callback is registered
        // after the semaphore's own: callbacks run newest first, so the slot is released, and
        // granted to the still-queued "c", before the semaphore sees the cancellation.
        Assert.Equal(0, service.Slots.CurrentCount);
        Assert.True(service.IsRunning("c"));
        using var registration = service.RunToken("c").Register(() => service.Slots.Release());
        Assert.True(service.Cancel("c"));
        Assert.Equal("⚠️ Cancelled.", await reported.Task.WaitAsync(TimeSpan.FromSeconds(10)));
        Assert.False(invoked);
        Assert.Equal(1, service.Slots.CurrentCount);
    }

    [Fact]
    public async Task The_review_gate_admits_read_capabilities_in_direct_and_ctl_form()
    {
        await using var f = await Fixture();
        async Task<bool> Admits(string name, JsonObject args) =>
            ReviewGate.Admits(
                await f.Manager.ToolRegistry.ResolveAsync(name, args, "master", default)
            );
        Assert.True(await Admits("read", new JsonObject { ["filePath"] = "x" }));
        Assert.True(await Admits("ctl", new JsonObject { ["command"] = "memory read MEMORY.md" }));
        Assert.True(await Admits("ctl", new JsonObject { ["command"] = "skill load building" }));
        Assert.True(await Admits("ctl", new JsonObject { ["command"] = "skill list" }));
        Assert.True(await Admits("ctl", new JsonObject { ["command"] = "history recall B#1" }));
        Assert.True(await Admits("task", new JsonObject { ["action"] = "list" }));
        Assert.False(
            await Admits("task", new JsonObject { ["action"] = "create", ["title"] = "x" })
        );
        Assert.False(
            await Admits("ctl", new JsonObject { ["command"] = "skill copy building /tmp/x" })
        );
        Assert.False(
            await Admits(
                "ctl",
                new JsonObject { ["command"] = "memory edit MEMORY.md --old-text a --new-text b" }
            )
        );
        Assert.False(
            await Admits("write", new JsonObject { ["filePath"] = "x", ["content"] = "y" })
        );
        Assert.False(await Admits("exec", new JsonObject { ["command"] = "true" }));
        Assert.False(await Admits("run_script", new JsonObject { ["code"] = "return 1" }));
        Assert.False(
            await Admits(
                "send_to_session",
                new JsonObject { ["sessionId"] = "x", ["message"] = "y" }
            )
        );
    }

    private static async Task WaitIdle(ProposalService service, string agent)
    {
        for (
            var attempt = 0;
            attempt < 200 && service.IsRunning(ProposalService.FactKey(agent));
            attempt++
        )
            await Task.Delay(10);
        Assert.False(service.IsRunning(ProposalService.FactKey(agent)));
    }
}
