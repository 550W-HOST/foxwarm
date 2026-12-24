using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

[Trait("Backend", "neutral")]
public sealed class SessionSearchTests
{
    private static SessionSearchRow Row(
        string id,
        string? name = null,
        double activity = 0,
        bool archived = false,
        string[]? aliases = null,
        string? node = null,
        string? cwd = null,
        string? model = null,
        string? parent = null,
        string? agentName = null
    ) =>
        new(
            id,
            name,
            id.Split('/')[0],
            aliases ?? [],
            node,
            cwd,
            model,
            null,
            parent,
            archived,
            activity,
            agentName
        );

    private static string[] Ids(IEnumerable<SessionSearchMatch> matches) =>
        matches.Select(match => match.Row.Id).ToArray();

    [Fact]
    public void Name_matches_rank_by_position_then_other_fields_and_ties_go_to_recent_activity()
    {
        var ranked = SessionSearch.Rank(
            [
                Row("ops/ledger", "Reconcile invoice totals", activity: 9),
                Row("main/digest", "Weekly invoice digest", activity: 1),
                Row("tidepool/pdf", "Invoice PDF export", activity: 2),
                Row(
                    "tidepool/billing",
                    "Billing support",
                    activity: 50,
                    cwd: "/srv/tidepool/invoices"
                ),
                Row("tidepool/exact", "invoice", activity: 0),
                Row("tidepool/inner", "Reinvoiced orders", activity: 100),
                Row("invoice/agent-match", "Unrelated", activity: 100),
                Row("tidepool/other", "Other", activity: 100),
            ],
            "Invoice"
        );
        Assert.Equal(
            [
                "tidepool/exact",
                "tidepool/pdf",
                "ops/ledger",
                "main/digest",
                "tidepool/inner",
                "invoice/agent-match",
                "tidepool/billing",
            ],
            Ids(ranked)
        );
        Assert.Equal(("name", "Invoice PDF export"), (ranked[1].Field, ranked[1].Value));
        // The Agent prefix of an ID is its Agent: the ID match outranks the Agent field.
        Assert.Equal(("id", "invoice/agent-match"), (ranked[5].Field, ranked[5].Value));
        Assert.Equal(("cwd", "/srv/tidepool/invoices"), (ranked[6].Field, ranked[6].Value));
    }

    [Fact]
    public void An_Agent_display_name_matches_like_its_ID()
    {
        var ranked = SessionSearch.Rank(
            [
                Row("writer/draft", "Chapter outline", agentName: "写作助手"),
                Row("ops/deploy", "Deploy notes", agentName: "Operations"),
            ],
            "写作"
        );
        Assert.Equal(("writer/draft", "agent", "写作助手"), (ranked.Single().Row.Id, ranked.Single().Field, ranked.Single().Value));
    }

    [Fact]
    public void Every_term_must_match_some_field_and_the_whole_phrase_in_the_name_ranks_higher()
    {
        var ranked = SessionSearch.Rank(
            [
                Row("tidepool/a", "Fix failing invoice tests", activity: 1),
                Row("tidepool/b", "Invoice tests that fail", activity: 9),
                Row("tidepool/c", "Fix the build", node: "invoice-runner", activity: 5),
                Row("tidepool/d", "Fix only", activity: 100),
            ],
            "invoice  tests"
        );
        Assert.Equal(["tidepool/b", "tidepool/a"], Ids(ranked));
        Assert.Equal(
            ["tidepool/a"],
            Ids(SessionSearch.Rank(ranked.Select(m => m.Row), "failing invoice"))
        );
        var mixed = SessionSearch.Rank(
            [Row("tidepool/c", "Fix the build", node: "invoice-runner")],
            "fix invoice"
        );
        Assert.Equal(("name", "Fix the build"), (mixed.Single().Field, mixed.Single().Value));
        Assert.Empty(SessionSearch.Rank([Row("main/x", "x")], "   "));
    }

