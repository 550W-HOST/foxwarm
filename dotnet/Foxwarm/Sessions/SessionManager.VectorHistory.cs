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
    /// mode) searches the default Agent and keeps hits whose top-level ancestor is a topic (a
    /// top-level, unarchived Session of the default Agent), naming it in `topicId` and `topicName`.
    /// </summary>
    internal async Task<JsonObject> SearchVectorHistoryAsync(
        string query,
        int limit,
        string? agent,
        string? sessionId,
        bool compact = false,
        CancellationToken cancellationToken = default,
        bool topics = false
    )
    {
        if (topics)
            agent = WebUiMode.DefaultAgent;
        var topicRoots = new Dictionary<string, JsonObject?>(StringComparer.Ordinal);
        var exact = !string.IsNullOrEmpty(sessionId);
        var lineage = exact ? ArchiveReader(sessionId!).VectorLineage() : null;
        var resolved = exact ? lineage?.FirstOrDefault()?.SessionId ?? sessionId : null;
        var options = exact
            ? new VectorSearchOptions(LineageSessions: lineage)
            : new VectorSearchOptions(Agent: string.IsNullOrEmpty(agent) ? null : agent);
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
            sourceAllowed: topics ? id => TopicRoot(id, topicRoots) is not null : null,
            cancellationToken: cancellationToken
        );
        var sources = search.Sources.OfType<JsonObject>().ToArray();
        if (topics)
        {
            // Named under the source's current identity, which the filter above didn't see.
            sources = sources
                .Where(source =>
                {
                    var topic = TopicRoot(VectorText.Text(source["sessionId"]), topicRoots);
                    if (topic is null)
                        return false;
                    source["topicId"] = topic["id"]?.DeepClone();
                    source["topicName"] = topic["displayName"]?.DeepClone();
                    return true;
                })
                .ToArray();
            search.Sources.Clear();
            foreach (var source in sources)
                search.Sources.Add(source);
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

    // The topic a Session belongs to: its top-level ancestor when that is a top-level, unarchived
    // Session of the default Agent, else null. Every Session on the walked path is remembered.
    private JsonObject? TopicRoot(string sessionId, Dictionary<string, JsonObject?> known)
    {
        var path = new List<string>();
        JsonObject? topic = null;
        string? id = sessionId;
        for (var depth = 0; id is not null && depth < 64; depth++)
        {
            if (known.TryGetValue(id, out var cached))
            {
                topic = cached;
                break;
            }
            path.Add(id);
            var row = Catalog.Get(id);
            if (row is null)
                break;
            id = SessionCatalog.Text(row["parentSessionId"]);
            if (
                id is null
                && SessionCatalog.Text(row["agent"]) == WebUiMode.DefaultAgent
                && !SessionCatalog.Flag(row["archived"])
            )
                topic = row;
        }
        foreach (var visited in path)
            known[visited] = topic;
        return topic;
    }
}
