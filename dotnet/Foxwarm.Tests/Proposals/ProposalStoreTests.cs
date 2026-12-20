using System.Text.Json.Nodes;
using Foxwarm.Channels;
using Foxwarm.Proposals;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

[Trait("Backend", "neutral")]
public sealed class ProposalStoreTests
{
    private static ExternalChannelContext Source(List<string> replies) =>
        new(
            "alpha",
            "telegram",
            "commands",
            "11",
            "operator",
            text =>
            {
                replies.Add(text);
                return Task.CompletedTask;
            }
        );

    private static async Task<string> Command(ExternalChannelFixture f, string head, string args)
    {
        var replies = new List<string>();
        await f.Router.HandleExternalCommandAsync(Source(replies), head, args, f.Owner.Id);
        return string.Join("\n", replies);
    }

    private static async Task<ExternalChannelFixture> Fixture()
    {
        var f = await ExternalChannelFixture.CreateAsync(
            new JsonObject { ["alpha"] = ExternalChannelFixture.Channel() }
        );
        await f.Manager.CreateAgentAsync("shared", createMainSession: false);
        await f.Manager.CreateAgentAsync("worker", createMainSession: true, inherit: "shared");
        Directory.CreateDirectory(f.Manager.MemoryDirectory("shared"));
        await File.WriteAllTextAsync(
            Path.Combine(f.Manager.MemoryDirectory("shared"), "MEMORY.md"),
            "# Shared\n\n- Rule one.\n- Rule two.\n"
        );
        return f;
    }

    private static string MemoryPath(ExternalChannelFixture f) =>
        Path.Combine(f.Manager.MemoryDirectory("shared"), "MEMORY.md");

    private static ProposalDraft MemoryDraft(
        string current,
        string oldText,
        string newText,
        string rule = "Rule three."
    ) =>
        new(
            "memory",
            new ProposalTarget("shared", File: "MEMORY.md"),
            rule,
            "Recurred in two Sessions.",
            [new ProposalEdit(oldText, newText)],
            null,
            "high",
            ["msg#1-2"],
            ProposalText.Sha256(current)
        );

    [Fact]
    public async Task Accept_applies_exact_edits_after_rechecking_the_base_hash()
    {
        await using var f = await Fixture();
        var current = await File.ReadAllTextAsync(MemoryPath(f));
        var store = f.Manager.Proposals.Store;
        var (first, created) = store.File(
            MemoryDraft(current, "- Rule two.\n", "- Rule two.\n- Rule three.\n"),
            "review",
            "worker",
            "worker/main",
            null
        );
        Assert.True(created);
        var shown = await Command(f, "/proposals", "show " + first.Id);
        Assert.Contains("+- Rule three.", shown);
        Assert.Contains("Reaches: shared, worker", shown);

        // The file changed, but the edit still applies once: a second confirmation is needed.
        await File.WriteAllTextAsync(MemoryPath(f), current + "- Rule from elsewhere.\n");
        var reply = await Command(f, "/proposals", "accept " + first.Id);
        Assert.Contains("--rebase", reply);
        Assert.DoesNotContain("Rule three", await File.ReadAllTextAsync(MemoryPath(f)));
        Assert.Equal(ProposalStatuses.Open, store.Get(first.Id)!.Status);

        reply = await Command(f, "/proposals", "accept " + first.Id + " --rebase looks right");
        Assert.Contains("accepted", reply);
        Assert.Equal(
            "# Shared\n\n- Rule one.\n- Rule two.\n- Rule three.\n- Rule from elsewhere.\n",
            await File.ReadAllTextAsync(MemoryPath(f))
        );
        var accepted = store.Get(first.Id)!;
        Assert.Equal(ProposalStatuses.Accepted, accepted.Status);
        Assert.Equal("looks right", accepted.DecisionNote);
        Assert.Contains("❌", await Command(f, "/proposals", "accept " + first.Id));

        // An edit whose oldText is gone makes the proposal stale and leaves the file alone.
        var before = await File.ReadAllTextAsync(MemoryPath(f));
        var (gone, _) = store.File(
            MemoryDraft(before, "- Rule one.\n", "- Rule one, revised.\n", "Revise rule one."),
            "review",
            "worker",
            "worker/main",
            null
        );
        await File.WriteAllTextAsync(MemoryPath(f), before.Replace("- Rule one.\n", ""));
        reply = await Command(f, "/proposals", "accept " + gone.Id + " --rebase");
        Assert.Contains("stale", reply);
        Assert.Equal(ProposalStatuses.Stale, store.Get(gone.Id)!.Status);
        Assert.Equal(
            before.Replace("- Rule one.\n", ""),
            await File.ReadAllTextAsync(MemoryPath(f))
        );
        Assert.Contains(
            "rejected",
            await Command(f, "/proposals", "reject " + gone.Id + " obsolete")
        );
    }

