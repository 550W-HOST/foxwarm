using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class CliArchiveMigrationTests
{
    [Fact]
    public async Task Restart_after_torn_row_recovery_keeps_the_TypeScript_number_and_marker()
    {
        using var temp = new TempDirectory();
        var logs = Directory.CreateDirectory(Path.Combine(temp.Path, "state", "logs", "sessions"));
        // JSON.stringify(2 ** 60) in both the old SQLite row and the recovery digest.
        const string prefix = """{"v":1,"kind":"message","sessionId":"s","agent":"main","seq":1,"timestamp":1,"role":"user","message":{"role":"user","parts":[{"text":"unfinished""";
        const string record = """{"v":1,"kind":"message","sessionId":"s","agent":"main","seq":1,"timestamp":1,"role":"user","message":{"role":"user","parts":[{"text":"ok","id":1152921504606847000}]}}""";
        await File.WriteAllTextAsync(Path.Combine(logs.FullName, "s.jsonl"), prefix + record + "\n");
        var imported = await SqliteArchiveMessageStore.ImportLegacyAsync(temp.Path);
        var recovery = imported.Single()["recoveredRecords"]![0]!;
        Assert.True(recovery["insertedIntoSqlite"]!.GetValue<bool>());
        const string canonical = """{"agent":"main","kind":"message","message":{"parts":[{"id":1152921504606847000,"text":"ok"}],"role":"user"},"role":"user","seq":1,"sessionId":"s","timestamp":1,"v":1}""";
        Assert.Equal(
            LlmRequestJournalStore.Sha256(canonical),
            "sha256:" + recovery["payloadSha256"]!.GetValue<string>()
        );
        await Migrate(temp.Path);
        var archive = new SqliteArchiveMessageStore(Database(temp.Path), "s");
        Assert.Contains("1152921504606847000", archive.ReadMessages().Single().MessageJson);
    }

    private static async Task Migrate(string root)
    {
        await using var journal = new LlmRequestJournalStore(root);
        await SqliteOnlyArchivesMigration.RunAsync(root, journal);
    }

    private static string Database(string root) => Path.Combine(root, "state/archive-store.sqlite");
}
