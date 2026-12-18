using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Transfer;

internal enum TransferKey
{
    Agent,
    Session,
    Task,
    Timer,
}

// A destination probe includes retained keys, preparations and currently unresolved references
// as well as live rows. The adapter must repeat it under the publication fence.
internal sealed record TransferTarget(
    string? ImportAs,
    Func<TransferKey, string, bool> Conflict,
    Func<string, bool> HasModel,
    long FileLimit = PortableBounds.FileBytes,
    int ReaderFloor = 0,
    Action<string>? BlockedName = null
);

internal sealed record TransferPlan(
    PortableInventory Inventory,
    TransferIdentity Identity,
    JsonObject Metadata,
    int RequiredReader,
    TransferReport Report
);

// A rename followed by a move can leave several local predecessors of the outgoing
// edge. Select the entire local chain or none of it, independent of ledger order.
internal sealed class TransferReservations(string agent, TransferReport report)
{
    private readonly Dictionary<string, string> edges = new(StringComparer.Ordinal);

    internal void Add(string id, string successor)
    {
        if (SessionIdentity.Agent(id) != agent)
        {
            if (SessionIdentity.Agent(successor) == agent)
                report.DropIdentity(id, successor);
            return;
        }
        if (
            id == successor
            || edges.Count >= PortableBounds.Records
            || !edges.TryAdd(id, successor)
        )
            throw new InvalidDataException("Duplicate or conflicting Session reservation.");
    }

    internal IReadOnlyDictionary<string, string> Select(Action<string, string> keep)
    {
        var owners = new Dictionary<string, string>(edges, StringComparer.Ordinal);
        TransferIdentity.ValidateParents(
            owners.Keys,
            id => owners.GetValueOrDefault(id),
            (id, owner) => owners[id] = owner
        );
        foreach (var (id, successor) in edges)
        {
            var owner = owners[id];
            if (SessionIdentity.Agent(owner) != agent)
            {
                report.DropIdentity(id, owner);
                owners.Remove(id);
            }
            else
                keep(id, successor);
        }
        edges.Clear();
        return owners;
    }
}

internal sealed class TransferIdentity
{
    // The administrator can act on the pair. Other failures may carry private source data.
    internal sealed class NameCollision(string first, string second)
        : Exception(
            $"Session IDs '{first}' and '{second}' collide on case-insensitive filesystems."
        )
    {
        internal string[] Ids => [first, second];
    }

    private sealed record Member(string? Parent, string[] Aliases);

    private readonly Dictionary<string, Member> catalog = new(StringComparer.Ordinal);
    private readonly TransferReservations reservations;
    private readonly Dictionary<string, string> canonical = new(StringComparer.Ordinal);
    private readonly Dictionary<string, string> map = new(StringComparer.Ordinal);
    private readonly Dictionary<string, string> targets = new(StringComparer.OrdinalIgnoreCase);
    private readonly TransferTarget? target;
    private readonly TransferReport report;
    private int aliasCount;

    internal string Source { get; }
    internal string Destination { get; }
    internal IReadOnlyDictionary<string, string> Map => map;
    internal IEnumerable<string> Members => catalog.Keys;
    internal bool Renamed => Source != Destination;

    internal TransferIdentity(string source, TransferTarget? target, TransferReport report)
    {
        this.target = target;
        this.report = report;
        reservations = new(source, report);
        Source = source;
        Destination = target?.ImportAs ?? source;
        AgentCatalog.ValidateName(source);
        PortableBounds.Component(source);
        AgentCatalog.ValidateName(Destination);
        PortableBounds.Component(Destination);
        if (target is not null)
        {
            if (Destination.Equals("main", StringComparison.OrdinalIgnoreCase))
            {
                if (target.BlockedName is null)
                    throw new InvalidDataException("Import as a new named Agent.");
                target.BlockedName("requires_name");
            }
            else
                AgentCatalog.ValidateNewName(Destination);
            RequireFree(TransferKey.Agent, Destination);
        }
    }

    internal void RequireFree(TransferKey kind, string id)
    {
        if (target?.Conflict(kind, id) == true)
            throw new InvalidDataException(
                $"Destination {kind} identity is occupied or referenced."
            );
    }

    internal string? Model(string? model)
    {
        if (model is null)
            return null;
        if (target is not null && !target.HasModel(model))
        {
            report.Add("modelFallback", model);
            return null;
        }
        report.Add("model", model);
        return model;
    }

    private void Register(string id)
    {
        if (map.ContainsKey(id))
            return;
        if (
            map.Count >= PortableBounds.Records
            || !SessionIdentity.IsValid(id)
            || SessionIdentity.Agent(id) != Source
        )
            throw new InvalidDataException("Foreign or invalid Agent package Session identity.");
        var leaf = id[(id.IndexOf('/') + 1)..];
        PortableBounds.Component(leaf);
        PortableBounds.Component(leaf + ".json");
        var mapped = Renamed ? SessionIdentity.Build(Destination, leaf) : id;
        // A source main always needs a rebase, even when verifying the sealed export
        // before a destination name exists. Both legacy spellings occupy the same leaf.
        if (!targets.TryAdd(leaf, id))
        {
            var conflict = new NameCollision(targets[leaf], id);
            throw new InvalidDataException(conflict.Message, conflict);
        }
        RequireFree(TransferKey.Session, mapped);
        map.Add(id, mapped);
    }

