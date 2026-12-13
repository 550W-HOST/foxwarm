using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Vector;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Tests;

[Collection("Vector native")]
public sealed partial class VectorLexicalTests
{
    [Fact]
    public void Fts_documents_and_checkpoint_roll_back_together_and_reopen_with_the_current_schema()
    {
        using var temp = new TempDirectory();
        var path = Path.Combine(temp.Path, "fts.sqlite");
        using (var index = ArchiveSearchIndex.Open(path))
        {
            var row = new JsonObject
            {
                ["session_id"] = "main/fts",
                ["agent"] = "main",
                ["memory_kind"] = "raw",
                ["source_key"] = "1",
                ["source_family"] = "main/fts:raw:1-1",
                ["seq"] = 1,
                ["text"] = "FooBar 中文组合测试",
            };
            index.BeforeCheckpointWrite = () =>
                throw new IOException("synthetic checkpoint failure");
            Assert.Throws<IOException>(() => index.Raw("main/fts", [row], 1));
            Assert.Equal(0, index.Checkpoint("main/fts").RawLastIndexedSeq);
            Assert.Empty(index.Query("FooBar", new(SessionIds: ["main/fts"]), 10));
            index.BeforeCheckpointWrite = null;
            index.Raw("main/fts", [row], 1);
            Assert.Single(index.Query("FooBar", new(SessionIds: ["main/fts"]), 10));
            Assert.Single(index.Query("中文组合", new(SessionIds: ["main/fts"]), 10));
            Assert.Empty(index.Query("FooBar", new(SessionIds: ["main/other"]), 10));
            Assert.Empty(index.Query("FooBar", new(LineageSessions: [new("main/fts", 0, 0)]), 10));
            index.Raw("main/fts", [row], 1);
            Assert.Single(index.Query("FooBar", null, 10));
        }
        using var reopened = ArchiveSearchIndex.Open(path);
        Assert.Equal(1, reopened.Checkpoint("main/fts").RawLastIndexedSeq);
        Assert.Single(reopened.Query("中文组合", null, 10));
    }
}
