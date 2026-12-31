using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using ScriptFixture = Foxwarm.Tests.MainToolScriptTests.Fixture;

namespace Foxwarm.Tests;

// Simple mode's backend: the WebUI mode setting and its first-run choice, the topic list, and the
// subtree read behind progress cards and the topic's dock.
public sealed class SimpleModeTests
{
    [Fact]
    [Trait("Backend", "neutral")]
    public async Task Subtree_lists_descendants_with_tasks_and_every_open_request_of_the_subtree()
    {
        await using var f = await ScriptFixture.Create();
        var manager = f.Manager;
        var topic = f.Owner;
        var child = await manager.CreateUserChildAsync("main", "child", topic.Id);
        var grandchild = await manager.CreateUserChildAsync("main", "grandchild", child.Id);
        var unrelated = await manager.CreateNamedAsync("main", "unrelated", null, null);
        foreach (var owner in new[] { child, grandchild, unrelated })
            owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        await manager.Tasks.ExecuteAsUserAsync(
            new JsonObject
            {
                ["action"] = "create",
                ["title"] = "Collect prices",
                ["ownerSessionId"] = child.Id,
                ["notifySession"] = false,
            }
        );
        var question = await Ask(grandchild, "Which colour?");
        await Ask(unrelated, "Not in this topic");
        await Ask(topic, "The topic's own question");
        var approval = await PendingApproval(child);

        var view = await manager.SubtreeViewAsync(topic.Id, 50);
        Assert.Equal(topic.Id, view["sessionId"]!.GetValue<string>());
        Assert.Equal(topic.Id, view["root"]!["id"]!.GetValue<string>());
        var sessions = view["sessions"]!
            .AsArray()
            .Select(row => row!["id"]!.GetValue<string>())
            .ToHashSet();
        Assert.Equal(new HashSet<string> { child.Id, grandchild.Id }, sessions);
        var childRow = view["sessions"]!
            .AsArray()
            .Single(row => row!["id"]!.GetValue<string>() == child.Id)!;
        Assert.Equal("Collect prices", childRow["task"]!["title"]!.GetValue<string>());
        Assert.Equal("active", childRow["task"]!["status"]!.GetValue<string>());
        Assert.Null(
            view["sessions"]!
                .AsArray()
                .Single(row => row!["id"]!.GetValue<string>() == grandchild.Id)!["task"]
        );

        var requests = view["requests"]!
            .AsArray()
            .OfType<JsonObject>()
            .ToDictionary(group => group["sessionId"]!.GetValue<string>());
        Assert.Equal(
            new HashSet<string> { topic.Id, child.Id, grandchild.Id },
            requests.Keys.ToHashSet()
        );
        Assert.Equal(
            question,
            Assert.Single(requests[grandchild.Id]["questions"]!.AsArray())![
                "id"
            ]!.GetValue<string>()
        );
        Assert.Empty(requests[grandchild.Id]["approvals"]!.AsArray());
        Assert.Equal(
            approval,
            Assert.Single(requests[child.Id]["approvals"]!.AsArray())!["id"]!.GetValue<string>()
        );
        Assert.Equal(child.Id, requests[grandchild.Id]["parentSessionId"]!.GetValue<string>());

        // A resolved question leaves the dock.
        await grandchild.Entry.SaveLane.MutateQuestionsAsync(meta =>
            SessionQuestions.Resolve(meta, question, "answered") ? question : null
        );
        var after = await manager.SubtreeViewAsync(topic.Id, 50);
        Assert.DoesNotContain(
            after["requests"]!.AsArray(),
            group => group!["sessionId"]!.GetValue<string>() == grandchild.Id
        );

        // Pages: the descendants after the first window in the same order, the requests on the first only.
        var firstPage = await manager.SubtreeViewAsync(topic.Id, 1);
        var secondPage = await manager.SubtreeViewAsync(topic.Id, 1, 1);
        Assert.True(firstPage["truncated"]!.GetValue<bool>());
        Assert.False(secondPage["truncated"]!.GetValue<bool>());
        Assert.Equal(2, secondPage["total"]!.GetValue<long>());
        Assert.Equal(
            new HashSet<string> { child.Id, grandchild.Id },
            firstPage["sessions"]!
                .AsArray()
                .Concat(secondPage["sessions"]!.AsArray())
                .Select(row => row!["id"]!.GetValue<string>())
                .ToHashSet()
        );
        Assert.NotEmpty(firstPage["requests"]!.AsArray());
        // The first page has every descendant that needs the user, listed or not.
        string[] Listed(JsonObject page) =>
            [.. page["sessions"]!.AsArray().Concat(page["active"]!.AsArray()).Select(row => row!["id"]!.GetValue<string>())];
        Assert.Contains(child.Id, Listed(firstPage));
        Assert.Equal(Listed(firstPage).Length, Listed(firstPage).Distinct().Count());
        Assert.Equal(1, firstPage["activeTotal"]!.GetValue<int>());
        Assert.False(secondPage.ContainsKey("active"));
        Assert.Empty(secondPage["requests"]!.AsArray());
        // A page past the last descendant still reports the total.
        var pastEnd = await manager.SubtreeViewAsync(topic.Id, 1, 5);
        Assert.Empty(pastEnd["sessions"]!.AsArray());
        Assert.Equal(2, pastEnd["total"]!.GetValue<long>());
        Assert.False(pastEnd["truncated"]!.GetValue<bool>());

        // A subtree read from a child covers only that child's subtree.
        var below = await manager.SubtreeViewAsync(child.Id, 50);
        Assert.Equal(
            [grandchild.Id],
            below["sessions"]!.AsArray().Select(row => row!["id"]!.GetValue<string>())
        );
        Assert.DoesNotContain(
            below["requests"]!.AsArray(),
            group => group!["sessionId"]!.GetValue<string>() == topic.Id
        );

        // Topics are the default Agent's top-level Sessions only.
        var topics = (await manager.TopicRowsAsync(20)).Select(row => row["id"]!.GetValue<string>()).ToArray();
        Assert.Contains(topic.Id, topics);
        Assert.Contains(unrelated.Id, topics);
        Assert.DoesNotContain(child.Id, topics);
        Assert.DoesNotContain(grandchild.Id, topics);
    }

