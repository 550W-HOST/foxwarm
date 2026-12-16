using System.Security.Cryptography;
using System.Text.Json.Nodes;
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

    private static string Sha(byte[] bytes) => Convert.ToHexStringLower(SHA256.HashData(bytes));

    [Fact]
    public async Task Restores_internal_lineage_and_drops_source_model_settings()
    {
        var agent = new PortableAgent("main", "Writer", "Drafts", false, null);
        var member = Member("research", "other/root", "old");
        var authority = Authority("research", 2, 3, 2) with { Model = "unavailable" };
        var input = Parse("""{"role":"user","parts":[{"text":"Quoted main/old and research"}]}""");
        var reply = Parse(
            """{"role":"model","parts":[{"text":"Reply"}],"__meta":{"seq":2,"timestamp":1000}}"""
        );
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
            authority,
            new PortableHistory("research", 0, input),
            new PortableHistory("research", 1, reply),
            Authority("child", 1, 3, 2),
            new PortableHistory("child", 0, preserved),
            Work,
            new PortableNote("work", 0, "session", "old", "First", 12),
            new PortableNote("work", 1, "user", null, "Next", 13),
            Timer,
            new PortableDirectory("docs"),
            new PortableDirectory("docs/empty"),
        ];
        var bytes = Encode(package);
        var plan = await Inspect(bytes);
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
        Assert.Equal(1, plan.Report.Totals["detachedParent"]);
        Assert.Equal(1, plan.Report.Totals["modelFallback"]);
        var restored = TransferSelection.Restore(
            authority,
            new JsonArray(input, reply),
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
    public async Task Main_requires_explicit_rename_and_a_named_Agent_can_keep_its_IDs()
    {
        var bytes = Encode([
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
            await Assert.ThrowsAsync<InvalidDataException>(() => Inspect(bytes, name));
        await Inspect(bytes, new string('x', 128));
        var named = Encode(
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
        var plan = await Inspect(named, null);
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
            var bytes = Encode([Agent, .. rows]);
            await Assert.ThrowsAsync<InvalidDataException>(() => Inspect(bytes));
        }
    }

    [Fact]
    public void Parent_depth_is_bounded()
    {
        string? Parent(string id) => id == "1" ? null : (int.Parse(id) - 1).ToString();
        TransferIdentity.ValidateParents(["128"], Parent);
        Assert.Throws<InvalidDataException>(() =>
            TransferIdentity.ValidateParents(["129"], Parent)
        );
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
        Task<TransferPlan> Read(bool omit = false, bool extra = false)
        {
            List<IPortableRecord> rows =
            [
                Agent,
                Member("a"),
                new PortableMessage("a", "main", 1, 1, "user", old),
                new PortableMessage("a", "main", 2, 2, "model", visible),
                Authority("a", 1, 3),
                new PortableHistory("a", 0, visible),
            ];
            if (!omit)
                rows.Add(audio);
            rows.Add(image);
            if (extra)
                rows.Add(image);
            return Inspect(Encode(rows, null, omit ? [png] : [wav, png, png]));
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
