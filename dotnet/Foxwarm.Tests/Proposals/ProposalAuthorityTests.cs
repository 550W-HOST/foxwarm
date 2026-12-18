using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Proposals;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using ScriptFixture = Foxwarm.Tests.MainToolScriptTests.Fixture;

namespace Foxwarm.Tests;

// Model access to proposals through ctl: a Session sees its Agent family's proposals only, and
// deciding one is checked as its own write of the target file or its own Task creation.
public sealed class ProposalAuthorityTests
{
    private const string Base = "# Shared\n\n- Rule one.\n- Rule two.\n";

    private sealed class Host : IAsyncDisposable
    {
        internal ScriptFixture F = null!;
        internal SessionOwner Worker = null!;

        internal SessionManager Manager => F.Manager;
        internal ProposalStore Store => F.Manager.Proposals.Store;

        internal static async Task<Host> Create()
        {
            var host = new Host { F = await ScriptFixture.Create() };
            var manager = host.F.Manager;
            await manager.CreateAgentAsync("shared", createMainSession: false);
            await manager.CreateAgentAsync("worker", createMainSession: true, inherit: "shared");
            await manager.CreateAgentAsync("outsider", createMainSession: true);
            foreach (var agent in new[] { "shared", "outsider" })
            {
                Directory.CreateDirectory(manager.MemoryDirectory(agent));
                await System.IO.File.WriteAllTextAsync(host.MemoryPath(agent), Base);
            }
            host.Worker = await manager.CreateNamedAsync("worker", "s", null, null);
            host.Worker.Registry.TriggerOverride = _ => Task.CompletedTask;
            return host;
        }

        internal string MemoryPath(string agent) =>
            Path.Combine(F.Manager.MemoryDirectory(agent), "MEMORY.md");

        internal Proposal File(string agent, string sourceAgent, string rule = "Rule three.")
        {
            var draft = new ProposalDraft(
                "memory",
                new ProposalTarget(agent, File: "MEMORY.md"),
                rule,
                "Recurred in two Sessions.",
                [new ProposalEdit("- Rule two.\n", "- Rule two.\n- " + rule + "\n")],
                null,
                "high",
                ["msg#1-2"],
                ProposalText.Sha256(Base)
            );
            return Store.File(draft, "review", sourceAgent, sourceAgent + "/main", null).Proposal;
        }

        internal Proposal Note(string agent, string sourceAgent)
        {
            var draft = new ProposalDraft(
                "note",
                new ProposalTarget(agent, About: "the build guide"),
                "Document the runner loader.",
                "Two Sessions looked for it.",
                [],
                null,
                null,
                ["msg#3"],
                Details: "Add a section on the runner loader."
            );
            return Store.File(draft, "review", sourceAgent, sourceAgent + "/main", null).Proposal;
        }

        internal SessionToolExecutor Tools(SessionOwner owner)
        {
            var tools = new SessionToolExecutor(
                new WorkspaceTools(F.Work),
                owner,
                F.Manager,
                F.Manager.ToolRegistry
            );
            tools.BeginTurn();
            return tools;
        }

        internal static JsonObject CtlCall(string command, JsonObject? values = null) =>
            new()
            {
                ["id"] = "proposal-authority",
                ["name"] = "ctl",
                ["args"] = new JsonObject { ["command"] = command, ["values"] = values },
            };

        internal async Task<JsonObject> Ctl(SessionOwner owner, string command) =>
            (await Tools(owner).ExecuteAsync(CtlCall(command), default))!.AsObject();

        internal Task Policy(string yaml) =>
            F.Manager.Authorization.InstallAsync(
                Encoding.UTF8.GetBytes(yaml),
                CancellationToken.None
            );

        public async ValueTask DisposeAsync() => await F.DisposeAsync();
    }

    private static string Text(JsonObject result) =>
        result["error"] is JsonValue error
            ? error.GetValue<string>() + "\n" + result.ToJsonString()
            : result.ToJsonString();

