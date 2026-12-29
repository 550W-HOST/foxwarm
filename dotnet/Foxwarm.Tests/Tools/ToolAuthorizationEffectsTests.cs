using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed partial class ToolAuthorizationEffectsTests
{
    private static ResponsesClientOptions Options =>
        new(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 713);

    private static JsonObject Obj(string value) => JsonNode.Parse(value)!.AsObject();

    private static async Task Seed(string root, JsonObject? isolation = null)
    {
        var data = Path.Combine(root, "data");
        Directory.CreateDirectory(Path.Combine(data, "state"));
        await File.WriteAllTextAsync(
            Path.Combine(data, "state", "agents.json"),
            new JsonObject
            {
                ["version"] = 2,
                ["agents"] = new JsonArray("alpha", "beta"),
                ["metadata"] = new JsonObject { ["alpha"] = isolation ?? new() },
            }.ToJsonString()
        );
        foreach (var agent in new[] { "alpha", "beta" })
            Directory.CreateDirectory(Path.Combine(root, "workspace", "agents", agent, "memory"));
        using var catalog = new SessionCatalog(data);
        catalog.Initialize();
        foreach (
            var (id, agent, parent, aliases) in new[]
            {
                ("opaque", "alpha", (string?)null, new[] { "self" }),
                ("direct", "alpha", "opaque", new[] { "kid" }),
                ("foreign", "beta", (string?)null, new[] { "outside" }),
            }
        )
        {
            await SessionCatalogMigrationTests.Authority(data, id);
            var file = Path.Combine(data, "state", "sessions", id + ".json");
            var state = JsonNode.Parse(await File.ReadAllTextAsync(file))!.AsObject();
            state["agent"] = agent;
            await File.WriteAllTextAsync(file, state.ToJsonString());
            catalog.Upsert([SessionCatalogTests.Row(id, 0, parent, agent, aliases)]);
        }
    }

    private static SessionManager Manager(string root) =>
        new(
            Path.Combine(root, "data"),
            Path.Combine(root, "workspace"),
            Options,
            HostModels.ForTest(Options)
        );

    private static async Task Policy(SessionManager manager, string text) =>
        await manager.Authorization.InstallAsync(
            Encoding.UTF8.GetBytes(text),
            CancellationToken.None
        );

    private static (
        SessionToolExecutor Tools,
        WorkspaceTools Files,
        Foxwarm.McpClient Mcp,
        ToolRegistry Registry
    ) Executor(
        SessionManager manager,
        SessionOwner owner,
        string root,
        IEnumerable<JsonNode?>? extra = null
    )
    {
        var files = new WorkspaceTools(
            Path.Combine(root, "workspace", "agents", owner.Agent),
            new PendingWriteRefs(),
            owner.Id,
            owner.Agent
        );
        var definitions = WorkspaceTools.Definitions();
        foreach (var definition in AgentToolDefinitions.Definitions())
            definitions.Add(definition.DeepClone());
        foreach (var definition in ObservationToolDefinitions.Definitions())
            definitions.Add(definition.DeepClone());
        foreach (var definition in KnowledgeToolDefinitions.Definitions())
            definitions.Add(definition.DeepClone());
        foreach (var definition in UnifiedToolDefinitions.All())
            definitions.Add(definition?.DeepClone());
        definitions.Add(ToolAuthorizationToolDefinition.Definition());
        definitions.Add(ToolAuthorizationToolDefinition.ExplainDefinition());
        foreach (var definition in LocalExecManager.Definitions())
            definitions.Add(definition?.DeepClone());
        definitions.Add(ArchiveRecallTool.Definition());
        foreach (var definition in ToolScriptToolDefinitions.Definitions())
            definitions.Add(definition?.DeepClone());
        foreach (var definition in FileDeliveryDefinitions.Definitions())
            definitions.Add(definition?.DeepClone());
        definitions.Add(CompactToolDefinition.Definition());
        foreach (var definition in extra ?? [])
            definitions.Add(definition?.DeepClone());
        foreach (var definition in SessionSettingsDefinitions.Definitions())
            definitions.Add(definition?.DeepClone());
        var mcp = new Foxwarm.McpClient(Foxwarm.Net.EgressPolicy.Unguarded, Path.Combine(root, "data"));
        var registry = SessionToolExecutor.CreateRegistry(
            definitions,
            mcp,
            _ => Path.Combine(root, "workspace", "agents", owner.Agent)
        );
        var tools = new SessionToolExecutor(files, owner, manager, registry);
        tools.BeginTurn();
        return (tools, files, mcp, registry);
    }

    private static async Task<JsonObject> Call(
        SessionToolExecutor tools,
        string name,
        JsonObject args
    ) =>
        (
            await tools.ExecuteAsync(
                new JsonObject
                {
                    ["id"] = Guid.NewGuid().ToString("N"),
                    ["name"] = name,
                    ["args"] = args,
                },
                CancellationToken.None
            )
        )!.AsObject();

    private static string? Error(JsonObject response) =>
        response.FailureIdentity();

    [Fact]
    public async Task Required_session_targets_are_checked_before_policy_without_dispatching()
    {
        using var temp = new TempDirectory();
        await Seed(temp.Path);
        await using var manager = Manager(temp.Path);
        await manager.LoadAsync();
        var owner = await manager.RequiredAsync("opaque");
        var execution = Executor(manager, owner, temp.Path);
        await using var mcp = execution.Mcp;
        await Policy(manager, "version: 1\nrules:\n- {id: deny-all, action: deny}\n");
        foreach (var args in new[] { "{}", "{\"sessionId\":42}", "{\"sessionId\":\" \"}" })
        {
            var call = Obj(args);
            call["message"] = "hello";
            var invalid = await Call(execution.Tools, "send_to_session", call);
            Assert.Contains("sessionId", invalid.FailureMessage());
            Assert.NotEqual("tool_authorization_denied", Error(invalid));
        }
        var denied = await Call(execution.Tools, "send_to_session", Obj("""{"sessionId":"direct","message":"hello"}"""));
        Assert.Equal("tool_authorization_denied", Error(denied));
        Assert.Equal("tool_authorization_denied", Error(await Call(execution.Tools, "session", Obj("""{"action":"status"}"""))));
    }

    [Fact]
    public async Task Physical_paths_from_real_resolvers_cover_contentRef_every_new_destination_patch_all_headers_and_default_schema_projection()
    {
        using var temp = new TempDirectory();
        await Seed(temp.Path);
        await using var manager = Manager(temp.Path);
        await manager.LoadAsync();
        var owner = await manager.RequiredAsync("opaque");
        var execution = Executor(manager, owner, temp.Path);
        await using var mcp = execution.Mcp;
        var own = Path.Combine(temp.Path, "workspace", "agents", "alpha");
        Directory.CreateDirectory(Path.Combine(own, "allowed"));
        Directory.CreateDirectory(Path.Combine(own, "forbidden"));
        await File.WriteAllTextAsync(Path.Combine(own, "allowed", "exists"), "old");
        await File.WriteAllTextAsync(Path.Combine(own, "forbidden", "second"), "untouched");
        await Policy(
            manager,
            "version: 1\nrules:\n- id: exec\n  action: deny\n  match: {tool: {source: node, name: exec}}\n- id: paths\n  action: deny\n  match: {tool: {source: node, name: [write, edit, apply_patch]}, path: {anyNotWithin: '${agent.dir}/allowed'}}"
        );
        var definitions = manager.ModelDefinitions(owner);
        Assert.Contains(definitions, node => node?["name"]?.GetValue<string>() == "exec");
        Assert.Contains(definitions, node => node?["name"]?.GetValue<string>() == "write");
        Assert.Contains(definitions, node => node?["name"]?.GetValue<string>() == "ctl");
        Assert.DoesNotContain(
            definitions,
            node => node?["name"]?.GetValue<string>() == "set_config"
        );
        var refused = await Call(
            execution.Tools,
            "write",
            Obj("""{"filePath":"allowed/exists","content":"new"}""")
        );
        var reference = Regex
            .Match(
                refused.FailureMessage()!,
                "contentRef: \"(write_[a-f0-9]+)\""
            )
            .Groups[1]
            .Value;
        Assert.NotEmpty(reference);
        var denied = await Call(
            execution.Tools,
            "ctl",
            CtlTestArgs.Unified(new JsonObject
            {
                ["source"] = "node",
                ["name"] = "write",
                ["nodeId"] = "master",
                ["args"] = new JsonObject
                {
                    ["filePath"] = "forbidden/new",
                    ["contentRef"] = reference,
                    ["overwrite"] = true,
                },
            })
        );
        Assert.Equal("tool_authorization_denied", Error(denied));
        Assert.False(File.Exists(Path.Combine(own, "forbidden", "new")));
        var reused = await Call(
            execution.Tools,
            "write",
            new JsonObject
            {
                ["filePath"] = "allowed/new",
                ["contentRef"] = reference,
                ["overwrite"] = true,
            }
        );
        Assert.Null(Error(reused));
        Assert.Equal("new", await File.ReadAllTextAsync(Path.Combine(own, "allowed", "new")));
        var patch =
            "*** Begin Patch\n*** Update File: allowed/exists\n@@\n-old\n+changed\n*** Update File: forbidden/second\n@@\n-untouched\n+changed\n*** End Patch";
        Assert.Equal(
            "tool_authorization_denied",
            Error(await Call(execution.Tools, "edit", new JsonObject { ["apply_patch"] = patch }))
        );
        Assert.Equal("old", await File.ReadAllTextAsync(Path.Combine(own, "allowed", "exists")));
        Assert.Equal(
            "untouched",
            await File.ReadAllTextAsync(Path.Combine(own, "forbidden", "second"))
        );
        var literal = await Call(
            execution.Tools,
            "write",
            Obj("""{"filePath":"~/literal","content":"x","createDirs":true}""")
        );
        Assert.Equal("tool_authorization_denied", Error(literal));
        var search = await Call(
            execution.Tools,
            "ctl",
            CtlTestArgs.Search(Obj("""{"sources":["node"],"query":"exec"}"""))
        );
        Assert.DoesNotContain("node:master/exec", search["output"]!.GetValue<string>());
        var overrideSchema = new JsonArray(new JsonObject { ["name"] = "exec" });
        Assert.True(
            JsonNode.DeepEquals(overrideSchema, manager.ModelDefinitions(owner, overrideSchema))
        );
        Assert.False(execution.Tools.PolicyUnavailable);
    }

    [Fact]
    public async Task Setter_requires_current_concrete_setter_and_read_permissions_captures_exact_bytes_preserves_failed_replacement_and_invalidates_cache()
    {
        using var temp = new TempDirectory();
        await Seed(temp.Path);
        await using var manager = Manager(temp.Path);
        await manager.LoadAsync();
        var owner = await manager.RequiredAsync("opaque");
        var execution = Executor(manager, owner, temp.Path);
        await using var mcp = execution.Mcp;
        var own = Path.Combine(temp.Path, "workspace", "agents", "alpha");
        var candidate = Path.Combine(own, "candidate.yaml");
        var target = Path.Combine(temp.Path, "data", "state", "tool-authorization.yaml");
        var bytes = Encoding.UTF8.GetBytes(
            "# retained comment\r\nversion: 1\r\ndefaultAction: deny\r\n"
        );
        await File.WriteAllBytesAsync(candidate, bytes);
        await Policy(
            manager,
            "version: 1\nrules: [{id: read, action: deny, match: {tool: {source: node, name: read}}}]"
        );
        var original = await File.ReadAllBytesAsync(target);
        var denied = await Call(
            execution.Tools,
            "set_config",
            Obj("""{"target":"tool-rules","filePath":"candidate.yaml"}""")
        );
        Assert.Equal("tool_authorization_denied", Error(denied));
        Assert.Equal(original, await File.ReadAllBytesAsync(target));
        await Policy(manager, "version: 1");
        original = await File.ReadAllBytesAsync(target);
        manager.Authorization.InstallBoundary = stage =>
        {
            if (stage == "before-rename")
                throw new IOException("synthetic rename boundary fault");
        };
        Assert.NotNull(
            Error(
                await Call(
                    execution.Tools,
                    "set_config",
                    Obj("""{"target":"tool-rules","filePath":"candidate.yaml"}""")
                )
            )
        );
        Assert.Equal(original, await File.ReadAllBytesAsync(target));
        Assert.Empty(
            Directory.GetFiles(Path.GetDirectoryName(target)!, Path.GetFileName(target) + ".tmp-*")
        );
        manager.Authorization.InstallBoundary = stage =>
        {
            if (stage == "captured")
                File.WriteAllText(candidate, "invalid later candidate");
        };
        Assert.Null(
            Error(
                await Call(
                    execution.Tools,
                    "set_config",
                    Obj("""{"target":"tool-rules","filePath":"candidate.yaml"}""")
                )
            )
        );
        Assert.Equal(bytes, await File.ReadAllBytesAsync(target));
        if (!OperatingSystem.IsWindows())
            Assert.Equal(
                UnixFileMode.UserRead | UnixFileMode.UserWrite,
                File.GetUnixFileMode(target)
            );
        Assert.Equal(
            "tool_authorization_denied",
            Error(
                await Call(
                    execution.Tools,
                    "write",
                    Obj("""{"filePath":"after","content":"denied"}""")
                )
            )
        );
        Assert.False(File.Exists(Path.Combine(own, "after")));
        manager.Authorization.InstallBoundary = null;
        await Policy(manager, "version: 1");
        await File.WriteAllTextAsync(candidate, "version: 1\nrules: null");
        original = await File.ReadAllBytesAsync(target);
        Assert.NotNull(
            Error(
                await Call(
                    execution.Tools,
                    "set_config",
                    Obj("""{"target":"tool-rules","filePath":"candidate.yaml"}""")
                )
            )
        );
        Assert.Equal(original, await File.ReadAllBytesAsync(target));
        Assert.False(execution.Tools.PolicyUnavailable);
        File.CreateSymbolicLink(Path.Combine(own, "link"), candidate);
        Assert.NotNull(
            Error(
                await Call(
                    execution.Tools,
                    "set_config",
                    Obj("""{"target":"tool-rules","filePath":"link"}""")
                )
            )
        );
        Assert.Equal(original, await File.ReadAllBytesAsync(target));
    }
}
