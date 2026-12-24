using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Images;

internal sealed class ProviderImageDedup(string protocol, ImageRequestBudget? budget)
{
    private sealed class Marker { }

    private static readonly ConditionalWeakTable<JsonObject, Marker> Duplicates = new();

    internal static bool IsDeduplicated(JsonObject part) => Duplicates.TryGetValue(part, out _);

    private readonly HashSet<string> seen = new(StringComparer.Ordinal);

    internal void Apply(JsonObject message)
    {
        if (!CompactCandidateBuilder.Visible(message))
            return;
        var parts = (message["parts"] as JsonArray ?? []).OfType<JsonObject>().ToArray();
        foreach (var index in Order(parts, SessionWait.Text(message["role"])))
        {
            var identity = Identity(parts[index]["inlineData"]!.AsObject());
            if (budget is not null)
                budget.Add(parts, index, identity);
            else if (identity is not null && !seen.Add(identity))
                MarkDuplicate(parts, index);
        }
        budget?.EndMessage();
    }

    private IEnumerable<int> Order(JsonObject[] parts, string? role)
    {
        if (role == "tool" && protocol == "anthropic")
        {
            var emitted = new HashSet<string>(StringComparer.Ordinal);
            var indexes = new List<int>();
            for (var i = 0; i < parts.Length; i++)
                if (parts[i]["functionResponse"] is JsonObject response)
                {
                    var id =
                        SessionWait.Text(response["tool_use_id"])
                        ?? SessionWait.Text(parts[i]["toolUseId"])
                        ?? "unknown";
                    if (emitted.Add(id))
                        indexes.AddRange(
                            Enumerable
                                .Range(0, parts.Length)
                                .Where(j =>
                                    parts[j]["inlineData"] is not null
                                    && SessionWait.Text(parts[j]["toolUseId"]) == id
                                )
                        );
                }
                else if (
                    parts[i]["inlineData"] is not null
                    && string.IsNullOrEmpty(SessionWait.Text(parts[i]["toolUseId"]))
                )
                    indexes.Add(i);
            return indexes;
        }
        else if (role == "tool")
        {
            var groups = ProviderImageParts.ToolGroups(parts);
            return groups
                .SelectMany(group => group.Parts)
                .Where(part => part["inlineData"] is not null)
                .Select(part => Array.IndexOf(parts, part));
        }
        else
            return Enumerable
                .Range(0, parts.Length)
                .Where(index =>
                    parts[index]["inlineData"] is not null
                    && !(
                        role == "model"
                        && (
                            protocol == "responses"
                            || SessionWait.Text(parts[index]["imageMeta"]?["origin"])
                                == "generated"
                        )
                    )
                );
    }

    private static string? Identity(JsonObject inline)
    {
        byte[] bytes;
        try
        {
            bytes = ImageBlobStore.InlineBytes(inline);
        }
        catch (ImageInputException)
        {
            return null;
        } // Legacy unvalidated inline data remains serializer-owned.
        if (bytes.Length > 32 * 1024 * 1024)
            return null;
        return ImageBlobStore.Mime(inline) + "\0" + Convert.ToHexStringLower(SHA256.HashData(bytes));
    }

    internal static void MarkDuplicate(JsonObject[] parts, int index)
    {
        var part = parts[index];
        part.Remove("inlineData");
        Duplicates.GetValue(part, _ => new Marker());
        _ = MarkDescriptor(parts, index);
    }

    private static bool MarkDescriptor(JsonObject[] parts, int index)
    {
        foreach (var candidate in new[] { index, index - 1, index + 1 })
        {
            if (
                candidate < 0
                || candidate >= parts.Length
                || candidate != index
                    && (
                        parts[candidate]["inlineData"] is not null
                        || parts[candidate]["inlineDataRef"] is not null
                    )
                || SessionWait.Text(parts[candidate]["text"]) is not { } text
            )
                continue;
            var lines = text.Split('\n');
            for (var i = lines.Length - 1; i >= 0; i--)
            {
                var line = lines[i].Trim();
                if (
                    !Regex.IsMatch(
                        line,
                        "^<foxwarm-image(?:\\s+[^<>]*)?\\s*/>$",
                        RegexOptions.CultureInvariant
                    )
                )
                    continue;
                line = Regex.Replace(
                    line,
                    "\\s+deduplicated=(?:\"[^\"]*\"|'[^']*')",
                    "",
                    RegexOptions.CultureInvariant
                );
                lines[i] = line[..^2].TrimEnd() + " deduplicated=\"true\" />";
                parts[candidate]["text"] = string.Join('\n', lines);
                return true;
            }
        }
        return false;
    }
}
