using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tests.Hosted;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

// The plan read (`GET /api/sessions/{id}/plan`): a Session's `plans/<id>.json` in its Agent's
// files, written by the Session's own tools, over Agent folders and over the hosted Agent store.
public sealed class SessionPlanTests
{
    // A synthetic plan: five steps in two groups, one attached step, and the legacy fields a
    // newer reader drops.
    internal static string Plan(string title = "Add a duration formatter") =>
        new JsonObject
        {
            ["schema"] = "foxwarm.plan/1",
            ["rev"] = 7,
            ["updatedAt"] = "2026-01-02T03:04:05Z",
            ["title"] = title,
            ["status"] = "waiting",
            ["summary"] = "Waiting for the design review",
            ["groups"] = new JsonArray(
                new JsonObject { ["id"] = "g1", ["label"] = "Design", ["nodes"] = new JsonArray("draft", "review") },
                new JsonObject { ["id"] = "g2", ["label"] = "Build", ["nodes"] = new JsonArray("build", "finish") }
            ),
            ["nodes"] = new JsonArray(
                new JsonObject
                {
                    ["id"] = "draft",
                    ["label"] = "Draft",
                    ["status"] = "invalidated",
                    ["round"] = 2,
                    ["kind"] = "step",
                    ["sessionId"] = "main/worker",
                    ["taskId"] = "task_legacy",
                    ["startedAt"] = "2026-01-02T03:00:00Z",
                    ["finishedAt"] = "2026-01-02T03:01:00Z",
                    ["outputs"] = new JsonArray(
                        new JsonObject { ["key"] = "doc", ["label"] = "Design", ["format"] = "markdown", ["value"] = "# Design\nTwo functions." }
                    ),
                    ["history"] = new JsonArray(
                        new JsonObject { ["at"] = "2026-01-02T03:00:00Z", ["round"] = 1, ["event"] = "changes-requested", ["by"] = "user", ["text"] = "Cover hours" }
                    ),
                    ["futureField"] = "dropped",
                },
                new JsonObject
                {
                    ["id"] = "review",
                    ["label"] = "Review",
                    ["kind"] = "review",
                    ["status"] = "waiting",
                    ["questionId"] = "q-example",
                    ["approval"] = new JsonObject { ["status"] = "pending" },
                },
                new JsonObject { ["id"] = "build", ["label"] = "Build", ["status"] = "pending", ["note"] = "Waiting for review" },
                new JsonObject { ["id"] = "build~deploy", ["label"] = "Deploy", ["parent"] = "build", ["status"] = "pending" },
                new JsonObject { ["id"] = "finish", ["label"] = "Finish", ["kind"] = "end", ["status"] = "done" }
            ),
            ["edges"] = new JsonArray(new JsonObject { ["from"] = "draft", ["to"] = "review" }),
            ["log"] = new JsonArray(
                Enumerable.Range(0, 60).Select(index => (JsonNode?)new JsonObject { ["at"] = "2026-01-02T03:00:00Z", ["text"] = "entry " + index }).ToArray()
            ),
        }.ToJsonString();

    private static JsonObject Write(string path, string content) =>
        new()
        {
            ["command"] = "tool call node:@agent/write --args @a",
            ["values"] = new JsonObject
            {
                ["a"] = new JsonObject { ["filePath"] = path, ["content"] = content, ["createDirs"] = true, ["overwrite"] = true },
            },
        };

    private static async Task<string> Code(Func<Task> read)
    {
        var error = await Assert.ThrowsAnyAsync<Exception>(read);
        return error switch
        {
            SessionPlanException plan => plan.Code,
            SessionListQueryException list => list.Code,
            _ => throw error,
        };
    }

