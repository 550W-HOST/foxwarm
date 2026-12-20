using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Transfer;
using Microsoft.AspNetCore.Builder;
using static Foxwarm.Tests.StandaloneTransferTests;

namespace Foxwarm.Tests;

[CollectionDefinition("Transfer process environment", DisableParallelization = true)]
public sealed class TransferEnvironmentCollection;

[Collection("Transfer process environment")]
public sealed class AgentTransferHttpTests
{
    internal const string Endpoint = "api/agent-transfers";

    internal static HttpClient Client(MainHost host, string? token = null)
    {
        var http = new HttpClient { BaseAddress = new Uri(host.App.Urls.Single()) };
        http.DefaultRequestHeaders.Authorization = new(
            "Bearer",
            token ?? File.ReadAllText(Path.Combine(host.Sessions.DataRoot, "state", "token")).Trim()
        );
        return http;
    }

    internal static async Task<JsonObject> Job(
        HttpResponseMessage response,
        HttpStatusCode status = HttpStatusCode.Accepted
    )
    {
        using (response)
        {
            var text = await response.Content.ReadAsStringAsync();
            Assert.True(response.StatusCode == status, $"{(int)response.StatusCode} {text}");
            return JsonNode.Parse(text)!.AsObject();
        }
    }

    internal static async Task<JsonObject> Finish(
        HttpClient client,
        JsonObject start,
        string state = "ready"
    )
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(60));
        var result = start;
        while (result["state"]!.ToString() is "queued" or "exporting")
        {
            await Task.Delay(50, timeout.Token);
            result = await Job(
                await client.GetAsync(Endpoint + "/" + start["id"], timeout.Token),
                HttpStatusCode.OK
            );
        }
        Assert.True((string?)result["state"] == state, result.ToJsonString());
        return result;
    }

    internal static JsonObject Request(string agent = "previous", string mode = "backup") =>
        new()
        {
            ["requestId"] = Guid.NewGuid().ToString(),
            ["agent"] = agent,
            ["operation"] = "export",
            ["mode"] = mode,
        };

    internal static async Task<string> Install(TempDirectory temp)
    {
        var root = Path.Combine(temp.Path, "source");
        await StandaloneTransfer.ConvertAsync(PortablePackageTests.MainSample, root, "previous");
        await File.WriteAllTextAsync(
            Path.Combine(root, "state", "config.yaml"),
            "access:\n  identities: {alice: {token: synthetic-alice, surfaces: {webui: {sessions: [previous/work]}}}}\n"
        );
        return root;
    }

    internal static async Task<bool> Frozen(HttpClient client, string agent)
    {
        var listing = await client.GetFromJsonAsync<JsonObject>("api/agents");
        return (bool)
            listing!["agents"]!.AsArray().Single(row => (string?)row!["id"] == agent)![
                "frozenForTransfer"
            ]!;
    }

    [Theory]
    [InlineData("backup", false)]
    [InlineData("migrate", true)]
    public async Task Export_download_range_and_conversion(string mode, bool frozen)
    {
        using var temp = new TempDirectory();
        var root = await Install(temp);
        var large = new byte[TransferReadStream.PartBytes + 4096];
        RunnableSkillTests.WriteSkill(Path.Combine(root, "agents", "@skills"), "guide", "", entry: null);
        new Random(14).NextBytes(large);
        File.WriteAllBytes(Path.Combine(root, "agents", "previous", "content"), large);
        var package = Path.Combine(temp.Path, "received.fwagent");
        await using (var host = await Boot(root))
        {
            host.Sessions.Secrets!.Store.Create(
                "document-key",
                "synthetic-source-only-value",
                null,
                "previous"
            );
            host.Sessions.Secrets.Store.Create(
                "unrelated-key",
                "synthetic-unrelated-value",
                null,
                "main"
            );
            using var client = Client(host);
            using var guest = Client(host, "synthetic-alice");
            var status = await client.GetFromJsonAsync<JsonObject>("api/setup/status");
            Assert.True((bool)status!["capabilities"]!["agentTransfers"]!["export"]!);
            Assert.True((bool)status["capabilities"]!["agentTransfers"]!["admissions"]!);
            Assert.False((bool)status["capabilities"]!["agentTransfers"]!["import"]!);
            var request = Request(mode: mode);
            Assert.Equal(
                HttpStatusCode.Forbidden,
                (await guest.PostAsJsonAsync(Endpoint, request)).StatusCode
            );
            var start = await Job(await client.PostAsJsonAsync(Endpoint, request));
            var job = await Finish(client, start);
            Assert.Equal(frozen, await Frozen(client, "previous"));
            var id = Endpoint + "/" + job["id"];
            var listing = await Job(await client.GetAsync(Endpoint), HttpStatusCode.OK);
            Assert.Equal((string?)job["id"], (string?)listing["occupiedJobId"]);
            var listed = Assert.Single(listing["jobs"]!.AsArray())!.AsObject();
            Assert.Equal((string?)job["id"], (string?)listed["id"]);
            Assert.False(listed.ContainsKey("report"));
            Assert.False(listed.ContainsKey("requestId"));
            if (!OperatingSystem.IsWindows())
                Assert.Equal(
                    UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute,
                    File.GetUnixFileMode(Path.Combine(root, "state", "agent-transfers"))
                );
            var details = await Job(await client.GetAsync(id + "/report"), HttpStatusCode.OK);
            Assert.Contains(
                details["items"]!.AsArray(),
                item =>
                    (string?)item!["kind"] == "secret" && (string?)item["name"] == "document-key"
            );
            Assert.DoesNotContain("unrelated-key", details.ToJsonString());
            var same = await Job(await client.PostAsJsonAsync(Endpoint, request));
            Assert.Equal((string?)job["id"], (string?)same["id"]);
            await Job(await client.PostAsJsonAsync(Endpoint, Request()), HttpStatusCode.Conflict);
            var content = id + "/content";
            Assert.Equal(HttpStatusCode.Forbidden, (await guest.GetAsync(content)).StatusCode);
            Assert.Equal(
                HttpStatusCode.Forbidden,
                (await guest.PostAsync("api/agents/previous/unfreeze", null)).StatusCode
            );
            using var head = await client.SendAsync(new(HttpMethod.Head, content));
            Assert.Equal(HttpStatusCode.OK, head.StatusCode);
            Assert.Equal((long?)job["bytes"], head.Content.Headers.ContentLength);
            Assert.Equal("\"" + job["sha256"] + "\"", head.Headers.ETag!.Tag);
            var bytes = await client.GetByteArrayAsync(content);
            Assert.Equal(-1, bytes.AsSpan().IndexOf("synthetic-source-only-value"u8));
            Assert.Equal((string?)job["sha256"], Convert.ToHexStringLower(SHA256.HashData(bytes)));
            File.WriteAllBytes(package, bytes);
            async Task<byte[]> Range(string value, HttpStatusCode expected, string? ifRange = null)
            {
                using var get = new HttpRequestMessage(HttpMethod.Get, content);
                get.Headers.TryAddWithoutValidation("Range", value);
                if (ifRange != null)
                    get.Headers.TryAddWithoutValidation("If-Range", ifRange);
                using var res = await client.SendAsync(get);
                Assert.Equal(expected, res.StatusCode);
                if (expected == HttpStatusCode.RequestedRangeNotSatisfiable)
                    Assert.Equal(
                        "bytes */" + bytes.Length,
                        res.Content.Headers.ContentRange!.ToString()
                    );
                return await res.Content.ReadAsByteArrayAsync();
            }
            Assert.Equal(
                bytes[1048570..1048590],
                await Range(
                    "bytes=1048570-1048589",
                    HttpStatusCode.PartialContent,
                    head.Headers.ETag.Tag
                )
            );
            Assert.Equal(bytes[^17..], await Range("bytes=-17", HttpStatusCode.PartialContent));
            Assert.Equal(bytes, await Range("bytes=10-", HttpStatusCode.OK, "\"stale\""));
            Assert.Equal(bytes, await Range("bytes=1-2,3-4", HttpStatusCode.OK));
            Assert.Empty(
                await Range($"bytes={bytes.Length}-", HttpStatusCode.RequestedRangeNotSatisfiable)
            );
            await Job(await client.DeleteAsync(id));
            await Job(await client.DeleteAsync(id));
            Assert.False((await client.GetAsync(content)).IsSuccessStatusCode);
            Assert.Equal(frozen, await Frozen(client, "previous"));
            await Job(
                await client.PostAsync("api/agents/previous/unfreeze", null),
                HttpStatusCode.OK
            );
            Assert.False(await Frozen(client, "previous"));
        }
        var output = Path.Combine(temp.Path, "second");
        await StandaloneTransfer.ConvertAsync(package, output, null);
        Assert.False(Directory.Exists(Path.Combine(output, "agents", "@skills")));
        await using var next = await Boot(output);
        var owner = await next.Sessions.RequiredAsync("previous/work");
        Assert.Contains(
            "Saved.",
            owner.Entry.Snapshot().History.Materialize().Single().ToJsonString()
        );
        Assert.Equal(
            large,
            File.ReadAllBytes(Path.Combine(output, "agents", "previous", "content"))
        );
    }

    [Fact]
    public async Task Portable_transfer_does_not_keep_the_plan_step()
    {
        using var temp = new TempDirectory();
        var root = await Install(temp);
        var package = Path.Combine(temp.Path, "received.fwagent");
        await using (var host = await Boot(root))
        {
            var updated = await host.Sessions.Tasks.ExecuteAsync(
                new JsonObject
                {
                    ["action"] = "update",
                    ["taskId"] = "task_example",
                    ["planStep"] = "build",
                },
                "previous/work"
            );
            Assert.Equal("build", (string?)updated.Payload["task"]!["planStep"]);
            using var client = Client(host);
            var job = await Finish(
                client,
                await Job(await client.PostAsJsonAsync(Endpoint, Request()))
            );
            File.WriteAllBytes(
                package,
                await client.GetByteArrayAsync(Endpoint + "/" + job["id"] + "/content")
            );
        }
        var output = Path.Combine(temp.Path, "second");
        await StandaloneTransfer.ConvertAsync(package, output, null);
        await using var next = await Boot(output);
        var restored = await next.Sessions.Tasks.ExecuteAsync(
            new JsonObject { ["action"] = "get", ["taskId"] = "task_example" },
            "previous/work"
        );
        var task = restored.Payload["task"]!;
        Assert.Equal("Continue work", (string?)task["title"]);
        Assert.Equal("active", (string?)task["status"]);
        Assert.Equal("previous/work", (string?)task["ownerSessionId"]);
        Assert.Null(task["planStep"]);
    }

    [Fact]
    public async Task Export_resolves_linked_parents_and_reports_links_inside_the_Agent()
    {
        if (OperatingSystem.IsWindows())
            return;
        using var temp = new TempDirectory();
        var root = await Install(temp);
        var link = Path.Combine(temp.Path, "data");
        Directory.CreateSymbolicLink(link, "source");
        var agent = Path.Combine(root, "agents", "previous");
        File.WriteAllText(Path.Combine(agent, "ordinary"), "included-content");
        var outside = Directory.CreateDirectory(Path.Combine(temp.Path, "outside"));
        var target = Path.Combine(outside.FullName, "private");
        File.WriteAllText(target, "excluded-content");
        File.CreateSymbolicLink(Path.Combine(agent, "linked-file"), target);
        Directory.CreateSymbolicLink(Path.Combine(agent, "linked-folder"), outside.FullName);

        await using var host = await Boot(link);
        using var client = Client(host);
        var start = await Job(await client.PostAsJsonAsync(Endpoint, Request()));
        var job = await Finish(client, start);
        var excluded = job["report"]!["details"]!
            .AsArray()
            .Where(item => (string?)item!["kind"] == "excludedFile")
            .Select(item => (string?)item!["name"])
            .ToArray();
        Assert.Contains("linked-file", excluded);
        Assert.Contains("linked-folder", excluded);
        var bytes = await client.GetByteArrayAsync(Endpoint + "/" + job["id"] + "/content");
        Assert.NotEqual(-1, bytes.AsSpan().IndexOf("included-content"u8));
        Assert.Equal(-1, bytes.AsSpan().IndexOf("excluded-content"u8));
    }

    [Fact]
    public async Task Export_rejects_a_linked_Agent_root_and_logs_the_reason_privately()
    {
        if (OperatingSystem.IsWindows())
            return;
        using var temp = new TempDirectory();
        var root = await Install(temp);
        // The built-in main Agent stays in the catalog even if its folder is replaced.
        var agent = Path.Combine(root, "agents", "main");
        var target = Path.Combine(temp.Path, "private-target");
        using var log = new StringWriter();
        var previous = Console.Error;
        try
        {
            Console.SetError(log);
            await using var host = await Boot(root);
            Directory.CreateDirectory(agent);
            Directory.Move(agent, target);
            Directory.CreateSymbolicLink(agent, target);
            using var client = Client(host);
            var start = await Job(
                await client.PostAsJsonAsync(Endpoint, Request("main", "migrate"))
            );
            var job = await Finish(client, start, "failed");
            Assert.Equal("invalid_package", (string?)job["error"]!["code"]);
            Assert.DoesNotContain("Linked Agent root", job.ToJsonString());
        }
        finally
        {
            Console.SetError(previous);
        }
        Assert.Contains("Linked Agent root", log.ToString());
        Assert.DoesNotContain("private-target", log.ToString());
    }

    [Fact]
    public async Task Frozen_Agent_rejects_WebUI_input_with_a_stable_conflict()
    {
        using var temp = new TempDirectory();
        var root = await Install(temp);
        await using var host = await Boot(root);
        using var client = Client(host);
        await Finish(
            client,
            await Job(await client.PostAsJsonAsync(Endpoint, Request(mode: "migrate")))
        );
        await CheckFrozenRoutes(client, "previous", "previous/work");
    }

    internal static async Task CheckFrozenRoutes(HttpClient client, string agent, string session)
    {
        const string root = "api/sessions";
        var path = root + "/" + Uri.EscapeDataString(session);
        async Task Conflict(string route, object body)
        {
            var result = await Job(
                await client.PostAsJsonAsync(route, body),
                HttpStatusCode.Conflict
            );
            Assert.Equal("agent_frozen", (string?)result["code"]);
        }
        await Conflict(root, new { agentId = agent, sessionId = "frozen" });
        await Conflict(path + "/children", new { suffix = "child" });
        await Conflict(path + "/fork", new { suffix = "fork" });
        await Conflict(path + "/message", new { text = "unavailable" });
        await Conflict(path + "/message", new { text = "/fork" });
    }

    [Fact]
    public async Task A_queued_turn_is_refused_with_the_busy_Session_and_remains_in_place()
    {
        using var temp = new TempDirectory();
        var root = await Install(temp);
        await using var host = await Boot(root);
        using var client = Client(host);
        var owner = await host.Sessions.RequiredAsync("previous/work");
        await owner.Registry.Ingress.EnqueueAsync(
            owner.Id,
            QueueItem.UserText("Pending"),
            QueueDelivery.NoWake
        );
        var job = await Finish(
            client,
            await Job(await client.PostAsJsonAsync(Endpoint, Request(mode: "migrate"))),
            "failed"
        );
        Assert.Equal("busy", (string?)job["error"]!["code"]);
        Assert.Equal(owner.Id, (string?)Assert.Single(job["error"]!["sessionIds"]!.AsArray()));
        Assert.Single(owner.Entry.Snapshot().Queue);
        Assert.True(await Frozen(client, "previous"));
    }

    internal static async Task<(SessionOwner Waiter, QueueItem FirstReport)> WaitForReports(
        SessionManager manager
    )
    {
        var waiter = await manager.CreateNamedAsync("previous", "waiter", null, null);
        var first = await manager.CreateNamedAsync("main", "first", null, null);
        var second = await manager.CreateNamedAsync("main", "second", null, null);
        await manager.DeclareWaitAsync(
            waiter,
            new JsonObject
            {
                ["waitAllSessions"] = new JsonArray(first.Id, second.Id),
                ["wakeIfNoActivityAfterSeconds"] = 3600,
            }
        );
        return (
            waiter,
            new QueueItem(
                QueueItemType.Intersession,
                [new JsonObject { ["text"] = "early report" }],
                SourceSessionId: first.Id
            )
        );
    }

    [Fact]
    public async Task Wait_all_can_close_only_before_the_first_report_arrives()
    {
        using var temp = new TempDirectory();
        await using var host = await Boot(await Install(temp));
        using var client = Client(host);
        var (waiter, firstReport) = await WaitForReports(host.Sessions);
        var backup = await Finish(
            client,
            await Job(await client.PostAsJsonAsync(Endpoint, Request()))
        );
        Assert.Contains(
            backup["report"]!["details"]!.AsArray(),
            item => (string?)item!["kind"] == "closedWait" && (string?)item["name"] == waiter.Id
        );
        await Job(await client.DeleteAsync(Endpoint + "/" + backup["id"]));
        Assert.True(await waiter.Entry.SaveLane.AdmitAsync(firstReport, SaveKind.Strict));
        var snapshot = waiter.Entry.Snapshot();
        Assert.Empty(snapshot.Queue);
        var deferred = snapshot.Meta["wait"]!["waitAll"]!["deferredQueue"]!.AsArray();
        Assert.Single(deferred);
        var failed = await Finish(
            client,
            await Job(await client.PostAsJsonAsync(Endpoint, Request(mode: "migrate"))),
            "failed"
        );
        Assert.Equal("busy", (string?)failed["error"]!["code"]);
        Assert.Equal(waiter.Id, (string?)Assert.Single(failed["error"]!["sessionIds"]!.AsArray()));
        Assert.DoesNotContain("early report", failed.ToJsonString());
        Assert.True(
            JsonNode.DeepEquals(
                deferred,
                waiter.Entry.Snapshot().Meta["wait"]!["waitAll"]!["deferredQueue"]
            )
        );
        Assert.True(await Frozen(client, "previous"));
    }

    [Theory]
    [InlineData("external", "external runtime")]
    [InlineData("oversized", "16 MiB")]
    [InlineData("record", "2 MiB")]
    [InlineData("unfinished", "tool call")]
    [InlineData("inline", "inline media")]
    [InlineData("stopping", "unfinished work")]
    public async Task Export_reports_only_a_safe_reason_and_the_affected_Session(
        string problem,
        string reason
    )
    {
        using var temp = new TempDirectory();
        var root = await Install(temp);
        await using var host = await Boot(root);
        using var client = Client(host);
        var id = "previous/work";
        if (problem == "external")
        {
            var session = await host.Sessions.CreateNamedAsync(
                "previous",
                "external",
                null,
                null,
                runtime: "claude-code"
            );
            id = session.Id;
            await Job(
                await client.PostAsJsonAsync(
                    "api/sessions/" + Uri.EscapeDataString(id) + "/archive",
                    new { archived = true }
                ),
                HttpStatusCode.OK
            );
        }
        else
        {
            var path = Path.Combine(root, "state", "sessions", id + ".json");
            var raw = JsonNode.Parse(File.ReadAllText(path))!.AsObject();
            switch (problem)
            {
                case "oversized":
                    raw["persistentMemorySnapshot"] = new string('a', PortableBounds.Authority);
                    break;
                case "record":
                    raw["history"]![0]!["parts"]![0]!["text"] = new string(
                        'a',
                        PortableBounds.Frame
                    );
                    break;
                case "unfinished":
                    raw["history"]![0]!["parts"]![0] = JsonNode.Parse(
                        """{"functionCall":{"id":"c","name":"private-call","args":{}}}"""
                    );
                    break;
                case "inline":
                    raw["history"]![0]!["parts"]![0] = JsonNode.Parse(
                        """{"inlineData":{"mimeType":"image/png","data":"private-media"}}"""
                    );
                    break;
                case "stopping":
                    raw["stopping"] = true;
                    break;
            }
            File.WriteAllText(path, raw.ToJsonString());
        }
        var job = await Finish(
            client,
            await Job(await client.PostAsJsonAsync(Endpoint, Request())),
            "failed"
        );
        var error = job["error"]!;
        Assert.Equal(problem == "stopping" ? "busy" : "invalid_package", (string?)error["code"]);
        Assert.Contains(reason, (string?)error["error"], StringComparison.OrdinalIgnoreCase);
        Assert.Equal(id, (string?)Assert.Single(error["sessionIds"]!.AsArray()));
        Assert.DoesNotContain("private-", error.ToJsonString());
        Assert.False(await Frozen(client, "previous"));
    }

    [Fact]
    public async Task Four_parallel_ranges_share_the_download_and_a_fifth_replaces_only_the_oldest()
    {
        using var temp = new TempDirectory();
        var root = await Install(temp);
        const int size = 8 << 20;
        File.WriteAllBytes(Path.Combine(root, "agents", "previous", "large"), new byte[4 * size]);
        await using var host = await Boot(root);
        using var client = Client(host);
        var job = await Finish(
            client,
            await Job(await client.PostAsJsonAsync(Endpoint, Request()))
        );
        var url = Endpoint + "/" + job["id"] + "/content";
        async Task<HttpResponseMessage> Range(int start, int length)
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, url);
            request.Headers.Range = new(start, start + length - 1);
            var response = await client.SendAsync(
                request,
                HttpCompletionOption.ResponseHeadersRead
            );
            Assert.Equal(HttpStatusCode.PartialContent, response.StatusCode);
            return response;
        }
        using var first = await Range(0, size);
        using var second = await Range(size, size);
        using var third = await Range(2 * size, size);
        using var fourth = await Range(3 * size, size);
        using var fifth = await Range(4 * size, 4);
        Assert.Equal(4, (await fifth.Content.ReadAsByteArrayAsync()).Length);
        using var stalled = await first.Content.ReadAsStreamAsync();
        await Assert.ThrowsAnyAsync<IOException>(() => stalled.CopyToAsync(Stream.Null));
        foreach (var reader in new[] { second, third, fourth })
            Assert.Equal(size, (await reader.Content.ReadAsByteArrayAsync()).Length);
    }

    [Fact]
    public async Task A_range_can_finish_alongside_a_full_download_and_refusals_have_no_attachment()
    {
        using var temp = new TempDirectory();
        var root = await Install(temp);
        File.WriteAllBytes(Path.Combine(root, "agents", "previous", "large"), new byte[8 << 20]);
        await using var host = await Boot(root);
        using var client = Client(host);
        var job = await Finish(
            client,
            await Job(await client.PostAsJsonAsync(Endpoint, Request()))
        );
        var url = Endpoint + "/" + job["id"] + "/content";
        using var full = await client.GetAsync(url, HttpCompletionOption.ResponseHeadersRead);
        Assert.Equal(HttpStatusCode.OK, full.StatusCode);
        using var request = new HttpRequestMessage(HttpMethod.Get, url);
        request.Headers.Range = new(1 << 20, (2 << 20) - 1);
        using var resumed = await client.SendAsync(request);
        Assert.Equal(HttpStatusCode.PartialContent, resumed.StatusCode);
        var segment = await resumed.Content.ReadAsByteArrayAsync();
        var package = await full.Content.ReadAsByteArrayAsync();
        Assert.Equal((long)job["bytes"]!, package.LongLength);
        Assert.Equal(package.AsSpan(1 << 20, 1 << 20), segment.AsSpan());
        using var denied = new HttpRequestMessage(HttpMethod.Get, url);
        denied.Headers.Range = new(0, 9);
        using var guest = Client(host, "synthetic-alice");
        using var refusal = await guest.SendAsync(denied);
        Assert.Equal(HttpStatusCode.Forbidden, refusal.StatusCode);
        Assert.Null(refusal.Content.Headers.ContentRange);
        Assert.Null(refusal.Content.Headers.ContentDisposition);
        using var anonymous = new HttpClient { BaseAddress = client.BaseAddress };
        using var resume = new HttpRequestMessage(HttpMethod.Get, url);
        resume.Headers.Range = new(1 << 20, null);
        resume.Headers.IfRange = new(full.Headers.ETag!);
        using var unauthenticated = await anonymous.SendAsync(resume);
        Assert.Equal(HttpStatusCode.Unauthorized, unauthenticated.StatusCode);
        Assert.Null(unauthenticated.Content.Headers.ContentRange);
        Assert.Null(unauthenticated.Content.Headers.ContentDisposition);
    }

    [Theory]
    [InlineData("disconnect")]
    [InlineData("delete")]
    [InlineData("shutdown")]
    public async Task Stalled_download_exits_the_HTTP_handler_when_cancelled(string reason)
    {
        using var temp = new TempDirectory();
        var root = await Install(temp);
        File.WriteAllBytes(Path.Combine(root, "agents", "previous", "large"), new byte[16 << 20]);
        var config = new ModelConfiguration(HostPaths.ForDataRoot(root, environment: _ => null));
        var settings = (await HttpServerSettings.CaptureAsync(config, root)) with
        {
            BindAddress = "127.0.0.1",
            Port = 0,
        };
        await using var host = await MainHost.CreateAsync([], config, settings);
        var finished = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        host.App.Use(
            async (ctx, next) =>
            {
                try
                {
                    await next();
                }
                finally
                {
                    if (
                        ctx.Request.Path.Value?.EndsWith("/content", StringComparison.Ordinal)
                        == true
                    )
                        finished.TrySetResult();
                }
            }
        );
        await host.StartAsync();
        using var client = Client(host);
        var job = await Finish(
            client,
            await Job(await client.PostAsJsonAsync(Endpoint, Request()))
        );
        var id = Endpoint + "/" + job["id"];
        using var response = await client.GetAsync(
            id + "/content",
            HttpCompletionOption.ResponseHeadersRead
        );
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.False(finished.Task.IsCompleted);
        if (reason == "disconnect")
            response.Dispose();
        else if (reason == "delete")
            await Job(await client.DeleteAsync(id));
        else
            host.Lifetime.StopApplication();
        // Keep the response unread until the server has exited the blocked write.
        await finished.Task.WaitAsync(TimeSpan.FromSeconds(10));
        if (reason != "disconnect")
        {
            using var stream = await response.Content.ReadAsStreamAsync();
            await Assert.ThrowsAnyAsync<IOException>(() => stream.CopyToAsync(Stream.Null));
        }
        if (reason == "shutdown")
            return;
        using var head = await client.SendAsync(new(HttpMethod.Head, id + "/content"));
        Assert.Equal(
            reason == "delete" ? HttpStatusCode.Conflict : HttpStatusCode.OK,
            head.StatusCode
        );
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Only_an_interrupted_backups_own_freeze_can_be_resumed(bool owned)
    {
        using var temp = new TempDirectory();
        var root = await Install(temp);
        var store = new FileTransferStore(root);
        TransferJob ready;
        await using (var host = await Boot(root))
        {
            using var client = Client(host);
            await Finish(client, await Job(await client.PostAsJsonAsync(Endpoint, Request())));
            ready = store.Occupied()!;
            await host.Sessions.AgentCatalog.SetTransferFreezeAsync(
                "previous",
                new()
                {
                    ["frozenAt"] = TransferJob.Now,
                    ["jobId"] = (owned ? ready.Id : Guid.NewGuid()).ToString(),
                }
            );
        }
        store.Save(ready with { State = "exporting", ExpiresAt = null, Report = null });
        await using var restarted = await Boot(root);
        using var caller = Client(restarted);
        var url = Endpoint + "/" + ready.Id;
        var recovered = await Job(await caller.GetAsync(url), HttpStatusCode.OK);
        Assert.True((bool?)recovered["retryable"]);
        Assert.True(await Frozen(caller, "previous"));
        var attempt = await caller.PostAsJsonAsync(url + "/retry", new { attempt = 1 });
        if (owned)
            await Finish(caller, await Job(attempt));
        else
            Assert.Equal(
                "agent_frozen",
                (string?)(await Job(attempt, HttpStatusCode.Conflict))["code"]
            );
        Assert.Equal(!owned, await Frozen(caller, "previous"));
    }

    [Fact]
    public async Task Restart_recovers_a_frozen_interrupted_job_and_expiry_keeps_the_freeze()
    {
        using var temp = new TempDirectory();
        var root = await Install(temp);
        var store = new FileTransferStore(root);
        TransferJob ready;
        await using (var host = await Boot(root))
        {
            using var client = Client(host);
            await Finish(
                client,
                await Job(await client.PostAsJsonAsync(Endpoint, Request(mode: "migrate")))
            );
            ready = store.Occupied()!;
        }
        store.Save(ready with { State = "exporting", ExpiresAt = null, Report = null });
        await using (var host = await Boot(root))
        {
            using var client = Client(host);
            var id = Endpoint + "/" + ready.Id;
            var failed = await Job(await client.GetAsync(id), HttpStatusCode.OK);
            Assert.True((bool?)failed["retryable"]);
            Assert.Equal("interrupted", (string?)failed["error"]!["code"]);
            Assert.True(await Frozen(client, "previous"));
            await Finish(
                client,
                await Job(await client.PostAsJsonAsync(id + "/retry", new { attempt = 1 }))
            );
            ready = store.Occupied()!;
            store.Save(ready with { ExpiresAt = TransferJob.Now - 1 });
            Assert.Equal(HttpStatusCode.Gone, (await client.GetAsync(id + "/content")).StatusCode);
            Assert.True(await Frozen(client, "previous"));
            Assert.True(store.Get(ready.Id)!.Retryable);
            Assert.False(
                Directory.Exists(
                    Path.Combine(root, "state", "agent-transfers", ready.Id.ToString())
                )
            );
        }
    }

    [Theory]
    [InlineData("backup", false)]
    [InlineData("migrate", true)]
    public async Task Failed_exports_retry_with_a_new_attempt_and_mode_specific_freeze(
        string mode,
        bool frozen
    )
    {
        using var temp = new TempDirectory();
        var root = await Install(temp);
        await using var host = await Boot(root);
        using var client = Client(host);
        var authority = Path.Combine(root, "state", "sessions", "previous", "work.json");
        var before = File.ReadAllText(authority);
        File.WriteAllText(authority, "{}");
        var failed = await Finish(
            client,
            await Job(await client.PostAsJsonAsync(Endpoint, Request(mode: mode))),
            "failed"
        );
        Assert.Equal(frozen, await Frozen(client, "previous"));
        File.WriteAllText(authority, before);
        var retry = await Job(
            await client.PostAsJsonAsync(
                Endpoint + "/" + failed["id"] + "/retry",
                new { attempt = 1 }
            )
        );
        var success = await Finish(client, retry);
        Assert.Equal(2, (int)success["attempt"]!);
        Assert.Equal(frozen, await Frozen(client, "previous"));
    }
}
