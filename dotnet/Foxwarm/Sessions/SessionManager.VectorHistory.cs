using System.Text.Json.Nodes;
using Foxwarm.Vector;

namespace Foxwarm.Sessions;

internal sealed partial class SessionManager
{
    /// <summary>
    /// The administrator History search. Each hit names its anchor message (`anchorSeq`, the
    /// best-matching message, or a block's first original message) with a plain `snippet` of it.
    /// The full view adds the message window, its earlier/later probes and images; the compact
    /// view (global search) leaves those out and adds the Session's display name and Agent.
    /// Cancelling stops the embedding wait, the search and the Archive reloads. `topics` (Simple
    /// mode) searches the Sessions whose top-level ancestor is a topic (a top-level, unarchived
    /// Session of the default Agent), in any Agent, naming the topic in `topicId` and `topicName`.
    /// Scopes apply to current identities: content indexed before a rename or move counts where
    /// its Session is now, and the scope narrows the search itself, so closer hits elsewhere don't
    /// crowd a page out.
    /// </summary>
    internal async Task<JsonObject> SearchVectorHistoryAsync(
        string query,
        int limit,
        string? agent,
        string? sessionId,
        bool compact = false,
        CancellationToken cancellationToken = default,
        bool topics = false,
        Func<string, bool>? workAgent = null
    )
    {
        var exact = !string.IsNullOrEmpty(sessionId);
        var lineage = exact ? ArchiveReader(sessionId!).VectorLineage() : null;
        var resolved = exact ? lineage?.FirstOrDefault()?.SessionId ?? sessionId : null;
        IReadOnlyDictionary<string, SessionSearchRow>? topicOf = null;
        VectorSearchOptions options;
        if (exact)
            options = new(LineageSessions: lineage);
        else if (topics || workAgent is not null)
        {
            Dictionary<string, SessionSearchRow> members;
            if (topics)
            {
                members = await TopicMembersAsync(workAgent);
                topicOf = members;
            }
            else
                members = (await SearchRowsAsync()).Where(row => workAgent!(row.Agent)
                    && (string.IsNullOrEmpty(agent) || agent == row.Agent)).ToDictionary(row => row.Id);
            // Every ID their content was indexed under: the current ones and the earlier ones.
            var indexed = members
                .Keys.Concat(
                    HistoricalIdentities()
                        .Where(entry => members.ContainsKey(entry.Canonical))
                        .Select(entry => entry.Id)
                )
                .ToArray();
            if (indexed.Length == 0)
                return new JsonObject
                {
                    ["results"] = new JsonArray(),
                    ["searchKind"] = "vector search",
                };
            options = new(SessionIds: indexed);
        }
        else if (!string.IsNullOrEmpty(agent))
        {
            // A rebuilt row may carry the current ID but the archived message's original Agent.
            var included = new List<string>();
            var excluded = new List<string>();
            foreach (var chain in HistoricalIdentities().GroupBy(entry => entry.Canonical))
            {
                var current = AgentOf(chain.Key);
                if (current == agent && chain.Any(entry => AgentOf(entry.Id) != agent))
                    included.AddRange(chain.Select(entry => entry.Id).Append(chain.Key));
                else if (current != agent && chain.Any(entry => AgentOf(entry.Id) == agent))
                    excluded.AddRange(chain.Select(entry => entry.Id).Append(chain.Key));
            }
            options = new(Agent: agent, AgentSessionIds: [.. included], ExcludedSessionIds: [.. excluded]);
        }
        else
            options = new();
        var search = await VectorRecall.SearchAsync(
            Vector,
            ArchiveReader,
            query,
            limit,
            options,
            exact ? "current-session"
                : string.IsNullOrEmpty(agent) ? "global"
                : "current-agent",
            resolved,
            bounded: true,
            cancellationToken: cancellationToken,
            // Simple mode shows and opens what people and the assistant wrote: a hit anchors on
            // such a message in its range, and a range without one isn't listed.
            readable: topics
                ? record => HistorySearchSnippet.Readable(record.Message, record.Seq)
                : null,
            zone: Clock.Zone
        );
        var sources = search.Sources.OfType<JsonObject>().ToArray();
        if (topicOf is not null)
            // Sources are named under their current identity.
            foreach (var source in sources)
                if (topicOf.TryGetValue(VectorText.Text(source["sessionId"]), out var topic))
                {
                    source["topicId"] = topic.Id;
                    source["topicName"] = topic.DisplayName;
                }
        foreach (var source in sources)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var messages = (source["messages"] as JsonArray)?.OfType<JsonObject>().ToArray() ?? [];
            var anchor = SessionWait.Number(source["anchorSeq"]);
            var anchorMessage =
                messages.FirstOrDefault(message =>
                    SessionWait.Number(message["__meta"]?["seq"]) == anchor
                ) ?? messages.FirstOrDefault();
            if (anchorMessage is not null)
            {
                source["snippet"] = HistorySearchSnippet.For(anchorMessage, query);
                source["anchorTime"] = anchorMessage["__meta"]?["timestamp"]?.DeepClone();
            }
            else if (VectorText.Text(source["fallbackExcerpt"]) is { Length: > 0 } excerpt)
                source["snippet"] = HistorySearchSnippet.ForIndexedText(excerpt, query);
            if (compact)
            {
                source.Remove("messages");
                continue;
            }
            var seqs = messages
                .Select(message => SessionWait.Number((message["__meta"] as JsonObject)?["seq"]))
                .OfType<double>()
                .Where(number =>
                    number > 0 && number <= 9007199254740991 && Math.Floor(number) == number
                )
                .Select(number => (long)number)
                .ToArray();
            var range = source["sourceRange"] as JsonObject;
            var first =
                seqs.Length > 0 ? seqs[0]
                : SessionWait.Number(range?["startSeq"]) is { } start ? (long?)start
                : null;
            var last =
                seqs.Length > 0 ? seqs[^1]
                : SessionWait.Number(range?["endSeq"]) is { } end ? (long?)end
                : null;
            var available =
                source["kind"]?.GetValue<string>() != "unavailable" && first is > 0 && last is > 0;
            var archive = ArchiveReader(VectorText.Text(source["sessionId"]));
            source["firstSeq"] = first;
            source["lastSeq"] = last;
            source["hasEarlier"] =
                available && archive.ReadEffectiveMessagesPage(null, first - 1, 1).Count > 0;
            source["hasLater"] =
                available && archive.ReadEffectiveMessagesPage(last + 1, null, 1).Count > 0;
        }
        if (compact)
        {
            // Names for the result list from the catalog alone; a Session no longer in it
            // (deleted, with its Archive kept) has none.
            var ids = sources
                .Select(source => VectorText.Text(source["sessionId"]))
                .Distinct(StringComparer.Ordinal)
                .ToArray();
            var rows = ids.Chunk(200)
                .SelectMany(Catalog.GetMany)
                .ToDictionary(row => SessionCatalog.Text(row["id"])!, StringComparer.Ordinal);
            foreach (var source in sources)
                if (rows.TryGetValue(VectorText.Text(source["sessionId"]), out var row))
                {
                    source["displayName"] = row["displayName"]?.DeepClone();
                    source["agent"] = row["agent"]?.DeepClone();
                    source["archived"] = SessionCatalog.Flag(row["archived"]);
                }
            return new JsonObject
            {
                ["results"] = search.Sources,
                ["searchKind"] = search.SearchLabel,
            };
        }
        var result = new JsonObject
        {
            ["results"] = search.Sources,
            ["searchKind"] = search.SearchLabel,
        };
        await Images.ExternalizeTreeAsync(result, strict: false);
        return result;
    }

    // Simple mode's topics and everything under them, in any Agent: Session ID → its topic. A
    // topic is a top-level, unarchived Session of the default Agent.
    private async Task<Dictionary<string, SessionSearchRow>> TopicMembersAsync(Func<string, bool>? workAgent)
    {
        var rows = (await SearchRowsAsync()).Where(row => workAgent is null || workAgent(row.Agent)).ToDictionary(row => row.Id, StringComparer.Ordinal);
        var known = new Dictionary<string, SessionSearchRow?>(StringComparer.Ordinal);
        foreach (var start in rows.Keys)
        {
            var path = new List<string>();
            var onPath = new HashSet<string>(StringComparer.Ordinal);
            SessionSearchRow? topic = null;
            string? id = start;
            // Up to a remembered Session, a top-level one, a gone parent or a cycle.
            while (id is not null)
            {
                if (known.TryGetValue(id, out var remembered))
                {
                    topic = remembered;
                    break;
                }
                if (!rows.TryGetValue(id, out var row) || !onPath.Add(id))
                    break;
                path.Add(id);
                if (row.ParentSessionId is null || workAgent is not null && !rows.ContainsKey(row.ParentSessionId))
                {
                    topic = (workAgent is not null || row.Agent == WebUiMode.DefaultAgent) && !row.Archived ? row : null;
                    break;
                }
                id = row.ParentSessionId;
            }
            foreach (var visited in path)
                known[visited] = topic;
        }
        return known
            .Where(entry => entry.Value is not null)
            .ToDictionary(entry => entry.Key, entry => entry.Value!, StringComparer.Ordinal);
    }

    private IReadOnlyList<(string Id, string Canonical)> HistoricalIdentities() =>
        ArchiveReader(WebUiMode.DefaultAgent).HistoricalIdentities();

    // An Archive identity's Agent; none for a historical form that isn't a Session ID now.
    private static string? AgentOf(string id) =>
        SessionIdentity.IsValid(id) ? SessionIdentity.Agent(id) : null;
}
