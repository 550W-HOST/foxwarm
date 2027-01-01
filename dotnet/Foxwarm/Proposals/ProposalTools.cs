using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Proposals;

// Model access to proposals: the `proposals` builtin (`ctl proposals list|show|accept|reject|
// facts`) and `review_session` (`ctl session review`). They call the same ProposalService
// operations as `/proposals`, `/review` and the WebUI. A Session sees only its Agent family's
// proposals, and deciding one is checked as the Session's own write of the target file or, for
// a note, its own Task creation (`Requests`); review settings stay with the user.
internal static class ProposalTools
{
    internal const string Name = "proposals";
    internal const string ReviewName = "review_session";
    private const int ListLimit = 50;
    private const int RuleLimit = 300;

    internal static JsonArray Definitions() =>
        JsonNode
            .Parse(
                """
[
  {
    "type": "function",
    "name": "proposals",
    "description": "List, show, accept or reject memory and skill proposals of this Session's Agent family, propose a change to a shared skill (proposeSkill), or run fact promotion. Accept and reject only after the user decided; a memory or skill edit is applied with this Session's own permission to edit that file, and a note becomes a Task for the Session that should carry it out. Only an administrator can accept or reject a shared-skill proposal.",
    "strict": false,
    "parameters": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "action": {
          "type": "string",
          "enum": ["list", "show", "accept", "reject", "facts", "proposeSkill"]
        },
        "skillName": {
          "type": "string",
          "description": "proposeSkill: Name of the shared skill. Nested names use slashes."
        },
        "path": {
          "type": "string",
          "description": "proposeSkill: File within the skill, for example SKILL.md or references/guide.md."
        },
        "content": {
          "type": "string",
          "description": "proposeSkill: Complete text of a new file, up to 20,000 characters. Only for a file that doesn't exist yet."
        },
        "edits": {
          "type": "array",
          "description": "proposeSkill: Exact replacements for an existing file: an array of {oldText, newText}, where each oldText matches exactly once. Up to 20,000 characters in total.",
          "items": {
            "type": "object",
            "additionalProperties": false,
            "properties": { "oldText": { "type": "string" }, "newText": { "type": "string" } },
            "required": ["oldText", "newText"]
          }
        },
        "reason": {
          "type": "string",
          "description": "proposeSkill: One line, up to 400 characters, telling the administrator why the change is needed."
        },
        "agentName": {
          "type": "string",
          "description": "list: Agent whose proposals to list. Defaults to this Session's Agent."
        },
        "status": {
          "type": "string",
          "enum": ["open", "accepted", "rejected", "stale", "all"],
          "description": "list: proposals with this status. Defaults to open."
        },
        "proposalId": {
          "type": "string",
          "description": "show, accept, reject: the proposal."
        },
        "rebase": {
          "type": "boolean",
          "description": "accept: apply even though the target file changed since the proposal was made, when every edit still applies."
        },
        "sessionId": {
          "type": "string",
          "description": "accept, for a note: the Session to hand it to. Defaults to the main Session of the note's Agent."
        },
        "note": {
          "type": "string",
          "description": "accept, reject: optional note recorded with the decision."
        }
      },
      "required": ["action"]
    }
  },
  {
    "type": "function",
    "name": "review_session",
    "description": "Review a Session's recent work for lasting memory and skill lessons. Results become proposals.",
    "strict": false,
    "parameters": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "sessionId": {
          "type": "string",
          "description": "Session to review. Defaults to this Session."
        },
        "range": {
          "type": "string",
          "description": "Messages to review: msg#<first>-<last>, msg#<seq> or B#<id>."
        }
      },
      "required": []
    }
  }
]
"""
            )!
            .AsArray();

    // ---- Authority ----

