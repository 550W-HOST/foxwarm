using System.Text.Json.Nodes;
using Foxwarm.Channels;
using Foxwarm.Proposals;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

// What a manual review's proposal must show before it is filed: a basis its Session supports, a
// file that exists, and for a note a project file that this work isn't changing.
[Trait("Backend", "neutral")]
public sealed class ReviewBasisTests : IAsyncLifetime
{
    private const string Index =
        "# Index\n\n- `projects/<name>.md`: one file per project.\n- The preview listens on port 8000.\n";
    private ExternalChannelFixture f = null!;
    private ProposalValidator validator = null!;
    private SessionOwner owner = null!;

    private static JsonObject User(string text) =>
        new()
        {
            ["role"] = "user",
            ["parts"] = new JsonArray(
                SessionBoundary
                    .ChannelInput([new JsonObject { ["text"] = text }], "webui", TimeZoneInfo.Utc)
                    .ToArray<JsonNode?>()
            ),
        };

    private static JsonObject Model(string text) =>
        new() { ["role"] = "model", ["parts"] = new JsonArray(new JsonObject { ["text"] = text }) };

    private static JsonObject Call(string id, string name, JsonObject args) =>
        new()
        {
            ["role"] = "model",
            ["parts"] = new JsonArray(
                new JsonObject
                {
                    ["functionCall"] = new JsonObject
                    {
                        ["id"] = id,
                        ["name"] = name,
                        ["args"] = args,
                    },
                }
            ),
        };

    private static JsonObject Result(string id, string name) =>
        new()
        {
            ["role"] = "tool",
            ["parts"] = new JsonArray(
                new JsonObject
                {
                    ["functionResponse"] = new JsonObject
                    {
                        ["tool_use_id"] = id,
                        ["name"] = name,
                        ["response"] = new JsonObject { ["output"] = "ok" },
                    },
                }
            ),
        };

    public async Task InitializeAsync()
    {
        f = await ExternalChannelFixture.CreateAsync(
            new JsonObject { ["alpha"] = ExternalChannelFixture.Channel() }
        );
        var memory = f.Manager.MemoryDirectory("main");
        Directory.CreateDirectory(Path.Combine(memory, "projects"));
        Directory.CreateDirectory(Path.Combine(memory, "attic"));
        await File.WriteAllTextAsync(Path.Combine(memory, "MEMORY.md"), Index);
        await File.WriteAllTextAsync(Path.Combine(memory, "projects", "site.md"), "# site\n");
        await File.WriteAllTextAsync(Path.Combine(memory, "attic", "old.md"), "# old\n");
        owner = await f.Manager.CreateNamedAsync("main", "work", null, null);
        JsonObject[] rows =
        [
            User("From now on, write commit messages in English -- in every project."), // 1
            Model("I will always sort the imports."), // 2
            Call("a", "exec", new() { ["command"] = "git rm -r docs/developers && ls docs/guide && cat > docs/new.md 2>/dev/null" }), // 3
            Result("a", "exec"), // 4
            Call(
                "b",
                "edit",
                new()
                {
                    ["filePath"] = "src/app.ts",
                    ["oldText"] = "a",
                    ["newText"] = "b",
                }
            ), // 5
            Result("b", "edit"), // 6
            new()
            {
                ["role"] = "user",
                ["parts"] = new JsonArray(
                    new JsonObject
                    {
                        ["system"] =
                            "<foxwarm-message type=\"inter-agent\" sourceSessionId=\"main/lead\">\nAlways run the suite twice.\n</foxwarm-message>",
                    }
                ),
            }, // 7
            Call("c", "exec", new() { ["command"] = "cat docs/guide/start.md" }), // 8
            Result("c", "exec"), // 9
        ];
        await owner.Entry.SaveLane.CommitCanonicalAppendAsync(state =>
            LocalSessionTurnHost.PrepareCanonicalAppend(
                state,
                rows,
                [],
                false,
                false,
                () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
            )
        );
        validator = new ProposalValidator
        {
            Targets = f.Manager.Proposals.Targets,
            MaxProposals = 3,
            TargetAgents = new HashSet<string> { "main" },
            DefaultAgent = "main",
            CheckEvidence = _ => null,
            Session = new(
                owner.Archive,
                owner.Entry.Snapshot().History.Select(message => message.ToJson()),
                new ReviewRange(1, 9, null),
                "build",
                "/srv/site"
            ),
            Read = (path, _) =>
                Task.FromResult<TurnToolExecution>(new(
                    path.EndsWith("gone.md", StringComparison.Ordinal)
                        ? ToolFailure.Result("Regular file or directory not found.")
                    // As a Node reports it when the directory is gone too.
                    : path.EndsWith("lost.md", StringComparison.Ordinal)
                        ? ToolFailure.Result(
                            "Node tool failed: ENOENT: Could not find a part of the path '/srv/site/old/lost.md'."
                        )
                    : path.EndsWith("images", StringComparison.Ordinal)
                        ? new JsonObject
                        {
                            ["output"] =
                                "Directory listing for `docs/images`\n\n1. `a.png` (file, 3 B) - 2026-01-01T00:00:00.000Z",
                        }
                    : path.EndsWith("offline.md", StringComparison.Ordinal)
                        ? ToolFailure.Result("Node `build` is offline.")
                    : new JsonObject { ["output"] = "# Start" }
                )),
        };
    }

