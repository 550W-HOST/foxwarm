using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Import;
using Foxwarm.Secrets;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Storage;
using Xunit;
using Xunit.Abstractions;

namespace Foxwarm.Tests.Hosted;

/// <summary>
/// <c>foxwarm hosted import</c> end to end on a fresh database per test: a synthetic file
/// installation that fills every imported store (<see cref="ImportFixture"/>), every refusal,
/// dry run, fencing, C4, and an optional copy of a real installation.
/// </summary>
[Trait("Backend", "postgres")]
public sealed partial class HostedImportTests(ITestOutputHelper output)
{
    internal const string GoldenVariable = "FOXWARM_IMPORT_GOLDEN";

    internal sealed record Imported(int Exit, JsonObject Report, string ReportPath, string Stdout);

    internal static async Task<Imported> RunAsync(
        HostedTestDatabase database,
        string dataRoot,
        string tenant,
        string reportDirectory,
        Func<HostedImportOptions, HostedImportOptions>? configure = null,
        bool journal = true,
        bool dryRun = false,
        KeyEncryptionKey? kek = null
    )
    {
        var report = Path.Combine(reportDirectory, $"import-{tenant}-{Guid.NewGuid():N}.json");
        var options = new HostedImportOptions(dataRoot, tenant, journal, dryRun, report)
        {
            WorkParent = reportDirectory,
        };
        options = configure?.Invoke(options) ?? options;
        var stdout = new StringWriter();
        var exit = await HostedImport.RunAsync(
            options,
            new ImportDatabases(database.OpenApp(), database.OpenOwner(), kek ?? HostedTestBackend.Kek),
            stdout
        );
        var parsed = (JsonObject)JsonNode.Parse(await File.ReadAllTextAsync(report))!;
        return new Imported(exit, parsed, report, stdout.ToString());
    }

    [Theory]
    [InlineData(false, "URL template")]
    [InlineData(true, "already assigned")]
    public async Task Operator_import_refuses_an_unavailable_primary_hostname(bool template, string reason)
    {
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        await db.ExecuteOwnerAsync("INSERT INTO tenant_hostnames(tenant_id,hostname,kind) SELECT tenant_id,'new.test','custom' FROM tenants");
        var config = Path.Combine(temp.Path, "deployment.yaml");
        await File.WriteAllTextAsync(config, "health: {port: 3002}\nblobs: {backend: postgres}\noperator: {url: 'https://ops.test', port: 3003}\n"
            + (template ? "url: 'https://{slug}.test'\n" : ""));
        var output = new StringWriter();
        var exit = await HostedCli.RunAsync(["hosted", "import", "--data-root", fixture.DataRoot, "--tenant", "new", "--report", Path.Combine(Reports, "refused.json"),
            "--deployment-config", config], output, output, new System.Collections.Hashtable { ["FOXWARM_DATABASE_URL"] = db.AppConnectionString,
                ["FOXWARM_MIGRATE_DATABASE_URL"] = db.OwnerConnectionString, ["FOXWARM_KEK_FILE"] = InstanceKeys.DefaultPath(fixture.DataRoot) });
        Assert.Equal(HostedImport.Refused, exit);
        Assert.Contains(reason, output.ToString());
        Assert.Null(await db.ScalarAsync("SELECT tenant_id FROM tenants WHERE name='new'"));
    }

    [Fact]
    public async Task A_copy_of_a_real_installation_imports_with_a_clean_report()
    {
        var golden = Environment.GetEnvironmentVariable(GoldenVariable);
        if (string.IsNullOrEmpty(golden))
            return;
        var server = await PostgresServer.SharedAsync();
        await using var database = await server.CreateDatabaseAsync();
        var reports = Environment.GetEnvironmentVariable("FOXWARM_IMPORT_REPORT_DIR") ?? Path.GetTempPath();
        Directory.CreateDirectory(reports);
        var before = ImportFixture.TreeHashes(golden);
        var result = await RunAsync(
            database,
            golden,
            "golden",
            reports,
            options => options with { GenerateMissingSecretsKeyForTests = true }
        );
        output.WriteLine(result.Stdout);
        output.WriteLine("report: " + result.ReportPath);
        Assert.Equal(before, ImportFixture.TreeHashes(golden));
        Assert.Equal("imported", result.Report["outcome"]!.GetValue<string>());
        Assert.Equal(0, result.Exit);
        Assert.Empty(result.Report["verificationFailures"]!.AsArray());
    }
}
