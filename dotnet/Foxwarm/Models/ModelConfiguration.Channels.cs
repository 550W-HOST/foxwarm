using System.Text;
using System.Text.Json.Nodes;
using YamlDotNet.Core;
using YamlDotNet.Core.Events;
using YamlDotNet.RepresentationModel;

namespace Foxwarm.Models;

internal sealed partial class ModelConfiguration
{
    internal async Task<(string Raw, JsonObject Receipt)> SaveChannelAsync(
        string baseline,
        string id,
        JsonObject changes
    )
    {
        var raw = "";
        var receipt = await InstallAsync("config", _ =>
        {
            if (ReadCurrentAppRaw() != baseline)
                throw new InvalidDataException("The configuration changed. Refresh Channels and review your changes.");
            var document = new ChannelDocument(baseline);
            var previous = document.Channel(id);
            if (id is "webui" or "tui" || previous is null && (id.Contains(':') || id.Any(char.IsWhiteSpace)))
                throw new InvalidDataException("Choose a different channel ID.");
            if (previous is not null && changes.ContainsKey("type"))
                throw new InvalidDataException("An existing channel's type cannot be changed here.");
            raw = document.Update(id, changes);
            return Task.FromResult(Encoding.UTF8.GetBytes(raw));
        });
        return (raw, receipt);
    }
}

// Setup forms and confirmed QR logins share the same narrow edit: update individual
// fields of one instance, including nested WeCom settings. Leave all other text alone.
internal sealed class ChannelDocument
{
    private readonly string raw;
    private readonly string newline;
    private readonly YamlNode? source;
    private readonly JsonObject app;
    private readonly List<(int Start, int End, string Text)> edits = [];

    internal ChannelDocument(string raw)
    {
        this.raw = raw;
        newline = raw.Contains("\r\n") ? "\r\n" : "\n";
        app = ConfigurationYaml.Parse(raw, "app config", out source);
        AppConfigurationRules.Validate(app);
    }

    internal JsonObject? Channel(string id) => app["channels"]?[id] as JsonObject;

    private static InvalidDataException UseFile() =>
        new("This channel cannot be changed safely here. Edit it in the config file.");

    internal string Update(string id, JsonObject changes)
    {
        var patch = new JsonObject
        {
            ["channels"] = new JsonObject { [id] = changes.DeepClone() },
        };
        return Apply(patch);
    }

    internal string EditIdentity(string id, JsonObject? changes)
    {
        var identities = new JsonObject { [id] = changes };
        return Apply(new JsonObject { ["access"] = new JsonObject { ["identities"] = identities } });
    }

    internal string SetListenAddress(string address)
    {
        try
        {
            return Apply(new JsonObject { ["bot"] = new JsonObject { ["httpHost"] = address } });
        }
        catch (InvalidDataException)
        {
            throw new InvalidDataException(
                $"The config file can't be changed safely here. Set bot.httpHost to {address} in it."
            );
        }
    }

    private string Apply(JsonObject patch)
    {
        string next;
        if (source is null)
        {
            next = raw + (raw.Length > 0 && !raw.EndsWith('\n') ? newline : "") + Block(patch, "") + newline;
            foreach (var (key, value) in patch)
                app[key] = value!.DeepClone();
        }
        else
        {
            UpdateMap(source, app, patch);
            var result = new StringBuilder(raw);
            foreach (var (start, end, text) in edits.OrderByDescending(e => e.Start))
                result.Remove(start, end - start).Insert(start, text);
            next = result.ToString();
        }
        // Check the same reader the installer uses. In particular, a shared value or
        // unusual YAML spelling must never turn a local edit into another change.
        if (!JsonNode.DeepEquals(app, ConfigurationYaml.Parse(next, "app config")))
            throw UseFile();
        return next;
    }