    // The same calls over Agent folders (file mode) and the Agent store (hosted).
    private static async Task ReadsWhatTheSessionWrote(HostedCapabilityProfileTests.Fixture f)
    {
        var manager = f.Manager;
        var topic = f.Owner;
        Assert.Equal("PLAN_NOT_FOUND", await Code(() => manager.PlanViewAsync(topic.Id, null)));

        Assert.Null((await f.Call("ctl", Write(SessionManager.PlanPath(topic.Id), Plan()))).FailureMessage());
        var view = await manager.PlanViewAsync(topic.Id, null);
        Assert.Equal(2, view["version"]!.GetValue<int>());
        Assert.Equal(topic.Id, view["sessionId"]!.GetValue<string>());
        var plan = view["plan"]!.AsObject();
        Assert.Equal(7, plan["rev"]!.GetValue<int>());
        Assert.Equal("2026-01-02T03:04:05Z", plan["updatedAt"]!.GetValue<string>());
        Assert.Equal("Add a duration formatter", plan["title"]!.GetValue<string>());
        Assert.Equal("waiting", plan["status"]!.GetValue<string>());
        Assert.Equal("Waiting for the design review", plan["summary"]!.GetValue<string>());
        Assert.False(plan.ContainsKey("schema") || plan.ContainsKey("log") || plan.ContainsKey("edges"));
        var groups = plan["groups"]!.AsArray();
        Assert.Equal(2, groups.Count);
        Assert.Equal("g1", groups[0]!["id"]!.GetValue<string>());
        Assert.Equal("Design", groups[0]!["label"]!.GetValue<string>());
        Assert.Equal(["draft", "review"], groups[0]!["nodes"]!.AsArray().Select(item => item!.GetValue<string>()));
        var nodes = plan["nodes"]!.AsArray().Select(node => node!.AsObject()).ToArray();
        Assert.Equal(5, nodes.Length);
        Assert.Equal("pending", nodes[0]["status"]!.GetValue<string>());
        Assert.Equal(0, nodes[0]["taskCount"]!.GetValue<int>());
        Assert.Equal(0, nodes[0]["activeTaskCount"]!.GetValue<int>());
        Assert.All(
            new[] { "outputs", "history", "round", "approval", "kind", "sessionId", "taskId", "startedAt", "finishedAt", "futureField" },
            key => Assert.False(nodes[0].ContainsKey(key), key)
        );
        Assert.Equal("waiting", nodes[1]["status"]!.GetValue<string>());
        Assert.Equal("q-example", nodes[1]["questionId"]!.GetValue<string>());
        Assert.False(nodes[1].ContainsKey("kind") || nodes[1].ContainsKey("approval"));
        Assert.Equal("Waiting for review", nodes[2]["note"]!.GetValue<string>());
        Assert.Equal("build", nodes[3]["parent"]!.GetValue<string>());
        Assert.Equal("done", nodes[4]["status"]!.GetValue<string>());
        Assert.False(nodes[4].ContainsKey("kind"));

        var node = await manager.PlanViewAsync(topic.Id, "draft");
        Assert.Equal(2, node["version"]!.GetValue<int>());
        Assert.Equal(7, node["rev"]!.GetValue<int>());
        Assert.Equal("2026-01-02T03:04:05Z", node["updatedAt"]!.GetValue<string>());
        Assert.Equal("draft", node["node"]!["id"]!.GetValue<string>());
        Assert.Equal("pending", node["node"]!["status"]!.GetValue<string>());
        Assert.False(node["node"]!.AsObject().ContainsKey("outputs"));
        Assert.Empty(node["tasks"]!.AsArray());
        Assert.Equal("PLAN_NODE_NOT_FOUND", await Code(() => manager.PlanViewAsync(topic.Id, "missing")));

        // A child in another Agent: its ID keeps its '/' as a directory, and its plan is in its
        // own Agent's files; each Session reads only its own plan.
        await manager.CreateAgentAsync("guest", createMainSession: false);
        var created = await f.Call("create_child_session", new JsonObject { ["agentName"] = "guest", ["suffix"] = "worker" });
        Assert.Null(created.FailureMessage());
        var child = created["sessionId"]!.GetValue<string>();
        Assert.Contains('/', child);
        Assert.Equal("PLAN_NOT_FOUND", await Code(() => manager.PlanViewAsync(child, null)));
        async Task Store(string agent, string content) =>
            await manager.FolderFiles.WriteAsync(agent, SessionManager.PlanPath(child), Encoding.UTF8.GetBytes(content), null, default);
        await Store(topic.Agent, Plan("Wrong Agent"));
        Assert.Equal("PLAN_NOT_FOUND", await Code(() => manager.PlanViewAsync(child, null)));
        await Store("guest", Plan("Child plan"));
        Assert.Equal("Child plan", (await manager.PlanViewAsync(child, null))["plan"]!["title"]!.GetValue<string>());
        Assert.Equal("Add a duration formatter", (await manager.PlanViewAsync(topic.Id, null))["plan"]!["title"]!.GetValue<string>());

        // A document that isn't a plan is reported, not shown.
        await Store("guest", "not json");
        Assert.Equal("PLAN_INVALID", await Code(() => manager.PlanViewAsync(child, null)));
        await Store("guest", "{\"schema\":\"other/1\",\"nodes\":[]}");
        Assert.Equal("PLAN_INVALID", await Code(() => manager.PlanViewAsync(child, null)));

        // Unknown statuses normalize; a document without groups reads with an empty list.
        var legacy = new JsonObject
        {
            ["schema"] = "foxwarm.plan/1",
            ["rev"] = 1,
            ["updatedAt"] = "2026-01-02T03:04:05Z",
            ["title"] = "Legacy",
            ["status"] = "unexpected",
            ["nodes"] = new JsonArray(new JsonObject { ["id"] = "a", ["label"] = "A", ["status"] = "invalidated", ["round"] = 1, ["kind"] = "step" }),
        }.ToJsonString();
        await manager.FolderFiles.WriteAsync(topic.Agent, SessionManager.PlanPath(topic.Id), Encoding.UTF8.GetBytes(legacy), null, default);
        var legacyView = await manager.PlanViewAsync(topic.Id, null);
        Assert.Equal("running", legacyView["plan"]!["status"]!.GetValue<string>());
        Assert.Empty(legacyView["plan"]!["groups"]!.AsArray());
        Assert.Equal("pending", legacyView["plan"]!["nodes"]![0]!["status"]!.GetValue<string>());
        Assert.False(legacyView["plan"]!["nodes"]![0]!.AsObject().ContainsKey("round"));
        await manager.FolderFiles.WriteAsync(topic.Agent, SessionManager.PlanPath(topic.Id), Encoding.UTF8.GetBytes(Plan()), null, default);

        Assert.Equal("SESSION_NOT_FOUND", await Code(() => manager.PlanViewAsync("missing-session", null)));
    }

