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
    internal static JsonObject ValidatePrices(JsonNode? node)
    {
        if (node is not JsonObject prices)
            throw new InvalidDataException(
                "pricing must be a complete cached/input/output object."
            );
        foreach (var key in new[] { "cached", "input", "output" })
            if (Nonnegative(prices[key]) is null)
                throw new InvalidDataException(
                    "pricing." + key + " must be a finite nonnegative number."
                );
        if (prices.ContainsKey("longContext"))
        {
            if (prices["longContext"] is not JsonObject longContext)
                throw new InvalidDataException(
                    "pricing.longContext must be an above/cached/input/output object."
                );
            var above = Nonnegative(longContext["above"]);
            if (above is null || above <= 0 || Math.Floor(above.Value) != above.Value)
                throw new InvalidDataException(
                    "pricing.longContext.above must be a positive integer."
                );
            foreach (var key in new[] { "cached", "input", "output" })
                if (Nonnegative(longContext[key]) is null)
                    throw new InvalidDataException(
                        "pricing.longContext." + key + " must be a finite nonnegative number."
                    );
            if (
                longContext.Any(pair =>
                    pair.Key is not ("above" or "cached" or "input" or "output")
                )
            )
                throw new InvalidDataException(
                    "pricing.longContext only accepts above, cached, input and output."
                );
        }
        if (
            prices.Any(pair => pair.Key is not ("cached" or "input" or "output" or "longContext"))
        )
            throw new InvalidDataException(
                "pricing only accepts cached, input, output and longContext."
            );
        return (JsonObject)prices.DeepClone();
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
    internal static JsonObject ValidateImagePrices(JsonNode? node)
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
        if (prices.Any(pair => !ImageRates.Contains(pair.Key)))
            throw new InvalidDataException(
                "imageGeneration.pricing only accepts input, imageInput and output."
            );
        return (JsonObject)prices.DeepClone();
    }

    private static readonly string[] ImageRates = ["input", "imageInput", "output"];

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
        if (
            Nonnegative(usage["cachedTokens"]) is not double cachedTokens
            || Nonnegative(usage["inputTokens"]) is not double inputTokens
            || Nonnegative(usage["outputTokens"]) is not double outputTokens
        )
            return usage;
        var rates = prices;
        if (
            prices["longContext"] is JsonObject longContext
            && SessionWait.Number(longContext["above"]) is double above
            && cachedTokens + inputTokens > above
        )
            rates = longContext;
        var cost =
            (
                cachedTokens * SessionWait.Number(rates["cached"])!.Value
                + inputTokens * SessionWait.Number(rates["input"])!.Value
                + outputTokens * SessionWait.Number(rates["output"])!.Value
            ) / 1_000_000;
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