    private static JsonArray TemplateRules(string template) =>
        JsonNode
            .Parse(
                System.IO.File.ReadAllText(
                    Path.Combine(
                        AppContext.BaseDirectory,
                        "skills",
                        "agent-management",
                        "references",
                        "memory-templates",
                        template + ".rules.json"
                    )
                )
            )!
            .AsArray();

    private static bool Failed(JsonObject result) => result.FailureIdentity() is not null;

    [Fact]
    public async Task Sessions_see_and_decide_only_proposals_of_their_Agent_family()
    {
        await using var h = await Host.Create();
        var family = h.File("shared", "worker");
        var outside = h.File("outsider", "outsider", "Outsider rule.");

        var listed = await h.Ctl(h.Worker, "proposals list");
        Assert.False(Failed(listed), Text(listed));
        var ids = listed["proposals"]!.AsArray().Select(row => row!["id"]!.GetValue<string>());
        Assert.Equal([family.Id], ids);
        var shared = await h.Ctl(h.Worker, "proposals list --agent-name shared");
        Assert.Contains(family.Id, Text(shared));
        Assert.DoesNotContain(outside.Id, Text(shared));

        // Another family's Agent is unavailable, and so are its proposals, whatever the action.
        var other = await h.Ctl(h.Worker, "proposals list --agent-name outsider");
        Assert.True(Failed(other));
        Assert.Contains("not available", Text(other));
        Assert.DoesNotContain(outside.Id, Text(other));
        foreach (var command in new[] { "show", "accept", "reject" })
        {
            var result = await h.Ctl(h.Worker, $"proposals {command} {outside.Id}");
            Assert.True(Failed(result));
            Assert.Contains("not found", Text(result));
        }
        Assert.Equal(Base, await File.ReadAllTextAsync(h.MemoryPath("outsider")));
        Assert.Equal(ProposalStatuses.Open, h.Store.Get(outside.Id)!.Status);

        var shown = await h.Ctl(h.Worker, $"proposals show {family.Id}");
        Assert.Contains("+- Rule three.", shown["proposal"]!["diff"]!.GetValue<string>());
        Assert.Equal(
            ["shared", "worker"],
            shown["proposal"]!["reaches"]!.AsArray().Select(item => item!.GetValue<string>())
        );
    }

    [Fact]
    public async Task Deciding_needs_the_Sessions_own_memory_write_and_records_the_Session()
    {
        await using var h = await Host.Create();
        var first = h.File("shared", "worker");
        var second = h.File("shared", "worker", "Rule four.");
        // The worker Agent may not edit memory: neither accept nor reject gets through.
        await h.Manager.SetAgentRulesAsync(
            "worker",
            JsonNode
                .Parse(
                    """[{"id":"no-memory","tool":{"source":"builtin","name":"edit_memory"},"action":"deny"}]"""
                )!
                .AsArray()
        );
        var refused = await h.Ctl(h.Worker, $"proposals accept {first.Id}");
        Assert.True(Failed(refused), Text(refused));
        Assert.Contains("edit_memory", Text(refused));
        var rejectRefused = await h.Ctl(h.Worker, $"proposals reject {second.Id} too narrow");
        Assert.True(Failed(rejectRefused), Text(rejectRefused));
        Assert.Equal(Base, await File.ReadAllTextAsync(h.MemoryPath("shared")));
        Assert.Equal(ProposalStatuses.Open, h.Store.Get(first.Id)!.Status);
        Assert.Equal(ProposalStatuses.Open, h.Store.Get(second.Id)!.Status);

        await h.Manager.SetAgentRulesAsync("worker", new JsonArray());
        var accepted = await h.Ctl(h.Worker, $"proposals accept {first.Id} looks right");
        Assert.False(Failed(accepted), Text(accepted));
        Assert.Equal("applied", accepted["outcome"]!.GetValue<string>());
        Assert.Contains("- Rule three.", await File.ReadAllTextAsync(h.MemoryPath("shared")));
        var stored = h.Store.Get(first.Id)!;
        Assert.Equal(ProposalStatuses.Accepted, stored.Status);
        Assert.Equal("session:worker/s", stored.DecidedBy);
        Assert.Equal("looks right", stored.DecisionNote);
        Assert.False(stored.Edited);

        // The second edit's base changed: the Session must confirm the rebase.
        var rebase = await h.Ctl(h.Worker, $"proposals accept {second.Id}");
        Assert.Equal("needs-rebase", rebase["outcome"]!.GetValue<string>());
        var rejected = await h.Ctl(h.Worker, $"proposals reject {second.Id} too narrow");
        Assert.False(Failed(rejected), Text(rejected));
        Assert.Equal("session:worker/s", h.Store.Get(second.Id)!.DecidedBy);
        Assert.Equal("too narrow", h.Store.Get(second.Id)!.DecisionNote);
    }