    public async Task DisposeAsync() => await f.DisposeAsync();

    private async Task<ProposalAnswer> Validate(JsonObject proposal)
    {
        proposal["rule"] ??= "A rule.";
        proposal["reason"] ??= "Why.";
        return await validator.ValidateAsync(
            "```json\n"
                + new JsonObject { ["proposals"] = new JsonArray(proposal) }.ToJsonString()
                + "\n```",
            default
        );
    }

    private static JsonObject Memory(string? basis, string? quote, params string[] evidence) =>
        new()
        {
            ["kind"] = "memory",
            ["target"] = new JsonObject { ["agent"] = "main", ["file"] = "MEMORY.md" },
            ["basis"] = basis,
            ["quote"] = quote,
            ["lasting"] = "in every project",
            ["edits"] = new JsonArray(
                new JsonObject
                {
                    ["oldText"] = "- The preview listens on port 8000.\n",
                    ["newText"] = "- The preview listens on port 8080.\n",
                }
            ),
            ["evidence"] = new JsonArray(evidence.Select(item => (JsonNode?)item).ToArray()),
        };

    [Theory]
    // Case, punctuation and line breaks may differ from what the user typed.
    [InlineData("stated", "write commit messages in English - in every project", "msg#1", null)]
    [InlineData("stated", null, "msg#1", "exact words")]
    [InlineData("stated", "write every message in English", "msg#1", "not in a user message")]
    // The user's words, but none of them says that they last.
    [InlineData("stated", "write commit messages in English", "msg#1", "lasting must be")]
    // The words must be in a message that is cited, and the user's own.
    [InlineData("stated", "write commit messages in English", "msg#2", "not in a user message")]
    [InlineData("stated", "always sort the imports", "msg#1-2", "not in a user message")]
    [InlineData("stated", "Always run the suite twice.", "msg#7", "not in a user message")]
    [InlineData("repeated", null, "msg#3,msg#8", null)]
    [InlineData("repeated", null, "msg#3", "two separate places")]
    [InlineData("repeated", null, "msg#3-6,msg#5-8", "two separate places")]
    [InlineData("wrong", "The preview listens on port 8000.", "msg#3", null)]
    [InlineData("wrong", "The preview listens on port 9.", "msg#3", "exactly as the target file")]
    [InlineData("wrong", "one file per project", "msg#3", "in place")]
    [InlineData(null, null, "msg#3", "basis must be")]
    public async Task A_basis_must_be_supported_by_the_Session(
        string? basis,
        string? quote,
        string evidence,
        string? problem
    )
    {
        var answer = await Validate(Memory(basis, quote, evidence.Split(',')));
        if (problem is not null)
        {
            Assert.Contains(problem, Assert.Single(answer.Errors));
            return;
        }
        var draft = Assert.Single(answer.Proposals);
        Assert.Equal((basis, quote), (draft.Basis, draft.Quote));
        var stored = f.Manager.Proposals.Store.File(draft, "review", "main", owner.Id, null);
        var read = f.Manager.Proposals.Store.Get(stored.Proposal.Id)!.Draft;
        Assert.Equal((basis, quote), (read.Basis, read.Quote));
    }

    [Fact]
    public async Task Words_that_are_not_the_users_are_dropped_from_a_repeated_lesson()
    {
        var answer = await Validate(Memory("repeated", "I will always sort", "msg#2", "msg#8"));
        Assert.Null(Assert.Single(answer.Proposals).Quote);
    }

