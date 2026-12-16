using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Models;

internal sealed record ListPricesOptions(bool Enabled = true, double Scale = 1.0, bool LongContext = true)
{
    internal static ListPricesOptions Default { get; } = new();
}

/// <summary>USD estimates from the captured concrete model and normalized, nonoverlapping tokens.</summary>
internal static class ModelUsageCost
{
    internal static JsonObject ValidatePrices(JsonNode? node, List<string>? ignored = null)
    {
        if (node is not JsonObject source)
            throw new InvalidDataException(
                "pricing must be a complete cached/input/output object."
            );
        // Keep future fields in the source document, out of the effective tariff.
        var prices = (JsonObject)source.DeepClone();
        ValidateBand(prices, longBand: false, ignored);
        if (prices.ContainsKey("webSearchPerCall") && Nonnegative(prices["webSearchPerCall"]) is null)
            throw new InvalidDataException("pricing.webSearchPerCall must be a finite nonnegative USD amount per call.");
        if (prices.ContainsKey("imageGeneration"))
        {
            if (prices["imageGeneration"] is not JsonObject image || string.IsNullOrWhiteSpace(SessionWait.Text(image["model"])))
                throw new InvalidDataException("pricing.imageGeneration requires the image model name and its rates.");
            foreach (var rate in HostedImageRates)
                if (Nonnegative(image[rate]) is null)
                    throw new InvalidDataException($"pricing.imageGeneration.{rate} must be a finite nonnegative number.");
            foreach (var key in image.Select(p => p.Key).ToArray())
                if (key != "model" && !HostedImageRates.Contains(key))
                {
                    ignored?.Add("pricing.imageGeneration." + key);
                    image.Remove(key);
                }
        }
        if (prices.ContainsKey("longContext"))
        {
            if (prices["longContext"] is not JsonObject band || band.ContainsKey("above") == band.ContainsKey("aboveInputTokens")
                || Count(band["above"] ?? band["aboveInputTokens"]) is null or <= 0)
                throw new InvalidDataException("pricing.longContext requires a positive integer above or aboveInputTokens.");
            ValidateBand(band, longBand: true, ignored);
        }
        return prices;
    }

    private static void ValidateBand(JsonObject prices, bool longBand, List<string>? ignored)
    {
        var path = longBand ? "pricing.longContext." : "pricing.";
        foreach (var key in new[] { "cached", "input", "output", "cacheWrite", "cacheWrite12h" })
        {
            if (key is "cacheWrite" or "cacheWrite12h" && !prices.ContainsKey(key)) continue;
            if (Nonnegative(prices[key]) is null)
                throw new InvalidDataException(path + key + " must be a finite nonnegative number.");
        }
        foreach (var key in prices.Select(p => p.Key).ToArray())
            if (key is not ("cached" or "input" or "output" or "cacheWrite" or "cacheWrite12h")
                && !(longBand ? key is "above" or "aboveInputTokens" : key == "longContext")
                && (longBand || key is not ("webSearchPerCall" or "imageGeneration")))
            {
                ignored?.Add(path + key);
                prices.Remove(key);
            }
    }

    internal static ListPricesOptions ValidateListPrices(JsonNode? node)
    {
        if (node is JsonValue scalar && scalar.TryGetValue<bool>(out var enabled))
            return new ListPricesOptions(Enabled: enabled);
        if (node is not JsonObject obj)
            throw new InvalidDataException(
                "listPrices must be a boolean or an object with scale/longContext."
            );
        var scale = 1.0;
        var longContext = true;
        foreach (var (key, value) in obj)
        {
            if (key == "scale")
            {
                scale =
                    Nonnegative(value)
                    ?? throw new InvalidDataException(
                        "listPrices.scale must be a finite nonnegative number."
                    );
            }
            else if (key == "longContext")
            {
                if (value is not JsonValue flag || !flag.TryGetValue<bool>(out longContext))
                    throw new InvalidDataException("listPrices.longContext must be boolean.");
            }
            else
            {
                throw new InvalidDataException("listPrices only accepts scale and longContext.");
            }
        }
        return new ListPricesOptions(Enabled: true, Scale: scale, LongContext: longContext);
    }

    internal static JsonObject? ApplyListPrices(
        JsonObject? builtinPricing,
        ListPricesOptions options
    )
    {
        if (builtinPricing is null || !options.Enabled)
            return null;
        var result = (JsonObject)builtinPricing.DeepClone();
        if (!options.LongContext)
            result.Remove("longContext");
        if (options.Scale != 1.0)
        {
            ScaleRates(result, options.Scale);
            if (result["longContext"] is JsonObject longContext)
                ScaleRates(longContext, options.Scale);
        }
        return result;
    }

    private static void ScaleRates(JsonObject rates, double scale)
    {
        foreach (var key in new[] { "cached", "input", "output" })
            if (SessionWait.Number(rates[key]) is double amount)
                rates[key] = Math.Round(amount * scale, 12);
    }

    // imageGeneration.pricing: text input, reference-image input and output rates of the image
    // model. There is no cached rate: the Images API reports no cached count.
    internal static JsonObject ValidateImagePrices(JsonNode? node, List<string> ignored)
    {
        if (node is not JsonObject prices)
            throw new InvalidDataException(
                "imageGeneration.pricing must be an input/imageInput/output object."
            );
        foreach (var key in ImageRates)
            if (Nonnegative(prices[key]) is null)
                throw new InvalidDataException(
                    "imageGeneration.pricing." + key + " must be a finite nonnegative number."
                );
        var result = new JsonObject();
        foreach (var (key, value) in prices)
            if (ImageRates.Contains(key))
                result[key] = value!.DeepClone();
            else
                ignored.Add("imageGeneration.pricing." + key);
        return result;
    }

