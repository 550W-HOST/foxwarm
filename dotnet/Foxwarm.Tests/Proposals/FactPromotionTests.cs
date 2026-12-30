using System.Text.Json.Nodes;
using Foxwarm.Channels;
using Foxwarm.Proposals;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Foxwarm.Vector;

namespace Foxwarm.Tests;

[Trait("Backend", "neutral")]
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
        var memory = new JsonArray(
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
        );
        f.Manager.Storage.Archive.ForSession(session)
            .WriteBlocks([
                new(
                    session,
                    SessionIdentity.Agent(session),
                    block,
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
                    memory,
                    DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
                ),
            ]);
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
        // Investigation retains the Session prefix; repair is answer-only.
        static string[] Tools(JsonObject body) =>
            (body["tools"] as JsonArray ?? [])
                .Select(tool => tool?["name"]?.GetValue<string>() ?? "")
                .ToArray();
        Assert.Contains("exec", Tools(bodies[0]));
        Assert.Equal(Tools(bodies[0]), Tools(bodies[1]));
        Assert.Equal(bodies[0]["tools"]!.ToJsonString(), bodies[2]["tools"]!.ToJsonString());
        Assert.Equal("none", bodies[2]["tool_choice"]?.GetValue<string>());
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

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Repeated_reads_leave_an_answer_only_final_request_and_two_repairs(
        bool succeeds
    )
    {
        var bodies = new List<JsonObject>();
        var hash = VectorRows.FactHash("environment", Recurring);
        await using var server = new ScriptedResponsesSequenceServer(
            12,
            (index, stream, request) =>
            {
                bodies.Add(JsonNode.Parse(request.Body)!.AsObject());
                var output =
                    index < 9
                        ? Call(
                            "c" + index,
                            "ctl",
                            new JsonObject { ["command"] = "memory read MEMORY.md --agent shared" }
                        )
                        : ExternalChannelFixture.Output(
                            index == 11 && succeeds
                                ? Answer(
                                    new JsonObject
                                    {
                                        ["proposals"] = new JsonArray(MemoryProposal(hash)),
                                    }
                                )
                                : "not JSON"
                        );
                return LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "text/event-stream",
                    ExternalChannelFixture.Complete(new JsonArray(output))
                );
            }
        );
        await using var f = await Fixture(server.BaseUri);
        InsertFacts(f, "worker/a", 1, ("environment", Recurring, "assistant"));
        InsertFacts(f, "worker/b", 1, ("environment", Recurring, "assistant"));
        var service = f.Manager.Proposals;
        var summary = await service.RunFactPromotionAsync("worker", default);
        var run = service.Store.LastRun("facts", "worker")!;
        Assert.Equal(12, bodies.Count);
        Assert.Contains("1 read round", bodies[8]["input"]!.AsArray()[^1]!.ToJsonString());
        Assert.Contains("final JSON", bodies[9]["input"]!.AsArray()[^1]!.ToJsonString());
        Assert.All(
            bodies.Skip(9),
            body =>
            {
                Assert.Equal(bodies[0]["tools"]!.ToJsonString(), body["tools"]!.ToJsonString());
                Assert.Equal("none", body["tool_choice"]!.GetValue<string>());
            }
        );
        Assert.Equal(succeeds ? "done" : "failed", run.Status);
        Assert.Equal(succeeds ? 1 : 0, run.Proposals);
        Assert.All(
            service.Store.FactStatesOf(hash),
            row => Assert.Equal(succeeds ? FactStates.Promoted : FactStates.Pending, row.State)
        );
        if (!succeeds)
            Assert.Contains("json block", summary);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task A_completed_batch_survives_failure_or_cancellation_and_the_next_run_only_decides_pending_facts(
        bool cancel
    )
    {
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        var ids = new List<string[]>();
        var retryIndex = cancel ? 2 : 4;
        await using var server = new ScriptedResponsesSequenceServer(
            retryIndex + 1,
            (index, stream, request) =>
            {
                var body = JsonNode.Parse(request.Body)!.AsObject();
                var facts = System
                    .Text.RegularExpressions.Regex.Matches(
                        body.ToJsonString(),
                        @"fact:([0-9a-f]{24}) \[pending\]"
                    )
                    .Select(m => m.Groups[1].Value)
                    .ToArray();
                ids.Add(facts);
                var answer = new JsonObject
                {
                    ["proposals"] = new JsonArray(),
                    ["none"] = "Covered by documentation.",
                    ["covered"] = new JsonArray(
                        new JsonObject
                        {
                            ["where"] = "README.md",
                            ["facts"] = new JsonArray(facts.Select(x => (JsonNode?)x).ToArray()),
                        }
                    ),
                };
                if (index == 1 && cancel)
                {
                    stop.Cancel();
                    return Task.CompletedTask;
                }
                var text = index == 0 || index == retryIndex ? Answer(answer) : "no answer";
                return LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "text/event-stream",
                    ExternalChannelFixture.Complete(
                        new JsonArray(ExternalChannelFixture.Output(text))
                    )
                );
            }
        );
        await using var f = await Fixture(server.BaseUri);
        InsertFacts(
            f,
            "worker/a",
            1,
            Enumerable
                .Range(0, FactPromotion.BatchSize + 1)
                .Select(i => ("fact", $"Build checklist step {i}.", "assistant"))
                .ToArray()
        );
        var service = f.Manager.Proposals;
        if (cancel)
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
                service.RunFactPromotionAsync("worker", stop.Token)
            );
        else
            await service.RunFactPromotionAsync("worker", stop.Token);
        Assert.Equal(
            cancel ? "cancelled" : "partial",
            service.Store.LastRun("facts", "worker")!.Status
        );
        Assert.Equal(FactPromotion.BatchSize, ids[0].Length);
        Assert.All(
            ids[0],
            hash =>
                Assert.Equal(
                    FactStates.Covered,
                    Assert.Single(service.Store.FactStatesOf(hash)).State
                )
        );
        var remaining = Assert.Single(ids[1]);
        Assert.Equal(
            FactStates.Pending,
            Assert.Single(service.Store.FactStatesOf(remaining)).State
        );
        await service.RunFactPromotionAsync("worker", default);
        Assert.Equal(remaining, Assert.Single(ids[retryIndex]));
        Assert.Equal("done", service.Store.LastRun("facts", "worker")!.Status);
        Assert.Equal(
            FactStates.Covered,
            Assert.Single(service.Store.FactStatesOf(remaining)).State
        );
        Assert.Contains("no new facts", await service.RunFactPromotionAsync("worker", default));
        Assert.Equal(retryIndex + 1, server.RequestCount);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Late_calls_get_paired_refusals_and_share_the_repair_budget(bool corrected)
    {
        var hash = VectorRows.FactHash("fact", OneOff);
        var bodies = new List<JsonObject>();
        await using var server = new ScriptedResponsesSequenceServer(
            3,
            (index, stream, request) =>
            {
                bodies.Add(JsonNode.Parse(request.Body)!.AsObject());
                var output = index switch
                {
                    0 => new JsonArray(ExternalChannelFixture.Output("no JSON")),
                    2 when corrected => new JsonArray(
                        ExternalChannelFixture.Output(
                            $$"""{"none":"One-off.","dropped":[{"facts":["{{hash}}"],"reason":"Work state."}]}"""
                        )
                    ),
                    _ => new JsonArray(
                        Call(
                            "late-a" + index,
                            "ctl",
                            new JsonObject { ["command"] = "memory read MEMORY.md --agent shared" }
                        ),
                        Call("late-b" + index, "ctl", new JsonObject { ["command"] = "task list" })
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
        InsertFacts(f, "worker/a", 1, ("fact", OneOff, "assistant"));
        var service = f.Manager.Proposals;
        await service.RunFactPromotionAsync("worker", default);
        var saved = service.Store.LastRun("facts", "worker")!;
        Assert.Equal(3, bodies.Count);
        var input = bodies[2]["input"]!.AsArray();
        foreach (var id in new[] { "late-a1", "late-b1" })
        {
            var output = Assert.Single(
                input,
                item =>
                    item?["type"]?.ToString() == "function_call_output"
                    && item["call_id"]?.ToString() == id
            );
            Assert.Contains(ReviewGate.BudgetRefusal, output!["output"]!.ToString());
        }
        Assert.Contains(ReviewGate.BudgetRefusal, input[^1]!.ToString());
        Assert.Equal(corrected ? "done" : "failed", saved.Status);
        Assert.Equal(corrected ? "completed" : "noAnswer", saved.Outcome!["reason"]!.ToString());
        Assert.Equal(
            corrected ? FactStates.Dropped : FactStates.Pending,
            Assert.Single(service.Store.FactStatesOf(hash)).State
        );
    }

    [Fact]
    public void Older_preferences_reach_the_first_batch_even_when_new_decisions_fill_each_run()
    {
        static FactOccurrence Fact(int time, string kind) =>
            new("worker/a", "worker", time, $"id-{time}", kind, $"Rule {time}", null, "user", time);
        var waiting = Enumerable.Range(1, 5).Select(i => Fact(i, "decision")).ToList();
        var preference = Fact(6, "preference");
        waiting.Add(preference);
        for (var week = 0; week < 2; week++)
        {
            waiting.AddRange(Enumerable.Range(10 + week * 70, 70).Select(i => Fact(i, "decision")));
            var (text, shown) = FactPromotion.Render(waiting, [], new HashSet<string>());
            Assert.Equal(FactPromotion.BatchSize, shown.Count);
            var selected = shown.Keys.Take(FactPromotion.MaxProposals).ToHashSet();
            Assert.Equal(week == 1, selected.Contains(preference.Hash));
            if (week == 1)
                Assert.StartsWith("- fact:" + preference.Hash + " ", text);
            waiting.RemoveAll(f => selected.Contains(f.Hash));
        }
    }

    [Fact]
    public async Task Correction_groups_bad_fact_ids_and_limits_examples()
    {
        await using var f = await Fixture();
        var validator = new ProposalValidator
        {
            Targets = f.Manager.Proposals.Targets,
            MaxProposals = 0,
            TargetAgents = new HashSet<string> { "worker" },
            DefaultAgent = "worker",
            Facts = new Dictionary<string, IReadOnlyList<FactOccurrence>>
            {
                ["known"] =
                [
                    new("worker/a", "worker", 1, "known", "fact", OneOff, null, "assistant", 1),
                ],
            },
            CheckEvidence = _ => null,
        };
        var entries = new JsonArray();
        foreach (
            var id in new[] { "known", "known" }.Concat(
                Enumerable.Range(0, 12).Select(i => "bad-" + i)
            )
        )
            entries.Add(
                new JsonObject { ["facts"] = new JsonArray(id, id), ["reason"] = "One-off." }
            );
        var answer = await validator.ValidateAsync(
            Answer(new JsonObject { ["none"] = "None.", ["dropped"] = entries }),
            default
        );
        var error = Assert.Single(answer.Errors);
        Assert.Contains("fact:known", error);
        Assert.Contains("fact:bad-0", error);
        Assert.Equal(8, error.Split("fact:").Length - 1);
        Assert.DoesNotContain("fact:bad-7", error);
        Assert.Empty(answer.Dropped);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task A_partly_valid_answer_commits_only_reviewed_evidence_and_leaves_omissions_pending(
        bool conflict
    )
    {
        var recurring = VectorRows.FactHash("environment", Recurring);
        var oneOff = VectorRows.FactHash("fact", OneOff);
        var answer = Answer(
            new JsonObject
            {
                ["proposals"] = new JsonArray(MemoryProposal(recurring)),
                ["dropped"] = !conflict
                    ? new JsonArray()
                    : new JsonArray(
                        new JsonObject
                        {
                            ["facts"] = new JsonArray(recurring, oneOff),
                            ["reason"] = "Conflicts with promoted evidence.",
                        }
                    ),
            }
        );
        await using var server = new ScriptedResponsesSequenceServer(
            3,
            (_, stream, _) =>
                LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "text/event-stream",
                    ExternalChannelFixture.Complete(
                        new JsonArray(ExternalChannelFixture.Output(answer))
                    )
                )
        );
        await using var f = await Fixture(server.BaseUri);
        InsertFacts(
            f,
            "worker/a",
            1,
            ("environment", Recurring, "assistant"),
            ("fact", OneOff, "assistant")
        );
        InsertFacts(f, "worker/b", 1, ("environment", Recurring, "assistant"));
        var service = f.Manager.Proposals;
        await service.RunFactPromotionAsync("worker", default);
        var saved = service.Store.LastRun("facts", "worker")!;
        Assert.Equal("partial", saved.Status);
        Assert.Equal(3, server.RequestCount);
        Assert.Equal(
            conflict ? "invalidAnswer" : "missingDecisions",
            saved.Outcome!["reason"]!.GetValue<string>()
        );
        Assert.Equal(1, saved.Outcome["pending"]!.GetValue<int>());
        Assert.NotNull(saved.Outcome["diagnostic"]);
        Assert.Equal(1, saved.Proposals);
        Assert.Single(service.Store.ByRuns([saved.Id]));
        Assert.All(
            service.Store.FactStatesOf(recurring),
            row => Assert.Equal(FactStates.Promoted, row.State)
        );
        Assert.Equal(FactStates.Pending, Assert.Single(service.Store.FactStatesOf(oneOff)).State);
    }

    [Fact]
    public async Task A_large_backlog_is_bounded_and_each_pending_fact_is_decided_once()
    {
        const int total = 1560;
        var batches = new List<string[]>();
        await using var server = new ScriptedResponsesSequenceServer(
            48,
            (_, stream, request) =>
            {
                var facts = System
                    .Text.RegularExpressions.Regex.Matches(
                        request.Body,
                        @"fact:([0-9a-f]{24}) \[pending\]"
                    )
                    .Select(m => m.Groups[1].Value)
                    .ToArray();
                batches.Add(facts);
                var answer = new JsonObject
                {
                    ["proposals"] = new JsonArray(),
                    ["none"] = "One-off observations.",
                    ["dropped"] = new JsonArray(
                        new JsonObject
                        {
                            ["reason"] = "Work state.",
                            ["facts"] = new JsonArray(facts.Select(x => (JsonNode?)x).ToArray()),
                        }
                    ),
                };
                return LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "text/event-stream",
                    ExternalChannelFixture.Complete(
                        new JsonArray(ExternalChannelFixture.Output(Answer(answer)))
                    )
                );
            }
        );
        await using var f = await Fixture(server.BaseUri);
        foreach (var group in Enumerable.Range(0, total).GroupBy(i => i % 69))
            InsertFacts(
                f,
                $"worker/s{group.Key}",
                1,
                group
                    .Select(i =>
                        (
                            "fact",
                            $"Observation {i}: " + new string('x', i % 2 == 0 ? 480 : 190),
                            "assistant"
                        )
                    )
                    .ToArray()
            );
        var service = f.Manager.Proposals;
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(60));
        for (var run = 0; run < 16; run++)
        {
            var start = batches.Count;
            await service.RunFactPromotionAsync("worker", deadline.Token);
            Assert.InRange(batches.Count - start, 1, FactPromotion.MaxBatches);
            if (run == 0)
            {
                Assert.Equal(8, batches.Count);
                Assert.True(batches.Sum(batch => batch.Length) > 192);
            }
            var saved = service.Store.LastRun("facts", "worker")!;
            if (saved.Status == "done")
                break;
            Assert.Equal("partial", saved.Status);
            Assert.Contains("pending", saved.Detail);
        }
        Assert.All(batches, batch => Assert.InRange(batch.Length, 1, FactPromotion.BatchSize));
        Assert.Equal(total, batches.Sum(batch => batch.Length));
        Assert.Equal(total, batches.SelectMany(batch => batch).Distinct().Count());
        Assert.Contains(
            "no new facts",
            await service.RunFactPromotionAsync("worker", deadline.Token)
        );
    }

    [Fact]
    public async Task Historical_run_details_and_statuses_are_preserved_verbatim()
    {
        await using var f = await Fixture();
        var store = f.Manager.Proposals.Store;
        var run = store.StartRun("facts", "worker", "worker/fact-review");
        var error =
            "Fact promotion for `worker`: no new proposals. Invalid proposals were dropped: No final answer within 12 rounds.";
        store.FinishRun(run.Id, "partial", error, 0);
        var row = store.LastRun("facts", "worker")!;
        Assert.Equal("partial", row.Status);
        Assert.Equal(error, row.Detail);
        Assert.Null(row.Outcome);
    }

    [Fact]
    public async Task Matching_uses_a_slot_and_deferred_facts_wait_until_the_next_run()
    {
        var batches = new List<string[]>();
        await using var server = new ScriptedResponsesSequenceServer(
            4,
            (index, stream, request) =>
            {
                var facts = System
                    .Text.RegularExpressions.Regex.Matches(
                        request.Body,
                        @"fact:([0-9a-f]{24}) \[pending\]"
                    )
                    .Select(m => m.Groups[1].Value)
                    .ToArray();
                batches.Add(facts);
                var proposals = new JsonArray();
                var answer = new JsonObject { ["proposals"] = proposals };
                if (index is 0 or 1)
                {
                    for (var i = 0; i < (index == 0 ? 1 : 5); i++)
                    {
                        var proposal = MemoryProposal(facts[i]);
                        proposal["rule"] = $"Standing preference {i}.";
                        proposals.Add(proposal);
                    }
                }
                else
                    answer["none"] = "No proposals this batch.";
                // Leave one valuable fact in each of the two batches for the next run.
                var covered = index switch
                {
                    0 => Array.Empty<string>(),
                    1 => facts[5..^1],
                    2 => facts[..^1],
                    _ => facts,
                };
                if (covered.Length > 0)
                    answer["covered"] = new JsonArray(
                        new JsonObject
                        {
                            ["where"] = "README.md",
                            ["facts"] = new JsonArray(covered.Select(x => (JsonNode?)x).ToArray()),
                        }
                    );
                return LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "text/event-stream",
                    ExternalChannelFixture.Complete(
                        new JsonArray(ExternalChannelFixture.Output(Answer(answer)))
                    )
                );
            }
        );
        await using var f = await Fixture(server.BaseUri);
        var service = f.Manager.Proposals;
        InsertFacts(f, "worker/a", 1, ("preference", "Initial preference.", "user"));
        await service.RunFactPromotionAsync("worker", default);
        InsertFacts(
            f,
            "worker/b",
            1,
            Enumerable
                .Range(0, 66)
                .Select(i => ("preference", $"Preference {i}.", "user"))
                .ToArray()
        );
        await service.RunFactPromotionAsync("worker", default);
        var saved = service.Store.LastRun("facts", "worker")!;
        Assert.Equal("partial", saved.Status);
        Assert.Equal(4, saved.Proposals);
        Assert.Equal(1, saved.Outcome!["matched"]!.GetValue<int>());
        Assert.Equal(64, saved.Outcome["reviewed"]!.GetValue<int>());
        Assert.Equal(2, saved.Outcome["pending"]!.GetValue<int>());
        Assert.Equal("limit", saved.Outcome["reason"]!.GetValue<string>());
        Assert.Equal(3, batches.Count);
        Assert.Empty(batches[1].Intersect(batches[2]));
        await service.RunFactPromotionAsync("worker", default);
        Assert.Equal(new[] { batches[1][^1], batches[2][^1] }.Order(), batches[3].Order());
        Assert.Equal("done", service.Store.LastRun("facts", "worker")!.Status);
    }

    [Fact]
    public async Task Concurrent_family_reviews_file_only_once_for_the_same_pending_evidence()
    {
        var hash = VectorRows.FactHash("decision", Recurring);
        var bothReading = new TaskCompletionSource(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        var readers = 0;
        await using var server = new ConcurrentResponsesServer(
            async (request, stream) =>
            {
                if (await AutomaticTitleRequests.AnswerAsync(stream, request))
                    return;
                var index = Interlocked.Increment(ref readers);
                if (index == 2)
                    bothReading.TrySetResult();
                await bothReading.Task.WaitAsync(TimeSpan.FromSeconds(15));
                var proposal = MemoryProposal(hash);
                proposal["rule"] = $"Reviewer {index} wording.";
                var answer = Answer(new JsonObject { ["proposals"] = new JsonArray(proposal) });
                await LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "text/event-stream",
                    ExternalChannelFixture.Complete(
                        new JsonArray(ExternalChannelFixture.Output(answer))
                    )
                );
            }
        );
        await using var f = await Fixture(server.BaseUri);
        InsertFacts(f, "worker/a", 1, ("decision", Recurring, "user"));
        var service = f.Manager.Proposals;
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        await Task.WhenAll(
            service.RunFactPromotionAsync("worker", deadline.Token),
            service.RunFactPromotionAsync("shared", deadline.Token)
        );
        var proposal = Assert.Single(service.Store.List(["shared"], [ProposalStatuses.Open]));
        Assert.Equal(proposal.Id, Assert.Single(service.Store.FactStatesOf(hash)).StateRef);
        var runs = service.Store.Runs(null, null, "facts", 2);
        Assert.Equal(2, runs.Count);
        Assert.Equal(1, runs.Sum(run => run.Proposals));
        Assert.Equal(1, runs.Sum(run => run.Outcome!["reviewed"]!.GetValue<int>()));
        Assert.All(
            runs,
            run =>
            {
                Assert.Equal("done", run.Status);
                Assert.Equal(0, run.Outcome!["pending"]!.GetValue<int>());
                Assert.Equal(0, run.Outcome["matched"]!.GetValue<int>());
            }
        );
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
            f.Owner.Id
        );
        Assert.Contains("Review is off", Assert.Single(replies));
        replies.Clear();
        await f.Router.HandleExternalCommandAsync(
            source,
            "/proposals",
            "facts --agent-name worker",
            f.Owner.Id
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