    [Theory]
    [InlineData("docs/guide/start.md", null)]
    [InlineData("docs/guide/offline.md", null)]
    [InlineData("docs/guide/gone.md", "was not found")]
    [InlineData("old/lost.md", "was not found")]
    [InlineData("docs/images", "is a directory")]
    // Inside a directory the range deletes, and a file it edits, relative or absolute.
    [InlineData("docs/developers/building.md", "in the reviewed range")]
    [InlineData("/srv/site/docs/developers/building.md", "in the reviewed range")]
    [InlineData("./src/app.ts", "in the reviewed range")]
    [InlineData("docs/new.md", "in the reviewed range")]
    // The word git of a command is no path.
    [InlineData("/home/user/git/site/README.md", null)]
    public async Task A_note_names_a_project_file_that_exists_and_is_not_being_changed(
        string path,
        string? problem
    )
    {
        var answer = await Validate(
            new()
            {
                ["kind"] = "note",
                ["target"] = new JsonObject { ["agent"] = "main", ["file"] = path },
                ["basis"] = "repeated",
                ["evidence"] = new JsonArray("msg#3", "msg#8"),
                ["details"] = "Say it.",
            }
        );
        if (problem is not null)
        {
            Assert.Contains(problem, Assert.Single(answer.Errors));
            return;
        }
        var draft = Assert.Single(answer.Proposals);
        var root = path.StartsWith('/') ? null : "/srv/site";
        Assert.Equal((path, root), (draft.Target.File, draft.Target.Root));
        var (proposal, _) = f.Manager.Proposals.Store.File(draft, "review", "main", owner.Id, null);
        Assert.Contains(
            $"Project file: {path}{(root is null ? "" : $" (relative to {root})")} on Node build",
            ProposalService.HandoffDescription(f.Manager.Proposals.Store.Get(proposal.Id)!, null)
        );
    }

    [Theory]
    [InlineData("file", "docs/guide/start.md")]
    [InlineData("component", "exec")]
    public async Task A_note_cannot_claim_that_existing_text_is_wrong(string field, string value)
    {
        var answer = await Validate(
            new()
            {
                ["kind"] = "note",
                ["target"] = new JsonObject { ["agent"] = "main", [field] = value },
                ["basis"] = "wrong",
                ["quote"] = "This sentence doesn't exist.",
                ["evidence"] = new JsonArray("msg#8"),
            }
        );
        Assert.Contains("repeated or stated", Assert.Single(answer.Errors));
    }

    [Fact]
    public async Task A_failed_edit_of_a_nested_memory_file_does_not_show_its_text()
    {
        var proposal = Memory("repeated", null, "msg#3", "msg#8");
        proposal["edits"]![0]!["oldText"] = "no such line";
        Assert.Contains("listens on port 8000", Assert.Single((await Validate(proposal)).Errors));
        proposal = Memory("repeated", null, "msg#3", "msg#8");
        proposal["target"]!["file"] = "projects/site.md";
        proposal["edits"]![0]!["oldText"] = "no such line";
        var error = Assert.Single((await Validate(proposal)).Errors);
        Assert.Contains("again with memory read", error);
        Assert.DoesNotContain("# site", error);
    }

    [Fact]
    public async Task Fact_promotion_files_no_note_about_a_project_file()
    {
        var facts = new ProposalValidator
        {
            Targets = validator.Targets,
            MaxProposals = 3,
            TargetAgents = validator.TargetAgents,
            DefaultAgent = "main",
            CheckEvidence = _ => null,
            Facts = new Dictionary<string, IReadOnlyList<FactOccurrence>>(),
        };
        validator = facts;
        async Task<string> Errors(string field) =>
            string.Join(
                '\n',
                (
                    await Validate(
                        new()
                        {
                            ["kind"] = "note",
                            ["target"] = new JsonObject { ["agent"] = "main", [field] = "docs/a.md" },
                            ["evidence"] = new JsonArray("fact:1"),
                        }
                    )
                ).Errors
            );
        Assert.Contains("can't check a project file", await Errors("file"));
        Assert.DoesNotContain("project file", await Errors("component"));
        var prompt = ReviewPrompts.Facts("main", ["main"], "", "", "", "", "", "", 7, 3);
        Assert.DoesNotContain("<path of the project file>", prompt);
        Assert.DoesNotContain("can be a note about that project", prompt);
    }

    private ReviewEvidence Evidence(params JsonObject[] messages)
    {
        for (var index = 0; index < messages.Length; index++)
        {
            messages[index]["__meta"] ??= new JsonObject();
            messages[index]["__meta"]!["seq"] = 1001 + index;
        }
        return new(owner.Archive, messages, new ReviewRange(1001, 1000 + messages.Length, null));
    }

