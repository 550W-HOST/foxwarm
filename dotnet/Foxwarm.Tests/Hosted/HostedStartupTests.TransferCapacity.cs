using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Postgres.Authority;
using Foxwarm.Hosted.Transfer;
using Foxwarm.Sessions;
using Foxwarm.Transfer;
using static Foxwarm.Tests.AgentTransferHttpTests;
using static Foxwarm.Tests.Hosted.AgentTransferImportTests;

namespace Foxwarm.Tests.Hosted;

public sealed partial class HostedStartupTests
{
    private static async Task ExportReference(HostedRuntimeHarness harness, string package)
    {
        await using var source = await harness.StartAsync("exporter");
        await harness.InstallModelsAsync(source);
        var manager = source.Main.Sessions;
        var storage = (PostgresStorageContext)manager.Storage;
        await HostedRuntimeHarness.TurnsAsync(source.Client, "work", 1);
        Assert.InRange(
            await AgentTransferCapacityTests.SeedColdAgentAsync(storage, distinctFiles: true),
            16_000_000,
            16_010_000
        );
        await storage.AgentFiles.WriteAsync(
            "main",
            "memory/notes.md",
            "remember this"u8.ToArray(),
            null,
            default
        );
        await storage.AgentFiles.WriteAsync(
            "main",
            "skills/reading/SKILL.md",
            "read this"u8.ToArray(),
            null,
            default
        );
        manager.Secrets!.Store.Create("omitted", "synthetic-source-secret", null, "main");
        await manager.Tasks.ExecuteAsync(
            new()
            {
                ["action"] = "create",
                ["ownerSessionId"] = "work",
                ["title"] = "Carry this task",
            },
            "work",
            anchor: 0
        );
        await manager.Timers.CreateAsync(
            Timers.MainTimers.CreateRow(
                "work",
                new() { ["message"] = "Review this", ["at"] = TransferJob.Now + 3_600_000 },
                new()
            ),
            default
        );
        var job = await Finish(
            source.Client,
            await Job(await source.Client.PostAsJsonAsync(Endpoint, Request("main")))
        );
        Assert.False(await Frozen(source.Client, "main"));
        await using var content = await source.Client.GetStreamAsync(
            Endpoint + "/" + job["id"] + "/content"
        );
        await using var output = File.Create(package);
        await content.CopyToAsync(output);
        Assert.Equal((long)job["bytes"]!, output.Length);
        Assert.True(output.Length > 335L << 20);
    }

    internal static async Task<string> UploadReference(HttpClient client, string package)
    {
        await using var file = File.OpenRead(package);
        var hashes = new JsonArray();
        var buffer = new byte[TransferReadStream.PartBytes];
        async Task<int> Read()
        {
            int n = (int)Math.Min(buffer.Length, file.Length - file.Position);
            await file.ReadExactlyAsync(buffer.AsMemory(0, n));
            return n;
        }
        while (file.Position < file.Length)
        {
            int n = await Read();
            hashes.Add(Hash(buffer.AsSpan(0, n)));
        }
        var declaration = new JsonObject
        {
            ["requestId"] = Guid.NewGuid().ToString(),
            ["operation"] = "import",
            ["bytes"] = file.Length,
            ["partSha256"] = hashes,
        };
        var job = await Job(await client.PostAsJsonAsync(Endpoint, declaration));
        var path = Endpoint + "/" + job["id"];
        file.Position = 0;
        int index = 0;
        while (file.Position < file.Length)
        {
            int n = await Read();
            await Part(client, path, n == buffer.Length ? buffer : buffer[..n], index++);
            await Task.Delay(20); // Stay within the ordinary tenant request budget.
        }
        return path;
    }

    private static async Task VerifyReference(SessionManager manager, JsonObject preview)
    {
        var report = preview["report"]!;
        Assert.Equal("main", (string?)report["sourceAgent"]);
        Assert.Contains(
            report["review"]!["memory"]!.AsArray(),
            row => (string?)row == "memory/notes.md"
        );
        Assert.Contains(report["review"]!["skills"]!.AsArray(), row => (string?)row == "reading");
        Assert.Contains(report["details"]!.AsArray(), s => (string?)s!["name"] == "omitted");
        var storage = (PostgresStorageContext)manager.Storage;
        var expected = new byte[8 << 20];
        new Random(7).NextBytes(expected);
        for (int i = 0; i < 40; i++)
        {
            expected[0] = (byte)i;
            var file = await storage.AgentFiles.ReadAsync("previous", "data-" + i, default);
            Assert.True(file.Bytes.AsSpan().SequenceEqual(expected));
        }
        Assert.Equal(
            "remember this"u8.ToArray(),
            (await storage.AgentFiles.ReadAsync("previous", "memory/notes.md", default)).Bytes
        );
        Assert.Equal(
            "read this"u8.ToArray(),
            (
                await storage.AgentFiles.ReadAsync("previous", "skills/reading/SKILL.md", default)
            ).Bytes
        );
        var root = await storage.Database.ReadAsync(
            async (tx, ct) =>
            {
                var head = await PgSessionRows.ReadHeadAsync(tx, "previous/book", false, true, ct);
                return (await PgSessionRows.AssembleAsync(tx, head!, true, ct)).Document;
            }
        );
        Assert.False((bool)root["busy"]!);
        Assert.Empty(root["queue"]!.AsArray());
        Assert.Equal(16, root["history"]!.AsArray().Count);
        var text = new string('a', 1_000_000);
        int seq = 0;
        foreach (var message in root["history"]!.AsArray())
        {
            Assert.True(
                text.Equals((string?)message!["parts"]![0]!["text"], StringComparison.Ordinal)
            );
            Assert.Equal(++seq, (int)message["__meta"]!["seq"]!);
        }
        storage.Database.Read(tx =>
        {
            Assert.Equal(
                1L,
                tx.Scalar(
                    "SELECT count(*) FROM tasks WHERE title='Carry this task' AND \"ownerSessionId\"='previous/work' AND \"assignmentNotificationStatus\" IS NULL"
                )
            );
            var timer = Assert.Single(ImportKeys.Document(tx, "timers")["timers"]!.AsArray());
            Assert.True((bool)timer!["paused"]!);
            Assert.Equal("previous/work", (string?)timer["sessionId"]);
            Assert.DoesNotContain("omitted", ImportKeys.Document(tx, "secrets").ToJsonString());
            Assert.Equal(
                1L,
                tx.Scalar("SELECT count(*) FROM archive_messages WHERE session_id='main/retained'")
            );
            Assert.True(
                (long)
                    tx.Scalar(
                        "SELECT count(*) FROM archive_messages WHERE session_id='previous/work'"
                    )! >= 2
            );
            Assert.True(
                (long)
                    tx.Scalar(
                        "SELECT sum(bytes)::bigint FROM agent_import_charges WHERE content_key LIKE 'complete:%'"
                    )! > (335L << 20)
            );
            return true;
        });
    }
}