    private void UpdateMap(YamlNode node, JsonObject current, JsonObject patch)
    {
        if (node is not YamlMappingNode map || !node.Anchor.IsEmpty
            || map.Children.Keys.Any(k => k is YamlScalarNode { Value: "<<" }))
            throw UseFile();
        var added = new JsonObject();
        foreach (var (key, value) in patch)
        {
            if (value is null && ReferenceEquals(current, app["access"]?["identities"]) && current.Remove(key))
            {
                RemoveIdentity(map, key);
                continue;
            }
            if (value is null || key == "<<")
                throw UseFile();
            if (!current.TryGetPropertyValue(key, out var previous))
                added[key] = value.DeepClone();
            else
            {
                if (JsonNode.DeepEquals(previous, value))
                    continue;
                var field = map.Children.First(p => p.Key is YamlScalarNode k && k.Value == key);
                if (!field.Key.Anchor.IsEmpty || !field.Value.Anchor.IsEmpty)
                    throw UseFile();
                if (previous is JsonObject child && value is JsonObject nested)
                {
                    UpdateMap(field.Value, child, nested);
                    continue;
                }
                ReplaceValue(field.Value, previous, value);
            }
            current[key] = value.DeepClone();
        }
        if (added.Count == 0)
            return;
        // Appending a new instance keeps the first configured Weixin selected for
        // callers that omit the ID. Other maps can insert fields at the first key.
        var append = map.Children.Count > 0 && (ReferenceEquals(current, app["channels"])
            || ReferenceEquals(current, app["access"]?["identities"]));
        if (map.Style == MappingStyle.Flow)
        {
            var offset = append ? LastMemberEnd(map) : (int)map.Start.Index + 1;
            var fields = added.ToJsonText()[1..^1];
            var text = append ? ", " + fields : fields + (map.Children.Count == 0 ? "" : ", ");
            edits.Add((offset, offset, text));
        }
        else
        {
            var offset = (int)map.Children.First().Key.Start.Index;
            var start = raw.LastIndexOf('\n', Math.Max(0, offset - 1)) + 1;
            var indent = raw[start..offset];
            if (indent.Any(c => c != ' '))
                throw UseFile();
            if (append)
                AppendLine(LastMemberEnd(map), Block(added, indent));
            else
            {
                var above = CommentStart(start);
                // A setting's comment stays directly above it; top-level sections keep their blank line.
                edits.Add((above, above, Block(added, indent) + newline + (above < start && indent.Length == 0 ? newline : "")));
            }
        }
    }

    // The start of the comment lines directly above a line, or the line itself.
    private int CommentStart(int start)
    {
        while (start > 0)
        {
            var previous = start < 2 ? 0 : raw.LastIndexOf('\n', start - 2) + 1;
            if (!raw.AsSpan(previous, start - previous).TrimStart(' ').StartsWith("#"))
                break;
            start = previous;
        }
        return start;
    }

    private void RemoveIdentity(YamlMappingNode map, string id)
    {
        var fields = map.Children.ToList();
        var index = fields.FindIndex(p => p.Key is YamlScalarNode k && k.Value == id);
        if (index < 0 || fields[index].Value is not YamlMappingNode identity || !identity.Anchor.IsEmpty)
            throw UseFile();
        var start = (int)fields[index].Key.Start.Index;
        var end = LastMemberEnd(identity);
        if (identity.Style == MappingStyle.Flow)
            end = raw.IndexOf('}', end) + 1;
        if (end <= start)
            throw UseFile();
        if (map.Style == MappingStyle.Flow && fields.Count > 1)
        {
            if (index + 1 < fields.Count)
                end = (int)fields[index + 1].Key.Start.Index;
            else
                start = raw.LastIndexOf(',', start);
        }
        if (map.Style == MappingStyle.Flow)
        {
            edits.Add((start, end, ""));
            return;
        }
        var indent = (int)fields[index].Key.Start.Column - 1;
        start = raw.LastIndexOf('\n', start - 1) + 1;
        while (start > 0)
        {
            var previous = start < 2 ? 0 : raw.LastIndexOf('\n', start - 2) + 1;
            var line = raw[previous..start];
            if (!line.StartsWith(new string(' ', indent) + "#", StringComparison.Ordinal))
                break;
            start = previous;
        }
        if (raw[end - 1] != '\n')
        {
            var eol = raw.IndexOf('\n', end);
            end = eol < 0 ? raw.Length : eol + 1;
        }
        edits.Add((start, end, fields.Count == 1 ? new string(' ', indent) + "{}" + newline : ""));
    }

