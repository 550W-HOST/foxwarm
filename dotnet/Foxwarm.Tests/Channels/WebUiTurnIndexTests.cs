using System.Diagnostics;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Sessions;
using Xunit.Abstractions;

namespace Foxwarm.Tests;

[Trait("Backend", "neutral")]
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

        foreach (var query in new[] { "afterSeq=1.5", "afterSeq=-1", "other=1", "afterSeq=1&afterSeq=2" })
            Assert.Equal(HttpStatusCode.BadRequest, (await f.Admin.GetAsync(route + "?" + query)).StatusCode);
        Assert.Equal(
            HttpStatusCode.NotFound,
            (await f.Admin.GetAsync("api/sessions/missing/history/turns")).StatusCode
        );
    }

    // Opt-in measurement on a large synthetic Archive:
    // FOXWARM_TURN_INDEX_BENCH=<messages> dotnet test --filter WebUiTurnIndexTests.Large
    [Fact]
    public void Large_archive_index_read()
    {
        if (
            !int.TryParse(Environment.GetEnvironmentVariable("FOXWARM_TURN_INDEX_BENCH"), out var count)
            || count <= 0
        )
            return;
        using var temp = new TempDirectory();
        var store = new SqliteArchiveMessageStore(Path.Combine(temp.Path, "archive.sqlite"), "bench");
        store.Initialize();
        var output_ = new string('o', 1800);
        var rows = new List<ArchiveMessageRecord>();
        for (var seq = 1L; seq <= count; seq++)
        {
            // About one turn per 53 rows: a prompt, a notice, then tool exchanges and a reply.
            var position = seq % 53;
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
        for (var round = 0; round < 3; round++)
        {
            var clock = Stopwatch.StartNew();
            var index = WebUiTurnIndex.Read(reader, 0);
            var full = clock.Elapsed;
            clock.Restart();
            WebUiTurnIndex.Read(reader, count - 100);
            output.WriteLine(
                $"{count} rows, {index["turns"]!.AsArray().Count} turns: full {full.TotalMilliseconds:F0} ms, "
                    + $"incremental {clock.Elapsed.TotalMilliseconds:F1} ms, {index.ToJsonString().Length / 1024} KiB"
            );
        }
    }
}
