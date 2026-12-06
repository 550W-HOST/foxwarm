using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Tests;

public sealed class PersistencePrimitiveTests
{
    [Fact]
    public void AuthorityDocumentPreservesOpenJsonAndRejectsKnownUnsupportedState()
    {
        var root = FixtureAuthority();
        root["futureTopLevel"] = new JsonObject
        {
            ["2"] = "two",
            ["10"] = "ten",
            ["enabled"] = true,
        };
        ((JsonObject)((JsonObject)((JsonArray)root["history"]!)[0]!)["__meta"]!)["futureMeta"] =
            12.5;
        var document = SessionAuthorityDocument.FromNode(root, Fixture.SessionId);
        var roundTrip = JsonNode.Parse(document.ToJson()) as JsonObject;
        Assert.True(JsonNode.DeepEquals(root, roundTrip));

        var mailbox = (JsonObject)root.DeepClone();
        mailbox["lastAppliedMailboxId"] = -1;
        Assert.Throws<InvalidDataException>(() =>
            SessionAuthorityDocument.FromNode(mailbox, Fixture.SessionId)
        );
        var queue = (JsonObject)root.DeepClone();
        ((JsonArray)queue["queue"]!).Add(
            new JsonObject
            {
                ["type"] = "user",
                ["parts"] = new JsonArray(
                    new JsonObject { ["text"] = "later", ["opaque"] = "preserved" }
                ),
                ["futureQueue"] = new JsonObject { ["keep"] = true },
            }
        );
        var queued = SessionAuthorityDocument.FromNode(queue, Fixture.SessionId).CloneRoot();
        Assert.True(JsonNode.DeepEquals(queue["queue"], queued["queue"]));
        var compact = (JsonObject)root.DeepClone();
        ((JsonArray)compact["queue"]!).Add(new JsonObject { ["type"] = "compact-commit" });
        var signals = SessionAuthorityDocument.FromNode(compact, Fixture.SessionId).CloneRoot();
        Assert.Equal(
            "compact-commit",
            signals["queue"]!.AsArray().Last()!["type"]!.GetValue<string>()
        );
        var signal = SessionQueueJson.FromJson(signals["queue"]!.AsArray().Last()!.AsObject());
        Assert.Equal(QueueItemType.CompactCommit, signal.Type);
        Assert.Null(signal.CompactOwner);
        var block = (JsonObject)root.DeepClone();
        ((JsonObject)((JsonObject)((JsonArray)block["history"]!)[0]!)["__meta"]!)["contextBlock"] =
            new JsonObject { ["id"] = 1 };
        Assert.Throws<UnsupportedSessionAuthorityException>(() =>
            SessionAuthorityDocument.FromNode(block, Fixture.SessionId)
        );
        var preserved = (JsonObject)root.DeepClone();
        ((JsonObject)((JsonObject)((JsonArray)preserved["history"]!)[0]!)["__meta"]!)[
            "preservedFromBlockId"
        ] = 1;
        var preservedRoundTrip = SessionAuthorityDocument
            .FromNode(preserved, Fixture.SessionId)
            .CloneRoot();
        Assert.True(JsonNode.DeepEquals(preserved, preservedRoundTrip));
        var version = (JsonObject)root.DeepClone();
        version["sessionStateVersion"] = 2;
        Assert.Throws<UnsupportedSessionAuthorityException>(() =>
            SessionAuthorityDocument.FromNode(version, Fixture.SessionId)
        );
    }

    [Theory]
    [InlineData(AtomicJsonWriteStage.BeforeTempWrite)]
    [InlineData(AtomicJsonWriteStage.AfterTempFileSync)]
    [InlineData(AtomicJsonWriteStage.BeforeRename)]
    public void AtomicWriterClassifiesPreRenameFailuresAsUncommitted(
        AtomicJsonWriteStage failedStage
    )
    {
        using var temp = new TempDirectory();
        var baseline = SessionAuthorityDocument.FromNode(FixtureAuthority(), Fixture.SessionId);
        var path = new AtomicJsonFile(temp.Path, "state/sessions/c1/fixture.json");
        path.Write(baseline);
        var changedRoot = FixtureAuthority();
        changedRoot["futureTopLevel"] = "new";
        var changed = SessionAuthorityDocument.FromNode(changedRoot, Fixture.SessionId);
        var failing = new AtomicJsonFile(
            temp.Path,
            "state/sessions/c1/fixture.json",
            stage =>
            {
                if (stage == failedStage)
                    throw new IOException("injected precommit failure");
            }
        );
        Assert.Throws<IOException>(() => failing.Write(changed));
        Assert.True(
            JsonNode.DeepEquals(baseline.CloneRoot(), path.Read(Fixture.SessionId).CloneRoot())
        );
        Assert.Empty(Directory.GetFiles(Path.GetDirectoryName(path.FilePath)!, "*.tmp-*"));
    }

