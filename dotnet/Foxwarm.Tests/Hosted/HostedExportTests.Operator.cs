using Foxwarm.Hosted;
using Foxwarm.Hosted.Export;
using Foxwarm.Hosted.Postgres;
using Xunit;

namespace Foxwarm.Tests.Hosted;

public sealed partial class HostedExportTests
{
    [Fact]
    public async Task Copies_only_the_operators_physical_tree_preserving_links_and_modes()
    {
        if (OperatingSystem.IsWindows()) return;
        using var temp = new TempDirectory();
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        var id = await db.TenantIdAsync();
        var volume = Directory.CreateDirectory(Path.Combine(temp.Path, "volume")).FullName;
        var agents = HostedBootstrap.OperatorAgentsRoot(volume, id);
        var main = Directory.CreateDirectory(Path.Combine(agents, "main"));
        var script = Path.Combine(main.FullName, "script");
        await File.WriteAllTextAsync(script, "script contents");
        var mode = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute;
        File.SetUnixFileMode(script, mode);
        File.CreateSymbolicLink(Path.Combine(main.FullName, "link"), "script");
        Directory.CreateSymbolicLink(Path.Combine(main.FullName, "unmounted"), "missing");
        Directory.CreateDirectory(Path.Combine(volume, "another-tenant"));
        await db.ExecuteOwnerAsync("UPDATE tenants SET profile='operator', pinned_role='master-host', state='suspended'");
        var target = Path.Combine(temp.Path, "out");
        Task Export(string dest) => HostedExport.RunAsync(db.OpenApp(), db.OpenOwner(), HostedTestBackend.Kek, null, PostgresServer.Tenant, dest, false, null, volume, TextWriter.Null);
        await Assert.ThrowsAsync<HostedBootstrapException>(() => Export(Path.Combine(agents, "nested")));
        await Export(target);
        Assert.Equal(["main"], Directory.GetDirectories(Path.Combine(target,"agents")).Select(Path.GetFileName));
        Assert.Equal(mode, File.GetUnixFileMode(Path.Combine(target,"agents/main/script")));
        Assert.Equal("script", new FileInfo(Path.Combine(target,"agents/main/link")).LinkTarget);
        Assert.Equal("missing", new FileInfo(Path.Combine(target,"agents/main/unmounted")).LinkTarget);
    }

    [Fact]
    public void Publication_preserves_even_an_empty_destination_created_after_preflight()
    {
        using var temp = new TempDirectory();
        var destination = Directory.CreateDirectory(Path.Combine(temp.Path,"destination")).FullName;
        var staging = Directory.CreateDirectory(Path.Combine(temp.Path,"staging")).FullName;
        File.WriteAllText(Path.Combine(staging,"complete"), "payload");
        Assert.ThrowsAny<IOException>(() => ExportFiles.Publish(staging,destination));
        Assert.Empty(Directory.EnumerateFileSystemEntries(destination));
        Assert.True(File.Exists(Path.Combine(staging,"complete")));
    }
}
