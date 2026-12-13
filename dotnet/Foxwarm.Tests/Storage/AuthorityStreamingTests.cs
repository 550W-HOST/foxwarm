using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class AuthorityStreamingTests
{
    [Fact]
    public void Mid_stream_failure_discards_partial_temp_and_leaves_previous_file()
    {
        using var temp = new TempDirectory();
        var file = new AtomicJsonFile(temp.Path, "state/authority.json");
        var document = SessionAuthorityDocument.FromNode(
            PersistencePrimitiveTests.FixtureAuthority(),
            Fixture.SessionId
        );
        file.Write(document);
        var previous = File.ReadAllBytes(file.FilePath);
        Assert.Throws<IOException>(() =>
            file.WriteStreamPayload(
                stream =>
                {
                    stream.Write(Encoding.UTF8.GetBytes("{\"partial\":"));
                    throw new IOException("owned interrupted stream");
                },
                default
            )
        );
        Assert.Equal(previous, File.ReadAllBytes(file.FilePath));
        Assert.Empty(Directory.GetFiles(Path.GetDirectoryName(file.FilePath)!, "*.tmp-*"));
    }
}
