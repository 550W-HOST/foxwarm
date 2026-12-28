using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Channels;
using Foxwarm.Models;
using Foxwarm.Sessions;
using ScriptFixture = Foxwarm.Tests.MainToolScriptTests.Fixture;

namespace Foxwarm.Tests;

[Trait("Backend", "neutral")]
public sealed class AskUserTests
{
    private static JsonObject Call(string id, string name, JsonObject args) =>
        new()
        {
            ["type"] = "function_call",
            ["call_id"] = id,
            ["name"] = name,
            ["arguments"] = args.ToJsonString(),
        };

    private static Task Respond(System.Net.Sockets.NetworkStream stream, JsonArray output) =>
        LoopbackResponsesServer.WriteResponseAsync(
            stream,
            200,
            "text/event-stream",
            Encoding.UTF8.GetBytes(
                "data: "
                    + new JsonObject
                    {
                        ["type"] = "response.completed",
                        ["response"] = new JsonObject { ["output"] = output },
                    }.ToJsonString()
                    + "\n\n"
            )
        );

    private const string Context = "## Plan\n\n- Keep the schema\n- Move the data in two steps";

    private static JsonObject Ask(string? afterAsk = null, bool multi = false)
    {
        var args = new JsonObject
        {
            ["context"] = "\n\n" + Context + "\n  ",
            ["questions"] = new JsonArray(
                new JsonObject
                {
                    ["question"] = "Which database should the service use?",
                    ["options"] = new JsonArray(
                        new JsonObject
                        {
                            ["label"] = "PostgreSQL",
                            ["description"] = "Shared server",
                            ["recommended"] = true,
                        },
                        new JsonObject { ["label"] = "SQLite" }
                    ),
                    ["multiSelect"] = multi,
                },
                new JsonObject { ["question"] = "Any naming preference?" }
            ),
        };
        if (afterAsk is not null)
            args["afterAsk"] = afterAsk;
        return args;
    }

    private sealed class Harness : IAsyncDisposable
    {
        internal ScriptFixture F = null!;
        internal ScriptedResponsesSequenceServer Peer = null!;
        internal readonly List<JsonObject> Requests = [];

        internal static async Task<Harness> Create(
            int requests,
            Func<Harness, int, Task<JsonArray>> reply
        )
        {
            var harness = new Harness();
            harness.Peer = new ScriptedResponsesSequenceServer(
                requests,
                async (index, stream, request) =>
                {
                    harness.Requests.Add(JsonNode.Parse(request.Body)!.AsObject());
                    await Respond(stream, await reply(harness, index));
                }
            );
            harness.F = await ScriptFixture.Create(
                suppliedOptions: new ResponsesClientOptions(
                    harness.Peer.BaseUri,
                    "wire",
                    "a",
                    "",
                    "",
                    713
                )
            );
            return harness;
        }

        internal SessionOwner Owner => F.Owner;

        internal async Task Process()
        {
            await Owner
                .Registry.Runner.ProcessQueueAsync(Owner.Id)
                .WaitAsync(TimeSpan.FromSeconds(20));
            Assert.Null(Owner.Entry.LastBackgroundProcessorFailure);
        }

        internal async Task UserText(string text)
        {
            var router = new MessageRouter(new SessionRuntime(F.Manager));
            await router.HandleMessageAsync(new(Owner.Id, "webui"), new(text, null));
        }

        internal JsonObject Meta => Owner.Entry.Snapshot().Meta;

        internal string OnlyQuestionId() =>
            SessionWait.Text(SessionQuestions.Records(Meta).Single()["id"])!;

        internal string Input(int index) => Requests[index]["input"]!.ToJsonString();

        public async ValueTask DisposeAsync()
        {
            await F.DisposeAsync();
            await Peer.DisposeAsync();
        }
    }