    // The requests deciding `proposal` needs from a Session, as that Session would make them
    // itself: each memory edit as its `edit_memory` of the file, a skill file or the framework
    // addition as its master `edit` (or `write` for a new file), and a note as its `task`
    // creation for the Session the note goes to. Accepting and rejecting need the same.
    internal static IReadOnlyList<(string Id, ResolvedTool Request)> Requests(
        SessionManager manager,
        Proposal proposal,
        string? handoffSessionId,
        SessionOwner owner
    )
    {
        var draft = proposal.Draft;
        if (draft.Target.Agent == Skills.SharedDirectory)
            throw new InvalidDataException("Only an administrator can decide a shared-skill proposal.");
        if (draft.Kind == "note")
            return
            [
                (
                    "handoff-task",
                    new(
                        "task",
                        "builtin",
                        "task",
                        new JsonObject
                        {
                            ["action"] = "create",
                            ["ownerSessionId"] = ProposalService.HandoffOwner(
                                proposal,
                                handoffSessionId
                            ),
                        }
                    )
                ),
            ];
        if (draft.Kind == "memory" && draft.Target.Agent != ProposalTargets.Framework)
            return draft
                .Edits.Select(edit =>
                    (
                        "memory-write",
                        new ResolvedTool(
                            "edit_memory",
                            "builtin",
                            "edit_memory",
                            new JsonObject
                            {
                                ["filePath"] = draft.Target.File,
                                ["oldText"] = edit.OldText,
                                ["newText"] = edit.NewText,
                                ["agentName"] = draft.Target.Agent,
                            }
                        )
                    )
                )
                .ToArray();
        var file = manager.Proposals.Targets.Resolve(draft.Kind, draft.Target);
        var name = draft.Creates ? "write" : "edit";
        if (file.Store is not null)
        {
            // @agent can only edit the caller's own folder. A framework or other
            // Agent's skill has no corresponding Session file write in this profile.
            if (file.Agent != owner.Agent)
                throw new InvalidDataException(
                    "This target is outside the Session's Agent folder."
                );
            return
            [
                (
                    draft.Creates ? "file-create" : "file-edit",
                    new(
                        name,
                        "node",
                        name,
                        new JsonObject
                        {
                            ["filePath"] = AgentFolderPaths.Variable + "/" + file.Path,
                        },
                        ExecutionNode: AgentStorePaths.Endpoint
                    )
                    {
                        AgentFolder = true,
                    }
                ),
            ];
        }
        return
        [
            (
                draft.Creates ? "file-create" : "file-edit",
                new(
                    name,
                    "node",
                    name,
                    new JsonObject { ["filePath"] = file.Path },
                    ExecutionNode: "master"
                )
            ),
        ];
    }

    // Master paths in the requests are absolute; the caller's Agent directory resolves them
    // the same way in the approval plan and at the decision.
    internal static WorkspaceTools RequestFiles(SessionManager manager, SessionOwner owner) =>
        manager.AgentStore is null
            ? manager.AgentFileWorkspace(owner)
            : manager.AgentFolderWorkspace(owner);

    private static async Task AuthorizeAsync(
        SessionManager manager,
        SessionOwner owner,
        Proposal proposal,
        string? handoffSessionId,
        CancellationToken token
    )
    {
        var files = RequestFiles(manager, owner);
        foreach (var (_, request) in Requests(manager, proposal, handoffSessionId, owner))
            await manager.AuthorizeToolAsync(owner, request, files, token);
    }

    internal static ProposalDecider Decider(SessionManager manager, SessionOwner owner) =>
        new(
            "session:" + owner.Id,
            (proposal, handoff, token) => AuthorizeAsync(manager, owner, proposal, handoff, token),
            args => manager.Tasks.ExecuteForToolAsync(owner, args)
        );

    // ---- proposals ----

