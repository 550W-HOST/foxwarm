using System.Text.Json.Nodes;
using Foxwarm.Proposals;
using Foxwarm.Sessions;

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
            Root = "/srv/site",
            Node = "build",
            Session = new(
                owner.Archive,
                owner.Entry.Snapshot().History.Select(message => message.ToJson()),
                new ReviewRange(1, 9, null)
            ),
            Read = (path, _) =>
                Task.FromResult<JsonNode?>(
                    path.EndsWith("gone.md", StringComparison.Ordinal)
                        ? ToolFailure.Result("Regular file or directory not found.")
                    : path.EndsWith("offline.md", StringComparison.Ordinal)
                        ? ToolFailure.Result("Node `build` is offline.")
                    : new JsonObject { ["output"] = "# Start" }
                ),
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