    [Fact]
    public async Task A_direct_shared_skill_proposal_needs_no_review_and_only_an_administrator_can_decide()
    {
        await using var h = await Host.Create();
        var manager = h.Manager;
        var service = manager.Proposals;
        var admin = ProposalDecider.Administrator(manager, "tester");
        Assert.False(service.Settings("worker").Enabled);
        const string command = "skill propose build/guide SKILL.md --content @body --reason @why";
        const string body = "---\ndescription: Build guide\n---\nBuild first.\n";
        async Task<JsonObject> FileDraft(SessionOwner owner) => (await h.Tools(owner).ExecuteAsync(
            Host.CtlCall(command, new() { ["body"] = body, ["why"] = "Make the guide available across Agents." }), default))!.AsObject();
        var result = await FileDraft(h.Worker);
        Assert.True((bool?)result["created"], Text(result));
        var id = (string)result["proposalId"]!;
        var proposal = h.Store.Get(id)!;
        Assert.Equal(("direct", "worker", h.Worker.Id), (proposal.Source, proposal.SourceAgent, proposal.SourceSessionId));
        Assert.Null(proposal.RunId);
        Assert.Null(service.Reaches(proposal.Draft));
        Assert.Equal(new("@skills", Skill: "build/guide", Path: "SKILL.md"), proposal.Draft.Target);
        Assert.Equal(body, proposal.Draft.Content);
        Assert.False(service.Targets.Resolve("skill", proposal.Draft.Target).Exists);
        Assert.Equal(id, (string?)(await FileDraft(h.Worker))["proposalId"]);
        var outsider = await manager.CreateNamedAsync("outsider", "other", null, null);
        Assert.DoesNotContain(id, Text(await FileDraft(outsider)));
        Assert.DoesNotContain(id, Text(await h.Ctl(outsider, "proposals list")));
        Assert.Contains(id, Text(await h.Ctl(h.Worker, "proposals list")));
        foreach (var action in new[] { "accept", "reject" })
            Assert.Contains("administrator", Text(await h.Ctl(h.Worker, $"proposals {action} {id}")));
        Assert.Equal(ProposalStatuses.Open, h.Store.Get(id)!.Status);
        Assert.Equal(AcceptOutcome.Applied, (await service.AcceptAsync(id, admin, false, null, null)).Outcome);
        Assert.Equal(body, (await manager.SkillCatalog.LoadAsync("build/guide", "outsider")).Content);
        Assert.NotNull((await FileDraft(h.Worker))["error"]);
    }

    [Fact]
    public async Task Direct_filing_matches_only_open_drafts_with_the_same_target_and_payload()
    {
        await using var h = await Host.Create();
        var service = h.Manager.Proposals;
        var admin = ProposalDecider.Administrator(h.Manager, "tester");
        async Task<string> FileDraft(string content, string reason, bool created = true)
        {
            var result = await h.Ctl(h.Worker, $"skill propose guide SKILL.md --content {content} --reason {reason}");
            Assert.Equal(created, (bool?)result["created"]);
            return (string)result["proposalId"]!;
        }
        var first = await FileDraft("First", "Share");
        var revised = await FileDraft("Revised", "Share");
        Assert.NotEqual(first, revised);
        Assert.Equal("Revised", h.Store.Get(revised)!.Draft.Content);
        Assert.Equal(revised, await FileDraft("Revised", "Another", created: false));
        Assert.Single(h.Store.Get(revised)!.Occurrences!);
        await service.RejectAsync(first, admin, null);
        Assert.NotEqual(first, await FileDraft("First", "Share"));
        Assert.Equal(2, h.Store.List(null, [ProposalStatuses.Open]).Count);
    }