    // Send a positive test reply strictly after the millisecond of the ask.
    private static async Task AfterQuestionCreated(JsonObject meta)
    {
        var createdAt = Assert.Single(SessionQuestions.Records(meta))["createdAt"]!.GetValue<long>();
        while (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() <= createdAt)
            await Task.Delay(1);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Queued_message_answers_only_a_question_already_asked_when_it_arrived(
        bool alreadyAsked
    )
    {
        // Send while the model is still generating the call that declares the wait.
        var waitingRequest = alreadyAsked ? 1 : 0;
        await using var h = await Harness.Create(
            waitingRequest + 2,
            async (session, index) =>
            {
                if (index < waitingRequest)
                    return [Call("ask", "ask_user", Ask("continue"))];
                if (index == waitingRequest)
                {
                    if (alreadyAsked)
                        await AfterQuestionCreated(session.Meta);
                    await session.UserText("Use SQLite");
                    if (!alreadyAsked)
                        return [Call("ask", "ask_user", Ask())];
                }
                // On resumption, the model can wait again on a question still open.
                var wait =
                    index > waitingRequest && alreadyAsked
                        ? new JsonObject { ["waitForInput"] = true }
                        : new JsonObject
                        {
                            ["waitQuestionIds"] = new JsonArray(session.OnlyQuestionId()),
                        };
                return [Call("wait-" + index, "wait", wait)];
            }
        );
        await h.UserText("start");
        await h.Process();
        var id = h.OnlyQuestionId();
        var record = SessionQuestions.Find(h.Meta, id)!;
        Assert.Null(SessionWait.Current(h.Meta));
        Assert.Equal(alreadyAsked ? "answered" : "open", SessionQuestions.Status(record));
        Assert.Equal(
            alreadyAsked ? "Use SQLite" : null,
            SessionWait.Text(record["answer"]?["text"])
        );

        await h.Process();
        var input = h.Input(waitingRequest + 1);
        Assert.Contains("Use SQLite", input);
        Assert.Contains("queueInputHint", input);
        if (alreadyAsked)
            Assert.Contains("question-answer", input);
        else
        {
            Assert.DoesNotContain("question-answer", input);
            Assert.Equal(new[] { id }, SessionWait.Strings(h.Meta["wait"]?["waitQuestionIds"]));
        }
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Desktop_access_waits_for_an_explicit_decision_and_keeps_titles_out_of_history(bool share)
    {
        await using var f = await ExternalChannelFixture.CreateAsync(new JsonObject { ["alpha"] = ExternalChannelFixture.Channel() });
        var driver = new DesktopToolsTests.FakeDriver();
        driver.OpenWindows.Add(new(1, 2, "Editor", "Private title", false, 0, 0, 300, 200, 1));
        var tools = new DesktopControl.DesktopTools(driver);
        f.Manager.AddHostTools(tools);
        var args = new JsonObject { ["node"] = "master", ["reason"] = "Open the editor" };
        foreach (var mode in new[] { DesktopControl.DesktopMode.All, DesktopControl.DesktopMode.Off })
        {
            tools.ChangeAccess(_ => new(mode));
            var direct = await f.Manager.RequestDesktopAccessAsync(f.Owner, args, "call", 1, default);
            Assert.Null(direct.WaitQuestionId);
            Assert.Equal(tools.Access.ModeName, direct.Response["mode"]!.ToString());
        }
        tools.ChangeAccess(_ => new(DesktopControl.DesktopMode.Selected));
        var asked = await f.Manager.RequestDesktopAccessAsync(f.Owner, args, "call", 1, default);
        var id = Assert.IsType<string>(asked.WaitQuestionId);
        await f.Manager.DeclareWaitAsync(f.Owner, new JsonObject { ["waitQuestionIds"] = new JsonArray(id) });
        await AfterQuestionCreated(f.Owner.Entry.Snapshot().Meta);
        await f.Router.HandleMessageAsync(new(f.Owner.Id, "webui"), new("Hello", null));
        JsonObject Record() => SessionQuestions.Find(f.Owner.Entry.Snapshot().Meta, id)!;
        Assert.Equal("open", SessionQuestions.Status(Record()));
        Assert.Equal("master", SessionQuestions.DesktopAccess(Record())!["node"]!.ToString());
        Assert.Throws<InvalidDataException>(() => SessionQuestions.ParseAnswer(Record(), new JsonObject
        {
            ["answers"] = new JsonArray(new JsonObject { ["shared"] = true, ["title"] = "Private title" }),
        }));
        var answer = share ? new JsonObject { ["answers"] = new JsonArray(new JsonObject { ["shared"] = true }) }
            : new JsonObject { ["skip"] = true };
        await f.Manager.AnswerQuestionAsync(f.Owner, id, answer);
        Assert.Equal(share ? "answered" : "skipped", SessionQuestions.Status(Record()));
        Assert.DoesNotContain("Private title", Record().ToJsonString());
    }

    [Theory]
    [InlineData("webui")]
    [InlineData("telegram")]
    public async Task Plain_message_answers_an_already_waiting_question(string channel)
    {
        await using var f = await ExternalChannelFixture.CreateAsync(
            new JsonObject { ["alpha"] = ExternalChannelFixture.Channel() }
        );
        var asked = await f.Manager.AskUserAsync(f.Owner, Ask(), "ask");
        var id = Assert.IsType<string>(asked.WaitQuestionId);
        await f.Manager.DeclareWaitAsync(
            f.Owner,
            new JsonObject { ["waitQuestionIds"] = new JsonArray(id) }
        );
        Assert.NotNull(f.Owner.WaitSnapshot());
        await AfterQuestionCreated(f.Owner.Entry.Snapshot().Meta);

        const string reply = "Use SQLite";
        if (channel == "webui")
            await f.Router.HandleMessageAsync(new(f.Owner.Id, channel), new(reply, null));
        else
        {
            var source = new ExternalChannelContext(
                "alpha",
                channel,
                "chat",
                "11",
                "operator",
                _ => Task.CompletedTask
            );
            f.Manager.AttachChannel(source.Target, f.Owner);
            await f.Router.HandleExternalMessageAsync(
                source,
                new([new JsonObject { ["text"] = reply }])
            );
        }

        var state = f.Owner.Entry.Snapshot();
        Assert.Null(SessionWait.Current(state.Meta));
        var record = SessionQuestions.Find(state.Meta, id)!;
        Assert.Equal("answered", SessionQuestions.Status(record));
        Assert.Equal(reply, SessionWait.Text(record["answer"]?["text"]));
        var message = Assert.Single(state.Queue);
        Assert.Equal(
            new[] { id },
            SessionWait.Strings(message.OpenFields?["questionAnswer"]?["questionIds"])
        );
    }

    [Fact]
    public async Task Desktop_request_from_a_script_declares_a_question_wait()
    {
        await using var h = await Harness.Create(1, (_, _) => Task.FromResult(new JsonArray(Call("access", "run_script",
            new JsonObject
            {
                ["summary"] = "Ask about the editor",
                ["code"] = "return call_tool('builtin:desktop_request_access', {'node':'master', 'reason':'Open the editor'})",
            }))));
        h.F.Manager.AddHostTools(new DesktopControl.DesktopTools(new DesktopToolsTests.FakeDriver(), new(DesktopControl.DesktopMode.Selected)));
        await h.UserText("start");
        await h.Process();
        Assert.Equal(new[] { h.OnlyQuestionId() }, SessionWait.Strings(SessionWait.Current(h.Meta)?["waitQuestionIds"]));
    }

    [Fact]
    public async Task Open_question_and_its_wait_survive_restart()
    {
        await using var h = await Harness.Create(
            1,
            (_, _) => Task.FromResult(new JsonArray(Call("ask", "ask_user", Ask())))
        );
        await h.UserText("start");
        await h.Process();
        var id = h.OnlyQuestionId();
        var sessionId = h.Owner.Id;
        await h.F.Manager.ShutdownAsync();
        await h.F.Manager.DisposeAsync();
        var options = new ResponsesClientOptions(h.Peer.BaseUri, "wire", "a", "", "", 713);
        h.F.Manager = new SessionManager(h.F.Data, h.F.Work, options, HostModels.ForTest(options));
        await h.F.Manager.LoadMainHostAsync();
        var row = h.F.Manager.Catalog.Get(sessionId)!;
        Assert.True(SessionCatalog.Flag(row["meta"]!["questions"]!["waiting"]));
        Assert.Equal(new[] { id }, SessionWait.Strings(row["meta"]!["questions"]!["waitingQuestionIds"]));
        var owner = (await h.F.Manager.GetExistingAsync(sessionId))!;
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        var view = h.F.Manager.QuestionsView(owner);
        Assert.Equal(id, SessionWait.Text(view["questions"]![0]!["id"]));
        Assert.Equal("open", SessionWait.Text(view["questions"]![0]!["status"]));
        // The context is stored with the record, without its surrounding blank lines.
        Assert.Equal(Context, SessionWait.Text(view["questions"]![0]!["context"]));
        // The record names the history message holding the asking call, where its card is.
        var asking = owner
            .Entry.Snapshot()
            .History.Single(message =>
                message.Data.GetRawText().Contains("\"functionCall\"")
                && message.Data.GetRawText().Contains("\"id\":\"ask\"")
            );
        Assert.Equal(asking.Sequence, view["questions"]![0]!["callSeq"]!.GetValue<long>());
        Assert.Equal(new[] { id }, SessionWait.Strings(view["waitingQuestionIds"]));
        await h.F.Manager.AnswerQuestionAsync(owner, id, new JsonObject { ["skip"] = true });
        Assert.Equal(
            "skipped",
            SessionQuestions.Status(SessionQuestions.Find(owner.Entry.Snapshot().Meta, id)!)
        );
        Assert.Contains(
            "skipped question " + id,
            owner.Entry.Snapshot().Queue.Single().Parts![0]["system"]!.GetValue<string>()
        );
        Assert.Equal(
            Context,
            SessionWait.Text(SessionQuestions.Find(owner.Entry.Snapshot().Meta, id)!["context"])
        );
    }

    [Fact]
    public async Task Context_is_validated_and_belongs_to_an_ask()
    {
        await using var f = await ExternalChannelFixture.CreateAsync();
        JsonObject Asking(JsonNode? context) =>
            new()
            {
                ["questions"] = new JsonArray(new JsonObject { ["question"] = "Proceed?" }),
                ["afterAsk"] = "continue",
                ["context"] = context,
            };
        var wrongType = await Assert.ThrowsAsync<InvalidDataException>(() =>
            f.Manager.AskUserAsync(f.Owner, Asking(JsonValue.Create(3)), "call-type")
        );
        Assert.Equal("context must be a string.", wrongType.Message);
        var tooLong = await Assert.ThrowsAsync<InvalidDataException>(() =>
            f.Manager.AskUserAsync(
                f.Owner,
                Asking(new string('x', SessionQuestions.MaxContextLength + 1)),
                "call-long"
            )
        );
        Assert.Equal(
            $"context is longer than {SessionQuestions.MaxContextLength} characters.",
            tooLong.Message
        );
        Assert.Empty(SessionQuestions.Records(f.Owner.Entry.Snapshot().Meta));

        // The limit is inclusive; a blank context is no context.
        var full = new string('x', SessionQuestions.MaxContextLength);
        var asked = await f.Manager.AskUserAsync(f.Owner, Asking(full), "call-full");
        var id = SessionWait.Text(asked.Response["questionId"])!;
        Assert.Equal(
            full,
            SessionWait.Text(SessionQuestions.Find(f.Owner.Entry.Snapshot().Meta, id)!["context"])
        );
        var blank = await f.Manager.AskUserAsync(f.Owner, Asking(" \n\n "), "call-blank");
        Assert.False(
            SessionQuestions
                .Find(
                    f.Owner.Entry.Snapshot().Meta,
                    SessionWait.Text(blank.Response["questionId"])!
                )!
                .ContainsKey("context")
        );

        var closing = await Assert.ThrowsAsync<InvalidDataException>(() =>
            f.Manager.AskUserAsync(
                f.Owner,
                new JsonObject { ["close"] = id, ["context"] = "Answered in chat." },
                "call-close"
            )
        );
        Assert.Equal("context applies only when asking questions.", closing.Message);
        Assert.Equal(
            "open",
            SessionQuestions.Status(SessionQuestions.Find(f.Owner.Entry.Snapshot().Meta, id)!)
        );
    }

    // The same cases as the WebUI's normalizeQuestionContext (sessionQuestions.test.mjs), which
    // a card uses for its call's argument once the record is evicted: the first line's
    // indentation is Markdown (an indented code block) and is kept.
    [Theory]
    [InlineData("\n \t\n    *literal*\n\nnext  \n\n ", "    *literal*\n\nnext")]
    [InlineData("\r\n  - item\r\n", "  - item")]
    [InlineData("**Plan:** move", "**Plan:** move")]
    [InlineData(" \n\t \n", null)]
    [InlineData("", null)]
    public void Context_keeps_its_first_line_indentation(string value, string? stored) =>
        Assert.Equal(stored, SessionQuestions.ParseContext(JsonValue.Create(value)));

    [Fact]
    public void Persisted_context_must_be_a_string_and_may_be_absent()
    {
        JsonObject Meta(JsonNode? context)
        {
            var record = new JsonObject
            {
                ["id"] = "q-0123456789",
                ["status"] = "open",
                ["questions"] = new JsonArray(new JsonObject { ["question"] = "Proceed?" }),
            };
            if (context is not null)
                record["context"] = context;
            return new JsonObject
            {
                ["questions"] = new JsonObject { ["items"] = new JsonArray(record) },
            };
        }
        SessionQuestions.Validate(Meta(null));
        SessionQuestions.Validate(Meta(JsonValue.Create("Plan")));
        Assert.ThrowsAny<Exception>(() => SessionQuestions.Validate(Meta(new JsonObject())));
    }

    // The projection names the questions the current wait lists, as the questions view does, so
    // a wait declared or cancelled while the Session is busy changes the Session state; the
    // catalog's bounded copy keeps them.
    [Fact]
    public void The_projection_names_the_waited_questions()
    {
        var meta = new JsonObject
        {
            ["questions"] = new JsonObject
            {
                ["items"] = new JsonArray(
                    new JsonObject
                    {
                        ["id"] = "q-0123456789",
                        ["status"] = "open",
                        ["questions"] = new JsonArray(new JsonObject { ["question"] = "Proceed?" }),
                    }
                ),
            },
        };
        Assert.False(SessionQuestions.Projection(meta)!.ContainsKey("waitingQuestionIds"));
        meta["wait"] = new JsonObject
        {
            ["id"] = "w-1",
            ["waitQuestionIds"] = new JsonArray("q-0123456789"),
        };
        var projection = SessionQuestions.Projection(meta)!;
        Assert.Equal("[\"q-0123456789\"]", projection["waitingQuestionIds"]!.ToJsonString());
        Assert.True(projection["waiting"]!.GetValue<bool>());
        Assert.Equal(
            "[\"q-0123456789\"]",
            SessionCatalog.QuestionProjection(projection)!["waitingQuestionIds"]!.ToJsonString()
        );
    }
}