    [Fact]
    public void Only_what_the_person_wrote_counts_as_their_words()
    {
        const string rule = "From now on, write in English.";
        bool Wrote(JsonObject message, string words) =>
            Evidence(message).UserWrote(["msg#1001"], words);
        // Quoted to deny it, and quoted without a comment.
        var denied = User($"<quote msg=\"7\">{rule}</quote>\nI never said that.");
        Assert.False(Wrote(denied, rule));
        Assert.True(Wrote(denied, "I never said that."));
        Assert.False(Wrote(User($"<quote msg=\"7\">{rule}</quote>"), rule));
        // Text around a quote is not one passage.
        var split = User("From now on, <quote msg=\"7\">x</quote> write in English.");
        Assert.False(Wrote(split, rule));
        Assert.True(Wrote(split, "write in English"));
        // The framing of a channel message.
        Assert.False(Wrote(User("Hello."), "direct user message via channel"));

        var answered = User($"Answer to question q-1:\n\nQ: {rule} Agreed?\nA: No; only this file");
        answered["__meta"] = new JsonObject
        {
            ["questionAnswer"] = new JsonObject
            {
                ["questionId"] = "q-1",
                ["status"] = "answered",
                ["answers"] = new JsonArray(
                    new JsonObject
                    {
                        ["selected"] = new JsonArray("No, in every project"),
                        ["text"] = $"<quote msg=\"7\">{rule}</quote> only this file",
                    }
                ),
                ["note"] = "Ask me again next year.",
            },
        };
        Assert.False(Wrote(answered, rule));
        Assert.True(Wrote(answered, "No, in every project"));
        Assert.True(Wrote(answered, "only this file"));
        Assert.True(Wrote(answered, "Ask me again next year."));
        // A chat reply that answers a question is the person's own message.
        var replied = User(rule);
        replied["__meta"] = new JsonObject
        {
            ["questionAnswer"] = new JsonObject { ["status"] = "answered", ["viaMessage"] = true },
        };
        Assert.True(Wrote(replied, rule));
    }

    // Appends the rows to the Session as a turn does, so the evidence is read from the Archive.
    private async Task<Func<string, bool>> Recorded(JsonObject message)
    {
        await owner.Entry.SaveLane.CommitCanonicalAppendAsync(state =>
            LocalSessionTurnHost.PrepareCanonicalAppend(
                state,
                [message],
                [],
                false,
                false,
                () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
            )
        );
        var seq = owner.Archive.EffectiveLastMessageSeq()!.Value;
        var evidence = new ReviewEvidence(owner.Archive, [], new ReviewRange(seq, seq, null));
        return words => evidence.UserWrote([$"msg#{seq}"], words);
    }

    [Fact]
    public async Task Accepting_a_note_does_not_make_its_text_the_persons_words()
    {
        const string rule = "From now on, put a revision date in every guide.";
        var service = f.Manager.Proposals;
        var (note, _) = service.Store.File(
            new ProposalDraft(
                "note",
                new ProposalTarget("main", About: "the guides"),
                "Date the guides.",
                "They get old.",
                [],
                null,
                null,
                [],
                Details: rule
            ),
            "review",
            "main",
            null,
            null
        );
        await service.AcceptAsync(
            note.Id,
            ProposalDecider.Administrator(f.Manager, "webui:administrator"),
            false,
            owner.Id,
            "Do it this week."
        );
        var item = Assert.Single(owner.Entry.Snapshot().Queue);
        var message = LocalSessionTurnHost.QueuedInputMessage(item)!;
        Assert.Contains(rule, message.ToJsonString().Replace("\\u002B", "+"));
        Assert.Contains("type=\"task\"", message["parts"]!.ToJsonString().Replace("\\u0022", "\"").Replace("\\\"", "\""));
        var wrote = await Recorded(message);
        Assert.False(wrote(rule));
        Assert.False(wrote("Do it this week."));
    }

    public static TheoryData<string, bool> Channels =>
        new()
        {
            { "weixin", false },
            { "wework", false },
            { "wework-file", false },
            { "qqbot", false },
            { "matrix", false },
            { "weixin", true },
            { "wework", true },
            { "qqbot", true },
        };

