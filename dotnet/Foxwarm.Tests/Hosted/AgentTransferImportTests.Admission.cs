using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Operator;
using Foxwarm.Hosted.Transfer;
using Foxwarm.Transfer;
using static Foxwarm.Tests.AgentTransferHttpTests;
using static Foxwarm.Tests.PortablePackageTests;

namespace Foxwarm.Tests.Hosted;

public sealed partial class AgentTransferImportTests
{
    [Theory]
    [InlineData("  Notebook  ", null, "Notebook")]
    [InlineData("Notebook", "  Notebook (previous)  ", "Notebook (previous)")]
    [InlineData("Notebook", "   ", null)]
    [InlineData(null, "From home", "From home")]
    public async Task Commit_binds_a_display_name_without_changing_the_reviewed_identity(
        string? source,
        string? display,
        string? expected
    )
    {
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        string path;
        JsonObject commit;
        await using (var owner = await Start(harness))
        {
            var package = await ExportAsync([Agent with { DisplayName = source }]);
            path = await Upload(owner.Client, package);
            var preview = await Plan(owner.Client, path, "previous");
            Assert.Equal(
                source != null,
                preview["report"]!.AsObject().ContainsKey("sourceDisplayName")
            );
            Assert.Equal(source?.Trim(), (string?)preview["report"]!["sourceDisplayName"]);
            commit = Confirm(preview);
            if (display != null)
                commit["displayName"] = display;
            foreach (JsonNode? invalid in new JsonNode?[] { null, 42, "Two\nlines" })
            {
                var body = commit.DeepClone();
                body["displayName"] = invalid;
                var refused = await Job(
                    await owner.Client.PostAsJsonAsync(path + "/commit", body),
                    HttpStatusCode.BadRequest
                );
                Assert.Equal("invalid_display_name", (string?)refused["code"]);
            }
            await Job(await owner.Client.PostAsJsonAsync(path + "/commit", commit));
            await AwaitHandoff(owner.Client, path);
        }
        await using var next = await Start(harness);
        if (display != null)
            commit["displayName"] = display.Trim();
        var replay = await Job(await next.Client.PostAsJsonAsync(path + "/commit", commit));
        Assert.Equal("complete", (string?)replay["state"]);
        Assert.Equal(expected, next.Main.Sessions.AgentDisplayName("previous"));
        commit["displayName"] = "Other";
        var changed = await Job(
            await next.Client.PostAsJsonAsync(path + "/commit", commit),
            HttpStatusCode.Conflict
        );
        Assert.Equal("request_conflict", (string?)changed["code"]);
    }

    [Theory]
    [InlineData("foreign")]
    [InlineData("case")]
    [InlineData("path")]
    [InlineData("late")]
    [InlineData("hidden")]
    [InlineData("unfinished")]
    public async Task A_rejected_stream_cannot_publish_even_a_validated_prefix(string kind)
    {
        var member = new PortableMember("work", "main", [], null, "Work", false, false, null);
        var session = new PortableAuthority("work", "main", 1, 0, 0, 1, 1, null, null, null, null);
        IPortableRecord[] rows = kind switch
        {
            "foreign" => [Agent, member, session with { Agent = "other" }],
            "case" => [Agent, member, member with { Id = "Work" }, session],
            "path" => [Agent, member, session, new PortableDirectory("../bad")],
            "unfinished" =>
            [
                Agent,
                member,
                session with
                {
                    MessageCount = 1,
                    NextMessageSeq = 2,
                },
                new PortableHistory(
                    "work",
                    0,
                    JsonNode
                        .Parse(
                            """
                            {"role":"model","parts":[{"functionCall":{"id":"c","name":"private-call","args":{}}}]}
                            """
                        )!
                        .AsObject()
                ),
            ],
            "hidden" =>
            [
                Agent,
                member,
                session,
                new PortableAuthority("hidden", "main", 1, 0, 0, 1, 1, null, null, null, null),
            ],
            _ =>
            [
                Agent,
                .. Enumerable
                    .Range(0, 300)
                    .Select(i => new PortableMember(
                        $"id-{i}",
                        "main",
                        [],
                        null,
                        null,
                        false,
                        false,
                        null
                    )),
            ],
        };
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        var db = harness.Database;
        await using var owner = await Start(harness);
        var bytes = await ExportAsync(rows);
        var path = await Upload(owner.Client, bytes);
        var bad = await Plan(owner.Client, path, "previous", "failed");
        Assert.Null(bad["planRevision"]);
        var reserved = (long)(await db.ScalarAsync("SELECT reserved FROM operator_transfers"))!;
        Assert.InRange(reserved, bytes.Length, 2L * bytes.Length);
        Assert.Equal("invalid_package", (string?)bad["error"]!["code"]);
        if (kind == "unfinished")
        {
            Assert.Null(bad["error"]!["sessionIds"]);
            Assert.DoesNotContain("private-call", bad["error"]!.ToJsonString());
        }
        Assert.Equal(
            0L,
            await db.ScalarAsync(
                "SELECT count(*) FROM session_heads WHERE session_id LIKE 'previous/%'"
            )
        );
        if (kind == "late")
            Assert.True(
                (long)(await db.ScalarAsync("SELECT count(*) FROM agent_transfer_stage"))! > 0
            );
        await Job(await owner.Client.DeleteAsync(path));
        var cleanup = new OperatorStore(
            db.OpenApp(db.OperatorConnectionString),
            HostedTestBackend.Kek
        );
        for (int i = 0; i < 3; i++)
            await cleanup.MaintainTransfersAsync(default);
        Assert.Equal(0L, await db.ScalarAsync("SELECT count(*) FROM agent_transfer_stage"));
        Assert.Equal(0L, await db.ScalarAsync("SELECT count(*) FROM agent_transfer_parts"));
        Assert.Equal(
            0L,
            await db.ScalarAsync("SELECT sum(reserved)::bigint FROM operator_transfers")
        );
    }

