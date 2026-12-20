using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Transfer;
using Foxwarm.Transfer;
using static Foxwarm.Tests.AgentTransferHttpTests;
using static Foxwarm.Tests.PortablePackageTests;

namespace Foxwarm.Tests.Hosted;

public sealed partial class AgentTransferImportTests
{
    [Theory]
    [InlineData("receiving")]
    [InlineData("validating")]
    [InlineData("preview")]
    public async Task A_new_epoch_resumes_parts_and_recovers_only_the_confirmed_revision(
        string point
    )
    {
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        var bytes = await File.ReadAllBytesAsync(MainSample);
        string path;
        JsonObject? preview = null;
        bool held = false;
        try
        {
            await using var former = await Start(harness);
            var initial = await Job(await former.Client.PostAsJsonAsync(Endpoint, Declare(bytes)));
            path = Endpoint + "/" + initial["id"];
            if (point != "receiving")
                await Part(former.Client, path, bytes);
            if (point == "validating")
            {
                held = await TransferService.Worker.WaitAsync(TimeSpan.FromSeconds(15));
                Assert.True(held);
                var accepted = await Job(
                    await former.Client.PostAsJsonAsync(
                        path + "/plan",
                        new { importAs = "previous" }
                    )
                );
                Assert.Equal("validating", (string?)accepted["state"]);
            }
            if (point == "preview")
                preview = await Plan(former.Client, path, "previous");
            var old = (PostgresStorageContext)former.Main.Sessions.Storage;
            var manager = new PgTransferStore(old);
            var job = manager.Occupied()!;
            await harness.Database.TakeLeaseAsync(old.Database.TenantId, "takeover");
            if (point == "receiving")
                await Assert.ThrowsAsync<Foxwarm.Hosted.Postgres.TenantFencedException>(() =>
                    manager.WritePartAsync(
                        job,
                        0,
                        bytes,
                        System.Security.Cryptography.SHA256.HashData(bytes),
                        default
                    )
                );
        }
        finally
        {
            if (held)
                TransferService.Worker.Release();
        }
        await using var fresh = await Start(harness);
        var current = await Job(await fresh.Client.GetAsync(path), HttpStatusCode.OK);
        Assert.Null(fresh.Main.Sessions.Catalog.Get("previous/work"));
        if (point == "receiving")
        {
            Assert.Equal(0, (int)Assert.Single(current["missingParts"]!.AsArray())!);
            await Part(fresh.Client, path, bytes);
            current = await Plan(fresh.Client, path, "previous");
        }
        else if (point == "validating")
        {
            Assert.Equal("failed", (string?)current["state"]);
            Assert.Equal("interrupted", (string?)current["error"]!["code"]);
            current = await Job(
                await fresh.Client.PostAsJsonAsync(path + "/retry", new { attempt = 1 })
            );
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
            while ((string?)current["state"] == "validating")
            {
                await Task.Delay(80, timeout.Token);
                current = await Job(await fresh.Client.GetAsync(path), HttpStatusCode.OK);
            }
            Assert.Equal(2, (int)current["attempt"]!);
        }
        else
            Assert.Equal((string?)preview!["planRevision"], (string?)current["planRevision"]);
        Assert.Equal("preview", (string?)current["state"]);
        Assert.NotNull(current["planRevision"]);
        await Job(await fresh.Client.DeleteAsync(path));
    }
}
