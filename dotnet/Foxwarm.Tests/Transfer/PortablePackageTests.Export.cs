using System.Text.Json.Nodes;
using Foxwarm.Images;
using Foxwarm.Transfer;

namespace Foxwarm.Tests;

public sealed partial class PortablePackageTests
{
    internal static readonly TransferTarget Target = new("previous", (_, _) => false, _ => true);
    internal static string MainSample =>
        Path.Combine(AppContext.BaseDirectory, "Transfer", "Fixtures", "v1.fwagent");

    internal static async IAsyncEnumerable<PortableEntry> Entries(IEnumerable<IPortableRecord> rows)
    {
        await Task.CompletedTask;
        foreach (var row in rows)
            yield return new(row);
    }

    internal static async Task<byte[]> ExportAsync(
        IEnumerable<IPortableRecord> rows,
        PortableHeader? header = null
    )
    {
        using var output = new MemoryStream();
        await PortablePackage.WriteAsync(output, header ?? Header, Entries(rows));
        return output.ToArray();
    }

    internal static Task<TransferPlan> InspectTarget(byte[] bytes, TransferTarget target) =>
        PortablePackage.InspectAsync(new MemoryStream(bytes), target, TenantImageDecoder.Local);

    private static async IAsyncEnumerable<PortableEntry> GoldenEntries()
    {
        var message = JsonNode
            .Parse(
                """{"role":"model","parts":[{"text":"Saved."}],"__meta":{"seq":1,"timestamp":1010}}"""
            )!
            .AsObject();
        IPortableRecord[] rows =
        [
            Agent,
            new PortableMember("work", "main", ["old"], null, "Work", false, true, "Saved."),
            new PortableReservation("old", "work"),
            new PortableBranch("work", null, 0, 0, 1000, 1000),
            new PortableMessage("work", "main", 1, 1010, "model", message),
            new PortableAuthority("work", "main", 1, 1, 1010, 2, 1, null, null, null, null),
            new PortableHistory("work", 0, message),
            new PortableTask(
                "task_example",
                "Continue work",
                null,
                "active",
                null,
                "session",
                "old",
                "work",
                null,
                null,
                1010,
                1020,
                null,
                null
            ),
            new PortableNote("task_example", 0, "user", null, "Carry this forward.", 1020),
            new PortableTimer(
                "clock",
                "work",
                "Review notes.",
                1020,
                2000,
                null,
                false,
                null,
                null,
                null,
                null
            ),
            new PortableDirectory("docs"),
        ];
        await foreach (var entry in Entries(rows))
            yield return entry;
        using var stream = new MemoryStream([0, 255, 13, 10]);
        yield return new(new PortableFile("docs/raw", 4), stream);
        yield return new(new PortableNotice("secret", "example"));
    }

    [Fact]
    public async Task Reads_an_independently_framed_v1_fixture_and_writes_the_same_bytes()
    {
        var golden = await File.ReadAllBytesAsync(MainSample);
        var plan = await InspectTarget(golden, Target);
        Assert.Equal("previous/work", plan.Identity.Local("old"));
        Assert.Equal("previous/old", plan.Identity.Map["old"]);
        Assert.Equal(0, plan.RequiredReader);
        Assert.Contains(
            plan.Report.Preview,
            item => item == new PortableNotice("secret", "example")
        );
        using var output = new MemoryStream();
        var inventory = await PortablePackage.WriteAsync(output, Header, GoldenEntries());
        Assert.Equal(golden, output.ToArray());
        Assert.Equal(inventory.Counts, plan.Inventory.Counts);
        Assert.Equal(golden.Length, inventory.Bytes);
        Assert.Equal(inventory.PrefixSha256, plan.Inventory.PrefixSha256);
        output.Position = 0;
        var source = await PortablePackage.VerifyExportAsync(output, TenantImageDecoder.Local);
        Assert.Equal("work", source.Identity.Local("old"));
        Assert.Equal("main", source.Identity.Destination);
    }
}