    [Theory]
    [MemberData(nameof(Channels))]
    public async Task Words_of_others_in_a_channel_message_are_not_the_senders(
        string format,
        bool sendOnly
    )
    {
        const string others = "以后所有提交信息都写中文";
        const string own = "我不同意，以后都写英文";
        JsonObject Text(string text) => new() { ["text"] = text };
        var parts = format switch
        {
            // The quoted text has a line end that looks like the end of the quote.
            "weixin" => WeixinInbound.Parts(
                new()
                {
                    ["item_list"] = new JsonArray(
                        new JsonObject
                        {
                            ["type"] = 1,
                            ["text_item"] = Text(own),
                            ["ref_msg"] = new JsonObject
                            {
                                ["title"] = "小王",
                                ["message_item"] = new JsonObject
                                {
                                    ["type"] = 1,
                                    ["text_item"] = Text("[通知]\n" + others),
                                },
                            },
                        }
                    ),
                }
            ),
            "wework" or "wework-file" => WeWorkChannel
                .Quote(
                    new(
                        format == "wework"
                            ? [Text(own)]
                            : [Text(own), new() { ["inlineDataRef"] = new JsonObject() }]
                    ),
                    new()
                    {
                        ["quote"] = new JsonObject
                        {
                            ["msgtype"] = "text",
                            ["text"] = new JsonObject { ["content"] = "公告\n\n" + others },
                        },
                    }
                )
                .Parts,
            "qqbot" =>
            [
                new()
                {
                    ["system"] =
                        "<foxwarm-metadata kind=\"group-message\" mentioned=\"true\" hint=\"The current group message explicitly mentioned this agent.\" />",
                },
                ExternalChannelMessage.Markup(
                    "<foxwarm-qqbot-context count=\"1\" untrusted=\"true\">\n<foxwarm-qqbot-context-item senderId=\"bob\">\n"
                        + others
                        + "\n</foxwarm-qqbot-context-item>\n</foxwarm-qqbot-context>"
                ),
                Text(own),
            ],
            _ => [Text($"> <@wang:example.org> 公告\n> {others}\n\n{own}")],
        };
        var channel = format.Split('-')[0];
        var wrote = await Recorded(
            new()
            {
                ["role"] = "user",
                ["parts"] = new JsonArray(
                    SessionBoundary
                        .ExternalChannelInput(
                            parts,
                            new("c", channel, "room", "me", "me", _ => Task.CompletedTask),
                            sendOnly,
                            TimeZoneInfo.Utc
                        )
                        .Select(part => (JsonNode?)part.DeepClone())
                        .ToArray()
                ),
            }
        );
        Assert.False(wrote(others));
        Assert.True(wrote(own));
    }

    [Fact]
    public async Task Forwarded_words_and_words_beside_the_Session_opening_are_told_apart()
    {
        const string rule = "From now on, write in English.";
        var forwarded = LocalSessionTurnHost.QueuedInputMessage(
            new QueueItem(
                QueueItemType.User,
                [new JsonObject { ["text"] = rule }],
                OpenFields: new JsonObject { ["userInput"] = true, ["forwarded"] = true }
            )
        )!;
        Assert.False((await Recorded(forwarded))(rule));
        // The opening tag can share its part with the person's first message.
        var first = User(rule);
        first["parts"]![0]!["system"] =
            "<foxwarm-system kind=\"session\" time=\"now\" />\n"
            + SessionWait.Text(first["parts"]![0]!["system"]);
        Assert.True((await Recorded(first))(rule));
    }

