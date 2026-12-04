using System.Diagnostics;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Sessions;
using Xunit.Abstractions;

namespace Foxwarm.Tests;

public sealed class WebUiTurnIndexTests(ITestOutputHelper output)
{
    private static JsonObject Input(params JsonObject[] parts) =>
        new() { ["role"] = "user", ["parts"] = new JsonArray(parts) };

    private static JsonObject Text(string text) => new() { ["text"] = text };

    private static JsonObject System(string system) => new() { ["system"] = system };

    private const string Framing = "<foxwarm-system kind=\"session\" event=\"created\" />";

    [Fact]
    public void Inputs_from_people_and_other_sessions_are_turns_and_notices_are_not()
    {
        (string? Kind, string Preview) Read(JsonObject message) =>
            (
                WebUiTurnIndex.Kind(1, message),
                WebUiTurnIndex.Turn(1, 5, message) is { } turn
                    ? turn["preview"]!.GetValue<string>()
                    : ""
            );

        Assert.Equal(("user", "Fix the test"), Read(Input(Text("Fix   the\n test"))));
        Assert.Equal(
            ("user", "after framing"),
            Read(Input(System(Framing), System("<foxwarm-system kind=\"time\" />"), Text("after framing")))
        );
        Assert.Equal(
            ("user", "hello from the console channel"),
            Read(Input(System("<foxwarm-message type=\"channel\" channelType=\"cli\" time=\"t\">\nhello from the console channel\n</foxwarm-message>")))
        );
        Assert.Equal(
            ("user", "photo caption"),
            Read(
                Input(
                    System("<foxwarm-message type=\"channel\" channelInstanceId=\"tg\" channelType=\"telegram\" sender=\"alice\">"),
                    Text("photo caption"),
                    System("</foxwarm-message>")
                )
            )
        );
        Assert.Equal(
            ("incoming", "Please review"),
            Read(Input(System("<foxwarm-message type=\"inter-agent\" sourceSessionId=\"a/b\">\nPlease review\n</foxwarm-message>")))
        );
        Assert.Equal(
            ("incoming", "Assigned work"),
            Read(Input(System("<foxwarm-message type=\"task\" taskId=\"t1\" event=\"assigned\" sourceSessionId=\"a/b\">\nAssigned work\n</foxwarm-message>")))
        );
        Assert.Equal(
            "incoming",
            Read(Input(System("<foxwarm-system kind=\"external-input\" externalId=\"client\">payload</foxwarm-system>"))).Kind
        );
        foreach (
            var notice in new[]
            {
                "<foxwarm-message type=\"toolscript\" sourceSessionId=\"a/b\" runId=\"r\">\nqueued\n</foxwarm-message>",
                "<foxwarm-message type=\"timer\" timerId=\"x\">\nfired\n</foxwarm-message>",
                "<foxwarm-system kind=\"event\" type=\"background-process-finished\">done</foxwarm-system>",
                "<foxwarm-system kind=\"session-boundary\" event=\"compact-completed\" />",
            }
        )
            Assert.Null(Read(Input(System(notice))).Kind);
        var hidden = Input(Text("display only"));
        hidden["modelVisible"] = false;
        Assert.Null(WebUiTurnIndex.Turn(1, 5, hidden));
        Assert.Null(WebUiTurnIndex.Kind(1, new JsonObject { ["role"] = "user", ["parts"] = new JsonArray() }));

        var preview = Read(Input(Text(new string('长', 400)))).Preview;
        Assert.Equal(WebUiTurnIndex.PreviewLength + 1, preview.Length);
        Assert.EndsWith("…", preview);
    }