    [Fact]
    [Trait("Backend", "neutral")]
    public async Task Task_lookup_prefers_the_attached_task_then_the_newest_owned_one()
    {
        await using var f = await ScriptFixture.Create();
        var owner = await f.Manager.CreateUserChildAsync("main", "worker", f.Owner.Id);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        foreach (var title in new[] { "Older", "Newer" })
        {
            await f.Manager.Tasks.ExecuteAsUserAsync(
                new JsonObject
                {
                    ["action"] = "create",
                    ["title"] = title,
                    ["ownerSessionId"] = owner.Id,
                    ["notifySession"] = false,
                }
            );
            await Task.Delay(5);
        }
        var tasks = await f.Manager.Tasks.SessionTasksAsync([owner.Id, f.Owner.Id, "missing"]);
        Assert.Equal("Newer", tasks[owner.Id]["title"]!.GetValue<string>());
        Assert.False(tasks.ContainsKey(f.Owner.Id));
        Assert.False(tasks.ContainsKey("missing"));
    }

    [Fact]
    public async Task Mode_setting_defaults_to_full_and_first_run_asks_once()
    {
        using var temp = new TempDirectory();
        Directory.CreateDirectory(Path.Combine(temp.Path, "state"));
        var configuration = new ModelConfiguration(
            HostPaths.ForDataRoot(temp.Path, environment: _ => null)
        );
        var settings = (await HttpServerSettings.CaptureAsync(configuration, temp.Path)) with
        {
            Port = 0,
            BindAddress = "127.0.0.1",
            Address = new("http://127.0.0.1", "", "/", false),
        };
        await using var host = await MainHost.CreateAsync([], configuration, settings);
        await host.StartAsync();
        using var client = new HttpClient
        {
            BaseAddress = new Uri(host.App.Urls.Single()),
            Timeout = TimeSpan.FromSeconds(20),
        };
        client.DefaultRequestHeaders.Authorization = new("Bearer", settings.Token);
        async Task<JsonObject> Read() =>
            (await client.GetFromJsonAsync<JsonObject>("/api/webui/settings"))![
                "settings"
            ]!.AsObject();
        var file = Path.Combine(temp.Path, "state", "webui.json");

        var initial = await Read();
        Assert.False(initial.ContainsKey("timeZone"));
        Assert.Equal("full", initial["mode"]!.GetValue<string>());
        Assert.False(initial["modeChoicePending"]!.GetValue<bool>());

        // The first models save records the pending choice beside the send-key default.
        var saved = await client.PostAsJsonAsync(
            "/api/setup/models",
            new
            {
                yaml = "default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:1/\n    apiKey: synthetic-simple-key\n    models: [wire]\n",
            }
        );
        Assert.Equal(HttpStatusCode.OK, saved.StatusCode);
        // The choice is pending, so the save creates no Session; the choice will.
        var saveReceipt = (await saved.Content.ReadFromJsonAsync<JsonObject>())!;
        Assert.True(saveReceipt["modeChoicePending"]!.GetValue<bool>());
        Assert.Null(saveReceipt["firstSessionId"]);
        Assert.Empty(
            (await client.GetFromJsonAsync<JsonObject>("/api/session-list/topics"))![
                "sessions"
            ]!.AsArray()
        );
        var pending = await Read();
        Assert.True(pending["modeChoicePending"]!.GetValue<bool>());
        Assert.Equal("full", pending["mode"]!.GetValue<string>());
        Assert.Equal(
            "pending",
            JsonNode.Parse(await File.ReadAllTextAsync(file))!["modeChoice"]!.GetValue<string>()
        );

        foreach (
            var invalid in new object[]
            {
                new { mode = "compact" },
                new { mode = "full", initialTimeZone = "Asia/Shanghai" },
                new { timeZone = "UTC" },
                new { mode = (string?)null },
                new { modeChoice = "simple" },
                new { locale = "zh-CN" },
                new { instanceName = "Home", locale = "zh-CN" },
            }
        )
            Assert.Equal(
                HttpStatusCode.BadRequest,
                (await client.PostAsJsonAsync("/api/webui/settings", invalid)).StatusCode
            );

        var chosen = await client.PostAsJsonAsync(
            "/api/webui/settings",
            new { mode = "simple", locale = "zh-CN" }
        );
        Assert.Equal(HttpStatusCode.OK, chosen.StatusCode);
        var receipt = (await chosen.Content.ReadFromJsonAsync<JsonObject>())!;
        // A mode change never rebuilds snapshots, so the receipt carries no refresh count.
        Assert.False(receipt.ContainsKey("refreshedSessions"));
        // The choice creates the first topic with the simple welcome in the client's language.
        Assert.Equal("main", receipt["firstSessionId"]!.GetValue<string>());
        Assert.Equal(await Welcome(temp.Path, "simple-zh.md"), await LastModelText(client, "main"));
        Assert.Equal("simple", receipt["settings"]!["mode"]!.GetValue<string>());
        Assert.False(receipt["settings"]!["modeChoicePending"]!.GetValue<bool>());
        var stored = JsonNode.Parse(await File.ReadAllTextAsync(file))!.AsObject();
        Assert.Equal("simple", stored["mode"]!.GetValue<string>());
        Assert.False(stored.ContainsKey("modeChoice"));
        Assert.Equal("enter", stored["sendKeyDefault"]!.GetValue<string>());

        // Branding saves keep the mode.
        Assert.Equal(
            HttpStatusCode.OK,
            (
                await client.PostAsJsonAsync("/api/webui/settings", new { instanceName = "Home" })
            ).StatusCode
        );
        Assert.Equal("simple", (await Read())["mode"]!.GetValue<string>());
        var later = await client.PostAsJsonAsync("/api/webui/settings", new { mode = "full" });
        Assert.Equal(HttpStatusCode.OK, later.StatusCode);
        // Later switches create nothing.
        Assert.False(
            (await later.Content.ReadFromJsonAsync<JsonObject>())!.ContainsKey("firstSessionId")
        );
        Assert.Equal("full", (await Read())["mode"]!.GetValue<string>());
        Assert.False((await Read())["modeChoicePending"]!.GetValue<bool>());

        // The topic list and the subtree read are administrator routes on the same host.
        var topics = (await client.GetFromJsonAsync<JsonObject>("/api/session-list/topics"))!;
        Assert.Equal("main", topics["agent"]!.GetValue<string>());
        var first = Assert.Single(topics["sessions"]!.AsArray())!["id"]!.GetValue<string>();
        var subtree = (
            await client.GetFromJsonAsync<JsonObject>(
                $"/api/sessions/{Uri.EscapeDataString(first)}/subtree"
            )
        )!;
        Assert.Empty(subtree["sessions"]!.AsArray());
        Assert.Empty(subtree["requests"]!.AsArray());
        Assert.Equal(
            HttpStatusCode.NotFound,
            (await client.GetAsync("/api/sessions/missing/subtree")).StatusCode
        );
        Assert.Equal(
            HttpStatusCode.BadRequest,
            (
                await client.GetAsync(
                    $"/api/sessions/{Uri.EscapeDataString(first)}/subtree?depth=2"
                )
            ).StatusCode
        );
        Assert.Empty(
            (
                await client.GetFromJsonAsync<JsonObject>(
                    $"/api/sessions/{Uri.EscapeDataString(first)}/subtree?offset=50"
                )
            )!["sessions"]!.AsArray()
        );
        Assert.Equal(
            HttpStatusCode.BadRequest,
            (
                await client.GetAsync(
                    $"/api/sessions/{Uri.EscapeDataString(first)}/subtree?offset=-1"
                )
            ).StatusCode
        );
    }

