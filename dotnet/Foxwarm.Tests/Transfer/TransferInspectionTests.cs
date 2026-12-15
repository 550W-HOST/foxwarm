using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Images;
using Foxwarm.Sessions;
using Foxwarm.Transfer;
using static Foxwarm.Tests.PortablePackageTests;

namespace Foxwarm.Tests;

public sealed partial class TransferInspectionTests
{
    private static PortableMember Member(
        string id,
        string? parent = null,
        params string[] aliases
    ) => new(id, "main", aliases, parent, "Work", false, false, null);

    private static PortableAuthority Authority(
        string id,
        int count = 0,
        long next = 1,
        long block = 1
    ) => new(id, "main", 1, count, 0, next, block, null, null, null, null);

    private static PortableTimer Timer =>
        new("clock", "old", "Reminder", 10, null, "0 9 * * *", true, "main", "check", null, null);
    private static PortableTask Work =>
        new(
            "work",
            "Continue",
            null,
            "active",
            null,
            "session",
            "old",
            "child",
            "child",
            null,
            10,
            11,
            null,
            null
        );

    private static PortableBlock Block(string id, long number) =>
        new(
            id,
            "main",
            number,
            1,
            "message",
            1,
            1,
            null,
            1,
            1,
            null,
            null,
            "Summary",
            null,
            1000,
            0
        );

    private static JsonObject Parse(string text) => JsonNode.Parse(text)!.AsObject();

    private static MemoryStream StreamOf(JsonObject row) =>
        new(Encoding.UTF8.GetBytes(row.ToJsonText()));

    private static string Sha(byte[] bytes) => Convert.ToHexStringLower(SHA256.HashData(bytes));