    [Fact]
    public async Task Route_reads_turns_incrementally_from_the_archive()
    {
        await using var f = await WebUiDownloadTests.Fixture.Create();
        var owner = await f.Manager.CreateNamedAsync("main", "turns", null, null);
        await ForkClearLifecycleTests.AppendAsync(
            owner,
            Input(Text("first question")),
            new JsonObject { ["role"] = "model", ["parts"] = new JsonArray(Text("answer")) },
            Input(System("<foxwarm-system kind=\"event\" type=\"notice\">n</foxwarm-system>")),
            Input(System("<foxwarm-message type=\"inter-agent\" sourceSessionId=\"x/y\">\nreport\n</foxwarm-message>")),
            new JsonObject { ["role"] = "model", ["parts"] = new JsonArray(Text("ok")) }
        );
        var route = "api/sessions/turns/history/turns";
        var index = (await f.Admin.GetFromJsonAsync<JsonObject>(route))!;
        var turns = index["turns"]!.AsArray();
        Assert.Equal(new long[] { 1, 4 }, turns.Select(turn => turn!["seq"]!.GetValue<long>()));
        Assert.Equal(new[] { "user", "incoming" }, turns.Select(turn => turn!["kind"]!.GetValue<string>()));
        Assert.Equal("report", turns[1]!["preview"]!.GetValue<string>());
        Assert.Equal(5, index["latestSeq"]!.GetValue<long>());

        await ForkClearLifecycleTests.AppendAsync(owner, Input(Text("second question")));
        var later = (await f.Admin.GetFromJsonAsync<JsonObject>(route + "?afterSeq=5"))!;
        Assert.Equal(6, Assert.Single(later["turns"]!.AsArray())!["seq"]!.GetValue<long>());
        Assert.Equal(6, later["latestSeq"]!.GetValue<long>());

        // The tail page and earlier pages.
        var tail = (await f.Admin.GetFromJsonAsync<JsonObject>(route + "?limit=2"))!;
        Assert.Equal(new long[] { 4, 6 }, Seqs(tail));
        Assert.True(tail["hasEarlier"]!.GetValue<bool>());
        Assert.Equal(6, tail["latestSeq"]!.GetValue<long>());
        var earlier = (await f.Admin.GetFromJsonAsync<JsonObject>(route + "?beforeSeq=4&limit=2"))!;
        Assert.Equal(new long[] { 1 }, Seqs(earlier));
        Assert.False(earlier["hasEarlier"]!.GetValue<bool>());
        Assert.False(index["hasEarlier"]!.GetValue<bool>());

        foreach (
            var query in new[]
            {
                "afterSeq=1.5", "afterSeq=-1", "other=1", "afterSeq=1&afterSeq=2",
                "beforeSeq=0", "beforeSeq=x", "limit=0", "limit=2001", "limit=-5",
            }
        )
            Assert.Equal(HttpStatusCode.BadRequest, (await f.Admin.GetAsync(route + "?" + query)).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await f.Admin.GetAsync(route + "?limit=2000")).StatusCode);
        Assert.Equal(
            HttpStatusCode.NotFound,
            (await f.Admin.GetAsync("api/sessions/missing/history/turns")).StatusCode
        );
    }

    private static long[] Seqs(JsonObject page) =>
        page["turns"]!.AsArray().Select(turn => turn!["seq"]!.GetValue<long>()).ToArray();

    private static ArchiveMessageRecord Row(string owner, long seq)
    {
        // Every third row starts a turn; the others are a notice and a reply.
        var message = (seq % 3) switch
        {
            0 => Input(Text("turn " + seq)),
            1 => Input(System("<foxwarm-system kind=\"event\" type=\"notice\">n</foxwarm-system>")),
            _ => new JsonObject { ["role"] = "model", ["parts"] = new JsonArray(Text("reply")) },
        };
        message["__meta"] = new JsonObject { ["seq"] = seq, ["timestamp"] = seq * 1000 };
        return ArchiveMessageRecord.Create(owner, "main", seq, seq * 1000, message);
    }

    [Fact]
    public void Pages_walk_backwards_across_fork_lineage_and_report_earlier_turns()
    {
        using var temp = new TempDirectory();
        var db = Path.Combine(temp.Path, "archive.sqlite");
        var parent = new SqliteArchiveMessageStore(db, "parent");
        parent.Initialize();
        parent.EnsureBranch();
        parent.WriteMessages(Enumerable.Range(1, 240).Select(seq => Row("parent", seq)).ToArray());
        var child = new SqliteArchiveMessageStore(db, "child");
        child.EnsureBranch("parent", 205, 0);
        child.WriteMessages(Enumerable.Range(206, 10).Select(seq => Row("child", seq)).ToArray());
        var nested = new SqliteArchiveMessageStore(db, "nested");
        nested.EnsureBranch("child", 210, 0);
        nested.WriteMessages(Enumerable.Range(211, 3).Select(seq => Row("nested", seq)).ToArray());
        nested = new SqliteArchiveMessageStore(db, "nested");
        // Effective turns: every multiple of 3 through 213, from all three lineage parts.
        long[] Expected(long first, long last) =>
            Enumerable.Range(1, 213).Where(seq => seq % 3 == 0 && seq >= first && seq <= last).Select(seq => (long)seq).ToArray();
        Assert.Equal(Expected(1, 213), Seqs(WebUiTurnIndex.Read(nested, 0)));

        // Backward pages chain through beforeSeq until nothing is earlier; each page is
        // larger than one batch of user-role rows, so the read continues across batches.
        var pages = new List<long[]>();
        long? before = null;
        while (true)
        {
            var page = WebUiTurnIndex.Read(nested, 0, before, 40);
            Assert.Equal(213, page["latestSeq"]!.GetValue<long>());
            pages.Add(Seqs(page));
            if (!page["hasEarlier"]!.GetValue<bool>())
                break;
            before = pages[^1][0];
        }
        Assert.Equal(new[] { 40, 31 }, pages.Select(page => page.Length));
        Assert.Equal(Expected(96, 213), pages[0]);
        Assert.Equal(Expected(1, 213), pages.AsEnumerable().Reverse().SelectMany(page => page).ToArray());

        // hasEarlier is exact at the boundary.
        Assert.False(WebUiTurnIndex.Read(nested, 0, 66, 21)["hasEarlier"]!.GetValue<bool>());
        Assert.True(WebUiTurnIndex.Read(nested, 0, 66, 20)["hasEarlier"]!.GetValue<bool>());
        Assert.Equal(Expected(6, 63), Seqs(WebUiTurnIndex.Read(nested, 0, 66, 20)));
        // beforeSeq is exclusive, afterSeq is exclusive, and both bound one page.
        Assert.Equal(Expected(63, 99), Seqs(WebUiTurnIndex.Read(nested, 60, 100, 100)));
        var bounded = WebUiTurnIndex.Read(nested, 60, 100, 5);
        Assert.Equal(Expected(87, 99), Seqs(bounded));
        Assert.True(bounded["hasEarlier"]!.GetValue<bool>());
        Assert.False(WebUiTurnIndex.Read(nested, 60, 100, 13)["hasEarlier"]!.GetValue<bool>());
        Assert.Empty(Seqs(WebUiTurnIndex.Read(nested, 0, 3, 10)));
        Assert.False(WebUiTurnIndex.Read(nested, 0, 3, 10)["hasEarlier"]!.GetValue<bool>());
        // A resident owner's frontier bounds the tail; a later beforeSeq does not pass it.
        Assert.Equal(Expected(180, 207), Seqs(WebUiTurnIndex.Read(nested, 0, 500, 10, bound: 208)));
        Assert.Equal(208, WebUiTurnIndex.Read(nested, 0, 500, 10, bound: 208)["latestSeq"]!.GetValue<long>());
        // The parent's rows past the fork and the child's past the nested fork are not read.
        Assert.Equal(Expected(1, 213), Seqs(WebUiTurnIndex.Read(nested, 0, null, 2000)));
    }

    // Opt-in measurement on a large synthetic Archive, one turn per
    // FOXWARM_TURN_INDEX_BENCH_PERIOD rows (default 8, as in a long real Session):
    // FOXWARM_TURN_INDEX_BENCH=<messages> dotnet test --filter WebUiTurnIndexTests.Large
    [Fact]
    public void Large_archive_index_read()
    {
        if (
            !int.TryParse(Environment.GetEnvironmentVariable("FOXWARM_TURN_INDEX_BENCH"), out var count)
            || count <= 0
        )
            return;
        var period = int.TryParse(Environment.GetEnvironmentVariable("FOXWARM_TURN_INDEX_BENCH_PERIOD"), out var configured)
            && configured >= 4
            ? configured
            : 8;
        using var temp = new TempDirectory();
        var store = new SqliteArchiveMessageStore(Path.Combine(temp.Path, "archive.sqlite"), "bench");
        store.Initialize();
        var output_ = new string('o', 1800);
        var rows = new List<ArchiveMessageRecord>();
        for (var seq = 1L; seq <= count; seq++)
        {
            // A prompt, a notice, then tool exchanges and a reply.
            var position = seq % period;
            var message = position switch
            {
                1 => Input(Text("Prompt " + seq + " " + new string('p', 300))),
                2 => Input(System("<foxwarm-system kind=\"event\" type=\"notice\">n</foxwarm-system>")),
                0 => new JsonObject { ["role"] = "model", ["parts"] = new JsonArray(Text("Reply " + new string('r', 800))) },
                _ when position % 2 == 1 => new JsonObject
                {
                    ["role"] = "model",
                    ["parts"] = new JsonArray(new JsonObject { ["functionCall"] = new JsonObject { ["id"] = "c" + seq, ["name"] = "exec", ["args"] = new JsonObject { ["command"] = "ls " + seq } } }),
                },
                _ => new JsonObject
                {
                    ["role"] = "tool",
                    ["parts"] = new JsonArray(new JsonObject { ["functionResponse"] = new JsonObject { ["tool_use_id"] = "c" + (seq - 1), ["name"] = "exec", ["response"] = new JsonObject { ["output"] = output_ } } }),
                },
            };
            message["__meta"] = new JsonObject { ["seq"] = seq, ["timestamp"] = seq };
            rows.Add(ArchiveMessageRecord.Create("bench", "main", seq, seq, message));
            if (rows.Count == 2000)
            {
                store.WriteMessages(rows);
                rows.Clear();
            }
        }
        store.WriteMessages(rows);
        var reader = new SqliteArchiveMessageStore(Path.Combine(temp.Path, "archive.sqlite"), "bench");
        string Measure(Func<JsonObject> read)
        {
            var clock = Stopwatch.StartNew();
            var page = read();
            return $"{clock.Elapsed.TotalMilliseconds:F1} ms/{page["turns"]!.AsArray().Count} turns/{page.ToJsonString().Length / 1024} KiB";
        }
        for (var round = 0; round < 3; round++)
        {
            // The whole index in one read, as before paging.
            var full = Measure(() => WebUiTurnIndex.Read(reader, 0, null, int.MaxValue));
            var tail = Measure(() => WebUiTurnIndex.Read(reader, 0));
            var max = Measure(() => WebUiTurnIndex.Read(reader, 0, null, WebUiTurnIndex.MaxLimit));
            var early = Measure(() => WebUiTurnIndex.Read(reader, 0, count / 10));
            var incremental = Measure(() => WebUiTurnIndex.Read(reader, count - 100));
            output.WriteLine(
                $"{count} rows: full {full}; tail {tail}; max page {max}; page before {count / 10} {early}; afterSeq {count - 100} {incremental}"
            );
        }
    }
}