    [Fact]
    public async Task Creating_a_shared_resource_requires_the_existing_skill_load_before_inspecting_the_file()
    {
        await using var h = await Host.Create();
        var manager = h.Manager;
        var shared = Path.Combine(manager.AgentMetadata.AgentRoot, "@skills");
        var directory = RunnableSkillTests.WriteSkill(shared, "tools/guide", "", entry: null);
        Directory.CreateDirectory(Path.Combine(directory, "references"));
        await File.WriteAllTextAsync(Path.Combine(directory, "notes.md"), "Notes");
        const string policy = """
            version: 1
            rules:
              - id: control-guide
                action: ask
                tool: {source: builtin, name: skill}
                args: {action: load, skillName: tools/guide}
                approval: {approvers: [ops]}
            """;
        await h.Policy(policy.Replace("action: ask", "action: deny").Split("approval:")[0]);
        const string create = "skill propose tools/guide references/new.md --content Steps --reason Share";
        string? denied = null;
        foreach (var target in new[]
        {
            "tools/guide SKILL.md", "tools/guide notes.md", "tools/guide references",
            "tools/guide references/new.md", "tools guide/notes.md", "tools/guide/references new.md",
        })
        {
            var result = await h.Ctl(h.Worker, $"skill propose {target} --content Steps --reason Share");
            Assert.Equal("tool_authorization_denied", result.FailureCode());
            denied ??= result.FailureMessage();
            Assert.Equal(denied, result.FailureMessage());
        }
        Assert.Empty(h.Store.List(null, null));
        await h.Policy(policy);
        var call = h.Tools(h.Worker).ExecuteAttributedAsync(Host.CtlCall(create), default);
        var pending = await ApprovalStagingSupport.PendingAsync(h.Worker);
        Assert.Equal(["skill-read"], ApprovalStagingSupport.CheckIds(pending));
        Assert.Empty(h.Store.List(null, null));
        await ApprovalStagingSupport.Approve(manager, h.Worker, pending);
        var response = (await call.WaitAsync(TimeSpan.FromSeconds(30))).Response!.AsObject();
        Assert.True((bool?)response["created"], Text(response));
        await h.Policy("version: 1\nrules: []");
        RunnableSkillTests.WriteSkill(Path.Combine(manager.AgentDirectory("worker"), "skills"), "tools/guide", "", entry: null);
        Assert.True(Failed(await h.Ctl(h.Worker, create)));
        Assert.Single(h.Store.List(null, null));
    }

