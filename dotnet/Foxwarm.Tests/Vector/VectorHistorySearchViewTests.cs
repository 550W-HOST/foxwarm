using System.Net;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

/// <summary>
/// Global search's use of the History search route: the compact view, each hit's anchor and
/// snippet, readiness, and a search the caller abandons.
/// </summary>
[Collection("Vector native")]
public sealed class VectorHistorySearchViewTests
{
    private static async Task<(MainHost Host, HttpClient Admin)> HostAsync(VectorFixture f)
    {
        var settings = await HttpServerSettings.CaptureDesktopAsync(f.Data);
        var host = await MainHost.CreateAsync(
            [],
            f.Data,
            f.Work,
            new ModelConfiguration(f.Data),
            settings,
            null
        );
        await host.App.StartAsync();
        // HTTP serves while the Vector owner starts beside it, and a search before the owner is
        // ready is refused. A worker owner, a child process, is still starting when HTTP is up,
        // so wait for the host's own startup task.
        await host.Sessions.Vector.StartAsync();
        var admin = new HttpClient { BaseAddress = new(settings.Address.BaseUrl) };
        admin.DefaultRequestHeaders.Authorization = new("Bearer", settings.Token);
        return (host, admin);
    }

    private static async Task SeedAsync(VectorFixture f, bool child)
    {
        await using var seed = await f.ManagerAsync(child: child, lexical: true);
        await seed.CreateAgentAsync("scope-a", false);
        var owner = await seed.CreateNamedAsync("scope-a", "planning", "Violet planning", null);
        await ForkClearLifecycleTests.AppendAsync(
            owner,
            Enumerable
                .Range(1, 12)
                .Select(index =>
                    index == 7
                        ? VectorFixture.Message(
                            "Unrelated preamble words that pad the start of this message before the topic. "
                                + "Then the dotnet violet rounding rule: round each line before the subtotal."
                        )
                    : index % 2 == 0
                        ? VectorFixture.Message("assistant reply number " + index, "model")
                    : VectorFixture.Message("plain user note number " + index)
                )
                .ToArray()
        );
        await seed.ForceVectorIndexAsync(owner);
    }

    [Fact]
    public async Task Compact_hits_name_their_anchor_message_with_a_snippet_and_no_message_bodies()
    {
        await using var f = await VectorFixture.CreateAsync();
        await SeedAsync(f, child: false);
        var (host, admin) = await HostAsync(f);
        await using var _ = host;
        using var __ = admin;

        var status = JsonNode.Parse(await admin.GetStringAsync("api/setup/status"))!;
        Assert.Equal(
            "ready",
            status["capabilities"]!["historySearch"]!["state"]!.GetValue<string>()
        );

        var compact = JsonNode.Parse(
            await admin.GetStringAsync(
                "api/history/search?query=dotnet%20violet%20rounding&limit=5&view=compact"
            )
        )!;
        var hit = compact["results"]!.AsArray().OfType<JsonObject>().First();
        Assert.Equal("scope-a/planning", hit["sessionId"]!.GetValue<string>());
        Assert.Null(hit["messages"]);
        Assert.Equal(7, hit["anchorSeq"]!.GetValue<int>());
        Assert.True(hit["anchorTime"]!.GetValue<double>() > 0);
        var snippet = hit["snippet"]!.AsObject();
        Assert.Equal("user", snippet["speaker"]!.GetValue<string>());
        var text = snippet["text"]!.GetValue<string>();
        Assert.StartsWith("…", text);
        Assert.Contains("dotnet violet rounding rule", text);
        Assert.Equal("Violet planning", hit["displayName"]!.GetValue<string>());
        Assert.Equal("scope-a", hit["agent"]!.GetValue<string>());
        Assert.False(hit["archived"]!.GetValue<bool>());

        // The full view keeps its message window and probes, with the same anchor.
        var full = JsonNode.Parse(
            await admin.GetStringAsync(
                "api/history/search?query=dotnet%20violet%20rounding&limit=5"
            )
        )!;
        var source = full["results"]!.AsArray().OfType<JsonObject>().First();
        Assert.Equal(7, source["anchorSeq"]!.GetValue<int>());
        Assert.Contains(
            source["messages"]!.AsArray(),
            message => message!["__meta"]!["seq"]!.GetValue<int>() == 7
        );
        Assert.NotNull(source["hasEarlier"]);
        Assert.Equal(text, source["snippet"]!["text"]!.GetValue<string>());

        using var invalid = await admin.GetAsync("api/history/search?query=violet&view=wide");
        Assert.Equal(HttpStatusCode.BadRequest, invalid.StatusCode);
    }

