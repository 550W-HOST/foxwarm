using System.Net;
using System.Net.Http.Json;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Operator;
using Foxwarm.Transfer;
using static Foxwarm.Tests.AgentTransferHttpTests;
using static Foxwarm.Tests.PortablePackageTests;

namespace Foxwarm.Tests.Hosted;

public sealed partial class AgentTransferImportTests
{
    [Fact]
    public async Task Capacity_refusal_keeps_the_same_approval_request_and_preview_usable()
    {
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        var called = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        string path;
        await using (
            var owner = await Start(
                harness,
                () =>
                {
                    called.TrySetResult();
                    return Task.CompletedTask;
                }
            )
        )
        {
            path = await Upload(owner.Client, await File.ReadAllBytesAsync(MainSample));
            var preview = await Plan(owner.Client, path, "previous");
            var commit = Confirm(preview);
            Assert.True(await TransferService.Worker.WaitAsync(TimeSpan.FromSeconds(10)));
            try
            {
                var refused = await owner.Client.PostAsJsonAsync(path + "/commit", commit);
                Assert.Equal(TimeSpan.FromSeconds(5), refused.Headers.RetryAfter?.Delta);
                Assert.Equal(
                    "capacity",
                    (string?)(await Job(refused, HttpStatusCode.TooManyRequests))["code"]
                );
                Assert.False(called.Task.IsCompleted);
                var unchanged = await Job(await owner.Client.GetAsync(path), HttpStatusCode.OK);
                Assert.Equal("preview", (string?)unchanged["state"]);
                Assert.Equal((string?)preview["planRevision"], (string?)unchanged["planRevision"]);
                Assert.True(
                    (long)
                        (
                            await harness.Database.ScalarAsync(
                                "SELECT count(*) FROM agent_transfer_stage"
                            )
                        )! > 0
                );
            }
            finally
            {
                TransferService.Worker.Release();
            }
            await Job(await owner.Client.PostAsJsonAsync(path + "/commit", commit));
            await called.Task.WaitAsync(TimeSpan.FromSeconds(15));
        }
        await using var next = await Start(harness);
        Assert.Equal(
            "complete",
            (string?)(await Job(await next.Client.GetAsync(path), HttpStatusCode.OK))["state"]
        );
    }

    [Theory]
    [InlineData("status")]
    [InlineData("operator")]
    [InlineData("skipped")]
    [InlineData("takeover-busy")]
    public async Task A_lapsed_handoff_leaves_only_a_retryable_upload(string reason)
    {
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        var db = harness.Database;
        string path;
        async Task Verify(HttpClient client)
        {
            var receipt = await Job(await client.GetAsync(path), HttpStatusCode.OK);
            Assert.True((string?)receipt["state"] == "failed", receipt.ToJsonString());
            Assert.Equal(
                reason == "takeover-busy" ? "capacity" : "interrupted",
                (string?)receipt["error"]!["code"]
            );
            Assert.True((bool)receipt["retryable"]!);
            Assert.True((bool)receipt["cancellable"]!);
            Assert.Equal(0L, await db.ScalarAsync("SELECT count(*) FROM agent_import_charges"));
            Assert.Equal(
                0L,
                await db.ScalarAsync(
                    "SELECT count(*) FROM agent_blob_reservations WHERE claim IS NOT NULL"
                )
            );
            Assert.Equal(
                0L,
                await db.ScalarAsync(
                    "SELECT count(*) FROM session_heads WHERE session_id='previous/work'"
                )
            );
            Assert.Equal(1L, await db.ScalarAsync("SELECT count(*) FROM agent_transfer_parts"));
            await Job(await client.DeleteAsync(path));
        }
        await using (var owner = await Start(harness))
        {
            path = await Upload(owner.Client, await File.ReadAllBytesAsync(MainSample));
            var preview = await Plan(owner.Client, path, "previous");
            await Job(await owner.Client.PostAsJsonAsync(path + "/commit", Confirm(preview)));
            await AwaitHandoff(owner.Client, path);
            if (reason is "status" or "operator")
            {
                var storage = (PostgresStorageContext)owner.Main.Sessions.Storage;
                storage.Database.Write(tx =>
                    tx.Execute(
                        "UPDATE agent_transfer_jobs SET receipt=jsonb_set(receipt::jsonb,'{import,approval,startBy}','1')::text"
                    )
                );
                if (reason == "operator")
                {
                    var cleanup = new OperatorStore(
                        db.OpenApp(db.OperatorConnectionString),
                        HostedTestBackend.Kek
                    );
                    await cleanup.MaintainTransfersAsync(default);
                    Assert.Equal(
                        "failed",
                        await db.ScalarAsync(
                            "SELECT receipt::jsonb->>'state' FROM agent_transfer_jobs"
                        )
                    );
                }
                await Verify(owner.Client);
                return;
            }
        }
        if (reason == "skipped")
            await db.TakeLeaseAsync(await db.TenantIdAsync(), "skipped");
        var busy = reason == "takeover-busy";
        if (busy)
            Assert.True(await TransferService.Worker.WaitAsync(TimeSpan.FromSeconds(10)));
        try
        {
            await using var incoming = await Start(harness);
            await Verify(incoming.Client);
        }
        finally
        {
            if (busy)
                TransferService.Worker.Release();
        }
    }
}
