using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using static Foxwarm.Tests.WebhookHttpTests;

namespace Foxwarm.Tests;

public sealed class WebhookHandlerTests
{

    private const string Identities = """
        handler:
          token: synthetic-handler
          surfaces:
            webhook:
              session: main
              verify: bearer
              action: toolscript
              script:
                code: "hook = args['webhook']\nprint('HANDLED', hook['id'], hook['payload']['marker'], hook['contentType'], args['extra'])"
                args: {extra: from-config}
        ghscript:
          token: synthetic-ghscript
          surfaces:
            webhook:
              session: main
              verify: github
              action: toolscript
              script: {code: "print('GH', args['webhook']['event'], args['webhook']['deliveryId'])"}
        quiet:
          token: synthetic-quiet
          surfaces:
            webhook: {session: main, verify: bearer, wake: false}
        loud:
          token: synthetic-loud
          surfaces:
            webhook: {session: main, verify: bearer}
        """;

    [Fact]
    public async Task A_running_handler_can_finish_cold_owner_admission_after_its_lane_closes()
    {
        if (!Foxwarm.ToolScript.MontyWorker.IsSupported)
            return;
        using var temp = new TempDirectory();
        var uri = new Uri("http://127.0.0.1:1");
        var data = await WriteDataAsync(temp, uri, "bot: {enableWebUI: false}");
        var config = new ModelConfiguration(HostPaths.ForDataRoot(data));
        var options = new ResponsesClientOptions(uri, "wire", "local/wire", "", "", 713);
        await using (var seed = new SessionManager(data, config.Paths.AgentsRoot, options, config.Models))
        {
            await seed.LoadMainHostAsync();
            await seed.CreateNamedAsync("main", "cold", null, null);
        }
        await using var manager = new SessionManager(data, config.Paths.AgentsRoot, options, config.Models);
        await manager.LoadMainHostAsync();
        Assert.Null(manager.Find("cold"));
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var resume = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var script = new JsonObject { ["code"] = "return True" };
        Assert.Equal(WebhookHandlerAdmission.Queued, manager.Webhooks.EnqueueHandler(
            "hook", null, null, null, "cold", async token =>
            {
                started.SetResult();
                await resume.Task.WaitAsync(token);
                return await manager.RunWebhookScriptAsync("cold", script, "hook", token);
            }
        ));
        await started.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var shutdown = manager.ShutdownAsync();
        resume.SetResult();
        await shutdown.WaitAsync(TimeSpan.FromSeconds(8));
        var result = Assert.Single(manager.Webhooks.Status("hook")["deliveries"]!.AsArray());
        Assert.Equal("completed", SessionWait.Text(result!["outcome"]));
        Assert.NotNull(manager.Find("cold"));
    }

    [Fact]
    public async Task Handlers_run_in_the_target_Session_and_passive_deliveries_wait_for_its_next_turn()
    {
        if (!Foxwarm.ToolScript.MontyWorker.IsSupported)
            return;
        using var temp = new TempDirectory();
        await using var provider = new ScriptedResponsesSequenceServer(
            1,
            (_, stream, _) =>
                LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "text/event-stream",
                    Encoding.UTF8.GetBytes(
                        "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"output\":[]}}\n\n"
                    )
                )
        );
        var data = await WriteDataAsync(
            temp,
            provider.BaseUri,
            "bot: {enableWebUI: false, enableTrigger: false}",
            Identities
        );
        var config = new ModelConfiguration(HostPaths.ForDataRoot(data));
        await SeedMainAsync(data, config, provider.BaseUri);
        var settings = Ephemeral(await HttpServerSettings.CaptureAsync(config, data));
        await using var host = await MainHost.CreateAsync([], config, settings);
        await host.StartAsync();
        using var client = Client(host);
        using var admin = Client(host);
        admin.DefaultRequestHeaders.Authorization = new("Bearer", settings.Token);
        async Task<JsonObject> Hook(string id) =>
            (await Json(await admin.GetAsync("/api/webhooks")))["webhooks"]!
                .AsArray()
                .OfType<JsonObject>()
                .Single(row => SessionWait.Text(row["id"]) == id);
        async Task<JsonObject> Settled(string id, int count)
        {
            var deadline = DateTime.UtcNow.AddSeconds(20);
            while (true)
            {
                var row = await Hook(id);
                var deliveries = row["deliveries"]!.AsArray();
                if (
                    deliveries.Count >= count
                    && deliveries.All(entry =>
                        SessionWait.Text(entry?["outcome"]) is not ("queued" or "running")
                    )
                )
                    return row;
                Assert.True(DateTime.UtcNow < deadline, row.ToJsonString());
                await Task.Delay(50);
            }
        }

