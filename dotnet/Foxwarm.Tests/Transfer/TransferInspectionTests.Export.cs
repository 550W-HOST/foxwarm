using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Images;
using Foxwarm.Sessions;
using Foxwarm.Transfer;
using static Foxwarm.Tests.PortablePackageTests;

namespace Foxwarm.Tests;

public sealed partial class TransferInspectionTests
{
    private static MemoryStream StreamOf(JsonObject row) =>
        new(Encoding.UTF8.GetBytes(row.ToJsonText()));

    [Fact]
    public async Task A_large_number_refusal_identifies_the_exporting_session()
    {
        var raw = Parse("""{"history":[{"id":25984997032579563}]}""");
        var error = await Assert.ThrowsAsync<InvalidDataException>(async () =>
            await TransferSelection.ReadAuthorityAsync(StreamOf(raw), "research", "main", new TransferReport())
        );
        var refusal = Assert.IsType<SessionRefusal>(error.InnerException);
        Assert.Equal("research", refusal.Id);
        Assert.False(refusal.Busy);
        Assert.Contains("9007199254740991", refusal.Message);
    }

    [Fact]
    public async Task Export_projects_the_selected_Agent_and_omits_live_state()
    {
        var report = new TransferReport();
        var agent = TransferSelection.Agent(
            "main",
            Parse(
                """
                {"displayName":"Writer","description":"Drafts","createdBy":"creator","inherit":"library",
                 "inheritable":false,"defaultNode":"source","transferFreeze":{"startedAt":1}}
                """
            ),
            [new()],
            false,
            report
        );
        var catalog = Parse(
            """
            {"id":"research","agent":"main","aliases":["old"],"archived":true,"pinned":true,
             "displayName":"Research","lastReplyExcerpt":"Reply","parentSessionId":"other/root"}
            """
        );
        var member = TransferSelection.Member("main", catalog, report)!;
        Assert.True(member.Archived && member.Pinned);
        Assert.Equal("Reply", member.LastReplyExcerpt);
        Assert.Null(TransferSelection.Member("other", catalog, report));
        var raw = Parse(
            """
            {"sessionStateVersion":1,"agent":"main","id":"research","busy":false,"queue":[],
             "promptCacheKey":"old-cache","persistentMemorySnapshot":"old prompt","stats":{"totalInputTokens":12},
             "currentNode":"source","cwd":"work","model":"unavailable","historyVersion":18,
             "meta":{"lastMessageTime":1000,"messageCount":2},"nextMessageSeq":3,"nextBlockId":2,
             "history":[{"role":"user","parts":[{"text":"Quoted main/old and research"}]},
             {"role":"model","parts":[{"text":"Reply"}],"__meta":{"seq":2,"timestamp":1000}}]}
            """
        );
        var source = await TransferSelection.ReadAuthorityAsync(
            StreamOf(raw),
            "research",
            "main",
            report
        );
        var history = new TransferHistory(report);
        var authority = TransferSelection.Authority("research", source, history, report).ToArray();
        var bytes = await ExportAsync([
            agent,
            member,
            new PortableReservation("old", "research"),
            .. authority,
            .. report.Preview,
        ]);
        var plan = await InspectTarget(bytes, Target with { HasModel = _ => false });
        Assert.False((bool)plan.Metadata["inheritable"]!);
        Assert.Null(plan.Metadata["inherit"]);
        Assert.Null(plan.Metadata["createdBy"]);
        Assert.Null(plan.Metadata["transferFreeze"]);
        Assert.Contains(plan.Report.Preview, x => x.Kind == "detachedParent");
        Assert.Contains(plan.Report.Preview, x => x.Kind == "modelFallback");
        var restored = TransferSelection.Restore(
            (PortableAuthority)authority[0],
            source["history"]!.DeepClone().AsArray(),
            plan.Identity
        );
        Assert.Equal("", (string?)restored["persistentMemorySnapshot"]);
        foreach (var field in new[] { "currentNode", "cwd", "promptCacheKey", "model" })
            Assert.False(restored.ContainsKey(field));
    }

    [Fact]
    public async Task A_main_export_must_be_rebasable_before_it_can_be_offered_for_download()
    {
        var bytes = await ExportAsync([
            Agent,
            Member("x"),
            Member("main/x"),
            Authority("x"),
            Authority("main/x"),
        ]);
        await Assert.ThrowsAsync<InvalidDataException>(() =>
            PortablePackage.VerifyExportAsync(new MemoryStream(bytes), TenantImageDecoder.Local)
        );
    }

    [Fact]
    public async Task Every_destination_identity_key_is_checked_for_collision()
    {
        var bytes = await ExportAsync([
            Agent,
            Member("research", null, "old"),
            Member("child"),
            new PortableReservation("old", "research"),
            Authority("research"),
            Authority("child"),
            Work,
            Timer,
        ]);
        foreach (
            var blocked in new[]
            {
                (TransferKey.Agent, "previous"),
                (TransferKey.Session, "previous/old"),
                (TransferKey.Session, "previous/child"),
                (TransferKey.Task, "work"),
                (TransferKey.Timer, "clock"),
            }
        )
            await Assert.ThrowsAsync<InvalidDataException>(() =>
                InspectTarget(bytes, Target with { Conflict = (kind, id) => (kind, id) == blocked })
            );
    }

