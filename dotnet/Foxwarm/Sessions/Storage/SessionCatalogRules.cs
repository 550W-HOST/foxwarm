using System.Globalization;
using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

/// <summary>
/// Row access the shared catalog rules run over. An implementation answers from the catalog's
/// current transaction, so a rule sees the rows its own mutation is about to change.
/// </summary>
internal interface ICatalogRowView
{
    JsonObject? Get(string id);

    JsonObject Resolve(string requested);

    JsonObject[] IdentityChildren(string id);

    /// <summary>
    /// Every row in Session ID byte order, each with its parent reference resolved the way
    /// <see cref="Resolve"/> does: the exact Session, else a unique alias owner, else null.
    /// </summary>
    IReadOnlyList<(JsonObject Row, string? Parent)> ResolvedRows();
}

/// <summary>
/// The catalog's presentation, deletion-selection and identity rules, shared by every
/// <see cref="ISessionCatalogStore"/>. Each rule reads through an <see cref="ICatalogRowView"/>
/// and returns the rows to write; the store writes them in its own transaction.
/// </summary>
internal static class SessionCatalogRules
{
    // Whitespace the source trims from parent references, as one character set.
    internal const string Spaces =
        "\u0009\u000A\u000B\u000C\u000D\u0020\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF";

    private static string? Text(JsonNode? node) => SessionCatalog.Text(node);

    private static bool Flag(JsonNode? node) => SessionCatalog.Flag(node);

    private static readonly Comparer<string> IdCollation = Comparer<string>.Create(
        (a, b) => SessionCatalog.SidebarCollation.Compare(a, b, CompareOptions.None)
    );

    internal static string? TreeParent(JsonObject row) =>
        Text(row["parentSessionId"]) is { } raw && SessionCatalog.Trim(raw).Length > 0
            ? SessionCatalog.Trim(raw)
            : null;

    internal static JsonObject RequiredMain(
        ICatalogRowView view,
        string requested,
        string label = "sessionId"
    )
    {
        var id = Text(view.Resolve(requested)["sessionId"]);
        return id is not null && view.Get(id) is { } row
            ? row
            : throw new SessionPresentationException(
                $"{label} session \"{requested}\" was not found.",
                label == "sessionId"
                    ? "SESSION_NOT_FOUND"
                    : label.ToUpperInvariant() + "_NOT_FOUND",
                404
            );
    }

    private static string? OptionalMain(ICatalogRowView view, JsonNode? value, string label)
    {
        if (value is null)
            return null;
        if (Text(value) is not { } text)
            throw new SessionPresentationException(
                $"{label} must be a string, null, or omitted.",
                "MOVE_SESSION_FAILED",
                500
            );
        text = SessionCatalog.Trim(text);
        return text.Length == 0 ? null : Text(RequiredMain(view, text, label)["id"]);
    }

    internal static void ValidateParent(ICatalogRowView view, string child, string? parent)
    {
        if (parent is null)
            return;
        if (parent == child)
            throw new SessionPresentationException(
                "A session cannot be assigned as a child of itself.",
                "SELF_PARENT_NOT_ALLOWED"
            );
        var seen = new HashSet<string>(StringComparer.Ordinal) { child };
        var cursor = parent;
        while (cursor is not null)
        {
            var canonical = Text(view.Resolve(cursor)["sessionId"]);
            if (canonical is null)
                break;
            if (!seen.Add(canonical))
                throw new SessionPresentationException(
                    $"Session \"{child}\" cannot be moved under descendant \"{parent}\" because that would create a parent cycle.",
                    "PARENT_CYCLE_NOT_ALLOWED"
                );
            cursor = TreeParent(view.Get(canonical)!);
        }
    }

    internal static (JsonObject Result, JsonObject[] Rows) SetBrief(
        ICatalogRowView view, string id, string path, JsonObject stamp
    )
    {
        var row = view.Get(id);
        if (row is null || Text(row["briefPath"]) != path || JsonNode.DeepEquals(row["brief"], stamp))
            return (new(), []);
        row["brief"] = stamp.DeepClone();
        return (new(), [row]);
    }

    internal static (JsonObject Result, JsonObject[] Rows) SetLastChannel(
        ICatalogRowView view,
        string id,
        JsonObject channel
    )
    {
        var row = RequiredMain(view, id);
        var meta = row["meta"] as JsonObject ?? new JsonObject();
        meta["lastChannel"] = channel.DeepClone();
        row["meta"] = meta;
        return (new JsonObject { ["success"] = true }, new[] { row });
    }