    private static async Task TasksAttachedToSteps(HostedCapabilityProfileTests.Fixture f)
    {
        var manager = f.Manager;
        var topic = f.Owner;
        var other = await manager.CreateNamedAsync("main", "other", null, null);
        await manager.FolderFiles.WriteAsync(
            topic.Agent,
            SessionManager.PlanPath(topic.Id),
            Encoding.UTF8.GetBytes(Plan()),
            null,
            default
        );
        async Task<string> Create(string actor, string title, string? planStep, string? owner = null)
        {
            var args = new JsonObject { ["action"] = "create", ["title"] = title };
            if (planStep is not null)
                args["planStep"] = planStep;
            if (owner is not null)
                args["ownerSessionId"] = owner;
            var result = await manager.Tasks.ExecuteAsync(args, actor);
            return result.Payload["task"]!["id"]!.GetValue<string>();
        }
        var first = await Create(topic.Id, "Build first", "build");
        await Task.Delay(5);
        var second = await Create(topic.Id, "Build second", "build", topic.Id);
        await Task.Delay(5);
        var cancelled = await Create(topic.Id, "Build cancelled", "build");
        await Task.Delay(5);
        await Create(other.Id, "Other session build", "build");
        await Create(topic.Id, "Missing step", "missing");
        var draft = await Create(topic.Id, "Draft task", "draft");

        var longResult = new string('x', 2500);
        await manager.Tasks.ExecuteAsync(
            new JsonObject { ["action"] = "complete", ["taskId"] = second, ["result"] = longResult },
            topic.Id
        );
        await manager.Tasks.ExecuteAsync(
            new JsonObject { ["action"] = "cancel", ["taskId"] = cancelled },
            topic.Id
        );

        var view = await manager.PlanViewAsync(topic.Id, null);
        var nodes = view["plan"]!["nodes"]!.AsArray()
            .Select(node => node!.AsObject())
            .ToDictionary(node => node["id"]!.GetValue<string>());
        Assert.Equal(2, nodes["build"]["taskCount"]!.GetValue<int>());
        Assert.Equal(1, nodes["build"]["activeTaskCount"]!.GetValue<int>());
        Assert.Equal(1, nodes["draft"]["taskCount"]!.GetValue<int>());
        Assert.Equal(1, nodes["draft"]["activeTaskCount"]!.GetValue<int>());
        Assert.Equal(0, nodes["review"]["taskCount"]!.GetValue<int>());
        Assert.Equal(0, nodes["review"]["activeTaskCount"]!.GetValue<int>());

        var node = await manager.PlanViewAsync(topic.Id, "build");
        Assert.Equal(2, node["node"]!["taskCount"]!.GetValue<int>());
        Assert.Equal(1, node["node"]!["activeTaskCount"]!.GetValue<int>());
        var tasks = node["tasks"]!.AsArray().Select(task => task!.AsObject()).ToArray();
        Assert.Equal([first, second, cancelled], tasks.Select(task => task["id"]!.GetValue<string>()));
        Assert.Equal("open", tasks[0]["status"]!.GetValue<string>());
        Assert.Equal("completed", tasks[1]["status"]!.GetValue<string>());
        Assert.Equal("cancelled", tasks[2]["status"]!.GetValue<string>());
        Assert.Equal(new string('x', 1999) + "…", tasks[1]["result"]!.GetValue<string>());
        Assert.Null(tasks[0]["ownerSessionId"]);
        Assert.Equal(topic.Id, tasks[1]["ownerSessionId"]!.GetValue<string>());
        Assert.All(
            new[] { "id", "title", "status", "ownerSessionId", "result", "createdAt", "updatedAt", "completedAt", "cancelledAt" },
            field => Assert.True(tasks[0].ContainsKey(field), field)
        );
        Assert.Null(tasks[0]["completedAt"]);
        Assert.Null(tasks[2]["result"]);

        var draftNode = await manager.PlanViewAsync(topic.Id, "draft");
        Assert.Equal(draft, Assert.Single(draftNode["tasks"]!.AsArray())!["id"]!.GetValue<string>());
        Assert.Empty((await manager.PlanViewAsync(topic.Id, "review"))["tasks"]!.AsArray());

        // A node lists its newest 20 Tasks in creation order.
        for (var index = 0; index < 22; index++)
        {
            await Create(topic.Id, $"Deploy {index}", "build~deploy");
            await Task.Delay(5);
        }
        var deploy = await manager.PlanViewAsync(topic.Id, "build~deploy");
        var deployTasks = deploy["tasks"]!.AsArray().Select(task => task!["title"]!.GetValue<string>()).ToArray();
        Assert.Equal(20, deployTasks.Length);
        Assert.Equal("Deploy 2", deployTasks[0]);
        Assert.Equal("Deploy 21", deployTasks[^1]);
    }

