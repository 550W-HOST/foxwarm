using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Images;

// One concrete attempt, including the full prefix of a potential WS continuation. Replay
// historical crossings in order: trimming just the final suffix would shift it on every append.
internal sealed class ImageRequestBudget(int maxBytes, int maxImages, bool labelsOnly = false)
{
    private sealed class Payload(string data)
    {
        internal readonly string Data = data;
        internal int References;
        internal bool Sent;
    }

    private sealed record Occurrence(JsonObject[] Parts, int Index, object Key, Payload Image);

    private readonly Dictionary<object, Payload> active = [];
    private readonly Queue<Occurrence> retained = new();
    private long AvailableBytes => Math.Max(0L, maxBytes - NativeBytes);
    internal bool LabelsOnly => labelsOnly;
    internal long NativeBytes { get; private set; }
    internal long ImageBytes { get; private set; }
    private int Occurrences { get; set; }
    internal int ImageCount => active.Count;
    internal int Omitted { get; private set; }
    internal int Duplicates => retained.Count - ImageCount;
    internal bool HasImages => NativeBytes > 0 || ImageCount > 0;

    // Compatible image_generation_call results must be replayed in full for editing. Only
    // the planner's size-recovery form may substitute their original, verified references.
    internal void Native(JsonObject part, int length)
    {
        if (labelsOnly)
            Omit(part);
        else
            NativeBytes += 4L * ((length + 2L) / 3);
    }

    private void Omit(JsonObject part, bool oversized = false)
    {
        Omitted++;
        ProviderImageParts.MarkBudgetOmission(part, oversized);
    }

    internal void Add(JsonObject[] parts, int index, string? identity)
    {
        Occurrences++;
        var part = parts[index];
        var inline = part["inlineData"]!.AsObject();
        var data = SessionWait.Text(inline["data"]) ?? "";
        if (labelsOnly || data.Length > AvailableBytes)
        {
            Omit(part, oversized: !labelsOnly && data.Length > maxBytes);
            return;
        }
        // A legacy part without a safe dedup identity still consumes its own slot.
        object key = (object?)identity ?? part;
        if (!active.TryGetValue(key, out var image))
        {
            image = new Payload(data);
            active.Add(key, image);
            ImageBytes += data.Length;
        }
        else
            inline["data"] = image.Data;
        image.References++;
        retained.Enqueue(new(parts, index, key, image));
    }

    internal void EndMessage()
    {
        if (ImageBytes <= AvailableBytes && ImageCount <= maxImages)
            return;
        while (ImageBytes > AvailableBytes / 2 || ImageCount > maxImages / 2)
        {
            // Prefer one usable latest image even if it alone exceeds the low watermark.
            if (retained.Count == 1 && ImageBytes <= AvailableBytes)
                break;
            var item = retained.Dequeue();
            Omit(item.Parts[item.Index]);
            if (--item.Image.References == 0)
            {
                active.Remove(item.Key);
                ImageBytes -= item.Image.Data.Length;
            }
        }
    }

    internal void Finish()
    {
        // The original representative may have fallen out while a later occurrence survived.
        foreach (var item in retained)
        {
            if (item.Image.Sent)
                ProviderImageDedup.MarkDuplicate(item.Parts, item.Index);
            item.Image.Sent = true;
        }
    }

    internal string Summary() =>
        $"Full history: {Occurrences} ordinary occurrences, {ImageCount}/{maxImages} input images, "
        + $"{ImageBytes} base64 bytes + {NativeBytes} native replay bytes (budget {maxBytes}), "
        + $"{Omitted} omitted, {Duplicates} duplicates.";
}
