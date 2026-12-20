using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Foxwarm.Limits;
using Foxwarm.Storage;

namespace Foxwarm.Previews;

internal sealed record Preview(string Id, string Node, int Port, DateTimeOffset CreatedAt)
{
    internal JsonObject Document() => new() { ["id"] = Id, ["node"] = Node, ["port"] = Port, ["createdAt"] = CreatedAt.ToString("O") };
}

internal sealed class PreviewCatalog(IStateDocument document, int maximum)
{
    private readonly object gate = new();
    private Dictionary<string, Preview>? cache;

    private Dictionary<string, Preview> Entries()
    {
        if (cache != null) return cache;
        var entries = new Dictionary<string, Preview>(StringComparer.Ordinal);
        if (document.ReadText() is { } text)
        {
            foreach (var item in JsonNode.Parse(text)!.AsArray())
            {
                var p = new Preview((string)item!["id"]!, (string)item["node"]!, (int)item["port"]!, DateTimeOffset.ParseExact((string)item["createdAt"]!, "O", System.Globalization.CultureInfo.InvariantCulture));
                if (p.Id.Length != 10 || !p.Id.All(PreviewDomain.Alphabet.Contains) || p.Node.Length == 0 || p.Port is < 1 or > 65535)
                    throw new InvalidDataException("Invalid stored preview.");
                entries.Add(p.Id, p);
            }
        }
        return cache = entries;
    }

    internal Preview[] List(string? node = null)
    {
        lock (gate) return Entries().Values.Where(p => node == null || p.Node == node).ToArray();
    }

    internal Preview? Get(string id)
    {
        lock (gate) return Entries().GetValueOrDefault(id);
    }

    internal Preview Create(string node, int port)
    {
        if (port is < 1 or > 65535) throw new ArgumentOutOfRangeException(nameof(port));
        lock (gate)
        {
            var current = Entries();
            if (current.Values.FirstOrDefault(p => p.Node == node && p.Port == port) is { } found) return found;
            if (current.Count >= maximum) throw new TenantLimitException("previews", "The preview limit has been reached. Remove a preview before adding another.");
            string id;
            do id = RandomNumberGenerator.GetString(PreviewDomain.Alphabet, 10); while (current.ContainsKey(id));
            var entry = new Preview(id, node, port, DateTimeOffset.UtcNow);
            Save(new Dictionary<string, Preview>(current) { [id] = entry });
            return entry;
        }
    }

    internal bool Delete(string id)
    {
        lock (gate)
        {
            var next = new Dictionary<string, Preview>(Entries());
            if (!next.Remove(id)) return false;
            Save(next);
            return true;
        }
    }

    private void Save(Dictionary<string, Preview> entries)
    {
        var values = new JsonArray();
        foreach (var item in entries.Values) values.Add((JsonNode)item.Document());
        // A store failure can be reported after publication. Reread on the next operation.
        cache = null;
        document.ReplaceText(values.ToJsonString());
        cache = entries;
    }
}