    [Fact]
    public async Task Skill_proposals_create_and_edit_only_Agent_local_skill_files()
    {
        await using var f = await Fixture();
        var store = f.Manager.Proposals.Store;
        var (created, _) = store.File(
            new ProposalDraft(
                "skill",
                new ProposalTarget("shared", Skill: "building", Path: "SKILL.md"),
                "Build with the runner loader.",
                "Three Sessions hit the read-only mount.",
                [],
                "---\nname: building\ndescription: Build here.\n---\n\n# Building\n",
                null,
                ["msg#3"]
            ),
            "review",
            "worker",
            "worker/main",
            null
        );
        Assert.Contains("accepted", await Command(f, "/proposals", "accept " + created.Id));
        var path = Path.Combine(
            f.Manager.AgentDirectory("shared"),
            "skills",
            "building",
            "SKILL.md"
        );
        Assert.StartsWith("---\nname: building", await File.ReadAllTextAsync(path));
        Assert.Throws<InvalidDataException>(() =>
            f.Manager.Proposals.Targets.Resolve(
                "skill",
                new ProposalTarget("shared", Skill: "building", Path: "../escape.md")
            )
        );
        Assert.Throws<InvalidDataException>(() =>
            f.Manager.Proposals.Targets.Resolve(
                "memory",
                new ProposalTarget("shared", File: "notes/deep.md")
            )
        );
    }

    [Fact]
    public async Task Accepting_a_note_hands_it_to_a_Session_of_its_Agent_as_a_Task()
    {
        await using var f = await Fixture();
        var store = f.Manager.Proposals.Store;
        var (note, _) = store.File(
            new ProposalDraft(
                "note",
                new ProposalTarget("shared", About: "docs/code-index/units/skills.md"),
                "Document that skill load reads resources by path.",
                "Two Sessions guessed the path form.",
                [],
                null,
                "medium",
                ["msg#4-9"],
                Details: "Add one sentence to the Skill access section."
            ),
            "review",
            "worker",
            "worker/main",
            null
        );
        // The shared Agent has no main Session: the person names one.
        Assert.Contains("--session-id", await Command(f, "/proposals", "accept " + note.Id));
        Assert.Equal(ProposalStatuses.Open, store.Get(note.Id)!.Status);
        var reply = await Command(
            f,
            "/proposals",
            "accept " + note.Id + " --session-id worker/main keep it short"
        );
        Assert.Contains("Handed to worker/main", reply);
        var accepted = store.Get(note.Id)!;
        Assert.Equal(ProposalStatuses.Accepted, accepted.Status);
        var taskId = SessionWait.Text(accepted.Handoff!["taskId"])!;
        var task = (
            await f.Manager.Tasks.ExecuteForWebUiAsync(
                new JsonObject { ["action"] = "get", ["taskId"] = taskId },
                null
            )
        )["task"]!;
        Assert.Equal("worker/main", SessionWait.Text(task["ownerSessionId"]));
        var description = SessionWait.Text(task["description"])!;
        Assert.Contains("Document that skill load reads resources by path.", description);
        Assert.Contains("keep it short", description);
        Assert.Contains(note.Id, description);
        // A memory proposal cannot be redirected to a Session.
        var current = await File.ReadAllTextAsync(MemoryPath(f));
        var (memory, _) = store.File(
            MemoryDraft(current, "- Rule one.\n", "- Rule one!\n"),
            "review",
            "worker",
            null,
            null
        );
        Assert.Contains(
            "applied directly",
            await Command(f, "/proposals", "accept " + memory.Id + " --session-id worker/main")
        );
    }