    [Theory]
    [InlineData("rm -r docs", "docs/a.md", true)]
    [InlineData("mv /tmp/a.md .", "a.md", true)]
    [InlineData("cd docs && mv ../src/a.md .", "docs/a.md", true)]
    [InlineData("cd docs && mv ../src/a.md .", "docs/b.md", false)]
    [InlineData("git mv src/a.md docs/", "docs/a.md", true)]
    [InlineData("git mv src/a.md docs/", "docs/unrelated.md", false)]
    [InlineData("mv x.md y.md docs", "docs/y.md", true)]
    [InlineData("mv x.md y.md docs", "docs/z.md", false)]
    [InlineData("mv -t docs x.md y.md", "docs/x.md", true)]
    [InlineData("mv -t docs x.md y.md", "docs/z.md", false)]
    [InlineData("mv /tmp/a.md /srv/site", "a.md", true)]
    [InlineData("mv /tmp/a.md /srv/site", "b.md", false)]
    [InlineData("mv 'old name' new", "new/a.md", true)]
    [InlineData("mv tmp/*.md docs/", "docs/z.md", true)]
    // Another directory of the same name.
    [InlineData("rm -r /tmp/cache/docs", "docs/a.md", false)]
    [InlineData("rm -r /srv/site/docs", "docs/a.md", true)]
    [InlineData("rm -r docs/generated", "docs/a.md", false)]
    [InlineData("rm -rf docs/*", "docs/a.md", true)]
    [InlineData("rm docs/a.md.bak", "docs/a.md", false)]
    [InlineData("rg 'git rm docs/a.md' notes.txt", "docs/a.md", false)]
    [InlineData("cat docs/start.md > 'docs/new.md'", "docs/new.md", true)]
    [InlineData("cat docs/start.md > 'docs/new.md'", "docs/start.md", false)]
    [InlineData("make 2>&1 >>docs/a.md", "docs/a.md", true)]
    [InlineData("make < docs/a.md 2> build.log", "docs/a.md", false)]
    [InlineData("mv 'docs/old guide' \"docs/new guide\"", "docs/new guide/a.md", true)]
    [InlineData("mv docs/old\\ guide x", "docs/old guide/a.md", true)]
    [InlineData("mv /tmp/a.md .", "docs/a.md", false)]
    [InlineData("cd docs && rm a.md", "docs/a.md", true)]
    [InlineData("cd docs && rm a.md", "a.md", false)]
    [InlineData("(cd docs && ls); rm a.md", "a.md", true)]
    [InlineData("git -C docs rm a.md", "docs/a.md", true)]
    [InlineData("git add docs/a.md", "docs/a.md", false)]
    [InlineData("LANG=C sudo rm docs/a.md", "docs/a.md", true)]
    [InlineData("sed -n 1p docs/a.md", "docs/a.md", false)]
    [InlineData("sed -i 's/a/b/' docs/a.md", "docs/a.md", true)]
    [InlineData("cat > out.txt <<'EOF'\nrm docs/a.md\nEOF\nrm b.md", "docs/a.md", false)]
    [InlineData("cat > out.txt <<'EOF'\nrm docs/a.md\nEOF\nrm b.md", "b.md", true)]
    public void A_shell_command_changes_the_paths_it_names_from_where_it_runs(
        string command,
        string file,
        bool changed
    )
    {
        var changes = new ReviewChanges(
            [Call("a", "exec", new() { ["command"] = command })],
            "build",
            "/srv/site"
        );
        Assert.Equal(changed, changes.Contains(file, "build", "/srv/site"));
        Assert.False(changes.Contains(file, "laptop", "/srv/site"));
    }

    [Fact]
    public void A_Windows_command_names_paths_with_backslashes()
    {
        var changes = new ReviewChanges(
            [Call("a", "exec", new() { ["command"] = "Remove-Item docs\\a.md; mv C:\\site\\old b.md" })],
            "laptop",
            "C:\\site"
        );
        Assert.True(changes.Contains("docs/a.md", "laptop", "C:\\site"));
        Assert.True(changes.Contains("old\\c.md", "laptop", "C:\\site"));
        Assert.False(changes.Contains("docs/b.md", "laptop", "C:\\site"));
        foreach (
            var command in new[]
            {
                "Remove-Item 'c:\\SITE\\Docs\\a.md'",
                "remove-item .\\docs\\a.md",
                "mv C:\\site\\docs\\b.md C:\\site\\docs\\a.md",
                "MOVE-ITEM C:\\temp\\a.md -Destination C:\\Site\\docs\\",
            }
        )
        {
            changes = new(
                [Call("a", "exec", new() { ["command"] = command })],
                "laptop",
                "C:\\site"
            );
            Assert.True(changes.Contains("docs/a.md", "laptop", "C:\\site"), command);
            Assert.False(changes.Contains("docs/c.md", "laptop", "C:\\site"), command);
        }
        // Other systems tell a.md from A.md.
        changes = new([Call("a", "exec", new() { ["command"] = "rm A.md" })], "build", "/srv/site");
        Assert.False(changes.Contains("a.md", "build", "/srv/site"));
    }