    private static readonly string[] ImageRates = ["input", "imageInput", "output"];
    private static readonly string[] HostedImageRates = ["textInput", "cachedTextInput", "imageInput", "cachedImageInput", "imageOutput"];

    /// <summary>
    /// USD for one Images API response from its reported usage, or null when the counts cannot
    /// be matched to the three rates exactly: missing or inconsistent counts, or cached tokens.
    /// Without input details, input counts as text for a generation and is unpriced for an edit.
    /// </summary>
    internal static double? ImageCost(JsonObject? usage, JsonObject prices, bool edit)
    {
        if (usage is null)
            return null;
        if (Count(usage["input_tokens"]) is not double input)
            return null;
        if (Count(usage["output_tokens"]) is not double output)
            return null;
        double text;
        double image;
        if (usage["input_tokens_details"] is JsonObject details)
        {
            if (details["cached_tokens"] is not null && Count(details["cached_tokens"]) != 0)
                return null;
            var reportedText = details["text_tokens"];
            var reportedImage = details["image_tokens"];
            if (reportedText is null && reportedImage is null)
                return null;
            text = reportedText is null ? 0 : Count(reportedText) ?? double.NaN;
            image = reportedImage is null ? 0 : Count(reportedImage) ?? double.NaN;
            if (double.IsNaN(text) || double.IsNaN(image) || text + image != input)
                return null;
        }
        else if (edit && input > 0)
            return null;
        else
        {
            text = input;
            image = 0;
        }
        if (
            Nonnegative(prices["input"]) is not double textRate
            || Nonnegative(prices["imageInput"]) is not double imageRate
            || Nonnegative(prices["output"]) is not double outputRate
        )
            return null;
        var cost = (text * textRate + image * imageRate + output * outputRate) / 1_000_000;
        return double.IsFinite(cost) ? cost : null;
    }

    private static double? Count(JsonNode? node) =>
        Nonnegative(node) is double number && number == Math.Floor(number) ? number : null;

    internal static JsonObject? Complete(ConcreteHostModel model, ChatResult result)
    {
        var source = result.Usage ?? result.AssistantMessage?["__meta"]?["usage"] as JsonObject;
        if (source is null)
            return null;
        var usage = (JsonObject)source.DeepClone();
        if (result.UsagePricedByService)
            return usage;
        usage.Remove("cost");
        if (model.Configuration["pricing"] is not JsonObject prices)
            return usage;
        // Tool charges don't change with the conversation model's context band.
        var toolCost = (Count(usage["webSearchRequests"]) ?? 0) * (Nonnegative(prices["webSearchPerCall"]) ?? 0);
        if (prices["imageGeneration"] is JsonObject tariff && usage["imageGenerationTokens"] is JsonObject image)
        {
            var text = Count(image["textInput"]) ?? 0;
            var images = Count(image["imageInput"]) ?? 0;
            var cachedText = Math.Min(text, Count(image["cachedTextInput"]) ?? 0);
            var cachedImages = Math.Min(images, Count(image["cachedImageInput"]) ?? 0);
            double Rate(string field) => Nonnegative(tariff[field])!.Value;
            toolCost += ((text - cachedText) * Rate("textInput") + cachedText * Rate("cachedTextInput")
                + (images - cachedImages) * Rate("imageInput") + cachedImages * Rate("cachedImageInput")
                + (Count(image["imageOutput"]) ?? 0) * Rate("imageOutput")) / 1_000_000;
        }
        if (Nonnegative(usage["cachedTokens"]) is not { } cached || Nonnegative(usage["inputTokens"]) is not { } input
            || Nonnegative(usage["outputTokens"]) is not { } output) return usage;
        if (prices["longContext"] is JsonObject band && cached + input > SessionWait.Number(band["above"] ?? band["aboveInputTokens"]))
            prices = band;

        // The historical uncached-input count includes writes. Reclassify only those for
        // which the applicable band declares a separate price; totals and saved counts stay intact.
        var writes = Nonnegative(prices["cacheWrite"]) is { } ? Count(usage["cacheWrite30mTokens"]) ?? 0 : 0;
        var longWrites = Nonnegative(prices["cacheWrite12h"]) is { } ? Count(usage["cacheWrite12hTokens"]) ?? 0 : 0;
        if (writes + longWrites > input) return usage;
        var cost = cached / 1_000_000 * Nonnegative(prices["cached"])!.Value
            + (input - writes - longWrites) / 1_000_000 * Nonnegative(prices["input"])!.Value
            + output / 1_000_000 * Nonnegative(prices["output"])!.Value
            + writes / 1_000_000 * (Nonnegative(prices["cacheWrite"]) ?? 0)
            + longWrites / 1_000_000 * (Nonnegative(prices["cacheWrite12h"]) ?? 0) + toolCost;
        if (double.IsFinite(cost))
            usage["cost"] = cost;
        return usage;
    }

    internal static string FormatUsd(double amount) =>
        amount is > 0 and < .0001
            ? "< $0.0001 USD"
            : "$"
                + amount.ToString("#,##0.00##", System.Globalization.CultureInfo.InvariantCulture)
                + " USD";

    private static double? Nonnegative(JsonNode? node) =>
        SessionWait.Number(node) is double number && double.IsFinite(number) && number >= 0
            ? number
            : null;
}