    [Fact]
    public async Task Editing_a_shared_resource_checks_the_matching_load_and_confirms_a_changed_base()
    {
        await using var h = await Host.Create();
        var manager = h.Manager;
        var service = manager.Proposals;
        var shared = Path.Combine(manager.AgentMetadata.AgentRoot, "@skills");
        var directory = RunnableSkillTests.WriteSkill(shared, "guide", "", entry: null);
        var path = Path.Combine(directory, "steps.md");
        await File.WriteAllTextAsync(path, "Build first.");
        JsonObject Call() => Host.CtlCall("skill propose guide steps.md --edits @edits --reason Sequence",
            new() { ["edits"] = new JsonArray(new JsonObject { ["oldText"] = "Build", ["newText"] = "Restore" }) });
        const string policy = """
            version: 1
            rules:
              - id: control-guide
                action: ask
                tool: {source: builtin, name: skill}
                args: {action: load, skillName: guide, path: steps.md}
                approval: {approvers: [ops]}
            """;
        await h.Policy(policy.Replace("action: ask", "action: deny").Split("approval:")[0]);
        var denied = (await h.Tools(h.Worker).ExecuteAsync(Call(), default))!.AsObject();
        Assert.Equal("tool_authorization_denied", denied.FailureCode());
        Assert.Empty(h.Store.List(null, null));
        await h.Policy(policy);
        var call = h.Tools(h.Worker).ExecuteAttributedAsync(Call(), default);
        var pending = await ApprovalStagingSupport.PendingAsync(h.Worker);
        Assert.Equal(["skill-read"], ApprovalStagingSupport.CheckIds(pending));
        Assert.Empty(h.Store.List(null, null));
        await ApprovalStagingSupport.Approve(manager, h.Worker, pending);
        var response = (await call.WaitAsync(TimeSpan.FromSeconds(30))).Response!.AsObject();
        Assert.Null(response["error"]);
        var id = (string)response["proposalId"]!;
        Assert.Equal("Build first.", await File.ReadAllTextAsync(path));
        var admin = ProposalDecider.Administrator(manager, "tester");
        await File.AppendAllTextAsync(path, " Then test.");
        Assert.Equal(AcceptOutcome.NeedsRebase, (await service.AcceptAsync(id, admin, false, null, null)).Outcome);
        Assert.Equal(AcceptOutcome.Applied, (await service.AcceptAsync(id, admin, true, null, null)).Outcome);
        Assert.Equal("Restore first. Then test.", await File.ReadAllTextAsync(path));
        await h.Policy("version: 1\nrules: []");
        RunnableSkillTests.WriteSkill(Path.Combine(manager.AgentDirectory("worker"), "skills"), "guide", "", entry: null);
        Assert.Contains("shared skill", Text((await h.Tools(h.Worker).ExecuteAsync(Call(), default))!.AsObject()));
    }

    [Fact]
    public async Task A_shared_skill_draft_rejects_ambiguous_oversized_or_unsafe_changes()
    {
        await using var h = await Host.Create();
        var shared = Path.Combine(h.Manager.AgentMetadata.AgentRoot, "@skills");
        var outside = Directory.CreateDirectory(Path.Combine(h.F.Work, "other")).FullName;
        var oversized = new string('a', 20001);
        foreach (var command in new[]
        {
            "guide SKILL.md --reason Missing",
            "guide SKILL.md --content new --edits [] --reason Both",
            "guide SKILL.md --content @big --reason Long",
            "guide SKILL.md --edits @edits --reason Long",
            "guide SKILL.md --content new --reason @big",
            "guide SKILL.md --content new --reason @lines",
            "guide SKILL.md --content new --reason Local --agent-name worker",
            "../guide SKILL.md --content new --reason Escape",
            "guide ../memory/file --content new --reason Escape",
        })
        {
            var values = new JsonObject();
            if (command.Contains("@big")) values["big"] = oversized;
            if (command.Contains("@lines")) values["lines"] = "First\nSecond";
            if (command.Contains("@edits"))
                values["edits"] = new JsonArray(new JsonObject { ["oldText"] = "x", ["newText"] = oversized });
            var input = Host.CtlCall("skill propose " + command, values);
            var response = (await h.Tools(h.Worker).ExecuteAsync(input, default))!.AsObject();
            Assert.True(response["error"] is not null, command + ": " + response);
        }
        Directory.CreateSymbolicLink(shared, outside);
        Assert.NotNull((await h.Ctl(h.Worker, "skill propose guide SKILL.md --content new --reason Link"))["error"]);
        Assert.Empty(h.Store.List(null, null));
    }