    [Fact]
    public void Recorded_paths_and_places_come_before_what_a_call_says()
    {
        JsonObject Done(string id, string name, JsonObject meta, JsonNode? response = null)
        {
            var result = Result(id, name);
            var part = result["parts"]![0]!["functionResponse"]!;
            part["__meta"] = meta;
            if (response is not null)
                part["response"] = response;
            return result;
        }
        JsonArray At(string raw, string resolved) =>
            new(new JsonObject { ["raw"] = raw, ["resolved"] = resolved, ["nodeId"] = "build" });
        ReviewChanges Changes(params JsonObject[] messages) => new(messages, "build", "/srv/site");
        bool Has(ReviewChanges changes, string file) => changes.Contains(file, "build", "/srv/site");

        // A command ran in another directory than the Session is in now.
        var moved = Changes(
            Call("a", "exec", new() { ["command"] = "rm docs/a.md" }),
            Done("a", "exec", new() { ["exec"] = new JsonObject { ["cwd"] = "/srv/other", ["nodeId"] = "build" } })
        );
        Assert.False(Has(moved, "docs/a.md"));
        Assert.True(Has(moved, "/srv/other/docs/a.md"));

        // A failed edit changed nothing; a successful one has its path.
        var edits = Changes(
            Call("a", "edit", new() { ["filePath"] = "a.md" }),
            Done("a", "edit", [], ToolFailure.Result("oldText was not found.")),
            Call("b", "edit", new() { ["filePath"] = "b.md" }),
            Done("b", "edit", new() { ["resolvedPaths"] = At("b.md", "/srv/site/docs/b.md") })
        );
        Assert.False(Has(edits, "a.md"));
        Assert.False(Has(edits, "b.md"));
        Assert.True(Has(edits, "docs/b.md"));

        // A script that reads one file and writes another.
        const string code =
            "text = call_tool('read', {'filePath': 'docs/a.md'})\ncall_tool('write', {'filePath': 'out.md', 'content': text})\ncall_tool('exec', {'command': \"rm 'docs/old guide.md' && make\"})";
        JsonObject Script() => Call("a", "run_script", new() { ["code"] = code });
        JsonObject Sub(string name, string summary, JsonArray? paths = null) =>
            new()
            {
                ["name"] = name,
                ["argsSummary"] = summary,
                ["status"] = "completed",
                ["resolvedPaths"] = paths,
            };
        JsonArray Subs(string command) =>
            new(
                Sub("read", "docs/a.md", At("docs/a.md", "/srv/site/docs/a.md")),
                Sub("write", "out.md", At("out.md", "/srv/site/out.md")),
                Sub("exec", command)
            );
        foreach (var command in new[] { "rm 'docs/old guide.md' && make", "rm 'docs/old gu…" })
        {
            var recorded = Changes(
                Script(),
                Done("a", "run_script", new() { ["toolScriptSubCalls"] = Subs(command) })
            );
            Assert.False(Has(recorded, "docs/a.md"));
            Assert.True(Has(recorded, "out.md"));
            Assert.True(Has(recorded, "docs/old guide.md"));
        }
        // A shortened command counts where it ran, not where the script started.
        var pad = "echo " + new string('v', 100) + " && ";
        ReviewChanges Long(JsonObject args, string summary, string name = "exec", string node = "build") =>
            Changes(
                Call("a", "run_script", args),
                Done(
                    "a",
                    "run_script",
                    new()
                    {
                        ["toolScriptSubCalls"] = new JsonArray(
                            new JsonObject
                            {
                                ["name"] = name,
                                ["argsSummary"] = summary[..80] + "…",
                                ["status"] = "completed",
                                ["target"] = new JsonObject { ["name"] = "exec", ["node"] = node },
                                ["exec"] = new JsonObject { ["cwd"] = "/srv/alt", ["nodeId"] = node },
                            }
                        ),
                    }
                )
            );
        var command2 = pad + "echo x > docs/a.md";
        foreach (
            var args in new JsonObject[]
            {
                new() { ["code"] = $"call_tool('exec', {{'cwd': '/srv/alt', 'command': '{command2}'}})\nprint('docs/b.md')" },
                new() { ["code"] = "call_tool('exec', args)", ["args"] = new JsonObject { ["command"] = command2 } },
                new() { ["filePath"] = "x.py", ["argsJson"] = new JsonObject { ["list"] = new JsonArray(command2) }.ToJsonString() },
            }
        )
        {
            var changes = Long(args, command2);
            Assert.True(Has(changes, "/srv/alt/docs/a.md"));
            Assert.False(Has(changes, "/srv/alt/docs/b.md"));
            Assert.False(Has(changes, "docs/a.md"));
        }
        // On a Node named by the call.
        var other = Long(new() { ["code"] = $"'{command2}'" }, command2, "node:lab/other/exec", "lab/other");
        Assert.True(other.Contains("/srv/alt/docs/a.md", "lab/other", null));
        Assert.False(Has(other, "/srv/alt/docs/a.md"));
        // Put together at run time: every path the script names counts, still only there.
        var built = Long(
            new() { ["code"] = $"p = 'docs/a.md'\ncall_tool('exec', {{'command': f'{pad}rm {{p}}'.strip() + ' '}})" },
            "cd /srv/alt && " + pad
        );
        Assert.True(Has(built, "/srv/alt/docs/a.md"));
        Assert.False(Has(built, "docs/a.md"));
        // The script is in a file: anything where the command ran may be changed.
        var filed = Long(new() { ["filePath"] = "fix.py" }, command2);
        Assert.True(Has(filed, "/srv/alt/docs/z.md"));
        Assert.False(Has(filed, "docs/z.md"));

        // Without a record every path the script names may be changed.
        var unrecorded = Changes(Script());
        Assert.True(Has(unrecorded, "out.md"));
        Assert.True(Has(unrecorded, "docs/a.md"));
    }