    // File catalog only: its writer gate is a lock that list reads must not wait on.
    [Fact]
    public async Task Subtree_and_topic_reads_complete_while_a_catalog_writer_is_held()
    {
        await using var f = await ScriptFixture.Create();
        var manager = f.Manager;
        var topic = f.Owner;
        var child = await manager.CreateUserChildAsync("main", "child", topic.Id);
        var other = await manager.CreateNamedAsync("main", "other", null, null);
        foreach (var owner in new[] { child, other })
            owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        var question = await Ask(child, "Which colour?");

        var catalog = manager.Catalog.File();
        using var entered = new ManualResetEventSlim();
        using var release = new ManualResetEventSlim();
        catalog.BeforePresentationMutation = _ =>
        {
            entered.Set();
            if (!release.Wait(TimeSpan.FromSeconds(30)))
                throw new TimeoutException("Presentation writer was not released.");
            return null!;
        };
        var writer = Task.Factory.StartNew(() => catalog.Pin(other.Id, true), TaskCreationOptions.LongRunning);
        try
        {
            Assert.True(entered.Wait(TimeSpan.FromSeconds(5)));
            var view = await Task.Run(() => manager.SubtreeViewAsync(topic.Id, 50))
                .WaitAsync(TimeSpan.FromSeconds(5));
            Assert.Equal(child.Id, Assert.Single(view["sessions"]!.AsArray())!["id"]!.GetValue<string>());
            Assert.Equal(
                question,
                Assert.Single(Assert.Single(view["requests"]!.AsArray())!["questions"]!.AsArray())![
                    "id"
                ]!.GetValue<string>()
            );
            var topics = await Task.Run(() => manager.TopicRowsAsync(20)).WaitAsync(TimeSpan.FromSeconds(5));
            Assert.Contains(topics, row => row["id"]!.GetValue<string>() == topic.Id);
            // The descendants and archived list routes read the same way.
            await Task.Run(async () =>
            {
                using var snapshot = await manager.OpenListSnapshotAsync();
                var queries = new SessionListQueries(new SessionRuntime(manager), snapshot: snapshot);
                Assert.Single((await queries.DescendantsAsync(topic.Id, 20))["sessions"]!.AsArray());
                Assert.Empty((await queries.ArchivedAsync(null, null, 20, 0))["sessions"]!.AsArray());
            }).WaitAsync(TimeSpan.FromSeconds(5));
            // A client that has gone away starts no further work.
            await Assert.ThrowsAnyAsync<OperationCanceledException>(
                () => manager.SubtreeViewAsync(topic.Id, 50, token: new CancellationToken(canceled: true))
            );
            Assert.False(writer.IsCompleted);
        }
        finally
        {
            release.Set();
            await writer;
            catalog.BeforePresentationMutation = null;
        }
    }

