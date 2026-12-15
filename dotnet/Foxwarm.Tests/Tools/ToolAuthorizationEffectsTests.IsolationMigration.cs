using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed partial class ToolAuthorizationEffectsTests
{
    private const string MigrationIsolation = """
        {"isolated":true,"isolatedNode":"bound-node","toolRules":[
          {"effect":"deny","source":"builtin","tool":"image_crop"},
          {"effect":"allow","source":"mcp","server":"srv","tool":"tool1"},
          {"effect":"allow","source":"builtin","tool":"create_session"},
          {"effect":"allow","source":"builtin","tool":"send_to_channel"},
          {"effect":"allow","source":"node","node":"master","tool":"exec"},
          {"effect":"allow","source":"node","node":"elsewhere","tool":"read"}
        ]}
        """;

    private static async Task<bool> Permits(
        SessionManager manager,
        SessionOwner owner,
        WorkspaceTools files,
        string source,
        string name,
        string args,
        string node = "master",
        string? server = null
    )
    {
        try
        {
            await manager.AuthorizeToolAsync(
                owner,
                new ResolvedTool(name, source, name, Obj(args), server, node),
                files,
                CancellationToken.None
            );
            return true;
        }
        catch (ToolAuthorizationDeniedException)
        {
            return false;
        }
    }

    // Calls whose legacy decision is made at authorization time; handler-local limits are
    // checked separately against the generated layer.
    private static readonly (
        string Source,
        string Name,
        string Args,
        string Node,
        string? Server,
        bool Allowed
    )[] ParityCalls =
    [
        ("node", "read", """{"filePath":"a.txt"}""", "bound-node", null, true),
        ("node", "exec", """{"command":"ls"}""", "bound-node", null, true),
        ("node", "exec", """{"command":"ls"}""", "master", null, false),
        ("node", "read", """{"filePath":"a.txt"}""", "elsewhere", null, false),
        ("builtin", "create_session", "{}", "master", null, false),
        ("builtin", "list_agents", "{}", "master", null, false),
        ("builtin", "task", """{"action":"list"}""", "master", null, false),
        // Self-scoped: the translated legacy deny no longer applies (self exemption).
        ("builtin", "image_crop", "{}", "master", null, true),
        ("builtin", "explain_tool_authorization", "{}", "master", null, false),
        ("builtin", "node", """{"action":"select","nodeId":"bound-node"}""", "master", null, false),
        ("mcp", "tool1", "{}", "master", "srv", true),
        ("mcp", "tool2", "{}", "master", "srv", false),
        ("mcp", "tool1", "{}", "master", "other", false),
        ("builtin", "session", "{}", "master", null, true),
        ("builtin", "session", """{"action":"status"}""", "master", null, true),
        ("builtin", "session", """{"action":"list"}""", "master", null, false),
        ("builtin", "skill", """{"action":"list"}""", "master", null, true),
        (
            "builtin",
            "skill",
            """{"action":"load","skillName":"x","agentName":"alpha"}""",
            "master",
            null,
            true
        ),
        ("builtin", "skill", """{"action":"list","agentName":"beta"}""", "master", null, false),
        ("builtin", "recall", """{"sessionId":"kid"}""", "master", null, true),
        ("builtin", "recall", """{"sessionId":"outside"}""", "master", null, false),
        (
            "builtin",
            "recall",
            """{"vector_query":"x","scope":"current-session"}""",
            "master",
            null,
            true
        ),
        // Cross-Agent semantic search: another Agent, every Agent, or another Agent's Session.
        (
            "builtin",
            "recall",
            """{"vector_query":"x","agentName":"beta"}""",
            "master",
            null,
            false
        ),
        ("builtin", "recall", """{"vector_query":"x","agentName":"*"}""", "master", null, false),
        (
            "builtin",
            "recall",
            """{"vector_query":"x","sessionId":"outside"}""",
            "master",
            null,
            false
        ),
        (
            "builtin",
            "send_to_session",
            """{"sessionId":"kid","message":"x"}""",
            "master",
            null,
            true
        ),
        ("builtin", "wait", "{}", "master", null, true),
        ("builtin", "ask_user", "{}", "master", null, true),
        ("builtin", "continue_script", "{}", "master", null, true),
    ];

    private static async Task AssertParity(SessionManager manager, string root, string label)
    {
        var owner = await manager.RequiredAsync("opaque");
        var execution = Executor(manager, owner, root);
        await using var mcp = execution.Mcp;
        foreach (var call in ParityCalls)
            Assert.True(
                call.Allowed
                    == await Permits(
                        manager,
                        owner,
                        execution.Files,
                        call.Source,
                        call.Name,
                        call.Args,
                        call.Node,
                        call.Server
                    ),
                $"{label}: {call.Source}:{call.Name} {call.Args} on {call.Node} should be {(call.Allowed ? "allowed" : "denied")}."
            );

        // Timers decide their new-Session target in the handler, against create_session policy.
        var timers = TimerExecutor(manager, owner, root);
        await using var timerMcp = timers.Mcp;
        async Task<bool> Timer(string name, JsonObject args) =>
            Error(await Call(timers.Tools, name, args)) is null;
        Assert.True(await Timer("create_timer", FreshTimer("alpha")), $"{label}: own-Agent timer");
        Assert.True(await Timer("create_timer", FreshTimer()), $"{label}: default-Agent timer");
        Assert.False(
            await Timer("create_timer", FreshTimer("beta")),
            $"{label}: other-Agent timer"
        );
        var plain = await Call(
            timers.Tools,
            "create_timer",
            Obj("""{"afterSeconds":3600,"message":"x"}""")
        );
        Assert.Null(Error(plain));
        var id = SessionWait.Text(plain["timer"]!["id"])!;
        Assert.True(
            await Timer("update_timer", new JsonObject { ["timerId"] = id, ["message"] = "y" }),
            $"{label}: plain update"
        );
        Assert.True(
            await Timer(
                "update_timer",
                new JsonObject
                {
                    ["timerId"] = id,
                    ["newSession"] = true,
                    ["agentName"] = "alpha",
                }
            ),
            $"{label}: update to an own-Agent new Session"
        );
        Assert.False(
            await Timer(
                "update_timer",
                new JsonObject
                {
                    ["timerId"] = id,
                    ["newSession"] = true,
                    ["agentName"] = "beta",
                }
            ),
            $"{label}: update to another Agent"
        );
    }
}