    [Fact]
    public void An_exact_ID_or_alias_ranks_first_and_explains_the_match()
    {
        var ranked = SessionSearch.Rank(
            [
                Row("tidepool/fix-ci-2", "fix-ci follow-up", activity: 100),
                Row("tidepool/old", "Renamed", aliases: ["tidepool/fix-ci"], activity: 1),
                Row("tidepool/fix-ci", "Fix failing invoice tests", activity: 2),
            ],
            "tidepool/fix-ci"
        );
        Assert.Equal(["tidepool/fix-ci", "tidepool/old", "tidepool/fix-ci-2"], Ids(ranked));
        Assert.Equal(("id", "tidepool/fix-ci"), (ranked[0].Field, ranked[0].Value));
        Assert.Equal(("alias", "tidepool/fix-ci"), (ranked[1].Field, ranked[1].Value));
        // The local part of an ID is what people type.
        var local = SessionSearch.Rank(
            [Row("tidepool/fix-ci", "Fix failing invoice tests"), Row("main/prefix-fix", "Other")],
            "fix-c"
        );
        Assert.Equal(["tidepool/fix-ci"], Ids(local));
        Assert.Equal("id", local[0].Field);
        // An alias is a former ID: its local part is a prefix too (500), above a substring
        // of another ID (400).
        var alias = SessionSearch.Rank(
            [
                Row("ops/prefix-fix-c", "Other", activity: 100),
                Row("tidepool/renamed", "Renamed", aliases: ["tidepool/fix-ci"]),
            ],
            "fix-c"
        );
        Assert.Equal(["tidepool/renamed", "ops/prefix-fix-c"], Ids(alias));
        Assert.Equal(("alias", 500), (alias[0].Field, alias[0].Score));
        Assert.Equal(400, alias[1].Score);
    }

    [Fact]
    public void Archived_rows_rank_below_live_rows_with_the_same_match()
    {
        var ranked = SessionSearch.Rank(
            [
                Row("main/old", "Weekly digest", archived: true, activity: 100),
                Row("main/new", "Weekly digest", activity: 1),
            ],
            "weekly"
        );
        Assert.Equal(["main/new", "main/old"], Ids(ranked));
    }

    [Fact]
    public void Model_and_Node_matches_name_their_field()
    {
        var ranked = SessionSearch.Rank(
            [Row("main/a", "Alpha", model: "opus"), Row("main/b", "Beta", node: "gpu-opus-1")],
            "opus"
        );
        Assert.Equal(["main/b", "main/a"], Ids(ranked));
        Assert.Equal(("node", "gpu-opus-1"), (ranked[0].Field, ranked[0].Value));
        Assert.Equal(("model", "opus"), (ranked[1].Field, ranked[1].Value));
    }

