using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

/// <summary>
/// The WebUI mode recorded in the installation's WebUI settings document
/// (<c>state/webui.json</c>). Simple mode is presentation only: it selects the single-conversation
/// page and adds the simple-mode section to the default Agent's top-level Session prompts.
/// An absent, unreadable or unknown value means full, so existing installations are unchanged.
/// </summary>
internal static class WebUiMode
{
    internal const string Simple = "simple";
    internal const string Full = "full";

    /// <summary>The Agent whose top-level Sessions are the simple-mode topics.</summary>
    internal const string DefaultAgent = "main";

    /// <summary>The first-run record that asks the WebUI to offer the mode choice.</summary>
    internal const string ChoicePending = "pending";

    internal static string SettingsPath(string dataRoot) =>
        Path.Combine(dataRoot, "state", "webui.json");

    /// <summary>A recorded mode, or null for an absent or unknown value.</summary>
    internal static string? Parse(JsonNode? value) =>
        SessionWait.Text(value) is Simple or Full ? SessionWait.Text(value) : null;

    /// <summary>The installation's current mode, read from its WebUI settings.</summary>
    internal static string Read(string dataRoot)
    {
        try
        {
            var path = SettingsPath(dataRoot);
            if (File.Exists(path) && JsonNode.Parse(File.ReadAllText(path)) is JsonObject settings)
                return Parse(settings["mode"]) ?? Full;
        }
        catch (Exception error) when (error is IOException or System.Text.Json.JsonException) { }
        return Full;
    }

    internal static bool IsSimple(string dataRoot) => Read(dataRoot) == Simple;
}
