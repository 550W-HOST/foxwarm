using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Secrets;

internal sealed partial class SecretStore
{
    // The destination is an unpublished file store with its own installation key. Preserve
    // ownership, retirement dates and version numbers: a Set/Create loop would lose them.
    internal int ExportOwned(
        string agent,
        SecretStore destination,
        bool verify,
        IReadOnlyList<string> admittedNames
    )
    {
        lock (gate)
        {
            var selected = Entries()
                .Where(pair => OwnerOf(pair.Value!.AsObject()) == agent)
                .ToArray();
            if (
                !selected
                    .Select(pair => pair.Key)
                    .ToHashSet(StringComparer.Ordinal)
                    .SetEquals(admittedNames)
            )
                throw new IOException(
                    "The Agent's secret selection changed during export. Retry the export."
                );
            var document = destination.Load().DeepClone().AsObject();
            var entries = document["entries"]!.AsObject();
            if (verify && entries.Count != selected.Length)
                throw new IOException("Secret export verification failed.");
            foreach (var (name, node) in selected)
            {
                var record = node!.DeepClone().AsObject();
                var versions = Versions(record).ToArray();
                var copied = verify ? entries[name]?.AsObject() : null;
                if (verify && (copied == null || Versions(copied).Count() != versions.Length))
                    throw new IOException("Secret export verification failed.");
                for (var i = 0; i < versions.Length; i++)
                {
                    var version = versions[i];
                    var value = Decrypt(name, version);
                    if (verify)
                    {
                        var targetVersion = copied!["versions"]![i]!.AsObject();
                        if (value != destination.Decrypt(name, targetVersion))
                            throw new IOException("Secret export verification failed.");
                        version["nonce"] = targetVersion["nonce"]!.DeepClone();
                        version["ciphertext"] = targetVersion["ciphertext"]!.DeepClone();
                    }
                    else
                    {
                        var sealedValue = destination.Encrypt(
                            name,
                            version["version"]!.GetValue<int>(),
                            value
                        );
                        version["nonce"] = sealedValue.Nonce;
                        version["ciphertext"] = sealedValue.Ciphertext;
                    }
                }
                if (verify && !JsonNode.DeepEquals(copied, record))
                    throw new IOException("Secret export verification failed.");
                if (!verify)
                    entries[name] = record;
            }
            if (!verify && selected.Length > 0)
                destination.Commit(document);
            return selected.Length;
        }
    }
}