    internal void Add(PortableMember row)
    {
        var parent = row.ParentSessionId;
        if (
            parent is not null
            && (!SessionIdentity.IsValid(parent) || SessionIdentity.Agent(parent) != Source)
        )
        {
            report.Add("detachedParent", row.Id);
            parent = null;
        }
        if (parent is not null)
            PortableBounds.Component(parent[(parent.IndexOf('/') + 1)..]);
        if (
            row.Aliases.Length > PortableBounds.Records - aliasCount
            || row.Aliases.Any(alias => alias is null)
        )
            throw new InvalidDataException("Invalid or excessive catalog aliases.");
        aliasCount += row.Aliases.Length;
        var aliases = TransferSelection.LocalAliases(Source, row.Id, row.Aliases, report);
        if (row.Agent != Source || !catalog.TryAdd(row.Id, new(parent, aliases)))
            throw new InvalidDataException("Foreign or duplicate catalog member.");
        Register(row.Id);
        foreach (var alias in aliases)
        {
            if (!canonical.TryAdd(alias, row.Id))
                throw new InvalidDataException("Ambiguous or invalid catalog alias.");
        }
        // Validate presentation independently; no need to retain titles or excerpts in the graph.
        _ = SessionCatalog.Project(
            new()
            {
                ["id"] = map[row.Id],
                ["agent"] = Destination,
                ["displayName"] = row.DisplayName,
                ["archived"] = row.Archived,
                ["pinned"] = row.Pinned,
                ["lastReplyExcerpt"] = row.LastReplyExcerpt,
            }
        );
    }

    internal void Add(PortableReservation row)
    {
        if (catalog.ContainsKey(row.Id))
            throw new InvalidDataException("Duplicate or conflicting Session reservation.");
        reservations.Add(row.Id, row.CanonicalSessionId);
    }

    internal void Seal(ITransferStage? stage = null)
    {
        var local = reservations.Select(
            (id, successor) =>
            {
                Register(id);
                Register(successor);
                stage?.Reservation(map[id], map[successor]);
            }
        );
        foreach (var id in report.DroppedIdentities.Keys)
            canonical.Remove(id);
        foreach (var (alias, owner) in canonical)
            if (
                catalog.ContainsKey(alias)
                || CommittedArchiveIdentity.Resolve(local, alias) != owner
            )
                throw new InvalidDataException(
                    "Catalog alias lacks matching committed identity evidence."
                );
        foreach (var (id, owner) in local)
        {
            // A committed reservation ending at a deleted identity still reserves its names.
            if (catalog.ContainsKey(owner))
                canonical[id] = owner;
        }
        targets.Clear();
        foreach (var id in catalog.Keys)
        {
            var member = catalog[id];
            var resolved = Resolve(member.Parent);
            if (member.Parent is not null && resolved is null)
                report.Add("detachedParent", id);
            catalog[id] = new(resolved, member.Aliases.Where(canonical.ContainsKey).ToArray());
        }
        ValidateParents(catalog.Keys, id => catalog[id].Parent);
    }

    internal static void ValidateParents(
        IEnumerable<string> keys,
        Func<string, string?> parent,
        Action<string, string>? resolved = null
    )
    {
        var depths = new Dictionary<string, int>(StringComparer.Ordinal);
        var path = new List<string>();
        foreach (var start in keys)
        {
            var depth = 0;
            var id = start;
            while (id is not null && !depths.TryGetValue(id, out depth))
            {
                if (path.Count >= PortableBounds.Chain)
                    throw new InvalidDataException(
                        "Cyclic or excessively deep Agent package graph."
                    );
                path.Add(id);
                id = parent(id);
            }
            var owner = id is null ? path[^1] : parent(id) ?? id;
            for (var i = path.Count - 1; i >= 0; --i)
            {
                if (++depth > PortableBounds.Chain)
                    throw new InvalidDataException("Agent package graph exceeds its depth limit.");
                depths.Add(path[i], depth);
                if (path[i] != owner)
                    resolved?.Invoke(path[i], owner);
            }
            path.Clear();
        }
    }

    internal string? Resolve(string? id) =>
        id is null ? null
        : catalog.ContainsKey(id) ? id
        : canonical.GetValueOrDefault(id);

    internal string Local(string id) =>
        Resolve(id) is { } owner
            ? map[owner]
            : throw new InvalidDataException("A required Session is outside the Agent package.");

    internal string MemberId(string id) =>
        catalog.ContainsKey(id)
            ? map[id]
            : throw new InvalidDataException("Missing canonical catalog owner.");

    internal JsonObject Context(string id)
    {
        var row = catalog[id];
        var context = new JsonObject { ["id"] = map[id], ["agent"] = Destination };
        if (row.Parent is not null)
            context["parentSessionId"] = map[row.Parent];
        if (row.Aliases.Length > 0)
            context["aliases"] = new JsonArray(
                row.Aliases.Select(alias => (JsonNode?)map[alias]).ToArray()
            );
        return context;
    }
}