    [Fact]
    public async Task Search_projects_the_requested_page_with_match_fields_and_parent_names()
    {
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        var work = Path.Combine(temp.Path, "work");
        Directory.CreateDirectory(work);
        var options = new ResponsesClientOptions(
            new Uri("http://127.0.0.1:1"),
            "wire",
            "a",
            "",
            "",
            713
        );
        var models = HostModels.Parse(
            JsonNode
                .Parse(
                    """{"default":"a","providers":{"a":{"providerType":"openai-responses","baseUrl":"http://127.0.0.1:1","models":["wire"]}}}"""
                )!
                .AsObject(),
            new JsonObject()
        );
        await using var manager = new SessionManager(data, work, options, models);
        await manager.LoadAsync();
        await manager.CreateAgentAsync("tidepool", false);
        var parent = await manager.CreateNamedAsync("tidepool", "release", "Prepare v0.5.0", null);
        await manager.CreateNamedAsync(
            "tidepool",
            "pdf",
            "Invoice PDF export",
            null,
            parentSessionId: parent.Id
        );
        await manager.CreateNamedAsync("tidepool", "fix-ci", "Fix failing invoice tests", null);
        await manager.CreateNamedAsync("main", "digest", "Weekly digest (reinvoiced)", null);
        await manager.CreateNamedAsync("main", "unrelated", "Unrelated work", null);
        var queries = new SessionListQueries(new SessionRuntime(manager));

        var first = await queries.SearchAsync("invoice", 2);
        Assert.Equal(3, first["total"]!.GetValue<int>());
        Assert.True(first["hasMore"]!.GetValue<bool>());
        Assert.True(first["candidateCount"]!.GetValue<int>() >= 5);
        var sessions = first["sessions"]!.AsArray().Select(row => row!["id"]!.GetValue<string>());
        Assert.Equal(["tidepool/pdf", "tidepool/fix-ci"], sessions);
        Assert.Equal(
            "Invoice PDF export",
            first["sessions"]![0]!["displayName"]!.GetValue<string>()
        );
        Assert.Equal("name", first["matches"]!["tidepool/pdf"]!["field"]!.GetValue<string>());
        Assert.Equal(
            "Prepare v0.5.0",
            first["parentNames"]!["tidepool/release"]!.GetValue<string>()
        );

        var next = await queries.SearchAsync("invoice", 2, 2);
        Assert.False(next["hasMore"]!.GetValue<bool>());
        // Sessions of the default Agent have bare IDs.
        Assert.Equal(
            ["digest"],
            next["sessions"]!.AsArray().Select(row => row!["id"]!.GetValue<string>())
        );

        // Their Agent isn't part of the ID, so an Agent match names the Agent field.
        var byAgent = await queries.SearchAsync("main", 10);
        Assert.Equal("agent", byAgent["matches"]!["unrelated"]!["field"]!.GetValue<string>());
        Assert.Equal("main", byAgent["matches"]!["unrelated"]!["value"]!.GetValue<string>());

        // The Agent scope keeps one Agent's Sessions.
        Assert.Equal(
            ["tidepool/pdf", "tidepool/fix-ci"],
            Page(await queries.SearchAsync("invoice", 10, agent: "tidepool"))
        );
        Assert.Empty(Page(await queries.SearchAsync("invoice", 10, agent: "ops")));

        // Simple mode's topics: the default Agent's top-level Sessions, matched by name only.
        await manager.CreateNamedAsync(
            "main",
            "follow-up",
            "Digest follow-up",
            null,
            parentSessionId: "digest"
        );
        Assert.Equal(["digest"], Page(await queries.SearchAsync("digest", 10, topics: true)));
        Assert.Equal(["digest", "follow-up"], Page(await queries.SearchAsync("digest", 10)));
        // `unrelated` matches its ID and its Agent, which a topic search doesn't look at.
        Assert.Empty(Page(await queries.SearchAsync("main", 10, topics: true)));
        Assert.Equal(["unrelated"], Page(await queries.SearchAsync("unrelated work", 10, topics: true)));

        static string[] Page(JsonObject result) =>
            result["sessions"]!.AsArray().Select(row => row!["id"]!.GetValue<string>()).ToArray();
    }

    [Fact]
    public void A_name_only_search_ignores_IDs_aliases_and_other_fields()
    {
        var rows = new[]
        {
            Row("main/refund", "Customer refund", aliases: ["main/old-name"]),
            Row("main/notes", "Notes", cwd: "/srv/refund"),
            Row("main/plain", null),
        };
        Assert.Equal(["main/refund"], Ids(SessionSearch.Rank(rows, "refund", nameOnly: true)));
        Assert.Empty(SessionSearch.Rank(rows, "old-name", nameOnly: true));
        Assert.Empty(SessionSearch.Rank(rows, "plain", nameOnly: true));
        Assert.Equal(["main/refund", "main/notes"], Ids(SessionSearch.Rank(rows, "refund")));
    }
}