    [Theory]
    [InlineData(AtomicJsonWriteStage.AfterRenameBeforeDirectorySync)]
    [InlineData(AtomicJsonWriteStage.AfterDirectorySync)]
    public void AtomicWriterClassifiesPostRenameFailuresAsCommitted(
        AtomicJsonWriteStage failedStage
    )
    {
        using var temp = new TempDirectory();
        var changedRoot = FixtureAuthority();
        changedRoot["futureTopLevel"] = "published";
        var changed = SessionAuthorityDocument.FromNode(changedRoot, Fixture.SessionId);
        var failing = new AtomicJsonFile(
            temp.Path,
            "state/sessions/c1/fixture.json",
            stage =>
            {
                if (stage == failedStage)
                    throw new IOException("injected postcommit failure");
            }
        );
        var error = Assert.Throws<AuthorityCommittedException>(() => failing.Write(changed));
        Assert.True(error.AuthorityCommitted);
        Assert.True(
            JsonNode.DeepEquals(changed.CloneRoot(), failing.Read(Fixture.SessionId).CloneRoot())
        );
    }

    internal static JsonObject FixtureAuthority(IReadOnlyList<JsonObject>? messages = null)
    {
        var history = new JsonArray(
            (messages ?? [Fixture.Message(1, "one", 1000)])
                .Select(message => (JsonNode)message.DeepClone())
                .ToArray()
        );
        return new JsonObject
        {
            ["sessionStateVersion"] = 1,
            ["history"] = history,
            ["persistentMemorySnapshot"] = "fixture snapshot",
            ["promptCacheKey"] = "fixture-cache-key",
            ["stats"] = new JsonObject
            {
                ["totalCachedTokens"] = 0,
                ["totalInputTokens"] = 0,
                ["totalOutputTokens"] = 0,
                ["lastUsage"] = null,
            },
            ["busy"] = false,
            ["queue"] = new JsonArray(),
            ["meta"] = new JsonObject
            {
                ["lastMessageTime"] = 1000,
                ["messageCount"] = history.Count,
            },
            ["currentNode"] = "master",
            ["agent"] = "main",
            ["historyVersion"] = 0,
            ["nextMessageSeq"] = history.Count + 1,
            ["nextBlockId"] = 1,
            ["lastAppliedMailboxId"] = 0,
        };
    }
}

internal static class Fixture
{
    public const string SessionId = "c1/fixture";

    public static JsonObject Message(int seq, string text, double timestamp) =>
        new()
        {
            ["role"] =
                seq == 3 ? "tool"
                : seq == 2 || seq == 4 ? "model"
                : "user",
            ["parts"] = new JsonArray(new JsonObject { ["text"] = text }),
            ["__meta"] = new JsonObject { ["timestamp"] = timestamp, ["seq"] = seq },
        };

    public static ArchiveMessageRecord Record(int seq, string text, double timestamp)
    {
        var message = Message(seq, text, timestamp);
        return ArchiveMessageRecord.Create(SessionId, "main", seq, timestamp, message);
    }
}

internal sealed class TempDirectory : IDisposable
{
    public TempDirectory()
    {
        Path = System.IO.Path.Combine(
            System.IO.Path.GetTempPath(),
            $"foxwarm-c1-{Guid.NewGuid():N}"
        );
        Directory.CreateDirectory(Path);
    }

    public string Path { get; }

    public void Dispose()
    {
        try
        {
            Directory.Delete(Path, recursive: true);
        }
        catch { }
    }
}
