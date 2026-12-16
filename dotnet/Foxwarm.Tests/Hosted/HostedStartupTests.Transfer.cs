using System.Diagnostics;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Lease;
using Foxwarm.Hosted.Runtimes;
using Foxwarm.Sessions;
using Foxwarm.Storage;
using static Foxwarm.Tests.AgentTransferHttpTests;
using static Foxwarm.Tests.Hosted.AgentTransferImportTests;

namespace Foxwarm.Tests.Hosted;

public sealed partial class HostedStartupTests
{
    private static async Task<Replica> StartTransferReplica(
        HostedTestDatabase db,
        HostedFiles files,
        string deploymentExtra = ""
    )
    {
        const string slug = PostgresServer.Tenant;
        await db.ExecuteOwnerAsync(
            $"INSERT INTO tenant_hostnames(tenant_id,hostname,kind) SELECT tenant_id,'{slug}.test','primary' FROM tenants WHERE name='{slug}' ON CONFLICT DO NOTHING"
        );
        var local = new IPEndPoint(IPAddress.Loopback, 0);
        var deployment = DeploymentConfiguration.Parse(
            "url: 'http://{slug}.test'\nblobs: {backend: postgres}\nhealth: {port: 3081}\negress: {allow: {hosted: [127.0.0.1]}}\n"
                + deploymentExtra
        );
        var runtimes = new List<IHostedRuntime>();
        var replica = new TenantReplica(
            new TenantReplicaOptions(
                "transfer",
                null,
                local,
                local,
                s => $"http://{s}.test",
                LeaseTimings.Default,
                TimeSpan.FromSeconds(8),
                AgentCatalog.ReaderVersion
            )
            {
                Mesh = new(
                    local,
                    "127.0.0.1",
                    System.Security.Cryptography.RandomNumberGenerator.GetBytes(32)
                ),
            },
            db.OpenApp(),
            db.AppConnectionString,
            async (context, ct) =>
            {
                var host = await HostedEntry.CreateTenantRuntimeAsync(
                    context,
                    files.Bootstrap,
                    deployment,
                    ct
                );
                runtimes.Add(host);
                return host;
            },
            Console.Error.WriteLine,
            code => throw new InvalidOperationException("Unexpected shutdown " + code)
        );
        var stop = new CancellationTokenSource();
        var run = replica.RunAsync(stop.Token);
        await replica.Serving.WaitAsync(TimeSpan.FromSeconds(30));
        return new(replica, run, stop, replica.Activations!.ActivateAsync(slug), runtimes);
    }

    [Fact]
    public async Task Pausing_transfer_admissions_preserves_downloads_cleanup_and_unfreeze()
    {
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        using var temp = new TempDirectory();
        var files = HostedFiles.Create(temp.Path);
        var request = Request("main", "migrate");
        string? path = null;
        foreach (var open in new[] { true, false })
        {
            var replica = await StartTransferReplica(
                db,
                files,
                $"agentTransfers: {{admissions: {open}}}\n"
            );
            try
            {
                await replica.Activation.WaitAsync(TimeSpan.FromSeconds(30));
                var host = (MainHostRuntime)replica.Runtimes.Single();
                using var client = SearchClient(replica, host.Host.Sessions.Storage);
                var status = await client.GetFromJsonAsync<JsonObject>("api/setup/status");
                Assert.Equal(
                    open,
                    (bool)status!["capabilities"]!["agentTransfers"]!["admissions"]!
                );
                if (open)
                {
                    var started = await Job(await client.PostAsJsonAsync(Endpoint, request));
                    var ready = await Finish(client, started);
                    path = Endpoint + "/" + ready["id"];
                    continue;
                }

                Assert.True(await Frozen(client, "main"));
                var replay = await Job(await client.PostAsJsonAsync(Endpoint, request));
                Assert.Equal(path, Endpoint + "/" + replay["id"]);
                var package = await client.GetByteArrayAsync(path + "/content");
                Assert.NotEmpty(package);
                await Job(await client.DeleteAsync(path));
                await Job(
                    await client.PostAsync("api/agents/main/unfreeze", null),
                    HttpStatusCode.OK
                );
                Assert.False(await Frozen(client, "main"));
                foreach (var job in new[] { Request("main"), Declare(package) })
                {
                    var refusal = await Job(
                        await client.PostAsJsonAsync(Endpoint, job),
                        HttpStatusCode.ServiceUnavailable
                    );
                    Assert.Equal("admissions_closed", (string?)refusal["code"]);
                }
            }
            finally
            {
                replica.Stop.Cancel();
                Assert.Equal(
                    HostedExit.Stopped,
                    await replica.Run.WaitAsync(TimeSpan.FromSeconds(30))
                );
            }
        }
    }

