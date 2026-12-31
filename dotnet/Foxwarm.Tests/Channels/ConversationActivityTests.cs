using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class ConversationActivityTests
{
    private const double T = 1_700_000_000_000d;
    private const double Second = 1000d;

    private static double At(double seconds) => T + seconds * Second;

    private static JsonObject Row(string role, long seq, double timestamp, params JsonObject[] parts) =>
        new()
        {
            ["role"] = role,
            ["parts"] = new JsonArray(parts.Select(part => (JsonNode)part).ToArray()),
            ["__meta"] = new JsonObject { ["seq"] = seq, ["timestamp"] = timestamp },
        };

    private static JsonObject WithMeta(JsonObject message, JsonObject meta)
    {
        var target = message["__meta"]!.AsObject();
        foreach (var pair in meta)
            target[pair.Key] = pair.Value?.DeepClone();
        return message;
    }

    private static JsonObject TextPart(string text) => new() { ["text"] = text };

    private static JsonObject CallPart(string id, string name, JsonObject? args = null) =>
        new()
        {
            ["functionCall"] = new JsonObject
            {
                ["id"] = id,
                ["name"] = name,
                ["args"] = args ?? new JsonObject(),
            },
        };

    private static JsonObject ResponsePart(string id, string name, JsonObject response, JsonObject? extra = null)
    {
        var payload = new JsonObject
        {
            ["tool_use_id"] = id,
            ["name"] = name,
            ["response"] = response,
        };
        if (extra is not null)
            foreach (var pair in extra)
                payload[pair.Key] = pair.Value?.DeepClone();
        return new JsonObject { ["functionResponse"] = payload };
    }

    private static JsonObject Timing(double from, double to) =>
        new()
        {
            ["startedAt"] = At(from),
            ["completedAt"] = At(to),
            ["durationMs"] = (to - from) * Second,
        };

    private static JsonObject Held(double since)
    {
        var waits = new JsonArray(new JsonObject { ["start"] = since });
        return new JsonObject
        {
            ["state"] = "running-tool",
            ["busy"] = true,
            ["queueLength"] = 0,
            ["since"] = since,
            ["awaitingApproval"] = true,
            ["approvalWaits"] = waits,
            ["tool"] = new JsonObject
            {
                ["id"] = "c1",
                ["name"] = "exec",
                ["argsPreview"] = "Deploy 0.9.2",
                ["startedAt"] = since,
                ["approval"] = new JsonObject { ["id"] = "a-1", ["status"] = "pending" },
            },
        };
    }

    private static JsonObject Running(double since) =>
        new()
        {
            ["state"] = "running-tool",
            ["busy"] = true,
            ["queueLength"] = 0,
            ["since"] = since,
            ["tool"] = new JsonObject { ["id"] = "c1", ["name"] = "exec", ["startedAt"] = since },
        };

    private static JsonObject Idle() =>
        new() { ["state"] = "idle", ["busy"] = false, ["queueLength"] = 0 };

    private static bool Busy(JsonObject runtime) =>
        runtime["busy"] is JsonValue value && value.TryGetValue<bool>(out var busy) && busy;

    private static ConversationTimingContext Context(JsonObject runtime, double nowSeconds) =>
        new()
        {
            RuntimeState = runtime,
            BusyStartedAt = Busy(runtime) ? T : (double?)null,
            Now = At(nowSeconds),
        };

    private static List<JsonObject> Wire(
        IReadOnlyList<JsonObject> history,
        long? tailRetry = null,
        ConversationTimingContext? timing = null
    ) =>
        new ConversationProjection(
            history,
            new ConversationOptions(Usage: false, Dividers: false),
            tailRetry,
            timing
        )
            .Build()
            .Select(row => row.Wire())
            .ToList();

    private static JsonObject SingleActivity(IReadOnlyList<JsonObject> rows)
    {
        var row = Assert.Single(rows, item => item["activity"] is not null);
        return row["activity"]!.AsObject();
    }

    private static double NumberValue(JsonNode? node) => SessionWait.Number(node) ?? double.NaN;

    private static bool Flag(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue<bool>(out var flag) && flag;

    private static string? TextValue(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;

    private static JsonObject Task(long seq, double at) =>
        Row("user", seq, At(at), new JsonObject
        {
            ["system"] = "<foxwarm-message type=\"task\" event=\"assigned\">\nPlease check\n</foxwarm-message>",
        });

    private static JsonObject Request(long seq, double from, double to) =>
        WithMeta(Row("model", seq, At(to), CallPart($"c{seq}", "exec")),
            new() { ["llmRequestId"] = $"r{seq}", ["llmRequestTiming"] = Timing(from, to) });

    private static JsonObject Result(long seq, long call, double from, double to) =>
        Row("tool", seq, At(to), ResponsePart($"c{call}", "exec", new() { ["output"] = "ok" },
            new() { ["executionTiming"] = Timing(from, to) }));

    private static JsonObject[] Activities(IReadOnlyList<JsonObject> history, ConversationTimingContext? timing = null) =>
        [.. Wire(history, timing: timing).Select(row => row["activity"]).OfType<JsonObject>()];

    // The ten-minute cut ends the first activity where the request that answers its last input starts.
    [Theory]
    [InlineData(new[] { 700d }, 700.05, true)]
    [InlineData(new[] { 700d, 700d }, 700.05, true)]
    // Nothing started between two separate deliveries.
    [InlineData(new[] { 690d, 700d }, 700.05, false)]
    public void An_input_answered_by_the_request_after_a_display_cut_is_processed(double[] inputs, double next, bool complete)
    {
        List<JsonObject> history =
        [
            Row("user", 1, At(0), TextPart("Go")), Request(2, 0, 100), Result(3, 2, 100, 600),
            .. inputs.Select((at, index) => Task(4 + index, at)),
            Request(8, next, 720), Result(9, 8, 720, 730),
            WithMeta(Row("model", 10, At(740), TextPart("Done")),
                new() { ["llmRequestId"] = "r10", ["llmRequestTiming"] = Timing(730, 740) }),
        ];
        var activities = Activities(history);
        Assert.Equal(2, activities.Length);
        Assert.Equal(complete, Flag(activities[0]["complete"]));
        Assert.Equal(complete, Flag(activities[0]["workedShown"]));
        Assert.Equal(600_000d, NumberValue(activities[0]["workedMs"]), 3);
        Assert.Equal((next - 600) * Second, NumberValue(activities[0]["waitedMs"]), 3);
        Assert.True(Flag(activities[1]["complete"]));
    }

    [Theory]
    [InlineData(new[] { 20d, 20d }, true)]
    [InlineData(new[] { 20d, 20.02 }, true)]
    [InlineData(new[] { 20d, 20.999 }, true)]
    [InlineData(new[] { 20d, 21d }, false)]
    // Each gap counts, not the whole run.
    [InlineData(new[] { 20d, 20.6, 21.2 }, true)]
    [InlineData(new[] { 20d, 20.6, 21.6 }, false)]
    public void Inputs_delivered_together_share_the_processing_after_them(double[] inputs, bool complete)
    {
        List<JsonObject> history =
        [
            Row("user", 1, At(0), TextPart("Go")), Request(2, 0, 5), Result(3, 2, 5, 10),
            .. inputs.Select((at, index) => Task(4 + index, at)), Request(7, 30, 40), Result(8, 7, 40, 50),
            WithMeta(Row("model", 9, At(60), TextPart("Done")),
                new() { ["llmRequestId"] = "r9", ["llmRequestTiming"] = Timing(50, 60) }),
        ];
        Assert.Equal(complete, Flag(Assert.Single(Activities(history))["complete"]));

        // Never answered: the reply ends the activity without another start.
        history.RemoveRange(history.Count - 3, 2);
        history[^1] = Row("model", 9, At(60), TextPart("Done"));
        Assert.False(Flag(Assert.Single(Activities(history))["complete"]));
    }

    [Fact]
    public void A_new_child_session_shows_the_work_on_its_first_task()
    {
        var opening = Row("user", 1, At(0), new JsonObject
        {
            ["system"] = "<foxwarm-system kind=\"session-boundary\" event=\"new-child\" parentSessionId=\"main\" currentSessionId=\"child\" seq=\"1\" />\nYou are a child session.",
        });
        var activity = Assert.Single(Activities(
        [
            opening, Task(2, 0.025), Request(3, 0.06, 10), Result(4, 3, 10, 20),
            WithMeta(Row("model", 5, At(30), TextPart("Done")),
                new() { ["llmRequestId"] = "r5", ["llmRequestTiming"] = Timing(20, 30) }),
        ]));
        Assert.True(Flag(activity["complete"]));
        Assert.True(Flag(activity["workedShown"]));
        Assert.Equal(29_940d, NumberValue(activity["workedMs"]), 3);
    }

    [Theory]
    [InlineData("requesting-model", true)]
    [InlineData("waiting", false)]
    public void The_running_activity_needs_a_start_after_inputs_delivered_together(string state, bool complete)
    {
        List<JsonObject> history =
        [
            Row("user", 1, At(0), TextPart("Go")), Request(2, 0, 5), Result(3, 2, 5, 10), Task(4, 20), Task(5, 20),
        ];
        var busy = state != "waiting";
        var activity = Assert.Single(Activities(history, new()
        {
            RuntimeState = new() { ["state"] = state, ["busy"] = busy, ["queueLength"] = 0, ["since"] = At(20.05) },
            BusyStartedAt = busy ? At(20.05) : null,
            Now = At(30),
        }));
        Assert.True(Flag(activity["dynamic"]));
        Assert.Equal(complete, Flag(activity["complete"]));
        Assert.Equal(complete ? "worked" : "elapsed", TextValue(activity["runningField"]));
    }

    [Fact]
    public void Running_turn_lists_its_approval_wait_apart_from_its_work_during_and_after_the_wait()
    {
        var opening = new JsonObject[]
        {
            Row("user", 1, At(0), TextPart("Deploy it.")),
            WithMeta(
                Row("model", 11, At(10), CallPart("c1", "exec", new JsonObject { ["command"] = "deploy" })),
                new JsonObject { ["llmRequestId"] = "r1", ["llmRequestTiming"] = Timing(0, 10) }
            ),
        };

        var pending = SingleActivity(Wire(opening, timing: Context(Held(At(10)), 250)));
        Assert.Equal(10000d, NumberValue(pending["workedMs"]));
        Assert.Equal(240000d, NumberValue(pending["waitedMs"]));
        Assert.Equal(250000d, NumberValue(pending["elapsedMs"]));
        Assert.True(Flag(pending["complete"]));
        Assert.True(Flag(pending["dynamic"]));
        Assert.Equal("waited", TextValue(pending["runningField"]));
        Assert.True(Flag(pending["workedShown"]));

        // Decided: the call runs, then the next request. The wait stays a wait.
        var calls = Running(At(250));
        calls["approvalWaits"] = new JsonArray(new JsonObject { ["start"] = At(10), ["end"] = At(250) });
        var decided = SingleActivity(Wire(opening, timing: Context(calls, 280)));
        Assert.Equal(40000d, NumberValue(decided["workedMs"]));
        Assert.Equal(240000d, NumberValue(decided["waitedMs"]));
        Assert.Equal(280000d, NumberValue(decided["elapsedMs"]));
        Assert.True(Flag(decided["complete"]));
        Assert.True(Flag(decided["dynamic"]));
        Assert.Equal("worked", TextValue(decided["runningField"]));
        Assert.True(Flag(decided["workedShown"]));

        var next = new JsonObject[]
        {
            opening[0],
            opening[1],
            Row(
                "tool",
                281,
                At(280),
                ResponsePart(
                    "c1",
                    "exec",
                    new JsonObject { ["output"] = "ok" },
                    new JsonObject { ["executionTiming"] = Timing(250, 280) }
                )
            ),
        };
        var requesting = new JsonObject
        {
            ["state"] = "requesting-model",
            ["busy"] = true,
            ["queueLength"] = 0,
            ["since"] = At(280),
            ["active"] = new JsonObject { ["phase"] = "normal-turn" },
            ["approvalWaits"] = new JsonArray(new JsonObject { ["start"] = At(10), ["end"] = At(250) }),
        };
        var requestingTurn = SingleActivity(Wire(next, timing: Context(requesting, 290)));
        Assert.Equal(50000d, NumberValue(requestingTurn["workedMs"]));
        Assert.Equal(240000d, NumberValue(requestingTurn["waitedMs"]));
        Assert.Equal(290000d, NumberValue(requestingTurn["elapsedMs"]));
        Assert.True(Flag(requestingTurn["complete"]));
        Assert.True(Flag(requestingTurn["dynamic"]));
        Assert.Equal("worked", TextValue(requestingTurn["runningField"]));
        Assert.True(Flag(requestingTurn["workedShown"]));
    }

    // One rule while a turn runs and once it is recorded: it works while any foreground call works,
    // and waits only while all of them wait for approvals.
    [Theory]
    // The command runs through the script's wait.
    [InlineData(41, 0, 42, 0)]
    // The command ends inside the wait; the script's earlier work ran beside it.
    [InlineData(20, 20, 22, 20)]
    // The script alone.
    [InlineData(0, 18, 20, 22)]
    public void A_scripts_approval_wait_counts_the_same_while_running_and_recorded(
        double commandEnd, double heldFrom, double worked, double waited)
    {
        // The script runs a command from 10 to 18, waits until 40 and writes until 41.
        JsonObject Step(double from, double to) =>
            new() { ["name"] = "step", ["status"] = "completed", ["startedAt"] = At(from), ["durationMs"] = (to - from) * Second };
        var parallel = commandEnd > 0;
        var script = CallPart("c1", "run_script");
        List<JsonObject> history =
        [
            Row("user", 1, At(0), TextPart("Go.")),
            WithMeta(
                parallel ? Row("model", 11, At(10), script, CallPart("c2", "exec")) : Row("model", 11, At(10), script),
                new JsonObject { ["llmRequestId"] = "r1", ["llmRequestTiming"] = Timing(0, 10) }
            ),
        ];
        var running = Running(At(10));
        if (heldFrom > 0)
            running["approvalWaits"] = new JsonArray(new JsonObject { ["start"] = At(heldFrom), ["end"] = At(40) });
        var live = SingleActivity(Wire(history, timing: Context(running, 41)));

        var receipt = ResponsePart("c1", "run_script", new JsonObject { ["output"] = "ok" }, new JsonObject
        {
            // As recorded: nine seconds of its own, up to its end.
            ["executionTiming"] = Timing(32, 41),
            ["__meta"] = new JsonObject { ["toolScriptSubCalls"] = new JsonArray(Step(10, 18), Step(40, 41)) },
        });
        history.Add(parallel
            ? Row("tool", 12, At(41), receipt, ResponsePart("c2", "exec", new JsonObject { ["output"] = "ok" }, new JsonObject { ["executionTiming"] = Timing(10, commandEnd) }))
            : Row("tool", 12, At(41), receipt));
        history.Add(WithMeta(
            Row("model", 13, At(42), TextPart("Done.")),
            new JsonObject { ["llmRequestId"] = "r2", ["llmRequestTiming"] = Timing(41, 42) }
        ));
        var ended = SingleActivity(Wire(history, timing: Context(Idle(), 60)));

        Assert.Equal(worked * Second, NumberValue(ended["workedMs"]));
        Assert.Equal(waited * Second, NumberValue(ended["waitedMs"]));
        // The last request took one more second.
        Assert.Equal(NumberValue(ended["workedMs"]) - Second, NumberValue(live["workedMs"]));
        Assert.Equal(NumberValue(ended["waitedMs"]), NumberValue(live["waitedMs"]));
        Assert.Equal("worked", TextValue(live["runningField"]));
    }

    [Fact]
    public void A_call_turned_down_or_timed_out_lists_its_approval_wait_too()
    {
        foreach (var status in new[] { "rejected", "expired" })
        {
            var approval = new JsonObject
            {
                ["id"] = "a-1",
                ["status"] = status,
                ["requestedAt"] = At(10),
                ["decidedAt"] = At(250),
            };
            var ended = new JsonObject[]
            {
                Row("user", 1, At(0), TextPart("Deploy it.")),
                WithMeta(
                    Row("model", 11, At(10), CallPart("c1", "exec", new JsonObject { ["command"] = "deploy" })),
                    new JsonObject { ["llmRequestId"] = "r1", ["llmRequestTiming"] = Timing(0, 10) }
                ),
                Row(
                    "tool",
                    251,
                    At(250),
                    ResponsePart(
                        "c1",
                        "exec",
                        new JsonObject { ["error"] = status },
                        new JsonObject { ["__meta"] = new JsonObject { ["approval"] = approval } }
                    )
                ),
                WithMeta(
                    Row("model", 261, At(260), TextPart("Not deployed.")),
                    new JsonObject { ["llmRequestId"] = "r2", ["llmRequestTiming"] = Timing(250, 260) }
                ),
            };
            var activity = SingleActivity(Wire(ended, timing: Context(Idle(), 300)));
            Assert.Equal(20000d, NumberValue(activity["workedMs"]));
            Assert.Equal(240000d, NumberValue(activity["waitedMs"]));
            Assert.Equal(260000d, NumberValue(activity["elapsedMs"]));
            Assert.True(Flag(activity["complete"]));
            Assert.False(Flag(activity["dynamic"]));
            Assert.True(Flag(activity["workedShown"]));
            Assert.Null(activity["runningField"]);
        }
    }

    [Fact]
    public void Timer_started_activity_carries_the_timer_message_and_a_later_timer_does_not()
    {
        var seq = 0;
        JsonObject Message(string role, params JsonObject[] parts)
        {
            seq++;
            return Row(role, seq, At(seq), parts);
        }
        JsonObject Timer(string text)
        {
            seq++;
            return Row(
                "user",
                seq,
                At(seq),
                new JsonObject
                {
                    ["system"] =
                        "<foxwarm-message type=\"timer\" timerId=\"t1\" mode=\"once\" firedAt=\"2026-12-21T03:00:00.000Z\" time=\"2026-12-21 11:00:00 +0800\" hint=\"Timer fired\">\n"
                        + text
                        + "\n</foxwarm-message>",
                }
            );
        }

        var started = Wire(new JsonObject[]
        {
            Message("user", TextPart("Remind me later.")),
            Message("model", TextPart("Done.")),
            Timer("Check the  nightly\nbuild"),
            Message("model", TextPart("The nightly build passed.")),
        });
        var trigger = SingleActivity(started)["trigger"]!;
        Assert.Equal("timer", TextValue(trigger["kind"]));
        Assert.Equal("t1", TextValue(trigger["id"]));
        Assert.Equal("Check the nightly build", TextValue(trigger["text"]));
        Assert.True(trigger["once"]!.GetValue<bool>());
        // The reply follows its Activity.
        Assert.Equal("text", TextValue(started[^1]["kind"]));
        Assert.Equal("The nightly build passed.", TextValue(started[^1]["message"]!["parts"]![0]!["text"]));

        var later = Wire(new JsonObject[]
        {
            Message("user", TextPart("Run it.")),
            Message("model", CallPart("c1", "exec", new JsonObject { ["command"] = "true" })),
            Timer("Unrelated reminder"),
            Message("tool", ResponsePart("c1", "exec", new JsonObject { ["output"] = "ok" })),
            Message("model", TextPart("Finished.")),
        });
        Assert.Null(SingleActivity(later)["trigger"]);

        // A webhook names its event; a script's message names the timer that ran it.
        var webhook = Wire(new JsonObject[]
        {
            Message("user", new JsonObject
            {
                ["system"] = "<foxwarm-system kind=\"external-input\" webhook=\"ci\" event=\"push\" deliveryId=\"d1\">\n{\"ref\":\"main\"}\n</foxwarm-system>",
            }),
            Message("model", TextPart("Only tests changed.")),
        });
        Assert.Equal(
            "{\"kind\":\"webhook\",\"id\":\"ci\",\"text\":\"push\"}",
            SingleActivity(webhook)["trigger"]!.ToJsonString()
        );
        var scripted = Message("user", new JsonObject
        {
            ["system"] = "<foxwarm-message type=\"toolscript\" runId=\"r1\">\nThe disk is almost full.\n</foxwarm-message>",
        });
        scripted["__meta"] = new JsonObject { ["automation"] = new JsonObject { ["kind"] = "timer", ["id"] = "disks" } };
        Assert.Equal(
            "{\"kind\":\"timer\",\"id\":\"disks\",\"text\":\"The disk is almost full.\"}",
            SingleActivity(Wire(new JsonObject[] { scripted, Message("model", TextPart("Clean it.")) }))["trigger"]!.ToJsonString()
        );
        // As a Session's first input it follows the Session's own framing; a one-time timer says so.
        scripted["parts"]!.AsArray().Insert(0, new JsonObject { ["system"] = "<foxwarm-system kind=\"session\" currentSessionId=\"ops\" />" });
        scripted["__meta"]!["automation"]!["once"] = true;
        Assert.Equal(
            "{\"kind\":\"timer\",\"id\":\"disks\",\"text\":\"The disk is almost full.\",\"once\":true}",
            SingleActivity(Wire(new JsonObject[] { scripted, Message("model", TextPart("Clean it.")) }))["trigger"]!.ToJsonString()
        );

        // The turn ended in `wait`; the timer started the next one, which replies directly.
        var waited = Wire(new JsonObject[]
        {
            Message("user", TextPart("Check the report in a moment.")),
            Message("model", CallPart("t1", "create_timer", new JsonObject { ["message"] = "Check report" })),
            Message("tool", ResponsePart("t1", "create_timer", new JsonObject { ["output"] = "ok" })),
            Message("model", CallPart("w1", "wait", new JsonObject { ["waitForInput"] = true })),
            Message("tool", ResponsePart("w1", "wait", new JsonObject { ["output"] = "waiting" })),
            Timer("Check report"),
            Message("model", TextPart("The report is ready.")),
        });
        var waitedActivity = Assert.Single(waited, row => row["activity"] is not null);
        Assert.Equal("Check report", TextValue(waitedActivity["activity"]!["trigger"]!["text"]));

        // A later wake by something else started the replying turn: no timer line.
        var woken = Wire(new JsonObject[]
        {
            Message("user", TextPart("Go.")),
            Message("model", CallPart("w2", "wait", new JsonObject { ["waitExecIds"] = new JsonArray("e1") })),
            Message("tool", ResponsePart("w2", "wait", new JsonObject { ["output"] = "waiting" })),
            Timer("First reminder"),
            Message(
                "model",
                CallPart(
                    "s1",
                    "send_to_session",
                    new JsonObject { ["sessionId"] = "x", ["message"] = "hi", ["currentSessionTurnAction"] = "end_turn" }
                )
            ),
            Message("tool", ResponsePart("s1", "send_to_session", new JsonObject { ["output"] = "sent" })),
            Message(
                "user",
                new JsonObject
                {
                    ["system"] =
                        "<foxwarm-system kind=\"event\" type=\"background-process-finished\">\n[e1] Finished: exit code 0\n</foxwarm-system>",
                }
            ),
            Message("model", TextPart("The command finished.")),
        });
        var activities = woken.Where(row => row["activity"] is not null).ToArray();
        Assert.NotEmpty(activities);
        Assert.Null(activities[^1]["activity"]!["trigger"]);
    }

    [Fact]
    public void An_activity_summarizes_how_its_approvals_were_decided()
    {
        JsonObject Approval(string id, string status) =>
            new()
            {
                ["__meta"] = new JsonObject
                {
                    ["approval"] = new JsonObject { ["id"] = id, ["status"] = status },
                },
            };
        var rows = Wire(new JsonObject[]
        {
            Row("user", 1, At(0), TextPart("Run both.")),
            Row(
                "model",
                2,
                At(1),
                CallPart("c1", "exec", new JsonObject { ["command"] = "echo one" }),
                CallPart("c2", "exec", new JsonObject { ["command"] = "echo two" })
            ),
            Row(
                "tool",
                3,
                At(2),
                ResponsePart("c1", "exec", new JsonObject { ["output"] = "one" }, Approval("a-1", "approved")),
                ResponsePart("c2", "exec", new JsonObject { ["error"] = "Rejected" }, Approval("a-2", "rejected"))
            ),
            Row("model", 4, At(3), TextPart("One ran, one was rejected.")),
        });
        var approvals = SingleActivity(rows)["approvals"]!.AsObject();
        Assert.Equal(1d, NumberValue(approvals["approved"]));
        Assert.Equal(1d, NumberValue(approvals["rejected"]));

        var plain = Wire(new JsonObject[]
        {
            Row("user", 5, At(4), TextPart("Hi")),
            Row("model", 6, At(5), CallPart("c3", "read", new JsonObject { ["filePath"] = "a" })),
            Row("tool", 7, At(6), ResponsePart("c3", "read", new JsonObject { ["output"] = "a" })),
            Row("model", 8, At(7), TextPart("Read.")),
        });
        Assert.Null(SingleActivity(plain)["approvals"]);
    }

    [Fact]
    public void An_activity_reports_the_node_its_calls_moved_the_session_to()
    {
        // Main records placementBefore only on a call that moved the Session; real dispatch, including
        // repeated and failed selections and ToolScript, is covered by mainHostSecondDevice.e2e.mjs.
        JsonObject Moved(long seq, string id, string? before, string? after) =>
            Row(
                "tool",
                seq,
                At(seq),
                new JsonObject
                {
                    ["functionResponse"] = new JsonObject
                    {
                        ["tool_use_id"] = id,
                        ["name"] = "ctl",
                        ["response"] = new JsonObject(),
                        ["__meta"] = new JsonObject
                        {
                            ["placementBefore"] = before is null ? new JsonObject() : new JsonObject { ["node"] = before },
                            ["placementAfter"] = after is null ? new JsonObject() : new JsonObject { ["node"] = after },
                        },
                    },
                }
            );
        JsonObject Stayed(long seq, string id, string node) =>
            Row(
                "tool",
                seq,
                At(seq),
                new JsonObject
                {
                    ["functionResponse"] = new JsonObject
                    {
                        ["tool_use_id"] = id,
                        ["name"] = "exec",
                        ["response"] = new JsonObject(),
                        ["__meta"] = new JsonObject
                        {
                            ["target"] = new JsonObject { ["source"] = "node", ["name"] = "exec", ["node"] = "elsewhere" },
                            ["placementAfter"] = new JsonObject { ["node"] = node },
                        },
                    },
                }
            );
        JsonNode? Switched(params JsonObject[] messages) =>
            Wire(messages).Single()["activity"]!["switchedNode"];

        Assert.Equal("worker-one", TextValue(Switched(Moved(1, "a", "master", "worker-one"), Stayed(2, "b", "worker-one"))));
        Assert.Equal("master", TextValue(Switched(Moved(1, "a", "worker-one", "master"))));
        Assert.Equal("two", TextValue(Switched(Moved(1, "a", "master", "one"), Moved(2, "b", "one", "two"))));
        // Moving away and back is no move; calls that didn't move the Session say nothing.
        Assert.Null(Switched(Moved(1, "a", "master", "one"), Moved(2, "b", "one", "master")));
        Assert.Null(Switched(Stayed(1, "a", "master")));
        // A runtime without master: a move to no Node isn't shown, a move from none is.
        Assert.Null(Switched(Moved(1, "a", "one", null)));
        Assert.Equal("one", TextValue(Switched(Moved(1, "a", null, "one"))));
    }

    [Fact]
    public void Collapsed_conversation_activity_identifies_failed_request_after_next_input_but_not_retry()
    {
        var input = Row("user", 1, 1_700_000_000_000d, TextPart("go"));
        var failure = Row("model", 2, 1_700_000_000_077d, TextPart("provider error"));
        failure["modelVisible"] = false;
        failure["__meta"]!["noticeType"] = "llm-retry";
        failure["__meta"]!["retry"] = new JsonObject { ["final"] = true };
        var next = Row("user", 3, 1_700_000_005_000d, TextPart("go"));

        var tail = Wire(new JsonObject[] { input, failure }, tailRetry: 2);
        Assert.Null(tail[^1]["activity"]);
        Assert.Equal("notice", TextValue(tail[^1]["kind"]));

        var folded = Wire(new JsonObject[] { input, failure, next });
        var foldedRow = Assert.Single(folded, row => row["activity"] is not null);
        Assert.True(Flag(foldedRow["activity"]!["requestFailed"]));
        Assert.Equal(2d, NumberValue(foldedRow["seq"]));
        Assert.Equal(1d, NumberValue(foldedRow["activity"]!["detailCount"]));

        var retry = Row("model", 2, 1_700_000_000_077d, TextPart("provider error"));
        retry["modelVisible"] = false;
        retry["__meta"]!["noticeType"] = "llm-retry";
        retry["__meta"]!["retry"] = new JsonObject { ["final"] = false };
        var retried = Wire(new JsonObject[] { input, retry, next });
        var retriedRow = Assert.Single(retried, row => row["activity"] is not null);
        Assert.False(Flag(retriedRow["activity"]!["requestFailed"]));
        Assert.Equal(2d, NumberValue(retriedRow["seq"]));
        Assert.Equal(1d, NumberValue(retriedRow["activity"]!["detailCount"]));
    }
}