    [Fact]
    public async Task An_unresolved_channel_or_historical_alias_requires_a_new_preview()
    {
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        await using var owner = await Start(harness);
        var path = await Upload(owner.Client, await File.ReadAllBytesAsync(MainSample));
        var storage = (PostgresStorageContext)owner.Main.Sessions.Storage;
        var initial = await Plan(owner.Client, path, "previous");
        storage.Database.Write(tx =>
            tx.Execute(
                """
                INSERT INTO state_documents(name,text) VALUES('channels','{"channels":{"test:one":{"sessionId":"previous/old"}}}')
                ON CONFLICT (tenant_id,name) DO UPDATE SET text=excluded.text,generation=state_documents.generation+1
                """
            )
        );
        var stale = await Job(
            await owner.Client.PostAsJsonAsync(path + "/commit", Confirm(initial)),
            HttpStatusCode.Conflict
        );
        Assert.Equal("stale_plan", (string?)stale["code"]);
        var conflict = await Plan(owner.Client, path, "previous");
        Assert.Null(conflict["planRevision"]);
        Assert.Equal(
            "previous/old",
            (string?)Assert.Single(conflict["report"]!["conflicts"]!.AsArray())!["name"]
        );
        var invalid = await Plan(owner.Client, path, "../bad");
        Assert.Null(invalid["planRevision"]);
        Assert.True((bool)invalid["report"]!["requiresName"]!);
        Assert.NotNull((await Plan(owner.Client, path, "elsewhere"))["planRevision"]);
    }

    [Fact]
    public async Task Cleanup_keeps_the_follow_up_names_and_cumulative_charge_but_no_private_pages()
    {
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        var db = harness.Database;
        string path;
        var package = await ExportAsync([
            Agent,
            .. Enumerable.Range(0, 101).Select(i => new PortableNotice("channel", $"channel-{i}")),
            .. Enumerable.Range(0, 120).Select(i => new PortableNotice("secret", $"key-{i}")),
        ]);
        await using (var source = await Start(harness))
        {
            path = await Upload(source.Client, package);
            var preview = await Plan(source.Client, path, "previous");
            Assert.DoesNotContain(
                preview["report"]!["details"]!.AsArray(),
                row => (string?)row!["kind"] == "secret"
            );
            await Job(await source.Client.PostAsJsonAsync(path + "/commit", Confirm(preview)));
            await AwaitHandoff(source.Client, path);
        }
        await using var next = await Start(harness);
        var cleanup = new OperatorStore(
            db.OpenApp(db.OperatorConnectionString),
            HostedTestBackend.Kek
        );
        for (int i = 0; i < 3; i++)
            await cleanup.MaintainTransfersAsync(default);
        var job = await Job(await next.Client.GetAsync(path), HttpStatusCode.OK);
        Assert.Equal("complete", (string?)job["state"]);
        Assert.False((bool)job["cleanupPending"]!);
        Assert.Equal(120, (int)job["report"]!["totals"]!["secret"]!);
        Assert.Equal(100, job["report"]!["details"]!.AsArray().Count);
        Assert.All(
            job["report"]!["details"]!.AsArray(),
            row => Assert.Equal("secret", (string?)row!["kind"])
        );
        Assert.Equal(0L, await db.ScalarAsync("SELECT count(*) FROM agent_transfer_details"));
        Assert.Equal(0L, await db.ScalarAsync("SELECT count(*) FROM agent_transfer_stage"));
        Assert.Equal(1L, await db.ScalarAsync("SELECT count(*) FROM agent_import_charges"));
        await db.ScalarAsync(
            "UPDATE tenants SET limits=jsonb_build_object('agentImportBytes',(SELECT sum(bytes)::bigint FROM agent_import_charges))"
        );
        var another = await Upload(next.Client, package);
        var refusal = await Plan(next.Client, another, "another");
        Assert.Null(refusal["planRevision"]);
        Assert.Contains(
            refusal["report"]!["conflicts"]!.AsArray(),
            row => (string?)row!["name"] == "agentImportBytes"
        );
    }
}