    internal static async Task<JsonObject> ExecuteAsync(
        SessionManager manager,
        SessionOwner owner,
        JsonObject args,
        CancellationToken token
    )
    {
        if (SessionWait.Text(args["action"]) == "proposeSkill")
            return await ProposeSkillAsync(manager, owner, args, token);
        ToolRegistry.Keys(
            args,
            ["action", "agentName", "status", "proposalId", "rebase", "sessionId", "note"]
        );
        var service = manager.Proposals;
        var family = service.Family(owner.Agent);
        var action = SessionWait.Text(args["action"]);
        switch (action)
        {
            case "list":
            {
                var agent = Optional(args, "agentName") ?? owner.Agent;
                if (!family.Contains(agent))
                    throw new InvalidDataException(
                        $"Agent `{agent}` is not available here. Proposals can be listed for this Session's Agent family: {string.Join(", ", family)}."
                    );
                var status = Optional(args, "status") ?? ProposalStatuses.Open;
                if (status != "all" && !ProposalStatuses.All.Contains(status))
                    throw new InvalidDataException(
                        "status must be open, accepted, rejected, stale or all."
                    );
                var list = service.List(agent, status, ListLimit + 1, family);
                var result = new JsonObject
                {
                    ["agent"] = agent,
                    ["status"] = status,
                    ["proposals"] = new JsonArray(
                        list.Take(ListLimit).Select(item => (JsonNode)Row(item)).ToArray()
                    ),
                };
                if (list.Count > ListLimit)
                    result["more"] = true;
                return result;
            }
            case "show":
            {
                var proposal = Visible(service, family, Required(args, "proposalId"));
                var detail = Row(proposal, full: true);
                if (service.Reaches(proposal.Draft) is { } reaches)
                    detail["reaches"] = new JsonArray(
                        reaches.Select(agent => (JsonNode?)agent).ToArray()
                    );
                else if (proposal.Draft.Kind != "note")
                    detail["reaches"] = "every Agent";
                return new JsonObject { ["proposal"] = detail };
            }
            case "accept":
            {
                var proposal = Visible(service, family, Required(args, "proposalId"));
                var result = await service.AcceptAsync(
                    proposal.Id,
                    Decider(manager, owner),
                    Flag(args, "rebase"),
                    Optional(args, "sessionId"),
                    Optional(args, "note"),
                    token: token
                );
                return new JsonObject
                {
                    ["outcome"] = result.Outcome switch
                    {
                        AcceptOutcome.Applied => "applied",
                        AcceptOutcome.HandedOff => "handed-off",
                        AcceptOutcome.NeedsRebase => "needs-rebase",
                        _ => "stale",
                    },
                    ["proposalId"] = result.Proposal.Id,
                    ["status"] = result.Proposal.Status,
                    ["output"] = result.Message,
                };
            }
            case "reject":
            {
                var proposal = Visible(service, family, Required(args, "proposalId"));
                var rejected = await service.RejectAsync(
                    proposal.Id,
                    Decider(manager, owner),
                    Optional(args, "note"),
                    token
                );
                return new JsonObject
                {
                    ["proposalId"] = rejected.Id,
                    ["status"] = rejected.Status,
                    ["output"] = "Rejected. Later reviews see it and won't propose it again.",
                };
            }
            case "facts":
            {
                var agent = owner.Agent;
                if (!service.Settings(agent).Enabled)
                    throw new InvalidDataException(
                        $"Review is off for `{agent}`. Only the user can turn it on."
                    );
                var started = service.TryStart(
                    ProposalService.FactKey(agent),
                    runToken => service.RunFactPromotionAsync(agent, runToken),
                    null
                );
                return new JsonObject
                {
                    ["started"] = started,
                    ["output"] = started
                        ? $"Fact promotion for `{agent}` started. Its proposals appear in `ctl proposals list`."
                        : $"Fact promotion for `{agent}` is already running.",
                };
            }
            default:
                throw new InvalidDataException(
                    "action must be list, show, accept, reject, facts or proposeSkill."
                );
        }
    }

    // Edits name the exact read in their arguments. A new file in an existing skill
    // needs its manifest load; creating a new skill has no existing source to load.
    internal static ResolvedTool? SharedSkillRead(JsonObject args, Skills? catalog = null)
    {
        var edit = args["edits"] is JsonArray { Count: > 0 };
        if (SessionWait.Text(args["skillName"])?.Trim() is not { Length: > 0 } skill
            || SessionWait.Text(args["path"])?.Trim() is not { Length: > 0 } path)
            return null;
        if (!edit)
        {
            if (catalog?.SharedSkillContaining(skill, path) is not { } existing)
                return null;
            skill = existing;
        }
        var load = new JsonObject { ["action"] = "load", ["skillName"] = skill };
        if (edit && path != "SKILL.md")
            load["path"] = path;
        return new("skill", "builtin", "skill", load);
    }

