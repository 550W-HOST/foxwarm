using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Tests;

public sealed class SessionUpgradeInspectionTests
{
    [Fact]
    public void Empty_installation_is_quiet_but_diagnostics_without_sessions_are_reported()
    {
        using var temp = new TempDirectory();
        using var output = new StringWriter();
        var report = SessionUpgradeInspection.Inspect(HostPaths.ForDataRoot(temp.Path));
        report.WriteTo(output);
        Assert.True(report.CanSelect);
        Assert.Empty(output.ToString());

        var blocked = report with { Issues = [new(true, "Catalog", "unreadable")] };
        blocked.WriteTo(output);
        Assert.False(blocked.CanSelect);
        Assert.Contains("unreadable", output.ToString());
        Assert.Contains("blockers=1", output.ToString());
    }

    [Fact]
    public async Task Legacy_catalog_inspection_preserves_candidates_and_authorities()
    {
        using var temp = new TempDirectory();
        await SessionCatalogMigrationTests.Authority(temp.Path, "healthy");
        await SessionCatalogMigrationTests.Authority(temp.Path, "bad");
        var bad = Path.Combine(temp.Path, "state", "sessions", "bad.json");
        await File.WriteAllTextAsync(bad, "{malformed-secret-value");
        var catalog = Path.Combine(temp.Path, "state", "sessions.json");
        var selected = new JsonObject
        {
            ["sessions"] = new JsonObject
            {
                ["healthy"] = SessionCatalogTests.Row("healthy", 0),
                ["bad"] = SessionCatalogTests.Row("bad", 0),
            },
        }.ToJsonString();
        await File.WriteAllTextAsync(catalog, selected);
        var report = SessionUpgradeInspection.Inspect(HostPaths.ForDataRoot(temp.Path));
        Assert.True(report.CanSelect);
        Assert.Equal(2, report.Sessions);
        Assert.Single(report.Issues);
        Assert.Equal(selected, await File.ReadAllTextAsync(catalog));
        Assert.False(File.Exists(Path.Combine(temp.Path, "state", "catalog.sqlite")));
        Assert.DoesNotContain("secret-value", report.Issues[0].Detail);
    }
}