        // The handler runs without a model turn and sees the delivery plus configured args.
        Assert.Equal(
            HttpStatusCode.Accepted,
            (
                await Post(
                    client,
                    "/webhooks/handler",
                    "{\"marker\":\"HANDLER-MARK\"}"u8.ToArray(),
                    "application/json; charset=utf-8",
                    ("Authorization", "Bearer synthetic-handler")
                )
            ).StatusCode
        );
        var handler = await Settled("handler", 1);
        var run = handler["deliveries"]![0]!.AsObject();
        Assert.Equal("completed", SessionWait.Text(run["outcome"]));
        Assert.Equal("main", SessionWait.Text(run["sessionId"]));
        var runId = SessionWait.Text(run["runId"])!;
        var record = await Json(await admin.GetAsync($"/api/webhooks/handler/runs/{runId}"));
        Assert.Equal("main", SessionWait.Text(record["run"]!["ownerSessionId"]));
        Assert.Contains(
            "HANDLED handler HANDLER-MARK application/json from-config",
            SessionWait.Text(record["run"]!["stdout"])
        );
        Assert.Equal(
            HttpStatusCode.NotFound,
            (await admin.GetAsync($"/api/webhooks/ghscript/runs/{runId}")).StatusCode
        );

        // GitHub delivery IDs deduplicate handler runs too.
        var push = "{\"ref\":\"main\"}"u8.ToArray();
        Assert.Equal(
            HttpStatusCode.Accepted,
            (await GitHub(client, "ghscript", "synthetic-ghscript", "push", push, "g-1")).StatusCode
        );
        var again = await GitHub(client, "ghscript", "synthetic-ghscript", "push", push, "g-1");
        Assert.Equal(HttpStatusCode.OK, again.StatusCode);
        Assert.True((await Json(again))["duplicate"]!.GetValue<bool>());
        var github = await Settled("ghscript", 2);
        Assert.Equal(
            new string?[] { "duplicate", "completed" },
            github["deliveries"]!.AsArray().Select(entry => SessionWait.Text(entry?["outcome"]))
        );

        // A non-waking delivery is saved without starting a turn ...
        Assert.Equal(
            HttpStatusCode.Accepted,
            (
                await Post(
                    client,
                    "/webhooks/quiet",
                    "QUIET-MARK"u8.ToArray(),
                    "text/plain",
                    ("Authorization", "Bearer synthetic-quiet")
                )
            ).StatusCode
        );
        await Task.Delay(300);
        Assert.Equal(0, provider.RequestCount);
        // ... and is read with the next turn.
        Assert.Equal(
            HttpStatusCode.Accepted,
            (
                await Post(
                    client,
                    "/webhooks/loud",
                    "LOUD-MARK"u8.ToArray(),
                    "text/plain",
                    ("Authorization", "Bearer synthetic-loud")
                )
            ).StatusCode
        );
        var request = await provider.RequestAt(0).WaitAsync(TimeSpan.FromSeconds(10));
        Assert.True(request.Body.IndexOf("QUIET-MARK", StringComparison.Ordinal) >= 0);
        Assert.True(
            request.Body.IndexOf("QUIET-MARK", StringComparison.Ordinal)
                < request.Body.IndexOf("LOUD-MARK", StringComparison.Ordinal)
        );

        // Status is administrator-only, describes each webhook and never includes secrets.
        var status = await admin.GetAsync("/api/webhooks");
        var text = await status.Content.ReadAsStringAsync();
        foreach (
            var secret in new[]
            {
                "synthetic-handler",
                "synthetic-ghscript",
                "synthetic-quiet",
                "synthetic-loud",
            }
        )
            Assert.DoesNotContain(secret, text);
        var quiet = await Hook("quiet");
        Assert.False(quiet["wake"]!.GetValue<bool>());
        Assert.Equal("delivered", SessionWait.Text(quiet["deliveries"]![0]!["outcome"]));
        Assert.EndsWith("/webhooks/quiet", SessionWait.Text(quiet["url"]));
        Assert.Equal("main", SessionWait.Text(quiet["targetSessionId"]));
        Assert.Equal("github", SessionWait.Text((await Hook("ghscript"))["verify"]));
        Assert.Null(handler["script"]!["args"]);
        Assert.Equal(
            HttpStatusCode.Unauthorized,
            (await client.GetAsync("/api/webhooks")).StatusCode
        );
        using var hookCredential = Client(host);
        hookCredential.DefaultRequestHeaders.Authorization = new("Bearer", "synthetic-loud");
        Assert.Equal(
            HttpStatusCode.Unauthorized,
            (await hookCredential.GetAsync("/api/webhooks")).StatusCode
        );

        // A wrong secret is counted, not listed.
        Assert.Equal(
            HttpStatusCode.Unauthorized,
            (
                await Post(
                    client,
                    "/webhooks/loud",
                    "x"u8.ToArray(),
                    "text/plain",
                    ("Authorization", "Bearer wrong")
                )
            ).StatusCode
        );
        var loud = await Hook("loud");
        Assert.Equal(1, loud["unauthorized"]!.GetValue<int>());
        Assert.Single(loud["deliveries"]!.AsArray());
    }
}
