using System.Text.Json.Nodes;
using Foxwarm.Models;
using static Foxwarm.AcpWire;

namespace Foxwarm.Sessions;

internal sealed partial class AcpAttachment
{
    private JsonArray? lastOptions;
    private (int Used, long Size)? lastUsage;
    private string? lastTitle;

    private static JsonObject Choice(string value, string? name = null) =>
        new() { ["value"] = value, ["name"] = name ?? value };

    private static JsonObject Selector(string id, string name, string category, string current, JsonArray choices) => new()
    {
        ["type"] = "select", ["id"] = id, ["name"] = name, ["category"] = category,
        ["currentValue"] = current, ["options"] = choices,
    };

    private JsonArray Options()
    {
        var catalog = Sessions.Models.Capture();
        var result = new JsonArray();
        if (!connection.Grant.ModelSelection || catalog.Options.Count == 0)
            return result;
        var (model, effort) = Owner.Entry.WithState(state =>
            (Text(state.AuthorityEnvelope["model"]), Text(state.AuthorityEnvelope["effort"])));
        var key = model is not null && catalog.Contains(model) ? catalog.Canonical(model) : catalog.DefaultKey;
        var leaf = catalog.Resolve(key);
        var options = new JsonArray();
        foreach (var item in catalog.Options)
            options.Add(Choice(item.Key, item.DisplayName));
        if (key is not null && catalog.Options.Any(item => item.Key == key))
            result.Add(Selector("model", "Model", "model", key, options));
        if (leaf.AllowedEfforts.Length > 0)
        {
            var efforts = new JsonArray(Choice("default", "Model default"));
            foreach (var value in leaf.AllowedEfforts)
                efforts.Add(Choice(value));
            result.Add(Selector("effort", "Reasoning effort", "thought_level",
                effort is not null && leaf.AllowedEfforts.Contains(effort) ? effort : "default", efforts));
        }
        return result;
    }

    internal async Task SetOptionAsync(JsonNode id, JsonObject args)
    {
        try
        {
            RequireProjection();
            var name = Required(args, "configId");
            var value = Required(args, "value");
            if (!connection.Grant.ModelSelection || args.ContainsKey("type") && Text(args["type"]) != "select"
                || !Options().OfType<JsonObject>().Any(option => Text(option["id"]) == name && option["options"]!.AsArray().Any(x => Text(x?["value"]) == value)))
                throw new InvalidDataException();
            var patch = new JsonObject { [name] = name == "effort" && value == "default" ? null : value };
            await Owner.Entry.SaveLane.CommitSettingsAsync(patch, Sessions.Models, RequireProjection);
            await RespondAsync(Reply(id, new JsonObject { ["configOptions"] = Options() }));
        }
        catch (Exception)
        {
            if (!Token.IsCancellationRequested)
                await RespondAsync(Error(id, -32602, "The model or reasoning effort is unavailable."));
        }
    }

    private async Task RefreshOptionsAsync()
    {
        var title = Text(Sessions.Catalog.Get(exact)?["displayName"]);
        if (title != lastTitle)
        {
            lastTitle = title;
            await UpdateAsync(new JsonObject { ["sessionUpdate"] = "session_info_update", ["title"] = title is null ? null : Sessions.RedactActivity(title, exact) });
        }
        if (connection.Grant.ModelSelection)
        {
            var options = Options();
            if (!JsonNode.DeepEquals(lastOptions, options))
            {
                lastOptions = options;
                await UpdateAsync(new JsonObject { ["sessionUpdate"] = "config_option_update", ["configOptions"] = options });
            }
        }
        await UsageAsync(onlyIfLimitChanged: true);
    }

    private async Task UsageAsync(bool onlyIfLimitChanged = false)
    {
        if (!connection.Grant.Usage)
            return;
        var catalog = Sessions.Models.Capture();
        if (catalog.All.Count == 0)
            return;
        var leaf = catalog.Resolve(Owner.Entry.WithState(state => Text(state.AuthorityEnvelope["model"])));
        var size = (long)leaf.ContextLimit;
        if (onlyIfLimitChanged && lastUsage?.Size == size)
            return;
        var used = Owner.ContextSummary(ProviderAudioParts.TokensPerSecondForModel(catalog, leaf)).Estimate;
        if (size <= 0 || lastUsage == (used, size))
            return;
        lastUsage = (used, size);
        await UpdateAsync(new JsonObject { ["sessionUpdate"] = "usage_update", ["used"] = used, ["size"] = size });
    }
}
