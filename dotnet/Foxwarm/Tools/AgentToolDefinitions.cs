using System.Text.Json.Nodes;

namespace Foxwarm.Tools;

internal static class AgentToolDefinitions
{
    private static JsonObject LocalRules(string description) =>
        new()
        {
            ["description"] = description,
            ["oneOf"] = new JsonArray
            {
                new JsonObject
                {
                    ["type"] = "array",
                    ["maxItems"] = 256,
                    ["items"] = new JsonObject { ["type"] = "object" },
                },
                new JsonObject
                {
                    ["type"] = "object",
                    ["properties"] = new JsonObject
                    {
                        ["script"] = new JsonObject { ["type"] = "string" },
                        ["data"] = new JsonObject(),
                    },
                    ["required"] = new JsonArray("script"),
                    ["additionalProperties"] = false,
                },
            },
        };

    private const string ForceModelDescription =
        "Only use when the user explicitly requests a model or effort for this task or Session. Takes precedence over `model` and this Session's child settings. Same fields as `model`.";

    private const string ModelDescription =
        "Model or effort suited to this task. This Session's child settings, which the user may have chosen, take precedence. Choose from the available models in your instructions by their descriptions; omit to use the normal defaults.";

    private static readonly string[] EffortLevels =
    [
        "none",
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
    ];

    private static JsonObject String(string description) =>
        new() { ["type"] = "string", ["description"] = description };

    private static JsonObject Boolean(string description) =>
        new() { ["type"] = "boolean", ["description"] = description };

    private static JsonObject Choice(string description, params string[] values) =>
        new()
        {
            ["type"] = "string",
            ["description"] = description,
            ["enum"] = new JsonArray(
                values.Select(value => (JsonNode?)JsonValue.Create(value)).ToArray()
            ),
        };

    private static JsonObject ForceModel() =>
        new()
        {
            ["type"] = "object",
            ["description"] = ForceModelDescription,
            ["properties"] = new JsonObject
            {
                ["modelId"] = new JsonObject { ["type"] = "string" },
                ["effort"] = new JsonObject { ["type"] = "string", ["enum"] = EffortEnum() },
            },
            ["required"] = new JsonArray(),
            ["additionalProperties"] = false,
        };

    private static JsonObject ModelRequest() =>
        new()
        {
            ["type"] = "object",
            ["description"] = ModelDescription,
            ["properties"] = new JsonObject
            {
                ["modelId"] = String(
                    "Model key, normally one of the available models in your instructions."
                ),
                ["effort"] = Choice(
                    "Effort level. Can be set without modelId to apply to the otherwise selected model.",
                    EffortLevels
                ),
            },
            ["required"] = new JsonArray(),
            ["additionalProperties"] = false,
        };

    private static JsonArray EffortEnum() =>
        new(EffortLevels.Select(value => (JsonNode?)JsonValue.Create(value)).ToArray());

    private static JsonObject Parameters(JsonObject properties, params string[] required) =>
        new()
        {
            ["type"] = "object",
            ["properties"] = properties,
            ["required"] = new JsonArray(
                required.Select(value => (JsonNode?)JsonValue.Create(value)).ToArray()
            ),
            ["additionalProperties"] = false,
        };

    private static JsonObject Tool(string name, string description, JsonObject parameters) =>
        new()
        {
            ["type"] = "function",
            ["name"] = name,
            ["description"] = description,
            ["strict"] = false,
            ["parameters"] = parameters,
        };

