using System.Diagnostics;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.ChatGpt;
using Foxwarm.Secrets;
using Foxwarm.Storage;

namespace Foxwarm.Tests;

/// <summary>The loopback stand-in for OpenAI's sign-in and plan API (Fixtures/chatgpt-peer.mjs).</summary>
internal sealed class ChatGptPeer : IAsyncDisposable
{
    private readonly Process process;
    private readonly Task<string> errors;
    private readonly HttpClient http = new(new HttpClientHandler { AllowAutoRedirect = false });

    internal string Url { get; }
    internal ChatGptEndpoints Endpoints => new(Url, Url + "/v1");

    private ChatGptPeer(Process process, Task<string> errors, string url)
    {
        this.process = process;
        this.errors = errors;
        Url = url;
    }

    internal static async Task<ChatGptPeer> StartAsync()
    {
        var start = new ProcessStartInfo("node")
        {
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
        };
        start.ArgumentList.Add(
            Path.Combine(AppContext.BaseDirectory, "ChatGpt", "Fixtures", "chatgpt-peer.mjs")
        );
        var process = Process.Start(start)!;
        var errors = process.StandardError.ReadToEndAsync();
        var line = await process.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(15));
        return line is null
            ? throw new IOException(await errors)
            : new(process, errors, JsonNode.Parse(line)!["url"]!.GetValue<string>());
    }

    internal async Task<JsonObject> StateAsync() =>
        (await http.GetFromJsonAsync<JsonObject>(Url + "/fixture/state"))!;

    internal async Task<int> CountAsync(string field) =>
        (await StateAsync())[field]!.GetValue<int>();

    internal async Task<JsonObject[]> RequestsAsync() =>
        (await StateAsync())["requests"]!
            .AsArray()
            .Select(request => request!.AsObject())
            .ToArray();

    internal async Task SetAsync(JsonObject values)
    {
        using var response = await http.PostAsJsonAsync(Url + "/fixture/state", values);
        response.EnsureSuccessStatusCode();
    }

    internal async Task PostAsync(string action)
    {
        using var response = await http.PostAsync(Url + "/fixture/" + action, null);
        response.EnsureSuccessStatusCode();
    }

    /// <summary>Opens the authorization page as the browser does and returns where it ends.</summary>
    internal async Task<string> BrowseAsync(JsonObject status)
    {
        using var response = await http.GetAsync(status["authorizationUrl"]!.GetValue<string>());
        return response.Headers.Location!.AbsoluteUri;
    }

    internal async Task SignInAsync(ChatGptAccount account, bool another = false) =>
        await account.CompletePastedAsync(await BrowseAsync(account.BeginSignIn(null, another)));

    internal ChatGptAccount Account(string root, TimeProvider? clock = null) =>
        new(new FileStateDocuments(root), new InstanceSecrets(root), Endpoints, clock: clock);

    public async ValueTask DisposeAsync()
    {
        http.Dispose();
        if (!process.HasExited)
            process.Kill(true);
        await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(15));
        _ = await errors;
        process.Dispose();
    }
}
