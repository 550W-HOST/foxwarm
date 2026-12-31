using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class ConversationStepsTests
{
    private static JsonObject Message(string role, long seq, params JsonObject[] parts) => new()
    {
        ["role"] = role,
        ["parts"] = new JsonArray(parts.Select(part => (JsonNode)part.DeepClone()).ToArray()),
        ["__meta"] = new JsonObject { ["seq"] = seq, ["timestamp"] = seq * 1000 },
    };

    private static JsonObject Call(string id, string name, JsonObject args) => new()
    {
        ["functionCall"] = new JsonObject { ["id"] = id, ["name"] = name, ["args"] = args },
    };

    private static JsonObject Result(string id, string name, JsonObject response) => new()
    {
        ["functionResponse"] = new JsonObject
        {
            ["tool_use_id"] = id,
            ["name"] = name,
            ["response"] = response,
        },
    };

    private static JsonObject Text(string text) => new() { ["text"] = text };

    private static JsonObject Step(JsonArray steps, int index) => steps[index]!.AsObject();

    private static string State(JsonObject step) => SessionWait.Text(step["state"])!;

    private static string Phrase(JsonObject step)
    {
        var text = step["text"]!.AsObject();
        return SessionWait.Text(text["summary"]) ?? SessionWait.Text(text["key"])!;
    }

    private static string? PhraseArgument(JsonObject step, string field) =>
        SessionWait.Text(step["text"]![field]);

    [Fact]
    public void Plain_steps_project_stated_summaries_file_names_and_kinds_in_order()
    {
        var messages = new List<JsonObject>
        {
            Message("model", 1, Call("a", "exec", new JsonObject
            {
                ["summary"] = "  Check   the environment\n", ["command"] = "pwd /secret/path",
            })),
            Message("tool", 2, Result("a", "exec", new JsonObject { ["output"] = "/secret/path" })),
            Message("model", 3, Call("b", "read", new JsonObject { ["filePath"] = "docs/notes.txt", ["content"] = "hidden" })),
            Message("model", 5, Call("c", "write", new JsonObject { ["filePath"] = "site/trip.html", ["content"] = "<html>" })),
            Message("model", 7, Call("d", "apply_patch", new JsonObject
            {
                ["patch"] = "*** Begin Patch\n*** Update File: src/app.ts\n@@\n-a\n+b\n*** End Patch",
            })),
            Message("model", 9, Call("e", "exec", new JsonObject { ["command"] = "curl https://www.bing.com/search?q=x" })),
            Message("model", 11, Call("f", "ctl", new JsonObject { ["command"] = "node list", ["summary"] = "List the Nodes" })),
            Message("model", 13, Call("g", "ctl", new JsonObject { ["command"] = "skill load web-search" })),
            Message("model", 15, Call("h", "wait", new JsonObject { ["reason"] = "Waiting for the report" })),
            Message("model", 17, Call("i", "ask_user", new JsonObject { ["question"] = "Which?" })),
            Message("model", 19, Call("j", "task", new JsonObject { ["action"] = "complete", ["taskId"] = "t1", ["result"] = "x" })),
            Message("model", 21, Call("k", "task", new JsonObject { ["action"] = "update", ["taskId"] = "t1", ["note"] = "x" })),
            Message("model", 23, Call("l", "send_to_session", new JsonObject { ["sessionId"] = "main/x", ["message"] = "x" })),
            Message("model", 25, Call("m", "create_child_session", new JsonObject { ["name"] = "x" })),
            Message("model", 27, Call("n", "generate_image", new JsonObject { ["prompt"] = "x" })),
            Message("model", 29, Call("o", "mcp:github/list_issues", new JsonObject())),
        };
        var steps = ConversationSteps.Project(messages);
        Assert.Equal(15, steps.Count);
        Assert.All(steps.AsArray(), item => Assert.NotNull(item!.AsObject()["seq"]));
        Assert.Equal("Check the environment", Phrase(Step(steps, 0)));
        Assert.Equal("read", Phrase(Step(steps, 1)));
        Assert.Equal("notes.txt", PhraseArgument(Step(steps, 1), "name"));
        Assert.Equal("change", Phrase(Step(steps, 2)));
        Assert.Equal("trip.html", PhraseArgument(Step(steps, 2), "name"));
        Assert.Equal("change", Phrase(Step(steps, 3)));
        Assert.Equal("app.ts", PhraseArgument(Step(steps, 3), "name"));
        Assert.Equal("command", Phrase(Step(steps, 4)));
        Assert.Equal("List the Nodes", Phrase(Step(steps, 5)));
        Assert.Equal("other", Phrase(Step(steps, 6)));
        Assert.Equal("Waiting for the report", Phrase(Step(steps, 7)));
        Assert.Equal("question", Phrase(Step(steps, 8)));
        Assert.Equal("handBack", Phrase(Step(steps, 9)));
        Assert.Equal("progressNote", Phrase(Step(steps, 10)));
        Assert.Equal("message", Phrase(Step(steps, 11)));
        Assert.Equal("background", Phrase(Step(steps, 12)));
        Assert.Equal("image", Phrase(Step(steps, 13)));
        Assert.Equal("other", Phrase(Step(steps, 14)));
        // Only displayed facts leave the server: not raw paths, commands, outputs or tool args.
        var json = steps.ToJsonString();
        Assert.DoesNotContain("/secret/path", json);
        Assert.DoesNotContain("docs/", json);
        Assert.DoesNotContain("content", json);
        Assert.DoesNotContain("hidden", json);
        Assert.Equal(1L, Step(steps, 0)["seq"]!.GetValue<long>());
        Assert.Equal("a", Step(steps, 0)["id"]!.GetValue<string>());
        Assert.Equal("a", Step(steps, 0)["key"]!.GetValue<string>());
        Assert.Equal("o", Step(steps, 14)["key"]!.GetValue<string>());
    }

    [Fact]
    public void Plain_steps_mark_receipts_running_and_nonzero_exec_exit_codes()
    {
        var messages = new List<JsonObject>
        {
            Message("model", 1, Call("a", "exec", new JsonObject { ["summary"] = "Check the environment", ["command"] = "pwd" })),
            Message("tool", 2, Result("a", "exec", new JsonObject { ["output"] = "/work" })),
            Message("model", 3, Call("b", "exec", new JsonObject { ["summary"] = "Fetch train prices", ["command"] = "curl x" })),
            Message("tool", 4, Result("b", "exec", new JsonObject { ["error"] = "HTTPError 403" })),
            Message("model", 5, Call("c", "write", new JsonObject { ["filePath"] = "page.html", ["content"] = "x" })),
        };
        var live = ConversationSteps.Project(messages, live: true);
        Assert.Equal(["done", "failed", "running"], live.AsArray().Select(step => State(step!.AsObject())));
        var idle = ConversationSteps.Project(messages, live: false);
        Assert.Equal("unfinished", State(Step(idle, 2)));
        Assert.Equal("done", State(Step(idle, 0)));
        Assert.Equal("failed", State(Step(idle, 1)));
        var exited = ConversationSteps.Project(new List<JsonObject>
        {
            Message("model", 1, Call("d", "exec", new JsonObject { ["command"] = "false" })),
            Message("tool", 2, Result("d", "exec", new JsonObject
            {
                ["output"] = "Exit code: 0 in the text\n---\nExit code: 3\nDuration: 4ms",
            })),
        });
        Assert.Equal("failed", State(Step(exited, 0)));
        var ok = ConversationSteps.Project(new List<JsonObject>
        {
            Message("model", 1, Call("e", "exec", new JsonObject { ["command"] = "true" })),
            Message("tool", 2, Result("e", "exec", new JsonObject { ["output"] = "ok\n---\nExit code: 0" })),
        });
        Assert.Equal("done", State(Step(ok, 0)));
    }

    [Fact]
    public void Plain_steps_pair_hosted_search_results_by_id_and_keep_search_outcomes()
    {
        JsonObject Merge(JsonObject target, JsonObject added)
        {
            foreach (var pair in added) target[pair.Key] = pair.Value?.DeepClone();
            return target;
        }
        JsonObject Block(string type, JsonObject fields) => new()
        {
            ["providerMeta"] = new JsonObject
            {
                ["anthropic"] = new JsonObject
                {
                    ["contentBlocks"] = new JsonArray(Merge(new JsonObject { ["type"] = type }, fields)),
                },
            },
        };
        var use = Block("server_tool_use", new JsonObject
        {
            ["id"] = "srv1", ["name"] = "web_search", ["input"] = new JsonObject { ["query"] = "train fares" },
        });
        var failed = Block("web_search_tool_result", new JsonObject
        {
            ["tool_use_id"] = "srv1",
            ["content"] = new JsonObject { ["type"] = "web_search_tool_result_error", ["error_code"] = "too_many_requests" },
        });
        var found = Block("web_search_tool_result", new JsonObject
        {
            ["tool_use_id"] = "srv1",
            ["content"] = new JsonArray(new JsonObject { ["type"] = "web_search_result", ["url"] = "https://example.com" }),
        });
        var same = ConversationSteps.Project(new List<JsonObject>
        {
            Message("model", 1, use, failed),
        });
        Assert.Single(same.AsArray());
        Assert.Equal("failed", State(Step(same, 0)));
        Assert.Equal("search", Phrase(Step(same, 0)));
        Assert.Equal("train fares", PhraseArgument(Step(same, 0), "query"));
        var deferred = ConversationSteps.Project(new List<JsonObject>
        {
            Message("model", 1, use),
            Message("model", 2, failed),
        });
        Assert.Equal("failed", State(Step(deferred, 0)));
        var done = ConversationSteps.Project(new List<JsonObject>
        {
            Message("model", 1, use, found),
        });
        Assert.Equal("done", State(Step(done, 0)));
        JsonObject OpenAi(JsonObject item) => new()
        {
            ["providerMeta"] = new JsonObject
            {
                ["openaiResponses"] = new JsonObject { ["outputItem"] = item },
            },
        };
        var open = OpenAi(new JsonObject
        {
            ["type"] = "web_search_call",
            ["id"] = "ws1",
            ["action"] = new JsonObject { ["type"] = "open_page", ["url"] = "https://example.com:8080/page" },
        });
        var page = ConversationSteps.Project(new List<JsonObject> { Message("model", 1, open) });
        Assert.Equal("openPage", Phrase(Step(page, 0)));
        Assert.Equal("example.com:8080", PhraseArgument(Step(page, 0), "site"));
        Assert.Equal("ws1", Step(page, 0)["id"]!.GetValue<string>());
        var searched = OpenAi(new JsonObject
        {
            ["type"] = "web_search_call",
            ["id"] = "ws2",
            ["action"] = new JsonObject
            {
                ["type"] = "search",
                ["query"] = "  train fares  ",
                ["queries"] = new JsonArray("other"),
            },
        });
        var search = ConversationSteps.Project(new List<JsonObject> { Message("model", 1, searched) });
        Assert.Equal("search", Phrase(Step(search, 0)));
        Assert.Equal("train fares", PhraseArgument(Step(search, 0), "query"));
        Assert.Equal("done", State(Step(search, 0)));
        var unpairedResult = Block("web_search_tool_result", new JsonObject
        {
            ["tool_use_id"] = "other", ["content"] = new JsonArray(),
        });
        Assert.Empty(ConversationSteps.Project(new List<JsonObject> { Message("model", 1, unpairedResult) }).AsArray());
    }

    [Fact]
    public void Plain_steps_dedupe_call_ids_and_skip_uncommitted_or_queued_messages()
    {
        var duplicate = Call("same", "write", new JsonObject { ["filePath"] = "one.txt" });
        var messages = new List<JsonObject>
        {
            Message("model", 1, duplicate),
            Message("model", 2, Call("same", "write", new JsonObject { ["filePath"] = "two.txt" })),
        };
        var steps = ConversationSteps.Project(messages);
        Assert.Single(steps.AsArray());
        Assert.Equal("one.txt", PhraseArgument(Step(steps, 0), "name"));
        var skipped = Message("model", 3, Call("hidden", "write", new JsonObject { ["filePath"] = "secret.txt" }));
        skipped["__meta"]!["temporary"] = true;
        var queued = Message("model", 4, Call("queued", "write", new JsonObject { ["filePath"] = "queued.txt" }));
        queued["__meta"]!["queuedPreview"] = true;
        var optimistic = Message("model", 5, Call("optimistic", "write", new JsonObject { ["filePath"] = "optimistic.txt" }));
        optimistic["__meta"]!["optimistic"] = true;
        var visible = Message("model", 6, Call("visible", "write", new JsonObject { ["filePath"] = "visible.txt" }));
        var filtered = ConversationSteps.Project(new List<JsonObject> { skipped, queued, optimistic, visible });
        Assert.Single(filtered.AsArray());
        Assert.Equal("visible.txt", PhraseArgument(Step(filtered, 0), "name"));
        Assert.Equal(6L, Step(filtered, 0)["seq"]!.GetValue<long>());
    }

    [Fact]
    public void Plain_steps_use_a_ctl_target_summary_or_its_own_reason()
    {
        var messages = new List<JsonObject>
        {
            Message("model", 1, Call("a", "wait", new JsonObject { ["reason"] = "Waiting for the background task" })),
            Message("model", 2, Call("b", "ctl", new JsonObject
            {
                ["command"] = "tool call builtin:wait --args='{\"reason\":\"Wait for the report\"}'",
            })),
            Message("model", 3, Call("c", "call_tool", new JsonObject
            {
                ["toolId"] = "builtin:wait", ["args"] = new JsonObject { ["reason"] = "Wait for the build" },
            })),
            Message("model", 4, Call("d", "ctl", new JsonObject
            {
                ["command"] = "tool call node:master/exec --args='{\"command\":\"pwd\",\"summary\":\"Actual summary\"}'",
                ["summary"] = "Caption",
            })),
        };
        var steps = ConversationSteps.Project(messages);
        Assert.Equal("Waiting for the background task", Phrase(Step(steps, 0)));
        Assert.Equal("Wait for the report", Phrase(Step(steps, 1)));
        Assert.Equal("Wait for the build", Phrase(Step(steps, 2)));
        // Node exec states its own summary, so the ctl caption stands aside.
        Assert.Equal("Actual summary", Phrase(Step(steps, 3)));
    }
}
