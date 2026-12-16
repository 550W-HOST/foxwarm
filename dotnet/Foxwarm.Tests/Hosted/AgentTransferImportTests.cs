using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Transfer;
using Foxwarm.Transfer;
using static Foxwarm.Tests.AgentTransferHttpTests;
using static Foxwarm.Tests.PortablePackageTests;

namespace Foxwarm.Tests.Hosted;

[Trait("Backend", "postgres")]
[Collection("Transfer process environment")]
public sealed partial class AgentTransferImportTests
{
    internal static string Hash(ReadOnlySpan<byte> bytes) =>
        Convert.ToHexStringLower(SHA256.HashData(bytes));

    internal static JsonObject Declare(byte[] bytes) =>
        new()
        {
            ["requestId"] = Guid.NewGuid().ToString(),
            ["operation"] = "import",
            ["bytes"] = bytes.Length,
            ["partSha256"] = new JsonArray(
                bytes
                    .Chunk(TransferReadStream.PartBytes)
                    .Select(part => (JsonNode?)Hash(part))
                    .ToArray()
            ),
        };

    internal static async Task Part(
        HttpClient client,
        string path,
        byte[] bytes,
        int index = 0,
        HttpStatusCode status = HttpStatusCode.NoContent
    )
    {
        using var body = new ByteArrayContent(bytes);
        body.Headers.ContentType = new("application/octet-stream");
        using var result = await client.PutAsync(path + "/parts/" + index, body);
        Assert.True(
            result.StatusCode == status,
            $"{(int)result.StatusCode} {await result.Content.ReadAsStringAsync()}"
        );
    }

    internal static async Task<string> Upload(HttpClient client, byte[] bytes)
    {
        var declaration = Declare(bytes);
        var job = await Job(await client.PostAsJsonAsync(Endpoint, declaration));
        var path = Endpoint + "/" + job["id"];
        int i = 0;
        foreach (var part in bytes.Chunk(TransferReadStream.PartBytes))
            await Part(client, path, part, i++);
        return path;
    }