    internal static (JsonObject Result, JsonObject[] Rows) Archive(
        ICatalogRowView view,
        string requested,
        bool archived,
        bool descendants,
        bool singleCommand
    )
    {
        var root = RequiredMain(view, requested);
        var ids = new List<string> { Text(root["id"])! };
        var recursive = archived && descendants;
        if (recursive)
            ids.AddRange(Descendants(view, ids[0]).Descendants);
        var changed = new List<JsonObject>();
        var matched = new List<string>();
        foreach (var id in ids)
        {
            var row = view.Get(id);
            if (row is null)
                continue;
            matched.Add(id);
            if (Flag(row["archived"]) == archived && !singleCommand)
                continue;
            row["archived"] = archived;
            changed.Add(row);
        }
        return (
            new JsonObject
            {
                ["success"] = true,
                ["archived"] = archived,
                ["includeDescendants"] = recursive,
                ["matchedCount"] = matched.Count,
                ["changedCount"] = changed.Count,
                ["matchedSessionIds"] = IdArray(matched),
                ["changedSessionIds"] = IdArray(changed.Select(row => Text(row["id"])!)),
            },
            changed.ToArray()
        );
    }

    /// <summary>
    /// Archives or restores several Sessions as one change; an unknown one fails them all.
    /// Descendants of every level join an archive on request, never a restore.
    /// </summary>
    internal static (JsonObject Result, JsonObject[] Rows) ArchiveMany(
        ICatalogRowView view,
        IReadOnlyList<string> requested,
        bool archived,
        bool descendants
    )
    {
        var ids = requested.Select(id => Text(RequiredMain(view, id)["id"])!).Distinct(StringComparer.Ordinal).ToList();
        if (archived && descendants)
            ids.AddRange(UnarchivedDescendants(view, ids));
        var changed = new List<JsonObject>();
        foreach (var id in ids)
        {
            var row = view.Get(id)!;
            if (Flag(row["archived"]) == archived)
                continue;
            row["archived"] = archived;
            changed.Add(row);
        }
        return (
            new JsonObject { ["success"] = true, ["archived"] = archived, ["changedCount"] = changed.Count },
            changed.ToArray()
        );
    }

    /// <summary>
    /// Descendants of any level below <paramref name="roots"/> that aren't archived yet, each once
    /// and without the roots themselves.
    /// </summary>
    internal static string[] UnarchivedDescendants(ICatalogRowView view, IReadOnlyList<string> roots)
    {
        var rows = view.ResolvedRows();
        var children = rows.ToLookup(pair => pair.Parent, pair => pair.Row, StringComparer.Ordinal);
        var seen = new HashSet<string>(roots, StringComparer.Ordinal);
        var pending = new Queue<string>(roots);
        var found = new List<string>();
        while (pending.TryDequeue(out var parent))
            foreach (var row in children[parent])
            {
                var id = Text(row["id"])!;
                if (!seen.Add(id))
                    continue;
                pending.Enqueue(id);
                if (!Flag(row["archived"]))
                    found.Add(id);
            }
        return found.ToArray();
    }

    internal static (JsonObject Result, JsonObject[] Rows) Pin(
        ICatalogRowView view,
        string requested,
        bool pinned
    )
    {
        var row = RequiredMain(view, requested);
        if (pinned)
            row["pinned"] = true;
        else
            row.Remove("pinned");
        return (
            new JsonObject
            {
                ["success"] = true,
                ["sessionId"] = Text(row["id"]),
                ["pinned"] = pinned,
            },
            new[] { row }
        );
    }

    internal static (JsonObject Result, JsonObject[] Rows) SetParent(
        ICatalogRowView view,
        string requested,
        string? parent
    )
    {
        var row = RequiredMain(view, requested);
        var id = Text(row["id"])!;
        var target = parent is null
            ? null
            : Text(RequiredMain(view, parent, "parentSessionId")["id"]);
        ValidateParent(view, id, target);
        var previous = Text(row["parentSessionId"]);
        if (previous?.Length == 0)
            previous = null;
        var result = new JsonObject
        {
            ["childSessionId"] = id,
            ["parentSessionId"] = target,
            ["previousParentSessionId"] = previous,
        };
        if (previous == target)
            return (result, Array.Empty<JsonObject>());
        if (target is null)
            row.Remove("parentSessionId");
        else
            row["parentSessionId"] = target;
        return (result, new[] { row });
    }

    private static JsonArray IdArray(IEnumerable<string> ids) =>
        new(ids.Select(id => (JsonNode?)JsonValue.Create(id)).ToArray());