    [Fact]
    public async Task An_asking_memory_write_rule_asks_before_the_proposal_is_applied()
    {
        await using var h = await Host.Create();
        var proposal = h.File("shared", "worker");
        await h.Policy(
            """
            version: 1
            rules:
              - id: confirm-memory
                action: ask
                tool: {source: builtin, name: edit_memory}
                approval: {approvers: [ops]}
            """
        );
        var call = h.Tools(h.Worker)
            .ExecuteAttributedAsync(Host.CtlCall($"proposals accept {proposal.Id}"), default);
        var pending = await ApprovalStagingSupport.PendingAsync(h.Worker);
        Assert.Equal("proposals", pending["tool"]!["name"]!.GetValue<string>());
        Assert.Equal(["memory-write:0"], ApprovalStagingSupport.CheckIds(pending));
        // Nothing changes while the approval waits.
        Assert.Equal(Base, await File.ReadAllTextAsync(h.MemoryPath("shared")));
        Assert.Equal(ProposalStatuses.Open, h.Store.Get(proposal.Id)!.Status);

        await ApprovalStagingSupport.Approve(h.Manager, h.Worker, pending);
        var response = (await call.WaitAsync(TimeSpan.FromSeconds(30))).Response!.AsObject();
        Assert.Null(response["error"]);
        Assert.Contains("- Rule three.", await File.ReadAllTextAsync(h.MemoryPath("shared")));
        Assert.Equal("session:worker/s", h.Store.Get(proposal.Id)!.DecidedBy);
    }

    [Fact]
    public async Task A_note_becomes_a_Task_created_with_the_Sessions_own_Task_authority()
    {
        await using var h = await Host.Create();
        var note = h.Note("worker", "worker");
        await h.Manager.SetAgentRulesAsync(
            "worker",
            JsonNode
                .Parse(
                    """[{"id":"no-tasks","tool":{"source":"builtin","name":"task"},"args":{"action":"create"},"action":"deny"}]"""
                )!
                .AsArray()
        );
        var refused = await h.Ctl(h.Worker, $"proposals accept {note.Id}");
        Assert.True(Failed(refused), Text(refused));
        Assert.Equal(ProposalStatuses.Open, h.Store.Get(note.Id)!.Status);

        await h.Manager.SetAgentRulesAsync("worker", new JsonArray());
        var accepted = await h.Ctl(h.Worker, $"proposals accept {note.Id}");
        Assert.Equal("handed-off", accepted["outcome"]!.GetValue<string>());
        var stored = h.Store.Get(note.Id)!;
        Assert.Equal("session:worker/s", stored.DecidedBy);
        Assert.Equal("worker/main", SessionWait.Text(stored.Handoff!["sessionId"]));
        var task = (
            await h.Manager.Tasks.ExecuteForToolAsync(
                h.Worker,
                new JsonObject
                {
                    ["action"] = "get",
                    ["taskId"] = SessionWait.Text(stored.Handoff["taskId"]),
                }
            )
        )["task"]!;
        // The deciding Session created the Task, so its completion notifies that Session.
        Assert.Equal("worker/s", SessionWait.Text(task["createdBySessionId"]));
        Assert.Equal("worker/main", SessionWait.Text(task["ownerSessionId"]));
    }

    [Fact]
    public async Task Default_policy_offers_the_commands_and_the_restricted_worker_template_does_not()
    {
        await using var h = await Host.Create();
        var help = Text(await h.Ctl(h.Worker, "proposals"));
        foreach (var verb in new[] { "list", "show", "accept", "reject", "facts" })
            Assert.Contains("proposals " + verb, help);
        // Review settings stay with the user.
        Assert.DoesNotContain("proposals settings", help);
        var settings = await h.Ctl(h.Worker, "proposals settings --review on");
        Assert.True(Failed(settings));
        Assert.Contains("session review", Text(await h.Ctl(h.Worker, "session")));

        await h.Manager.CreateAgentAsync("restricted", createMainSession: false);
        await h.Manager.SetAgentRulesAsync("restricted", TemplateRules("restricted-worker"));
        var restricted = await h.Manager.CreateNamedAsync("restricted", "s", null, null);
        // Hidden from help, and refused when called anyway.
        var noun = await h.Ctl(restricted, "proposals");
        Assert.Contains("No `proposals` commands are available", Text(noun));
        Assert.DoesNotContain("proposals list", Text(noun));
        Assert.Contains("not available", Text(await h.Ctl(restricted, "proposals list --help")));
        Assert.True(Failed(await h.Ctl(restricted, "proposals list")));
        Assert.DoesNotContain("skill propose", Text(await h.Ctl(restricted, "skill")));
        Assert.True(Failed(await h.Ctl(restricted, "skill propose guide SKILL.md --content guide --reason Share")));
        Assert.True(Failed(await h.Ctl(restricted, "session review")));
        Assert.DoesNotContain("session review", Text(await h.Ctl(restricted, "session")));
    }