    [Fact]
    public async Task Duplicates_add_evidence_to_open_proposals_and_rejected_rules_stay_rejected()
    {
        await using var f = await Fixture();
        var store = f.Manager.Proposals.Store;
        var current = await File.ReadAllTextAsync(MemoryPath(f));
        store.Ledger([
            new FactOccurrence("worker/a", "worker", 1, "aaa", "fact", "Use X.", null, "both", 1),
            new FactOccurrence("worker/b", "worker", 2, "aaa", "fact", "Use X.", null, "both", 2),
        ]);
        var draft = MemoryDraft(current, "- Rule two.\n", "- Rule two.\n- Use X.\n", "Use X.") with
        {
            Evidence = ["fact:aaa"],
        };
        var (first, created) = store.File(draft, "facts", "worker", null, null);
        Assert.True(created);
        var (again, createdAgain) = store.File(
            draft with
            {
                Rule = "use x",
            },
            "review",
            "worker",
            "worker/main",
            null
        );
        Assert.False(createdAgain);
        Assert.Equal(first.Id, again.Id);
        Assert.Single(store.Get(first.Id)!.Occurrences!);

        await f.Manager.Proposals.RejectAsync(
            first.Id,
            ProposalDecider.Administrator(f.Manager, "test"),
            "too generic"
        );
        Assert.All(
            store.FactStatesOf("aaa"),
            state => Assert.Equal(FactStates.Dropped, state.State)
        );
        var (third, createdThird) = store.File(draft, "facts", "worker", null, null);
        Assert.False(createdThird);
        Assert.Equal(ProposalStatuses.Rejected, third.Status);
        Assert.Contains("too generic", await Command(f, "/proposals", "show " + first.Id));
        Assert.Contains(
            first.Id,
            await Command(f, "/proposals", "list --agent-name shared --status rejected")
        );
        Assert.Contains(
            first.Id,
            await Command(f, "/proposals", "list --agent-name worker --status all")
        );
        Assert.Contains(
            "No open proposals",
            await Command(f, "/proposals", "list --agent-name shared")
        );
    }

    [Fact]
    public async Task Review_settings_are_per_Agent_off_by_default_and_not_inherited()
    {
        await using var f = await Fixture();
        Assert.Contains(
            "review off, fact promotion off",
            await Command(f, "/proposals", "settings --agent-name shared")
        );
        Assert.Contains(
            "needs `--review on`",
            await Command(f, "/proposals", "settings --agent-name shared --facts weekly")
        );
        Assert.Contains(
            "review on, fact promotion weekly",
            await Command(
                f,
                "/proposals",
                "settings --agent-name shared --review on --facts weekly"
            )
        );
        Assert.True(f.Manager.Proposals.Settings("shared").WeeklyFacts);
        Assert.False(f.Manager.Proposals.Settings("worker").Enabled);
        Assert.Equal(["shared", "worker"], f.Manager.Proposals.Family("worker"));
        Assert.Contains(
            "review off, fact promotion off",
            await Command(f, "/proposals", "settings --agent-name shared --review off")
        );
    }