    [Fact]
    public async Task Plan_counts_and_node_tasks_over_Agent_folders()
    {
        await using var f = await HostedCapabilityProfileTests.Fixture.Create(RuntimeCapabilities.File);
        await TasksAttachedToSteps(f);
    }

    [Fact]
    [Trait("Backend", "postgres")]
    public async Task Plan_counts_and_node_tasks_over_the_hosted_store()
    {
        await using var store = await HostedAgentStoreTests.StoreFixture.Create(store: true);
        await TasksAttachedToSteps(store.Inner);
    }

    [Fact]
    public async Task Plan_read_over_Agent_folders()
    {
        await using var f = await HostedCapabilityProfileTests.Fixture.Create(RuntimeCapabilities.File);
        await ReadsWhatTheSessionWrote(f);
    }

    [Fact]
    public async Task A_large_or_special_plan_file_is_invalid_without_being_read()
    {
        await using var f = await HostedCapabilityProfileTests.Fixture.Create(RuntimeCapabilities.File);
        var manager = f.Manager;
        var file = Path.Combine(manager.AgentDirectory(f.Owner.Agent), SessionManager.PlanPath(f.Owner.Id));
        Directory.CreateDirectory(Path.GetDirectoryName(file)!);
        // A sparse 3 GiB file: reading it whole would fail or exhaust memory before the bound applies.
        using (var stream = new FileStream(file, FileMode.Create))
            stream.SetLength(3L << 30);
        Assert.Equal("PLAN_INVALID", await Code(() => manager.PlanViewAsync(f.Owner.Id, null)));
        File.Delete(file);
        Directory.CreateDirectory(file);
        Assert.Equal("PLAN_INVALID", await Code(() => manager.PlanViewAsync(f.Owner.Id, null)));
        Directory.Delete(file);
        if (OperatingSystem.IsLinux())
        {
            // A named pipe is never opened, so the read can't block on it.
            using (var mkfifo = System.Diagnostics.Process.Start("mkfifo", file))
                await mkfifo.WaitForExitAsync();
            var read = Code(() => manager.PlanViewAsync(f.Owner.Id, null));
            Assert.Same(read, await Task.WhenAny(read, Task.Delay(TimeSpan.FromSeconds(10))));
            Assert.Equal("PLAN_INVALID", await read);
            File.Delete(file);
        }
        Assert.Equal("PLAN_NOT_FOUND", await Code(() => manager.PlanViewAsync(f.Owner.Id, null)));
    }