    [Fact]
    public void Dependencies_are_listed_once_however_many_Sessions_name_them()
    {
        var report = new TransferReport();
        foreach (var kind in new[] { "model", "model", "node", "node", "channel", "channel" })
            report.Add(kind, kind == "model" ? "custom/luna" : kind == "node" ? "master" : "webui");
        report.Add("model", "custom/sol");
        Assert.Equal(2, report.Totals["model"]);
        Assert.Equal(1, report.Totals["node"]);
        Assert.Equal(1, report.Totals["channel"]);
        Assert.Equal(
            ["custom/luna", "custom/sol"],
            report.Preview.Where(notice => notice.Kind == "model").Select(notice => notice.Name)
        );
    }

    [Fact]
    public void Omit_cross_agent_work_without_changing_attribution()
    {
        var report = new TransferReport();
        var identity = new TransferIdentity("main", null, report);
        identity.Add(Member("research", null, "old"));
        identity.Add(Member("child"));
        identity.Add(new PortableReservation("old", "research"));
        identity.Seal();
        Assert.True(TransferSelection.IncludeTask(Work, [null, "old"], identity, report));
        Assert.False(TransferSelection.IncludeTask(Work, ["external/work"], identity, report));
        Assert.False(
            TransferSelection.IncludeTask(
                Work with
                {
                    OwnerSessionId = "unknown",
                },
                [],
                identity,
                report
            )
        );
        Assert.Null(
            TransferSelection
                .DetachParent(Work with { ParentTaskId = "missing" }, new HashSet<string>(), report)
                .ParentTaskId
        );
        var clock = Parse(
            """{"id":"clock","sessionId":"old","createdAt":1,"at":200,"message":"Read","currentNode":"old","recentRuns":[{}]}"""
        );
        var timer = TransferSelection.Timer(clock, identity, report)!;
        var restored = TransferSelection.Restore(timer, identity);
        Assert.True((bool?)restored["paused"]);
        Assert.Null(restored["recentRuns"]);
        Assert.Null(restored["currentNode"]);
        foreach (var excluded in new[] { "waitTimeoutId", "script" })
        {
            clock[excluded] = "excluded";
            Assert.Null(TransferSelection.Timer(clock, identity, report));
            clock.Remove(excluded);
        }
    }

    [Fact]
    public async Task A_converted_Session_can_leave_both_Agents_without_reserving_the_other_namespace()
    {
        var from = new TransferReport();
        var ledger = new Dictionary<string, string> { ["research"] = "writer/main" };
        Assert.Empty(TransferSelection.Reservations("main", ledger, from));
        Assert.Equal("writer/main", from.DroppedIdentities["research"]);
        var remaining = await Inspect(
            await ExportAsync([Agent, Member("other"), Authority("other"), .. from.Preview])
        );
        Assert.Equal("writer/main", remaining.Report.DroppedIdentities["research"]);
        Assert.DoesNotContain("research", remaining.Identity.Map.Keys);

        var report = new TransferReport();
        ledger.Add("writer/old", "writer/main");
        var selected = TransferSelection.Reservations("writer", ledger, report);
        var row = Parse(
            """
            {"id":"writer/main","agent":"writer","aliases":["research","writer/old"],
             "sessionStateVersion":1,"busy":false,"queue":[],"history":[],"nextMessageSeq":2,"nextBlockId":2}
            """
        );
        var member = TransferSelection.Member("writer", row, report)!;
        var source = await TransferSelection.ReadAuthorityAsync(
            StreamOf(row),
            "writer/main",
            "writer",
            report
        );
        Assert.Equal(["writer/old"], member.Aliases);
        Assert.Equal("writer/old", (string?)Assert.Single(source["aliases"]!.AsArray()));
        Assert.Single(report.DroppedIdentities);
        var history = new TransferHistory(report);
        // A move rewrites session_id but retains agent on the older physical Archive rows.
        var original = ArchiveMessageRecord.FromStored(
            "writer/main",
            "main",
            1,
            1,
            "user",
            """{"role":"user","parts":[{"text":"Originally research"}]}"""
        );
        var message = TransferSelection.Message(original, history);
        var block = TransferSelection.Block(
            new(
                "writer/main",
                "main",
                1,
                1,
                "message",
                1,
                1,
                null,
                1,
                1,
                null,
                null,
                "Research summary",
                null,
                2
            )
        );
        Assert.Equal("Originally research", (string?)message.Message["parts"]![0]!["text"]);
        var encoded = await ExportAsync(
            [
                Agent with
                {
                    Name = "writer",
                },
                member,
                .. selected,
                message,
                block,
                .. TransferSelection.Authority("writer/main", source, history, report),
                .. report.Preview,
            ],
            Header with
            {
                Agent = "writer",
            }
        );
        await PortablePackage.VerifyExportAsync(
            new MemoryStream(encoded),
            TenantImageDecoder.Local
        );
        var plan = await InspectTarget(
            encoded,
            Target with
            {
                Conflict = (_, id) => id == "research",
            }
        );
        Assert.Equal("writer/main", plan.Report.DroppedIdentities["research"]);
        Assert.Equal("previous/main", plan.Identity.Local("writer/old"));
        Assert.DoesNotContain("research", plan.Identity.Map.Keys);
        Assert.Equal(
            "previous/old",
            (string?)Assert.Single(plan.Identity.Context("writer/main")["aliases"]!.AsArray())
        );
    }
}