    [Fact]
    public async Task Validator_reports_each_problem_and_keeps_valid_proposals()
    {
        await using var f = await Fixture();
        var current = await File.ReadAllTextAsync(MemoryPath(f));
        var validator = new ProposalValidator
        {
            Targets = f.Manager.Proposals.Targets,
            MaxProposals = 3,
            TargetAgents = new HashSet<string> { "shared", "worker" },
            DefaultAgent = "worker",
            CheckEvidence = locator =>
                locator.StartsWith("msg#", StringComparison.Ordinal)
                    ? null
                    : $"{locator} does not resolve.",
        };
        Assert.Equal(
            "The answer has no fenced json block.",
            Assert.Single((await validator.ValidateAsync("Nothing here.", default)).Errors)
        );
        JsonObject Memory(string oldText, string newText, string agent = "shared") =>
            new()
            {
                ["kind"] = "memory",
                ["target"] = new JsonObject { ["agent"] = agent, ["file"] = "MEMORY.md" },
                ["rule"] = "A rule.",
                ["reason"] = "Why.",
                ["edits"] = new JsonArray(
                    new JsonObject { ["oldText"] = oldText, ["newText"] = newText }
                ),
                ["evidence"] = new JsonArray("msg#1"),
            };
        string Answer(params JsonObject[] proposals) =>
            "Done.\n```json\n"
            + new JsonObject { ["proposals"] = new JsonArray(proposals) }.ToJsonString()
            + "\n```";
        var answer = await validator.ValidateAsync(
            Answer(
                Memory("- Rule two.\n", "- Rule two.\n- A rule.\n"),
                Memory("- Missing.\n", "x"),
                Memory("- Rule one.\n", "- Rule one.\n" + new string('x', 900)),
                Memory("- Rule one.\n", "y", agent: "main")
            ),
            default
        );
        Assert.Contains(
            answer.Errors,
            error => error.StartsWith("At most 3", StringComparison.Ordinal)
        );
        var missing = Assert.Single(
            answer.Errors,
            error => error.StartsWith("Proposal 2:", StringComparison.Ordinal)
        );
        Assert.Contains("does not occur", missing);
        Assert.Contains("- Rule two.", missing);
        Assert.Contains(
            answer.Errors,
            error =>
                error.StartsWith("Proposal 3:", StringComparison.Ordinal) && error.Contains("800")
        );
        Assert.Contains(
            answer.Errors,
            error =>
                error.StartsWith("Proposal 4:", StringComparison.Ordinal)
                && error.Contains("not editable")
        );
        var valid = Assert.Single(answer.Proposals);
        Assert.Equal(ProposalText.Sha256(current), valid.BaseSha256);

        var note = await validator.ValidateAsync(
            Answer(
                new JsonObject
                {
                    ["kind"] = "note",
                    ["target"] = new JsonObject
                    {
                        ["agent"] = "nobody",
                        ["about"] = "Foxwarm exec tool",
                    },
                    ["rule"] = "The exec tool loses the cwd after a timeout.",
                    ["reason"] = "Workaround seen twice.",
                    ["evidence"] = new JsonArray("B#2"),
                }
            ),
            default
        );
        Assert.Contains("B#2 does not resolve.", Assert.Single(note.Errors));
        note = await validator.ValidateAsync(
            Answer(
                new JsonObject
                {
                    ["kind"] = "note",
                    ["target"] = new JsonObject
                    {
                        ["agent"] = "nobody",
                        ["about"] = "Foxwarm exec tool",
                    },
                    ["rule"] = "The exec tool loses the cwd after a timeout.",
                    ["reason"] = "Workaround seen twice.",
                    ["evidence"] = new JsonArray("msg#2"),
                }
            ),
            default
        );
        Assert.Equal("worker", Assert.Single(note.Proposals).Target.Agent);
        var empty = await validator.ValidateAsync(
            "```json\n{\"proposals\":[],\"none\":\"Nothing lasting.\"}\n```",
            default
        );
        Assert.True(empty.Valid);
        Assert.Equal("Nothing lasting.", empty.None);
    }

    [Fact]
    public void Exact_replacements_match_once_and_do_not_overlap()
    {
        Assert.Equal("a X c", ProposalText.Apply("a b c", [new ProposalEdit("b", "X")]));
        Assert.Equal(
            "1 2",
            ProposalText.Apply("a b", [new ProposalEdit("b", "2"), new ProposalEdit("a", "1")])
        );
        Assert.Throws<InvalidDataException>(() =>
            ProposalText.Apply("a a", [new ProposalEdit("a", "b")])
        );
        Assert.Throws<InvalidDataException>(() =>
            ProposalText.Apply("abc", [new ProposalEdit("ab", "x"), new ProposalEdit("bc", "y")])
        );
        Assert.Equal("one two", ProposalText.Normalize("  One,  TWO! "));
    }
}