    [Fact]
    public async Task A_note_names_either_a_file_or_a_Foxwarm_component()
    {
        JsonObject Note(JsonObject target) =>
            new()
            {
                ["kind"] = "note",
                ["target"] = target,
                ["basis"] = "repeated",
                ["evidence"] = new JsonArray("msg#3", "msg#8"),
            };
        foreach (
            var target in new JsonObject[]
            {
                new() { ["agent"] = "main", ["about"] = "the build guide" },
                new()
                {
                    ["agent"] = "main",
                    ["file"] = "a.md",
                    ["component"] = "ctl",
                },
            }
        )
            Assert.Contains(
                "needs either file",
                Assert.Single((await Validate(Note(target))).Errors)
            );
        var valid = await Validate(
            Note(new() { ["agent"] = "main", ["component"] = "ctl skill copy" })
        );
        Assert.Equal("ctl skill copy", Assert.Single(valid.Proposals).Target.Component);
    }

    [Fact]
    public async Task Only_files_an_Agent_already_keeps_in_memory_subdirectories_take_edits()
    {
        Assert.Equal(
            "- main: attic/old.md, projects/site.md",
            validator.Targets.NestedMemoryFiles(["main"])
        );
        // An Agent without subdirectories isn't told about them.
        await f.Manager.CreateAgentAsync("flat", createMainSession: false);
        Assert.Equal("", validator.Targets.NestedMemoryFiles(["flat"]));
        string Prompt(string nested) =>
            ReviewPrompts.Review("msg#1-9", ["main"], null, "", "", nested, "");
        Assert.DoesNotContain("subdirector", Prompt(""));
        Assert.Contains("- main: projects/site.md", Prompt("- main: projects/site.md"));
        JsonObject In(string file, JsonObject fields)
        {
            var proposal = Memory("repeated", null, "msg#3", "msg#8");
            proposal["target"]!["file"] = file;
            proposal.Remove("edits");
            foreach (var (key, value) in fields)
                proposal[key] = value?.DeepClone();
            return proposal;
        }
        JsonObject Edit(string text) =>
            new()
            {
                ["edits"] = new JsonArray(
                    new JsonObject { ["oldText"] = text, ["newText"] = text + "- Rule.\n" }
                ),
            };
        var create = new JsonObject { ["create"] = true, ["content"] = "# api\n\n- Rule.\n" };
        async Task Refused(string problem, JsonObject proposal) =>
            Assert.Contains(problem, Assert.Single((await Validate(proposal)).Errors));
        await Refused("only skill files can be created", In("projects/new.md", create));
        await Refused("does not exist", In("projects/new.md", Edit("# new\n")));
        await Refused("relative to the Agent's memory", In("projects/../MEMORY.md", Edit("x")));
        await Refused("relative to the Agent's memory", In("projects/site.txt", Edit("x")));
        await File.WriteAllTextAsync(Path.Combine(f.Work, "outside.md"), "# out\n");
        Directory.CreateSymbolicLink(
            Path.Combine(f.Manager.MemoryDirectory("main"), "projects", "out"),
            f.Work
        );
        await Refused("symbolic link", In("projects/out/outside.md", Edit("# out\n")));

        var draft = Assert.Single(
            (await Validate(In("projects/site.md", Edit("# site\n")))).Proposals
        );
        var filed = f.Manager.Proposals.Store.File(draft, "review", "main", owner.Id, null);
        // A Session decides it with the memory permission the change needs.
        var result = await f.Manager.Proposals.AcceptAsync(
            filed.Proposal.Id,
            ProposalTools.Decider(f.Manager, owner),
            false,
            null,
            null
        );
        Assert.Equal(AcceptOutcome.Applied, result.Outcome);
        Assert.Equal(
            "# site\n- Rule.\n",
            await File.ReadAllTextAsync(
                Path.Combine(f.Manager.MemoryDirectory("main"), "projects", "site.md")
            )
        );
    }

    [Fact]
    public async Task The_list_of_memory_files_is_bounded()
    {
        var folder = Path.Combine(f.Manager.MemoryDirectory("main"), "projects");
        for (var i = 0; i < 120; i++)
            await File.WriteAllTextAsync(Path.Combine(folder, $"p{i:000}.md"), "x");
        var list = validator.Targets.NestedMemoryFiles(["main"]);
        Assert.StartsWith("- main: attic/old.md, ", list);
        Assert.EndsWith("(+22 more)", list);
    }
}