    internal static async Task<JsonObject> Plan(
        HttpClient client,
        string path,
        string? name = null,
        string state = "preview"
    )
    {
        var body = new JsonObject();
        if (name != null)
            body["importAs"] = name;
        var job = await Job(await client.PostAsJsonAsync(path + "/plan", body));
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(60));
        while (job["state"]!.ToString() == "validating")
        {
            await Task.Delay(80, limit.Token);
            job = await Job(await client.GetAsync(path, limit.Token), HttpStatusCode.OK);
        }
        Assert.True((string?)job["state"] == state, job.ToJsonString());
        return job;
    }

    internal static JsonObject Confirm(JsonObject job) =>
        new()
        {
            ["requestId"] = Guid.NewGuid().ToString(),
            ["planRevision"] = (string)job["planRevision"]!,
            ["reviewed"] = true,
        };

    // The harness drives retirement explicitly. Leave the old runtime serving
    // until the worker has completed preparation and armed the next grant.
    internal static async Task AwaitHandoff(HttpClient client, string path)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromMinutes(6));
        while (true)
        {
            var status = await Job(await client.GetAsync(path, timeout.Token), HttpStatusCode.OK);
            Assert.True((string?)status["state"] == "confirmed", status.ToJsonString());
            if ((string?)status["progress"]!["phase"] == "confirmed")
                return;
            await Task.Delay(100, timeout.Token);
        }
    }

    private static Task<HostedRuntimeHarness.Runtime> Start(
        HostedRuntimeHarness harness,
        Func<Task>? restart = null
    ) =>
        harness.StartAsync(
            PostgresServer.Tenant,
            restartForTransfer: restart ?? (() => Task.CompletedTask)
        );

    [Fact]
    public async Task Resumes_seals_and_confirms_only_the_current_conflict_free_review()
    {
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        var bytes = await File.ReadAllBytesAsync(MainSample);
        var request = Declare(bytes);
        string path;
        await using (var initial = await Start(harness))
        {
            var client = initial.Client;
            var created = await Job(await client.PostAsJsonAsync(Endpoint, request));
            Assert.Equal("receiving", (string?)created["state"]);
            Assert.Equal(0, (int)Assert.Single(created["missingParts"]!.AsArray())!);
            path = Endpoint + "/" + created["id"];
            await Job(
                await client.PostAsJsonAsync(path + "/plan", new { }),
                HttpStatusCode.Conflict
            );
            await Part(client, path, bytes[..^1], status: HttpStatusCode.BadRequest);
            await Part(client, path, new byte[bytes.Length], status: HttpStatusCode.Conflict);
            await Part(client, path, bytes);
        }
        using var handoffs = new SemaphoreSlim(0);
        await using var owner = await Start(
            harness,
            () =>
            {
                handoffs.Release();
                return Task.CompletedTask;
            }
        );
        var next = owner.Client;
        var same = await Job(await next.PostAsJsonAsync(Endpoint, request));
        Assert.Empty(same["missingParts"]!.AsArray());
        Assert.Equal(path, Endpoint + "/" + same["id"]);
        await Part(next, path, bytes);
        var blocked = await Plan(next, path);
        Assert.Null(blocked["planRevision"]);
        Assert.Equal(
            "name_required",
            (string?)Assert.Single(blocked["report"]!["conflicts"]!.AsArray())!["code"]
        );
        Assert.True((bool)blocked["report"]!["requiresName"]!);
        var review = await Plan(next, path, "previous");
        Assert.Equal(Hash(bytes), (string?)review["sha256"]);
        Assert.Equal(0, (int)review["report"]!["conflictCount"]!);
        Assert.NotNull(review["report"]!["review"]!["skills"]);
        Assert.Null(review["partSha256"]);
        Assert.Null(review["import"]);
        Assert.NotNull(review["planRevision"]);
        await Part(next, path, bytes, status: HttpStatusCode.Conflict);
        var revised = await Plan(next, path, "another");
        var current = Confirm(revised);
        await Job(
            await next.PostAsJsonAsync(path + "/commit", Confirm(review)),
            HttpStatusCode.Conflict
        );
        var approved = await Job(await next.PostAsJsonAsync(path + "/commit", current));
        Assert.Equal("confirmed", (string?)approved["state"]);
        Assert.Null(approved["import"]);
        Assert.True(await handoffs.WaitAsync(TimeSpan.FromSeconds(5)));
        // The first hand-off didn't retire the owner. Repeating this exact confirmation
        // can request the same retirement, without issuing another approval.
        await Job(await next.PostAsJsonAsync(path + "/commit", current));
        Assert.True(await handoffs.WaitAsync(TimeSpan.FromSeconds(5)));
        await Job(await next.DeleteAsync(path), HttpStatusCode.Conflict);
        Assert.Null(owner.Main.Sessions.Catalog.Get("another/work"));
    }

    [Fact]
    public async Task A_fresh_grant_publishes_once_before_normal_startup()
    {
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        string path;
        JsonObject commit;
        await using (var owner = await Start(harness))
        {
            path = await Upload(owner.Client, await File.ReadAllBytesAsync(MainSample));
            var job = await Plan(owner.Client, path, "previous");
            commit = Confirm(job);
            await Job(await owner.Client.PostAsJsonAsync(path + "/commit", commit));
            await AwaitHandoff(owner.Client, path);
        }
        for (int i = 0; i < 2; i++)
        {
            await using var next = await Start(harness);
            var status = await Job(await next.Client.GetAsync(path), HttpStatusCode.OK);
            Assert.True((string?)status["state"] == "complete", status.ToJsonString());
            Assert.Equal(
                "example",
                (string?)Assert.Single(status["report"]!["details"]!.AsArray())!["name"]
            );
            Assert.Null(status["report"]!["review"]);
            Assert.Equal(
                "previous/work",
                (string?)next.Main.Sessions.Catalog.Resolve("previous/old")["sessionId"]
            );
            Assert.Equal(
                "Work",
                (string?)next.Main.Sessions.Catalog.Get("previous/work")!["displayName"]
            );
            Assert.Contains(
                "Saved.",
                (await next.Main.Sessions.RequiredAsync("previous/work"))
                    .Entry.Snapshot()
                    .History[0]
                    .ToJson()
                    .ToJsonString()
            );
            var storage = Assert.IsType<PostgresStorageContext>(next.Main.Sessions.Storage);
            Assert.Equal(
                new byte[] { 0, 255, 13, 10 },
                (await storage.AgentFiles.ReadAsync("previous", "docs/raw", default)).Bytes
            );
            storage.Database.Read(tx =>
            {
                Assert.Equal(1L, tx.Scalar("SELECT count(*) FROM agent_import_charges"));
                Assert.Equal(
                    1L,
                    tx.Scalar("SELECT count(*) FROM task_notes WHERE \"taskId\"='task_example'")
                );
                Assert.Equal(
                    "previous/work",
                    tx.Scalar("SELECT \"ownerSessionId\" FROM tasks WHERE id='task_example'")
                );
                Assert.True((bool)ImportKeys.Document(tx, "timers")["timers"]![0]!["paused"]!);
                return true;
            });
            Assert.Equal(
                "complete",
                (string?)
                    (await Job(await next.Client.PostAsJsonAsync(path + "/commit", commit)))[
                        "state"
                    ]
            );
        }
    }

    [Fact]
    public async Task A_bad_trailer_never_yields_an_approvable_preview()
    {
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        await using var owner = await Start(harness);
        var bytes = await File.ReadAllBytesAsync(MainSample);
        bytes[^2] ^= 1;
        var path = await Upload(owner.Client, bytes);
        var job = await Plan(owner.Client, path, "previous", "failed");
        Assert.Equal("invalid_package", (string?)job["error"]!["code"]);
        Assert.Null(job["planRevision"]);
        await Job(await owner.Client.DeleteAsync(path));
        Assert.Null(owner.Main.Sessions.Catalog.Get("previous/work"));
    }
}