    internal static (JsonObject Result, JsonObject[] Rows) Move(
        ICatalogRowView view,
        string requested,
        JsonObject body,
        bool promote
    )
    {
        var moving = RequiredMain(view, requested);
        var id = Text(moving["id"])!;
        var previous = promote ? Text(moving["parentSessionId"]) : TreeParent(moving);
        if (previous?.Length == 0)
            previous = null;
        string? target;
        bool? targetBusy = null;
        if (promote)
        {
            target =
                Text(body["targetParentId"]) is { } raw && SessionCatalog.Trim(raw).Length > 0
                    ? Text(RequiredMain(view, SessionCatalog.Trim(raw), "targetParentId")["id"])
                    : null;
            if (target is not null)
                targetBusy = Flag(view.Get(target)!["busy"]);
        }
        else
            target = body.ContainsKey("parentSessionId")
                ? OptionalMain(view, body["parentSessionId"], "parentSessionId")
                : previous;
        ValidateParent(view, id, target);
        var changed = false;
        if (promote || previous != target)
        {
            var writtenParent = target is null ? null : Text(view.Resolve(target)["sessionId"]);
            if (target is not null && writtenParent is null)
                throw new SessionPresentationException(
                    $"Session \"{target}\" not found.",
                    "MOVE_SESSION_FAILED",
                    500
                );
            if (Text(moving["parentSessionId"]) != writtenParent)
            {
                if (writtenParent is null)
                    moving.Remove("parentSessionId");
                else
                    moving["parentSessionId"] = writtenParent;
                changed = true;
            }
        }
        var response = new JsonObject
        {
            ["success"] = true,
            ["sessionId"] = id,
            ["parentSessionId"] = TreeParent(moving),
            ["previousParentSessionId"] = previous,
        };
        if (promote)
        {
            response["operation"] = target is null ? "promote-to-root" : "move-up";
            response["targetParentId"] = target;
            response["sessionBusy"] = Flag(moving["busy"]);
            if (targetBusy is not null)
                response["targetParentBusy"] = targetBusy;
        }
        return (response, changed ? [moving] : []);
    }

    internal static (string[] Descendants, string[] Direct, string[] PostOrder) Descendants(
        ICatalogRowView view,
        string root
    )
    {
        var children = new Dictionary<string, List<string>>(StringComparer.Ordinal);
        foreach (var (row, parent) in view.ResolvedRows())
        {
            if (parent is null)
                continue;
            if (!children.TryGetValue(parent, out var group))
                children[parent] = group = [];
            group.Add(Text(row["id"])!);
        }
        foreach (var group in children.Values)
        {
            var sorted = group.OrderBy(id => id, IdCollation).ToArray();
            group.Clear();
            group.AddRange(sorted);
        }
        var visited = new HashSet<string>(StringComparer.Ordinal);
        var visiting = new HashSet<string>(StringComparer.Ordinal);
        var descendants = new List<string>();
        var post = new List<string>();
        void Visit(string id, bool include)
        {
            if (!visiting.Add(id))
                throw new SessionPresentationException(
                    $"Session relation cycle detected while traversing descendants of \"{root}\".",
                    "SESSION_RELATION_CYCLE",
                    409
                );
            if (visited.Contains(id))
            {
                visiting.Remove(id);
                return;
            }
            if (include)
                descendants.Add(id);
            foreach (var child in children.GetValueOrDefault(id) ?? [])
                Visit(child, true);
            visiting.Remove(id);
            visited.Add(id);
            post.Add(id);
        }
        Visit(root, false);
        return (
            descendants.ToArray(),
            (children.GetValueOrDefault(root) ?? []).ToArray(),
            post.ToArray()
        );
    }

    internal static DeleteSelection SelectDeletion(
        ICatalogRowView view,
        string requested,
        bool recursive
    )
    {
        var root = Text(RequiredMain(view, requested)["id"])!;
        if (recursive)
        {
            var tree = Descendants(view, root);
            return new(root, [root, .. tree.Descendants], tree.Direct, tree.PostOrder);
        }
        var direct = view.ResolvedRows()
            .Where(pair => pair.Parent == root)
            .Select(pair => Text(pair.Row["id"])!)
            .OrderBy(id => id, IdCollation)
            .ToArray();
        return new(root, [root], direct, [root]);
    }

    /// <summary>
    /// The rows an identity move writes: the lifetime under its new ID, Agent and aliases,
    /// and the children whose parent reference named the old ID. <c>Direct</c> lists those
    /// children by their written IDs.
    /// </summary>
    internal sealed record IdentityRewrite(
        bool HasSource,
        JsonObject[] Rows,
        string[] Direct
    );

    internal static IdentityRewrite RewriteIdentity(
        ICatalogRowView view,
        string from,
        string to,
        string agent,
        string[] aliases,
        bool requireSource
    )
    {
        var source = view.Get(from);
        var existing = view.Get(to);
        if (source is not null && existing is not null)
            throw new InvalidDataException(
                "Identity recovery has conflicting exact Main lifetimes."
            );
        if (source is null && (requireSource || existing is null))
            throw new InvalidDataException("Identity move lacks its exact Main lifetime.");
        var row = source ?? existing!;
        row["id"] = to;
        if (Text(row["agent"]) != agent)
            row.Remove("acpBinding");
        row["agent"] = agent;
        row["aliases"] = new JsonArray(
            aliases.Select(value => (JsonNode?)JsonValue.Create(value)).ToArray()
        );
        var direct = view.IdentityChildren(from);
        var children = direct.Where(child => Text(child["id"]) != from).ToArray();
        if (Text(row["parentSessionId"]) == from)
            row["parentSessionId"] = to;
        foreach (var child in children)
            child["parentSessionId"] = to;
        return new(
            source is not null,
            [SessionCatalog.Project(row), .. children.Select(SessionCatalog.Project)],
            direct.Select(child => Text(child["id"]) == from ? to : Text(child["id"])!).ToArray()
        );
    }
}