    private static JsonObject TaskDefinition() =>
        Tool(
            "task",
            "Create, list, inspect, claim, assign, update, complete, or cancel a shared Task. Prefer combining Task bookkeeping with related work rather than spending a separate model turn on it. Put independent calls in the same tool batch; use run_script for dependencies, especially creating a Task and passing its returned taskId to create_child_session. For a long description or result, compose the call in ToolScript so you don't regenerate text you already have. The current Session supplies the actor identity and is the creator of new Tasks; ownerSessionId selects the assignee, not the caller. Set ownerSessionId during create for immediate assignment; use assign to transfer or release an existing owner.",
            Parameters(
                new JsonObject
                {
                    ["action"] = Choice(
                        "Task operation to perform.",
                        "create",
                        "list",
                        "get",
                        "claim",
                        "assign",
                        "update",
                        "complete",
                        "cancel"
                    ),
                    ["title"] = String(
                        "Task title. Required for create; optional for update. Up to 200 characters."
                    ),
                    ["description"] = String(
                        "Problem or scope description for a new Task, or replacement description when updating. Any Session may update the description of an open or active Task, subject to tool permissions."
                    ),
                    ["parentTaskId"] = String(
                        "Existing parent Task ID for a simple child Task. Set only when creating."
                    ),
                    ["taskId"] = String(
                        "Existing Task ID. Required for get, claim, update, complete, and cancel."
                    ),
                    ["status"] = Choice(
                        "For list, filter by Task status. For update, set only open or active.",
                        "open",
                        "active",
                        "completed",
                        "cancelled"
                    ),
                    ["scope"] = Choice(
                        "For list, choose Tasks created by or assigned to the current Session (default), Tasks owned by the current Session, Tasks in the current Agent, or all Tasks.",
                        "current-session",
                        "owned",
                        "current-agent",
                        "all"
                    ),
                    ["note"] = String(
                        "Progress note to append when updating a Task, up to 2,000 characters."
                    ),
                    ["result"] = String(
                        "Completion summary for a completed Task."
                    ),
                    ["notifySession"] = Boolean(
                        "When true, create/assign notify the new owner and, on transfer or release, the previous owner after the change is saved. For update with a note, notify the current owner unless it is the caller. Omitted or false saves without these notifications."
                    ),
                    ["ownerSessionId"] = new JsonObject
                    {
                        ["type"] = new JsonArray("string", "null"),
                        ["description"] =
                            "For create, the optional existing Session ID to receive the Task. For assign, the existing Session ID to receive the Task, or null to release the current owner.",
                    },
                    ["reason"] = String("Short reason for cancelling a Task."),
                    ["currentSessionTurnAction"] = Choice(
                        "Controls the current Session's turn after this call: continue (default) if you still have work to do, or end_turn to end this turn without another model request. If any tool in the same batch returns an error, the current Session continues instead.",
                        "continue",
                        "end_turn"
                    ),
                },
                "action"
            )
        );

