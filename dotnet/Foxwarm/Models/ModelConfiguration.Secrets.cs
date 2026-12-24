using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Secrets;
using Foxwarm.Sessions;

namespace Foxwarm.Models;

internal sealed partial class ModelConfiguration
{
    internal InstanceSecrets Secrets { get; }

    /// <summary>The ChatGPT account of an installation; null in a hosted runtime.</summary>
    internal Foxwarm.ChatGpt.ChatGptAccount? ChatGpt { get; }

    private void RegisterSecretSources()
    {
        // Identity tokens come from the published snapshot, which changes after the save that
        // already invalidated the redactor; refresh again once it is live.
        Access.Changed += _ =>
        {
            Secrets.Invalidate();
            return Task.CompletedTask;
        };
        Secrets.AddSource(
            "models",
            () =>
                ReadInstalledModelsText() is { } text
                    ? ModelLiterals(ConfigurationYaml.Parse(text, "models config"))
                    : []
        );
        Secrets.AddSource(
            "config",
            () =>
                AppLiterals(Effective(ConfigurationYaml.Parse(ReadCurrentAppRaw(), "app config")))
                    .Concat(
                        Access.Snapshot.Select(pair => new KnownSecret(
                            "access." + pair.Key,
                            pair.Value.Token
                        ))
                    )
        );
        Secrets.AddSource(
            "instance",
            () =>
            {
                var values = new List<KnownSecret>();
                if (Access.ReservedInstanceToken is { Length: > 0 } token)
                    values.Add(new KnownSecret("instance-token", token));
                if (
                    (
                        credentials ?? new Foxwarm.Storage.FileInstanceCredentials(Paths.DataRoot)
                    ).Read(Foxwarm.Storage.InstanceCredentialName.NodeEventCapability)
                    is { } capability
                )
                    values.Add(new KnownSecret("node-event-secret", capability.Trim()));
                return values;
            }
        );
    }

    // Where each secret name is referenced, for Setup. Unreadable files contribute nothing.
    internal IReadOnlyDictionary<string, List<JsonObject>> SecretUsages(JsonObject mcpServers)
    {
        var usages = new Dictionary<string, List<JsonObject>>(StringComparer.Ordinal);
        void Add(JsonNode? node, string kind, string id)
        {
            foreach (var name in SecretReferences.ReferencedNames(node))
            {
                if (!usages.TryGetValue(name, out var list))
                    usages[name] = list = [];
                if (
                    !list.Any(item =>
                        SessionWait.Text(item["kind"]) == kind && SessionWait.Text(item["id"]) == id
                    )
                )
                    list.Add(new JsonObject { ["kind"] = kind, ["id"] = id });
            }
        }
        try
        {
            if (ReadInstalledModelsText() is { } text)
            {
                var root = ConfigurationYaml.Parse(text, "models config");
                if ((root["providers"] ?? root["models"]) is JsonObject providers)
                    foreach (var (key, provider) in providers)
                        Add(provider, "provider", key);
                Add(root["defaults"], "setting", "models.defaults.textRedaction.apiKey");
                Add(root["live"], "setting", "models.live");
            }
        }
        catch (Exception error) when (error is IOException or InvalidDataException) { }
        try
        {
            var current = Effective(ConfigurationYaml.Parse(ReadCurrentAppRaw(), "app config"));
            if (current["channels"] is JsonObject channels)
                foreach (var (id, channel) in channels)
                    Add(channel, "channel", id);
            if (current["llm"] is JsonObject llm)
                foreach (var (key, value) in llm)
                    Add(value, "setting", "llm." + key);
            Add(current["asrService"], "setting", "asrService.key");
        }
        catch (Exception error) when (error is IOException or InvalidDataException) { }
        foreach (var (name, server) in mcpServers)
            Add(server, "mcp", name);
        return usages;
    }

    internal static IEnumerable<KnownSecret> ModelLiterals(JsonObject root) =>
        InstanceSecrets.Literals(
            SecretSinks.Models,
            root,
            path =>
                "models."
                + (
                    path.StartsWith("providers.", StringComparison.Ordinal)
                        ? path["providers.".Length..]
                    : path.StartsWith("models.", StringComparison.Ordinal)
                        ? path["models.".Length..]
                    : path
                )
        );

    internal static IEnumerable<KnownSecret> AppLiterals(JsonObject app) =>
        InstanceSecrets.Literals(SecretSinks.App, app, path => "config." + path);

    private bool resolvedWhileLocked;

    private string? LookupModelSecret(string name)
    {
        try
        {
            return Secrets.Lookup(name);
        }
        catch (SecretStoreLockedException)
        {
            resolvedWhileLocked = true;
            return null;
        }
    }
}
