using System.Net.Http.Headers;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Net;
using Foxwarm.Vector;

namespace Foxwarm.Hosted;

internal sealed class PlatformVectorSettings(VectorConfiguration configuration, string? apiKey)
{
    internal VectorConfiguration Configuration { get; } = configuration;

    internal static PlatformVectorSettings Read(JsonNode? value)
    {
        if (value is not JsonObject settings)
            throw new InvalidDataException("platformVector must be an object.");
        foreach (var (key, _) in settings)
            if (key is not ("baseUrl" or "apiKeyFile" or "lexicalIndex" or "hybridSearch"))
                throw new InvalidDataException($"platformVector.{key} isn't a setting.");
        AppConfigurationRules.HttpUrl(settings["baseUrl"], "platformVector.baseUrl");
        foreach (var flag in new[] { "lexicalIndex", "hybridSearch" })
            AppConfigurationRules.Boolean(settings[flag], "platformVector." + flag, settings.ContainsKey(flag));
        string? apiKey = null;
        if (settings.ContainsKey("apiKeyFile"))
        {
            if (HostModels.Text(settings, "apiKeyFile") is not { } path || !Path.IsPathFullyQualified(path))
                throw new InvalidDataException("platformVector.apiKeyFile must be an absolute path.");
            try
            {
                apiKey = File.ReadAllText(path).Trim();
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                throw new InvalidDataException($"Cannot read platform key file: {path}.");
            }
            if (apiKey.Length == 0)
                throw new InvalidDataException($"Empty platform key file: {path}.");
        }
        var lexical = settings["lexicalIndex"]?.GetValue<bool>() == true;
        var hybrid = lexical && settings["hybridSearch"]?.GetValue<bool>() == true;
        return new(new(true, HostModels.Text(settings, "baseUrl")!.Trim().TrimEnd('/'), lexical, hybrid,
            DbWorkers: false, MaintenanceEnabled: false, RetentionHours: 24, Source: "platform"), apiKey);
    }

    internal HttpClient OpenClient(EgressPolicy policy)
    {
        var client = EgressHttp.Client(policy, EgressPurpose.Deployment,
            new() { AllowAutoRedirect = false, UseCookies = false }, timeout: TimeSpan.FromSeconds(60));
        if (apiKey is not null)
            client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", apiKey);
        return client;
    }
}