using Foxwarm.Vector;

namespace Foxwarm.Tests;

[Collection("Vector native")]
public sealed class VectorStartupRecoveryTests
{
    [Fact]
    public async Task Corrupt_derived_manifest_stays_unavailable_until_the_owner_reopens_after_repair()
    {
        await using var f = await VectorFixture.CreateAsync();
        var configuration = f.Configuration(child: true);
        await using (var seed = new VectorService(f.Data, configuration))
        {
            await seed.StartAsync();
            await seed.WaitForStartupAsync();
        }

        // Lance v2 inverts version numbers in filenames, so the smallest is the newest.
        var versions = Path.Combine(f.Dense, "messages_v7.lance", "_versions");
        var manifest = Directory.GetFiles(versions, "*.manifest").Order().First();
        var original = await File.ReadAllBytesAsync(manifest);
        await File.WriteAllBytesAsync(manifest, []);
        await using (var broken = new VectorService(f.Data, configuration))
        {
            await Assert.ThrowsAnyAsync<Exception>(() => broken.StartAsync());
            Assert.Equal("worker", broken.Mode);
            var error = await Assert.ThrowsAsync<VectorUnavailableException>(() =>
                broken.SearchAsync("violet", 5)
            );
            Assert.Equal("VECTOR_UNAVAILABLE", error.Code);
            Assert.Empty(f.Peer.Requests);
        }
        Assert.Equal(0, new FileInfo(manifest).Length);

        await File.WriteAllBytesAsync(manifest, original);
        await using var recovered = new VectorService(f.Data, configuration);
        await recovered.StartAsync();
        await recovered.WaitForStartupAsync();
        Assert.True(recovered.Ready);
        await recovered.SearchAsync("violet", 5);
    }
}
