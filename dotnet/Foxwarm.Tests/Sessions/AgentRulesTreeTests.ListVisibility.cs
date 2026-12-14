using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed partial class AgentRulesTreeTests
{
    private static async Task<ExternalChannelFixture> ListFixture()
    {
        var f = await Fixture();
        var definitions = WorkspaceTools.Definitions();
        foreach (
            var item in AgentToolDefinitions
                .Definitions()
                .Concat(KnowledgeToolDefinitions.Definitions())
                .Concat(ObservationToolDefinitions.Definitions())
                .Concat(MainLocalToolDefinitions.Definitions().OfType<JsonObject>())
                .Concat(UnifiedToolDefinitions.All().OfType<JsonObject>())
        )
            definitions.Add(item.DeepClone());
        f.Registry = SessionToolExecutor.CreateRegistry(
            definitions,
            f.Manager.OutboundMcp,
            owner => f.Manager.IdentityWorkspace(owner).ToolDirectory,
            f.Manager.Nodes,
            f.Manager.NodeProviders
        );
        return f;
    }

    private static Task ListPolicy(ExternalChannelFixture f, string yaml) =>
        f.Manager.Authorization.InstallAsync(Encoding.UTF8.GetBytes(yaml), default);

    private static async Task<JsonObject> SessionList(
        ExternalChannelFixture f,
        SessionOwner? caller = null,
        string scope = "all",
        JsonObject? extra = null
    )
    {
        var args = extra?.DeepClone().AsObject() ?? new JsonObject();
        args["action"] = "list";
        args["scope"] = scope;
        args["count"] ??= 100;
        var result = await f.ToolAsync("session", args, caller);
        Successful(result);
        Assert.Null(result!["output"]);
        return result.AsObject();
    }

    private static string[] ListedSessions(JsonObject list) =>
        list["sessions"]!
            .AsArray()
            .Select(row => row!["id"]!.GetValue<string>())
            .Order(StringComparer.Ordinal)
            .ToArray();

    private static string[] Sorted(params string[] ids) =>
        ids.Order(StringComparer.Ordinal).ToArray();

    // The caller `main/source` with synthetic catalog Sessions around it.
    private static void SeedSessions(ExternalChannelFixture f)
    {
        var source = f.Owner.Id;
        f.Manager.Catalog.Upsert([
            SessionCatalogTests.Row("main/peer1", 6),
            SessionCatalogTests.Row("main/peer2", 5),
            SessionCatalogTests.Row("main/peer3", 4),
            SessionCatalogTests.Row("main/kid2", 3, parent: source),
            SessionCatalogTests.Row("ops/a", 2, agent: "ops"),
            SessionCatalogTests.Row("ops/b", 1, agent: "ops"),
            SessionCatalogTests.Row("ops/kid", 7, parent: source, agent: "ops"),
            SessionCatalogTests.Row("ops/renamed", 8, agent: "ops", aliases: ["ops/old-name"]),
        ]);
    }

    // A Session condition naming an Agent admits that Agent's Sessions, and only them.
    [Fact]
    public async Task Session_list_follows_a_Session_agent_condition()
    {
        await using var f = await ListFixture();
        SeedSessions(f);
        f.Manager.Catalog.Upsert([SessionCatalogTests.Row("dev/x", 9, agent: "dev")]);
        var source = f.Owner.Id;
        await ListPolicy(
            f,
            """
            version: 1
            defaultAction: deny
            rules:
            - {tool: session, args: {action: list}, action: allow}
            - {tool: {source: builtin, name: recall}, args: {sessionId: {session: {agent: ops}}}, action: allow}
            """
        );
        Assert.Equal(
            Sorted(source, "ops/a", "ops/b", "ops/kid", "ops/renamed"),
            ListedSessions(await SessionList(f))
        );
        var query = await SessionList(f, extra: new JsonObject { ["query"] = "ops" });
        Assert.Equal(4, query["total"]!.GetValue<long>());
        Assert.Equal(Sorted(source), ListedSessions(await SessionList(f, scope: "current-agent")));
    }

    [Fact]
    public async Task Session_list_shows_self_and_addressable_Sessions_filtered_before_scope_query_and_paging()
    {
        await using var f = await ListFixture();
        SeedSessions(f);
        var source = f.Owner.Id;
        await ListPolicy(
            f,
            """
            version: 1
            defaultAction: deny
            rules:
            - {tool: session, args: {action: list}, action: allow}
            - {tool: {source: builtin, name: send_to_session}, args: {sessionId: {session: {relation: child}}}, action: allow}
            - {tool: view_session, args: {sessionId: ops/b}, action: allow}
            """
        );
        var all = await SessionList(f);
        Assert.Equal(Sorted(source, "ops/kid", "main/kid2", "ops/b"), ListedSessions(all));
        Assert.Equal(4, all["total"]!.GetValue<long>());
        Assert.Null(all["nextPage"]);
        Assert.Equal(
            Sorted(source, "main/kid2"),
            ListedSessions(await SessionList(f, scope: "current-agent"))
        );

        var page = await SessionList(f, extra: new JsonObject { ["start"] = 1, ["count"] = 2 });
        Assert.Equal(4, page["total"]!.GetValue<long>());
        Assert.Equal(1, page["start"]!.GetValue<int>());
        Assert.Equal(
            "ctl session list --start 3 --count 2 --scope all",
            page["nextPage"]!.GetValue<string>()
        );
        Assert.Equal(2, ListedSessions(page).Length);
        var beyond = await SessionList(f, extra: new JsonObject { ["start"] = 9 });
        Assert.Equal(4, beyond["total"]!.GetValue<long>());
        Assert.Empty(ListedSessions(beyond));

        // Keyword search matches listed Sessions only, and its totals count only them.
        var query = await SessionList(f, extra: new JsonObject { ["query"] = "ops" });
        Assert.Equal(2, query["total"]!.GetValue<long>());
        Assert.Equal(Sorted("ops/b", "ops/kid"), ListedSessions(query));
    }
}