    private static async Task AwaitPublication(
        HttpClient client,
        string path,
        CancellationToken token
    )
    {
        while (true)
        {
            await Task.Delay(50, token);
            using var response = await client.GetAsync(path, token);
            if (
                response.StatusCode
                is HttpStatusCode.ServiceUnavailable
                    or HttpStatusCode.BadGateway
                    or HttpStatusCode.TooManyRequests
            )
                continue;
            var job = await Job(response, HttpStatusCode.OK);
            if ((string?)job["state"] is "applying" or "confirmed")
                continue;
            Assert.True((string?)job["state"] == "complete", job.ToJsonString());
            return;
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Confirmed_import_hands_off_the_generation_then_indexes_and_continues_the_imported_Session(
        bool referenceSize
    )
    {
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        var db = harness.Database;
        using var temp = new TempDirectory();
        var files = HostedFiles.Create(temp.Path);
        await using var peer = await VectorEmbeddingPeer.StartAsync();
        await SeedSearchArchiveAsync(
            db,
            files,
            $"vector: {{enabled: true, baseUrl: '{peer.BaseUrl}', lexicalIndex: true, hybridSearch: true}}\nvectorMaintenance: false\n",
            harness.Models
        );
        var package = Path.Combine(temp.Path, "portable.fwagent");
        if (referenceSize)
            await ExportReference(harness, package);
        var replica = await StartTransferReplica(db, files);
        try
        {
            var initial = await replica.Activation.WaitAsync(TimeSpan.FromSeconds(30));
            MainHostRuntime Owner() => (MainHostRuntime)replica.Runtimes.Last();
            using var client = SearchClient(replica, Owner().Host.Sessions.Storage);
            await HostedRuntimeHarness.TurnsAsync(client, "retained-chat", 1);
            var release = new TaskCompletionSource(
                TaskCreationOptions.RunContinuationsAsynchronously
            );
            harness.HoldModelReplies = release.Task;
            var requests = harness.ModelRequests;
            var started = await client.PostAsJsonAsync(
                "api/sessions/retained-chat/message",
                new { text = "Unrelated work" }
            );
            Assert.Equal(HttpStatusCode.Accepted, started.StatusCode);
            await WaitUntilAsync(
                () => harness.ModelRequests > requests,
                TimeSpan.FromSeconds(15),
                "the unrelated turn"
            );
            using var sample = Process.GetCurrentProcess();
            var baseline = sample.WorkingSet64;
            long peak = baseline;
            using var stop = new CancellationTokenSource(TimeSpan.FromMinutes(5));
            async Task Observe()
            {
                while (!stop.IsCancellationRequested)
                {
                    sample.Refresh();
                    peak = Math.Max(peak, sample.WorkingSet64);
                    await Task.Delay(50);
                }
            }
            var observed = referenceSize ? Observe() : Task.CompletedTask;
            try
            {
                var path = referenceSize
                    ? await UploadReference(client, package)
                    : await Upload(
                        client,
                        await File.ReadAllBytesAsync(PortablePackageTests.MainSample)
                    );
                var preview = await Plan(client, path, "previous");
                Assert.True(preview["planRevision"] != null, preview.ToJsonString());
                var busy = await Job(
                    await client.PostAsJsonAsync(path + "/commit", Confirm(preview)),
                    HttpStatusCode.Conflict
                );
                Assert.Equal("busy", (string?)busy["code"]);
                Assert.Contains(busy["sessionIds"]!.AsArray(), s => (string?)s == "retained-chat");
                Assert.Single(replica.Runtimes);
                release.TrySetResult();
                await WaitUntilAsync(
                    () => !Owner().Host.Sessions.HasDrainWork,
                    TimeSpan.FromSeconds(10),
                    "the unrelated turn to settle"
                );
                var retained = await client.GetStringAsync("api/sessions/retained-chat/history");
                var watch = Stopwatch.StartNew();
                await Job(await client.PostAsJsonAsync(path + "/commit", Confirm(preview)));
                using var until = new CancellationTokenSource(TimeSpan.FromSeconds(120));
                await AwaitPublication(client, path, until.Token);
                watch.Stop();
                stop.Cancel();
                await observed;
                Console.Error.WriteLine(
                    $"[transfer] Commit through available: {watch.ElapsedMilliseconds} ms; package={preview["bytes"]} bytes; host RSS: {baseline >> 20} to {peak >> 20} MiB."
                );
                Assert.Equal(2, replica.Runtimes.Count);
                Assert.True(
                    ((PostgresStorageContext)Owner().Host.Sessions.Storage).Database.Epoch
                        > initial.Id.Epoch
                );
                if (referenceSize)
                    await VerifyReference(Owner().Host.Sessions, preview);
                var search =
                    "api/history/search?query="
                    + (referenceSize ? "Turn" : "Saved")
                    + "&agentName=previous&limit=1";
                while (true)
                {
                    var result = await client.GetFromJsonAsync<JsonObject>(search, until.Token);
                    if (
                        result!["results"]!
                            .AsArray()
                            .Any(hit => (string?)hit!["sessionId"] == "previous/work")
                    )
                        break;
                    await Task.Delay(75, until.Token);
                }
                var prior = harness.ModelRequests;
                var sent = await client.PostAsJsonAsync(
                    "api/sessions/previous%2Fwork/message",
                    new { text = "Continue with the next turn." }
                );
                Assert.True(
                    sent.StatusCode == HttpStatusCode.Accepted,
                    await sent.Content.ReadAsStringAsync()
                );
                await WaitUntilAsync(
                    () => harness.ModelRequests > prior,
                    TimeSpan.FromSeconds(20),
                    "a post-import model request"
                );
                var owner = await Owner().Host.Sessions.RequiredAsync("previous/work");
                await WaitUntilAsync(
                    () =>
                        !owner.Processing
                        && owner.Entry.Snapshot().History.Count >= (referenceSize ? 4 : 3),
                    TimeSpan.FromSeconds(20),
                    "the post-import reply"
                );
                Assert.Contains("Turn 0", retained);
                Assert.Contains("Unrelated work", retained);
                Assert.Equal(
                    retained,
                    await client.GetStringAsync("api/sessions/retained-chat/history")
                );
            }
            finally
            {
                stop.Cancel();
                release.TrySetResult();
                await observed;
            }
        }
        finally
        {
            replica.Stop.Cancel();
            Assert.Equal(HostedExit.Stopped, await replica.Run.WaitAsync(TimeSpan.FromSeconds(30)));
        }
    }
}