    private static async Task<JsonObject> ProposeSkillAsync(
        SessionManager manager,
        SessionOwner owner,
        JsonObject args,
        CancellationToken token
    )
    {
        ToolRegistry.Keys(args, ["action", "skillName", "path", "reason", "content", "edits"]);
        var skill = Required(args, "skillName");
        var path = Required(args, "path");
        var reason = Required(args, "reason");
        if (reason.Length > ProposalValidator.ReasonLimit || reason.Contains('\n') || reason.Contains('\r'))
            throw new InvalidDataException($"reason must be one line of at most {ProposalValidator.ReasonLimit} characters.");
        var target = new ProposalTarget(Skills.SharedDirectory, Skill: skill, Path: path);
        var content = SessionWait.Text(args["content"]);
        if (args.ContainsKey("content") == args.ContainsKey("edits")
            || content is null && args["edits"] is not JsonArray { Count: > 0 })
            throw new InvalidDataException("Give content for a new file or edits for an existing file.");
        var edits = new List<ProposalEdit>();
        if (args["edits"] is JsonArray replacements)
        {
            foreach (var item in replacements)
            {
                if (item is not JsonObject pair || pair.Count != 2
                    || SessionWait.Text(pair["oldText"]) is not { } oldText
                    || SessionWait.Text(pair["newText"]) is not { } newText)
                    throw new InvalidDataException("Each edit needs string oldText and newText.");
                edits.Add(new(oldText, newText));
            }
            if (edits.Sum(edit => edit.OldText.Length + edit.NewText.Length) > ProposalValidator.ContentLimit)
                throw new InvalidDataException($"Edits may contain at most {ProposalValidator.ContentLimit} characters in total.");
        }
        var service = manager.Proposals;
        var draft = new ProposalDraft("skill", target, reason, reason, edits, content, null, []);
        if (SharedSkillRead(args, manager.SkillCatalog) is { } read)
        {
            await manager.AuthorizeToolAsync(owner, read, null, token);
            if (SessionWait.Text(read.Args["skillName"]) != skill)
                throw new InvalidDataException("Name the shared skill and give the path relative to it.");
            var info = await manager.SkillCatalog.ResolveAsync(skill, owner.Agent);
            if (info.SourceType != "shared")
                throw new InvalidDataException("The shared skill is unavailable to this Agent.");
            if (!draft.Creates && Skills.ResourcePath(info, path).IsDirectory)
                throw new InvalidDataException("The target names a directory.");
        }
        var file = service.Targets.Resolve("skill", target);
        if (!draft.Creates)
        {
            var (current, _) = await file.ReadAsync(token);
            ProposalService.ValidateEdited(draft, current, edits, null);
            draft = draft with { BaseSha256 = ProposalText.Sha256(current) };
        }
        else
        {
            if (file.Exists)
                throw new InvalidDataException("The file already exists. Use edits to propose a change.");
            ProposalService.ValidateEdited(draft, null, null, content);
        }
        var (proposal, created) = service.Store.File(draft, "direct", owner.Agent, owner.Id, null);
        if (!created && !ProposalService.InFamily(proposal, service.Family(owner.Agent)))
            return new JsonObject { ["created"] = false, ["output"] = "A matching proposal already exists." };
        return new JsonObject
        {
            ["created"] = created,
            ["proposalId"] = proposal.Id,
            ["status"] = proposal.Status,
            ["output"] = created
                ? $"Proposal {proposal.Id} awaits an administrator's decision."
                : $"Matching proposal {proposal.Id} is {proposal.Status}. No new proposal was filed.",
        };
    }

    // ---- review_session ----

