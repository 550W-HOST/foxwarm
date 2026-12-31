namespace Foxwarm.Sessions;

/// <summary>
/// One Session's searchable presentation metadata: its catalog row with the live overlay, read
/// without building the full presentation (Archive sequence counts, child counts, ancestry).
/// </summary>
internal sealed record SessionSearchRow(
    string Id,
    string? DisplayName,
    string Agent,
    IReadOnlyList<string> Aliases,
    string? Node,
    string? Cwd,
    string? ModelKey,
    string? ChildModelKey,
    string? ParentSessionId,
    bool Archived,
    double Activity,
    string? AgentDisplayName = null,
    bool Pinned = false, bool Busy = false, bool Queued = false, bool Waiting = false, bool Empty = false,
    SessionProgress Progress = SessionProgress.Finished
);

/// <summary>A matching row, its score and the field that explains the match best.</summary>
internal sealed record SessionSearchMatch(
    SessionSearchRow Row,
    int Score,
    string Field,
    string Value
);

/// <summary>
/// Ranked Session metadata search for the WebUI (global search and the Session pickers). The
/// query splits on whitespace; every term must match some field as a literal substring, ignoring
/// case (ordinal case-insensitive comparison, so no per-row lowercasing). A row's score adds each term's best field match, ordered name before
/// ID and aliases before Agent (its ID or display name), Node, working directory and model; the whole query found in
/// the name adds a phrase bonus, and an archived row ranks lower. Ties go to recent activity.
/// The model-facing session tool keeps its single-substring matcher
/// (<see cref="SessionListQueries.MetadataMatcher"/>).
/// </summary>
internal static class SessionSearch
{
    internal const int MaxTerms = 8;
    private const int ArchivedPenalty = 150;
    private const int PhraseBonus = 300;

    private const StringComparison Ignore = StringComparison.OrdinalIgnoreCase;

    /// <summary>The query's distinct terms, at most <see cref="MaxTerms"/>.</summary>
    internal static string[] Terms(string query) =>
        query
            .Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries)
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .Take(MaxTerms)
            .ToArray();

    /// <param name="nameOnly">Match display names only (Simple mode's topics, which show no
    /// IDs or other metadata).</param>
    internal static IReadOnlyList<SessionSearchMatch> Rank(
        IEnumerable<SessionSearchRow> rows,
        string query,
        bool nameOnly = false
    )
    {
        var terms = Terms(query);
        if (terms.Length == 0)
            return [];
        var phrase = terms.Length > 1 ? string.Join(' ', terms) : null;
        return rows.Select(row => Match(row, terms, phrase, nameOnly))
            .OfType<SessionSearchMatch>()
            .OrderByDescending(match => match.Score)
            .ThenByDescending(match => match.Row.Activity)
            .ThenBy(match => match.Row.Id, StringComparer.Ordinal)
            .ToArray();
    }

    internal static SessionSearchMatch? Match(
        SessionSearchRow row,
        string[] terms,
        string? phrase,
        bool nameOnly = false
    )
    {
        var name = Text(row.DisplayName);
        var total = 0;
        (int Score, string Field, string Value) best = (0, "", "");
        foreach (var term in terms)
        {
            var termBest = Best(row, term, name, nameOnly);
            if (termBest.Score == 0)
                return null;
            total += termBest.Score;
            if (termBest.Score > best.Score)
                best = termBest;
        }
        if (phrase is not null && name.Contains(phrase, Ignore))
            total += PhraseBonus;
        if (row.Archived)
            total -= ArchivedPenalty;
        return new(row, total, best.Field, best.Value);
    }

    private static (int Score, string Field, string Value) Best(
        SessionSearchRow row,
        string term,
        string name,
        bool nameOnly
    )
    {
        var id = row.Id;
        (int Score, string Field, string Value) best = (0, "", "");
        void Consider(int score, string field, string? value)
        {
            if (score > best.Score)
                best = (score, field, value ?? "");
        }
        if (!nameOnly && id.Equals(term, Ignore))
            Consider(1000, "id", row.Id);
        foreach (var alias in nameOnly ? [] : row.Aliases)
            if (alias.Equals(term, Ignore))
                Consider(1000, "alias", alias);
        if (name.Length > 0)
        {
            if (name.Equals(term, Ignore))
                Consider(900, "name", row.DisplayName);
            else if (name.StartsWith(term, Ignore))
                Consider(800, "name", row.DisplayName);
            else if (WordStart(name, term))
                Consider(700, "name", row.DisplayName);
            else if (name.Contains(term, Ignore))
                Consider(600, "name", row.DisplayName);
        }
        if (best.Score >= 600 || nameOnly)
            return best;
        // The part after the Agent prefix is what people type: `fix-ci` for `tidepool/fix-ci`.
        // Aliases are former IDs, so they get the same rule.
        if (IdPrefix(id, term))
            Consider(500, "id", row.Id);
        else if (id.Contains(term, Ignore))
            Consider(400, "id", row.Id);
        foreach (var alias in row.Aliases)
        {
            if (IdPrefix(alias, term))
                Consider(500, "alias", alias);
            else if (alias.Contains(term, Ignore))
                Consider(400, "alias", alias);
        }
        if (best.Score > 0)
            return best;
        Field(row.Agent, 350, 300, "agent");
        Field(row.AgentDisplayName, 350, 300, "agent");
        Field(row.Node, 250, 200, "node");
        Field(row.Cwd, 180, 150, "cwd");
        Field(row.ModelKey, 120, 100, "model");
        Field(row.ChildModelKey, 110, 90, "childModel");
        return best;

        void Field(string? value, int exact, int contains, string field)
        {
            var text = Text(value);
            if (text.Length == 0)
                return;
            if (text.Equals(term, Ignore))
                Consider(exact, field, value);
            else if (text.Contains(term, Ignore))
                Consider(contains, field, value);
        }
    }

    // A prefix of the whole ID or of the part after its Agent prefix.
    private static bool IdPrefix(string id, string term) =>
        id.StartsWith(term, Ignore) || id.AsSpan(id.IndexOf('/') + 1).StartsWith(term, Ignore);

    // A term at the start of a word: the text's start, or after a character that is neither a
    // letter nor a digit (`invoice` in `fix-invoice-tests` or `Fix failing invoice tests`).
    private static bool WordStart(string text, string term)
    {
        for (
            var index = text.IndexOf(term, Ignore);
            index >= 0;
            index = text.IndexOf(term, index + 1, Ignore)
        )
            if (index == 0 || !char.IsLetterOrDigit(text[index - 1]))
                return true;
        return false;
    }

    private static string Text(string? text) =>
        text is null || SessionCatalog.Trim(text).Length == 0 ? "" : text;
}