    // A collection node's End is the end of its opening event. Find the last
    // physical member in the checked document, including flow and alias forms.
    private int LastMemberEnd(YamlMappingNode map)
    {
        var parser = new Parser(new StringReader(raw));
        var depth = 0;
        var end = 0;
        while (parser.MoveNext())
        {
            var item = parser.Current!;
            if (depth == 0 && (item is not MappingStart || item.Start.Index != map.Start.Index))
                continue;
            depth += item.NestingIncrease;
            if (depth == 0)
                return end;
            // Flow delimiters have zero-width marks on the delimiter itself.
            var offset = (int)item.End.Index;
            if (item is MappingEnd or SequenceEnd && offset < raw.Length && raw[offset] is '}' or ']')
                end = offset + 1;
            else if (item.End.Index > item.Start.Index)
                end = offset;
        }
        throw UseFile();
    }

    private void AppendLine(int end, string text)
    {
        var eol = end > 0 && raw[end - 1] == '\n' ? end - 1 : raw.IndexOf('\n', end);
        var offset = eol < 0 ? raw.Length : eol + 1;
        edits.Add((offset, offset, eol < 0 ? newline + text : text + newline));
    }

    private string Block(JsonObject fields, string indent) =>
        string.Join(newline, fields.Select(pair =>
        {
            var key = pair.Key.Length > 0 && pair.Key.All(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '-')
                ? pair.Key : JsonData.Serialize(pair.Key);
            var prefix = indent + key + ":";
            return pair.Value is JsonObject { Count: > 0 } child
                ? prefix + newline + Block(child, indent + "  ")
                : prefix + " " + JsonData.Serialize(pair.Value);
        }));

    private void ReplaceValue(YamlNode node, JsonNode? previous, JsonNode value)
    {
        var text = value.ToJsonText();
        var start = (int)node.Start.Index;
        var end = (int)node.End.Index;
        if (node is YamlSequenceNode sequence && previous is JsonArray users && value is JsonArray next)
        {
            if (sequence.Children.Any(child => child is not YamlScalarNode scalar
                || !child.Anchor.IsEmpty || scalar.Style is ScalarStyle.Literal or ScalarStyle.Folded))
                throw UseFile();
            // Collection marks cover their opening event. Locate the end after the last scalar.
            var last = sequence.Children.LastOrDefault();
            var block = sequence.Style == SequenceStyle.Block;
            // A login appends one confirmed user. Keep annotations and the spelling of
            // every existing entry, even on a block list with per-user comments.
            if (last is not null && next.Count > users.Count
                && users.Select((user, i) => JsonNode.DeepEquals(user, next[i])).All(equal => equal))
            {
                var offset = (int)last.End.Index;
                var extra = next.Skip(users.Count).Select(item => JsonData.Serialize(item));
                if (block)
                {
                    var indent = raw[(raw.LastIndexOf('\n', start - 1) + 1)..start];
                    if (indent.Any(c => c != ' '))
                        throw UseFile();
                    AppendLine(offset, string.Join(newline, extra.Select(item => indent + "- " + item)));
                }
                else
                    edits.Add((offset, offset, ", " + string.Join(", ", extra)));
                return;
            }
            if (block)
            {
                end = (int)last!.End.Index;
                // The old block sequence may be level with the key (indentless YAML).
                text = "  " + text;
            }
            else
            {
                end = raw.IndexOf(']', last is null ? start : (int)last.End.Index) + 1;
                if (end <= start)
                    throw UseFile();
            }
            if (raw[start..end].Contains('#'))
                throw UseFile();
        }
        else if (node is not YamlScalarNode scalar || scalar.Style is ScalarStyle.Folded or ScalarStyle.Literal)
            throw UseFile();
        else if (start == end)
            text = " " + text;
        edits.Add((start, end, text));
    }
}