    [Fact]
    public async Task Source_projection_and_round_trip_preserve_internal_lineage_and_drop_live_state()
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
        var preserved = new ArchiveBlockRecord(
            "research",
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
            "Summary",
            null,
            1000,
            0
        ).ToMessage();
        var archive = new PortableMessage(
            "research",
            "main",
            1,
            900,
            "user",
            Parse(
                """
                {"role":"user","parts":[{"text":"Historical input"}]}
                """
            )
        );
        IPortableRecord[] package =
        [
            agent,
            member,
            Member("child", "old"),
            new PortableReservation("old", "main/middle"),
            new PortableReservation("main/middle", "research"),
            new PortableReservation("retired", "deleted"),
            new PortableBranch("child", "old", 2, 1, 1000, 1000),
            archive,
            Block("research", 1),
            .. authority,
            Authority("child", 1, 3, 2),
            new PortableHistory("child", 0, preserved),
            Work,
            new PortableNote("work", 0, "session", "old", "First", 12),
            new PortableNote("work", 1, "user", null, "Next", 13),
            Timer,
            new PortableDirectory("docs"),
            new PortableDirectory("docs/empty"),
            .. report.Preview,
        ];
        var bytes = await Encode(package);
        var plan = await Inspect(bytes, Target with { HasModel = _ => false });
        Assert.Equal(1, plan.RequiredReader);
        Assert.False((bool)plan.Metadata["inheritable"]!);
        Assert.Null(plan.Metadata["inherit"]);
        Assert.Null(plan.Metadata["createdBy"]);
        Assert.Null(plan.Metadata["transferFreeze"]);
        Assert.Equal("previous/retired", plan.Identity.Map["retired"]);
        Assert.Null(plan.Identity.Resolve("retired"));
        Assert.Equal("previous/middle", plan.Identity.Map["main/middle"]);
        Assert.Equal("previous/research", plan.Identity.Local("old"));
        Assert.Equal(
            "previous/research",
            (string?)plan.Identity.Context("child")["parentSessionId"]
        );
        Assert.Contains(plan.Report.Preview, x => x.Kind == "detachedParent");
        Assert.Contains(plan.Report.Preview, x => x.Kind == "modelFallback");
        var restored = TransferSelection.Restore(
            (PortableAuthority)authority[0],
            source["history"]!.DeepClone().AsArray(),
            plan.Identity
        );
        var snapshot = SessionAuthorityCodec.FromAuthority(restored, "previous/research");
        Assert.Equal(3, snapshot.NextMessageSeq);
        Assert.False(snapshot.Busy);
        Assert.Empty(snapshot.Queue);
        Assert.Equal("", (string?)restored["persistentMemorySnapshot"]);
        Assert.Equal(
            "Quoted main/old and research",
            (string?)restored["history"]![0]!["parts"]![0]!["text"]
        );
        foreach (
            var field in new[]
            {
                "currentNode",
                "cwd",
                "promptCacheKey",
                "model",
                "parentSessionId",
            }
        )
            Assert.False(restored.ContainsKey(field));
        Assert.Equal("previous/old", (string?)restored["aliases"]![0]);
        var task = TransferSelection.Restore(Work, plan.Identity);
        Assert.Equal("previous/research", task.CreatedBySessionId);
        Assert.Equal("previous/child", task.OwnerSessionId);
        Assert.Equal("previous/child", task.AttachedSessionId);
        var timer = TransferSelection.Restore(Timer, plan.Identity);
        Assert.True((bool)timer["paused"]!);
        Assert.Equal("previous/research", (string?)timer["sessionId"]);
        Assert.Equal("previous", (string?)timer["agentName"]);
    }

    [Fact]
    public async Task A_main_export_must_be_rebasable_before_it_can_be_offered_for_download()
    {
        var bytes = await Encode([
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
    public async Task Rebase_is_explicit_and_every_identity_key_is_checked_for_collision()
    {
        var bytes = await Encode([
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
            var name in new string?[] { null, "main", "MAIN", "bad/name", new string('x', 129) }
        )
            await Assert.ThrowsAsync<InvalidDataException>(() =>
                Inspect(bytes, Target with { ImportAs = name })
            );
        await Inspect(bytes, Target with { ImportAs = new string('x', 128) });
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
                Inspect(bytes, Target with { Conflict = (kind, id) => (kind, id) == blocked })
            );
        var named = await Encode(
            [
                Agent with
                {
                    Name = "writer",
                },
                Member("writer/work") with
                {
                    Agent = "writer",
                },
                Authority("writer/work") with
                {
                    Agent = "writer",
                },
            ],
            Header with
            {
                Agent = "writer",
            }
        );
        var plan = await Inspect(named, Target with { ImportAs = null });
        Assert.Equal("writer/work", plan.Identity.Map["writer/work"]);
    }

    [Fact]
    public async Task Rejects_missing_foreign_ambiguous_or_cyclic_identity_and_branch_evidence()
    {
        var a = Member("a");
        var b = Member("b");
        var aa = Authority("a");
        var ab = Authority("b");
        var branch = new PortableBranch("a", "b", 0, 0, 1, 1);
        IPortableRecord[][] bad =
        [
            [a],
            [aa],
            [a, aa, aa],
            [a, a, aa],
            [Member("else/a"), aa],
            [a, Member("main/a"), aa, Authority("main/a")],
            [a, Member("A"), aa, Authority("A")],
            [Member("a", null, "old"), aa],
            [a, new PortableReservation("a", "a"), aa],
            [a, new PortableReservation("x", "y"), new PortableReservation("y", "x"), aa],
            [a, new PortableReservation("x", "a"), new PortableReservation("x", "a"), aa],
            [Member("a", "b"), Member("b", "a"), aa, ab],
            [a, branch, aa],
            [a, b, branch, branch with { SessionId = "b", ParentSessionId = "a" }, aa, ab],
            [a, b, branch with { MessageCap = 1 }, aa with { NextMessageSeq = 2 }, ab],
            [
                a,
                Block("a", 1) with
                {
                    Level = 2,
                    SourceKind = "block",
                    SourceBlockIds = new JsonArray(1),
                },
                Authority("a", 0, 2, 2),
            ],
            [a, aa with { Agent = "other" }],
            [a, aa with { SessionStateVersion = 2 }],
            [a, aa with { MessageCount = 1 }],
            [a, aa with { NextMessageSeq = 0 }],
            [a, aa, Timer with { SessionId = "a", AgentName = "other" }],
            [a, aa, Timer with { SessionId = "a", Cron = "invalid" }],
            [a, aa, Work with { CreatedBySessionId = "a" }],
            [
                a,
                aa,
                Work with
                {
                    CreatedBySessionId = "a",
                    OwnerSessionId = null,
                    AttachedSessionId = null,
                    ParentTaskId = "work",
                },
            ],
        ];
        foreach (var rows in bad)
        {
            var bytes = await Encode([Agent, .. rows]);
            await Assert.ThrowsAsync<InvalidDataException>(() => Inspect(bytes));
        }
    }

    [Fact]
    public void Bound_parent_depth_and_omit_cross_agent_work_without_changing_attribution()
    {
        string? Parent(string id) => id == "1" ? null : (int.Parse(id) - 1).ToString();
        TransferIdentity.ValidateParents(["128"], Parent);
        Assert.Throws<InvalidDataException>(() =>
            TransferIdentity.ValidateParents(["129"], Parent)
        );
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
    public async Task Media_closure_checks_repeated_and_archive_only_originals_and_rejects_substitution()
    {
        var png = ImageCodecTests.Raster(SkiaSharp.SKEncodedImageFormat.Png);
        var wav = AudioClipTests.Wav(1);
        var image = new PortableMedia(Sha(png) + ".png", "image/png", png.Length);
        var audio = new PortableMedia(Sha(wav) + ".wav", "audio/wav", wav.Length);
        var visible = Parse(
            $$"""
            {"role":"model","parts":[{"imageMeta":{"origin":"generated"},"inlineDataRef":{
            "blobId":"{{image.BlobId}}","sha256":"{{Sha(
                png
            )}}","mimeType":"image/png","byteLength":{{png.Length}},"width":3,"height":2} }]}
            """
        );
        var old = Parse(
            $$"""
            {"role":"user","parts":[{"audioRef":{"blobId":"{{audio.BlobId}}","sha256":"{{Sha(
                wav
            )}}",
            "mimeType":"audio/wav","sizeBytes":{{wav.Length}},"durationMs":1000} }]}
            """
        );
        async IAsyncEnumerable<PortableEntry> Rows(bool omit, bool extra)
        {
            await foreach (
                var entry in Entries([
                    Agent,
                    Member("a"),
                    new PortableMessage("a", "main", 1, 1, "user", old),
                    new PortableMessage("a", "main", 2, 2, "model", visible),
                    Authority("a", 1, 3),
                    new PortableHistory("a", 0, visible),
                ])
            )
                yield return entry;
            if (!omit)
                yield return new(audio, new MemoryStream(wav));
            yield return new(image, new MemoryStream(png));
            if (extra)
                yield return new(image, new MemoryStream(png));
        }
        async Task<TransferPlan> Read(bool omit = false, bool extra = false)
        {
            using var stream = new MemoryStream();
            await PortablePackage.WriteAsync(stream, Header, Rows(omit, extra));
            return await Inspect(stream.ToArray());
        }
        var plan = await Read();
        Assert.Equal(2, plan.Inventory.Counts.Single(row => row.Tag == PortableTag.Media).Count);
        await Assert.ThrowsAsync<InvalidDataException>(() => Read(omit: true));
        await Assert.ThrowsAsync<InvalidDataException>(() => Read(extra: true));
        visible["parts"]![0]!["inlineDataRef"]!["width"] = 4;
        await Assert.ThrowsAsync<InvalidDataException>(() => Read());
        visible["parts"]![0]!["inlineDataRef"]!["width"] = 3;
        png[0] ^= 1;
        await Assert.ThrowsAsync<InvalidDataException>(() => Read());
    }
}