    [Fact]
    public async Task A_pending_choice_creates_the_first_topic_without_a_models_save()
    {
        // Hosted tenants with platform models record the pending choice themselves.
        using var temp = new TempDirectory();
        Directory.CreateDirectory(Path.Combine(temp.Path, "state"));
        await File.WriteAllTextAsync(Path.Combine(temp.Path, "state", "models.yaml"), Models);
        await File.WriteAllTextAsync(
            WebUiMode.SettingsPath(temp.Path),
            "{\"modeChoice\":\"pending\"}"
        );
        var (host, client) = await StartAsync(temp);
        await using var _ = host;
        using var __ = client;
        Assert.True(
            (await client.GetFromJsonAsync<JsonObject>("/api/webui/settings"))!["settings"]![
                "modeChoicePending"
            ]!.GetValue<bool>()
        );
        client.DefaultRequestHeaders.AcceptLanguage.ParseAdd("en-GB");
        var chosen = await client.PostAsJsonAsync("/api/webui/settings", new { mode = "full" });
        Assert.Equal(HttpStatusCode.OK, chosen.StatusCode);
        Assert.Equal(
            "main",
            (await chosen.Content.ReadFromJsonAsync<JsonObject>())![
                "firstSessionId"
            ]!.GetValue<string>()
        );
        Assert.Equal(await Welcome(temp.Path, "en.md"), await LastModelText(client, "main"));
    }