    [Fact]
    [Trait("Backend", "postgres")]
    public async Task Plan_read_over_the_hosted_Agent_store()
    {
        await using var store = await HostedAgentStoreTests.StoreFixture.Create(store: true);
        Assert.NotNull(store.Manager.AgentStore);
        await ReadsWhatTheSessionWrote(store.Inner);
        // The document is a row of the store, not a file under the data root.
        Assert.Contains("Add a duration formatter", await store.Store.ReadTextAsync("main", SessionManager.PlanPath(store.Inner.Owner.Id), default));
    }

    [Fact]
    public async Task Plan_route_returns_the_view_404_without_a_plan_and_rejects_other_queries()
    {
        using var temp = new TempDirectory();
        Directory.CreateDirectory(Path.Combine(temp.Path, "state"));
        var configuration = new ModelConfiguration(HostPaths.ForDataRoot(temp.Path, environment: _ => null));
        var settings = (await HttpServerSettings.CaptureAsync(configuration, temp.Path)) with
        {
            Port = 0,
            BindAddress = "127.0.0.1",
            Address = new("http://127.0.0.1", "", "/", false),
        };
        await using var host = await MainHost.CreateAsync([], configuration, settings);
        await host.StartAsync();
        using var client = new HttpClient { BaseAddress = new Uri(host.App.Urls.Single()), Timeout = TimeSpan.FromSeconds(20) };
        client.DefaultRequestHeaders.Authorization = new("Bearer", settings.Token);
        var id = (await host.Sessions.CreateNamedAsync("main", "topic", null, null)).Id;
        var route = $"/api/sessions/{Uri.EscapeDataString(id)}/plan";

        var missing = await client.GetAsync(route);
        Assert.Equal(HttpStatusCode.NotFound, missing.StatusCode);
        Assert.Equal("PLAN_NOT_FOUND", (await missing.Content.ReadFromJsonAsync<JsonObject>())!["code"]!.GetValue<string>());
        Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync("/api/sessions/missing/plan")).StatusCode);

        var file = Path.Combine(host.Sessions.AgentDirectory("main"), SessionManager.PlanPath(id));
        Directory.CreateDirectory(Path.GetDirectoryName(file)!);
        await File.WriteAllTextAsync(file, Plan());

        var view = (await client.GetFromJsonAsync<JsonObject>(route))!;
        Assert.Equal(2, view["version"]!.GetValue<int>());
        Assert.Equal(5, view["plan"]!["nodes"]!.AsArray().Count);
        Assert.Null(view["plan"]!["nodes"]![0]!["outputs"]);
        var node = (await client.GetFromJsonAsync<JsonObject>(route + "?node=" + Uri.EscapeDataString("build~deploy")))!;
        Assert.Equal(2, node["version"]!.GetValue<int>());
        Assert.Equal("build", node["node"]!["parent"]!.GetValue<string>());
        Assert.Empty(node["tasks"]!.AsArray());
        Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync(route + "?node=missing")).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await client.GetAsync(route + "?depth=2")).StatusCode);

        await File.WriteAllTextAsync(file, "{");
        var invalid = await client.GetAsync(route);
        Assert.Equal((HttpStatusCode)422, invalid.StatusCode);
        Assert.Equal("PLAN_INVALID", (await invalid.Content.ReadFromJsonAsync<JsonObject>())!["code"]!.GetValue<string>());
    }
}