    [Fact]
    public async Task Simple_mode_searches_topics_and_their_background_work_and_names_the_topic()
    {
        await using var f = await VectorFixture.CreateAsync();
        await SeedAsync(f, child: false);
        await using (var seed = await f.ManagerAsync(lexical: true))
        {
            var topic = await seed.CreateNamedAsync("main", "refunds", "Refund topic", null);
            var work = await seed.CreateNamedAsync(
                "main",
                "refund-note",
                "Draft the refund note",
                null,
                parentSessionId: topic.Id
            );
            foreach (
                var (owner, text) in new[]
                {
                    (topic, "violet refund policy for the topic"),
                    (work, "violet refund note drafted in background work"),
                }
            )
            {
                await ForkClearLifecycleTests.AppendAsync(owner, [VectorFixture.Message(text)]);
                await seed.ForceVectorIndexAsync(owner);
            }
        }
        var (host, admin) = await HostAsync(f);
        await using var _ = host;
        using var __ = admin;

        var found = JsonNode.Parse(
            await admin.GetStringAsync(
                "api/history/search?query=violet%20refund&limit=10&view=compact&scope=topics"
            )
        )!;
        var hits = found["results"]!.AsArray().OfType<JsonObject>().ToArray();
        // The other Agent's Session matches too, but isn't a topic's.
        Assert.Equal(
            ["refund-note", "refunds"],
            hits.Select(hit => hit["sessionId"]!.GetValue<string>()).Order().ToArray()
        );
        Assert.All(hits, hit => Assert.Equal("refunds", hit["topicId"]!.GetValue<string>()));
        Assert.All(hits, hit => Assert.Equal("Refund topic", hit["topicName"]!.GetValue<string>()));

        using var scoped = await admin.GetAsync(
            "api/history/search?query=violet&scope=topics&sessionId=refunds"
        );
        Assert.Equal(HttpStatusCode.BadRequest, scoped.StatusCode);
        using var unknown = await admin.GetAsync("api/history/search?query=violet&scope=all");
        Assert.Equal(HttpStatusCode.BadRequest, unknown.StatusCode);

        // Topics by name: the background work isn't a topic.
        var topics = JsonNode.Parse(
            await admin.GetStringAsync("api/session-list/search?q=refund&scope=topics")
        )!;
        Assert.Equal(
            ["refunds"],
            topics["sessions"]!.AsArray().Select(row => row!["id"]!.GetValue<string>())
        );
        var agent = JsonNode.Parse(
            await admin.GetStringAsync("api/session-list/search?q=violet&agent=scope-a")
        )!;
        Assert.Equal(
            ["scope-a/planning"],
            agent["sessions"]!.AsArray().Select(row => row!["id"]!.GetValue<string>())
        );
        using var badScope = await admin.GetAsync("api/session-list/search?q=refund&scope=all");
        Assert.Equal(HttpStatusCode.BadRequest, badScope.StatusCode);
    }

    [Fact]
    public async Task A_block_reference_opens_the_CTX_BLOCK_card_with_its_original_range()
    {
        await using var f = await VectorFixture.CreateAsync();
        await SeedAsync(f, child: false);
        f.Archive("scope-a/planning")
            .WriteBlocks([
                f.Block(
                    "scope-a/planning",
                    block: 1,
                    first: 3,
                    last: 6,
                    summary: "violet planning summary"
                ),
            ]);
        var (host, admin) = await HostAsync(f);
        await using var _ = host;
        using var __ = admin;

        var window = JsonNode.Parse(
            await admin.GetStringAsync(
                "api/history/window?sessionId=scope-a%2Fplanning&target=B%231"
            )
        )!;
        Assert.Equal("block", window["kind"]!.GetValue<string>());
        Assert.Equal(1, window["block"]!["id"]!.GetValue<int>());
        Assert.Equal(3, window["block"]!["rawStartSeq"]!.GetValue<int>());
        Assert.Equal(6, window["block"]!["rawEndSeq"]!.GetValue<int>());
        Assert.Equal(3, window["firstSeq"]!.GetValue<int>());
        Assert.Equal(6, window["lastSeq"]!.GetValue<int>());
        Assert.True(window["hasEarlier"]!.GetValue<bool>());
        Assert.True(window["hasLater"]!.GetValue<bool>());
        var card = window["messages"]!.AsArray().Single()!;
        Assert.Equal(1, card["__meta"]!["contextBlock"]!["id"]!.GetValue<int>());

        using var missing = await admin.GetAsync(
            "api/history/window?sessionId=scope-a%2Fplanning&target=B%239"
        );
        Assert.Equal(HttpStatusCode.NotFound, missing.StatusCode);
        using var invalid = await admin.GetAsync(
            "api/history/window?sessionId=scope-a%2Fplanning&target=B%230"
        );
        Assert.Equal(HttpStatusCode.BadRequest, invalid.StatusCode);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task A_client_that_leaves_a_history_search_aborts_the_embedding_request(bool child)
    {
        await using var f = await VectorFixture.CreateAsync();
        await SeedAsync(f, child);
        var (host, admin) = await HostAsync(f);
        await using var _ = host;
        using var __ = admin;
        var received = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        f.Peer.BeforeResponse = input =>
        {
            if (!input.Contains("abandoned violet", StringComparison.Ordinal))
                return Task.CompletedTask;
            received.TrySetResult();
            return release.Task;
        };
        try
        {
            using var leave = new CancellationTokenSource();
            var request = admin.GetAsync(
                "api/history/search?query=abandoned%20violet&limit=5&view=compact",
                leave.Token
            );
            // A response before the embedding request means the search never reached it.
            if (
                await Task.WhenAny(received.Task, request).WaitAsync(TimeSpan.FromSeconds(30))
                == request
            )
            {
                using var early = await request;
                Assert.Fail(
                    $"The search answered before embedding: {(int)early.StatusCode} {await early.Content.ReadAsStringAsync()}"
                );
            }
            leave.Cancel();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => request);
            // The server stops waiting and cancels its own embedding request.
            var deadline = DateTime.UtcNow.AddSeconds(15);
            bool Aborted() =>
                f.Peer.Aborted.Any(input =>
                    input.Contains("abandoned violet", StringComparison.Ordinal)
                );
            while (!Aborted() && DateTime.UtcNow < deadline)
                await Task.Delay(25);
            Assert.True(Aborted(), "the embedding request was not aborted");
        }
        finally
        {
            release.TrySetResult();
        }
        // The Vector owner keeps serving searches.
        f.Peer.BeforeResponse = null;
        using var after = await admin.GetAsync(
            "api/history/search?query=dotnet%20violet&limit=5&view=compact"
        );
        Assert.Equal(HttpStatusCode.OK, after.StatusCode);
    }
}