    [Fact]
    public async Task A_recorded_mode_keeps_the_welcome_at_the_first_models_save()
    {
        using var temp = new TempDirectory();
        Directory.CreateDirectory(Path.Combine(temp.Path, "state"));
        await File.WriteAllTextAsync(WebUiMode.SettingsPath(temp.Path), "{\"mode\":\"full\"}");
        var (host, client) = await StartAsync(temp);
        await using var _ = host;
        using var __ = client;
        var saved = await client.PostAsJsonAsync("/api/setup/models", new { yaml = Models });
        Assert.Equal(HttpStatusCode.OK, saved.StatusCode);
        var receipt = (await saved.Content.ReadFromJsonAsync<JsonObject>())!;
        Assert.False(receipt["modeChoicePending"]!.GetValue<bool>());
        Assert.Equal("main", receipt["firstSessionId"]!.GetValue<string>());
        Assert.Equal(await Welcome(temp.Path, "en.md"), await LastModelText(client, "main"));
        Assert.False(
            JsonNode
                .Parse(await File.ReadAllTextAsync(WebUiMode.SettingsPath(temp.Path)))!
                .AsObject()
                .ContainsKey("modeChoice")
        );
    }

    private const string Models =
        "default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:1/\n    apiKey: synthetic-simple-key\n    models: [wire]\n";

    private static async Task<(MainHost Host, HttpClient Client)> StartAsync(TempDirectory temp)
    {
        var configuration = new ModelConfiguration(
            HostPaths.ForDataRoot(temp.Path, environment: _ => null)
        );
        var settings = (await HttpServerSettings.CaptureAsync(configuration, temp.Path)) with
        {
            Port = 0,
            BindAddress = "127.0.0.1",
            Address = new("http://127.0.0.1", "", "/", false),
        };
        var host = await MainHost.CreateAsync([], configuration, settings);
        await host.StartAsync();
        var client = new HttpClient
        {
            BaseAddress = new Uri(host.App.Urls.Single()),
            Timeout = TimeSpan.FromSeconds(20),
        };
        client.DefaultRequestHeaders.Authorization = new("Bearer", settings.Token);
        return (host, client);
    }

    private static async Task<string> Welcome(string dataRoot, string file) =>
        (
            await File.ReadAllTextAsync(
                Path.Combine(AppContext.BaseDirectory, "templates", "main", "welcome", file)
            )
        ).Trim();

    private static async Task<string?> LastModelText(HttpClient client, string sessionId)
    {
        var history = (
            await client.GetFromJsonAsync<JsonObject>($"/api/sessions/{sessionId}/history")
        )!;
        return history["messages"]!
            .AsArray()
            .OfType<JsonObject>()
            .Where(row => row["role"]?.GetValue<string>() == "model")
            .SelectMany(row => row["parts"]!.AsArray().OfType<JsonObject>())
            .Select(part => part["text"]?.GetValue<string>())
            .LastOrDefault(text => text is not null);
    }

    [Theory]
    [InlineData(null, "full")]
    [InlineData("{\"mode\":\"simple\"}", "simple")]
    [InlineData("{\"mode\":\"Simple\"}", "full")]
    [InlineData("{\"mode\":1}", "full")]
    [InlineData("not json", "full")]
    public void Unreadable_or_unknown_modes_mean_full(string? content, string expected)
    {
        using var temp = new TempDirectory();
        if (content is not null)
        {
            Directory.CreateDirectory(Path.Combine(temp.Path, "state"));
            File.WriteAllText(WebUiMode.SettingsPath(temp.Path), content);
        }
        Assert.Equal(expected, WebUiMode.Read(new Foxwarm.Storage.FileConfigDocuments(temp.Path)));
    }

    private static async Task<string> Ask(SessionOwner owner, string text)
    {
        var id = SessionQuestions.NewId();
        await owner.Entry.SaveLane.MutateQuestionsAsync(meta =>
        {
            SessionQuestions.Add(
                meta,
                id,
                SessionQuestions.ParseQuestions(
                    new JsonArray(new JsonObject { ["question"] = text })
                ),
                null,
                false
            );
            return id;
        });
        return id;
    }

    private static async Task<string> PendingApproval(SessionOwner owner)
    {
        var id = SessionApprovals.NewId();
        await owner.Entry.SaveLane.MutateQuestionsAsync(meta =>
        {
            SessionApprovals.Add(
                meta,
                new JsonObject
                {
                    ["id"] = id,
                    ["status"] = "pending",
                    ["createdAt"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                    ["tool"] = new JsonObject { ["name"] = "exec", ["source"] = "node" },
                    ["summary"] = "Remove old drafts",
                }
            );
            return id;
        });
        return id;
    }
}