    public static IReadOnlyList<JsonObject> Definitions() =>
        [
            Tool(
                "move_session",
                "Rename a session or move it to another agent, optionally creating the destination agent. The old session ID remains an alias.",
                new JsonObject
                {
                    ["type"] = "object",
                    ["additionalProperties"] = false,
                    ["properties"] = new JsonObject
                    {
                        ["sessionId"] = String(
                            "Session to move, identified by its ID or an unambiguous alias. Defaults to this session."
                        ),
                        ["newSessionId"] = String(
                            "New session name without an agent prefix or /. Required unless creating an agent, when it defaults to main."
                        ),
                        ["createAgent"] = Boolean(
                            "Create the destination agent. Defaults to false."
                        ),
                        ["newAgentName"] = String(
                            "Destination agent. Required when creating an agent or moving to another agent; omit to rename within the source agent."
                        ),
                        ["createAgentInheritMemory"] = Boolean(
                            "Copy the source agent's memory when creating the destination agent. Defaults to false."
                        ),
                        ["parentSessionId"] = String(
                            "Existing parent session to assign after the move. Omit to keep the current parent."
                        ),
                    },
                }
            ),
            Tool(
                "delete_session",
                "Delete another session's live record, retaining its archived history. Surviving children are detached. A busy target receives a stop request; retry deletion after it becomes idle. The current session cannot delete itself.",
                Parameters(
                    new JsonObject
                    {
                        ["sessionId"] = String(
                            "Session to delete, identified by its ID or an unambiguous alias."
                        ),
                    },
                    "sessionId"
                )
            ),
            Tool(
                "create_agent",
                "Create an agent with its own persistent workspace and memory. A main session is also created by default. Use create_session instead when you only need another conversation under an existing agent.",
                Parameters(
                    new JsonObject
                    {
                        ["agentName"] = String(
                            "New agent name, using letters, numbers, hyphens, or underscores."
                        ),
                        ["createMainSession"] = Boolean(
                            "Also create the agent's main session. Defaults to true."
                        ),
                        ["inherit"] = String(
                            "Agent whose memory should be inherited by the new agent."
                        ),
                        ["inheritMemory"] = Boolean(
                            "Copy memory files from the source agent once. Use inherit for ongoing shared-memory inheritance."
                        ),
                        ["sourceSessionId"] = String(
                            "Session whose model provides creation defaults. Defaults to this session."
                        ),
                        ["convertSession"] = Boolean(
                            "Convert an existing session into this agent's main session. Requires createMainSession=true."
                        ),
                        ["temporary"] = Boolean("Mark the Agent as temporary. Once its Sessions' Tasks have all ended and its Sessions are idle, its Sessions are archived; the user can then remove it."),
                        ["copySkills"] = new JsonObject
                        {
                            ["type"] = "array",
                            ["items"] = new JsonObject { ["type"] = "string" },
                            ["description"] = "Skills to copy once into the new Agent: names you can load from your own Agent or the Agents you inherit from. Built-in and shared skills are available to it without copying.",
                        },
                        ["rulesFrom"] = String(
                            "Existing Agent whose own local rules are copied as the new Agent's initial rules, instead of rules. The copy is independent: later changes to either Agent's rules don't affect the other. Rules of that Agent's creators, and global rules that name it, are not copied; the result lists them."
                        ),
                        ["rules"] = LocalRules(
                            "Initial local authorization rules for the new Agent, evaluated in order: a rule list, or {script, data?} whose ToolScript returns the list. Calls that match no rule pass this layer, so end with {\"action\":\"deny\"} to allow only the listed capabilities. Omit for an empty layer; ancestor rules still apply."
                        ),
                        ["defaultNode"] = String(
                            "Default execution Node for new Sessions in this Agent; omitted uses the installation default when configured. This chooses initial placement and does not grant access."
                        ),
                        ["defaultCwd"] = String(
                            "Absolute working directory for new Sessions that start on the effective default Node (the installation default, else master, when defaultNode is omitted). This sets the initial cwd and does not grant access."
                        ),
                        ["displayName"] = String(
                            "Name shown for the Agent in lists and the WebUI, on one line. Defaults to the Agent name."
                        ),
                        ["description"] = String(
                            "What the Agent is for. Agent lists show it, so say which work belongs in this Agent's Sessions."
                        ),
                    },
                    "agentName"
                )
            ),
            Tool(
                "update_agent",
                "Change an Agent's display name or description. An empty string clears a field. The Agent name itself can't be changed.",
                Parameters(
                    new JsonObject
                    {
                        ["agentName"] = String("Agent to update."),
                        ["displayName"] = String("New display name, on one line."),
                        ["description"] = String("New description."),
                    },
                    "agentName"
                )
            ),
            Tool(
                "export_agent",
                "Freeze an Agent and export its files and Sessions to a new standalone installation. The Agent stays frozen afterwards; agent unfreeze resumes it.",
                Parameters(
                    new JsonObject
                    {
                        ["agentName"] = String("Agent to export."),
                        ["out"] = String("New directory on the Main server. It must not exist."),
                        ["journal"] = Boolean(
                            "Include model requests, attempts and their objects. Usage is always copied."
                        ),
                        ["wait"] = new JsonObject
                        {
                            ["type"] = "number",
                            ["minimum"] = 0,
                            ["description"] =
                                "Seconds to wait for the Agent's running turns to finish. Defaults to 0.",
                        },
                    },
                    "agentName",
                    "out"
                )
            ),
            Tool(
                "unfreeze_agent",
                "Allow an Agent frozen for transfer to start turns again.",
                Parameters(
                    new JsonObject { ["agentName"] = String("Agent to unfreeze.") },
                    "agentName"
                )
            ),
            Tool(
                "set_agent_rules",
                "Replace an Agent’s local tool rules. You can manage descendants, or any Agent if authorized to manage global tool rules. Otherwise, for your own Agent you can set initial rules or prepend deny rules to the existing list.",
                Parameters(
                    new JsonObject
                    {
                        ["agentName"] = String("Agent whose local rules to replace."),
                        ["rules"] = LocalRules(
                            "Complete replacement rules, evaluated in order: a rule list, or {script, data?} whose ToolScript returns the list. Calls that match no rule pass this layer, so end with {\"action\":\"deny\"} to allow only the listed capabilities. An empty list removes this layer's rules. Caller selectors are not accepted."
                        ),
                    },
                    "agentName",
                    "rules"
                )
            ),
            Tool(
                "create_session",
                "Create a conversation under an existing agent, reusing that agent's memory and workspace.",
                Parameters(
                    new JsonObject
                    {
                        ["runtime"] = String(
                            "Model loop for the new Session: foxwarm (default), claude-code using the installed Claude Code configuration, or the name of an ACP runtime configured on the Main server."
                        ),
                        ["agentName"] = String("Existing agent that will own the session."),
                        ["sessionName"] = String(
                            "Session name without the agent prefix. Use only ASCII letters, digits, underscores, and hyphens."
                        ),
                        ["displayName"] = String("Display name for the new session."),
                        ["parentSessionId"] = String(
                            "Existing session to record as the new session's parent."
                        ),
                        ["node"] = String(
                            "Node for the new Session. If omitted, use the target Agent's default Node, then the installation default, then master; a recorded parent does not affect placement."
                        ),
                        ["cwd"] = String(
                            "Working directory for the new Session, as an absolute path on its Node. Omit to use the default for its Agent and Node."
                        ),
                        ["systemPromptFiles"] = new JsonObject
                        {
                            ["type"] = "array",
                            ["description"] =
                                "Memory source files for the new prompt snapshot. When supplied, these replace the default memory-file selection; other system instructions remain.",
                            ["items"] = String(
                                "File path. Relative paths use the agent directory; absolute paths and ~/ paths are accepted."
                            ),
                        },
                        ["model"] = ModelRequest(),
                        ["forceModel"] = ForceModel(),
                    },
                    "agentName",
                    "sessionName"
                )
            ),
            Tool(
                "create_child_session",
                "Create a child Session under the current Session. With taskId, assign or transfer the Task to the child, deliver its full description and any message as one assignment, and start work; the Task's creator is notified when it is completed. Without taskId, message is optional and the child reports by message. With fork, this call returns in two Sessions: here as the parent and in the new child, both continuing from the same context; each result says which one you are.",
                Parameters(
                    new JsonObject
                    {
                        ["runtime"] = String(
                            "Model loop for the new Session: foxwarm (default), claude-code using the installed Claude Code configuration, or the name of an ACP runtime configured on the Main server."
                        ),
                        ["agentName"] = String(
                            "Existing Agent that will own the child. Omit to use this Session's Agent."
                        ),
                        ["taskId"] = String(
                            "Existing Task to assign or transfer to the new Session. The child receives the full Task description and starts work. Completed or cancelled Tasks cannot be assigned."
                        ),
                        ["newAgent"] = new JsonObject
                        {
                            ["type"] = "object",
                            ["description"] = "Create the child in a new temporary Agent instead of an existing one. Accepts the settings of `ctl agent create` (name, rules or rulesFrom, inherit, inheritMemory, copySkills, defaultNode, defaultCwd, displayName, description). Your Agent is recorded as its creator, so your restrictions also apply to it. Its Sessions are archived when its Tasks have ended.",
                        },
                        ["suffix"] = String(
                            "Name for the child. In the same Agent, a child of the main Session is named <agent>/<suffix>, and a child of another Session gets the suffix appended to its parent's ID. In a different Agent, the suffix is that Agent's Session name. A number is added when the ID already exists."
                        ),
                        ["fork"] = new JsonObject
                        {
                            ["type"] = "boolean",
                            ["default"] = false,
                            ["description"] =
                                "Fork this Session: the child receives a copy of the current context and continues from this call, while this Session continues as the parent. The child sees this call, including message, so give the child its part there; without message or taskId the child stays idle until it receives a message. Same Agent only. Defaults to false.",
                        },
                        ["displayName"] = String(
                            "Display name for the new child Session. This does not change its Session ID."
                        ),
                        ["message"] = String(
                            "Optional initial instruction. A forked child reads it from this call and starts work; it can rely on the shared context. With taskId, add only information not already in the Task; a fresh child receives it with the assignment."
                        ),
                        ["currentSessionTurnAction"] = Choice(
                            "Controls the current Session's turn after creation and any initial delivery: continue (default) if you still have work to do, end_turn to end this turn without waiting, or wait for a reply. With fork, it applies only to the parent. Waiting requires taskId or a nonempty message; other incoming activity can also resume the current Session. If any tool in the same batch returns an error, the current Session continues instead of waiting or ending its turn.",
                            "continue",
                            "end_turn",
                            "wait"
                        ),
                        ["node"] = String(
                            "Node for the new child Session. If omitted, a child in this Session's Agent uses this Session's current Node; a child in another Agent uses that Agent's default Node, then the installation default, then master."
                        ),
                        ["cwd"] = String(
                            "Working directory for the new child Session, as an absolute path on its Node. Omit to use the default for its Agent and Node."
                        ),
                        ["model"] = ModelRequest(),
                        ["forceModel"] = ForceModel(),
                    },
                    "suffix"
                )
            ),
            Tool(
                "send_to_session",
                "Send a message to another Session. Self-send is available only from inside ToolScript. Use this to assign work or report results across Sessions. For a completed child report, use currentSessionTurnAction=end_turn; use wait only when you need a later response.",
                Parameters(
                    new JsonObject
                    {
                        ["sessionId"] = String(
                            "Target Session ID. <main> selects this Agent's main Session; <parent> selects this Session's direct parent and requires one to exist. Access is subject to Session permissions."
                        ),
                        ["message"] = String("Message to deliver."),
                        ["currentSessionTurnAction"] = Choice(
                            "Controls the current Session's turn after delivery: continue (default) if you still have work to do, end_turn to end this turn without waiting, or wait for a response. Other incoming activity can also resume a waiting Session. If any tool in the same batch returns an error, the current Session continues instead of waiting or ending its turn.",
                            "continue",
                            "end_turn",
                            "wait"
                        ),
                        ["delivery"] = Choice(
                            "When the target reads the message. now (default): wakes an idle or waiting target; a running target reads it at its next step. no_wake: doesn't start a turn or end a wait; a running target reads it at its next step, otherwise the target reads it the next time something wakes it. when_idle: held while the target is running or waiting, and delivered when it would otherwise go idle; delivered at once to an idle target.",
                            "now",
                            "no_wake",
                            "when_idle"
                        ),
                    },
                    "sessionId",
                    "message"
                )
            ),
            Tool(
                "refresh_session_snapshot",
                "Rebuild a session's prompt snapshot now, applying changes to memory, inheritance or available skills without waiting for an automatic refresh. It replaces the start of the session's context, so the next request can't use the prompt cache and processes the whole context again, which is slow and expensive in a long session.",
                Parameters(
                    new JsonObject
                    {
                        ["sessionId"] = String(
                            "Session to refresh now, even if it has been inactive for more than an hour. Defaults to this session."
                        ),
                    }
                )
            ),
            TaskDefinition(),
        ];
}