    internal static async Task<JsonObject> ReviewAsync(
        SessionManager manager,
        SessionOwner owner,
        JsonObject args,
        CancellationToken token
    )
    {
        ToolRegistry.Keys(args, ["sessionId", "range"]);
        var requested = Optional(args, "sessionId");
        var target = owner;
        if (requested is not null)
        {
            var id = manager.ResolveSessionReference(owner, requested);
            if (id != owner.Id)
            {
                target =
                    await manager.GetExistingAsync(id, token)
                    ?? throw new InvalidDataException($"Session `{requested}` not found.");
                // Reviewing another Session reads its history: the caller needs the access it
                // needs to view that Session.
                await manager.AuthorizeToolAsync(
                    owner,
                    new(
                        "view_session",
                        "builtin",
                        "view_session",
                        new JsonObject { ["sessionId"] = requested }
                    ),
                    null,
                    token,
                    target
                );
            }
        }
        string range;
        try
        {
            range = manager.Proposals.StartReview(target, Optional(args, "range"), null);
        }
        catch (InvalidDataException) when (!manager.Proposals.Settings(target.Agent).Enabled)
        {
            throw new InvalidDataException(
                $"Review is off for `{target.Agent}`. Only the user can turn it on."
            );
        }
        return new JsonObject
        {
            ["started"] = true,
            ["sessionId"] = target.Id,
            ["range"] = range,
            ["output"] =
                $"Review of {target.Id} {range} started on that Session's own model. Its proposals appear in `ctl proposals list`.",
        };
    }

    // ---- Projection ----

    private static Proposal Visible(
        ProposalService service,
        IReadOnlyCollection<string> family,
        string id
    ) =>
        service.Store.Get(id) is { } proposal && ProposalService.InFamily(proposal, family)
            ? proposal
            : throw new InvalidDataException($"Proposal `{id}` not found.");

    private static JsonObject Row(Proposal proposal, bool full = false)
    {
        var draft = proposal.Draft;
        var rule = draft.Rule.ReplaceLineEndings(" ");
        var row = new JsonObject
        {
            ["id"] = proposal.Id,
            ["status"] = proposal.Status,
            ["kind"] = draft.Kind,
            ["target"] = ProposalValidator.Describe(draft.Kind, draft.Target),
            ["rule"] =
                full || rule.Length <= RuleLimit ? draft.Rule : rule[..(RuleLimit - 3)] + "...",
            ["source"] = proposal.Source == "facts" ? "fact promotion" : proposal.Source,
            ["sourceSessionId"] = proposal.SourceSessionId,
        };
        if (!full)
            return row;
        row["reason"] = draft.Reason;
        if (draft.Basis is { } basis)
            row["basis"] = basis;
        if (draft.Quote is { } quote)
            row["quote"] = quote;
        row["evidence"] = new JsonArray(draft.Evidence.Select(item => (JsonNode?)item).ToArray());
        if (draft.Details is { } details)
            row["details"] = details;
        if (draft.Kind != "note")
            row["diff"] = ProposalText.Diff(draft);
        if (proposal.Occurrences is { Count: > 0 } occurrences)
            row["proposedAgain"] = occurrences.Count;
        if (proposal.DecidedBy is { } by)
            row["decidedBy"] = by;
        if (proposal.DecisionNote is { } note)
            row["decisionNote"] = note;
        if (proposal.Edited)
            row["edited"] = true;
        if (proposal.Handoff is { } handoff)
            row["handoff"] = handoff.DeepClone();
        return row;
    }

    private static string? Optional(JsonObject args, string key)
    {
        if (args[key] is null)
            return null;
        var text =
            SessionWait.Text(args[key])
            ?? throw new InvalidDataException($"{key} must be a string.");
        text = text.Trim();
        return text.Length == 0 ? null : text;
    }

    private static string Required(JsonObject args, string key) =>
        Optional(args, key) ?? throw new InvalidDataException($"{key} is required.");

    private static bool Flag(JsonObject args, string key) =>
        args[key] switch
        {
            null => false,
            JsonValue value when value.TryGetValue<bool>(out var flag) => flag,
            _ => throw new InvalidDataException($"{key} must be a boolean."),
        };
}