    [Fact]
    public async Task Review_and_fact_promotion_need_review_on_and_another_Session_needs_a_view()
    {
        await using var h = await Host.Create();
        var off = await h.Ctl(h.Worker, "session review");
        Assert.True(Failed(off));
        Assert.Contains("Review is off for `worker`", Text(off));
        Assert.Contains("Review is off", Text(await h.Ctl(h.Worker, "proposals facts")));

        await h.Manager.Proposals.SetSettingsAsync("worker", true, null);
        // An empty Session has nothing to review: the call got past every check.
        var empty = await h.Ctl(h.Worker, "session review");
        Assert.Contains("Nothing new to review", Text(empty));
        await h.Manager.SetAgentRulesAsync(
            "worker",
            JsonNode
                .Parse(
                    """[{"id":"no-views","tool":{"source":"builtin","name":"view_session"},"action":"deny"}]"""
                )!
                .AsArray()
        );
        var other = await h.Ctl(h.Worker, "session review --session-id worker/main");
        Assert.True(Failed(other));
        Assert.Contains("view_session", Text(other));
        Assert.Contains("Nothing new to review", Text(await h.Ctl(h.Worker, "session review")));
        Assert.Contains(
            "no running review",
            Text(await h.Ctl(h.Worker, "session stop worker/s --review"))
        );
    }

    [Fact]
    public async Task Edit_then_accept_revalidates_the_replacements_and_records_the_change()
    {
        await using var h = await Host.Create();
        var proposal = h.File("shared", "worker");
        var service = h.Manager.Proposals;
        var administrator = ProposalDecider.Administrator(h.Manager, "webui:administrator");
        async Task<string> Refused(params ProposalEdit[] edits) =>
            (
                await Assert.ThrowsAsync<InvalidDataException>(() =>
                    service.AcceptAsync(proposal.Id, administrator, false, null, null, edits)
                )
            ).Message;
        Assert.Contains("does not occur", await Refused(new ProposalEdit("- Missing.\n", "x")));
        Assert.Contains("occurs 2 times", await Refused(new ProposalEdit("- Rule", "- A rule")));
        Assert.Contains(
            "overlap",
            await Refused(
                new ProposalEdit("- Rule one.\n", "- One.\n"),
                new ProposalEdit("one.\n- Rule two.", "two")
            )
        );
        Assert.Contains(
            "at most 800",
            await Refused(new ProposalEdit("- Rule two.\n", "- Rule two.\n" + new string('x', 801)))
        );
        Assert.Equal(Base, await File.ReadAllTextAsync(h.MemoryPath("shared")));
        Assert.Equal(ProposalStatuses.Open, h.Store.Get(proposal.Id)!.Status);

        var result = await service.AcceptAsync(
            proposal.Id,
            administrator,
            false,
            null,
            "shorter",
            [new ProposalEdit("- Rule two.\n", "- Rule two.\n- Rule three, shorter.\n")]
        );
        Assert.Equal(AcceptOutcome.Applied, result.Outcome);
        Assert.Equal(
            "# Shared\n\n- Rule one.\n- Rule two.\n- Rule three, shorter.\n",
            await File.ReadAllTextAsync(h.MemoryPath("shared"))
        );
        var stored = h.Store.Get(proposal.Id)!;
        Assert.True(stored.Edited);
        Assert.Equal("webui:administrator", stored.DecidedBy);
        Assert.Equal("- Rule two.\n- Rule three, shorter.\n", stored.AppliedEdits![0].NewText);
        // The proposed edit is kept as proposed.
        Assert.Equal("- Rule two.\n- Rule three.\n", stored.Draft.Edits[0].NewText);
        Assert.Equal(
            "- Rule two.\n- Rule three, shorter.\n",
            ProposalStore.Serialize(stored)["appliedEdits"]![0]!["newText"]!.GetValue<string>()
        );
    }
}
